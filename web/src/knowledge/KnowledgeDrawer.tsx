import { openStudio } from '../creation/api';
// 独立知识点管理抽屉：支持「全局知识点库」与「当前白板知识点」双视图，
// 支持手动新增/编辑/置顶/删除、教材目录一键导入、按知识点直接出题、本板定位题卡，以及 AI 识别与出题自动收录。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { GradeField } from '../ai/GradeField';
import {
  KP_CATALOG,
  MAX_KP,
  cleanKnowledgePoint,
  normalizeKnowledgePoints,
  type KpSubject,
  type Stage,
} from '../ai/knowledge';
import { fillKnowledge, knowledgeFilling, missingKnowledgeCount, setCardKnowledge } from '../ai/knowledgeOps';
import { store } from '../board/store';
import { useStore } from '../board/useStore';
import { locateCard } from '../cards/locate';
import { SUBJECT_IDS, SUBJECTS, type SubjectId } from '../subjects/subjects';
import { askChoice, askConfirm } from '../ui/ChoiceDialog';
import { SearchField, Select, Switch } from '../ui/controls';
import { Icon } from '../ui/icons';
import { SegGroup } from '../ui/Segmented';
import { ui, useUi } from '../ui/uiStore';
import {
  bulkDeleteGlobalKnowledge,
  deleteBoardKnowledge,
  deleteGlobalKnowledge,
  getKnowledgeGraph,
  listBoardKnowledge,
  listGlobalKnowledge,
  updateBoardKnowledge,
  updateGlobalKnowledge,
  upsertKnowledgeLibrary,
  type BoardKnowledgeItem,
  type GlobalKnowledgeItem,
  type KnowledgeGraphSnapshot,
  type KnowledgeLibrarySource,
} from './api';
import { knowledgeStore, useKnowledgeStore } from './knowledgeStore';

type Notify = (m: string, k?: 'info' | 'error') => void;
type Scope = 'global' | 'board';

interface Props {
  aiReady: { ok: boolean; reason?: string };
  notify: Notify;
}

const SOURCE_LABEL: Record<KnowledgeLibrarySource | 'card', string> = {
  ai_generate: 'AI 出题',
  ai_recognize: 'AI 识别',
  ai_infer: 'AI 补全',
  bank: '题库收录',
  board: '白板沉淀',
  catalog: '教材目录',
  manual: '手动添加',
  card: '本板题卡',
};

const GLOBAL_SOURCE_OPTS: { value: KnowledgeLibrarySource | ''; label: string }[] = [
  { value: '', label: '全部来源' },
  { value: 'ai_generate', label: 'AI 出题' },
  { value: 'ai_recognize', label: 'AI 识别' },
  { value: 'ai_infer', label: 'AI 补全' },
  { value: 'bank', label: '题库收录' },
  { value: 'manual', label: '手动添加' },
  { value: 'catalog', label: '教材目录' },
  { value: 'board', label: '白板沉淀' },
];

const BOARD_SOURCE_OPTS: { value: string; label: string }[] = [
  { value: '', label: '全部来源' },
  { value: 'ai_generate', label: 'AI 出题' },
  { value: 'ai_recognize', label: 'AI 识别' },
  { value: 'ai_infer', label: 'AI 补全' },
  { value: 'manual', label: '手动添加' },
  { value: 'card', label: '本板题卡' },
];

const SUBJECT_TO_CATALOG: Record<SubjectId, KpSubject> = {
  math: '数学',
  physics: '物理',
  chemistry: '化学',
};

const normKey = (s: string) => s.toLowerCase().replace(/\s+/g, '');

export function KnowledgeDrawer({ aiReady, notify }: Props) {
  const uiState = useUi();
  const open = uiState.knowledgeOpen;
  const kpStore = useKnowledgeStore();
  const boardId = useStore((s) => s.board.id);
  const boardTitle = useStore((s) => s.board.title);
  const boardSubject = useStore((s) => s.board.subject);
  const boardCards = useStore((s) => s.board.cards);

  const [scope, setScope] = useState<Scope>('global');
  const [subject, setSubject] = useState<SubjectId | ''>('');
  const [source, setSource] = useState<string>('');
  const [q, setQ] = useState('');

  const [globalItems, setGlobalItems] = useState<GlobalKnowledgeItem[]>([]);
  const [globalTotal, setGlobalTotal] = useState(0);
  const [subjectCounts, setSubjectCounts] = useState<Record<string, number>>({});
  const [boardItemsRaw, setBoardItemsRaw] = useState<BoardKnowledgeItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);

  // 新增 / 教材目录导入
  const [addOpen, setAddOpen] = useState(false);
  const [newPointsText, setNewPointsText] = useState('');
  const [newSubject, setNewSubject] = useState<SubjectId>(boardSubject);
  const [newGrade, setNewGrade] = useState('');
  const [newNote, setNewNote] = useState('');
  const [syncToGlobal, setSyncToGlobal] = useState(true);
  const [savingAdd, setSavingAdd] = useState(false);

  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catSubject, setCatSubject] = useState<SubjectId>(boardSubject);
  const [catStage, setCatStage] = useState<Stage>('初中');
  const [importingCat, setImportingCat] = useState(false);

  // 编辑态（全局按 id，单板按 point）
  const [editingGlobalId, setEditingGlobalId] = useState<string | null>(null);
  const [editPoint, setEditPoint] = useState('');
  const [editSubject, setEditSubject] = useState<SubjectId>('math');
  const [editGrade, setEditGrade] = useState('');
  const [editNote, setEditNote] = useState('');
  const [editingBoardPoint, setEditingBoardPoint] = useState<string | null>(null);
  const [editBoardText, setEditBoardText] = useState('');

  // 多选
  const [selected, setSelected] = useState<string[]>([]);
  const [filling, setFilling] = useState(false);
  const [graphSummary, setGraphSummary] = useState<KnowledgeGraphSnapshot['stats'] & { weaving: boolean } | null>(null);
  const graphSubject: SubjectId = subject || boardSubject;

  useEffect(() => {
    setNewSubject(boardSubject);
    setCatSubject(boardSubject);
  }, [boardSubject]);

  // 切换视角清空选择和编辑态
  const switchScope = (next: Scope) => {
    setScope(next);
    setSource('');
    setSelected([]);
    setEditingGlobalId(null);
    setEditingBoardPoint(null);
  };

  const reload = useCallback(async () => {
    if (!open) return;
    setLoading(true);
    try {
      if (scope === 'global') {
        const res = await listGlobalKnowledge({
          subject: subject || undefined,
          source: (source as KnowledgeLibrarySource | '') || undefined,
          q: q.trim() || undefined,
          limit: 400,
        });
        setGlobalItems(res.items);
        setGlobalTotal(res.total);
        setSubjectCounts(res.subjectCounts);
        setSelected((s) => s.filter((id) => res.items.some((it) => it.id === id)));
      } else {
        const res = await listBoardKnowledge(boardId, {
          source: source || undefined,
          q: q.trim() || undefined,
        });
        setBoardItemsRaw(res.items);
      }
      try {
        const gs = await getKnowledgeGraph(graphSubject);
        setGraphSummary({ ...gs.stats, weaving: gs.weaving });
      } catch {
        /* 图谱摘要获取失败不影响列表 */
      }
    } catch (e) {
      notify(`读取知识点库失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setLoading(false);
      setLoaded(true);
    }
  }, [open, scope, subject, source, q, boardId, graphSubject, notify]);

  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void reload(), 90);
    return () => clearTimeout(t);
  }, [open, reload, kpStore.version]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !editingGlobalId && !editingBoardPoint && !ui.get().knowledgeGraphOpen && !document.querySelector('.choice-backdrop, .ui-menu')) {
        ui.setKnowledgeOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, editingGlobalId, editingBoardPoint]);

  // 当前白板实时题卡统计（合并内存中尚未自动保存的题卡知识点）
  const liveCardMap = useMemo(() => {
    const map = new Map<string, { point: string; cardIds: string[] }>();
    for (const c of boardCards) {
      for (const pt of normalizeKnowledgePoints(c.question.knowledgePoints, 8)) {
        const k = normKey(pt);
        const cur = map.get(k);
        if (cur) cur.cardIds.push(c.id);
        else map.set(k, { point: pt, cardIds: [c.id] });
      }
    }
    return map;
  }, [boardCards]);

  // 合并后端单板库 + 实时白板题卡知识点
  const boardItems = useMemo(() => {
    const merged = new Map<string, BoardKnowledgeItem & { cardIds: string[] }>();
    for (const it of boardItemsRaw) {
      const k = normKey(it.point);
      const live = liveCardMap.get(k);
      merged.set(k, {
        ...it,
        cardCount: live ? live.cardIds.length : it.cardCount,
        cardIds: live?.cardIds ?? [],
      });
    }
    const now = Date.now();
    for (const [k, live] of liveCardMap) {
      if (merged.has(k)) continue;
      merged.set(k, {
        boardId,
        point: live.point,
        subject: boardSubject,
        grade: '',
        source: 'card',
        cardCount: live.cardIds.length,
        inGlobal: globalItems.some((g) => normKey(g.point) === k),
        createdAt: now,
        updatedAt: now,
        cardIds: live.cardIds,
      });
    }
    let list = [...merged.values()];
    if (source) list = list.filter((x) => x.source === source);
    if (q.trim()) {
      const kw = q.trim().toLowerCase();
      list = list.filter((x) => x.point.toLowerCase().includes(kw) || x.grade.toLowerCase().includes(kw));
    }
    list.sort((a, b) => b.cardCount - a.cardCount || b.updatedAt - a.updatedAt || a.point.localeCompare(b.point, 'zh'));
    return list;
  }, [boardItemsRaw, liveCardMap, boardId, boardSubject, globalItems, source, q]);

  const existingGlobalKeys = useMemo(() => new Set(globalItems.map((g) => `${g.subject}:${normKey(g.point)}`)), [globalItems]);

  const catalogStages = useMemo(() => {
    const book = KP_CATALOG[SUBJECT_TO_CATALOG[catSubject]];
    return (Object.keys(book) as Stage[]).filter((st) => (book[st]?.length ?? 0) > 0);
  }, [catSubject]);

  useEffect(() => {
    if (!catalogStages.includes(catStage) && catalogStages[0]) {
      setCatStage(catalogStages[0]);
    }
  }, [catalogStages, catStage]);

  const catalogPoints = useMemo(() => {
    const book = KP_CATALOG[SUBJECT_TO_CATALOG[catSubject]];
    return [...(book[catStage] ?? [])];
  }, [catSubject, catStage]);

  if (!open) return null;

  const missingCards = missingKnowledgeCount();
  const visibleCount = scope === 'global' ? globalTotal : boardItems.length;
  const allKeys = scope === 'global' ? globalItems.map((i) => i.id) : boardItems.map((i) => i.point);
  const allSelected = allKeys.length > 0 && selected.length === allKeys.length;
  const toggleSel = (key: string) => setSelected((s) => (s.includes(key) ? s.filter((x) => x !== key) : [...s, key]));

  const handleAdd = async () => {
    const raw = newPointsText
      .split(/[,，、;；\n]+/)
      .map((s) => cleanKnowledgePoint(s))
      .filter(Boolean);
    const pts = normalizeKnowledgePoints(raw, 50);
    if (!pts.length) return notify('请输入至少一个有效知识点', 'error');
    setSavingAdd(true);
    try {
      const addToBoard = scope === 'board';
      const addToGlobal = scope === 'global' || syncToGlobal;
      const res = await upsertKnowledgeLibrary({
        points: pts,
        subject: scope === 'board' ? boardSubject : newSubject,
        grade: newGrade.trim(),
        note: scope === 'global' ? newNote.trim() : '',
        source: 'manual',
        boardId: addToBoard ? boardId : undefined,
        addToGlobal,
        addToBoard,
      });
      setNewPointsText('');
      setNewNote('');
      knowledgeStore.bump();
      const added = scope === 'global' ? res.addedGlobal : res.addedBoard;
      notify(
        added > 0
          ? `已添加 ${added} 个知识点${res.addedGlobal > 0 ? '，并自动加入知识图谱' : ''}`
          : '这些知识点已在库中，已刷新',
      );
    } catch (e) {
      notify(`添加失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setSavingAdd(false);
    }
  };

  const handleImportCatalog = async (pts: string[]) => {
    if (!pts.length || importingCat) return;
    setImportingCat(true);
    try {
      const res = await upsertKnowledgeLibrary({
        points: pts,
        subject: catSubject,
        grade: catStage,
        source: 'catalog',
        boardId: scope === 'board' ? boardId : undefined,
        addToGlobal: true,
        addToBoard: scope === 'board',
      });
      knowledgeStore.bump();
      notify(
        res.addedGlobal > 0 || res.addedBoard > 0
          ? `已从教材目录导入 ${Math.max(res.addedGlobal, res.addedBoard)} 个知识点，并自动加入知识图谱`
          : '所选教材知识点均已在库中',
      );
    } catch (e) {
      notify(`导入失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setImportingCat(false);
    }
  };

  const startEditGlobal = (it: GlobalKnowledgeItem) => {
    setEditingGlobalId(it.id);
    setEditPoint(it.point);
    setEditSubject(it.subject);
    setEditGrade(it.grade);
    setEditNote(it.note);
  };

  const saveEditGlobal = async () => {
    if (!editingGlobalId) return;
    const cleaned = cleanKnowledgePoint(editPoint);
    if (!cleaned) return notify('知识点名称不能为空', 'error');
    try {
      await updateGlobalKnowledge(editingGlobalId, {
        point: cleaned,
        subject: editSubject,
        grade: editGrade.trim(),
        note: editNote.trim(),
      });
      setEditingGlobalId(null);
      knowledgeStore.bump();
      notify('知识点已更新');
    } catch (e) {
      notify(`保存失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const togglePinGlobal = async (it: GlobalKnowledgeItem) => {
    try {
      await updateGlobalKnowledge(it.id, { pinned: !it.pinned });
      knowledgeStore.bump();
    } catch (e) {
      notify(`操作失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const handleDeleteGlobal = async (it: GlobalKnowledgeItem) => {
    const ok = await askConfirm({
      title: '删除全局知识点',
      message: `确定从全局知识点库删除「${it.point}」吗？白板题卡和题库题目中已有的标签不受影响。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    try {
      await deleteGlobalKnowledge(it.id);
      knowledgeStore.bump();
      notify(`已删除「${it.point}」`);
    } catch (e) {
      notify(`删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const saveEditBoard = async (oldPoint: string) => {
    const nextPoint = cleanKnowledgePoint(editBoardText);
    setEditingBoardPoint(null);
    if (!nextPoint || nextPoint === oldPoint) return;
    try {
      await updateBoardKnowledge(boardId, { oldPoint, point: nextPoint });
      // 同步更新当前白板上包含该知识点的题卡
      const oldK = normKey(oldPoint);
      let updatedCards = 0;
      for (const c of store.board.cards) {
        const kps = normalizeKnowledgePoints(c.question.knowledgePoints, 8);
        if (kps.some((p) => normKey(p) === oldK)) {
          const nextKps = normalizeKnowledgePoints(kps.map((p) => (normKey(p) === oldK ? nextPoint : p)));
          setCardKnowledge(c.id, nextKps, { skipIngest: true });
          updatedCards++;
        }
      }
      knowledgeStore.bump();
      notify(updatedCards ? `已重命名为「${nextPoint}」并同步更新本板 ${updatedCards} 道题卡` : `已重命名为「${nextPoint}」`);
    } catch (e) {
      notify(`重命名失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const handleDeleteBoard = async (it: BoardKnowledgeItem & { cardIds: string[] }) => {
    let stripFromCards = false;
    if (it.cardIds.length > 0) {
      const choice = await askChoice({
        title: `移除本板知识点「${it.point}」`,
        message: `当前白板有 ${it.cardIds.length} 道题卡带有此知识点标签。`,
        options: [
          { value: 'both', label: `从本板知识点库与 ${it.cardIds.length} 道题卡中一并移除`, kind: 'danger' },
          { value: 'lib', label: '仅从本板知识点记录移除（保留题卡标签）' },
        ],
      });
      if (!choice) return;
      stripFromCards = choice === 'both';
    } else {
      const ok = await askConfirm({
        title: '移除本板知识点',
        message: `确定从当前白板知识点库移除「${it.point}」吗？（不会删除全局知识点库中的记录）`,
        confirmLabel: '移除',
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await deleteBoardKnowledge(boardId, [it.point]);
      if (stripFromCards) {
        const k = normKey(it.point);
        for (const cid of it.cardIds) {
          const c = store.getCard(cid);
          if (!c) continue;
          const next = normalizeKnowledgePoints(c.question.knowledgePoints.filter((p) => normKey(p) !== k));
          setCardKnowledge(cid, next, { skipIngest: true });
        }
      }
      knowledgeStore.bump();
      notify(`已从当前白板移除「${it.point}」`);
    } catch (e) {
      notify(`移除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const promoteToGlobal = async (pts: { point: string; grade?: string }[]) => {
    if (!pts.length) return;
    try {
      const res = await upsertKnowledgeLibrary({
        points: pts.map((p) => p.point),
        subject: boardSubject,
        grade: pts[0]?.grade || '',
        source: 'board',
        addToGlobal: true,
        addToBoard: false,
      });
      knowledgeStore.bump();
      notify(res.addedGlobal ? `已将 ${res.addedGlobal} 个知识点同步到全局库` : '所选知识点均已在全局库中');
    } catch (e) {
      notify(`同步失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    }
  };

  const locateBoardCards = (cardIds: string[]) => {
    if (!cardIds.length) return;
    const first = store.getCard(cardIds[0]);
    if (first) void locateCard(first);
    ui.setCardSel(cardIds);
    notify(`已定位并选中本板 ${cardIds.length} 道关联题卡`);
  };

  const composeWithPoints = (pts: string[]) => {
    const clean = normalizeKnowledgePoints(pts, MAX_KP);
    if (!clean.length) return;
    ui.openCompose({ points: clean });
  };

  const handleBulkDelete = async () => {
    if (!selected.length) return;
    if (scope === 'global') {
      const ok = await askConfirm({
        title: '批量删除全局知识点',
        message: `确定从全局知识点库删除选中的 ${selected.length} 个知识点吗？`,
        confirmLabel: `删除 ${selected.length} 项`,
        danger: true,
      });
      if (!ok) return;
      try {
        const res = await bulkDeleteGlobalKnowledge(selected);
        setSelected([]);
        knowledgeStore.bump();
        notify(`已删除 ${res.deleted} 个全局知识点`);
      } catch (e) {
        notify(`批量删除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      }
    } else {
      const ok = await askConfirm({
        title: '批量移除本板知识点',
        message: `确定从当前白板知识点库移除选中的 ${selected.length} 个知识点吗？（已贴在题卡上的标签将保留）`,
        confirmLabel: `移除 ${selected.length} 项`,
        danger: true,
      });
      if (!ok) return;
      try {
        await deleteBoardKnowledge(boardId, selected);
        setSelected([]);
        knowledgeStore.bump();
        notify(`已从当前白板移除 ${selected.length} 个知识点`);
      } catch (e) {
        notify(`移除失败：${e instanceof Error ? e.message : String(e)}`, 'error');
      }
    }
  };

  const selectedPoints =
    scope === 'global'
      ? globalItems.filter((it) => selected.includes(it.id)).map((it) => it.point)
      : boardItems.filter((it) => selected.includes(it.point)).map((it) => it.point);

  const unimportedCatalog = catalogPoints.filter((pt) => !existingGlobalKeys.has(`${catSubject}:${normKey(pt)}`));

  return (
    <aside className="drawer side-right kp-drawer" role="dialog" aria-label="知识点管理">
      <header className="drawer-head">
        <div className="panel-title">
          <Icon name="tag" size={17} />
          知识点库
          {loaded && <span className="count-pill">{visibleCount}</span>}
        </div>
        <span className="spacer" />
        <button
          type="button"
          className="btn-plain btn-sm"
          onClick={() => ui.openKnowledgeGraph(graphSubject)}
          title="打开 AI 知识图谱，查看并调整知识点前置与关联网络"
        >
          <Icon name="graph" size={14} /> 图谱
        </button>
        <button
          type="button"
          className={`btn-ghost btn-sm ${catalogOpen ? 'is-on' : ''}`}
          onClick={() => {
            setCatalogOpen((v) => !v);
            setAddOpen(false);
          }}
          title="从内置教材知识点目录快速导入"
        >
          教材目录
        </button>
        <button
          type="button"
          className={`btn-ghost btn-sm ${addOpen ? 'is-on' : ''}`}
          onClick={() => {
            setAddOpen((v) => !v);
            setCatalogOpen(false);
          }}
        >
          <Icon name="plus" size={15} /> 新增
        </button>
        <button type="button" className="tb-btn" aria-label="关闭" title="关闭（Esc）" onClick={() => ui.setKnowledgeOpen(false)}>
          <Icon name="close" size={18} />
        </button>
      </header>

      <div className="kp-top">
        {/* 0. AI 知识图谱主入口 */}
        <button
          type="button"
          className="kp-graph-cta"
          onClick={() => ui.openKnowledgeGraph(graphSubject)}
        >
          <span className="kp-graph-cta-ico">
            <Icon name="graph" size={18} />
          </span>
          <span className="kp-graph-cta-body">
            <span className="kp-graph-cta-top">
              <b>{SUBJECTS[graphSubject]?.label ?? ''} AI 知识图谱</b>
              {graphSummary?.weaving ? (
                <span className="kp-graph-pill is-weaving">AI 织网中…</span>
              ) : graphSummary && graphSummary.pendingCount > 0 ? (
                <span className="kp-graph-pill is-pending">待关联 {graphSummary.pendingCount}</span>
              ) : graphSummary && graphSummary.nodeCount > 0 ? (
                <span className="kp-graph-pill">
                  {graphSummary.nodeCount} 节点 · {graphSummary.edgeCount} 关系
                </span>
              ) : null}
            </span>
            <span className="kp-graph-cta-sub">新知识点自动入图 · 可视化拖拽与自定义关系</span>
          </span>
          <Icon name="chevronRight" size={15} />
        </button>

        {/* 1. 全局 vs 单白板 双视角切换 */}
        <SegGroup className="bank-subjects" as="div" role="tablist" aria-label="知识点范围">
          <button type="button" role="tab" aria-selected={scope === 'global'} className={scope === 'global' ? 'is-on' : ''} onClick={() => switchScope('global')}>
            全局知识点
          </button>
          <button type="button" role="tab" aria-selected={scope === 'board'} className={scope === 'board' ? 'is-on' : ''} onClick={() => switchScope('board')}>
            当前白板
          </button>
        </SegGroup>

        {/* 2. AI 自动收录开关 */}
        <div className="kp-auto-bar">
          <Switch
            size="sm"
            checked={kpStore.autoCollect}
            onChange={(v) => {
              knowledgeStore.setAutoCollect(v);
              notify(v ? '已开启：AI 识别与出题产生的知识点将自动加入知识点库' : '已暂停自动收录，仍可随时手动添加');
            }}
            label="自动收录 AI 识别与出题知识点"
          />
        </div>

        {/* 当前白板元信息 + AI 补全入口 */}
        {scope === 'board' && (
          <div className="kp-board-bar">
            <span className="kp-board-name" title={boardTitle || '未命名板书'}>
              <span className="bank-subj" data-subject={boardSubject}>
                {SUBJECTS[boardSubject]?.label ?? boardSubject}
              </span>
              <b>{boardTitle || '未命名板书'}</b>
            </span>
            {missingCards > 0 && (
              <button
                type="button"
                className="btn-plain btn-sm"
                disabled={!aiReady.ok || filling || knowledgeFilling()}
                title={aiReady.ok ? '为当前白板缺少知识点的题卡自动补全并收录入库' : aiReady.reason}
                onClick={() => {
                  setFilling(true);
                  void fillKnowledge(null, notify).finally(() => setFilling(false));
                }}
              >
                {filling ? <span className="spinner" /> : <Icon name="spark" size={13} />} 补全本板 ({missingCards})
              </button>
            )}
          </div>
        )}

        {/* 快速新增面板 */}
        {addOpen && (
          <div className="kp-inline-box">
            <div className="kp-inline-row">
              <input
                className="field"
                autoFocus
                value={newPointsText}
                onChange={(e) => setNewPointsText(e.target.value)}
                placeholder="输入知识点（顿号/逗号分隔可批量添加，如：勾股定理、全等三角形）"
                onKeyDown={(e) => e.key === 'Enter' && void handleAdd()}
              />
            </div>
            <div className="kp-inline-meta">
              {scope === 'global' && (
                <Select
                  ariaLabel="学科"
                  size="sm"
                  value={newSubject}
                  options={SUBJECT_IDS.map((id) => ({ value: id, label: SUBJECTS[id].label }))}
                  onChange={setNewSubject}
                />
              )}
              <div className="kp-grade-wrap">
                <GradeField value={newGrade} onChange={setNewGrade} />
              </div>
              {scope === 'board' && (
                <label className="kp-sync-check">
                  <input type="checkbox" checked={syncToGlobal} onChange={(e) => setSyncToGlobal(e.target.checked)} />
                  同步入全局库
                </label>
              )}
            </div>
            {scope === 'global' && (
              <input
                className="field"
                value={newNote}
                maxLength={200}
                onChange={(e) => setNewNote(e.target.value)}
                placeholder="可选备注 / 常见考法说明…"
              />
            )}
            <div className="kp-inline-foot">
              <span className="muted small">回车或点击按钮立即入库</span>
              <span className="spacer" />
              <button type="button" className="btn-ghost btn-sm" onClick={() => setAddOpen(false)}>
                取消
              </button>
              <button type="button" className="btn-primary btn-sm" disabled={savingAdd || !newPointsText.trim()} onClick={() => void handleAdd()}>
                {savingAdd ? '添加中…' : '添加到知识点库'}
              </button>
            </div>
          </div>
        )}

        {/* 教材目录快速导入面板 */}
        {catalogOpen && (
          <div className="kp-inline-box">
            <div className="kp-inline-meta">
              <SegGroup className="seg-sm" as="div">
                {SUBJECT_IDS.map((id) => (
                  <button key={id} type="button" className={catSubject === id ? 'is-on' : ''} onClick={() => setCatSubject(id)}>
                    {SUBJECTS[id].label}
                  </button>
                ))}
              </SegGroup>
              <SegGroup className="seg-sm" as="div">
                {catalogStages.map((st) => (
                  <button key={st} type="button" className={catStage === st ? 'is-on' : ''} onClick={() => setCatStage(st)}>
                    {st}
                  </button>
                ))}
              </SegGroup>
            </div>
            <div className="kp-cat-chips">
              {catalogPoints.map((pt) => {
                const exists = existingGlobalKeys.has(`${catSubject}:${normKey(pt)}`);
                return (
                  <button
                    key={pt}
                    type="button"
                    className={`kp-cat-chip ${exists ? 'is-in' : ''}`}
                    disabled={importingCat}
                    title={exists ? '已在全局知识点库中' : '点击添加到知识点库'}
                    onClick={() => void handleImportCatalog([pt])}
                  >
                    {exists ? <Icon name="check" size={11} strokeWidth={2.5} /> : <Icon name="plus" size={11} />}
                    {pt}
                  </button>
                );
              })}
            </div>
            <div className="kp-inline-foot">
              <span className="muted small">点击单个添加，或一键导入本学段</span>
              <span className="spacer" />
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={importingCat || !unimportedCatalog.length}
                onClick={() => void handleImportCatalog(unimportedCatalog)}
              >
                {unimportedCatalog.length ? `一键导入未收录 (${unimportedCatalog.length})` : '本学段已全部收录'}
              </button>
            </div>
          </div>
        )}

        {/* 筛选栏 */}
        {scope === 'global' && (
          <SegGroup className="bank-subjects" as="div" role="radiogroup" aria-label="按学科筛选">
            {(['', ...SUBJECT_IDS] as const).map((id) => {
              const cnt = id ? (subjectCounts[id] ?? 0) : Object.values(subjectCounts).reduce((a, b) => a + b, 0);
              return (
                <button key={id || 'all'} type="button" role="radio" aria-checked={subject === id} className={subject === id ? 'is-on' : ''} onClick={() => setSubject(id)}>
                  {id ? SUBJECTS[id].label : '全部'}
                  {cnt > 0 && <span className="kp-tab-cnt">{cnt}</span>}
                </button>
              );
            })}
          </SegGroup>
        )}

        <div className="kp-filter-row">
          <SearchField ariaLabel="搜索知识点" value={q} onChange={setQ} placeholder="搜索知识点名称、学段或备注" />
          <Select
            ariaLabel="来源"
            size="sm"
            value={source}
            options={scope === 'global' ? GLOBAL_SOURCE_OPTS : BOARD_SOURCE_OPTS}
            onChange={setSource}
            className={source ? 'is-filtering' : ''}
          />
        </div>
      </div>

      {/* 列表顶栏（全选） */}
      {allKeys.length > 0 && (
        <div className="bank-listbar">
          <button
            type="button"
            className={`bank-check ${allSelected ? 'is-on' : selected.length ? 'is-mixed' : ''}`}
            aria-label={allSelected ? '取消全选' : '全选'}
            onClick={() => setSelected(allSelected ? [] : allKeys)}
          >
            {allSelected ? <Icon name="check" size={12} strokeWidth={2.6} /> : selected.length ? <span className="bank-check-dash" /> : null}
          </button>
          <span>{scope === 'global' ? `共 ${globalTotal} 个全局知识点` : `本白板共 ${boardItems.length} 个知识点`}</span>
          {loading && <span className="spinner" />}
        </div>
      )}

      {/* 知识点列表 */}
      <div className="kp-list">
        {!loaded ? (
          <div className="bank-state">
            <span className="spinner" /> 正在读取知识点库…
          </div>
        ) : scope === 'global' ? (
          globalItems.length === 0 ? (
            <div className="bank-empty">
              <div className="bank-empty-art">
                <Icon name="tag" size={28} strokeWidth={1.5} />
              </div>
              <h4>{q || source || subject ? '没有匹配的知识点' : '全局知识点库还是空的'}</h4>
              <p>
                {q || source || subject
                  ? '试试切换学科、清除筛选，或直接新增该知识点。'
                  : '在白板上圈选识别、AI 出题或题库导入时，知识点会自动收录到这里；也可以手动新增或从教材目录一键导入。'}
              </p>
              <div className="bank-empty-actions">
                <button type="button" className="btn-primary btn-sm" onClick={() => setAddOpen(true)}>
                  <Icon name="plus" size={14} /> 新增知识点
                </button>
                <button type="button" className="btn-plain btn-sm" onClick={() => setCatalogOpen(true)}>
                  从教材目录导入
                </button>
              </div>
            </div>
          ) : (
            globalItems.map((it) => {
              const isSel = selected.includes(it.id);
              const isEdit = editingGlobalId === it.id;
              return (
                <article key={it.id} className={`kp-card ${isSel ? 'is-selected' : ''} ${it.pinned ? 'is-pinned' : ''}`}>
                  {isEdit ? (
                    <div className="kp-edit-form">
                      <input
                        className="field"
                        autoFocus
                        maxLength={20}
                        value={editPoint}
                        onChange={(e) => setEditPoint(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void saveEditGlobal();
                          else if (e.key === 'Escape') setEditingGlobalId(null);
                        }}
                      />
                      <div className="kp-inline-meta">
                        <Select
                          ariaLabel="学科"
                          size="sm"
                          value={editSubject}
                          options={SUBJECT_IDS.map((id) => ({ value: id, label: SUBJECTS[id].label }))}
                          onChange={setEditSubject}
                        />
                        <div className="kp-grade-wrap">
                          <GradeField value={editGrade} onChange={setEditGrade} />
                        </div>
                      </div>
                      <input
                        className="field"
                        maxLength={200}
                        value={editNote}
                        onChange={(e) => setEditNote(e.target.value)}
                        placeholder="备注 / 考法说明"
                      />
                      <div className="kp-inline-foot">
                        <span className="spacer" />
                        <button type="button" className="btn-ghost btn-sm" onClick={() => setEditingGlobalId(null)}>
                          取消
                        </button>
                        <button type="button" className="btn-primary btn-sm" onClick={() => void saveEditGlobal()}>
                          保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="kp-card-top">
                        <button type="button" className={`bank-check ${isSel ? 'is-on' : ''}`} aria-label="选择知识点" onClick={() => toggleSel(it.id)}>
                          {isSel && <Icon name="check" size={12} strokeWidth={2.6} />}
                        </button>
                        <b className="kp-card-name" onClick={() => startEditGlobal(it)} title="点击编辑">
                          {it.point}
                        </b>
                        <span className="bank-subj" data-subject={it.subject}>
                          {SUBJECTS[it.subject]?.label ?? it.subject}
                        </span>
                        {it.grade && <span className="kp-grade-pill">{it.grade}</span>}
                        <span className={`kp-src-pill is-${it.source}`}>{SOURCE_LABEL[it.source]}</span>
                        <span className="spacer" />
                        <button
                          type="button"
                          className={`icon-btn kp-pin-btn ${it.pinned ? 'is-on' : ''}`}
                          title={it.pinned ? '取消置顶' : '置顶为常用知识点'}
                          aria-label={it.pinned ? '取消置顶' : '置顶'}
                          onClick={() => void togglePinGlobal(it)}
                        >
                          <Icon name="star" size={14} />
                        </button>
                      </div>
                      {it.note && <div className="kp-card-note">{it.note}</div>}
                      <div className="kp-card-foot">
                        <span className="kp-card-stats">
                          {it.cardCount > 0 || it.bankCount > 0 ? (
                            <>
                              {it.cardCount > 0 && <span>白板 {it.cardCount} 题</span>}
                              {it.bankCount > 0 && <span>题库 {it.bankCount} 题</span>}
                              {it.boardCount > 0 && <span>{it.boardCount} 块白板</span>}
                            </>
                          ) : (
                            <span>累计收录 {Math.max(1, it.usageCount)} 次</span>
                          )}
                        </span>
                        <span className="spacer" />
                        <button type="button" className="bank-act" onClick={()=>openStudio(it.point)}>演示</button>
                        <button type="button" className="bank-act is-ai" disabled={!aiReady.ok} title={aiReady.ok ? '按此知识点直接出题' : aiReady.reason} onClick={() => composeWithPoints([it.point])}>
                          <Icon name="spark" size={13} /> 出题
                        </button>
                        <button type="button" className="icon-btn" title="编辑" aria-label="编辑" onClick={() => startEditGlobal(it)}>
                          <Icon name="edit" size={14} />
                        </button>
                        <button type="button" className="icon-btn is-danger" title="删除" aria-label="删除" onClick={() => void handleDeleteGlobal(it)}>
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    </>
                  )}
                </article>
              );
            })
          )
        ) : boardItems.length === 0 ? (
          <div className="bank-empty">
            <div className="bank-empty-art">
              <Icon name="tag" size={28} strokeWidth={1.5} />
            </div>
            <h4>{q || source ? '本白板没有匹配的知识点' : '当前白板还没有知识点'}</h4>
            <p>
              在这块白板上圈选识别、AI 出题，或手动添加本节课要讲的知识点，都会归档在「当前白板」中。
            </p>
            <div className="bank-empty-actions">
              <button type="button" className="btn-primary btn-sm" onClick={() => setAddOpen(true)}>
                <Icon name="plus" size={14} /> 添加本板知识点
              </button>
              {missingCards > 0 && (
                <button
                  type="button"
                  className="btn-plain btn-sm"
                  disabled={!aiReady.ok || filling}
                  onClick={() => {
                    setFilling(true);
                    void fillKnowledge(null, notify).finally(() => setFilling(false));
                  }}
                >
                  <Icon name="spark" size={14} /> AI 补全题卡知识点 ({missingCards})
                </button>
              )}
            </div>
          </div>
        ) : (
          boardItems.map((it) => {
            const isSel = selected.includes(it.point);
            const isEdit = editingBoardPoint === it.point;
            return (
              <article key={it.point} className={`kp-card ${isSel ? 'is-selected' : ''}`}>
                {isEdit ? (
                  <div className="kp-edit-form">
                    <input
                      className="field"
                      autoFocus
                      maxLength={20}
                      value={editBoardText}
                      onChange={(e) => setEditBoardText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void saveEditBoard(it.point);
                        else if (e.key === 'Escape') setEditingBoardPoint(null);
                      }}
                    />
                    <div className="kp-inline-foot">
                      <span className="muted small">将同步更新本板题卡上的该知识点</span>
                      <span className="spacer" />
                      <button type="button" className="btn-ghost btn-sm" onClick={() => setEditingBoardPoint(null)}>
                        取消
                      </button>
                      <button type="button" className="btn-primary btn-sm" onClick={() => void saveEditBoard(it.point)}>
                        保存
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="kp-card-top">
                      <button type="button" className={`bank-check ${isSel ? 'is-on' : ''}`} aria-label="选择知识点" onClick={() => toggleSel(it.point)}>
                        {isSel && <Icon name="check" size={12} strokeWidth={2.6} />}
                      </button>
                      <b
                        className="kp-card-name"
                        title="点击改名"
                        onClick={() => {
                          setEditingBoardPoint(it.point);
                          setEditBoardText(it.point);
                        }}
                      >
                        {it.point}
                      </b>
                      {it.grade && <span className="kp-grade-pill">{it.grade}</span>}
                      <span className={`kp-src-pill is-${it.source}`}>{SOURCE_LABEL[it.source]}</span>
                      <span className="spacer" />
                      {it.inGlobal ? (
                        <span className="kp-global-badge is-in" title="已收录到全局知识点库">
                          全局已收
                        </span>
                      ) : (
                        <button type="button" className="bank-link" onClick={() => void promoteToGlobal([{ point: it.point, grade: it.grade }])}>
                          + 入全局
                        </button>
                      )}
                    </div>
                    <div className="kp-card-foot">
                      {it.cardIds.length > 0 ? (
                        <button type="button" className="kp-card-locate" onClick={() => locateBoardCards(it.cardIds)} title="在白板上定位并选中关联题卡">
                          本板 {it.cardIds.length} 道题卡 ▸
                        </button>
                      ) : (
                        <span className="kp-card-stats">
                          <span>本板已记录（暂未挂题卡）</span>
                        </span>
                      )}
                      <span className="spacer" />
                      <button type="button" className="bank-act" onClick={()=>openStudio(it.point)}>演示</button>
                      <button type="button" className="bank-act is-ai" disabled={!aiReady.ok} title={aiReady.ok ? '按此知识点直接出题' : aiReady.reason} onClick={() => composeWithPoints([it.point])}>
                        <Icon name="spark" size={13} /> 出题
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title="改名"
                        aria-label="改名"
                        onClick={() => {
                          setEditingBoardPoint(it.point);
                          setEditBoardText(it.point);
                        }}
                      >
                        <Icon name="edit" size={14} />
                      </button>
                      <button type="button" className="icon-btn is-danger" title="从本板移除" aria-label="从本板移除" onClick={() => void handleDeleteBoard(it)}>
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                  </>
                )}
              </article>
            );
          })
        )}
      </div>

      {/* 多选底部操作栏 */}
      {selectedPoints.length > 0 && (
        <footer className="drawer-foot bank-selbar">
          <span className="bank-selbar-count">
            已选 <b>{selectedPoints.length}</b> 个
          </span>
          <button type="button" className="bank-link" onClick={() => setSelected([])}>
            取消
          </button>
          <span className="spacer" />
          {scope === 'board' && (
            <button
              type="button"
              className="btn-plain btn-sm"
              onClick={() => void promoteToGlobal(selectedPoints.map((point) => ({ point })))}
            >
              同步到全局
            </button>
          )}
          <button type="button" className="btn-ghost btn-sm" style={{ color: 'var(--danger)' }} onClick={() => void handleBulkDelete()}>
            删除
          </button>
          <button
            type="button"
            className="btn-primary btn-sm"
            disabled={!aiReady.ok}
            title={selectedPoints.length > MAX_KP ? `将取前 ${MAX_KP} 个知识点出题` : '按已选知识点直接出题'}
            onClick={() => composeWithPoints(selectedPoints)}
          >
            <Icon name="spark" size={14} /> 按已选出题
          </button>
        </footer>
      )}
    </aside>
  );
}
