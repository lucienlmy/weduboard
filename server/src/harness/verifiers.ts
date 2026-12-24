// 确定性学科护栏 + 独立盲算审题校验器（Verifier Pipeline）。
// 设计目标：将原本「发现答案不一致仅贴警告」升级为结构化诊断，驱动 Harness Loop 自动回炉修题。
import { z } from 'zod';
import type { LlmCtx } from '../llm.js';
import { chatJson } from '../llm.js';
import type { QuestionOutput } from '../schemas.js';
import { subjectOf } from '../shared/subjects.js';
import type { TeachingContextRecord } from './store.js';

export interface VerifierIssue {
  kind: 'out_of_scope' | 'self_check_mismatch' | 'insufficient' | 'duplicate';
  /** 喂回给命题模型用于定向修题的精确诊断 */
  repairInstruction: string;
  /** 若修题轮次耗尽仍未消除，展示给老师的简明警示 */
  teacherWarning: string;
}

/** 常见超纲概念的符号/术语同义词映射，提升确定性拦截召回率 */
const FORBIDDEN_PATTERNS: { match: RegExp; pattern: RegExp; label: string }[] = [
  { match: /三角函数|正弦|余弦|正切/, pattern: /\\(?:sin|cos|tan|cot)\b|正弦|余弦|正切|锐角三角函数/i, label: '锐角三角函数（sin/cos/tan）' },
  { match: /相似/, pattern: /相似三角形|相似比|\\sim\b|位似/i, label: '相似三角形/相似比' },
  { match: /二次函数|抛物线/, pattern: /二次函数|抛物线|顶点式|对称轴\s*x\s*=\s*-\s*\\frac\{b\}\{2a\}/i, label: '二次函数与抛物线' },
  { match: /余弦定理|正弦定理/, pattern: /余弦定理|正弦定理/i, label: '正余弦定理' },
  { match: /导数|微积分/, pattern: /导数|求导|f'\(|\\frac\{dy\}\{dx\}/i, label: '导数法' },
  { match: /动量/, pattern: /动量守恒|动量定理|冲量/i, label: '动量定理/守恒' },
  { match: /机械能守恒/, pattern: /机械能守恒/i, label: '机械能守恒定律' },
  { match: /闭合电路|电源内阻/, pattern: /闭合电路欧姆定律|电源内阻/i, label: '闭合电路欧姆定律（内阻）' },
  { match: /物质的量|摩尔|\bmol\b/i, pattern: /物质的量|阿伏加德罗|摩尔质量|\d+\s*mol\b/i, label: '物质的量（mol）' },
  { match: /离子方程式/, pattern: /离子方程式/i, label: '离子方程式' },
  { match: /滴定|水解|化学平衡常数/, pattern: /中和滴定|水解平衡|平衡常数/i, label: '高中化学平衡/滴定' },
];

/** 1. 确定性考纲边界拦截（0 Token 毫秒级检查题干、选项、答案、解析与知识点） */
export function checkScopeViolations(q: QuestionOutput, ctx: TeachingContextRecord | null): VerifierIssue[] {
  if (!ctx || !ctx.forbiddenPoints.length) return [];
  const fullText = [
    q.stem,
    ...q.options.map((o) => o.text),
    q.answer,
    q.explanation,
    ...q.knowledgePoints,
  ].join('\n');

  const hitLabels = new Set<string>();
  for (const fp of ctx.forbiddenPoints) {
    const clean = fp.trim();
    if (!clean) continue;
    if (fullText.includes(clean)) {
      hitLabels.add(clean);
    }
    for (const alias of FORBIDDEN_PATTERNS) {
      if (alias.match.test(clean) && alias.pattern.test(fullText)) {
        hitLabels.add(alias.label);
      }
    }
  }

  if (!hitLabels.size) return [];
  const list = [...hitLabels].join('、');
  return [
    {
      kind: 'out_of_scope',
      repairInstruction: `违反当前教学进度护栏「${ctx.name}」：题目或解析中使用了严禁超纲的内容【${list}】。请改写题设或使用已学知识（${ctx.allowedScope || '当前章节前置知识'}）重新求解，彻底移除超纲概念与符号。`,
      teacherWarning: `超纲提醒：本题或解析疑似涉及当前进度禁用的「${list}」，请核对。`,
    },
  ];
}

function normStem(s: string): string {
  return s.replace(/\s+/g, '').replace(/[，。？！、；：“”‘’（）(),.?!;:]/g, '').toLowerCase();
}

function charBigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  return out;
}

/** 2. 确定性题干撞题/高度雷同检测 */
export function checkDuplicateStem(stem: string, avoidStems: readonly string[]): VerifierIssue | null {
  const target = normStem(stem);
  if (target.length < 12) return null;
  const targetBi = charBigrams(target);
  for (const raw of avoidStems) {
    const other = normStem(raw);
    if (other.length < 12) continue;
    if (target === other) {
      return {
        kind: 'duplicate',
        repairInstruction: '本题题干与已有题目完全重复，请更换情境、设问角度或关键数值结构，生成真正有区分度的新题。',
        teacherWarning: '本题与已有题目高度相似。',
      };
    }
    const otherBi = charBigrams(other);
    let inter = 0;
    for (const b of targetBi) if (otherBi.has(b)) inter++;
    const jaccard = inter / Math.max(1, targetBi.size + otherBi.size - inter);
    if (jaccard > 0.86) {
      return {
        kind: 'duplicate',
        repairInstruction: '本题与同批次/母题题干文字雷同度过高（>86%），请调整背景描述、几何构造或设问方式，避免只改一个数字机械套用。',
        teacherWarning: '本题与母题文字高度相似，建议关注变式幅度。',
      };
    }
  }
  return null;
}

const blindVerifySchema = z.object({
  blindSteps: z.string().max(1500).default(''),
  blindAnswer: z.string().max(400),
  wellPosed: z.boolean().default(true),
  agrees: z.boolean(),
  scopeClean: z.boolean().default(true),
  diagnosis: z.string().max(500).default(''),
});

function buildBlindVerifySystem(subject: unknown, ctx: TeachingContextRecord | null): string {
  const s = subjectOf(subject);
  const subjName = s === 'physics' ? '物理' : s === 'chemistry' ? '化学' : '数学';
  const scopeLine =
    ctx && ctx.forbiddenPoints.length
      ? `\n4. 检查题目与参考解析是否动用了当前阶段禁用超纲知识：【${ctx.forbiddenPoints.join('、')}】（若是则 scopeClean=false 并在 diagnosis 指明）。`
      : '';
  return `你是一名严谨的中学${subjName}审题组长。请严格按以下顺序审题：
1. 先遮住参考答案，只根据给定的「题干与选项」独立推导求解，将关键演算结论填入 blindSteps 与 blindAnswer；
2. 检查题目条件是否自洽、完备、无歧义（若漏条件、多解未说明或条件自相矛盾，设 wellPosed=false 并在 diagnosis 具体指出）；
3. 将你的 blindAnswer 与给定的 reference_answer 比对（数值等价、单位等价、选项字母一致视为 agrees=true，否则 agrees=false 并在 diagnosis 说明具体哪一步算错或哪个选项不对）。${scopeLine}
只输出合法 JSON 对象：{"blindSteps":"…","blindAnswer":"…","wellPosed":true,"agrees":true,"scopeClean":true,"diagnosis":""}。`;
}

/** 3. 独立盲算审题（Fast 槽位优先）：先独立演算再比对，返回结构化修题指令 */
export async function runBlindSolverVerifier(
  llmCtx: LlmCtx,
  q: QuestionOutput,
  subject: string,
  teachingCtx: TeachingContextRecord | null,
): Promise<VerifierIssue[]> {
  const payload = {
    question: {
      type: q.type,
      stem: q.stem,
      options: q.options,
    },
    reference_answer: q.answer,
    reference_explanation_summary: q.explanation.slice(0, 600),
    ...(teachingCtx
      ? {
          teaching_scope: {
            stage: teachingCtx.name,
            allowed: teachingCtx.allowedScope,
            forbidden: teachingCtx.forbiddenPoints,
          },
        }
      : {}),
  };

  const res = await chatJson(llmCtx, {
    role: 'fast',
    system: buildBlindVerifySystem(subject, teachingCtx),
    userText: `<verify_input>\n${JSON.stringify(payload)}\n</verify_input>\n只输出 JSON。`,
    schema: blindVerifySchema,
    schemaName: 'blind_verify',
  });

  const issues: VerifierIssue[] = [];
  if (!res.wellPosed) {
    issues.push({
      kind: 'insufficient',
      repairInstruction: `独立审题发现题设条件存在缺陷或歧义：${res.diagnosis || '条件不完备或互相矛盾'}。请补全必要已知条件并同步修正答案与解析。`,
      teacherWarning: `审题提示：${(res.diagnosis || '题设条件可能不完备，请核对').slice(0, 140)}`,
    });
  }
  if (!res.agrees) {
    issues.push({
      kind: 'self_check_mismatch',
      repairInstruction: `独立盲算得出的答案为「${res.blindAnswer.slice(0, 100)}」，与你给出的答案「${q.answer.slice(0, 100)}」不一致。审题诊断：${res.diagnosis || res.blindSteps.slice(0, 200)}。请重新验算：若原答案/选项有误请修正答案与解析；若题干数值设计导致无正确选项请修正题干或选项。`,
      teacherWarning: `自检：独立盲算得「${res.blindAnswer.slice(0, 80)}」，与给出答案不一致。${res.diagnosis.slice(0, 120)}`,
    });
  }
  if (!res.scopeClean && teachingCtx?.forbiddenPoints.length) {
    issues.push({
      kind: 'out_of_scope',
      repairInstruction: `审题发现超纲解法：${res.diagnosis || `涉及禁用知识点（${teachingCtx.forbiddenPoints.join('、')}）`}。请改用已学方法重写。`,
      teacherWarning: `超纲提示：${(res.diagnosis || '解析可能涉及未学方法').slice(0, 120)}`,
    });
  }
  return issues;
}
