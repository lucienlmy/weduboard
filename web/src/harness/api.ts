// 教研工作台（Harness）前端接口客户端：模型路由配置、教学进度护栏卡、跨模块编排任务与教研技能。
import { ApiFailure, getAccessCode } from '../ai/api';
import type { Question } from '../ai/types';

export interface ProviderExtra {
  temperature?: number | null;
  responseFormat?: 'json_schema' | 'json_object' | 'none';
}

export interface AiProviderView {
  id: string;
  name: string;
  baseUrl: string;
  apiKeyMask: string;
  hasKey: boolean;
  allowEmptyKey: boolean;
  models: string[];
  extra: ProviderExtra;
  createdAt: number;
  updatedAt: number;
}

export interface SlotBinding {
  providerId: string;
  model: string;
}

export interface AiRoutingConfig {
  defaultSlot: SlotBinding | null;
  visionSlot: SlotBinding | null;
  reasoningSlot: SlotBinding | null;
  fastSlot: SlotBinding | null;
  imageSlot: SlotBinding | null;
  selfCheck: boolean | null;
}

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  allowEmptyKey: boolean;
  suggestedModels: string[];
  hint: string;
  category?: 'chat' | 'image';
}

export interface ResolvedSlotSummary {
  source: 'db' | 'env';
  providerId: string;
  providerName: string;
  model: string;
}

export interface ModelSettingsResponse {
  providers: AiProviderView[];
  routing: AiRoutingConfig;
  effectiveSelfCheck: boolean;
  envFallback: {
    configured: boolean;
    baseUrl: string;
    model: string;
    apiKeyMask: string;
  };
  resolved: {
    default: ResolvedSlotSummary | null;
    vision: ResolvedSlotSummary | null;
    reasoning: ResolvedSlotSummary | null;
    fast: ResolvedSlotSummary | null;
    image: ResolvedSlotSummary | null;
  };
  visionCapability?: import('../ai/types').VisionCapability;
  presets: ProviderPreset[];
}

export interface TeachingContextItem {
  id: string;
  name: string;
  subject: 'math' | 'physics' | 'chemistry';
  grade: string;
  textbook: string;
  allowedScope: string;
  forbiddenPoints: string[];
  styleRules: string;
  autoFigure: boolean;
  maxRepairs: number;
  isActive: boolean;
  updatedAt: number;
}

export interface BuiltinSkillInfo {
  id: string;
  name: string;
  subject: string;
  description: string;
  category: 'variant' | 'exam' | 'bank' | 'figure';
  defaultPrompt: string;
  builtin: boolean;
}

export interface HarnessProposal {
  kind: 'board_drafts' | 'paper_blueprint' | 'bank_curate';
  summary: string;
  questions?: Question[];
  paperDraft?: {
    title: string;
    subtitle: string;
    durationMinutes: number;
    items: {
      question: Question;
      score: number;
      sourceLabel: string;
    }[];
  };
  stats?: {
    repairedCount: number;
    figuredCount: number;
    bankPickedCount: number;
    boardScannedCount: number;
  };
}

export interface HarnessRunStep {
  at: number;
  stage: string;
  message: string;
}

export interface HarnessRunView {
  id: string;
  kind: 'generate' | 'orchestrate' | 'skill';
  skillId: string;
  goal: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  steps: HarnessRunStep[];
  proposal: HarnessProposal | null;
  stats: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

function headers(hasBody = false): Record<string, string> {
  const h: Record<string, string> = {};
  if (hasBody) h['Content-Type'] = 'application/json';
  const code = getAccessCode();
  if (code) h['X-Access-Code'] = code;
  return h;
}

async function reqJson<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { ...headers(init.body !== undefined), ...(init.headers as Record<string, string> | undefined) },
    cache: 'no-store',
  });
  if (!res.ok) {
    try {
      const j = await res.json();
      if (j?.error?.code) throw new ApiFailure(j.error.code, j.error.message ?? '请求失败', res.status);
    } catch (e) {
      if (e instanceof ApiFailure) throw e;
    }
    throw new ApiFailure(`HTTP_${res.status}`, `请求失败（HTTP ${res.status}）`, res.status);
  }
  return (await res.json()) as T;
}

export function getModelSettings(): Promise<ModelSettingsResponse> {
  return reqJson('/api/settings/models');
}

export function saveProvider(input: {
  id?: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  allowEmptyKey?: boolean;
  models: string[];
  extra?: ProviderExtra;
}): Promise<{ provider: AiProviderView; routing: AiRoutingConfig }> {
  return reqJson('/api/settings/models/providers', { method: 'PUT', body: JSON.stringify(input) });
}

export function removeProvider(id: string): Promise<{ ok: boolean; routing: AiRoutingConfig }> {
  return reqJson(`/api/settings/models/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function saveModelRouting(input: AiRoutingConfig): Promise<{ routing: AiRoutingConfig; effectiveSelfCheck: boolean }> {
  return reqJson('/api/settings/models/routing', { method: 'PUT', body: JSON.stringify(input) });
}

export function testModelConnection(input: {
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  allowEmptyKey?: boolean;
  model: string;
}): Promise<{ ok: boolean; latencyMs: number; replyPreview?: string; error?: string }> {
  return reqJson('/api/settings/models/test', { method: 'POST', body: JSON.stringify(input) });
}

export function scanProviderModels(input: {
  providerId?: string;
  baseUrl: string;
  apiKey?: string;
  allowEmptyKey?: boolean;
}): Promise<{ models: string[]; source: 'ollama' | 'openai' }> {
  return reqJson('/api/settings/models/scan', { method: 'POST', body: JSON.stringify(input) });
}

export function listTeachingContexts(subject?: string): Promise<{ items: TeachingContextItem[] }> {
  const qs = subject ? `?subject=${encodeURIComponent(subject)}` : '';
  return reqJson(`/api/settings/contexts${qs}`);
}

export function saveTeachingContext(input: {
  id?: string;
  name: string;
  subject: 'math' | 'physics' | 'chemistry';
  grade?: string;
  textbook?: string;
  allowedScope?: string;
  forbiddenPoints?: string[];
  styleRules?: string;
  autoFigure?: boolean;
  maxRepairs?: number;
  isActive?: boolean;
}): Promise<{ context: TeachingContextItem; items: TeachingContextItem[] }> {
  return reqJson('/api/settings/contexts', { method: 'PUT', body: JSON.stringify(input) });
}

export function activateTeachingContext(
  subject: 'math' | 'physics' | 'chemistry',
  id: string | null,
): Promise<{ active: TeachingContextItem | null; items: TeachingContextItem[] }> {
  return reqJson('/api/settings/contexts/activate', { method: 'POST', body: JSON.stringify({ subject, id }) });
}

export function deleteTeachingContext(id: string): Promise<{ ok: boolean }> {
  return reqJson(`/api/settings/contexts/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function getHarnessCatalog(subject?: string): Promise<{
  skills: BuiltinSkillInfo[];
  recentRuns: HarnessRunView[];
}> {
  const qs = subject ? `?subject=${encodeURIComponent(subject)}` : '';
  return reqJson(`/api/harness/catalog${qs}`);
}

export function saveCustomSkill(input: {
  id?: string;
  name: string;
  subject?: string;
  description?: string;
  promptRules: string;
  requireFigure?: boolean;
}): Promise<{ ok: boolean }> {
  return reqJson('/api/harness/skills', { method: 'PUT', body: JSON.stringify(input) });
}

export function deleteCustomSkill(id: string): Promise<{ ok: boolean }> {
  return reqJson(`/api/harness/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function runHarnessTaskStream(
  input: {
    idempotencyKey: string;
    goal: string;
    skillId?: string;
    boardId?: string;
    subject: string;
    grade?: string;
    selectedCardIds?: string[];
    autoFigure?: boolean;
  },
  handlers: {
    onStep?: (step: HarnessRunStep) => void;
    onProposal?: (proposal: HarnessProposal) => void;
  },
  signal: AbortSignal,
): Promise<HarnessProposal> {
  let res: Response;
  try {
    res = await fetch('/api/harness/orchestrate', {
      method: 'POST',
      headers: headers(true),
      body: JSON.stringify(input),
      signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new ApiFailure('ABORTED', '已取消');
    if (!navigator.onLine) throw new ApiFailure('OFFLINE', '当前处于离线状态，教研编排需要网络。');
    throw new ApiFailure('NETWORK', '无法连接 AI 服务（后端未启动或网络中断）。');
  }
  if (!res.ok || !res.body) {
    let msg = `请求失败（HTTP ${res.status}）`;
    let code = `HTTP_${res.status}`;
    try {
      const j = await res.json();
      if (j?.error?.message) msg = j.error.message;
      if (j?.error?.code) code = j.error.code;
    } catch {
      /* ignore */
    }
    throw new ApiFailure(code, msg, res.status);
  }

  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let ev = '';
  let dataLines: string[] = [];
  let finalProposal: HarnessProposal | null = null;
  let streamErr: ApiFailure | null = null;

  const dispatch = () => {
    if (!dataLines.length) {
      ev = '';
      return;
    }
    const raw = dataLines.join('\n');
    dataLines = [];
    const curEv = ev;
    ev = '';
    try {
      const parsed = JSON.parse(raw);
      if (curEv === 'step') handlers.onStep?.(parsed as HarnessRunStep);
      else if (curEv === 'proposal') {
        finalProposal = parsed as HarnessProposal;
        handlers.onProposal?.(finalProposal);
      } else if (curEv === 'error') {
        streamErr = new ApiFailure(parsed?.code ?? 'INTERNAL', parsed?.message ?? '任务执行失败');
      }
    } catch {
      /* ignore malformed SSE line */
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line === '') dispatch();
        else if (line.startsWith('event:')) ev = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw new ApiFailure('ABORTED', '已取消');
    if (e instanceof ApiFailure) throw e;
    throw new ApiFailure('NETWORK', '与 AI 服务的连接中断，请检查网络或后端状态后重试。');
  }
  if (dataLines.length) dispatch();
  if (streamErr) throw streamErr;
  if (!finalProposal) throw new ApiFailure('INTERNAL', '任务结束但未生成可用结果，请重试。');
  return finalProposal;
}

export interface TokenPrice {
  currency: 'USD' | 'CNY';
  input: number;
  output: number;
}

export interface TokenUsageRow {
  reference: TokenPrice | null;
  customPrice: TokenPrice | null;
  subscription: boolean;
  providerId: string;
  providerName: string;
  model: string;
  calls: number;
  unreported: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  lastDay: string;
}

export function getTokenUsage(days: number): Promise<{ rows: TokenUsageRow[]; priceDate: string }> {
  return reqJson(`/api/settings/models/usage?days=${days}`);
}

export function saveTokenPrice({ providerId, model }: TokenUsageRow, price: TokenPrice | null) {
  return reqJson('/api/settings/models/usage/price', {
    method: 'PUT', body: JSON.stringify({ providerId, model, price }),
  });
}
