// Harness 持久化仓库：封装 v12 新增的多模型供应商、三槽位路由、教学进度护栏卡、运行轨迹与自定义教研技能。
import { randomBytes } from 'node:crypto';
import type { ResponseFormatMode } from '../config.js';
import type { Repo } from '../storage/repo.js';
import { decryptSecret, encryptSecret, maskApiKey, resolveMasterKey } from './crypto.js';

export type ModelRole = 'default' | 'vision' | 'reasoning' | 'fast' | 'image';

export interface ProviderExtra {
  temperature?: number | null;
  responseFormat?: ResponseFormatMode;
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

export interface AiProviderSecret extends AiProviderView {
  apiKey: string;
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
  /** 可选：专用 AI 生图模型槽位（不回退到文本主模型） */
  imageSlot: SlotBinding | null;
  /** null 表示沿用环境变量默认；boolean 表示界面显式开关独立盲算自检 */
  selfCheck: boolean | null;
}

export interface TeachingContextRecord {
  id: string;
  name: string;
  subject: string;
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

export interface HarnessStepLog {
  at: number;
  stage: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface HarnessRunRecord {
  id: string;
  kind: 'generate' | 'orchestrate' | 'skill';
  skillId: string;
  goal: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  steps: HarnessStepLog[];
  proposal: unknown;
  stats: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface CustomSkillSpec {
  type?: string;
  difficulty?: string;
  count?: number;
  promptRules: string;
  forbiddenPoints?: string[];
  requireFigure?: boolean;
}

export interface CustomSkillRecord {
  id: string;
  name: string;
  subject: string;
  description: string;
  spec: CustomSkillSpec;
  updatedAt: number;
}

const DEFAULT_ROUTING: AiRoutingConfig = {
  defaultSlot: null,
  visionSlot: null,
  reasoningSlot: null,
  fastSlot: null,
  imageSlot: null,
  selfCheck: null,
};

function safeJson<T>(raw: string | undefined | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function parseSlot(raw: unknown): SlotBinding | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = String((raw as { providerId?: unknown }).providerId ?? '').trim();
  const m = String((raw as { model?: unknown }).model ?? '').trim();
  return p && m ? { providerId: p, model: m } : null;
}

export class HarnessStore {
  constructor(readonly repo: Repo) {}

  private get db() {
    return this.repo.db;
  }

  private masterKey(): Buffer {
    return resolveMasterKey(this.repo.dbPath);
  }

  // ===================== 模型供应商与路由 =====================

  addTokenUsage(
    ep: { providerId: string; providerName: string; model: string },
    input: number, output: number, total: number, unreported: boolean, cachedInput = 0,
  ) {
    this.db.prepare(`
      INSERT INTO ai_token_usage (day, provider_id, provider_name, model, calls, unreported, input_tokens, output_tokens, total_tokens, cached_input_tokens)
      VALUES (date('now', 'localtime'), ?, ?, ?, 1, ?, ?, ?, ?, ?)
      ON CONFLICT(day, provider_id, model) DO UPDATE SET
        provider_name = excluded.provider_name, calls = calls + 1,
        unreported = unreported + excluded.unreported,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        cached_input_tokens = cached_input_tokens + excluded.cached_input_tokens
    `).run(ep.providerId, ep.providerName, ep.model, Number(unreported), input, output, total, cachedInput);
  }

  setTokenPrice(providerId: string, model: string, price: { currency: 'USD' | 'CNY'; input: number; output: number } | null) {
    const key = 'token-price:' + JSON.stringify([providerId, model]);
    if (price === null) {
      this.db.prepare('DELETE FROM ai_settings WHERE key = ?').run(key);
    } else {
      this.db.prepare('INSERT INTO ai_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, JSON.stringify(price));
    }
  }

  tokenUsage(days: number) {
    // 服务删除后仍保留历史名称，改名后优先显示当前名称。
    return this.db.prepare(`
      SELECT u.provider_id AS providerId, COALESCE(p.name, u.provider_name) AS providerName, u.model,
        SUM(u.calls) AS calls, SUM(u.unreported) AS unreported,
        SUM(u.input_tokens) AS inputTokens, SUM(u.output_tokens) AS outputTokens, SUM(u.total_tokens) AS totalTokens,
        SUM(u.cached_input_tokens) AS cachedInputTokens,
        MAX(u.day) AS lastDay, p.base_url AS baseUrl, price.value AS priceJson
      FROM ai_token_usage u LEFT JOIN ai_providers p ON p.id = u.provider_id
      LEFT JOIN ai_settings price ON price.key = 'token-price:' || json_array(u.provider_id, u.model)
      WHERE u.day BETWEEN COALESCE(date('now', 'localtime', ?), '0000-01-01') AND date('now', 'localtime')
      GROUP BY u.provider_id, u.model
      ORDER BY totalTokens DESC, calls DESC, u.model
    `).all(days ? `-${days - 1} days` : null);
  }

  listProviders(): AiProviderView[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, base_url, api_key_enc, api_key_mask, allow_empty_key, models_json, extra_json, created_at, updated_at FROM ai_providers ORDER BY created_at ASC',
      )
      .all() as {
      id: string;
      name: string;
      base_url: string;
      api_key_enc: string;
      api_key_mask: string;
      allow_empty_key: number;
      models_json: string;
      extra_json: string;
      created_at: number;
      updated_at: number;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      apiKeyMask: r.api_key_mask,
      hasKey: Boolean(r.api_key_enc),
      allowEmptyKey: Boolean(r.allow_empty_key),
      models: safeJson<string[]>(r.models_json, []).filter((m) => typeof m === 'string' && m.trim()),
      extra: safeJson<ProviderExtra>(r.extra_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  getProviderSecret(id: string): AiProviderSecret | null {
    const r = this.db
      .prepare(
        'SELECT id, name, base_url, api_key_enc, api_key_mask, allow_empty_key, models_json, extra_json, created_at, updated_at FROM ai_providers WHERE id = ?',
      )
      .get(id) as
      | {
          id: string;
          name: string;
          base_url: string;
          api_key_enc: string;
          api_key_mask: string;
          allow_empty_key: number;
          models_json: string;
          extra_json: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!r) return null;
    let apiKey = '';
    if (r.api_key_enc) {
      try {
        apiKey = decryptSecret(r.api_key_enc, this.masterKey());
      } catch {
        apiKey = '';
      }
    }
    return {
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      apiKey,
      apiKeyMask: r.api_key_mask,
      hasKey: Boolean(apiKey),
      allowEmptyKey: Boolean(r.allow_empty_key),
      models: safeJson<string[]>(r.models_json, []).filter((m) => typeof m === 'string' && m.trim()),
      extra: safeJson<ProviderExtra>(r.extra_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  upsertProvider(input: {
    id?: string;
    name: string;
    baseUrl: string;
    /** undefined 表示保留原密钥；空串在 allowEmptyKey 或显式清空时写入空密钥 */
    apiKey?: string;
    allowEmptyKey?: boolean;
    models: string[];
    extra?: ProviderExtra;
  }): AiProviderView {
    const now = Date.now();
    const id = input.id?.trim() || `prov_${randomBytes(6).toString('hex')}`;
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const models = [...new Set(input.models.map((m) => m.trim()).filter(Boolean))];
    const existing = this.db
      .prepare('SELECT api_key_enc, api_key_mask, allow_empty_key, created_at FROM ai_providers WHERE id = ?')
      .get(id) as { api_key_enc: string; api_key_mask: string; allow_empty_key: number; created_at: number } | undefined;

    const allowEmpty = input.allowEmptyKey ?? Boolean(existing?.allow_empty_key);
    let keyEnc = existing?.api_key_enc ?? '';
    let keyMask = existing?.api_key_mask ?? (allowEmpty ? '无需密钥（本地服务）' : '');

    if (input.apiKey !== undefined) {
      const plain = input.apiKey.trim();
      keyEnc = plain ? encryptSecret(plain, this.masterKey()) : '';
      keyMask = maskApiKey(plain, allowEmpty);
    } else if (allowEmpty && !keyEnc) {
      keyMask = '无需密钥（本地服务）';
    }

    const createdAt = existing?.created_at ?? now;
    const extra = input.extra ?? {};

    this.repo.tx(() => {
      this.db
        .prepare(
          `INSERT INTO ai_providers (id, name, base_url, api_key_enc, api_key_mask, allow_empty_key, models_json, extra_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             base_url = excluded.base_url,
             api_key_enc = excluded.api_key_enc,
             api_key_mask = excluded.api_key_mask,
             allow_empty_key = excluded.allow_empty_key,
             models_json = excluded.models_json,
             extra_json = excluded.extra_json,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.name.trim(),
          baseUrl,
          keyEnc,
          keyMask,
          allowEmpty ? 1 : 0,
          JSON.stringify(models),
          JSON.stringify(extra),
          createdAt,
          now,
        );

      // 若当前没有默认路由且新供应商为对话模型，自动挂载主模型；若为纯文生图模型且生图槽位为空，自动挂载到 AI 生图槽位
      const curRouting = this.getRouting();
      if (models.length > 0 && (keyEnc || allowEmpty)) {
        const isImgOnly = /(dall-e|gpt-image|qwen-image|flux|kolors|cogview|seedream|wanx|wan\d+\.\d+-(?:t2i|image)|stable-diffusion|sdxl|imagen|midjourney|jimeng|ideogram|recraft)/i.test(
          models[0],
        );
        const syncSlot = (slot: SlotBinding | null): SlotBinding | null =>
          slot && slot.providerId === id && !models.includes(slot.model) ? { providerId: id, model: models[0] } : slot;
        const nextDefault = curRouting.defaultSlot
          ? syncSlot(curRouting.defaultSlot)
          : isImgOnly
            ? null
            : { providerId: id, model: models[0] };
        const nextVision = syncSlot(curRouting.visionSlot);
        const nextReasoning = syncSlot(curRouting.reasoningSlot);
        const nextFast = syncSlot(curRouting.fastSlot);
        const nextImage = curRouting.imageSlot
          ? syncSlot(curRouting.imageSlot)
          : isImgOnly
            ? { providerId: id, model: models[0] }
            : null;
        const changed =
          nextDefault?.providerId !== curRouting.defaultSlot?.providerId ||
          nextDefault?.model !== curRouting.defaultSlot?.model ||
          nextVision?.model !== curRouting.visionSlot?.model ||
          nextReasoning?.model !== curRouting.reasoningSlot?.model ||
          nextFast?.model !== curRouting.fastSlot?.model ||
          nextImage?.providerId !== curRouting.imageSlot?.providerId ||
          nextImage?.model !== curRouting.imageSlot?.model;
        if (changed) {
          this.setRouting({
            ...curRouting,
            defaultSlot: nextDefault,
            visionSlot: nextVision,
            reasoningSlot: nextReasoning,
            fastSlot: nextFast,
            imageSlot: nextImage,
          });
        }
      }
    });

    return this.listProviders().find((p) => p.id === id)!;
  }

  deleteProvider(id: string): boolean {
    return this.repo.tx(() => {
      const res = this.db.prepare('DELETE FROM ai_providers WHERE id = ?').run(id);
      if (res.changes > 0) {
        const cur = this.getRouting();
        const clean = (s: SlotBinding | null) => (s?.providerId === id ? null : s);
        let nextDefault = clean(cur.defaultSlot);
        if (!nextDefault) {
          const remain = this.listProviders().find((p) => p.models.length > 0 && (p.hasKey || p.allowEmptyKey));
          if (remain) nextDefault = { providerId: remain.id, model: remain.models[0] };
        }
        this.setRouting({
          defaultSlot: nextDefault,
          visionSlot: clean(cur.visionSlot),
          reasoningSlot: clean(cur.reasoningSlot),
          fastSlot: clean(cur.fastSlot),
          imageSlot: clean(cur.imageSlot),
          selfCheck: cur.selfCheck,
        });
      }
      return res.changes > 0;
    });
  }

  getRouting(): AiRoutingConfig {
    const row = this.db.prepare('SELECT value FROM ai_settings WHERE key = ?').get('routing') as { value: string } | undefined;
    const raw = safeJson<Record<string, unknown>>(row?.value, {});
    return {
      defaultSlot: parseSlot(raw.defaultSlot),
      visionSlot: parseSlot(raw.visionSlot),
      reasoningSlot: parseSlot(raw.reasoningSlot),
      fastSlot: parseSlot(raw.fastSlot),
      imageSlot: parseSlot(raw.imageSlot),
      selfCheck: typeof raw.selfCheck === 'boolean' ? raw.selfCheck : null,
    };
  }

  setRouting(cfg: AiRoutingConfig): AiRoutingConfig {
    const normalized: AiRoutingConfig = {
      defaultSlot: parseSlot(cfg.defaultSlot),
      visionSlot: parseSlot(cfg.visionSlot),
      reasoningSlot: parseSlot(cfg.reasoningSlot),
      fastSlot: parseSlot(cfg.fastSlot),
      imageSlot: parseSlot(cfg.imageSlot),
      selfCheck: typeof cfg.selfCheck === 'boolean' ? cfg.selfCheck : null,
    };
    this.db
      .prepare('INSERT INTO ai_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('routing', JSON.stringify(normalized));
    return normalized;
  }

  // ===================== 教学进度护栏卡 (Teaching Context) =====================

  listTeachingContexts(subject?: string): TeachingContextRecord[] {
    const rows = (subject
      ? this.db
          .prepare('SELECT * FROM teaching_contexts WHERE subject = ? ORDER BY is_active DESC, updated_at DESC')
          .all(subject)
      : this.db.prepare('SELECT * FROM teaching_contexts ORDER BY subject ASC, is_active DESC, updated_at DESC').all()) as {
      id: string;
      name: string;
      subject: string;
      grade: string;
      textbook: string;
      allowed_scope: string;
      forbidden_points_json: string;
      style_rules: string;
      auto_figure: number;
      max_repairs: number;
      is_active: number;
      updated_at: number;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      subject: r.subject,
      grade: r.grade,
      textbook: r.textbook,
      allowedScope: r.allowed_scope,
      forbiddenPoints: safeJson<string[]>(r.forbidden_points_json, []).filter(Boolean),
      styleRules: r.style_rules,
      autoFigure: Boolean(r.auto_figure),
      maxRepairs: Math.min(2, Math.max(0, Number(r.max_repairs ?? 2))),
      isActive: Boolean(r.is_active),
      updatedAt: r.updated_at,
    }));
  }

  getActiveTeachingContext(subject: string): TeachingContextRecord | null {
    const list = this.listTeachingContexts(subject);
    return list.find((c) => c.isActive) ?? null;
  }

  getTeachingContextById(id: string): TeachingContextRecord | null {
    return this.listTeachingContexts().find((c) => c.id === id) ?? null;
  }

  upsertTeachingContext(input: {
    id?: string;
    name: string;
    subject: string;
    grade?: string;
    textbook?: string;
    allowedScope?: string;
    forbiddenPoints?: string[];
    styleRules?: string;
    autoFigure?: boolean;
    maxRepairs?: number;
    isActive?: boolean;
  }): TeachingContextRecord {
    const now = Date.now();
    const id = input.id?.trim() || `tctx_${randomBytes(6).toString('hex')}`;
    const subject = input.subject.trim() || 'math';
    const forbidden = [...new Set((input.forbiddenPoints ?? []).map((p) => p.trim()).filter(Boolean))].slice(0, 30);
    const maxRepairs = Math.min(2, Math.max(0, Math.round(input.maxRepairs ?? 2)));
    const autoFigure = input.autoFigure ?? true;
    const isActive = input.isActive ?? false;

    this.repo.tx(() => {
      if (isActive) {
        this.db.prepare('UPDATE teaching_contexts SET is_active = 0 WHERE subject = ?').run(subject);
      }
      this.db
        .prepare(
          `INSERT INTO teaching_contexts (id, name, subject, grade, textbook, allowed_scope, forbidden_points_json, style_rules, auto_figure, max_repairs, is_active, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             name = excluded.name,
             subject = excluded.subject,
             grade = excluded.grade,
             textbook = excluded.textbook,
             allowed_scope = excluded.allowed_scope,
             forbidden_points_json = excluded.forbidden_points_json,
             style_rules = excluded.style_rules,
             auto_figure = excluded.auto_figure,
             max_repairs = excluded.max_repairs,
             is_active = excluded.is_active,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          input.name.trim(),
          subject,
          (input.grade ?? '').trim(),
          (input.textbook ?? '').trim(),
          (input.allowedScope ?? '').trim(),
          JSON.stringify(forbidden),
          (input.styleRules ?? '').trim(),
          autoFigure ? 1 : 0,
          maxRepairs,
          isActive ? 1 : 0,
          now,
        );
    });
    return this.getTeachingContextById(id)!;
  }

  activateTeachingContext(subject: string, id: string | null): TeachingContextRecord | null {
    this.repo.tx(() => {
      this.db.prepare('UPDATE teaching_contexts SET is_active = 0 WHERE subject = ?').run(subject);
      if (id) {
        this.db.prepare('UPDATE teaching_contexts SET is_active = 1, updated_at = ? WHERE id = ? AND subject = ?').run(Date.now(), id, subject);
      }
    });
    return this.getActiveTeachingContext(subject);
  }

  deleteTeachingContext(id: string): boolean {
    return this.db.prepare('DELETE FROM teaching_contexts WHERE id = ?').run(id).changes > 0;
  }

  // ===================== Harness 运行记录与轨迹 =====================

  createRun(input: { id?: string; kind: HarnessRunRecord['kind']; skillId?: string; goal: string }): HarnessRunRecord {
    const now = Date.now();
    const id = input.id ?? `hrun_${randomBytes(7).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO harness_runs (id, kind, skill_id, goal, status, steps_json, proposal_json, stats_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'running', '[]', 'null', '{}', ?, ?)`,
      )
      .run(id, input.kind, input.skillId ?? '', input.goal.slice(0, 500), now, now);
    // 保留最近 100 条运行记录，防止数据库无界膨胀
    this.db.exec(
      `DELETE FROM harness_runs WHERE id NOT IN (SELECT id FROM harness_runs ORDER BY created_at DESC LIMIT 100)`,
    );
    return this.getRun(id)!;
  }

  appendRunStep(id: string, step: Omit<HarnessStepLog, 'at'> & { at?: number }) {
    const cur = this.getRun(id);
    if (!cur) return;
    const steps = [...cur.steps, { at: step.at ?? Date.now(), stage: step.stage, message: step.message, ...(step.detail ? { detail: step.detail } : {}) }];
    this.db.prepare('UPDATE harness_runs SET steps_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(steps), Date.now(), id);
  }

  finishRun(
    id: string,
    status: Exclude<HarnessRunRecord['status'], 'running'>,
    opts: { proposal?: unknown; stats?: Record<string, unknown> } = {},
  ) {
    this.db
      .prepare('UPDATE harness_runs SET status = ?, proposal_json = ?, stats_json = ?, updated_at = ? WHERE id = ?')
      .run(status, JSON.stringify(opts.proposal ?? null), JSON.stringify(opts.stats ?? {}), Date.now(), id);
  }

  getRun(id: string): HarnessRunRecord | null {
    const r = this.db.prepare('SELECT * FROM harness_runs WHERE id = ?').get(id) as
      | {
          id: string;
          kind: HarnessRunRecord['kind'];
          skill_id: string;
          goal: string;
          status: HarnessRunRecord['status'];
          steps_json: string;
          proposal_json: string;
          stats_json: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      kind: r.kind,
      skillId: r.skill_id,
      goal: r.goal,
      status: r.status,
      steps: safeJson<HarnessStepLog[]>(r.steps_json, []),
      proposal: safeJson<unknown>(r.proposal_json, null),
      stats: safeJson<Record<string, unknown>>(r.stats_json, {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  listRecentRuns(limit = 20): HarnessRunRecord[] {
    const rows = this.db
      .prepare('SELECT id FROM harness_runs ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(50, Math.max(1, limit))) as { id: string }[];
    return rows.map((r) => this.getRun(r.id)).filter((x): x is HarnessRunRecord => Boolean(x));
  }

  // ===================== 自定义教研 Skills =====================

  listCustomSkills(subject?: string): CustomSkillRecord[] {
    const rows = (subject && subject !== 'all'
      ? this.db
          .prepare("SELECT * FROM custom_skills WHERE subject = ? OR subject = 'all' ORDER BY updated_at DESC")
          .all(subject)
      : this.db.prepare('SELECT * FROM custom_skills ORDER BY updated_at DESC').all()) as {
      id: string;
      name: string;
      subject: string;
      description: string;
      spec_json: string;
      updated_at: number;
    }[];
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      subject: r.subject,
      description: r.description,
      spec: safeJson<CustomSkillSpec>(r.spec_json, { promptRules: '' }),
      updatedAt: r.updated_at,
    }));
  }

  upsertCustomSkill(input: {
    id?: string;
    name: string;
    subject?: string;
    description?: string;
    spec: CustomSkillSpec;
  }): CustomSkillRecord {
    const now = Date.now();
    const id = input.id?.trim() || `cskill_${randomBytes(6).toString('hex')}`;
    this.db
      .prepare(
        `INSERT INTO custom_skills (id, name, subject, description, spec_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           subject = excluded.subject,
           description = excluded.description,
           spec_json = excluded.spec_json,
           updated_at = excluded.updated_at`,
      )
      .run(id, input.name.trim(), (input.subject ?? 'all').trim(), (input.description ?? '').trim(), JSON.stringify(input.spec), now);
    return this.listCustomSkills().find((s) => s.id === id)!;
  }

  deleteCustomSkill(id: string): boolean {
    return this.db.prepare('DELETE FROM custom_skills WHERE id = ?').run(id).changes > 0;
  }
}
