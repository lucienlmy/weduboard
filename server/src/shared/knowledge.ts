// 知识点（无依赖，前后端共用同一份源码：web/src/ai/knowledge.ts 转出）。
// - 规范化：去首尾空白与标点、合并空白、去重（忽略大小写与全半角空格）、每个 ≤ 20 字、最多 MAX_KP 个；
// - 内置目录：常见 K12 数学 / 物理 / 化学知识点（按年级和学段），用于「按知识点出题」的建议与浏览；
// - 建议排序：板书上已有的（按出现次数）优先，其次目录里的；前缀命中优先于包含命中。
export const MAX_KP = 4;
export const KP_LEN = 20;

const EDGE_PUNCT = /^[\s,，、;；。.:：!！?？·"'“”‘’()（）[\]【】]+|[\s,，、;；。.:：!！?？·"'“”‘’()（）[\]【】]+$/g;

export function cleanKnowledgePoint(s: unknown): string {
  if (typeof s !== 'string') return '';
  return s.replace(/\s+/g, ' ').replace(EDGE_PUNCT, '').trim().slice(0, KP_LEN);
}

const keyOf = (s: string) => s.toLowerCase().replace(/\s+/g, '');

/** 规范化知识点列表：清洗、去重、去空、截断数量。旧数据（非数组、脏值）得到 []。 */
export function normalizeKnowledgePoints(raw: unknown, max = MAX_KP): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    // 模型偶尔把多个知识点写成一个「A、B」：拆开
    for (const part of typeof r === 'string' ? r.split(/[、；;]/) : []) {
      const c = cleanKnowledgePoint(part);
      if (!c || seen.has(keyOf(c))) continue;
      seen.add(keyOf(c));
      out.push(c);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** 模型输出的知识点检查：需要 1–MAX_KP 个（规范化之后）。 */
export function knowledgePointErrors(raw: unknown): string[] {
  const n = normalizeKnowledgePoints(raw, 99).length;
  if (n < 1) return [`knowledgePoints 需要 1–${MAX_KP} 个（如「线面垂直的判定」「线面角」），用教材中的规范说法`];
  if (n > MAX_KP) return [`knowledgePoints 最多 ${MAX_KP} 个，请只保留本题主要考查的`];
  return [];
}

export type Stage = '小学' | '初中' | '高中';
export type KpSubject = '数学' | '物理' | '化学';

/** 由「八年级」「高一」「初二」「小学」等推断学段；推不出返回 null。 */
export function stageOf(grade: string | undefined): Stage | null {
  const g = (grade ?? '').trim();
  if (!g) return null;
  if (/高|高中/.test(g)) return '高中';
  if (/初|七|八|九|中考/.test(g)) return '初中';
  if (/小学|[一二三四五六]年级/.test(g)) return '小学';
  return null;
}

/** 常见教学进度示例。不同教材进度可能不同，仍可手动输入跨年级知识点。 */
const byGrade: Record<KpSubject, Record<string, readonly string[]>> = {
  数学: {
    一年级: ['10以内数的认识', '10以内加减法', '20以内进位加法', '20以内退位减法', '100以内数的认识', '认识钟表', '认识人民币', '认识平面图形'],
    二年级: ['100以内加减法', '乘法口诀', '表内乘法', '表内除法', '有余数的除法', '万以内数的认识', '长度单位', '角的初步认识'],
    三年级: ['万以内加减法', '多位数乘一位数', '除数是一位数的除法', '分数的初步认识', '小数的初步认识', '长方形和正方形的周长', '长方形和正方形的面积', '年月日'],
    四年级: ['大数的认识', '三位数乘两位数', '除数是两位数的除法', '四则运算', '运算律', '小数加减法', '三角形', '统计图', '鸡兔同笼', '和差倍问题'],
    五年级: ['小数乘除法', '简易方程', '多边形的面积', '因数与倍数', '分数的意义', '分数加减法', '长方体和正方体', '行程问题'],
    六年级: ['分数乘法', '分数除法', '百分数', '比和比例', '圆的周长和面积', '负数', '圆柱与圆锥', '扇形统计图'],
    七年级: ['有理数', '整式的加减', '一元一次方程', '二元一次方程组', '一元一次不等式', '平行线的性质', '实数', '平面直角坐标系'],
    八年级: ['三角形全等的判定', '轴对称', '等腰三角形', '因式分解', '分式', '二次根式', '勾股定理', '平行四边形', '特殊平行四边形', '一次函数', '数据的分析'],
    九年级: ['一元二次方程', '二次函数', '旋转', '圆的性质', '圆周角定理', '切线的判定与性质', '概率初步', '反比例函数', '相似三角形', '锐角三角函数'],
    高一: ['集合', '充分条件与必要条件', '不等式', '函数的单调性', '函数的奇偶性', '指数函数', '对数函数', '幂函数', '函数的零点', '三角函数的图象与性质', '三角恒等变换', '解三角形', '平面向量', '复数', '空间几何体', '线面平行的判定', '线面垂直的判定', '面面垂直的判定', '古典概型'],
    高二: ['线面角', '二面角', '空间向量', '直线与方程', '圆的方程', '椭圆', '双曲线', '抛物线', '等差数列', '等比数列', '数列求和', '导数的几何意义', '导数与函数的单调性', '导数与极值', '排列组合', '二项式定理', '条件概率', '离散型随机变量', '正态分布'],
    高三: ['函数与导数综合', '数列综合', '圆锥曲线综合', '立体几何综合', '概率与统计综合', '三角函数综合'],
  },
  物理: {
    八年级: ['机械运动', '声现象', '光的反射', '光的折射', '透镜成像', '物态变化', '质量和密度', '力与运动', '压强', '浮力', '功和功率', '机械能', '简单机械'],
    九年级: ['内能', '电流和电路', '电压和电阻', '欧姆定律', '电功率', '电与磁'],
    高一: ['匀变速直线运动', '自由落体运动', '相互作用', '牛顿运动定律', '曲线运动', '平抛运动', '圆周运动', '万有引力定律', '机械能守恒定律'],
    高二: ['动量守恒定律', '电场强度', '电势能和电势', '电容器', '闭合电路欧姆定律', '磁场对电流的作用', '带电粒子在磁场中的运动', '电磁感应', '交变电流', '机械振动', '机械波'],
    高三: ['力学综合', '带电粒子在复合场中的运动', '电磁感应综合', '物理实验综合'],
  },
  化学: {
    九年级: ['物质的变化和性质', '空气', '氧气', '水的组成', '分子和原子', '元素', '化学式与化合价', '质量守恒定律', '化学方程式', '碳和碳的氧化物', '燃料及其利用', '金属的化学性质', '溶液', '酸和碱', '盐和化肥'],
    高一: ['物质的量', '离子反应', '氧化还原反应', '钠及其化合物', '氯及其化合物', '原子结构', '元素周期律', '化学键'],
    高二: ['化学反应速率', '化学平衡', '电离平衡', '盐类的水解', '原电池', '电解池', '有机物的结构', '烃', '烃的衍生物'],
    高三: ['化学实验综合', '工业流程分析', '有机合成推断', '化学平衡综合'],
  },
};

// 知识点库与知识图谱仍按学段浏览，目录由同一份年级数据汇总。
function groupByStage(subject: KpSubject) {
  const stages: Partial<Record<Stage, string[]>> = {};
  for (const [grade, points] of Object.entries(byGrade[subject])) {
    const stage = stageOf(grade);
    if (stage) (stages[stage] ??= []).push(...points);
  }
  return stages;
}

export const KP_CATALOG = {
  数学: groupByStage('数学'),
  物理: groupByStage('物理'),
  化学: groupByStage('化学'),
};

/** 精确年级优先，学段名称或自由填写的描述仍按学段查询。 */
export function catalogFor(subject: string | undefined, grade: string | undefined): string[] {
  const subj = (Object.keys(KP_CATALOG) as KpSubject[]).find((s) => (subject ?? '').includes(s));
  if (!subj) return [];
  const g = (grade ?? '').trim();
  const aliases: Record<string, string> = { 初一: '七年级', 初二: '八年级', 初三: '九年级', 高中一年级: '高一', 高中二年级: '高二', 高中三年级: '高三' };
  const year = Object.hasOwn(aliases, g) ? aliases[g] : g.replace(/^(小学|初中)/, '');
  if (Object.hasOwn(byGrade.数学, year)) return [...(byGrade[subj][year] ?? [])];
  const st = stageOf(grade);
  const book = KP_CATALOG[subj];
  if (st) return [...(book[st] ?? [])];
  return Object.values(book).flatMap((x) => [...(x ?? [])]);
}

/**
 * 建议：board 是板书上已有的知识点（可重复，次数越多越靠前）；catalog 是目录候选。
 * query 为空时：板书的在前、目录的在后；有 query 时只保留命中的，前缀命中排在包含命中前。exclude 中的不再建议。
 */
export function suggestKnowledge(query: string, board: readonly string[], catalog: readonly string[], exclude: readonly string[] = [], limit = 12): string[] {
  const q = keyOf(cleanKnowledgePoint(query));
  const ex = new Set(exclude.map((s) => keyOf(s)));
  const count = new Map<string, { s: string; n: number }>();
  for (const b of board) {
    const c = cleanKnowledgePoint(b);
    if (!c) continue;
    const k = keyOf(c);
    const cur = count.get(k);
    if (cur) cur.n++;
    else count.set(k, { s: c, n: 1 });
  }
  const boardList = [...count.values()].sort((a, b) => b.n - a.n || a.s.localeCompare(b.s, 'zh')).map((x) => x.s);
  const seen = new Set<string>();
  const ranked: { s: string; score: number }[] = [];
  const consider = (s: string, base: number, order: number) => {
    const k = keyOf(s);
    if (seen.has(k) || ex.has(k)) return;
    let score = base - order * 0.001;
    if (q) {
      if (k.startsWith(q)) score += 2;
      else if (k.includes(q)) score += 1;
      else return;
    }
    seen.add(k);
    ranked.push({ s, score });
  };
  boardList.forEach((s, i) => consider(s, 10, i));
  catalog.forEach((s, i) => consider(s, 0, i));
  return ranked.sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.s);
}
