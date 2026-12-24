// OpenAI 兼容 Chat Completions 适配器（多模态 + JSON 输出 + Schema 校验与一次自动修复）。
// 未配置模型时直接抛 MODEL_NOT_CONFIGURED，绝不外发请求。
//
// 稳健性（慢的推理模型、各种网关）：
// - 默认流式（stream: true，SSE）：每来一块（正文、思考、心跳注释）都重置「空闲计时」；
//   单次调用另有总时长上限。思考内容（reasoning_content / reasoning / thinking）不进结果，只算作「还活着」。
//   网关忽略 stream 直接回 JSON 时照常解析。WEDUBOARD_AI_STREAM=false 可改回非流式。
// - content 可以是字符串，也可以是分段数组（[{type:'thinking'…},{type:'text'…}]）：只取文本段；<think>…</think> 去掉。
// - 单次输出长度由模型服务决定。finish_reason = length 时保留完整 JSON，残缺时重试一次。
// - 上游 408 / 425 / 429 / 499 / 5xx、连接被重置、网关「canceled」、空闲超时：退避重试（有上限，遵守 Retry-After）。
//   我们自己取消（用户取消、浏览器断开、任务超时 → ctx.signal）时绝不重试，并且错误信息与上游取消区分开。
// - 400/422 说某个参数不支持（temperature、response_format、stream_options、stream）：去掉 / 换掉该参数立即重试，
//   并在本进程内记住（之后的调用不再发送）。WEDUBOARD_AI_TEMPERATURE=none 可直接不发 temperature。
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { config, missingModelEnv } from './config.js';
import { ApiError, notConfiguredError } from './errors.js';
import { modelErrorMessage, openCodeHeaders, resolveModelEndpoint, trackTokenUsage, type TokenUsage, type ResolvedEndpoint } from './harness/modelRouter.js';
import type { ModelRole } from './harness/store.js';
import { startModelActivity, type ModelActivity } from './modelActivity.js';
import { recordTokens, reserveModelCall } from './usage.js';

export interface LlmCtx {
  onProgress?: (event: { phase: 'request'; model: string } | { phase: 'output'; text: string } | { phase: 'repair' }) => void;
  onSpeed?: (speed: number | null, estimated: boolean) => void;
  identity: string;
  signal: AbortSignal;
}

type Content = string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: string } })[];
interface Msg {
  role: 'system' | 'user' | 'assistant';
  content: Content;
}

export interface JsonCallOptions<S extends z.ZodTypeAny> {
  system: string;
  userText: string;
  image?: string;
  schema: S;
  schemaName: string;
  /** 模型路由槽位（vision / reasoning / fast / default） */
  role?: ModelRole;
  /** 额外的业务校验；返回错误信息（空数组表示通过）。可就地规范化对象。attempt：0 = 首次，1 = 修复重试 */
  validate?: (v: z.infer<S>, attempt: number) => string[];
}

// ---------------- 兼容性：本进程内记住上游不接受的参数 ----------------
export interface Compat {
  temperature: boolean;
  responseFormat: boolean;
  streamOptions: boolean;
  stream: boolean;
}
let compat: Compat = freshCompat();
const dbCompatByEndpoint = new Map<string, Compat>();

function freshCompat(ep?: ResolvedEndpoint): Compat {
  return {
    temperature: (ep ? ep.temperature : config.ai.temperature) !== null,
    responseFormat: (ep ? ep.responseFormat : config.ai.responseFormat) !== 'none',
    streamOptions: config.ai.streamUsage,
    stream: config.ai.stream,
  };
}
function compatFor(ep: ResolvedEndpoint): Compat {
  if (ep.source === 'env') return compat;
  const key = `${ep.providerId}:${ep.model}`;
  let hit = dbCompatByEndpoint.get(key);
  if (!hit) {
    hit = freshCompat(ep);
    dbCompatByEndpoint.set(key, hit);
  }
  return hit;
}
/** 测试 / 改配置后重置（正常运行不需要）。 */
export function resetLlmCompat() {
  compat = freshCompat();
  dbCompatByEndpoint.clear();
}
export const llmCompat = (): Readonly<Compat> => compat;

// ---------------- 文本提取 ----------------
/** content 可能是字符串或分段数组：拼接文本段，丢掉思考段（thinking / reasoning / redacted_thinking）与图片等。 */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => {
      if (typeof p === 'string') return p;
      if (!p || typeof p !== 'object') return '';
      const t = (p as { type?: unknown }).type;
      const text = (p as { text?: unknown }).text;
      if (t === undefined || t === 'text' || t === 'output_text') return typeof text === 'string' ? text : '';
      return '';
    })
    .join('');
}

/** 去掉混在正文里的思考块（部分网关把推理放在 <think>…</think> 里）。 */
export function stripThinking(s: string): string {
  return s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').trim();
}

export function extractJson(text: string): unknown {
  let t = stripThinking(text);
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('输出中没有 JSON 对象');
  return JSON.parse(t.slice(start, end + 1));
}

const jsonComplete = (s: string) => {
  try {
    extractJson(s);
    return true;
  } catch {
    return false;
  }
};

// ---------------- 错误分类 ----------------
type FailKind = 'ours' | 'total' | 'idle' | 'http' | 'network' | 'sse' | 'bad';
class CallFailure extends Error {
  constructor(
    readonly kind: FailKind,
    message: string,
    readonly status = 0,
    readonly retryAfterMs: number | null = null,
    readonly upstreamMessage = '',
  ) {
    super(message);
  }
}

const RETRIABLE_STATUS = new Set([408, 425, 429, 499]);
const CANCEL_RE = /cancel+ed|canceled the request|client closed|request aborted|context canceled/i;

function retriable(f: CallFailure): boolean {
  if (f.kind === 'ours' || f.kind === 'total' || f.kind === 'bad') return false;
  if (f.kind === 'idle' || f.kind === 'network') return true;
  if (f.kind === 'sse') return f.status === 0 || RETRIABLE_STATUS.has(f.status) || f.status >= 500 || CANCEL_RE.test(f.upstreamMessage);
  return RETRIABLE_STATUS.has(f.status) || f.status >= 500 || (f.status >= 400 && CANCEL_RE.test(f.upstreamMessage));
}

/** Retry-After：秒数或 HTTP 日期；最多等 30 秒。 */
export function parseRetryAfter(v: string | null, now = Date.now()): number | null {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s) && s >= 0) return Math.min(30_000, s * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.min(30_000, Math.max(0, t - now)) : null;
}

const secs = (ms: number) => Math.round(ms / 1000);

/** 用户看得懂的错误（中文），区分「我们停的」与「上游停的」。 */
function toApiError(f: CallFailure, tries: number): ApiError {
  const again = tries > 1 ? `（已自动重试 ${tries - 1} 次）` : '';
  switch (f.kind) {
    case 'ours':
      return new ApiError('JOB_CANCELLED', '已取消（用户取消、关闭了页面，或任务到了总时长上限）。', 499);
    case 'total':
      return new ApiError(
        'MODEL_TIMEOUT',
        `模型在 ${secs(config.ai.modelTimeoutMs)} 秒内没有完成，本服务主动停止了这次调用（WEDUBOARD_MODEL_TIMEOUT_MS）。推理模型较慢时可调大该值，或换用更快的模型。`,
        504,
      );
    case 'idle':
      return new ApiError(
        'MODEL_IDLE_TIMEOUT',
        `模型连续 ${secs(config.ai.idleTimeoutMs)} 秒没有任何输出${again}（WEDUBOARD_MODEL_IDLE_TIMEOUT_MS）。推理模型首字较慢时可调大该值，或换用更快的模型。`,
        504,
      );
    case 'network':
      return new ApiError('MODEL_UPSTREAM_ERROR', `与模型服务的连接中断${again}：${f.message}。请检查服务端网络或 WEDUBOARD_AI_BASE_URL。`, 502);
    case 'bad':
      return new ApiError('MODEL_UPSTREAM_ERROR', f.message, 502);
    default: {
      const st = f.status;
      const detail = modelErrorMessage(f.upstreamMessage || f.message);
      if (st === 401 || st === 403)
        return new ApiError(
          'MODEL_UPSTREAM_ERROR',
          `模型服务拒绝了凭据（HTTP ${st}）${detail ? `：${detail}` : ''}。请检查「设置 → 模型与路由」中的 API Key、余额或模型权限。`,
          502,
        );
      if (st === 499 || CANCEL_RE.test(f.upstreamMessage))
        return new ApiError(
          'MODEL_UPSTREAM_CANCELED',
          `模型网关取消了请求（${st ? `HTTP ${st}` : '流中断'}${f.upstreamMessage ? `：${f.upstreamMessage}` : ''}）${again}。这不是你取消的：通常是模型太慢、触发了网关的空闲或总时长限制。建议保持流式输出（WEDUBOARD_AI_STREAM=true）、在网关侧调大超时，或换用更快的模型。`,
          502,
        );
      if (st === 429)
        return new ApiError(
          'MODEL_UPSTREAM_ERROR',
          `模型服务限流或额度不足（HTTP 429）${again}${detail ? `：${detail}` : ''}，请稍后重试或检查账户额度。`,
          503,
        );
      return new ApiError('MODEL_UPSTREAM_ERROR', `模型服务返回错误（${st ? `HTTP ${st}` : '流式错误'}）${again}：${detail}`, 502);
    }
  }
}

// ---------------- 单次 HTTP 请求（流式 / 非流式） ----------------
interface CallResult {
  text: string;
  finishReason: string | null;
  usage: TokenUsage | null;
  /** 收到过思考内容（推理模型） */
  reasoning: boolean;
}

function upstreamMessage(text: string): string {
  try {
    const j = JSON.parse(text);
    return String(j?.error?.message ?? j?.message ?? j?.error ?? text).slice(0, 300);
  } catch {
    return text.replace(/\s+/g, ' ').trim().slice(0, 300);
  }
}

async function requestOnce(ctx: LlmCtx, body: Record<string, unknown>, ep: ResolvedEndpoint, sessionId: string, activity: ModelActivity): Promise<CallResult> {
  const ac = new AbortController();
  let why: 'total' | 'idle' | null = null;
  const stop = (w: 'total' | 'idle') => {
    if (!why) why = w;
    ac.abort();
  };
  const total = setTimeout(() => stop('total'), config.ai.modelTimeoutMs);
  let idle: ReturnType<typeof setTimeout> | undefined;
  const alive = () => {
    clearTimeout(idle);
    idle = setTimeout(() => stop('idle'), config.ai.idleTimeoutMs);
  };
  const onOurs = () => ac.abort();
  ctx.signal.addEventListener('abort', onOurs, { once: true });
  const fail = (e: unknown): CallFailure => {
    if (e instanceof CallFailure) return e;
    if (ctx.signal.aborted) return new CallFailure('ours', '已取消');
    if (why === 'total') return new CallFailure('total', '总时长超时');
    if (why === 'idle') return new CallFailure('idle', '空闲超时');
    const msg = e instanceof Error ? `${e.message}${(e as { cause?: { message?: string } }).cause?.message ? `（${(e as { cause: { message: string } }).cause.message}）` : ''}` : String(e);
    return new CallFailure('network', msg.slice(0, 200));
  };
  alive();
  try {
    if (ctx.signal.aborted) throw new CallFailure('ours', '已取消');
    const res = await fetch(`${ep.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: body.stream ? 'text/event-stream, application/json' : 'application/json',
        Authorization: `Bearer ${ep.apiKey}`,
        ...openCodeHeaders(ep.baseUrl, sessionId),
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    alive();
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new CallFailure('http', `HTTP ${res.status}`, res.status, parseRetryAfter(res.headers.get('retry-after')), upstreamMessage(t));
    }
    const ctype = res.headers.get('content-type') ?? '';
    if (body.stream && ctype.includes('text/event-stream') && res.body)
      return await readStream(res.body, alive, activity, ctx.onProgress);
    // 非流式（或网关忽略了 stream）：整份 JSON
    const text = await res.text();
    let j: { choices?: { message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }; finish_reason?: string | null }[]; usage?: CallResult['usage']; error?: { message?: string } };
    try {
      j = JSON.parse(text);
    } catch {
      throw new CallFailure('bad', '模型服务返回了无法解析的响应。');
    }
    if (j.error && !j.choices) throw new CallFailure('sse', '上游错误', 0, null, String(j.error.message ?? '').slice(0, 300));
    const c = j.choices?.[0];
    ctx.onProgress?.({ phase: 'output', text: contentText(c?.message?.content) });
    return {
      text: contentText(c?.message?.content),
      finishReason: c?.finish_reason ?? null,
      usage: j.usage ?? null,
      reasoning: !!(c?.message?.reasoning_content || c?.message?.reasoning),
    };
  } catch (e) {
    throw fail(e);
  } finally {
    clearTimeout(total);
    clearTimeout(idle);
    ctx.signal.removeEventListener('abort', onOurs);
  }
}

/** 解析 chat.completion.chunk 的 SSE 流。任何一行（含 `:` 心跳注释、思考增量）都算活动。 */
export async function readStream(stream: ReadableStream<Uint8Array>, alive: () => void = () => undefined, activity?: ModelActivity, progress?: LlmCtx['onProgress']): Promise<CallResult> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  const out: CallResult = { text: '', finishReason: null, usage: null, reasoning: false };
  let done = false;
  const handle = (payload: string) => {
    if (payload === '[DONE]') {
      done = true;
      return;
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(payload);
    } catch {
      return; // 不完整或非 JSON 的事件：忽略
    }
    const err = j.error as { message?: unknown; code?: unknown; status?: unknown } | undefined;
    if (err) {
      const status = Number(err.status ?? err.code);
      throw new CallFailure('sse', '流式错误', Number.isFinite(status) ? status : 0, null, String(err.message ?? '').slice(0, 300));
    }
    const ch = (j.choices as Record<string, unknown>[] | undefined)?.[0];
    if (ch) {
      const d = (ch.delta ?? ch.message ?? {}) as Record<string, unknown>;
      const text = contentText(d.content);
      out.text += text;
      if (text) progress?.({ phase: 'output', text: out.text });
      activity?.delta(text);
      activity?.delta(contentText(d.reasoning_content ?? d.reasoning ?? d.thinking));
      if (d.reasoning_content || d.reasoning || d.thinking) out.reasoning = true;
      if (Array.isArray(d.content) && d.content.some((p) => p && typeof p === 'object' && /think|reason/.test(String((p as { type?: unknown }).type)))) out.reasoning = true;
      if (typeof ch.finish_reason === 'string') out.finishReason = ch.finish_reason;
    }
    if (j.usage && typeof j.usage === 'object') {
      out.usage = j.usage as CallResult['usage'];
      activity?.usage(out.usage);
    }
  };
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    alive();
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line === '') {
        if (data.length) handle(data.join('\n'));
        data = [];
        if (done) break;
      } else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      // 其他字段（event:、id:、: 注释心跳）只算活动
    }
    if (done) break;
  }
  if (data.length && !done) handle(data.join('\n'));
  reader.cancel().catch(() => undefined);
  // 流在没有结束标记也没有 finish_reason 的情况下断开：视为连接中断（可重试）
  if (!done && !out.finishReason) throw new CallFailure('network', '模型流在完成前中断');
  return out;
}

// ---------------- 400 参数回退 ----------------
const VISION_REJECT_RE =
  /image_url|unknown variant .*image|untagged enum .*content|does not support (?:image|vision|multimodal)|vision.*not supported|multimodal.*not supported|not a (?:vision|multimodal) model|content.*must be.*string|expected a string.*content|invalid.*image_url/i;

export function isVisionRejectionMessage(message: string): boolean {
  return VISION_REJECT_RE.test(message);
}

export function isVisionNotSupportedError(e: unknown): boolean {
  return e instanceof ApiError && e.code === 'VISION_NOT_SUPPORTED';
}

function messagesHaveImage(messages: Msg[]): boolean {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'),
  );
}

/** 上游说哪个参数不支持；返回已调整的兼容项（没认出 → null）。 */
export function rejectedParam(message: string, body: Record<string, unknown>): keyof Compat | null {
  const m = message.toLowerCase();
  if (body.stream_options && /stream_options|include_usage/.test(m)) return 'streamOptions';
  if (body.response_format && /response_format|json_object|json_schema|response format/.test(m)) return 'responseFormat';
  if (body.temperature !== undefined && /temperature/.test(m)) return 'temperature';
  if (body.stream && /\bstream(ing)?\b/.test(m)) return 'stream';
  return null;
}

function applyFallback(targetCompat: Compat, k: keyof Compat) {
  targetCompat[k] = false;
  console.warn(`[llm] 模型服务不接受参数「${k}」，本进程之后的调用不再发送（${JSON.stringify(targetCompat)}）`);
}

// ---------------- 构造请求体 ----------------
function buildBody(
  messages: Msg[],
  o: { schemaName: string; jsonSchema?: unknown },
  ep: ResolvedEndpoint,
  c: Compat,
): Record<string, unknown> {
  const body: Record<string, unknown> = { model: ep.model, messages };
  if (c.temperature && ep.temperature !== null) body.temperature = ep.temperature;
  if (c.responseFormat) {
    if (ep.responseFormat === 'json_object') body.response_format = { type: 'json_object' };
    else if (ep.responseFormat === 'json_schema' && o.jsonSchema)
      body.response_format = { type: 'json_schema', json_schema: { name: o.schemaName, schema: o.jsonSchema, strict: false } };
  }
  if (c.stream) {
    body.stream = true;
    if (c.streamOptions) body.stream_options = { include_usage: true };
  }
  return body;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new CallFailure('ours', '已取消'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', on);
      resolve();
    }, ms);
    const on = () => {
      clearTimeout(t);
      reject(new CallFailure('ours', '已取消'));
    };
    signal.addEventListener('abort', on, { once: true });
  });

export const backoffMs = (attempt: number, retryAfter: number | null) =>
  retryAfter ?? Math.min(15_000, config.ai.retryBaseMs * 2 ** attempt + Math.floor(Math.random() * Math.min(250, config.ai.retryBaseMs)));

/**
 * 一次模型调用（含重试和参数回退）。返回正文文本（已去掉思考）。
 */
async function rawCall(
  ctx: LlmCtx,
  messages: Msg[],
  opts: { sessionId: string; schemaName: string; jsonSchema?: unknown; role?: ModelRole },
): Promise<string> {
  const ep = resolveModelEndpoint(opts.role ?? 'default');
  if (!ep) throw notConfiguredError(missingModelEnv());
  const c = compatFor(ep);
  let truncationRetried = false;
  let failures = 0;
  let fallbacks = 0;
  let emptyRetried = false;
  let tries = 0;
  for (;;) {
    if (ctx.signal.aborted) throw toApiError(new CallFailure('ours', '已取消'), tries);
    const body = buildBody(messages, opts, ep, c);
    reserveModelCall(ctx.identity);
    tries++;
    let r: CallResult;
    const activity = startModelActivity(ctx.identity, ep.model, false, ctx.onSpeed);
    try {
      ctx.onProgress?.({ phase: 'request', model: ep.model });
      r = await requestOnce(ctx, body, ep, opts.sessionId, activity);
      activity.usage(r.usage);
      activity.finish(true);
    } catch (e) {
      activity.finish(false);
      const f = e instanceof CallFailure ? e : new CallFailure('network', String(e));
      if (f.kind === 'ours' || ctx.signal.aborted) throw toApiError(new CallFailure('ours', '已取消'), tries);
      if (f.kind === 'http' && (f.status === 400 || f.status === 422)) {
        if (messagesHaveImage(messages) && isVisionRejectionMessage(f.upstreamMessage)) {
          throw new ApiError(
            'VISION_NOT_SUPPORTED',
            `当前识图模型（${ep.model}）不支持直接看图（纯文本模型）。请在「设置 → 模型与路由 → 板书/截屏识别（Vision）」绑定多模态模型（如 qwen-vl-max / Qwen2.5-VL / Gemini / 本机 Ollama qwen2.5vl），或在文件夹导入中开启「纯文本模型本机 OCR + 裁图兜底」。`,
            400,
          );
        }
        // 参数不被接受：去掉后立即重试（不计入失败次数），并记住
        if (fallbacks < 4) {
          const k = rejectedParam(f.upstreamMessage, body);
          if (k) {
            applyFallback(c, k);
            fallbacks++;
            continue;
          }
        }
      }
      if (retriable(f) && failures < config.ai.retries) {
        await sleep(backoffMs(failures, f.retryAfterMs), ctx.signal).catch((x) => {
          throw toApiError(x instanceof CallFailure ? x : new CallFailure('ours', '已取消'), tries);
        });
        failures++;
        continue;
      }
      throw toApiError(f, tries);
    }
    const tokens = trackTokenUsage(ep, r.usage);
    recordTokens(ctx.identity, tokens.input, tokens.output);
    const text = stripThinking(r.text);
    if (r.finishReason === 'length') {
      if (jsonComplete(text)) return text;
      if (!truncationRetried) {
        truncationRetried = true;
        continue;
      }
      throw new ApiError(
        'MODEL_OUTPUT_TRUNCATED',
        '模型服务截断了输出（finish_reason = length）。推理模型的思考也可能占用输出额度，请检查服务商限制或更换模型。',
        502,
      );
    }
    if (!text) {
      if (!emptyRetried) {
        emptyRetried = true;
        continue;
      }
      throw new ApiError('MODEL_EMPTY_OUTPUT', `模型返回了空内容${r.reasoning ? '（只有思考、没有正文，请检查模型服务的输出额度）' : ''}，请重试或换用其他模型。`, 502);
    }
    return text;
  }
}

/**
 * 调用模型并按 Schema 校验。不合规时把错误反馈给模型自动修复重试一次；
 * 仍不合规则抛 SCHEMA_INVALID —— 调用方不得展示残缺结果。
 */
export async function chatJson<S extends z.ZodTypeAny>(ctx: LlmCtx, o: JsonCallOptions<S>): Promise<z.infer<S>> {
  const userContent: Content = o.image
    ? [
        { type: 'text', text: o.userText },
        { type: 'image_url', image_url: { url: o.image, detail: 'high' } },
      ]
    : o.userText;
  const messages: Msg[] = [
    { role: 'system', content: o.system },
    { role: 'user', content: userContent },
  ];
  const epPreview = resolveModelEndpoint(o.role ?? 'default');
  let jsonSchema: unknown;
  if ((epPreview ? epPreview.responseFormat : config.ai.responseFormat) === 'json_schema') {
    try {
      jsonSchema = z.toJSONSchema(o.schema, { io: 'input' });
    } catch {
      jsonSchema = undefined;
    }
  }

  // 一轮对话中的网络重试、参数回退和 JSON 修复共用同一会话。
  const sessionId = randomUUID();
  let lastErrors: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await rawCall(ctx, messages, { sessionId, schemaName: o.schemaName, jsonSchema, role: o.role });
    let errors: string[] = [];
    try {
      const parsed = o.schema.safeParse(extractJson(raw));
      if (parsed.success) {
        errors = o.validate ? o.validate(parsed.data, attempt) : [];
        if (!errors.length) return parsed.data;
      } else {
        errors = parsed.error.issues.slice(0, 8).map((i) => `${i.path.join('.') || '(根)'}：${i.message}`);
      }
    } catch (e) {
      errors = [`不是合法 JSON：${(e as Error).message}`];
    }
    if (attempt === 0) ctx.onProgress?.({ phase: 'repair' });
    lastErrors = errors;
    messages.push({ role: 'assistant', content: raw.slice(0, 6000) });
    messages.push({
      role: 'user',
      content: `你上次的输出不符合要求：\n- ${errors.join('\n- ')}\n请修正并只输出完整、合法的 JSON 对象。`,
    });
  }
  throw new ApiError('SCHEMA_INVALID', '模型输出两次都不符合结构要求，已丢弃（不展示残缺结果）。请重试。', 502, { errors: lastErrors });
}
