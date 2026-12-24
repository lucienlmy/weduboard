// 组卷工作台（全屏）：左 题源（按板书 → 题目树分组、筛选、拖入或 ⊕）· 中 试卷大纲（分节、拖拽排序、行内分值、节内统一设分、问题栏）·
// 右 实时纸面（与导出 PDF 同一套分页；点题定位、点卷头编辑）。窄屏折叠为三个页签。
// 所有题目行、题源卡片、纸面题目都支持右键 / 触屏长按菜单（ui/ContextMenu）。
// 试卷仍是快照：加入时复制题卡内容；卷内修改只作用于本卷；规则见 docs/EXAM-PAPER.md。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocal } from '../lib/useLocal';
import { store } from '../board/store';
import { useStore } from '../board/useStore';
import type { Board } from '../board/store';
import type { QuestionCard } from '../cards/types';
import { db, type BoardSummary } from '../persistence/storage';
import { normalizeBoard } from '../persistence/startup';
import { locateCard } from '../cards/locate';
import { MathText } from '../ui/MathText';
import { Icon } from '../ui/icons';
import { askChoice, askConfirm } from '../ui/ChoiceDialog';
import { ui, useUi } from '../ui/uiStore';
import { Select, SearchField, Switch, Checkbox } from '../ui/controls';
import { openContextMenu, useLongPress, contextMenuOpen } from '../ui/ContextMenu';
import { outlineMenu, previewMenu, sourceMenu, type OutlineCtx } from '../ui/menuItems';
import { excerptMath } from '../ui/excerpt';
import { QUESTION_TYPES, type QuestionType } from '../ai/types';
import { figureState, FIGURE_ISSUE_TEXT } from '../figures/model';
import { PaperLayoutPicker } from './PaperLayoutPicker';
import { PaperFontPicker } from './PaperFontPicker';
import { PaperPane, type PaperViewKind } from './PaperPane';
import { FigurePositionSelect, AnswerLinesSelect, BulkScore, NumField } from './fields';
import { formatScore, paperTotals, parseDuration, sections, sectionOrdinal, cleanScore, sumScores } from './paperOps';
import { addableFromRows, canMove, DEFAULT_SOURCE_FILTER, displayNumbers, hasKnowledgePoint, knowledgeFacets, moveToEdge, paperIssues, reorderItem, setSectionScore, sourceRows, type SourceFilter } from './outline';
import { KpChips } from '../cards/KpChips';
import { normalizeKnowledgePoints } from '../ai/knowledge';
import { addItems, cardChanged, checkAdd, createPaper, deletePaper, initPapers, openPaper, paperStore, refreshItemFromCard, removeItem, setGroupByType, updateItem, updatePaper, usePaperState } from './paperStore';
import type { ExamItem, ExamPaper } from './types';
import { GRADES } from '../ai/GradeField';
import { listBank } from '../bank/api';
import { addBankQuestionsToPaper } from '../bank/bankOps';
import { BankSmartDialog } from '../bank/BankSmartDialog';
import type { BankOrigin, BankQuestion } from '../bank/types';
import { SUBJECT_IDS, SUBJECTS, type SubjectId } from '../subjects/subjects';
import { createPaperPdf, preparePaperFigures, renderPaperPages, withoutIssues, type BlockCache } from '../export/paperPdf';
import { safeName, stamp } from '../export/download';
import { pickPaperDestination } from '../export/paperDestination';
import { renderAnswerSheetPages } from '../export/answerSheetPdf';
import { SegGroup } from '../ui/Segmented';

type Notify = (m: string, k?: 'info' | 'error') => void;
type Drag = { kind: 'card'; card: QuestionCard; board: Board } | { kind: 'item'; id: string };
type Over = { kind: 'row'; id: string; place: 'before' | 'after' } | { kind: 'outline' } | null;

const paperNow = () => paperStore.get().paper;
const isOverlayOpen = () => contextMenuOpen() || !!document.querySelector('.ui-menu, .choice-backdrop');

interface Props {
  onClose: () => void;
  notify: Notify;
  aiReady?: { ok: boolean; reason?: string };
}

// ---------------- 共用：题目操作（大纲行、纸面题目的右键菜单与 ⋯ 菜单） ----------------
function itemCtx(p: ExamPaper, it: ExamItem): OutlineCtx {
  const b = store.board;
  const card = b.id === it.source.boardId ? b.cards.find((c) => c.id === it.source.cardId) : undefined;
  return {
    reviewed: it.reviewed,
    demo: it.demo,
    canUp: canMove(p, it.id, -1),
    canDown: canMove(p, it.id, 1),
    cardHere: !!card,
    changed: card ? cardChanged(it, card) : false,
    editedInPaper: it.editedInPaper,
  };
}

async function runItemAction(id: string, itemId: string, notify: Notify, onHeader?: () => void) {
  const p = paperNow();
  const it = p?.items.find((x) => x.id === itemId);
  if (!p || !it) return;
  const no = displayNumbers(p).get(it.id) ?? 0;
  const setItems = (items: ExamItem[]) => updatePaper((x) => ({ ...x, items }));
  switch (id) {
    case 'open':
      ui.setFocusItem(it.id);
      return ui.open({ kind: 'item', id: it.id });
    case 'toggle-review':
      return updateItem(it.id, (x) => ({ ...x, reviewed: !x.reviewed }));
    case 'up':
    case 'down': {
      const i = p.items.findIndex((x) => x.id === it.id);
      const j = i + (id === 'up' ? -1 : 1);
      const r = reorderItem(p, it.id, p.items[j]?.id ?? null, id === 'up' ? 'before' : 'after');
      return r.ok ? setItems(r.items) : notify(r.reason, 'error');
    }
    case 'to-first':
      return setItems(moveToEdge(p, it.id, 'first'));
    case 'to-last':
      return setItems(moveToEdge(p, it.id, 'last'));
    case 'locate': {
      const card = store.getCard(it.source.cardId);
      if (!card) return;
      ui.setExamOpen(false);
      return void locateCard(card);
    }
    case 'refresh': {
      const card = store.getCard(it.source.cardId);
      if (!card) return;
      if (
        it.editedInPaper &&
        !(await askConfirm({
          title: '从白板更新此题',
          message: `第 ${no} 题在试卷中改过。用白板题卡的当前内容覆盖会丢弃这些修改，继续吗？`,
          confirmLabel: '继续覆盖',
        }))
      ) {
        return;
      }
      refreshItemFromCard(it.id, card, store.board);
      return notify(`第 ${no} 题已从白板更新${card.reviewed && !card.demo ? '' : '（待审核）'}`);
    }
    case 'remove':
      if (
        it.editedInPaper &&
        !(await askConfirm({
          title: '移除试卷题目',
          message: `第 ${no} 题在试卷中改过，移除后这些修改会丢失。确定移除？`,
          confirmLabel: '确定移除',
          danger: true,
        }))
      ) {
        return;
      }
      return removeItem(it.id);
    case 'edit-header':
      return onHeader?.();
  }
}

// ---------------- 卷头编辑 ----------------
function HeaderEditor({ paper, at, onClose, notify }: { paper: ExamPaper; at: { x: number; y: number }; onClose: () => void; notify: Notify }) {
  const set = (patch: Partial<ExamPaper>) => updatePaper((p) => ({ ...p, ...patch }));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (ref.current?.contains(t) || t.closest('.ui-menu')) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && !isOverlayOpen() && onClose();
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key);
    };
  }, [onClose]);
  const left = Math.min(Math.max(12, at.x - 200), window.innerWidth - 412);
  const top = Math.max(12, Math.min(at.y + 12, window.innerHeight - 470));
  return (
    <div ref={ref} className="pop header-pop" style={{ left, top, width: 400 }} role="dialog" aria-label="编辑卷头">
      <div className="pop-title">
        <Icon name="edit" size={15} /> 卷头
        <span className="muted small">学生版与教师版共用</span>
      </div>
      <div className="form-grid">
        <label className="form-row span-2">
          <span>标题</span>
          <input value={paper.title} maxLength={60} autoFocus onChange={(e) => set({ title: e.target.value })} />
        </label>
        <label className="form-row span-2">
          <span>副标题</span>
          <input value={paper.subtitle} maxLength={80} placeholder="如：八年级数学 · 第十七章 勾股定理" onChange={(e) => set({ subtitle: e.target.value })} />
        </label>
        <div className="form-row">
          <span>考试时长</span>
          <NumField value={paper.durationMin} parse={parseDuration} unit="分钟" placeholder="不显示" ariaLabel="考试时长（分钟）" width={64} notify={notify} format={(v) => (v == null ? '' : String(v))} onCommit={(v) => set({ durationMin: v })} />
        </div>
        <div className="form-row">
          <Switch size="sm" checked={paper.fields.enabled} onChange={(v) => set({ fields: { ...paper.fields, enabled: v } })} label="学生填写栏" />
          <input value={paper.fields.text} maxLength={40} disabled={!paper.fields.enabled} aria-label="填写栏文字" onChange={(e) => set({ fields: { ...paper.fields, text: e.target.value } })} />
        </div>
        <div className="form-row span-2">
          <Switch size="sm" checked={paper.teacherKnowledge !== false} onChange={(v) => set({ teacherKnowledge: v })} label="教师版印知识点" hint="每题答案前加一行「知识点：…」；学生版不印" />
        </div>
        <label className="form-row span-2">
          <span>考生说明（可选，公式用 $…$）</span>
          <textarea rows={3} value={paper.instructions} maxLength={600} onChange={(e) => set({ instructions: e.target.value })} />
        </label>
      </div>
      <div className="pop-foot">
        <button className="btn-primary btn-sm" onClick={onClose}>
          完成
        </button>
      </div>
    </div>
  );
}

// ---------------- 题源 ----------------
const STATUS_OPTS = [
  ['all', '全部'],
  ['reviewed', '已核对'],
  ['pending', '待审核'],
] as const;
const TYPE_OPTS = [{ value: 'all', label: '全部题型' }, ...QUESTION_TYPES.map((t) => ({ value: t, label: t }))];

function SourceRow({
  c,
  no,
  depth,
  match,
  paperNo,
  hasKids,
  collapsed,
  canAdd,
  currentBoard,
  addableKids,
  onAdd,
  onAddBranch,
  onToggle,
  onDrag,
  focusItem,
  kp,
  onKp,
}: {
  kp?: string;
  onKp: (p: string) => void;
  c: QuestionCard;
  no: number;
  depth: number;
  match: boolean;
  paperNo: number | null;
  hasKids: boolean;
  collapsed: boolean;
  canAdd: boolean;
  currentBoard: boolean;
  addableKids: number;
  onAdd: () => void;
  onAddBranch: () => void;
  onToggle: () => void;
  onDrag: (e: React.PointerEvent) => void;
  focusItem: () => void;
}) {
  const locate = () => {
    ui.setExamOpen(false);
    locateCard(c);
  };
  const open = (x: number, y: number, keyboard = false) =>
    openContextMenu({
      x,
      y,
      keyboard,
      label: '题源操作',
      entries: sourceMenu({ paperNo, canAdd, addableDescendants: addableKids, currentBoard, hasChildren: hasKids, collapsed }),
      onSelect: (id) => (id === 'add' ? onAdd() : id === 'focus' ? focusItem() : id === 'add-branch' ? onAddBranch() : id === 'toggle-collapse' ? onToggle() : id === 'locate' ? locate() : undefined),
    });
  const lp = useLongPress((x, y) => open(x, y));
  return (
    <div
      className={`src-card ${match ? '' : 'is-context'} ${paperNo != null ? 'is-in' : ''} ${c.demo || c.tutorial ? 'is-demo' : ''}`}
      style={{ ['--depth' as string]: Math.min(depth, 5) }}
      tabIndex={0}
      onContextMenu={lp.onContextMenu}
      onPointerDown={lp.onPointerDown}
      onPointerMove={lp.onPointerMove}
      onPointerUp={lp.onPointerUp}
      onPointerCancel={lp.onPointerCancel}
      onClickCapture={lp.onClickCapture}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          open(r.left + 24, r.top + 24, true);
        } else if (e.key === 'Enter' && paperNo == null && canAdd) onAdd();
      }}
    >
      {depth > 0 && <span className="src-guide" aria-hidden="true" />}
      <span className="drag-handle" title="拖到中间加入试卷" aria-hidden="true" onPointerDown={(e) => paperNo == null && match && canAdd && onDrag(e)}>
        <Icon name="grip" size={14} />
      </span>
      <div className="src-main">
        <div className="src-meta">
          {hasKids ? (
            <button className="src-toggle" onClick={onToggle} aria-label={collapsed ? '展开子题' : '收起子题'} aria-expanded={!collapsed}>
              {collapsed ? '▸' : '▾'}
            </button>
          ) : null}
          <span className="src-no">题卡 {no}</span>
          <span className="dot-sep">·</span>
          <span>{c.question.type}</span>
          {depth > 0 && <span className="tag-quiet">子题</span>}
          <span className="spacer" />
          {c.reviewed ? <span className="status-dot ok" title="已核对" /> : <span className="badge pending">待审核</span>}
          {figureState(c.question) === 'missing' && <span className="badge warn">待补图</span>}
          {(c.demo || c.tutorial) && <span className="badge demo-badge">演示</span>}
          {paperNo != null ? (
            <button className="paper-chip" title="已在卷中：点击在大纲里选中" onClick={focusItem}>
              卷 {paperNo}
            </button>
          ) : (
            <button className="add-btn" disabled={!canAdd || !match} title="加入试卷（Enter）" aria-label="加入试卷" onClick={onAdd}>
              <Icon name="plus" size={14} />
            </button>
          )}
        </div>
        <MathText className="src-stem" text={excerptMath(c.question.stem, 80)} />
        <KpChips points={normalizeKnowledgePoints(c.question.knowledgePoints)} max={4} budget={30} active={kp || null} onPick={(p) => onKp(p === kp ? '' : p)} />
      </div>
    </div>
  );
}

function SourcePane({ paper, notify, startDrag, aiReady }: { paper: ExamPaper; notify: Notify; startDrag: (d: Drag, e: React.PointerEvent) => void; aiReady: { ok: boolean; reason?: string } }) {
  const current = useStore((s) => s.board);
  const [sourceTab, setSourceTab] = useState<'board' | 'bank'>('board');
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [boardId, setBoardId] = useState(current.id);
  const [other, setOther] = useState<Board | null>(null);
  const [filter, setFilter] = useState<SourceFilter>(() => ({ ...DEFAULT_SOURCE_FILTER, kp: ui.get().examKp ?? '' }));
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const [bankItems, setBankItems] = useState<BankQuestion[]>([]);
  const [bankGrades, setBankGrades] = useState<string[]>([]);
  const [bankOrigin, setBankOrigin] = useState<BankOrigin | ''>('');
  const [bankSubj, setBankSubj] = useState<SubjectId | ''>(current.subject);
  const [bankGrade, setBankGrade] = useState('');
  const [bankType, setBankType] = useState<QuestionType | 'all'>('all');
  const [bankQ, setBankQ] = useState('');
  const [bankReviewed, setBankReviewed] = useState(false);
  const [bankLoading, setBankLoading] = useState(false);
  const [smartOpen, setSmartOpen] = useState(false);

  const loadBank = useCallback(() => {
    if (sourceTab !== 'bank') return;
    setBankLoading(true);
    listBank({
      origin: bankOrigin || undefined,
      subject: bankSubj,
      grade: bankGrade || undefined,
      type: bankType === 'all' ? '' : bankType,
      q: bankQ.trim() || undefined,
      reviewedOnly: bankReviewed,
      limit: 100,
    })
      .then((res) => {
        setBankItems(res.items);
        setBankGrades(res.grades ?? []);
      })
      .catch(() => setBankItems([]))
      .finally(() => setBankLoading(false));
  }, [sourceTab, bankOrigin, bankSubj, bankGrade, bankType, bankQ, bankReviewed]);

  useEffect(() => {
    if (sourceTab !== 'bank') return;
    const t = setTimeout(loadBank, 120);
    return () => clearTimeout(t);
  }, [sourceTab, loadBank]);
  // 从题卡知识点标签跳过来：用一次就清掉
  const examKp = useUi().examKp;
  useEffect(() => {
    if (examKp == null) return;
    setFilter((f) => ({ ...f, kp: examKp }));
    ui.setExamKp(null);
  }, [examKp]);
  useEffect(() => {
    db.listBoards()
      .then(setBoards)
      .catch(() => setBoards([]));
  }, []);
  useEffect(() => {
    if (boardId === current.id) {
      setOther(null);
      return;
    }
    let alive = true;
    db.getBoard(boardId)
      .then((raw) => alive && setOther(raw ? normalizeBoard(raw) : null))
      .catch(() => alive && setOther(null));
    return () => {
      alive = false;
    };
  }, [boardId, current.id]);
  const board = boardId === current.id ? current : other;
  const cards = board?.cards ?? [];
  const rows = useMemo(() => sourceRows(cards, filter, collapsed), [cards, filter, collapsed]);
  const facets = useMemo(() => knowledgeFacets(cards.map((c) => c.question)), [cards]);
  const kpOpts = useMemo(
    () => [
      { value: '', label: '全部知识点', short: '知识点' },
      ...(filter.kp && !facets.some((f) => f.point === filter.kp) ? [{ value: filter.kp, label: filter.kp, hint: '本板没有' }] : []),
      ...facets.map((f) => ({ value: f.point, label: f.point, hint: `${f.count} 题` })),
    ],
    [facets, filter.kp],
  );
  const inPaper = useMemo(() => {
    const m = new Map<string, number>();
    const nos = displayNumbers(paper);
    for (const it of paper.items) if (it.source.boardId === board?.id) m.set(it.source.cardId, nos.get(it.id) ?? 0);
    return m;
  }, [paper, board]);
  const kids = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const c of cards) if (c.parentId) m.set(c.parentId, [...(m.get(c.parentId) ?? []), c.id]);
    return m;
  }, [cards]);
  const descendants = (id: string) => {
    const out: QuestionCard[] = [];
    const stack = [...(kids.get(id) ?? [])];
    const seen = new Set<string>();
    while (stack.length) {
      const k = stack.pop()!;
      if (seen.has(k)) continue;
      seen.add(k);
      const c = cards.find((x) => x.id === k);
      if (c) out.push(c);
      stack.push(...(kids.get(k) ?? []));
    }
    return out;
  };
  const tutorial = !!current.tutorial;

  const add = async (c: QuestionCard) => {
    if (!board) return;
    const chk = checkAdd(paper, c, board);
    if (chk.kind === 'blocked') return notify(chk.reason, 'error');
    if (chk.kind === 'already') return notify(`这张题卡已在本卷（第 ${chk.no} 题）`);
    if (chk.kind === 'sameStem') {
      const v = await askChoice({ title: '题干与卷中一道题相同', message: `本卷第 ${chk.no} 题的题干与这张题卡完全相同，仍要再加入一次吗？`, options: [{ value: 'yes', label: '仍然加入', kind: 'primary' }] });
      if (v !== 'yes') return;
    }
    addItems([c], board);
  };
  const addMany = (list: QuestionCard[]) => {
    if (!board) return;
    const fresh = list.filter((c) => checkAdd(paperNow() ?? paper, c, board).kind === 'ok');
    addItems(fresh, board);
    const skipped = list.length - fresh.length;
    notify(`已加入 ${fresh.length} 题${skipped ? `；${skipped} 题已在卷中或题干相同，已跳过` : ''}`);
  };
  const addable = addableFromRows(rows, new Set(inPaper.keys()));
  const boardOpts = [
    { value: current.id, label: `当前板书 · ${current.title || '未命名板书'}`, short: `当前 · ${current.title || '未命名板书'}` },
    ...boards.filter((b) => b.id !== current.id && b.cardCount > 0).map((b) => ({ value: b.id, label: b.title || '未命名板书', hint: `${b.cardCount} 题` })),
  ];

  return (
    <section className="ws-pane source-pane" aria-label="题源">
      <header className="pane-head">
        <h2>题源</h2>
        <SegGroup className="seg-sm" as="div" role="tablist" aria-label="题源切换">
          <button role="tab" aria-selected={sourceTab === 'board'} className={sourceTab === 'board' ? 'is-on' : ''} onClick={() => setSourceTab('board')}>
            板书
          </button>
          <button role="tab" aria-selected={sourceTab === 'bank'} className={sourceTab === 'bank' ? 'is-on' : ''} onClick={() => setSourceTab('bank')}>
            题库
          </button>
        </SegGroup>
        <span className="spacer" />
        <span className="pane-meta">{sourceTab === 'board' ? (board ? `${cards.length} 张题卡` : '') : `${bankItems.length} 题`}</span>
      </header>
      {sourceTab === 'bank' ? (
        <>
          <div className="pane-tools">
            <div className="bank-tools-grid">
              <Select
                value={bankOrigin}
                options={[
                  { value: '', label: '全部来源' },
                  { value: 'own', label: '我的题' },
                  { value: 'ai', label: 'AI 生成' },
                ]}
                onChange={(v) => setBankOrigin(v as BankOrigin | '')}
                ariaLabel="来源"
                size="sm"
              />
              <Select
                value={bankSubj}
                options={[{ value: '', label: '全部学科' }, ...SUBJECT_IDS.map((id) => ({ value: id, label: SUBJECTS[id].label }))]}
                onChange={(v) => setBankSubj(v as SubjectId | '')}
                ariaLabel="学科"
                size="sm"
              />
              <Select
                value={bankGrade}
                options={[
                  { value: '', label: '全部年级' },
                  ...bankGrades.map((g) => ({ value: g, label: g, hint: '已有' })),
                  ...GRADES.filter((g) => !bankGrades.includes(g)).map((g) => ({ value: g, label: g })),
                ]}
                onChange={setBankGrade}
                ariaLabel="年级"
                size="sm"
              />
            </div>
            <div className="tools-row">
              <Select value={bankType} options={TYPE_OPTS} onChange={(v) => setBankType(v as QuestionType | 'all')} ariaLabel="题型" size="sm" className="tools-grow" />
              <Checkbox checked={bankReviewed} onChange={setBankReviewed} className="small tools-check">
                仅已核对
              </Checkbox>
            </div>
            <SearchField value={bankQ} onChange={setBankQ} placeholder="搜索题干、知识点" ariaLabel="搜索题库" />
          </div>
          <div className="pane-scroll source-list">
            {bankLoading && !bankItems.length && (
              <div className="progress">
                <span className="spinner" /> 正在加载题库…
              </div>
            )}
            {!bankLoading && !bankItems.length && <div className="empty-note">题库里没有匹配的题。可以在白板上右键题卡「收入题库」，或在工具栏打开「题库」录入。</div>}
            {bankItems.map((bq) => {
              const idx = paper.items.findIndex((it) => it.source.boardId === `bank:${bq.id}` && it.source.cardId === bq.id);
              const paperNo = idx >= 0 ? idx + 1 : null;
              return (
                <div key={bq.id} className={`src-card is-bank ${paperNo != null ? 'is-in' : ''}`}>
                  <div className="src-main">
                    <div className="src-meta">
                      <span className="bank-subj" data-subject={bq.subject}>
                        {SUBJECTS[bq.subject]?.label ?? bq.subject}
                      </span>
                      <span className={`bank-origin ${bq.origin === 'ai' ? 'is-ai' : 'is-own'}`}>
                        {bq.origin === 'ai' ? 'AI' : '我的'}
                      </span>
                      <span className="src-meta-info" title={[bq.type, bq.difficulty, bq.grade].filter(Boolean).join(' · ')}>
                        {[bq.type, bq.difficulty, bq.grade].filter(Boolean).join(' · ')}
                      </span>
                      <span className="spacer" />
                      {bq.reviewed ? <span className="status-dot ok" title="已核对" /> : <span className="badge pending">待审核</span>}
                      {paperNo != null ? (
                        <button className="paper-chip" title="已在卷中：点击在大纲里选中" onClick={() => ui.setFocusItem(paper.items[paperNo - 1]?.id ?? null)}>
                          卷 {paperNo}
                        </button>
                      ) : (
                        <button className="add-btn" disabled={tutorial} title="加入试卷" aria-label="加入试卷" onClick={() => void addBankQuestionsToPaper([bq], notify)}>
                          <Icon name="plus" size={14} />
                        </button>
                      )}
                    </div>
                    <MathText className="src-stem" text={excerptMath(bq.question.stem, 80)} />
                    <KpChips points={normalizeKnowledgePoints(bq.question.knowledgePoints)} max={3} budget={30} />
                  </div>
                </div>
              );
            })}
          </div>
          <footer className="pane-foot bank-src-foot">
            <button className="btn-primary btn-block" disabled={tutorial} onClick={() => setSmartOpen(true)}>
              <Icon name="spark" size={15} /> AI 从题库抽题 / 补题入卷
            </button>
          </footer>
          {smartOpen && (
            <BankSmartDialog
              defaultTarget="paper"
              aiReady={aiReady}
              onDone={loadBank}
              onClose={() => setSmartOpen(false)}
              notify={notify}
            />
          )}
        </>
      ) : (
        <>
      <div className="pane-tools">
        <Select value={boardId} options={boardOpts} onChange={setBoardId} ariaLabel="选择板书" size="sm" className="is-block" minMenuWidth={260} />
        <SearchField value={filter.text} onChange={(v) => setFilter({ ...filter, text: v })} placeholder="搜索题干" ariaLabel="搜索题干" />
        <SegGroup className="seg-sm seg-full" as="div" role="radiogroup" aria-label="审核状态">
          {STATUS_OPTS.map(([k, l]) => (
            <button key={k} role="radio" aria-checked={filter.status === k} className={filter.status === k ? 'is-on' : ''} onClick={() => setFilter({ ...filter, status: k })}>
              {l}
            </button>
          ))}
        </SegGroup>
        <div className="tools-row">
          <Select value={filter.type} options={TYPE_OPTS} onChange={(v) => setFilter({ ...filter, type: v as QuestionType | 'all' })} ariaLabel="题型" size="sm" className="tools-grow" />
          {(facets.length > 0 || filter.kp) && <Select value={filter.kp ?? ''} options={kpOpts} onChange={(v) => setFilter({ ...filter, kp: v })} ariaLabel="知识点筛选" size="sm" minMenuWidth={220} className={`tools-grow ${filter.kp ? 'is-filtering' : ''}`} />}
          <Checkbox checked={filter.withFigure} onChange={(v) => setFilter({ ...filter, withFigure: v })} className="small tools-check">
            有图
          </Checkbox>
        </div>
      </div>
      <div className="pane-scroll source-list">
        {tutorial && <div className="notice warn small">演示教程的临时白板不能组卷。退出教程后再来。</div>}
        {!board && (
          <div className="progress">
            <span className="spinner" /> 正在读取板书…
          </div>
        )}
        {board && !cards.length && <div className="empty-note">这块板书还没有题卡。回到白板圈选板书 → 出题 → 保留草稿，再来这里组卷。</div>}
        {board && cards.length > 0 && !rows.length && <div className="empty-note">没有符合筛选条件的题。</div>}
        {rows.map((r) => {
          const c = r.card;
          const desc = kids.has(c.id) ? descendants(c.id).filter((x) => !inPaper.has(x.id)) : [];
          return (
            <SourceRow
              key={c.id}
              c={c}
              no={r.no}
              depth={r.depth}
              match={r.match}
              paperNo={inPaper.get(c.id) ?? null}
              hasKids={kids.has(c.id)}
              collapsed={collapsed.has(c.id)}
              canAdd={!tutorial && !!board}
              currentBoard={boardId === current.id}
              addableKids={desc.length}
              onAdd={() => void add(c)}
              onAddBranch={() => addMany([...(inPaper.has(c.id) ? [] : [c]), ...desc])}
              onToggle={() =>
                setCollapsed((s) => {
                  const n = new Set(s);
                  if (n.has(c.id)) n.delete(c.id);
                  else n.add(c.id);
                  return n;
                })
              }
              onDrag={(e) => board && startDrag({ kind: 'card', card: c, board }, e)}
              focusItem={() => ui.setFocusItem(paper.items.find((it) => it.source.boardId === board?.id && it.source.cardId === c.id)?.id ?? null)}
              kp={filter.kp}
              onKp={(p) => setFilter({ ...filter, kp: p })}
            />
          );
        })}
      </div>
      <footer className="pane-foot">
        <button className="btn-plain btn-block" disabled={!addable.length || tutorial || !board} onClick={() => addMany(addable)}>
          <Icon name="plus" size={15} /> 全部加入筛选结果
          <span className="count-pill">{addable.length}</span>
        </button>
      </footer>
        </>
      )}
    </section>
  );
}

// ---------------- 大纲 ----------------
function ItemRow({ it, no, paper, focused, over, notify, startDrag, kp, onKp }: { it: ExamItem; no: number; paper: ExamPaper; focused: boolean; over: 'before' | 'after' | null; notify: Notify; startDrag: (d: Drag, e: React.PointerEvent) => void; kp: string; onKp: (p: string) => void }) {
  const card = useStore((s) => (s.board.id === it.source.boardId ? s.board.cards.find((c) => c.id === it.source.cardId) : undefined));
  const changed = card ? cardChanged(it, card) : false;
  const ref = useRef<HTMLLIElement>(null);
  const open = (x: number, y: number, keyboard = false) => {
    ui.setFocusItem(it.id);
    openContextMenu({ x, y, keyboard, label: `第 ${no} 题操作`, entries: outlineMenu(itemCtx(paper, it)), onSelect: (id) => runItemAction(id, it.id, notify) });
  };
  const lp = useLongPress((x, y) => open(x, y));
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [focused]);
  return (
    <li
      ref={ref}
      className={`ol-row ${focused ? 'is-focus' : ''} ${over ? `drop-${over}` : ''} ${it.demo || it.tutorial ? 'is-demo' : ''} ${kp && !hasKnowledgePoint(it.question, kp) ? 'is-kp-dim' : ''}`}
      data-drop-item={it.id}
      tabIndex={0}
      aria-label={`第 ${no} 题`}
      onClick={() => ui.setFocusItem(it.id)}
      onDoubleClick={() => ui.open({ kind: 'item', id: it.id })}
      onContextMenu={lp.onContextMenu}
      onPointerDown={lp.onPointerDown}
      onPointerMove={lp.onPointerMove}
      onPointerUp={lp.onPointerUp}
      onPointerCancel={lp.onPointerCancel}
      onClickCapture={lp.onClickCapture}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          open(r.left + 40, r.top + r.height / 2, true);
        } else if (e.key === 'Enter') ui.open({ kind: 'item', id: it.id });
        else if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          e.preventDefault();
          runItemAction(e.key === 'ArrowUp' ? 'up' : 'down', it.id, notify);
        }
      }}
    >
      <div className="ol-top">
        <span className="drag-handle" title="拖动排序（或 Alt+↑/↓）" aria-hidden="true" onPointerDown={(e) => startDrag({ kind: 'item', id: it.id }, e)}>
          <Icon name="grip" size={14} />
        </span>
        <span className="ol-no">{no}</span>
        <MathText className="ol-stem" text={excerptMath(it.question.stem, 64)} />
        <div className="ol-right" onClick={(e) => e.stopPropagation()}>
          <NumField value={it.score} unit="分" ariaLabel={`第 ${no} 题分值`} notify={notify} onCommit={(v) => updateItem(it.id, (x) => ({ ...x, score: v }))} />
          <button
            className="icon-btn row-more"
            aria-label="更多操作"
            title="更多操作（右键也可以）"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              open(r.right - 4, r.bottom + 4);
            }}
          >
            <Icon name="more" size={16} />
          </button>
        </div>
      </div>
      <div className="ol-bottom">
        {!paper.groupByType && <span className="ol-type-tag">{it.question.type}</span>}
        {it.reviewed ? (
          <span className="meta-ok">
            <span className="status-dot ok" /> 已核对
          </span>
        ) : (
          <span className="badge pending">待审核</span>
        )}
        {figureState(it.question) === 'missing' && <span className="badge warn">待补图</span>}
        {it.editedInPaper && <span className="badge muted-badge">卷内已改</span>}
        {changed && <span className="badge info-badge" title="白板上的题卡在加入后被修改；试卷保持原样">白板已改动</span>}
        {(it.demo || it.tutorial) && <span className="badge demo-badge">演示</span>}
        {it.answerLines > 0 && <span className="meta-quiet">空白 {it.answerLines} 行</span>}
        <KpChips points={normalizeKnowledgePoints(it.question.knowledgePoints)} max={3} budget={24} active={kp || null} onPick={(p) => onKp(p === kp ? '' : p)} />
      </div>
    </li>
  );
}

function OutlinePane({ paper, notify, focus, over, startDrag }: { paper: ExamPaper; notify: Notify; focus: string | null; over: Over; startDrag: (d: Drag, e: React.PointerEvent) => void }) {
  const board = useStore((s) => s.board);
  const totals = paperTotals(paper);
  const changed = useMemo(() => {
    const s = new Set<string>();
    for (const it of paper.items) {
      if (it.source.boardId !== board.id) continue;
      const c = board.cards.find((x) => x.id === it.source.cardId);
      if (c && cardChanged(it, c)) s.add(it.id);
    }
    return s;
  }, [paper, board]);
  const issues = paperIssues(paper, changed);
  const nos = displayNumbers(paper);
  const [cycle, setCycle] = useState<Record<string, number>>({});
  // 知识点高亮：不改变顺序，只淡化不含该知识点的题（看一份卷的知识点覆盖）
  const [kp, setKp] = useState('');
  const facets = useMemo(() => knowledgeFacets(paper.items.map((it) => it.question)), [paper]);
  return (
    <section className="ws-pane outline-pane" data-drop-outline="1" aria-label="试卷大纲">
      <header className="pane-head">
        <h2>试卷大纲</h2>
        <span className="pane-meta">
          {totals.count} 题 · 总分 <b>{formatScore(totals.total) || '0'}</b>
        </span>
        <span className="spacer" />
        {facets.length > 0 && (
          <Select
            value={kp}
            options={[{ value: '', label: '不按知识点高亮', short: '知识点' }, ...facets.map((f) => ({ value: f.point, label: f.point, hint: `${f.count} 题` }))]}
            onChange={setKp}
            ariaLabel="按知识点高亮"
            size="sm"
            minMenuWidth={200}
            title="淡化不含该知识点的题，查看本卷的知识点覆盖"
          />
        )}
        <Switch size="sm" checked={paper.groupByType} onChange={setGroupByType} label="按题型分节" />
      </header>
      {issues.length > 0 && (
        <div className="issue-bar" role="status">
          {issues.map((i) => (
            <button
              key={i.kind}
              className={`issue issue-${i.kind}`}
              title={`第 ${i.nos.join('、')} 题 · 点击逐个定位`}
              onClick={() => {
                const k = (cycle[i.kind] ?? -1) + 1;
                setCycle({ ...cycle, [i.kind]: k });
                ui.setFocusItem(i.itemIds[k % i.itemIds.length]);
              }}
            >
              <span className="issue-dot" />
              {i.text}
            </button>
          ))}
        </div>
      )}
      <div
        className="pane-scroll outline-list"
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest('.ol-row, .ol-section-head, button, input')) ui.setFocusItem(null);
        }}
      >
        {!paper.items.length && (
          <div className={`outline-empty ${over?.kind === 'outline' ? 'is-over' : ''}`}>
            <Icon name="paper" size={28} />
            <b>把左侧的题拖到这里</b>
            <span>或点题目右侧的 ＋。加入时复制一份快照，之后改白板题卡不会改动试卷。</span>
          </div>
        )}
        {sections(paper).map((s, si) => {
          const total = sumScores(s.items.map((it) => it.score));
          const allScored = s.items.every((it) => cleanScore(it.score) != null);
          return (
            <div key={si} className="ol-section">
              <div className="ol-section-head">
                <h3>{s.type ? `${sectionOrdinal(si)}、${s.type}题` : '全部题目'}</h3>
                <span className="pane-meta">
                  {s.items.length} 题{allScored ? ` · ${formatScore(total)} 分` : ''}
                </span>
                <span className="spacer" />
                <BulkScore ariaLabel={s.type ? `${s.type}题每题分值` : '每题分值'} notify={notify} onApply={(v) => updatePaper((p) => ({ ...p, items: setSectionScore(p, s.type, v) }))} />
              </div>
              <ol className="ol-items">
                {s.items.map((it) => (
                  <ItemRow key={it.id} it={it} no={nos.get(it.id) ?? 0} paper={paper} focused={focus === it.id} over={over?.kind === 'row' && over.id === it.id ? over.place : null} notify={notify} startDrag={startDrag} kp={kp} onKp={setKp} />
                ))}
              </ol>
            </div>
          );
        })}
      </div>
      {focus && paper.items.some((x) => x.id === focus) && <FocusBar paper={paper} id={focus} notify={notify} />}
    </section>
  );
}

/** 选中题的快捷条（大纲底部）：答题空白、打开检查器。 */
function FocusBar({ paper, id, notify }: { paper: ExamPaper; id: string; notify: Notify }) {
  const it = paper.items.find((x) => x.id === id)!;
  const no = displayNumbers(paper).get(id);
  return (
    <footer className="pane-foot focus-bar">
      <span className="focus-no">第 {no} 题</span>
      <span className="field-inline">
        答题空白 <AnswerLinesSelect value={it.answerLines} onChange={(n) => updateItem(id, (x) => ({ ...x, answerLines: n }))} />
      </span>
      {it.question.figure?.image && (
        <span className="field-inline">
          题图位置 <FigurePositionSelect value={it.figurePosition} onChange={(figurePosition) => updateItem(id, (x) => ({ ...x, figurePosition }))} />
        </span>
      )}
      <span className="spacer" />
      <button className="btn-ghost btn-sm" onClick={() => runItemAction('toggle-review', id, notify)} disabled={it.demo}>
        {it.reviewed ? '取消核对' : '标为已核对'}
      </button>
      <button className="btn-plain btn-sm" onClick={() => ui.open({ kind: 'item', id })}>
        检查 / 编辑
      </button>
    </footer>
  );
}

// ---------------- 工作台 ----------------
export function Workspace({ onClose, notify, aiReady = { ok: true } }: Props) {
  const st = usePaperState();
  const u = useUi();
  const [kind, setKind] = useState<PaperViewKind>('student');
  const [tab, setTab] = useState<'source' | 'outline' | 'paper'>('outline');
  const [narrow, setNarrow] = useState(() => window.innerWidth < 1100);
  const [header, setHeader] = useState<{ x: number; y: number } | null>(null);
  const [exporting, setExporting] = useState<string | null>(null);
  const caches = useRef<{ student: BlockCache; sheet: BlockCache; teacher: BlockCache }>({ student: new Map(), sheet: new Map(), teacher: new Map() });
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState<Over>(null);
  const [ghost, setGhost] = useState<{ x: number; y: number } | null>(null);
  const overRef = useRef<Over>(null);
  const barRef = useRef<HTMLElement>(null);
  const colsRef = useRef<HTMLDivElement>(null);
  const [leftW, setLeftW] = useLocal<number>('ws.leftW', 310);
  const [rightRatio, setRightRatio] = useLocal<number>('ws.rightRatio', 0.45);
  const [resizing, setResizing] = useState<null | 'left' | 'right'>(null);

  const startResize = (which: 'left' | 'right', e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const cols = colsRef.current;
    if (!cols) return;
    e.preventDefault();
    const totalW = cols.clientWidth;
    if (totalW <= 0) return;
    const minLeft = 230;
    const minMid = 300;
    const minRight = 280;
    const startX = e.clientX;
    const startLeft = leftW;
    const startRightPx = Math.max(minRight, totalW * rightRatio);
    e.currentTarget.setPointerCapture(e.pointerId);
    setResizing(which);
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (which === 'left') {
        const maxLeft = Math.max(minLeft, totalW - startRightPx - minMid - 2);
        setLeftW(Math.round(Math.min(maxLeft, Math.max(minLeft, startLeft + dx))));
      } else {
        const maxRight = Math.max(minRight, totalW - startLeft - minMid - 2);
        const nextRight = Math.min(maxRight, Math.max(minRight, startRightPx - dx));
        setRightRatio(Math.round((nextRight / totalW) * 1000) / 1000);
      }
    };
    const onEnd = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      setResizing(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
  };

  const resetSplit = () => {
    setLeftW(310);
    setRightRatio(0.45);
  };

  useEffect(() => {
    void initPapers();
  }, []);
  useEffect(() => {
    const r = () => setNarrow(window.innerWidth < 1100);
    window.addEventListener('resize', r);
    return () => window.removeEventListener('resize', r);
  }, []);
  // 顶栏高度（窄屏时会换行）：检查器抽屉从顶栏下方开始
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const set = () => document.documentElement.style.setProperty('--ws-bar-h', `${el.offsetHeight}px`);
    set();
    const ro = new ResizeObserver(set);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const paper = st.paper;

  // ---- 拖拽（指针事件，触屏/笔/鼠标通用）----
  const drop = (d: Drag, o: Over) => {
    const p = paperNow();
    if (!p || !o) return;
    if (d.kind === 'item') {
      const r = o.kind === 'row' ? reorderItem(p, d.id, o.id, o.place) : reorderItem(p, d.id, null);
      if (r.ok) updatePaper((x) => ({ ...x, items: r.items }));
      else notify(r.reason, 'error');
      return;
    }
    const chk = checkAdd(p, d.card, d.board);
    if (chk.kind === 'blocked') return notify(chk.reason, 'error');
    if (chk.kind === 'already') return notify(`这张题卡已在本卷（第 ${chk.no} 题）`);
    const doAdd = () => {
      addItems([d.card], d.board);
      const after = paperNow();
      // 不分节时可以插到指定位置；分节时按题型自动进节
      if (after && !after.groupByType && o.kind === 'row') {
        const added = after.items[after.items.length - 1];
        const r = reorderItem(after, added.id, o.id, o.place);
        if (r.ok) updatePaper((x) => ({ ...x, items: r.items }));
      }
      const added = paperNow()?.items.find((it) => it.source.cardId === d.card.id && it.source.boardId === d.board.id);
      if (added) ui.setFocusItem(added.id);
    };
    if (chk.kind === 'sameStem') {
      void askChoice({ title: '题干与卷中一道题相同', message: `本卷第 ${chk.no} 题的题干与这张题卡完全相同，仍要再加入一次吗？`, options: [{ value: 'yes', label: '仍然加入', kind: 'primary' }] }).then((v) => v === 'yes' && doAdd());
    } else doAdd();
  };
  const dropRef = useRef(drop);
  dropRef.current = drop;

  const startDrag = useCallback(
    (d: Drag, e: React.PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const sx = e.clientX;
      const sy = e.clientY;
      let started = false;
      const end = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', end);
        setDrag(null);
        setOver(null);
        setGhost(null);
        overRef.current = null;
      };
      const move = (ev: PointerEvent) => {
        if (!started && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
        if (!started) {
          started = true;
          setDrag(d);
          if (narrow && d.kind === 'card') setTab('outline');
        }
        setGhost({ x: ev.clientX, y: ev.clientY });
        const el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        const row = el?.closest('[data-drop-item]') as HTMLElement | null;
        let o: Over = null;
        if (row) {
          const r = row.getBoundingClientRect();
          o = { kind: 'row', id: row.dataset.dropItem!, place: ev.clientY < r.top + r.height / 2 ? 'before' : 'after' };
        } else if (el?.closest('[data-drop-outline]')) o = { kind: 'outline' };
        overRef.current = o;
        setOver(o);
      };
      const up = () => {
        const o = overRef.current;
        const was = started;
        end();
        if (was) dropRef.current(d, o);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
      window.addEventListener('pointercancel', end);
    },
    [narrow],
  );

  // ---- 导出 ----
  const kindLabel = (k: PaperViewKind) => (k === 'teacher' ? '教师版' : k === 'sheet' ? '答题卡' : '学生版');

  const renderExport = async (p: ExamPaper, k: PaperViewKind) => {
    const figs = await preparePaperFigures(p, k === 'teacher' ? 'teacher' : 'student');
    let target = p;
    if (k !== 'sheet' && figs.issues.length) {
      const v = await askChoice({
        title: `有 ${figs.issues.length} 题缺图（${kindLabel(k)}）`,
        message: '这些题需要配图但没有可用的题图。可以先取消、在白板题卡上挂图后「从白板更新此题」；或选择：',
        list: figs.issues.map((i) => `第 ${i.index + 1} 题：${FIGURE_ISSUE_TEXT[i.reason]}`),
        options: [
          { value: 'mark', label: '仍导出，逐题标注缺图', kind: 'primary' },
          { value: 'exclude', label: '排除这些题后导出' },
        ],
      });
      if (!v) return null;
      if (v === 'exclude') target = withoutIssues(p, figs.issues);
      if (!target.items.length) {
        notify('排除缺图的题后试卷没有题目了', 'error');
        return null;
      }
    }
    setExporting(`正在排版${kindLabel(k)}…`);
    return k === 'sheet'
      ? renderAnswerSheetPages(target, setExporting, figs.urls, { cache: caches.current.sheet })
      : renderPaperPages(target, k, setExporting, figs.urls, { print: true });
  };
  type ExportBundle = PaperViewKind | 'student+sheet' | 'all';
  const runExport = async (which: ExportBundle) => {
    if (!paper || exporting) return;
    const list: PaperViewKind[] =
      which === 'all' ? ['student', 'sheet', 'teacher'] : which === 'student+sheet' ? ['student', 'sheet'] : [which];
    const hasTeacher = list.includes('teacher');
    const pending = paper.items.filter((it) => !it.reviewed).length;
    const demo = paper.items.filter((it) => it.demo || it.tutorial).length;
    if (
      which !== 'sheet' &&
      demo &&
      !(await askConfirm({
        title: '包含演示题',
        message: `本卷有 ${demo} 道演示题（非识别结果、非真实 AI 生成），导出件中会逐题标注。仍要导出吗？`,
        confirmLabel: '仍要导出',
      }))
    ) {
      return;
    }
    if (
      hasTeacher &&
      pending &&
      !(await askConfirm({
        title: '包含未核对答案',
        message: `有 ${pending} 题尚未核对答案，教师版会逐题标注「待审核」并在卷首列出题号。仍要导出吗？`,
        confirmLabel: '仍要导出',
      }))
    ) {
      return;
    }
    try {
      setExporting('请选择保存目录…');
      const time = stamp();
      const names = list.map((k) => `${safeName(paper.title, '试卷')}-${kindLabel(k)}-${time}.pdf`);
      const destination = await pickPaperDestination(names);
      if (!destination) return;
      for (const [index, k] of list.entries()) {
        const r = await renderExport(paper, k);
        if (!r) break;
        setExporting(`正在保存${kindLabel(k)}…`);
        const pdf = await createPaperPdf(r, k === 'sheet' ? `${r.title} 答题卡` : r.title);
        await destination.save(index, pdf);
        const detail = `${kindLabel(k)} PDF（${r.size.label}，${r.pages.length} 张${r.size.columns > 1 ? `、${r.logicalPages} 栏页` : ''}）`;
        notify(destination.folder ? `${detail}已保存到 ${destination.folder}` : `已发起${detail}下载，请在浏览器下载记录中查看`);
      }
    } catch (e) {
      notify(`导出失败：${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setExporting(null);
    }
  };
  const exportMenu = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    openContextMenu({
      x: r.right - 260,
      y: r.bottom + 6,
      label: '导出',
      entries: [
        { kind: 'item', id: 'student', label: '学生版 PDF', hint: '无答案、解析与审核信息', icon: 'paper' },
        { kind: 'item', id: 'sheet', label: '答题卡 PDF', hint: '标准机读填涂区 + 规范作答边框', icon: 'layout' },
        { kind: 'item', id: 'teacher', label: '教师版 PDF', hint: '含答案与解析', icon: 'paper' },
        { kind: 'sep' },
        { kind: 'item', id: 'student+sheet', label: '学生版 + 答题卡', hint: '考试打印常用组合' },
        { kind: 'item', id: 'all', label: '全套导出（学生版 + 答题卡 + 教师版）' },
      ],
      onSelect: (id) => void runExport(id as ExportBundle),
    });
  };
  const run = (p: Promise<unknown>) => p.catch((e) => notify(e instanceof Error ? e.message : String(e), 'error'));
  const newBlankPaper = () => void run(createPaper().then(() => notify('已新建空白试卷')));
  const paperMenu = (el: HTMLElement) => {
    if (!paper) return;
    const r = el.getBoundingClientRect();
    openContextMenu({
      x: r.left,
      y: r.bottom + 6,
      label: '试卷',
      entries: [
        { kind: 'item', id: 'new', label: '新建试卷', icon: 'plus' },
        { kind: 'item', id: 'copy', label: '复制为新试卷' },
        { kind: 'item', id: 'header', label: '编辑卷头…', icon: 'edit' },
        { kind: 'sep' },
        { kind: 'item', id: 'delete', label: '删除这份试卷…', icon: 'trash', danger: true },
      ],
      onSelect: (id) => {
        if (id === 'new') newBlankPaper();
        else if (id === 'copy') void run(createPaper(paper).then(() => notify('已复制为新试卷')));
        else if (id === 'header') setHeader({ x: r.left + 200, y: r.bottom });
        else if (id === 'delete') {
          void askConfirm({
            title: '删除试卷',
            message: `确定删除试卷「${paper.title || '未命名试卷'}」？试卷中的题目快照与卷内修改都会删除，不可恢复。（白板题卡不受影响）`,
            confirmLabel: '删除试卷',
            danger: true,
          }).then((ok) => {
            if (!ok) return;
            void run(deletePaper(paper.id).then(() => notify('试卷已删除')));
          });
        }
      },
    });
  };

  // Esc：关闭工作台（检查器、下拉、菜单、卷头编辑打开时交给它们）
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || ui.get().drawer.length || header || isOverlayOpen()) return;
      if ((e.target as HTMLElement).closest?.('input, textarea, select')) return;
      onClose();
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [onClose, header]);

  const paperOpts = st.papers.map((s) => ({ value: s.id, label: s.title || '未命名试卷', hint: `${s.itemCount} 题` }));
  const saveLabel = st.save === 'saved' ? '已保存' : st.save === 'error' ? '保存失败' : '保存中…';

  const colsStyle = !narrow
    ? {
        gridTemplateColumns: `${Math.max(230, Math.round(leftW))}px 1px minmax(300px, 1fr) 1px minmax(280px, ${Math.min(68, Math.max(22, Math.round(rightRatio * 1000) / 10))}%)`,
      }
    : undefined;

  const body = !paper ? (
    <div className="ws-empty">
      {st.status === 'error' ? (
        <div className="notice error">
          无法读取本机试卷：{st.error}
          <button className="link-btn" onClick={() => void initPapers()}>
            重试读取
          </button>
        </div>
      ) : st.status !== 'ready' ? (
        <div className="progress">
          <span className="spinner" /> 正在读取本机试卷…
        </div>
      ) : (
        <>
          <Icon name="paper" size={36} />
          <p>还没有试卷。试卷由白板上已有的题卡组成，只保存在本机。</p>
          <button className="btn-primary" onClick={newBlankPaper}>
            新建试卷
          </button>
        </>
      )}
    </div>
  ) : (
    <div ref={colsRef} className={`ws-cols ${narrow ? `is-narrow tab-${tab}` : ''}`} style={colsStyle}>
      <SourcePane paper={paper} notify={notify} startDrag={startDrag} aiReady={aiReady} />
      {!narrow && (
        <div
          className={`ws-splitter ${resizing === 'left' ? 'is-active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整题源与大纲宽度（双击重置）"
          tabIndex={0}
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={(e) => startResize('left', e)}
          onDoubleClick={resetSplit}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setLeftW(Math.max(230, leftW - 24));
            else if (e.key === 'ArrowRight') setLeftW(Math.min(540, leftW + 24));
          }}
        />
      )}
      <OutlinePane paper={paper} notify={notify} focus={u.focusItem} over={over} startDrag={startDrag} />
      {!narrow && (
        <div
          className={`ws-splitter ${resizing === 'right' ? 'is-active' : ''}`}
          role="separator"
          aria-orientation="vertical"
          aria-label="调整大纲与纸面宽度（双击重置）"
          tabIndex={0}
          title="拖动调整宽度，双击恢复默认"
          onPointerDown={(e) => startResize('right', e)}
          onDoubleClick={resetSplit}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') setRightRatio(Math.min(0.68, Math.round((rightRatio + 0.02) * 1000) / 1000));
            else if (e.key === 'ArrowRight') setRightRatio(Math.max(0.22, Math.round((rightRatio - 0.02) * 1000) / 1000));
          }}
        />
      )}
      <PaperPane
        paper={paper}
        kind={kind}
        focusItem={u.focusItem}
        caches={caches.current}
        onPickItem={(id) => ui.setFocusItem(id)}
        onClearFocus={() => ui.setFocusItem(null)}
        onOpenItem={(id) => ui.open({ kind: 'item', id })}
        onPickHeader={(at) => setHeader(at)}
        onRegionMenu={(ref, x, y) => {
          const p = paperNow();
          if (!p) return;
          if (ref === 'header') return openContextMenu({ x, y, label: '卷头', entries: previewMenu('header'), onSelect: () => setHeader({ x, y }) });
          const it = p.items.find((i) => i.id === ref);
          if (!it) return;
          ui.setFocusItem(it.id);
          openContextMenu({ x, y, label: '题目操作', entries: previewMenu(itemCtx(p, it)), onSelect: (id) => runItemAction(id, it.id, notify, () => setHeader({ x, y })) });
        }}
      />
    </div>
  );

  return (
    <div className={`workspace ${drag ? 'is-dragging' : ''} ${resizing ? 'is-resizing' : ''}`} role="dialog" aria-label="组卷工作台">
      <header className="ws-bar" ref={barRef}>
        <div className="ws-group ws-left">
          <button className="btn-ghost btn-sm ws-back" onClick={onClose} title="回到白板（Esc）">
            <Icon name="back" size={16} /> 白板
          </button>
          <span className="ws-divider" />
          <span className="ws-title">
            <Icon name="paper" size={17} /> 组卷
          </span>
          {paper && (
            <>
              <Select value={paper.id} options={paperOpts} onChange={(v) => void run(openPaper(v))} ariaLabel="切换试卷" size="sm" className="ws-paper-select" minMenuWidth={240} />
              <button type="button" className="btn-plain btn-sm ws-new-paper" onClick={newBlankPaper}>
                <Icon name="plus" size={16} /> 新建试卷
              </button>
              <button type="button" className="btn-plain btn-sm ws-paper-actions" aria-haspopup="menu" title="新建试卷、复制为新试卷、编辑卷头或删除试卷" onClick={(e) => paperMenu(e.currentTarget)}>
                试卷操作 <Icon name="chevron" size={14} />
              </button>
              <span className={`save-pill is-${st.save}`} title={st.saveError}>
                <span className="status-dot" /> {saveLabel}
              </span>
            </>
          )}
        </div>
        {paper && (
          <div className="ws-group ws-right">
            <button
              type="button"
              className="btn-plain btn-sm"
              title="打开教研编排台（⌘K）：按考点结合题库与自动配图生成整套试卷蓝图"
              onClick={() => ui.setCommandOpen(true)}
            >
              <Icon name="spark" size={14} /> 教研组卷 ⌘K
            </button>
            <PaperLayoutPicker compact value={paper.layout} onChange={(layout) => updatePaper((p) => ({ ...p, layout }))} disabled={!!exporting} />
            <PaperFontPicker value={paper.typography} onChange={(typography) => updatePaper((p) => ({ ...p, typography }))} disabled={!!exporting} />
            <span className="ws-divider" />
            <SegGroup className="seg-sm" as="div" role="radiogroup" aria-label="纸面版本">
              <button role="radio" aria-checked={kind === 'student'} className={kind === 'student' ? 'is-on' : ''} onClick={() => setKind('student')}>
                学生版
              </button>
              <button role="radio" aria-checked={kind === 'sheet'} className={kind === 'sheet' ? 'is-on' : ''} onClick={() => setKind('sheet')}>
                答题卡
              </button>
              <button role="radio" aria-checked={kind === 'teacher'} className={kind === 'teacher' ? 'is-on' : ''} onClick={() => setKind('teacher')}>
                教师版
              </button>
            </SegGroup>
            <div className="split-btn ws-export">
              <button className="btn-primary btn-sm split-main" disabled={!paper.items.length || !!exporting} onClick={() => void runExport(kind)} title={`导出${kindLabel(kind)} PDF`}>
                {exporting ? <span className="spinner on-dark" /> : <Icon name="download" size={15} />}
                <span className="ws-export-label">{exporting ?? `导出${kindLabel(kind)}`}</span>
              </button>
              <button className="btn-primary btn-sm split-more" disabled={!paper.items.length || !!exporting} aria-label="更多导出选项" onClick={(e) => exportMenu(e.currentTarget)}>
                <Icon name="chevron" size={14} />
              </button>
            </div>
          </div>
        )}
      </header>
      {narrow && paper && (
        <SegGroup className="ws-tabs" as="div" role="tablist">
          {(
            [
              ['source', '题源'],
              ['outline', `大纲 · ${paper.items.length}`],
              ['paper', '纸面'],
            ] as const
          ).map(([k, l]) => (
            <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'is-on' : ''} onClick={() => setTab(k)}>
              {l}
            </button>
          ))}
        </SegGroup>
      )}
      {body}
      {header && paper && <HeaderEditor paper={paper} at={header} onClose={() => setHeader(null)} notify={notify} />}
      {drag && ghost && (
        <div className="drag-ghost" style={{ left: ghost.x + 14, top: ghost.y + 10 }}>
          {drag.kind === 'card' ? (
            <>
              <Icon name="plus" size={13} /> {excerptMath(drag.card.question.stem, 22).replace(/\$/g, '')}
            </>
          ) : (
            '移动到…'
          )}
        </div>
      )}
    </div>
  );
}
