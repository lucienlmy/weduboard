// AI 知识图谱自动织网与重构服务：
// - 每当有新知识点写入全局知识点库（手动新增、教材目录导入、题库录入/批量导入、AI 出题/识别/补全），
//   通过 Repo.onKnowledgeAdded 钩子按学科防抖触发后台增量织网（自动归类专题、建立教研语义关系边并就近落位）；
// - 支持手动触发「AI 补全关联（incremental）」与「AI 重构图谱（rebuild）」，重构时严格保留教师手动边与锁定坐标；
// - 未配置 AI 模型或后台调用临时失败时，平滑降级为基于教材专题关键词与同题共现关系的确定性兜底归类与连边。
import { z } from 'zod';
import { aiRouteTimeoutMs } from './config.js';
import { resolveModelEndpoint } from './harness/modelRouter.js';
import { chatJson } from './llm.js';
import { stageOf } from './shared/knowledge.js';
import {
  KG_RELATIONS,
  type KgRelation,
  type KnowledgeGraphNode,
  type KnowledgeGraphSnapshot,
} from './shared/knowledgeGraph.js';
import { subjectLabel, subjectOf } from './shared/subjects.js';
import type { Repo } from './storage/repo.js';

const kgWeaveOutputSchema = z.object({
  nodeClusters: z
    .array(
      z.object({
        id: z.string(),
        cluster: z.string(),
      }),
    )
    .default([]),
  edges: z
    .array(
      z.object({
        fromId: z.string(),
        toId: z.string(),
        relation: z.enum(KG_RELATIONS),
        label: z.string().optional().default(''),
        weight: z.number().optional().default(1),
      }),
    )
    .default([]),
});

type KgWeaveOutput = z.infer<typeof kgWeaveOutputSchema>;

const KG_WEAVE_SYSTEM = `你是资深中国 K12 理科教研员与知识图谱专家。请为指定学科的知识点梳理结构化的教学知识图谱。

你必须输出严格合法的 JSON 对象，结构为：
{
  "nodeClusters": [{ "id": "节点id", "cluster": "2-6字教材专题名" }],
  "edges": [{ "fromId": "起点id", "toId": "终点id", "relation": "prerequisite|contains|related|contrast", "label": "2-8字简短说明", "weight": 1.0 }]
}

规范要求：
1. 专题归类（nodeClusters）：
   - 给需要处理的每个知识点分配一个清晰、规范的 2–6 字专题模块名。
   - 数学参考专题：数与式、方程与不等式、函数、三角形、四边形、圆、图形变换、立体几何、解析几何、数列、向量、导数、统计与概率、集合与逻辑。
   - 物理参考专题：运动与力、牛顿定律、功与能、动量、曲线与天体、压强与浮力、光学、声与热学、静电场、恒定电路、磁场、电磁感应、振动与波。
   - 化学参考专题：物质分类与性质、微粒与元素、化学用语与计算、金属与非金属、溶液与酸碱盐、氧化还原与离子、反应速率与平衡、电化学、有机化学。
   - 若输入中已有合适专题名，优先复用已有专题名，避免产生同义碎片专题。
2. 关系建边（edges）：
   - prerequisite（前置基础）：必须先掌握 fromId，再学习 toId（严格遵循教学先后顺序，严禁形成环路）。
   - contains（包含细分）：fromId 是总括大主题，toId 是其下属具体知识点/定理/方法。
   - related（关联综合）：常在同一道综合题中联用或解题方法互通（无向）。
   - contrast（易混辨析）：概念相近、学生易混淆，适合对比辨析（无向）。
   - 克制连边：只连高价值的教学逻辑关系，每个新知识点通常连 1–3 条边即可，切勿全连接导致网状杂乱；若某个知识点与现有节点确实无强关联，可只归专题不强行连边。
   - label 用 2–8 字概括关系原因（如“推导基础”“判定与性质”“同题综合”“概念易混”），不要空话。
   - weight 取 0.5–1.5（核心前置/包含 1.2，一般关联 0.8）。
3. 严禁约束：
   - id、fromId、toId 必须完全来自输入列表里的节点 id，严禁编造或改写 id，严禁 fromId === toId。
   - 增量模式下，请重点为「待入网新知识点」归专题，并建立它们与已有节点（或新节点之间）的关系边，不要重复输出已存在的边。
   - 只输出 JSON，不要附加任何解释或 Markdown 之外的文字。`;

const HEURISTIC_CLUSTERS: Record<string, readonly { cluster: string; re: RegExp }[]> = {
  math: [
    { cluster: '统计与概率', re: /统计|概率|方差|平均数|中位数|众数|抽样|频率|直方图|扇形|条形|折线|排列|组合|二项式|随机变量|正态|树状图|列表法/ },
    { cluster: '导数', re: /导数|极值|切线方程|洛必达/ },
    { cluster: '数列', re: /数列|等差|等比|通项|前n项和/ },
    { cluster: '向量', re: /向量/ },
    { cluster: '立体几何', re: /立体|空间|棱柱|棱锥|球体|长方体|正方体|圆柱|圆锥|线面|面面|二面角|异面|展开图|三视图/ },
    { cluster: '解析几何', re: /椭圆|双曲线|抛物线|圆锥曲线|直线与方程|圆的方程|斜率|截距|轨迹/ },
    { cluster: '圆', re: /圆周角|圆心角|垂径|切线|扇形面积|弧长|圆的性质|圆的周长/ },
    { cluster: '三角形', re: /三角形|勾股|全等|相似|锐角三角|正弦|余弦|正切|解三角形|中位线|角平分线|垂直平分线/ },
    { cluster: '四边形', re: /平行四边形|矩形|菱形|正方形|梯形|多边形/ },
    { cluster: '图形变换', re: /对称|平移|旋转|位似|投影|平行线|相交线|角/ },
    { cluster: '函数', re: /函数|单调性|奇偶性|零点|定义域|值域|图象|图像|三角恒等/ },
    { cluster: '方程与不等式', re: /方程|不等式|韦达|根与系数|判别式|鸡兔同笼|行程|工程|利润|应用题/ },
    { cluster: '集合与逻辑', re: /集合|充分|必要|命题|逻辑|复数/ },
    { cluster: '数与式', re: /有理数|无理数|实数|整式|分式|根式|因式分解|乘法公式|分数|小数|百分数|比和比例|四则|幂|绝对值|科学记数/ },
  ],
  physics: [
    { cluster: '电磁感应', re: /电磁感应|法拉第|楞次|自感|互感|交变电流|变压器/ },
    { cluster: '磁场', re: /磁场|安培力|洛伦兹|左手定则|磁感应|电与磁|电磁铁/ },
    { cluster: '恒定电路', re: /欧姆|电路|电阻|电功率|焦耳|串并联|电压|电流|电功|伏安|闭合电路/ },
    { cluster: '静电场', re: /电场|电势|电容|库仑|电荷|静电/ },
    { cluster: '光学', re: /光|反射|折射|透镜|凸透镜|成像|色散|全反射|干涉|衍射/ },
    { cluster: '振动与波', re: /声|振动|机械波|单摆|波长|频率|多普勒/ },
    { cluster: '热学', re: /热|温度|物态|比热容|内能|热机|分子动理论|气体/ },
    { cluster: '压强与浮力', re: /压强|浮力|阿基米德|液体压强|大气压|密度|质量/ },
    { cluster: '功与能', re: /功|功率|机械能|动能|势能|守恒|杠杆|滑轮|简单机械|效率/ },
    { cluster: '动量', re: /动量|冲量|碰撞|反冲/ },
    { cluster: '曲线与天体', re: /曲线运动|平抛|圆周|万有引力|天体|开普勒|卫星/ },
    { cluster: '运动与力', re: /运动|速度|加速度|自由落体|牛顿|受力|摩擦|弹力|重力|二力平衡|惯性|相互作用/ },
  ],
  chemistry: [
    { cluster: '有机化学', re: /有机|烃|烷|烯|炔|苯|醇|酚|醛|羧酸|酯|糖|油脂|蛋白|高分子/ },
    { cluster: '电化学', re: /原电池|电解池|电极|电镀|金属腐蚀/ },
    { cluster: '反应速率与平衡', re: /速率|平衡|电离|水解|溶度积|pH|弱电解质/ },
    { cluster: '氧化还原与离子', re: /氧化还原|离子反应|离子方程|氧化剂|还原剂/ },
    { cluster: '溶液与酸碱盐', re: /溶液|溶解度|酸|碱|盐|中和|复分解|化肥/ },
    { cluster: '元素化合物', re: /钠|氯|铁|铝|铜|硫|氮|碳|氧|硅|金属|空气|水|燃料/ },
    { cluster: '微粒与元素', re: /原子|分子|离子|元素|周期|化学键|晶体|核外电子/ },
    { cluster: '化学用语与计算', re: /物质的量|摩尔|化学式|化合价|质量守恒|化学方程|配平/ },
    { cluster: '物质分类与性质', re: /物质的变化|物理变化|化学变化|混合物|纯净物|胶体|实验|分离|提纯/ },
  ],
};

/** 无模型时的确定性专题归类（按学科关键词 + 学段兜底）。 */
export function inferHeuristicCluster(subjectRaw: string, point: string, grade = ''): string {
  const subject = subjectOf(subjectRaw);
  const rules = HEURISTIC_CLUSTERS[subject] ?? [];
  for (const r of rules) {
    if (r.re.test(point)) return r.cluster;
  }
  const st = stageOf(grade);
  if (st) return `${st}综合`;
  return '';
}

function buildHeuristicWeave(
  repo: Repo,
  snapshot: KnowledgeGraphSnapshot,
  targetIds: Set<string>,
): {
  nodeClusters: { id: string; cluster: string }[];
  edges: { fromId: string; toId: string; relation: KgRelation; label: string; weight: number }[];
} {
  const nodeClusters: { id: string; cluster: string }[] = [];
  const byPoint = new Map<string, KnowledgeGraphNode>();
  for (const n of snapshot.nodes) {
    byPoint.set(n.point.toLowerCase().replace(/\s+/g, ''), n);
    if (!targetIds.has(n.id)) continue;
    const c = n.cluster.trim() || inferHeuristicCluster(snapshot.subject, n.point, n.grade);
    if (c) nodeClusters.push({ id: n.id, cluster: c });
  }

  // 从同题/同卡共现知识点推断「关联综合」边
  const edges: { fromId: string; toId: string; relation: KgRelation; label: string; weight: number }[] = [];
  const coPairs = repo.listCooccurringKnowledgePairs(snapshot.subject, 80);
  const degree = new Map<string, number>();
  for (const p of coPairs) {
    const na = byPoint.get(p.pointA.toLowerCase().replace(/\s+/g, ''));
    const nb = byPoint.get(p.pointB.toLowerCase().replace(/\s+/g, ''));
    if (!na || !nb || na.id === nb.id) continue;
    if (!targetIds.has(na.id) && !targetIds.has(nb.id)) continue;
    if ((degree.get(na.id) ?? 0) >= 3 || (degree.get(nb.id) ?? 0) >= 3) continue;
    edges.push({
      fromId: na.id,
      toId: nb.id,
      relation: 'related',
      label: p.count >= 2 ? `同题共现 ${p.count} 次` : '同题关联',
      weight: Math.min(1.4, 0.7 + p.count * 0.2),
    });
    degree.set(na.id, (degree.get(na.id) ?? 0) + 1);
    degree.set(nb.id, (degree.get(nb.id) ?? 0) + 1);
  }
  return { nodeClusters, edges };
}

function formatNodeLine(n: KnowledgeGraphNode): string {
  const parts = [n.id, n.point];
  if (n.grade) parts.push(`学段:${n.grade}`);
  if (n.cluster) parts.push(`专题:${n.cluster}`);
  return parts.join(' | ');
}

function buildWeavePrompt(
  snapshot: KnowledgeGraphSnapshot,
  mode: 'incremental' | 'rebuild',
  targetNodes: readonly KnowledgeGraphNode[],
  coPairs: readonly { pointA: string; pointB: string; count: number }[],
): string {
  const subjName = subjectLabel(subjectOf(snapshot.subject));
  const targetSet = new Set(targetNodes.map((n) => n.id));
  const lines: string[] = [];
  lines.push(`学科：${subjName}（${snapshot.subject}）`);
  lines.push(`模式：${mode === 'rebuild' ? '全图重构（请统一规划全部知识点的专题与教学关系网络）' : '增量入网（请为待入网新知识点分配专题，并建立它们与已有知识点的关系）'}`);

  if (snapshot.clusters.length > 0) {
    lines.push(`当前已有专题（请优先复用）：${snapshot.clusters.join('、')}`);
  }

  if (mode === 'rebuild') {
    lines.push('');
    lines.push(`全部知识点（共 ${targetNodes.length} 个）：`);
    for (const n of targetNodes) lines.push(`- ${formatNodeLine(n)}`);
  } else {
    lines.push('');
    lines.push(`待入网新知识点（共 ${targetNodes.length} 个，请全部给出专题并酌情建边）：`);
    for (const n of targetNodes) lines.push(`- ${formatNodeLine(n)}`);

    const existing = snapshot.nodes.filter((n) => !targetSet.has(n.id)).slice(0, 120);
    if (existing.length > 0) {
      lines.push('');
      lines.push(`图中已有知识点（共 ${existing.length} 个，可作为连边对象，不需要重复返回它们的旧边）：`);
      for (const n of existing) lines.push(`- ${formatNodeLine(n)}`);
    }
  }

  const relevantCo = coPairs
    .filter((p) => {
      if (mode === 'rebuild') return true;
      return targetNodes.some((t) => t.point === p.pointA || t.point === p.pointB);
    })
    .slice(0, 25);
  if (relevantCo.length > 0) {
    lines.push('');
    lines.push('题库/白板中同题共现线索（供参考）：');
    for (const p of relevantCo) lines.push(`- ${p.pointA} <-> ${p.pointB}（共现 ${p.count} 题）`);
  }

  if (snapshot.edges.length > 0 && mode === 'incremental') {
    const manualOrRecent = snapshot.edges.slice(-40);
    const nameOf = new Map(snapshot.nodes.map((n) => [n.id, n.point]));
    lines.push('');
    lines.push('已有部分关系边（请勿重复输出）：');
    for (const e of manualOrRecent) {
      lines.push(`- ${e.fromId}(${nameOf.get(e.fromId) ?? ''}) -[${e.relation}]-> ${e.toId}(${nameOf.get(e.toId) ?? ''})`);
    }
  }

  return lines.join('\n');
}

export interface WeaveResult {
  snapshot: KnowledgeGraphSnapshot;
  usedAi: boolean;
  clustersUpdated: number;
  edgesAdded: number;
  nodesLinked: number;
  targetCount: number;
}

/**
 * 执行一次知识图谱织网（增量入网或全图重构）。
 * - allowOfflineFallback=true 时：若未配置 AI 模型或调用失败，降级为确定性专题/共现兜底，不抛错。
 * - allowOfflineFallback=false 时（用户手动点 AI 按钮）：要求已配置模型，调用失败直接抛出错误给前端提示。
 */
export async function weaveKnowledgeGraph(
  repo: Repo,
  opts: {
    subject: string;
    mode: 'incremental' | 'rebuild';
    identity?: string;
    signal?: AbortSignal;
    allowOfflineFallback?: boolean;
  },
): Promise<WeaveResult> {
  const subject = subjectOf(opts.subject);
  const snapshot = repo.getKnowledgeGraph(subject, { weaving: true });
  if (!snapshot.nodes.length) {
    return { snapshot: { ...snapshot, weaving: false }, usedAi: false, clustersUpdated: 0, edgesAdded: 0, nodesLinked: 0, targetCount: 0 };
  }

  const pendingNodes = snapshot.nodes.filter((n) => n.status === 'pending');
  // 增量模式优先处理 pending 节点；若全部已 linked 但图中尚有孤立未归类节点（如用户点「AI 补全关联」），也纳入补充
  let targetNodes: KnowledgeGraphNode[];
  if (opts.mode === 'rebuild') {
    targetNodes = snapshot.nodes.slice(0, 120);
  } else if (pendingNodes.length > 0) {
    targetNodes = pendingNodes.slice(0, 50);
  } else {
    const connected = new Set<string>();
    for (const e of snapshot.edges) {
      connected.add(e.fromId);
      connected.add(e.toId);
    }
    const unlinkedOrUnclustered = snapshot.nodes.filter((n) => !connected.has(n.id) || !n.cluster.trim());
    targetNodes = unlinkedOrUnclustered.slice(0, 50);
  }

  if (!targetNodes.length) {
    return {
      snapshot: repo.getKnowledgeGraph(subject, { weaving: false }),
      usedAi: false,
      clustersUpdated: 0,
      edgesAdded: 0,
      nodesLinked: 0,
      targetCount: 0,
    };
  }

  const targetIdSet = new Set(targetNodes.map((n) => n.id));
  const role = opts.mode === 'rebuild' ? 'reasoning' : 'fast';
  const hasModel = Boolean(resolveModelEndpoint(role));

  if (!hasModel) {
    if (!opts.allowOfflineFallback) {
      throw new Error('MODEL_NOT_CONFIGURED');
    }
    const heur = buildHeuristicWeave(repo, snapshot, targetIdSet);
    // 无模型时只应用专题与共现边，但不强行把 pending 置为 linked，方便用户配置模型后再让 AI 补全教学前置关系
    const applied = repo.applyAiGraphWeave(subject, {
      mode: 'incremental',
      nodeClusters: heur.nodeClusters,
      edges: heur.edges,
      linkedIds: [],
    });
    return {
      snapshot: repo.getKnowledgeGraph(subject, { weaving: false }),
      usedAi: false,
      clustersUpdated: applied.clustersUpdated,
      edgesAdded: applied.edgesAdded,
      nodesLinked: applied.nodesLinked,
      targetCount: targetNodes.length,
    };
  }

  const validIds = new Set(snapshot.nodes.map((n) => n.id));
  const coPairs = repo.listCooccurringKnowledgePairs(subject, 60);
  const userText = buildWeavePrompt(snapshot, opts.mode, targetNodes, coPairs);

  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  opts.signal?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => ac.abort(), aiRouteTimeoutMs());
  if (typeof timer.unref === 'function') timer.unref();

  try {
    const out: KgWeaveOutput = await chatJson(
      { identity: opts.identity ?? 'auto-kg', signal: ac.signal },
      {
        role,
        system: KG_WEAVE_SYSTEM,
        userText,
        schema: kgWeaveOutputSchema,
        schemaName: 'knowledge_graph_weave',
        validate: (v) => {
          const errs: string[] = [];
          const badClusters = v.nodeClusters.filter((c) => !validIds.has(c.id));
          const badEdges = v.edges.filter((e) => !validIds.has(e.fromId) || !validIds.has(e.toId) || e.fromId === e.toId);
          if (badClusters.length > 0 && v.nodeClusters.length === badClusters.length) {
            errs.push('nodeClusters 中的 id 全部不在输入的知识点 id 列表中，请严格使用输入里的 id。');
          }
          if (badEdges.length > 0 && v.edges.length === badEdges.length) {
            errs.push('edges 中的 fromId/toId 不在输入的知识点 id 列表中或存在自环，请严格使用输入里的 id。');
          }
          return errs;
        },
      },
    );

    const cleanClusters = out.nodeClusters
      .filter((c) => validIds.has(c.id) && c.cluster.trim().length > 0)
      .map((c) => ({ id: c.id, cluster: c.cluster.trim().slice(0, 24) }));

    // 兜底：若某个待入网节点 AI 漏给专题，用规则补一个专题名
    const clusteredIds = new Set(cleanClusters.map((c) => c.id));
    for (const n of targetNodes) {
      if (clusteredIds.has(n.id) || n.cluster.trim()) continue;
      const fallbackCluster = inferHeuristicCluster(subject, n.point, n.grade);
      if (fallbackCluster) cleanClusters.push({ id: n.id, cluster: fallbackCluster });
    }

    const cleanEdges = out.edges
      .filter((e) => validIds.has(e.fromId) && validIds.has(e.toId) && e.fromId !== e.toId)
      .map((e) => ({
        fromId: e.fromId,
        toId: e.toId,
        relation: e.relation,
        label: (e.label ?? '').trim().slice(0, 20),
        weight: typeof e.weight === 'number' && Number.isFinite(e.weight) ? e.weight : 1,
      }));

    const applied = repo.applyAiGraphWeave(subject, {
      mode: opts.mode,
      nodeClusters: cleanClusters,
      edges: cleanEdges,
      linkedIds: [...targetIdSet],
    });

    return {
      snapshot: repo.getKnowledgeGraph(subject, { weaving: false }),
      usedAi: true,
      clustersUpdated: applied.clustersUpdated,
      edgesAdded: applied.edgesAdded,
      nodesLinked: applied.nodesLinked,
      targetCount: targetNodes.length,
    };
  } catch (err) {
    if (!opts.allowOfflineFallback) throw err;
    const heur = buildHeuristicWeave(repo, snapshot, targetIdSet);
    const applied = repo.applyAiGraphWeave(subject, {
      mode: 'incremental',
      nodeClusters: heur.nodeClusters,
      edges: heur.edges,
      linkedIds: [],
    });
    return {
      snapshot: repo.getKnowledgeGraph(subject, { weaving: false }),
      usedAi: false,
      clustersUpdated: applied.clustersUpdated,
      edgesAdded: applied.edgesAdded,
      nodesLinked: applied.nodesLinked,
      targetCount: targetNodes.length,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onParentAbort);
  }
}

// ==================== 每学科防抖自动织网队列 ====================

interface SubjectQueueState {
  timer: ReturnType<typeof setTimeout> | null;
  running: boolean;
  dirty: boolean;
  waiters: Array<() => void>;
}

const queuesByRepo = new WeakMap<Repo, Map<string, SubjectQueueState>>();

function getSubjectQueue(repo: Repo, subject: string): SubjectQueueState {
  let map = queuesByRepo.get(repo);
  if (!map) {
    map = new Map();
    queuesByRepo.set(repo, map);
  }
  let state = map.get(subject);
  if (!state) {
    state = { timer: null, running: false, dirty: false, waiters: [] };
    map.set(subject, state);
  }
  return state;
}

function flushWaiters(state: SubjectQueueState) {
  if (state.running || state.timer || state.dirty) return;
  const list = state.waiters.splice(0, state.waiters.length);
  for (const fn of list) fn();
}

export function isKnowledgeGraphWeaving(repo: Repo, subjectRaw?: string): boolean {
  const map = queuesByRepo.get(repo);
  if (!map) return false;
  const st = map.get(subjectOf(subjectRaw));
  return Boolean(st && (st.running || st.timer !== null));
}

export function waitForKnowledgeGraphWeave(repo: Repo, subjectRaw?: string): Promise<void> {
  const map = queuesByRepo.get(repo);
  const subject = subjectOf(subjectRaw);
  const st = map?.get(subject);
  if (!st || (!st.running && !st.timer && !st.dirty)) return Promise.resolve();
  return new Promise((resolve) => {
    st.waiters.push(resolve);
  });
}

async function runSubjectQueue(repo: Repo, subject: string, debounceMs: number) {
  const state = getSubjectQueue(repo, subject);
  if (state.running) {
    state.dirty = true;
    return;
  }
  state.running = true;
  state.dirty = false;
  try {
    await weaveKnowledgeGraph(repo, {
      subject,
      mode: 'incremental',
      identity: 'auto-kg',
      allowOfflineFallback: true,
    });
  } catch {
    /* 后台织网失败已兜底，不冒泡未处理异常 */
  } finally {
    state.running = false;
    if (state.dirty) {
      state.dirty = false;
      scheduleKnowledgeGraphWeave(repo, subject, { debounceMs });
    } else {
      flushWaiters(state);
    }
  }
}

export function scheduleKnowledgeGraphWeave(
  repo: Repo,
  subjectRaw: string,
  opts: { debounceMs?: number } = {},
) {
  if (!repo.hasKnowledgeGraphTables()) return;
  const subject = subjectOf(subjectRaw);
  const debounceMs = Math.max(20, opts.debounceMs ?? 900);
  const state = getSubjectQueue(repo, subject);
  if (state.running) {
    state.dirty = true;
    return;
  }
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    void runSubjectQueue(repo, subject, debounceMs);
  }, debounceMs);
  if (typeof state.timer.unref === 'function') state.timer.unref();
}

/**
 * 安装自动入图监听：任何新知识点写入 knowledge_library 都会在防抖后自动进入该学科知识图谱织网。
 * 返回卸载函数（在 app.onClose 时清理未触发的定时器）。
 */
export function installKnowledgeGraphAutoWeave(
  repo: Repo,
  opts: { debounceMs?: number } = {},
): () => void {
  const unsub = repo.onKnowledgeAdded((subject) => {
    scheduleKnowledgeGraphWeave(repo, subject, opts);
  });
  return () => {
    unsub();
    const map = queuesByRepo.get(repo);
    if (map) {
      for (const state of map.values()) {
        if (state.timer) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        state.dirty = false;
        flushWaiters(state);
      }
    }
  };
}
