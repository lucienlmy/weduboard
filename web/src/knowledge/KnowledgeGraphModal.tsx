import { openStudio } from '../creation/api';
// Obsidian 风格交互式 AI 知识图谱工作台：
// - 高 DPI HTML5 Canvas 2D + 实时力导向物理引擎（每帧完整重绘，彻底无缩放残影）；
// - 星体节点按连接度/题数自适应大小，同专题自然聚成星云星团，悬停 1-hop 星链点亮、远缩平滑淡出次要标签；
// - 支持拖拽节点弹性带动邻域（自动持久化锁位）、Shift+拖拽或连线模式手动建边、悬浮「显示与力参数」面板、深浅双主题切换；
// - 新知识点加入即刻落入星图并触发后台 AI 自动织网，打开时若存在未入网旧知识点也会自动触发 AI 增量织网；
// - 支持选中节点/连线编辑名称、专题、学段、备注、关系类型、标签、反转方向，以及一键「按此出题」「连同前置综合出题」。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GradeField } from '../ai/GradeField';
import { KP_CATALOG, MAX_KP, cleanKnowledgePoint, normalizeKnowledgePoints, type KpSubject, type Stage } from '../ai/knowledge';
import { useStore } from '../board/useStore';
import { SUBJECT_IDS, SUBJECTS, type SubjectId } from '../subjects/subjects';
import { askConfirm } from '../ui/ChoiceDialog';
import { showModelError } from '../ui/ModelErrorDialog';
import { SearchField, Switch } from '../ui/controls';
import { Icon } from '../ui/icons';
import { SegGroup } from '../ui/Segmented';
import { ui, useUi } from '../ui/uiStore';
import {
  KG_RELATIONS,
  KG_RELATION_META,
  batchUpdateKnowledgeGraphPositions,
  buildKnowledgeGraph,
  deleteGlobalKnowledge,
  deleteKnowledgeGraphEdge,
  getKnowledgeGraph,
  updateGlobalKnowledge,
  updateKnowledgeGraphEdge,
  updateKnowledgeGraphNode,
  upsertKnowledgeGraphEdge,
  upsertKnowledgeLibrary,
  type KgRelation,
  type KnowledgeGraphEdge,
  type KnowledgeGraphSnapshot,
} from './api';
import { knowledgeStore, useKnowledgeStore } from './knowledgeStore';
import {
  DEFAULT_DISPLAY_SETTINGS,
  DEFAULT_FORCE_SETTINGS,
  clusterColor,
  edgeColor,
  hitTestEdge,
  hitTestNode,
  renderObsidianGraph,
  stepForceSimulation,
  syncSimNodes,
  type DisplaySettings,
  type ForceSettings,
  type KgTheme,
  type SimNode,
  type SimView,
} from './obsidianPhysics';

type Notify = (m: string, k?: 'info' | 'error') => void;

interface Props {
  aiReady: { ok: boolean; reason?: string };
  notify: Notify;
}

const THEME_PREF_KEY = 'wb:kgTheme';

const SUBJECT_TO_CATALOG: Record<SubjectId, KpSubject> = {
  math: '数学',
  physics: '物理',
  chemistry: '化学',
};

function readSavedTheme(): KgTheme {
  try {
    const saved = localStorage.getItem(THEME_PREF_KEY);
    return saved === 'light' || saved === 'dark' ? saved : DEFAULT_DISPLAY_SETTINGS.theme;
  } catch {
    return DEFAULT_DISPLAY_SETTINGS.theme;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** 计算滑块当前进度百分比（用于自定义轨道高亮填充）。 */
function rangeStyle(value: number, min: number, max: number): React.CSSProperties {
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
  return { '--pct': `${pct.toFixed(1)}%` } as React.CSSProperties;
}

export function KnowledgeGraphModal({ aiReady, notify }: Props) {
  const uiState = useUi();
  const open = uiState.knowledgeGraphOpen;
  const boardSubject = useStore((s) => s.board.subject);
  const kpStore = useKnowledgeStore();

  const initialSubj: SubjectId =
    uiState.knowledgeGraphSubject && (SUBJECT_IDS as readonly string[]).includes(uiState.knowledgeGraphSubject)
      ? (uiState.knowledgeGraphSubject as SubjectId)
      : boardSubject;

  const [subject, setSubject] = useState<SubjectId>(initialSubj);
  const [snapshot, setSnapshot] = useState<KnowledgeGraphSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState<'incremental' | 'rebuild' | null>(null);

  // Obsidian 显示设置 & 力导向参数
  const [display, setDisplay] = useState<DisplaySettings>(() => ({
    ...DEFAULT_DISPLAY_SETTINGS,
    theme: readSavedTheme(),
  }));
  const [forces, setForces] = useState<ForceSettings>(() => ({ ...DEFAULT_FORCE_SETTINGS }));
  const [controlsOpen, setControlsOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);

  // 搜索 / 关系显示开关 / 专题聚焦
  const [q, setQ] = useState('');
  const [visibleRelations, setVisibleRelations] = useState<Record<KgRelation, boolean>>({
    prerequisite: true,
    contains: true,
    related: true,
    contrast: true,
  });
  const [focusCluster, setFocusCluster] = useState<string | null>(null);

  // 选中态与悬停态
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [zoomPct, setZoomPct] = useState(100);

  // 手动连线模式（按钮开关，也支持 Shift+拖拽快捷连线）
  const [linkMode, setLinkMode] = useState(false);
  const [linkRelation, setLinkRelation] = useState<KgRelation>('prerequisite');
  const [linkSourceId, setLinkSourceId] = useState<string | null>(null);

  // 快速新增知识点条
  const [addOpen, setAddOpen] = useState(false);
  const [addText, setAddText] = useState('');
  const [addGrade, setAddGrade] = useState('');
  const [addCluster, setAddCluster] = useState('');
  const [adding, setAdding] = useState(false);

  // 检查器编辑表单（节点 / 边）
  const [editPoint, setEditPoint] = useState('');
  const [editCluster, setEditCluster] = useState('');
  const [editGrade, setEditGrade] = useState('');
  const [editNote, setEditNote] = useState('');
  const [savingNode, setSavingNode] = useState(false);

  const [editEdgeRel, setEditEdgeRel] = useState<KgRelation>('related');
  const [editEdgeLabel, setEditEdgeLabel] = useState('');
  const [savingEdge, setSavingEdge] = useState(false);

  // 高频物理模拟与 Canvas 渲染状态（全放 ref 中以保持 60fps 零额外 React 重渲染）
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  const autoWeavedSubjectsRef = useRef<Set<SubjectId>>(new Set());
  const needFitRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  const sizeRef = useRef({ width: 0, height: 0, dpr: 1 });

  const simRef = useRef<{
    subject: SubjectId;
    nodes: SimNode[];
    edges: KnowledgeGraphEdge[];
    alpha: number;
    view: SimView;
    display: DisplaySettings;
    forces: ForceSettings;
    selectedNodeId: string | null;
    selectedEdgeId: string | null;
    hoveredNodeId: string | null;
    hoveredEdgeId: string | null;
    focusCluster: string | null;
    searchQuery: string;
    linkMode: boolean;
    linkRelation: KgRelation;
    linkSourceId: string | null;
    cursorWorld: { x: number; y: number } | null;
    dirty: boolean;
    dragging: boolean;
  }>({
    subject: initialSubj,
    nodes: [],
    edges: [],
    alpha: 0,
    view: { x: 0, y: 0, zoom: 1 },
    display: { ...DEFAULT_DISPLAY_SETTINGS, theme: readSavedTheme() },
    forces: { ...DEFAULT_FORCE_SETTINGS },
    selectedNodeId: null,
    selectedEdgeId: null,
    hoveredNodeId: null,
    hoveredEdgeId: null,
    focusCluster: null,
    searchQuery: '',
    linkMode: false,
    linkRelation: 'prerequisite',
    linkSourceId: null,
    cursorWorld: null,
    dirty: true,
    dragging: false,
  });

  const dragRef = useRef<
    | {
        kind: 'node';
        nodeId: string;
        startClientX: number;
        startClientY: number;
        moved: boolean;
      }
    | {
        kind: 'shift-link';
        fromId: string;
        startClientX: number;
        startClientY: number;
      }
    | {
        kind: 'pan';
        startClientX: number;
        startClientY: number;
        origViewX: number;
        origViewY: number;
        moved: boolean;
      }
    | null
  >(null);

  // 驱动 Canvas 重绘与物理模拟步进的 RAF 调度器（静置后自动休眠，0% CPU）
  const wakeRender = useCallback((reheatAlpha?: number) => {
    const s = simRef.current;
    if (reheatAlpha !== undefined && reheatAlpha > s.alpha) {
      s.alpha = reheatAlpha;
    }
    s.dirty = true;
    if (rafRef.current !== null) return;

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let lastPaint = -Infinity;
    const tick = (nowMs: number) => {
      rafRef.current = null;
      const st = simRef.current;
      const canvas = canvasRef.current;
      const { width, height, dpr } = sizeRef.current;
      if (!canvas || width < 10 || height < 10) return;

      let stepped = false;
      if (st.alpha > 0.002 && st.nodes.length > 0) {
        st.alpha = stepForceSimulation(st.nodes, st.edges, st.forces, st.alpha);
        // 拖拽过程中维持轻微热能，让邻居持续丝滑跟随
        if (st.dragging && st.alpha < 0.24) st.alpha = 0.24;
        stepped = true;
      }

      const animate = !reducedMotion.matches && (
        ((st.hoveredEdgeId || st.hoveredNodeId) && st.edges.some(e =>
          KG_RELATION_META[e.relation].directed &&
          (e.id === st.hoveredEdgeId || e.fromId === st.hoveredNodeId || e.toId === st.hoveredNodeId)
        )) ||
        st.nodes.some(n => n.status === 'pending')
      );
      if (stepped || st.dirty || (animate && nowMs - lastPaint >= 32)) {
        lastPaint = nowMs;
        st.dirty = false;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          renderObsidianGraph(ctx, {
            width,
            height,
            dpr,
            view: st.view,
            nodes: st.nodes,
            edges: st.edges,
            display: st.display,
            selectedNodeId: st.selectedNodeId,
            selectedEdgeId: st.selectedEdgeId,
            hoveredNodeId: st.hoveredNodeId,
            hoveredEdgeId: st.hoveredEdgeId,
            focusCluster: st.focusCluster,
            searchQuery: st.searchQuery,
            linkMode: st.linkMode || dragRef.current?.kind === 'shift-link',
            linkRelation: st.linkRelation,
            linkSourceId: st.linkSourceId,
            cursorWorld: st.cursorWorld,
            nowMs: reducedMotion.matches ? 0 : nowMs,
          });
        }
      }

      if (st.alpha > 0.002 || st.dragging || animate) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, []);

  // 同步 React UI 状态到 simRef 并触发即时重绘
  useEffect(() => {
    const s = simRef.current;
    s.display = display;
    s.forces = forces;
    s.selectedNodeId = selectedNodeId;
    s.selectedEdgeId = selectedEdgeId;
    s.focusCluster = focusCluster;
    s.searchQuery = q;
    s.linkMode = linkMode;
    s.linkRelation = linkRelation;
    s.linkSourceId = linkSourceId;
    wakeRender();
  }, [display, forces, selectedNodeId, selectedEdgeId, focusCluster, q, linkMode, linkRelation, linkSourceId, wakeRender]);

  // 持久化深浅主题偏好
  // 光标即时反馈，聚光效果待目标稳定后再切换。连线操作需要即时吸附。
  useEffect(() => {
    if (!open) return;
    const applyHover = () => {
      const st = simRef.current;
      st.hoveredNodeId = hoveredNodeId;
      st.hoveredEdgeId = hoveredEdgeId;
      wakeRender();
    };
    if (linkMode || linkSourceId) {
      applyHover();
      return;
    }
    const timer = window.setTimeout(applyHover, hoveredNodeId || hoveredEdgeId ? 85 : 60);
    return () => window.clearTimeout(timer);
  }, [open, hoveredNodeId, hoveredEdgeId, linkMode, linkSourceId, wakeRender]);

  const setTheme = (theme: KgTheme) => {
    setDisplay((d) => ({ ...d, theme }));
    try {
      localStorage.setItem(THEME_PREF_KEY, theme);
    } catch {
      /* ignore */
    }
  };

  // 打开弹窗时初始化学科与状态
  useEffect(() => {
    if (!open) return;
    const next: SubjectId =
      uiState.knowledgeGraphSubject && (SUBJECT_IDS as readonly string[]).includes(uiState.knowledgeGraphSubject)
        ? (uiState.knowledgeGraphSubject as SubjectId)
        : boardSubject;
    setSubject(next);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    setFocusCluster(null);
    setLinkMode(false);
    setLinkSourceId(null);
    needFitRef.current = true;
  }, [open, uiState.knowledgeGraphSubject, boardSubject]);

  // 关闭时清理 RAF 与未完成 AI 请求
  useEffect(() => {
    if (!open) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (aiAbortRef.current) {
        aiAbortRef.current.abort();
        aiAbortRef.current = null;
        setAiBusy(null);
      }
    }
  }, [open]);

  // 适配视口到指定节点集（或全部节点）
  const fitSimNodes = useCallback(
    (targetNodes?: readonly SimNode[]) => {
      const list = targetNodes && targetNodes.length ? targetNodes : simRef.current.nodes;
      const { width, height } = sizeRef.current;
      if (width < 40 || height < 40) return;
      if (!list.length) {
        simRef.current.view = { x: Math.round(width / 2), y: Math.round(height / 2), zoom: 1 };
        setZoomPct(100);
        wakeRender();
        return;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const n of list) {
        const pad = n.radius * simRef.current.display.nodeScale + 54;
        minX = Math.min(minX, n.x - pad);
        maxX = Math.max(maxX, n.x + pad);
        minY = Math.min(minY, n.y - pad);
        maxY = Math.max(maxY, n.y + pad + 18);
      }
      const bw = Math.max(220, maxX - minX);
      const bh = Math.max(180, maxY - minY);
      const margin = 48;
      const zoom = clamp(Math.min((width - margin * 2) / bw, (height - margin * 2) / bh), 0.32, 1.3);
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      simRef.current.view = {
        x: Math.round(width / 2 - cx * zoom),
        y: Math.round(height / 2 - cy * zoom),
        zoom,
      };
      setZoomPct(Math.round(zoom * 100));
      wakeRender();
    },
    [wakeRender],
  );

  const focusNodeById = useCallback(
    (id: string) => {
      const n = simRef.current.nodes.find((x) => x.id === id);
      const { width, height } = sizeRef.current;
      if (!n || width < 40 || height < 40) return;
      const z = Math.max(simRef.current.view.zoom, 1.05);
      simRef.current.view = {
        x: Math.round(width / 2 - n.x * z),
        y: Math.round(height / 2 - n.y * z),
        zoom: z,
      };
      setZoomPct(Math.round(z * 100));
      wakeRender();
    },
    [wakeRender],
  );

  // 将快照应用到物理模拟并平滑预热几帧以便立即展开星图
  const applySnapshotToSim = useCallback(
    (data: KnowledgeGraphSnapshot, opts: { resetLayout?: boolean; fit?: boolean } = {}) => {
      const st = simRef.current;
      const subjChanged = st.subject !== data.subject;
      st.subject = data.subject as SubjectId;

      const filtered = data.edges.filter((e) => visibleRelations[e.relation]);
      const prevIds = new Set(st.nodes.map((n) => n.id));
      const prevEdgeCount = st.edges.length;
      const hasNewNodes = data.nodes.some((n) => !prevIds.has(n.id));

      st.nodes = syncSimNodes(subjChanged || opts.resetLayout ? [] : st.nodes, data.nodes, data.edges, {
        preserveExistingPos: !subjChanged && !opts.resetLayout,
        forceOrganicInit: opts.resetLayout || (subjChanged && !data.nodes.some((n) => n.pinnedPos)),
      });
      st.edges = filtered;

      // 若是首次切换学科、有新边或重置，先同步跑 45 步冷启动预热，避免打开时像一团挤压再炸开
      const shouldWarmStart = subjChanged || opts.resetLayout || (prevEdgeCount === 0 && filtered.length > 0);
      if (shouldWarmStart && st.nodes.length > 1) {
        let a = 0.9;
        for (let k = 0; k < 55; k++) {
          a = stepForceSimulation(st.nodes, st.edges, st.forces, a);
        }
        st.alpha = 0.42;
      } else if (hasNewNodes || filtered.length !== prevEdgeCount) {
        st.alpha = Math.max(st.alpha, 0.55);
      }

      if (opts.fit || needFitRef.current || subjChanged) {
        needFitRef.current = false;
        requestAnimationFrame(() => fitSimNodes());
      } else {
        wakeRender();
      }
    },
    [visibleRelations, fitSimNodes, wakeRender],
  );

  // 当关系筛选变化时，同步更新模拟里的可见边
  useEffect(() => {
    if (!snapshot) return;
    simRef.current.edges = snapshot.edges.filter((e) => visibleRelations[e.relation]);
    wakeRender();
  }, [snapshot, visibleRelations, wakeRender]);

  // Canvas 尺寸自适应（ResizeObserver + DPR）
  useEffect(() => {
    if (!open) return;
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const resize = () => {
      const rect = wrap.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      const w = Math.max(1, Math.round(rect.width));
      const h = Math.max(1, Math.round(rect.height));
      sizeRef.current = { width: w, height: h, dpr };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      if (needFitRef.current && simRef.current.nodes.length > 0) {
        needFitRef.current = false;
        fitSimNodes();
      } else {
        wakeRender();
      }
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [open, snapshot?.nodes.length, fitSimNodes, wakeRender]);

  // 非 passive 滚轮缩放（鼠标中心缩放）
  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const sx = clientX !== undefined ? clientX - rect.left : rect.width / 2;
      const sy = clientY !== undefined ? clientY - rect.top : rect.height / 2;
      const v = simRef.current.view;
      const nextZoom = clamp(v.zoom * factor, 0.22, 2.8);
      const wx = (sx - v.x) / v.zoom;
      const wy = (sy - v.y) / v.zoom;
      simRef.current.view = {
        x: sx - wx * nextZoom,
        y: sy - wy * nextZoom,
        zoom: nextZoom,
      };
      setZoomPct(Math.round(nextZoom * 100));
      wakeRender();
    },
    [wakeRender],
  );

  useEffect(() => {
    if (!open) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // 支持触控板细腻缩放与鼠标滚轮缩放
      const factor = e.deltaY < 0 ? 1.09 : 0.918;
      zoomAt(factor, e.clientX, e.clientY);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [open, snapshot?.nodes.length, zoomAt]);

  // 加载图谱数据
  const loadGraph = useCallback(
    async (subj: SubjectId, opts: { silent?: boolean; fit?: boolean; resetLayout?: boolean } = {}) => {
      if (!opts.silent) setLoading(true);
      try {
        const data = await getKnowledgeGraph(subj);
        setSnapshot(data);
        applySnapshotToSim(data, { fit: opts.fit, resetLayout: opts.resetLayout });
      } catch (e) {
        if (!opts.silent) notify(`加载知识图谱失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      } finally {
        if (!opts.silent) setLoading(false);
      }
    },
    [applySnapshotToSim, notify],
  );

  useEffect(() => {
    if (!open) return;
    void loadGraph(subject, { silent: snapshot !== null && snapshot.subject === subject });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, subject, kpStore.version]);

  // 后台自动织网进行中时，轻轮询同步最新专题与关系
  useEffect(() => {
    if (!open || !snapshot?.weaving) return;
    const t = setInterval(() => {
      void loadGraph(subject, { silent: true });
    }, 1200);
    return () => clearInterval(t);
  }, [open, snapshot?.weaving, subject, loadGraph]);

  // 首次打开时，若存在历史迁移留下的 pending 节点且已配置 AI，自动触发一次后台增量织网
  useEffect(() => {
    if (!open || !snapshot || snapshot.subject !== subject) return;
    if (!aiReady.ok || aiBusy || snapshot.weaving) return;
    if (snapshot.stats.pendingCount === 0 || snapshot.nodes.length === 0) return;
    if (autoWeavedSubjectsRef.current.has(subject)) return;
    autoWeavedSubjectsRef.current.add(subject);

    const ac = new AbortController();
    aiAbortRef.current = ac;
    setAiBusy('incremental');
    void buildKnowledgeGraph({ subject, mode: 'incremental' }, ac.signal)
      .then((res) => {
        setSnapshot(res.snapshot);
        applySnapshotToSim(res.snapshot, { fit: true });
        knowledgeStore.bump();
        if (res.edgesAdded > 0 || res.clustersUpdated > 0) {
          notify(`AI 已自动梳理 ${res.targetCount} 个知识点并建立 ${res.edgesAdded} 条知识关联`);
        }
      })
      .catch(() => {
        /* 自动触发失败静默，用户仍可手动点「AI 补全关联」 */
      })
      .finally(() => {
        if (aiAbortRef.current === ac) aiAbortRef.current = null;
        setAiBusy(null);
      });
  }, [open, snapshot, subject, aiReady.ok, aiBusy, applySnapshotToSim, notify]);

  // Esc 分级退出
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('.choice-backdrop:not(.kg-backdrop), .ui-menu')) return;
      e.stopPropagation();
      if (linkMode) {
        setLinkMode(false);
        setLinkSourceId(null);
        simRef.current.cursorWorld = null;
        wakeRender();
      } else if (addOpen) {
        setAddOpen(false);
      } else if (controlsOpen) {
        setControlsOpen(false);
      } else if (selectedNodeId || selectedEdgeId) {
        setSelectedNodeId(null);
        setSelectedEdgeId(null);
      } else {
        ui.closeKnowledgeGraph();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, linkMode, addOpen, controlsOpen, selectedNodeId, selectedEdgeId, wakeRender]);

  // 工具：屏幕坐标转世界坐标
  const clientToWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const v = simRef.current.view;
    return {
      x: (clientX - rect.left - v.x) / v.zoom,
      y: (clientY - rect.top - v.y) / v.zoom,
    };
  };

  const handleCreateEdge = useCallback(
    async (fromId: string, toId: string, relation: KgRelation) => {
      if (fromId === toId) return;
      try {
        const res = await upsertKnowledgeGraphEdge({ fromId, toId, relation });
        setLinkSourceId(null);
        simRef.current.cursorWorld = null;
        setSelectedNodeId(null);
        setSelectedEdgeId(res.edge.id);
        setInspectorOpen(true);
        await loadGraph(subject, { silent: true });
        wakeRender(0.5);
        notify(`已建立「${KG_RELATION_META[relation].label}」关系`);
      } catch (e) {
        notify(`连线失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      }
    },
    [loadGraph, subject, wakeRender, notify],
  );

  // Canvas 指针交互：拖拽节点（带弹性物理）、Shift+拖出连线、点选节点/边、平移画布
  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    setHoveredNodeId(null);
    setHoveredEdgeId(null);
    const canvas = e.currentTarget;
    const w = clientToWorld(e.clientX, e.clientY);
    const st = simRef.current;
    const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);

    if (hitN) {
      if (linkMode) {
        if (!linkSourceId) {
          setLinkSourceId(hitN.id);
          st.cursorWorld = { x: hitN.x, y: hitN.y };
          wakeRender();
        } else if (linkSourceId === hitN.id) {
          setLinkSourceId(null);
          st.cursorWorld = null;
          wakeRender();
        } else {
          void handleCreateEdge(linkSourceId, hitN.id, linkRelation);
        }
        return;
      }

      // 按住 Shift 直接从节点拖出连线到另一个节点（快捷手势）
      if (e.shiftKey) {
        canvas.setPointerCapture(e.pointerId);
        setLinkSourceId(hitN.id);
        st.cursorWorld = { x: w.x, y: w.y };
        dragRef.current = { kind: 'shift-link', fromId: hitN.id, startClientX: e.clientX, startClientY: e.clientY };
        wakeRender();
        return;
      }

      canvas.setPointerCapture(e.pointerId);
      hitN.fx = hitN.x;
      hitN.fy = hitN.y;
      st.dragging = true;
      dragRef.current = {
        kind: 'node',
        nodeId: hitN.id,
        startClientX: e.clientX,
        startClientY: e.clientY,
        moved: false,
      };
      wakeRender();
      return;
    }

    // 检查是否点击在关系边上
    if (!linkMode) {
      const hitE = hitTestEdge(st.nodes, st.edges, w.x, w.y, st.view.zoom);
      if (hitE) {
        setSelectedNodeId(null);
        setSelectedEdgeId(hitE.id);
        setInspectorOpen(true);
        return;
      }
    }

    // 空白处拖动画布平移
    canvas.setPointerCapture(e.pointerId);
    dragRef.current = {
      kind: 'pan',
      startClientX: e.clientX,
      startClientY: e.clientY,
      origViewX: st.view.x,
      origViewY: st.view.y,
      moved: false,
    };
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const w = clientToWorld(e.clientX, e.clientY);
    const st = simRef.current;
    const d = dragRef.current;

    if (linkMode && linkSourceId) {
      st.cursorWorld = w;
      const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);
      const nextHov = hitN?.id ?? null;
      setHoveredNodeId(nextHov);
      wakeRender();
      return;
    }

    if (d) {
      if (d.kind === 'shift-link') {
        st.cursorWorld = w;
        const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);
        const nextHov = hitN?.id ?? null;
        setHoveredNodeId(nextHov);
        wakeRender();
        return;
      }
      if (d.kind === 'node') {
        if (!d.moved && Math.hypot(e.clientX - d.startClientX, e.clientY - d.startClientY) >= 4) {
          d.moved = true;
          wakeRender(0.45);
        }
        if (d.moved) {
          const node = st.nodes.find((n) => n.id === d.nodeId);
          if (node) {
            node.fx = w.x;
            node.fy = w.y;
            node.x = w.x;
            node.y = w.y;
            wakeRender(0.32);
          }
        }
        return;
      }
      if (d.kind === 'pan') {
        const dx = e.clientX - d.startClientX;
        const dy = e.clientY - d.startClientY;
        if (!d.moved && Math.hypot(dx, dy) >= 4) d.moved = true;
        if (d.moved) {
          st.view = { ...st.view, x: d.origViewX + dx, y: d.origViewY + dy };
          wakeRender();
        }
        return;
      }
    }

    const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);
    const hitE = hitN ? null : hitTestEdge(st.nodes, st.edges, w.x, w.y, st.view.zoom);
    setHoveredNodeId(hitN?.id ?? null);
    setHoveredEdgeId(hitE?.id ?? null);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    const st = simRef.current;
    st.dragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!d) return;

    if (d.kind === 'shift-link') {
      const w = clientToWorld(e.clientX, e.clientY);
      const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);
      setLinkSourceId(null);
      st.cursorWorld = null;
      wakeRender();
      if (hitN && hitN.id !== d.fromId) {
        void handleCreateEdge(d.fromId, hitN.id, linkRelation);
      }
      return;
    }

    if (d.kind === 'pan') {
      if (!d.moved) {
        if (linkMode && linkSourceId) {
          setLinkSourceId(null);
          st.cursorWorld = null;
          wakeRender();
        } else {
          setSelectedNodeId(null);
          setSelectedEdgeId(null);
          setFocusCluster(null);
        }
      }
      return;
    }

    if (d.kind === 'node') {
      const node = st.nodes.find((n) => n.id === d.nodeId);
      if (node) {
        node.fx = null;
        node.fy = null;
      }
      if (!d.moved) {
        setSelectedEdgeId(null);
        setSelectedNodeId(d.nodeId);
        setInspectorOpen(true);
        wakeRender();
        return;
      }
      if (node) {
        const finalX = Math.round(node.x);
        const finalY = Math.round(node.y);
        node.pinnedPos = true;
        setSnapshot((prev) =>
          prev
            ? {
                ...prev,
                nodes: prev.nodes.map((n) => (n.id === node.id ? { ...n, x: finalX, y: finalY, pinnedPos: true } : n)),
              }
            : prev,
        );
        wakeRender();
        void batchUpdateKnowledgeGraphPositions([{ id: node.id, x: finalX, y: finalY, pinnedPos: true }]).catch((err) => {
          notify(`保存节点坐标失败：${err instanceof Error ? err.message : String(err)}`, 'error');
        });
      }
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const w = clientToWorld(e.clientX, e.clientY);
    const st = simRef.current;
    const hitN = hitTestNode(st.nodes, w.x, w.y, st.view.zoom, st.display.nodeScale);
    if (hitN) {
      setSelectedNodeId(hitN.id);
      setSelectedEdgeId(null);
      setInspectorOpen(true);
      focusNodeById(hitN.id);
    }
  };

  // ==================== 业务操作 ====================

  const nodes = useMemo(() => snapshot?.nodes ?? [], [snapshot]);
  const edges = useMemo(() => snapshot?.edges ?? [], [snapshot]);
  const nodeMap = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);

  const selectedNode = selectedNodeId ? nodeMap.get(selectedNodeId) ?? null : null;
  const selectedEdge = selectedEdgeId ? edges.find((e) => e.id === selectedEdgeId) ?? null : null;

  useEffect(() => {
    if (!selectedNode) return;
    setEditPoint(selectedNode.point);
    setEditCluster(selectedNode.cluster);
    setEditGrade(selectedNode.grade);
    setEditNote(selectedNode.note);
  }, [selectedNode?.id, selectedNode?.point, selectedNode?.cluster, selectedNode?.grade, selectedNode?.note]);

  useEffect(() => {
    if (!selectedEdge) return;
    setEditEdgeRel(selectedEdge.relation);
    setEditEdgeLabel(selectedEdge.label);
  }, [selectedEdge?.id, selectedEdge?.relation, selectedEdge?.label]);

  const clusterStats = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of nodes) {
      const c = n.cluster.trim();
      if (!c) continue;
      m.set(c, (m.get(c) ?? 0) + 1);
    }
    return [...m.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
  }, [nodes]);

  const selectedNodeRelations = useMemo(() => {
    if (!selectedNode)
      return {
        incoming: [] as KnowledgeGraphEdge[],
        outgoing: [] as KnowledgeGraphEdge[],
        lateral: [] as KnowledgeGraphEdge[],
        prereqPoints: [] as string[],
      };
    const incoming: KnowledgeGraphEdge[] = [];
    const outgoing: KnowledgeGraphEdge[] = [];
    const lateral: KnowledgeGraphEdge[] = [];
    const prereqPoints: string[] = [];
    for (const e of edges) {
      const directed = KG_RELATION_META[e.relation].directed;
      if (e.toId === selectedNode.id) {
        if (directed) {
          incoming.push(e);
          if (e.relation === 'prerequisite') {
            const src = nodeMap.get(e.fromId);
            if (src) prereqPoints.push(src.point);
          }
        } else lateral.push(e);
      } else if (e.fromId === selectedNode.id) {
        if (directed) outgoing.push(e);
        else lateral.push(e);
      }
    }
    return { incoming, outgoing, lateral, prereqPoints };
  }, [selectedNode, edges, nodeMap]);

  const handleRunAiWeave = async (mode: 'incremental' | 'rebuild') => {
    if (!aiReady.ok) {
      notify(aiReady.reason || '尚未配置 AI 模型，请先在右上角设置中配置模型', 'error');
      return;
    }
    if (aiBusy) return;
    if (mode === 'rebuild' && snapshot && snapshot.nodes.length > 0) {
      const ok = await askConfirm({
        title: 'AI 重构当前学科知识图谱',
        message: `AI 将重新规划「${SUBJECTS[subject].label}」的 ${snapshot.nodes.length} 个知识点的专题聚类与关系网络。你手动调整的关系边（${snapshot.stats.manualEdgeCount} 条）与锁定位置都会被严格保留。`,
        confirmLabel: '开始 AI 重构',
      });
      if (!ok) return;
    }

    const ac = new AbortController();
    aiAbortRef.current = ac;
    setAiBusy(mode);
    try {
      const res = await buildKnowledgeGraph({ subject, mode }, ac.signal);
      setSnapshot(res.snapshot);
      applySnapshotToSim(res.snapshot, { resetLayout: mode === 'rebuild', fit: true });
      knowledgeStore.bump();
      if (mode === 'rebuild') {
        notify(`AI 图谱重构完成：归类 ${res.clustersUpdated} 个节点，建立 ${res.edgesAdded} 条教学关系`);
      } else if (res.targetCount === 0) {
        notify('所有知识点都已入网且已有关系，如需整体重新梳理可点击「AI 重构」');
      } else {
        notify(`AI 已为 ${res.targetCount} 个知识点补全入网：新增 ${res.edgesAdded} 条关系`);
      }
    } catch (e) {
      if ((e as Error)?.name === 'AbortError' || (e as { code?: string })?.code === 'ABORTED') return;
      showModelError({ task: mode === 'rebuild' ? 'AI 重构知识图谱' : 'AI 构建知识图谱', error: e });
    } finally {
      aiAbortRef.current = null;
      setAiBusy(null);
    }
  };

  /** 释放全部锁定坐标并重新激发 Obsidian 物理模拟自然展开星图。 */
  const handleRestartPhysics = async (unpinAll = true) => {
    if (!snapshot || !snapshot.nodes.length) return;
    if (unpinAll && snapshot.nodes.some((n) => n.pinnedPos)) {
      const items = simRef.current.nodes.map((n) => ({
        id: n.id,
        x: Math.round(n.x),
        y: Math.round(n.y),
        pinnedPos: false,
      }));
      for (const n of simRef.current.nodes) n.pinnedPos = false;
      setSnapshot((prev) => (prev ? { ...prev, nodes: prev.nodes.map((n) => ({ ...n, pinnedPos: false })) } : prev));
      void batchUpdateKnowledgeGraphPositions(items).catch(() => {
        /* ignore */
      });
    }
    // 轻微扰动并重新加热物理引擎
    const golden = Math.PI * (3 - Math.sqrt(5));
    simRef.current.nodes.forEach((n, idx) => {
      if (n.pinnedPos) return;
      const r = 38 + Math.sqrt(idx + 1) * 30;
      const a = idx * golden;
      n.x = Math.cos(a) * r;
      n.y = Math.sin(a) * r;
      n.vx = 0;
      n.vy = 0;
    });
    let a = 1;
    for (let k = 0; k < 35; k++) a = stepForceSimulation(simRef.current.nodes, simRef.current.edges, simRef.current.forces, a);
    fitSimNodes();
    wakeRender(0.85);
    notify('已重启力导向物理模拟，星图正在自然舒展');
  };

  const handleQuickAdd = async () => {
    const raw = addText
      .split(/[,，、;；\n]+/)
      .map((s) => cleanKnowledgePoint(s))
      .filter(Boolean);
    const pts = normalizeKnowledgePoints(raw, 40);
    if (!pts.length) return notify('请输入至少一个知识点名称', 'error');
    setAdding(true);
    try {
      const res = await upsertKnowledgeLibrary({
        points: pts,
        subject,
        grade: addGrade.trim(),
        source: 'manual',
        addToGlobal: true,
        addToBoard: false,
      });
      const fresh = await getKnowledgeGraph(subject);
      if (addCluster.trim()) {
        const addedSet = new Set(pts.map((p) => p.toLowerCase().replace(/\s+/g, '')));
        for (const n of fresh.nodes) {
          if (addedSet.has(n.point.toLowerCase().replace(/\s+/g, ''))) {
            await updateKnowledgeGraphNode(n.id, { cluster: addCluster.trim() });
          }
        }
      }
      setAddText('');
      setAddOpen(false);
      knowledgeStore.bump();
      const updated = await getKnowledgeGraph(subject);
      setSnapshot(updated);
      applySnapshotToSim(updated);
      wakeRender(0.75);
      const firstNew = updated.nodes.find((n) => pts.includes(n.point));
      if (firstNew) {
        setSelectedNodeId(firstNew.id);
        setSelectedEdgeId(null);
        setInspectorOpen(true);
        requestAnimationFrame(() => focusNodeById(firstNew.id));
      }
      notify(
        res.addedGlobal > 0
          ? `已新增 ${res.addedGlobal} 个知识点并落入星图${aiReady.ok ? '，AI 正在后台自动梳理关系…' : ''}`
          : '这些知识点已在图谱中，已为你定位',
      );
    } catch (e) {
      notify(`添加失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setAdding(false);
    }
  };

  const handleQuickImportCatalog = async () => {
    const book = KP_CATALOG[SUBJECT_TO_CATALOG[subject]];
    const stage: Stage = book['初中']?.length ? '初中' : (Object.keys(book)[0] as Stage);
    const pts = [...(book[stage] ?? [])].slice(0, 14);
    if (!pts.length) return;
    setAdding(true);
    try {
      const res = await upsertKnowledgeLibrary({
        points: pts,
        subject,
        grade: stage,
        source: 'catalog',
        addToGlobal: true,
        addToBoard: false,
      });
      knowledgeStore.bump();
      autoWeavedSubjectsRef.current.delete(subject);
      await loadGraph(subject, { resetLayout: true, fit: true });
      notify(`已导入 ${res.addedGlobal} 个${SUBJECTS[subject].label}（${stage}）核心知识点${aiReady.ok ? '，AI 正在自动构图…' : ''}`);
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setAdding(false);
    }
  };

  const handleSaveNode = async () => {
    if (!selectedNode || savingNode) return;
    const cleanName = cleanKnowledgePoint(editPoint);
    if (!cleanName) return notify('知识点名称不能为空', 'error');
    setSavingNode(true);
    try {
      const needGlobalUpdate =
        cleanName !== selectedNode.point || editGrade.trim() !== selectedNode.grade || editNote.trim() !== selectedNode.note;
      let targetId = selectedNode.id;
      if (needGlobalUpdate) {
        const res = await updateGlobalKnowledge(selectedNode.id, {
          point: cleanName,
          grade: editGrade.trim(),
          note: editNote.trim(),
        });
        targetId = res.item.id;
      }
      if (editCluster.trim() !== selectedNode.cluster) {
        await updateKnowledgeGraphNode(targetId, { cluster: editCluster.trim() });
      }
      setSelectedNodeId(targetId);
      knowledgeStore.bump();
      await loadGraph(subject, { silent: true });
      wakeRender(0.4);
      notify('节点信息已保存');
    } catch (e) {
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSavingNode(false);
    }
  };

  const handleTogglePinPos = async (pinnedPos: boolean) => {
    if (!selectedNode) return;
    try {
      const simN = simRef.current.nodes.find((n) => n.id === selectedNode.id);
      const x = simN ? Math.round(simN.x) : selectedNode.x;
      const y = simN ? Math.round(simN.y) : selectedNode.y;
      await updateKnowledgeGraphNode(selectedNode.id, { pinnedPos, x, y });
      if (simN) simN.pinnedPos = pinnedPos;
      setSnapshot((prev) =>
        prev
          ? { ...prev, nodes: prev.nodes.map((n) => (n.id === selectedNode.id ? { ...n, pinnedPos, x, y } : n)) }
          : prev,
      );
      wakeRender(pinnedPos ? undefined : 0.45);
    } catch (e) {
      notify(`更新失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const handleDeleteNode = async () => {
    if (!selectedNode) return;
    const ok = await askConfirm({
      title: '删除知识点节点',
      message: `确定从全局知识点库与知识图谱中删除「${selectedNode.point}」及其关联连线吗？题库和白板题卡上的原有标签不受影响。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteGlobalKnowledge(selectedNode.id);
      setSelectedNodeId(null);
      knowledgeStore.bump();
      await loadGraph(subject, { silent: true });
      wakeRender(0.35);
      notify(`已删除「${selectedNode.point}」`);
    } catch (e) {
      notify(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const handleSaveEdge = async (patch?: { relation?: KgRelation; label?: string; reverse?: boolean }) => {
    if (!selectedEdge || savingEdge) return;
    setSavingEdge(true);
    try {
      const res = await updateKnowledgeGraphEdge(selectedEdge.id, {
        relation: patch?.relation ?? editEdgeRel,
        label: patch?.label !== undefined ? patch.label : editEdgeLabel.trim(),
        reverse: patch?.reverse,
      });
      setSelectedEdgeId(res.edge.id);
      await loadGraph(subject, { silent: true });
      wakeRender(0.25);
      notify(patch?.reverse ? '已反转关系方向' : '关系边已更新（AI 重构时保留）');
    } catch (e) {
      notify(`更新关系失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSavingEdge(false);
    }
  };

  const handleDeleteEdge = async (edgeId: string) => {
    try {
      await deleteKnowledgeGraphEdge(edgeId);
      if (selectedEdgeId === edgeId) setSelectedEdgeId(null);
      await loadGraph(subject, { silent: true });
      wakeRender(0.35);
      notify('已删除该关系边');
    } catch (e) {
      notify(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const openComposeWith = (points: string[]) => {
    const clean = normalizeKnowledgePoints(points, MAX_KP);
    if (!clean.length) return;
    ui.closeKnowledgeGraph();
    ui.openCompose({ points: clean });
  };

  const updateForce = <K extends keyof ForceSettings>(key: K, val: ForceSettings[K]) => {
    setForces((prev) => {
      const next = { ...prev, [key]: val };
      simRef.current.forces = next;
      wakeRender(0.6);
      return next;
    });
  };

  if (!open) return null;

  const isDark = display.theme === 'dark';
  const isWeaving = Boolean(aiBusy || snapshot?.weaving);
  const pendingCount = snapshot?.stats.pendingCount ?? 0;
  const linkSourceNode = linkSourceId ? nodeMap.get(linkSourceId) ?? null : null;
  const nodeDirty =
    selectedNode != null &&
    (cleanKnowledgePoint(editPoint) !== selectedNode.point ||
      editCluster.trim() !== selectedNode.cluster ||
      editGrade.trim() !== selectedNode.grade ||
      editNote.trim() !== selectedNode.note);

  const hoveredAny = hoveredNodeId !== null || hoveredEdgeId !== null;

  return (
    <div
      className="choice-backdrop kg-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) ui.closeKnowledgeGraph();
      }}
    >
      <div className={`kg-modal ${isDark ? 'is-dark' : 'is-light'}`} role="dialog" aria-modal="true" aria-label="AI 知识图谱工作台">
        {/* 顶栏 */}
        <header className="kg-head">
          <div className="kg-head-title">
            <span className="kg-brand-ico">
              <Icon name="graph" size={17} />
            </span>
            <div className="kg-title-row">
              <h3>知识图谱</h3>
              {snapshot && (
                <span className="kg-stat-pill">
                  {snapshot.stats.nodeCount} 节点 · {snapshot.stats.edgeCount} 关系
                </span>
              )}
              {isWeaving ? (
                <span className="kg-status-pill is-weaving">
                  <span className="spinner" /> AI 正在梳理星图…
                </span>
              ) : pendingCount > 0 ? (
                <span className="kg-status-pill is-pending">{pendingCount} 个待入网</span>
              ) : null}
            </div>
          </div>

          <SegGroup className="seg-sm kg-subj-seg" as="div" role="radiogroup" aria-label="图谱学科">
            {SUBJECT_IDS.map((id) => {
              const cnt = snapshot?.subjectCounts?.[id] ?? 0;
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={subject === id}
                  className={subject === id ? 'is-on' : ''}
                  onClick={() => {
                    if (id === subject) return;
                    setHoveredNodeId(null);
                    setHoveredEdgeId(null);
                    setSubject(id);
                    setSelectedNodeId(null);
                    setSelectedEdgeId(null);
                    setFocusCluster(null);
                    setLinkSourceId(null);
                    needFitRef.current = true;
                  }}
                >
                  {SUBJECTS[id].label}
                  {cnt > 0 && <span className="kp-tab-cnt">{cnt}</span>}
                </button>
              );
            })}
          </SegGroup>

          <span className="spacer" />

          <div className="kg-head-actions">
            <button
              type="button"
              className={`kg-tool-btn ${addOpen ? 'is-on' : ''}`}
              onClick={() => setAddOpen((v) => !v)}
              title="新增知识点并自动加入星图"
            >
              <Icon name="plus" size={14} /> 新增
            </button>
            <button
              type="button"
              className={`kg-tool-btn ${linkMode ? 'is-on' : ''}`}
              disabled={nodes.length < 2}
              onClick={() => {
                setLinkMode((v) => {
                  if (v) {
                    setLinkSourceId(null);
                    simRef.current.cursorWorld = null;
                  }
                  return !v;
                });
              }}
              title="手动在两个知识点之间连线（平时按住 Shift 直接从节点拖向另一节点也可连线）"
            >
              <Icon name="link" size={14} /> {linkMode ? '退出连线' : '连线'}
            </button>
            <button
              type="button"
              className={`kg-tool-btn ${pendingCount > 0 ? 'is-accent' : ''}`}
              disabled={!aiReady.ok || Boolean(aiBusy) || !nodes.length}
              title={aiReady.ok ? '让 AI 为新加入或未连线知识点自动归类专题并补全关系' : aiReady.reason}
              onClick={() => void handleRunAiWeave('incremental')}
            >
              {aiBusy === 'incremental' ? <span className="spinner" /> : <Icon name="spark" size={14} />}
              AI 补全{pendingCount > 0 ? ` (${pendingCount})` : ''}
            </button>
            <button
              type="button"
              className="kg-tool-btn"
              disabled={!aiReady.ok || Boolean(aiBusy) || nodes.length < 2}
              title={aiReady.ok ? '全局重新规划 AI 专题与关系（保留手动连线与锁位）' : aiReady.reason}
              onClick={() => void handleRunAiWeave('rebuild')}
            >
              {aiBusy === 'rebuild' ? <span className="spinner" /> : <Icon name="refresh" size={14} />}
              AI 重构
            </button>
            <button
              type="button"
              className={`kg-tool-btn ${inspectorOpen ? 'is-on' : ''}`}
              onClick={() => setInspectorOpen((v) => !v)}
              title={inspectorOpen ? '收起右侧属性面板（更大星图视野）' : '展开右侧属性面板'}
            >
              <Icon name="layout" size={14} />
            </button>
            <button type="button" className="kg-close-btn" aria-label="关闭" title="关闭（Esc）" onClick={() => ui.closeKnowledgeGraph()}>
              <Icon name="close" size={17} />
            </button>
          </div>
        </header>

        {/* 快速新增条 */}
        {addOpen && (
          <div className="kg-quick-add">
            <input
              className="field kg-quick-add-input"
              autoFocus
              value={addText}
              onChange={(e) => setAddText(e.target.value)}
              placeholder={`输入${SUBJECTS[subject].label}知识点（顿号/逗号分隔可批量添加，如：欧姆定律、并联电路）`}
              onKeyDown={(e) => e.key === 'Enter' && void handleQuickAdd()}
            />
            <div className="kg-quick-add-grade">
              <GradeField value={addGrade} onChange={setAddGrade} />
            </div>
            <input
              className="field kg-quick-add-cluster"
              value={addCluster}
              maxLength={24}
              onChange={(e) => setAddCluster(e.target.value)}
              placeholder="可选专题（留空由 AI 归类）"
              onKeyDown={(e) => e.key === 'Enter' && void handleQuickAdd()}
            />
            <button type="button" className="btn-primary btn-sm" disabled={adding || !addText.trim()} onClick={() => void handleQuickAdd()}>
              {adding ? '入图中…' : '加入星图'}
            </button>
            <button type="button" className="kg-tool-btn" onClick={() => setAddOpen(false)}>
              取消
            </button>
          </div>
        )}

        {/* 手动连线模式提示条 */}
        {linkMode && (
          <div className="kg-link-banner">
            <span className="kg-link-banner-title">
              <Icon name="link" size={14} /> 手动连线模式：
              {linkSourceNode ? (
                <>
                  已选起点 <b>「{linkSourceNode.point}」</b>，请点击目标星体完成连线
                </>
              ) : (
                '依次点击起点和终点建立关系（提示：平时按住 Shift 直接拖拽连线更快捷）'
              )}
            </span>
            <SegGroup className="seg-sm" as="div" role="radiogroup" aria-label="连线关系类型">
              {KG_RELATIONS.map((rel) => (
                <button
                  key={rel}
                  type="button"
                  role="radio"
                  aria-checked={linkRelation === rel}
                  className={linkRelation === rel ? 'is-on' : ''}
                  onClick={() => setLinkRelation(rel)}
                >
                  {KG_RELATION_META[rel].label}
                </button>
              ))}
            </SegGroup>
            <button
              type="button"
              className="kg-tool-btn"
              onClick={() => {
                setLinkMode(false);
                setLinkSourceId(null);
                simRef.current.cursorWorld = null;
                wakeRender();
              }}
            >
              完成
            </button>
          </div>
        )}

        {/* 主体：Obsidian 沉浸星图画布 + 可折叠右侧属性栏 */}
        <div className="kg-body">
          <div className={`kg-canvas-wrap ${linkMode ? 'is-linking' : ''} ${hoveredAny ? 'is-hovering' : ''}`} ref={wrapRef}>
            {loading && !snapshot ? (
              <div className="kg-empty">
                <span className="spinner" /> 正在加载知识星图…
              </div>
            ) : nodes.length === 0 ? (
              <div className="kg-empty">
                <div className="kg-empty-ico">
                  <Icon name="graph" size={32} />
                </div>
                <h4>{SUBJECTS[subject].label}知识星图还没有知识点</h4>
                <p>手动添加、导入教材目录、录题入库或 AI 出题/识别后，所有新知识点都会自动落入星图并由 AI 梳理前置与关联网络。</p>
                <div className="kg-empty-actions">
                  <button type="button" className="btn-primary btn-sm" onClick={() => setAddOpen(true)}>
                    <Icon name="plus" size={14} /> 手动添加知识点
                  </button>
                  <button type="button" className="kg-tool-btn" disabled={adding} onClick={() => void handleQuickImportCatalog()}>
                    <Icon name="spark" size={14} /> 导入教材核心知识点试一试
                  </button>
                </div>
              </div>
            ) : (
              <canvas
                ref={canvasRef}
                className="kg-canvas"
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onDoubleClick={onDoubleClick}
                onPointerLeave={() => {
                  if (!dragRef.current) {
                    setHoveredNodeId(null);
                    setHoveredEdgeId(null);
                  }
                }}
              />
            )}

            {/* 悬浮左上：搜索框 + 关系速滤 */}
            {nodes.length > 0 && (
              <div className="kg-float-tl">
                <div
                  className="kg-float-search"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && q.trim()) {
                      const kw = q.trim().toLowerCase();
                      const hit = nodes.find(
                        (n) => n.point.toLowerCase().includes(kw) || n.cluster.toLowerCase().includes(kw),
                      );
                      if (hit) {
                        setSelectedNodeId(hit.id);
                        setSelectedEdgeId(null);
                        setInspectorOpen(true);
                        focusNodeById(hit.id);
                      }
                    }
                  }}
                >
                  <SearchField ariaLabel="搜索星图知识点" value={q} onChange={setQ} placeholder="搜索知识点或专题…" />
                </div>
                {focusCluster && (
                  <button
                    type="button"
                    className="kg-focus-pill"
                    onClick={() => {
                      setFocusCluster(null);
                      fitSimNodes();
                    }}
                  >
                    <span className="kg-dot" style={{ background: clusterColor(focusCluster, display.theme) }} />
                    专题：{focusCluster}
                    <Icon name="close" size={12} />
                  </button>
                )}
              </div>
            )}

            {/* 悬浮右上：Obsidian 标志性可折叠「显示与力参数」面板 */}
            <div className="kg-float-tr">
              <div className="kg-float-tr-bar">
                <button
                  type="button"
                  className="kg-glass-btn"
                  onClick={() => setTheme(isDark ? 'light' : 'dark')}
                  aria-label={isDark ? '切换到明亮教研' : '切换到深邃星图'}
                  title={isDark ? '切换到明亮教研' : '切换到深邃星图'}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                    {isDark ? (
                      <>
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4L19 5" />
                      </>
                    ) : <path d="M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z" />}
                  </svg>
                </button>
                <button
                  type="button"
                  className={`kg-glass-btn ${controlsOpen ? 'is-on' : ''}`}
                  onClick={() => setControlsOpen((v) => !v)}
                  title="显示选项、力导向参数与关系筛选"
                >
                  <Icon name="settings" size={14} /> 显示与力参数
                </button>
              </div>

              {controlsOpen && (
                <div className="kg-settings-pop" onPointerDown={(e) => e.stopPropagation()}>
                  <div className="kg-pop-head">
                    <span>显示与力参数</span>
                    <button
                      type="button"
                      className="kg-close-btn"
                      aria-label="收起参数面板"
                      onClick={() => setControlsOpen(false)}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>

                  <div className="kg-pop-sec">
                    <div className="kg-pop-title">外观与显示</div>
                    <SegGroup className="seg-sm kg-theme-seg" as="div" role="radiogroup" aria-label="图谱主题">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={display.theme === 'light'}
                        className={display.theme === 'light' ? 'is-on' : ''}
                        onClick={() => setTheme('light')}
                      >
                        明亮教研
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={display.theme === 'dark'}
                        className={display.theme === 'dark' ? 'is-on' : ''}
                        onClick={() => setTheme('dark')}
                      >
                        深邃星图
                      </button>
                    </SegGroup>
                    <div className="kg-pop-switches">
                      <Switch
                        size="sm"
                        checked={display.showArrows}
                        onChange={(v) => setDisplay((d) => ({ ...d, showArrows: v }))}
                        label="关系方向箭头"
                        hint="在前置、包含连线上显示指向"
                      />
                      <Switch
                        size="sm"
                        checked={display.showAllEdgeLabels}
                        onChange={(v) => setDisplay((d) => ({ ...d, showAllEdgeLabels: v }))}
                        label="常显连线文字"
                        hint="关闭时仅悬停或选中才浮现标签"
                      />
                      <Switch
                        size="sm"
                        checked={display.showClusterGlow}
                        onChange={(v) => setDisplay((d) => ({ ...d, showClusterGlow: v }))}
                        label="专题星云光晕"
                        hint="按专题渲染柔和的星团背景光晕"
                      />
                    </div>
                    <div className="kg-slider-group">
                      <label className="kg-slider-row">
                        <span>节点大小</span>
                        <b>{Math.round(display.nodeScale * 100)}%</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0.65}
                          max={1.65}
                          step={0.05}
                          value={display.nodeScale}
                          style={rangeStyle(display.nodeScale, 0.65, 1.65)}
                          onChange={(e) => setDisplay((d) => ({ ...d, nodeScale: Number(e.target.value) }))}
                        />
                      </label>
                      <label className="kg-slider-row">
                        <span>文字淡出阈值</span>
                        <b>{Math.round(display.labelFadeThreshold * 100)}%</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0.2}
                          max={1.15}
                          step={0.05}
                          value={display.labelFadeThreshold}
                          style={rangeStyle(display.labelFadeThreshold, 0.2, 1.15)}
                          onChange={(e) => setDisplay((d) => ({ ...d, labelFadeThreshold: Number(e.target.value) }))}
                        />
                      </label>
                    </div>
                  </div>

                  <div className="kg-pop-sec">
                    <div className="kg-pop-title">关系筛选</div>
                    <div className="kg-rel-filters">
                      {KG_RELATIONS.map((rel) => {
                        const meta = KG_RELATION_META[rel];
                        const on = visibleRelations[rel];
                        return (
                          <button
                            key={rel}
                            type="button"
                            className={`kg-rel-chip ${on ? 'is-on' : ''}`}
                            onClick={() => setVisibleRelations((prev) => ({ ...prev, [rel]: !prev[rel] }))}
                          >
                            <span
                              className={`kg-rel-line ${meta.dashed ? 'is-dashed' : ''}`}
                              style={{ borderTopColor: edgeColor(rel, display.theme) }}
                            />
                            <span>{meta.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="kg-pop-sec">
                    <div className="kg-pop-title">
                      <span>力导向物理</span>
                      <button
                        type="button"
                        className="kg-link-mini"
                        onClick={() => {
                          setForces({ ...DEFAULT_FORCE_SETTINGS });
                          setDisplay((d) => ({ ...DEFAULT_DISPLAY_SETTINGS, theme: d.theme }));
                          wakeRender(0.7);
                        }}
                      >
                        恢复默认
                      </button>
                    </div>
                    <div className="kg-slider-group">
                      <label className="kg-slider-row">
                        <span>向心力</span>
                        <b>{forces.centerForce.toFixed(2)}</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0.05}
                          max={1.0}
                          step={0.05}
                          value={forces.centerForce}
                          style={rangeStyle(forces.centerForce, 0.05, 1.0)}
                          onChange={(e) => updateForce('centerForce', Number(e.target.value))}
                        />
                      </label>
                      <label className="kg-slider-row">
                        <span>节点斥力</span>
                        <b>{forces.repelForce.toFixed(2)}</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0.25}
                          max={2.2}
                          step={0.05}
                          value={forces.repelForce}
                          style={rangeStyle(forces.repelForce, 0.25, 2.2)}
                          onChange={(e) => updateForce('repelForce', Number(e.target.value))}
                        />
                      </label>
                      <label className="kg-slider-row">
                        <span>连线拉力</span>
                        <b>{forces.linkForce.toFixed(2)}</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0.1}
                          max={1.4}
                          step={0.05}
                          value={forces.linkForce}
                          style={rangeStyle(forces.linkForce, 0.1, 1.4)}
                          onChange={(e) => updateForce('linkForce', Number(e.target.value))}
                        />
                      </label>
                      <label className="kg-slider-row">
                        <span>连线距离</span>
                        <b>{Math.round(forces.linkDistance)} px</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={75}
                          max={240}
                          step={5}
                          value={forces.linkDistance}
                          style={rangeStyle(forces.linkDistance, 75, 240)}
                          onChange={(e) => updateForce('linkDistance', Number(e.target.value))}
                        />
                      </label>
                      <label className="kg-slider-row">
                        <span>专题凝聚</span>
                        <b>{forces.clusterForce.toFixed(2)}</b>
                        <input
                          className="kg-range"
                          type="range"
                          min={0}
                          max={1.0}
                          step={0.05}
                          value={forces.clusterForce}
                          style={rangeStyle(forces.clusterForce, 0, 1.0)}
                          onChange={(e) => updateForce('clusterForce', Number(e.target.value))}
                        />
                      </label>
                    </div>
                    <button
                      type="button"
                      className="kg-tool-btn kg-full-btn"
                      onClick={() => void handleRestartPhysics(true)}
                    >
                      <Icon name="refresh" size={13} /> 释放锁位并重新物理排布
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 悬浮底部左：极简操作提示 */}
            {nodes.length > 0 && (
              <div className="kg-canvas-hint">
                {linkMode
                  ? '点击起点再点击终点建边 · Esc 退出'
                  : '拖拽星体感受弹性关联 · Shift+拖拽快捷连线 · 滚轮缩放 · 悬停点亮邻域'}
              </div>
            )}

            {/* 悬浮底部右：缩放与重排控制条 */}
            {nodes.length > 0 && (
              <div className="kg-float-br">
                <button type="button" className="kg-glass-ico" onClick={() => zoomAt(0.84)} title="缩小">
                  <Icon name="minus" size={14} />
                </button>
                <span className="kg-zoom-pct">{zoomPct}%</span>
                <button type="button" className="kg-glass-ico" onClick={() => zoomAt(1.18)} title="放大">
                  <Icon name="plus" size={14} />
                </button>
                <span className="kg-float-sep" />
                <button
                  type="button"
                  className="kg-glass-text"
                  onClick={() => {
                    setFocusCluster(null);
                    fitSimNodes();
                  }}
                  title="缩放适配全部节点"
                >
                  适配
                </button>
                <button
                  type="button"
                  className="kg-glass-text"
                  onClick={() => void handleRestartPhysics(false)}
                  title="重新激活力导向物理整理"
                >
                  重排
                </button>
              </div>
            )}
          </div>

          {/* 右侧属性检查器（可折叠） */}
          {inspectorOpen && (
            <aside className="kg-inspector" aria-label="图谱属性与编辑">
              {selectedNode ? (
                <div className="kg-insp-body">
                  <div className="kg-insp-head">
                    <div className="kg-insp-head-main">
                      <span className="kg-insp-kicker">知识点星体</span>
                      <h4>{selectedNode.point}</h4>
                    </div>
                    <button
                      type="button"
                      className="kg-close-btn"
                      onClick={() => setSelectedNodeId(null)}
                      aria-label="取消选中"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>

                  <div className="kg-insp-badges">
                    <span className={`kg-mini-badge ${selectedNode.status === 'linked' ? 'is-ok' : 'is-warn'}`}>
                      {selectedNode.status === 'linked' ? '已入网' : '待 AI 入网'}
                    </span>
                    {selectedNode.cluster && (
                      <span className="kg-mini-badge">
                        <span className="kg-dot" style={{ background: clusterColor(selectedNode.cluster, display.theme) }} />
                        {selectedNode.cluster}
                      </span>
                    )}
                    {selectedNode.cardCount > 0 && <span className="kg-mini-badge">白板 {selectedNode.cardCount} 题</span>}
                    {selectedNode.bankCount > 0 && <span className="kg-mini-badge">题库 {selectedNode.bankCount} 题</span>}
                  </div>

                  <div className="kg-insp-quick">
                    <button
                      type="button"
                      className="kg-tool-btn"
                      onClick={() => {
                        setLinkMode(true);
                        setLinkSourceId(selectedNode.id);
                        const simN = simRef.current.nodes.find((n) => n.id === selectedNode.id);
                        if (simN) simRef.current.cursorWorld = { x: simN.x, y: simN.y };
                        wakeRender();
                      }}
                    >
                      <Icon name="link" size={13} /> 从此连线
                    </button>
                    <button
                      type="button"
                      className="btn-primary btn-sm"
                      onClick={() => openComposeWith([selectedNode.point])}
                    >
                      <Icon name="spark" size={13} /> 按此出题
                    </button>
                    <button type="button" className="btn-primary btn-sm" onClick={()=>openStudio(selectedNode.point)}>生成演示</button>
                    {selectedNodeRelations.prereqPoints.length > 0 && (
                      <button
                        type="button"
                        className="kg-tool-btn kg-full-btn"
                        onClick={() => openComposeWith([...selectedNodeRelations.prereqPoints, selectedNode.point])}
                        title={`连同前置知识点：${selectedNodeRelations.prereqPoints.join('、')}`}
                      >
                        <Icon name="branch" size={13} /> 连同前置综合出题 ({selectedNodeRelations.prereqPoints.length + 1})
                      </button>
                    )}
                  </div>

                  <div className="kg-insp-section">
                    <label className="kg-field-label">
                      知识点名称
                      <input
                        className="field"
                        value={editPoint}
                        maxLength={24}
                        onChange={(e) => setEditPoint(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleSaveNode()}
                      />
                    </label>
                    <label className="kg-field-label">
                      所属专题模块
                      <input
                        className="field"
                        value={editCluster}
                        maxLength={24}
                        placeholder="如：函数、三角形、恒定电路"
                        onChange={(e) => setEditCluster(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleSaveNode()}
                      />
                    </label>
                    {snapshot && snapshot.clusters.length > 0 && (
                      <div className="kg-cluster-picks">
                        {snapshot.clusters.slice(0, 10).map((c) => (
                          <button
                            key={c}
                            type="button"
                            className={`kg-pick-chip ${editCluster.trim() === c ? 'is-on' : ''}`}
                            onClick={() => setEditCluster(c)}
                          >
                            {c}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="kg-field-label">
                      <span>适用学段</span>
                      <GradeField value={editGrade} onChange={setEditGrade} />
                    </div>
                    <label className="kg-field-label">
                      教研备注
                      <textarea
                        className="field kg-note-area"
                        rows={2}
                        maxLength={200}
                        value={editNote}
                        placeholder="记录易错点、典型题型或教学衔接说明…"
                        onChange={(e) => setEditNote(e.target.value)}
                      />
                    </label>
                    {nodeDirty && (
                      <button type="button" className="btn-primary btn-sm kg-full-btn" disabled={savingNode} onClick={() => void handleSaveNode()}>
                        {savingNode ? '保存中…' : '保存节点修改'}
                      </button>
                    )}
                    <div className="kg-pin-row">
                      <Switch
                        size="sm"
                        checked={selectedNode.pinnedPos}
                        onChange={(v) => void handleTogglePinPos(v)}
                        label="固定坐标（不随物理飘动 / 重构保留）"
                      />
                    </div>
                  </div>

                  <div className="kg-insp-section">
                    <div className="kg-sec-title">
                      关联关系 ({selectedNodeRelations.incoming.length + selectedNodeRelations.outgoing.length + selectedNodeRelations.lateral.length})
                    </div>
                    {selectedNodeRelations.incoming.length + selectedNodeRelations.outgoing.length + selectedNodeRelations.lateral.length === 0 ? (
                      <div className="kg-muted small">暂无关系边。可点「从此连线」或按住 Shift 直接拖拽连线。</div>
                    ) : (
                      <div className="kg-rel-list">
                        {[
                          ...selectedNodeRelations.incoming.map((e) => ({ edge: e, dir: 'in' as const, otherId: e.fromId })),
                          ...selectedNodeRelations.outgoing.map((e) => ({ edge: e, dir: 'out' as const, otherId: e.toId })),
                          ...selectedNodeRelations.lateral.map((e) => ({
                            edge: e,
                            dir: 'bi' as const,
                            otherId: e.fromId === selectedNode.id ? e.toId : e.fromId,
                          })),
                        ].map(({ edge, dir, otherId }) => {
                          const other = nodeMap.get(otherId);
                          if (!other) return null;
                          const meta = KG_RELATION_META[edge.relation];
                          const col = edgeColor(edge.relation, display.theme);
                          const dirLabel =
                            dir === 'in'
                              ? edge.relation === 'prerequisite'
                                ? '前置'
                                : '上级'
                              : dir === 'out'
                                ? edge.relation === 'prerequisite'
                                  ? '后续'
                                  : '细分'
                                : meta.short;
                          return (
                            <div key={edge.id} className="kg-rel-row">
                              <span className="kg-rel-tag" style={{ color: col, background: `${col}20` }}>
                                {dirLabel}
                              </span>
                              <button
                                type="button"
                                className="kg-rel-jump"
                                onClick={() => {
                                  setSelectedNodeId(other.id);
                                  setSelectedEdgeId(null);
                                  focusNodeById(other.id);
                                }}
                                title={edge.label || meta.label}
                              >
                                <span>{other.point}</span>
                                {edge.label && <small>{edge.label}</small>}
                              </button>
                              <button
                                type="button"
                                className="kg-icon-mini"
                                title="编辑此关系"
                                onClick={() => {
                                  setSelectedNodeId(null);
                                  setSelectedEdgeId(edge.id);
                                }}
                              >
                                <Icon name="edit" size={12} />
                              </button>
                              <button
                                type="button"
                                className="kg-icon-mini"
                                title="删除此关系"
                                onClick={() => void handleDeleteEdge(edge.id)}
                              >
                                <Icon name="close" size={12} />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  <div className="kg-insp-foot">
                    <button type="button" className="kg-tool-btn danger-text" onClick={() => void handleDeleteNode()}>
                      <Icon name="trash" size={13} /> 删除此知识点
                    </button>
                  </div>
                </div>
              ) : selectedEdge ? (
                <div className="kg-insp-body">
                  <div className="kg-insp-head">
                    <div className="kg-insp-head-main">
                      <span className="kg-insp-kicker">知识关系边</span>
                      <h4>{KG_RELATION_META[selectedEdge.relation].label}</h4>
                    </div>
                    <button
                      type="button"
                      className="kg-close-btn"
                      onClick={() => setSelectedEdgeId(null)}
                      aria-label="取消选中"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>

                  <div className="kg-edge-endpoints">
                    <button
                      type="button"
                      className="kg-ep-chip"
                      onClick={() => {
                        setSelectedNodeId(selectedEdge.fromId);
                        setSelectedEdgeId(null);
                        focusNodeById(selectedEdge.fromId);
                      }}
                    >
                      {nodeMap.get(selectedEdge.fromId)?.point ?? selectedEdge.fromId}
                    </button>
                    <span className="kg-ep-arrow">{KG_RELATION_META[editEdgeRel].directed ? '→' : '↔'}</span>
                    <button
                      type="button"
                      className="kg-ep-chip"
                      onClick={() => {
                        setSelectedNodeId(selectedEdge.toId);
                        setSelectedEdgeId(null);
                        focusNodeById(selectedEdge.toId);
                      }}
                    >
                      {nodeMap.get(selectedEdge.toId)?.point ?? selectedEdge.toId}
                    </button>
                  </div>

                  {KG_RELATION_META[editEdgeRel].directed && (
                    <button
                      type="button"
                      className="kg-tool-btn kg-full-btn"
                      disabled={savingEdge}
                      onClick={() => void handleSaveEdge({ reverse: true })}
                    >
                      <Icon name="swap" size={13} /> 反转起点与终点方向
                    </button>
                  )}

                  <div className="kg-insp-section">
                    <div className="kg-sec-title">关系类型</div>
                    <div className="kg-rel-picker">
                      {KG_RELATIONS.map((rel) => {
                        const meta = KG_RELATION_META[rel];
                        return (
                          <button
                            key={rel}
                            type="button"
                            className={`kg-rel-opt ${editEdgeRel === rel ? 'is-on' : ''}`}
                            onClick={() => {
                              setEditEdgeRel(rel);
                              void handleSaveEdge({ relation: rel });
                            }}
                          >
                            <span className="kg-rel-opt-top">
                              <span className="kg-dot" style={{ background: edgeColor(rel, display.theme) }} />
                              <b>{meta.label}</b>
                            </span>
                            <small>{meta.desc}</small>
                          </button>
                        );
                      })}
                    </div>

                    <label className="kg-field-label">
                      关系说明标签（可选，2–8 字）
                      <input
                        className="field"
                        value={editEdgeLabel}
                        maxLength={20}
                        placeholder="如：推导基础、同题综合、易混辨析"
                        onChange={(e) => setEditEdgeLabel(e.target.value)}
                        onKeyDown={(e) => e.key === 'Enter' && void handleSaveEdge()}
                      />
                    </label>
                    {editEdgeLabel.trim() !== selectedEdge.label && (
                      <button
                        type="button"
                        className="btn-primary btn-sm kg-full-btn"
                        disabled={savingEdge}
                        onClick={() => void handleSaveEdge()}
                      >
                        {savingEdge ? '保存中…' : '保存关系说明'}
                      </button>
                    )}

                    <div className="kg-edge-origin">
                      来源：{selectedEdge.origin === 'manual' ? '教师手动调整（AI 重构时保留）' : 'AI 自动推断'}
                    </div>
                  </div>

                  <div className="kg-insp-foot">
                    <button
                      type="button"
                      className="kg-tool-btn danger-text"
                      onClick={() => void handleDeleteEdge(selectedEdge.id)}
                    >
                      <Icon name="trash" size={13} /> 删除此关系边
                    </button>
                  </div>
                </div>
              ) : (
                <div className="kg-insp-body">
                  <div className="kg-insp-head">
                    <div className="kg-insp-head-main">
                      <span className="kg-insp-kicker">星图概览</span>
                      <h4>{SUBJECTS[subject].label}知识网络</h4>
                    </div>
                  </div>

                  <div className="kg-overview-grid">
                    <div className="kg-ov-card">
                      <b>{snapshot?.stats.nodeCount ?? 0}</b>
                      <span>知识点</span>
                    </div>
                    <div className="kg-ov-card">
                      <b>{snapshot?.stats.edgeCount ?? 0}</b>
                      <span>语义关系</span>
                    </div>
                    <div className="kg-ov-card">
                      <b>{clusterStats.length}</b>
                      <span>专题星团</span>
                    </div>
                    <div className="kg-ov-card">
                      <b>{snapshot?.stats.manualEdgeCount ?? 0}</b>
                      <span>手动关系</span>
                    </div>
                  </div>

                  <div className="kg-insp-section">
                    <div className="kg-sec-title">
                      <span>专题星团</span>
                      {focusCluster && (
                        <button
                          type="button"
                          className="kg-link-mini"
                          onClick={() => {
                            setFocusCluster(null);
                            fitSimNodes();
                          }}
                        >
                          显示全部
                        </button>
                      )}
                    </div>
                    {clusterStats.length === 0 ? (
                      <div className="kg-muted small">暂未划分专题。点顶栏「AI 补全」或选中星体手动填写专题名。</div>
                    ) : (
                      <div className="kg-cluster-list">
                        {clusterStats.map((reg) => (
                          <button
                            key={reg.name}
                            type="button"
                            className={`kg-cluster-row ${focusCluster === reg.name ? 'is-on' : ''}`}
                            onClick={() => {
                              const next = focusCluster === reg.name ? null : reg.name;
                              setFocusCluster(next);
                              if (next) {
                                const matching = simRef.current.nodes.filter((n) => n.cluster.trim() === next);
                                fitSimNodes(matching);
                              } else {
                                fitSimNodes();
                              }
                            }}
                          >
                            <span className="kg-dot" style={{ background: clusterColor(reg.name, display.theme) }} />
                            <span className="kg-cluster-name">{reg.name}</span>
                            <span className="kg-cluster-cnt">{reg.count}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="kg-insp-section">
                    <div className="kg-sec-title">关系图例</div>
                    <div className="kg-legend">
                      {KG_RELATIONS.map((rel) => {
                        const meta = KG_RELATION_META[rel];
                        return (
                          <div key={rel} className="kg-legend-row">
                            <span
                              className={`kg-rel-line ${meta.dashed ? 'is-dashed' : ''}`}
                              style={{ borderTopColor: edgeColor(rel, display.theme) }}
                            />
                            <div>
                              <b>{meta.label}</b>
                              <p>{meta.desc}</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  <div className="kg-auto-tip">
                    每次手动新增、导入教材、题库录题或 AI 识别/出题产生的新知识点，都会自动落入星图并由 AI 增量梳理关系。你的拖拽坐标与手动连线会被永久保留。
                  </div>
                </div>
              )}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}
