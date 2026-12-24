// 跨模块备课任务编排器（Orchestrator Harness）：
// 挂载受控教研工具链（Board 只读 + Bank 检索 + Verifier 命题配图闭环 + Staging 提案输出），绝不静默覆盖正式板书/题库/试卷。
import { z } from 'zod';
import type { LlmCtx } from '../llm.js';
import { chatJson } from '../llm.js';
import type { FigureResult } from '../routes/figure.js';
import { DIFFICULTIES, QUESTION_TYPES, type GenerateRequest } from '../schemas.js';
import { normalizeKnowledgePoints } from '../shared/knowledge.js';
import { isOpenType, SUBJECTS, subjectOf } from '../shared/subjects.js';
import type { Repo } from '../storage/repo.js';
import { assembleTeachingContextBlock, generateVerifiedQuestion, type VerifiedQuestion } from './questionLoop.js';
import { findSkillById } from './skills.js';
import type { HarnessStore } from './store.js';

export interface OrchestrateRequest {
  idempotencyKey: string;
  goal: string;
  skillId?: string;
  boardId?: string;
  subject: string;
  grade?: string;
  selectedCardIds?: string[];
  autoFigure?: boolean;
}

export interface StagedQuestionItem {
  question: VerifiedQuestion;
  autoFigure?: FigureResult;
  score?: number;
  sourceLabel?: string;
}

export interface OrchestrateProposal {
  kind: 'board_drafts' | 'paper_blueprint' | 'bank_curate';
  summary: string;
  items: StagedQuestionItem[];
  paperMeta?: {
    title: string;
    subtitle: string;
    durationMinutes: number;
  };
  stats: {
    repairedCount: number;
    figuredCount: number;
    bankPickedCount: number;
    boardScannedCount: number;
  };
}

const planSchema = z.object({
  mode: z.enum(['board_drafts', 'paper_blueprint', 'bank_curate']),
  title: z.string().max(60).default('随堂检测卷'),
  durationMinutes: z.number().int().min(15).max(150).default(45),
  points: z.array(z.string().min(1).max(20)).max(6).default([]),
  bankPickCount: z.number().int().min(0).max(8).default(2),
  generateSpecs: z
    .array(
      z.object({
        type: z.enum(QUESTION_TYPES),
        difficulty: z.enum(DIFFICULTIES),
        score: z.number().min(1).max(100).default(15),
        focus: z.string().max(120).default(''),
      }),
    )
    .max(5)
    .default([]),
  rationale: z.string().max(200).default(''),
});

interface BoardCardExtract {
  id: string;
  boardTitle: string;
  reviewed: boolean;
  question: VerifiedQuestion;
}

function readBoardCards(repo: Repo, boardId?: string, selectedIds?: string[]): BoardCardExtract[] {
  const out: BoardCardExtract[] = [];
  const targetBoards: { id: string; title: string }[] = [];

  if (boardId) {
    const b = repo.getBoard(boardId);
    if (b) {
      const raw = b.board as { id: string; title?: string };
      targetBoards.push({ id: raw.id, title: raw.title || '当前板书' });
    }
  }
  if (!targetBoards.length) {
    for (const s of repo.listBoards().slice(0, 3)) {
      targetBoards.push({ id: s.id, title: s.title || '未命名板书' });
    }
  }

  const selSet = selectedIds?.length ? new Set(selectedIds) : null;
  for (const tb of targetBoards) {
    const b = repo.getBoard(tb.id)?.board as { cards?: unknown[] } | undefined;
    if (!Array.isArray(b?.cards)) continue;
    for (const rawCard of b.cards) {
      const c = rawCard as { id?: unknown; reviewed?: unknown; demo?: unknown; tutorial?: unknown; question?: Record<string, unknown> };
      if (!c || c.demo || c.tutorial || typeof c.id !== 'string' || !c.question) continue;
      if (selSet && !selSet.has(c.id)) continue;
      const q = c.question;
      if (typeof q.stem !== 'string' || !q.stem.trim()) continue;
      out.push({
        id: c.id,
        boardTitle: tb.title,
        reviewed: Boolean(c.reviewed),
        question: {
          type: (QUESTION_TYPES.includes(q.type as never) ? q.type : '单选') as VerifiedQuestion['type'],
          stem: String(q.stem),
          options: Array.isArray(q.options)
            ? q.options.map((o: { label?: unknown; text?: unknown }) => ({ label: String(o.label ?? ''), text: String(o.text ?? '') }))
            : [],
          answer: String(q.answer ?? ''),
          explanation: String(q.explanation ?? ''),
          sourceRegionIds: [],
          checks: [],
          knowledgePoints: normalizeKnowledgePoints(q.knowledgePoints, 4),
          needsFigure: Boolean((q.figure as { required?: unknown } | undefined)?.required),
        },
      });
    }
  }
  return out;
}

function normalizeScoresTo100(items: StagedQuestionItem[]): StagedQuestionItem[] {
  if (!items.length) return items;
  const rawTotal = items.reduce((s, it) => s + (it.score ?? 10), 0);
  if (rawTotal === 100) return items;
  let running = 0;
  return items.map((it, idx) => {
    if (idx === items.length - 1) {
      return { ...it, score: Math.max(2, 100 - running) };
    }
    const scaled = Math.max(2, Math.round(((it.score ?? 10) / Math.max(1, rawTotal)) * 100));
    running += scaled;
    return { ...it, score: scaled };
  });
}

export async function runOrchestratorTask(opts: {
  llmCtx: LlmCtx;
  req: OrchestrateRequest;
  repo: Repo;
  store: HarnessStore;
  onStep: (stage: string, message: string) => void;
}): Promise<OrchestrateProposal> {
  const { llmCtx, req, repo, store, onStep } = opts;
  const subj = subjectOf(req.subject);
  const subjMeta = SUBJECTS[subj];
  const grade = req.grade?.trim() || (subj === 'chemistry' ? '九年级' : '八年级');
  const teachingCtx = store.getActiveTeachingContext(subj);
  const skill = findSkillById(store, req.skillId);

  onStep('inspecting', '正在扫描当前白板题卡、本地题库与教学进度护栏…');
  const boardCards = readBoardCards(repo, req.boardId, req.selectedCardIds);
  const bankSummary = repo.listBank({ subject: subj, limit: 20 });
  const inferredPoints = [
    ...new Set([
      ...boardCards.flatMap((c) => c.question.knowledgePoints),
      ...bankSummary.knowledgePoints.slice(0, 6),
    ]),
  ].slice(0, 8);

  // 快速模式：纯板书好题归档提案无需浪费大模型大量推理即可精准整理（若无题卡再降级生成）
  if (skill?.preferredMode === 'bank_curate' && boardCards.length > 0 && !/新出|生成|组卷/.test(req.goal)) {
    onStep('curating', `已从白板扫描到 ${boardCards.length} 道题卡，正在整理入库提案…`);
    const curated = boardCards.slice(0, 12).map<StagedQuestionItem>((c) => ({
      question: c.question,
      sourceLabel: `${c.boardTitle}${c.reviewed ? '（已核对）' : '（待审核）'}`,
    }));
    return {
      kind: 'bank_curate',
      summary: `从「${boardCards[0].boardTitle}」整理出 ${curated.length} 道可归档题目预览`,
      items: curated,
      stats: {
        repairedCount: 0,
        figuredCount: 0,
        bankPickedCount: 0,
        boardScannedCount: boardCards.length,
      },
    };
  }

  onStep('planning', `正在结合${teachingCtx ? `「${teachingCtx.name}」护栏` : `${subjMeta.label}课标`}规划执行步骤…`);

  const plannerSystem = `你是 WeduBoard 桌面教研工作台的任务编排器（Orchestrator）。
请根据老师的目标、当前白板已有题卡摘要与本地题库概况，规划一个结构化执行方案：
- mode 选择：
  - "paper_blueprint"：当老师提到组卷、小测、周测、试卷、套题、100分等；
  - "bank_curate"：当老师明确要求把现有题目整理归档进题库；
  - "board_drafts"：其他情况（出变式、压轴题、巩固题放到白板上）。
- points：提取 1–5 个核心规范知识点名称（每个不超过 12 字）；
- bankPickCount：若 mode="paper_blueprint"，可从本地题库优先挑选 0–6 道现成题，其余在 generateSpecs 中新出（generateSpecs 最多 4 道，避免等待过久；若题库为空则新出 3–4 道构成精炼小测）；若 mode="board_drafts"，generateSpecs 规划 1–3 道新题。
- type 只能从 [${QUESTION_TYPES.join(', ')}] 中选；difficulty 从 [基础, 中等, 提高] 中选。
${assembleTeachingContextBlock(teachingCtx)}
只输出合法 JSON 对象。`;

  const workspaceBrief = {
    goal: req.goal,
    selectedSkill: skill ? { name: skill.name, preferredMode: skill.preferredMode, rules: skill.promptRules } : null,
    subject: subj,
    grade,
    boardCardCount: boardCards.length,
    boardSampleStems: boardCards.slice(0, 4).map((c) => ({ type: c.question.type, stem: c.question.stem.slice(0, 120), kps: c.question.knowledgePoints })),
    bankTotal: bankSummary.total,
    availablePoints: inferredPoints,
  };

  const plan = await chatJson(llmCtx, {
    role: 'reasoning',
    system: plannerSystem,
    userText: `<workspace_context>\n${JSON.stringify(workspaceBrief)}\n</workspace_context>\n只输出 JSON。`,
    schema: planSchema,
    schemaName: 'orchestrate_plan',
  });

  const mode = skill?.preferredMode && !/组卷|小测|试卷/.test(req.goal) ? skill.preferredMode : plan.mode;
  const targetPoints = normalizeKnowledgePoints(plan.points.length ? plan.points : inferredPoints, 6);
  const effectivePoints = targetPoints.length ? targetPoints : [subj === 'physics' ? '力学综合' : subj === 'chemistry' ? '化学方程式' : '综合应用'];

  const staged: StagedQuestionItem[] = [];
  const avoidStems: string[] = boardCards.map((c) => c.question.stem.slice(0, 300));
  let bankPickedCount = 0;

  // 若是组卷模式，优先从板书已核对题 + 本地题库挑选现成优质题
  if (mode === 'paper_blueprint') {
    for (const bc of boardCards.filter((c) => c.reviewed).slice(0, 2)) {
      staged.push({
        question: bc.question,
        score: isOpenType(bc.question.type) ? 20 : 10,
        sourceLabel: `白板·${bc.boardTitle}`,
      });
    }
    if (plan.bankPickCount > 0 && bankSummary.total > 0) {
      onStep('bank_search', `正在从本地题库检索「${effectivePoints.join('、')}」相关好题…`);
      const picked = repo.pickBankForPlan({
        subject: subj,
        grade,
        points: effectivePoints,
        types: [...subjMeta.types],
        count: plan.bankPickCount,
      });
      for (const bq of picked.picked) {
        const qObj = bq.question as Record<string, unknown>;
        if (typeof qObj.stem !== 'string') continue;
        bankPickedCount++;
        avoidStems.push(qObj.stem.slice(0, 300));
        staged.push({
          question: {
            type: (QUESTION_TYPES.includes(bq.type as never) ? bq.type : '单选') as VerifiedQuestion['type'],
            stem: String(qObj.stem),
            options: Array.isArray(qObj.options)
              ? qObj.options.map((o: { label?: unknown; text?: unknown }) => ({ label: String(o.label ?? ''), text: String(o.text ?? '') }))
              : [],
            answer: String(qObj.answer ?? ''),
            explanation: String(qObj.explanation ?? ''),
            sourceRegionIds: [],
            checks: [],
            knowledgePoints: normalizeKnowledgePoints(qObj.knowledgePoints, 4),
            needsFigure: false,
          },
          score: isOpenType(bq.type) ? 20 : 10,
          sourceLabel: `题库（${bq.reviewed ? '已核对' : '题库'}）`,
        });
      }
    }
  }

  const specs =
    plan.generateSpecs.length > 0
      ? plan.generateSpecs
      : [
          { type: '单选' as const, difficulty: '基础' as const, score: 15, focus: req.goal.slice(0, 80) },
          { type: '填空' as const, difficulty: '中等' as const, score: 15, focus: req.goal.slice(0, 80) },
          { type: '解答' as const, difficulty: '提高' as const, score: 30, focus: req.goal.slice(0, 80) },
        ];

  let repairedCount = 0;
  let figuredCount = 0;

  const sourceSamples = boardCards.slice(0, 3).map((c) => ({
    type: c.question.type,
    stem: c.question.stem.slice(0, 1200),
    options: c.question.options.slice(0, 6),
    knowledgePoints: c.question.knowledgePoints.slice(0, 4),
    figure: '',
  }));

  for (let i = 0; i < specs.length; i++) {
    const sp = specs[i];
    onStep('generating', `正在命题第 ${i + 1}/${specs.length} 道新题（${sp.type} · ${sp.difficulty}）…`);

    const synthReq: GenerateRequest = {
      idempotencyKey: `${req.idempotencyKey}_s${i}`,
      compose:
        sourceSamples.length >= 2
          ? { kind: 'synthesis', points: effectivePoints.slice(0, 6), sources: sourceSamples }
          : { kind: 'knowledge', points: effectivePoints.slice(0, 6), sources: [] },
      params: {
        grade,
        subject: subj,
        type: sp.type,
        types: [sp.type],
        difficulty: sp.difficulty,
        count: 1,
        goal: (sp.focus || req.goal).slice(0, 200),
        extra: (skill?.promptRules ?? '').slice(0, 280),
      },
      avoidStems: avoidStems.slice(-10),
    };

    const effectiveCtx =
      req.autoFigure !== undefined && teachingCtx
        ? { ...teachingCtx, autoFigure: req.autoFigure }
        : teachingCtx;

    const res = await generateVerifiedQuestion({
      llmCtx,
      body: synthReq,
      index: i,
      total: specs.length,
      expectedType: sp.type,
      avoidStems,
      bankSources: [],
      bankRefs: [],
      teachingCtx: effectiveCtx,
      harnessStore: store,
      customSkillRules: skill?.promptRules,
      onProgress: (st, msg) => onStep(st, msg),
    });

    repairedCount += res.repairedRounds;
    if (res.autoFigure) figuredCount++;
    avoidStems.push(res.question.stem.slice(0, 300));

    staged.push({
      question: res.question,
      ...(res.autoFigure ? { autoFigure: res.autoFigure } : {}),
      score: sp.score,
      sourceLabel: 'Harness 审校新出',
    });

    // AI 教研编排新出题目的知识点自动收录到知识点库
    if (res.question.knowledgePoints.length) {
      try {
        repo.upsertKnowledgePoints({
          points: res.question.knowledgePoints,
          subject: subj,
          grade,
          source: 'ai_generate',
          boardId: req.boardId,
          addToGlobal: true,
          addToBoard: Boolean(req.boardId),
        });
      } catch {
        /* 兼容低版本迁移测试 */
      }
    }
  }

  const finalItems = mode === 'paper_blueprint' ? normalizeScoresTo100(staged) : staged;
  const summary =
    mode === 'paper_blueprint'
      ? `已编排「${plan.title}」（共 ${finalItems.length} 题 · 100 分，含题库/板书复用 ${finalItems.length - specs.length} 题、新出审校 ${specs.length} 题）`
      : mode === 'bank_curate'
        ? `已生成 ${finalItems.length} 道待入库精选题目预览`
        : `已完成 ${finalItems.length} 道教研新题编排与盲算审校${figuredCount ? `（含自动配图 ${figuredCount} 道）` : ''}`;

  onStep('done', summary);

  return {
    kind: mode,
    summary,
    items: finalItems,
    ...(mode === 'paper_blueprint'
      ? {
          paperMeta: {
            title: plan.title || `${grade}${subjMeta.label}随堂小测`,
            subtitle: `${effectivePoints.slice(0, 3).join(' · ')}`,
            durationMinutes: plan.durationMinutes,
          },
        }
      : {}),
    stats: {
      repairedCount,
      figuredCount,
      bankPickedCount,
      boardScannedCount: boardCards.length,
    },
  };
}
