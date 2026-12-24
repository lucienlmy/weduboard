import { memo, useEffect, useRef, useState } from 'react';
import type { QuestionCard } from './types';
import { openStudio } from '../creation/api';
import { MathText } from '../ui/MathText';
import { Icon } from '../ui/icons';
import { store } from '../board/store';
import { live } from '../board/live';
import { screenToWorld } from '../board/camera';
import { TUTORIAL_BANNER } from '../tutorial/script';
import { ExplanationFigureView, QuestionFigureView } from '../figures/QuestionFigureView';
import { figureState } from '../figures/model';
import { FIGURE_CARD_MAX_H } from './cardOps';
import { answerMode, canRevealToClass, cardControls, type ViewEnv } from '../ui/display';
import { usePeek } from '../ui/usePeek';
import { ui } from '../ui/uiStore';
import { forgetHeight, reportHeight } from './heights';
import { reveal } from '../fx/RevealOverlay';
import { useLongPress } from '../ui/ContextMenu';
import { openCardMenu, openKpChipMenu } from '../ui/boardMenus';
import { KpChips } from './KpChips';
import { normalizeKnowledgePoints } from '../ai/knowledge';

interface Props {
  card: QuestionCard;
  index: number;
  env: ViewEnv;
  /** 备课时答案默认展开（设置项；默认 false = 折叠） */
  showAnswers: boolean;
  modified: boolean;
  busy: boolean;
  onEdit: (id: string) => void;
  onTree: (id: string) => void;
  /** 题目树信息：深度（0 = 根题）、父题编号、子题数（用原始值，保证 memo 有效） */
  depth: number;
  parentNo?: number;
  childCount: number;
  /** 本题已收起时被隐藏的子孙数（0 = 未收起） */
  hiddenCount: number;
  onToggleCollapse: (id: string) => void;
  /** 在当前试卷中的题号（未加入 = undefined） */
  paperNo?: number;
  /** ⋯ 菜单或继续出题浮条正指向本卡 */
  active: boolean;
  /** 根题：出自哪段原题（来源字母 A/B/…，与来源锚框上的标签一致） */
  sourceTag?: string;
  /** 谱系强调：悬停/选中的那条谱系里为 hot，其余为 dim，没有强调时 null */
  lineage: 'hot' | 'dim' | null;
  onHover: (id: string | null) => void;
  /** 按知识点 / 综合题的出处标签（根题来自原题时用 sourceTag） */
  provTag?: { kind: 'kp' | 'synth'; label: string; title: string };
  /** 多选中（Ctrl/⌘/Shift + 点击） */
  selected: boolean;
  /** 多个父题（综合题）：除主父题外的其余来源题号 */
  alsoNos?: string;
}

export const QuestionCardView = memo(function QuestionCardView({
  card,
  index,
  env,
  showAnswers,
  modified,
  busy,
  onEdit,
  onTree,
  depth,
  parentNo,
  childCount,
  hiddenCount,
  onToggleCollapse,
  paperNo,
  active,
  sourceTag,
  lineage,
  onHover,
  provTag,
  selected,
  alsoNos,
}: Props) {
  const [dragging, setDragging] = useState(false);
  const nodeRef = useRef<HTMLDivElement>(null);
  const [revealed, setRevealed] = useState(false);
  const [deskOpen, setDeskOpen] = useState<boolean | null>(null);
  const peek = usePeek();
  // 拖动中的状态放在 ref 里：pointermove 不触发 React 重渲染（题卡内有公式排版，逐帧重渲染会掉帧）。
  // 位移写入 live（按动画帧合并通知），题卡位置与连线在同一帧里一起更新。
  const drag = useRef<{ pointerId: number; rect: DOMRect; start: { x: number; y: number }; dx: number; dy: number } | null>(null);
  const cardId = card.id;
  const present = env === 'present';

  // 退出投屏时收回已揭示的答案；全局默认变化时清掉单卡的展开记录
  useEffect(() => {
    if (env === 'desk') setRevealed(false);
  }, [env]);
  useEffect(() => setDeskOpen(null), [showAnswers]);

  // 换一道完成：新内容以点云显现（按卡片真实版面聚形，再交叉淡入）
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy && nodeRef.current) reveal.card(nodeRef.current, card.x, card.y);
    wasBusy.current = busy;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);

  // 实测高度 → 布局（落位、让位、整理）用真实高度，不靠估算
  useEffect(() => {
    const node = nodeRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => reportHeight(cardId, node.offsetHeight));
    ro.observe(node);
    reportHeight(cardId, node.offsetHeight);
    return () => {
      ro.disconnect();
      forgetHeight(cardId);
    };
  }, [cardId]);

  useEffect(() => {
    const node = nodeRef.current;
    if (!node) return;
    let last = '';
    const apply = () => {
      const d = live.cards.get(cardId);
      const t = d ? `translate(${d.dx}px, ${d.dy}px)` : '';
      if (t !== last) {
        last = t;
        node.style.transform = t;
      }
    };
    const unsub = live.subscribe(apply);
    return () => {
      unsub();
      // 拖动中被卸载（删除题卡、换板）：清掉临时位移，避免残留的连线偏移
      if (drag.current) {
        drag.current = null;
        live.setCard(cardId, null);
      }
    };
  }, [cardId]);

  const worldAt = (e: { clientX: number; clientY: number }, rect: DOMRect) =>
    screenToWorld(store.board.viewport, { x: e.clientX - rect.left, y: e.clientY - rect.top });

  const endDrag = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    // 先同步清除临时位移与 transform，再提交新位置：同一帧内完成，不闪、不叠加两次位移
    live.setCard(cardId, null);
    if (nodeRef.current) nodeRef.current.style.transform = '';
    setDragging(false);
    const c = store.getCard(cardId);
    // 老师亲手摆过的位置：之后的自动让位不再移动它（「整理布局」时才会重新排）
    if (commit && c && (Math.abs(d.dx) > 0.5 || Math.abs(d.dy) > 0.5)) store.updateCard(cardId, { x: c.x + d.dx, y: c.y + d.dy, pinned: true });
    live.flushNow();
  };
  const q = card.question;
  const kp = normalizeKnowledgePoints(q.knowledgePoints);
  const answerShownNow = (deskOpen ?? showAnswers) && env === 'desk';
  const openMenu = (x: number, y: number, keyboard = false) => {
    if (drag.current) endDrag(false);
    openCardMenu(cardId, x, y, { answerShown: answerShownNow, toggleAnswer: () => setDeskOpen(!answerShownNow) }, keyboard);
  };
  const lp = useLongPress((x, y) => openMenu(x, y));
  const canReveal = canRevealToClass(card);
  const controls = cardControls(env, card);
  const mode = answerMode({ env, reviewed: card.reviewed, demo: card.demo, revealed, peeking: peek.peeking, deskOpen: deskOpen ?? showAnswers });

  const onPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest('button, input, label, a')) return;
    lp.onPointerDown(e);
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drag.current) return; // 已有一根手指/笔在拖这张题卡
    e.stopPropagation();
    // Ctrl/⌘/Shift + 点击：多选题卡（综合题、批量加入试卷），不拖动
    if ((e.ctrlKey || e.metaKey || e.shiftKey) && !present) {
      ui.toggleCardSel(cardId);
      return;
    }
    const layer = e.currentTarget.closest('.card-layer') ?? e.currentTarget;
    const rect = layer.getBoundingClientRect();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointerId: e.pointerId, rect, start: worldAt(e, rect), dx: 0, dy: 0 };
    setDragging(true);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    lp.onPointerMove(e);
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    // 用世界坐标差：拖动途中画布缩放/平移，题卡仍跟手
    const w = worldAt(e, d.rect);
    d.dx = w.x - d.start.x;
    d.dy = w.y - d.start.y;
    live.setCard(cardId, { dx: d.dx, dy: d.dy });
  };
  const onPointerUp = (e: React.PointerEvent) => {
    lp.onPointerUp();
    if (drag.current?.pointerId === e.pointerId) endDrag(true);
  };
  // 系统打断（来电、手势被浏览器接管等）：放弃本次拖动，题卡回到原位
  const onPointerCancel = (e: React.PointerEvent) => {
    lp.onPointerCancel();
    if (drag.current?.pointerId === e.pointerId) endDrag(false);
  };

  const answerBlock = (
    <div className={`card-answer ${peek.peeking && !revealed ? 'is-peek' : ''}`}>
      {peek.peeking && !(revealed && canReveal) && <div className="peek-flag">仅老师查看 · 松手隐藏</div>}
      <div>
        <span className="q-k">答案</span>
        <MathText as="span" text={q.answer} />
      </div>
      <div>
        <span className="q-k">解析</span>
        <MathText text={q.explanation} />
        <ExplanationFigureView fig={q.explanationFigure} />
      </div>
    </div>
  );

  const peekBtn = (
    <button className={`peek-btn ${peek.holding ? 'is-holding' : ''}`} title="按住查看答案（只给老师核对，松手即隐藏）" {...peek.handlers}>
      <Icon name="eye" size={present ? 18 : 15} /> 按住查看
    </button>
  );

  return (
    <div
      ref={nodeRef}
      className={`qcard env-${env} ${present ? 'is-present' : ''} ${dragging ? 'is-dragging' : ''} ${card.demo || card.tutorial ? 'is-demo' : ''} ${hiddenCount ? 'is-collapsed' : ''} ${active ? 'is-active' : ''} ${lineage ? `lineage-${lineage}` : ''} ${busy ? 'is-regen' : ''} ${selected ? 'is-selected' : ''}`}
      onPointerEnter={(e) => e.pointerType !== 'touch' && onHover(card.id)}
      onPointerLeave={(e) => e.pointerType !== 'touch' && onHover(null)}
      data-card-id={card.id}
      data-reviewed={card.reviewed ? 'true' : 'false'}
      style={{ left: card.x, top: card.y, width: card.w }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onContextMenu={lp.onContextMenu}
      onClickCapture={lp.onClickCapture}
      tabIndex={present ? -1 : 0}
      aria-label={`题卡 ${index + 1}：${q.type}${kp.length ? `，知识点 ${kp.join('、')}` : ''}`}
      aria-selected={selected || undefined}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
          e.preventDefault();
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          openMenu(r.left + 24, r.top + 24, true);
        } else if (e.key === 'Enter' && env !== 'present') {
          e.preventDefault();
          onEdit(card.id);
        }
      }}
      onDoubleClick={(e) => {
        if (env === 'present' || (e.target as HTMLElement).closest('button, input, label, a')) return;
        onEdit(card.id);
      }}
    >
      {childCount > 0 && (
        <button
          className={`qcard-fold ${hiddenCount ? 'is-folded' : ''}`}
          aria-expanded={!hiddenCount}
          aria-label={hiddenCount ? `展开 ${hiddenCount} 道子孙题` : `收起 ${childCount} 道子题及其分支`}
          title={hiddenCount ? `已收起 ${hiddenCount} 道子孙题，点击展开` : '收起子题：在白板上隐藏本题的子孙题卡与连线（题目树侧栏同步）'}
          onClick={() => onToggleCollapse(card.id)}
        >
          {hiddenCount ? (
            <>
              <span className="qcard-fold-n">+{hiddenCount}</span>
              <span className="qcard-fold-t">道已收起</span>
            </>
          ) : (
            <span aria-hidden>−</span>
          )}
        </button>
      )}
      {card.demo && <div className="demo-banner">演示数据，非识别结果</div>}
      {card.tutorial && !card.demo && <div className="demo-banner">教程 · {TUTORIAL_BANNER}</div>}
      {busy && (
        <div className="regen-veil" aria-live="polite">
          <div className="skeleton-line w60" />
          <div className="skeleton-line" />
          <div className="skeleton-line w80" />
          <span className="regen-veil-t">
            <span className="spinner" /> 正在换一道…
          </span>
        </div>
      )}
      {/* 头部：左 = 身份（题号 · 题型 · 出处），右 = 状态（卷 N · 待审核 · 待补图 · ⚠）+ 继续出题；统一 20px 高的标签，都在卡片边框以内 */}
      <div className="qcard-head">
        <span className="qcard-no">{index + 1}</span>
        <span className="qh-type">{q.type}</span>
        {sourceTag && (
          <span className="qh-pill is-src" title={`出自原题 ${sourceTag}（板书上同字母的框）`}>
            原题 {sourceTag}
          </span>
        )}
        {provTag && (
          <span className={`qh-pill is-${provTag.kind}`} title={provTag.title}>
            {provTag.label}
          </span>
        )}
        <span className="qh-status">
          {paperNo != null && !present && (
            <span className="qh-pill is-paper" title={`已加入当前试卷：第 ${paperNo} 题`}>
              卷 {paperNo}
            </span>
          )}
          {!card.reviewed && <span className="qh-pill is-pending">待审核</span>}
          {!present && figureState(q) === 'missing' && (
            <span className="qh-pill is-warn" title="本题需要配图但还没挂图：在检查器「图」页签挂图">
              待补图
            </span>
          )}
          {modified && !present && (
            <span className="qh-pill is-muted" title="来源笔迹已被擦除，题卡保留不变">
              源已改
            </span>
          )}
          {!present && q.checks.length > 0 && (
            <span className="qh-pill is-warn" title={q.checks.map((c) => c.message).join('\n')}>
              ⚠ {q.checks.length}
            </span>
          )}
          {controls.includes('branchKnob') && (
            <button
              className={`qcard-branch ${childCount ? 'has-kids' : ''}`}
              data-branch-knob={card.id}
              title="基于此题继续出题：同类变式 / 提高一档 / 换情境…（新增子题，本题不变）"
              aria-label="继续出题"
              onClick={() => ui.setBranchPop(ui.get().branchPop === card.id ? null : card.id)}
            >
              <Icon name="spark" size={13} />
            </button>
          )}
        </span>
      </div>
      {kp.length > 0 && (
        <KpChips
          points={kp}
          size={present ? 'md' : 'sm'}
          budget={Math.max(12, Math.floor((card.w - 40) / 13))}
          onPick={present ? undefined : (p, x, y, kb) => openKpChipMenu(cardId, p, x, y, kb)}
          onMore={present ? undefined : () => onEdit(cardId)}
        />
      )}
      {!present && (depth > 0 || childCount > 0 || card.detachedFrom) && (
        <button className="qcard-lineage" title="在题目树中查看父题、子题" onClick={() => onTree(card.id)}>
          {depth > 0 ? `↳ 第 ${depth} 层子题${parentNo ? ` · 来自题卡 ${parentNo}${alsoNos ? `、${alsoNos}` : ''}` : ''}` : card.detachedFrom ? '原父题已删除' : '根题'}
          {childCount > 0 ? ` · ${childCount} 道子题${hiddenCount ? `（已收起，共 ${hiddenCount} 道）` : ''}` : ''}
        </button>
      )}
      <MathText className="q-stem" text={q.stem} />
      <QuestionFigureView q={q} maxH={FIGURE_CARD_MAX_H} />
      {q.options.length > 0 && (
        <ol className="q-options">
          {q.options.map((o) => (
            <li key={o.label}>
              <span className="q-opt-label">{o.label}.</span>
              <MathText as="span" text={o.text} />
            </li>
          ))}
        </ol>
      )}

      {env === 'desk' && mode === 'folded' && (
        <button className="answer-fold" onClick={() => setDeskOpen(true)}>
          答案与解析 ▸
        </button>
      )}
      {mode === 'shown' && answerBlock}

      {env !== 'desk' ? (
        <div className="card-reveal">
          {canReveal ? (
            revealed ? (
              <button className="btn-ghost btn-sm" onClick={() => setRevealed(false)}>
                隐藏答案
              </button>
            ) : (
              <button
                className="btn-plain btn-sm reveal-btn"
                onClick={() => setRevealed(true)}
              >
                <Icon name="eye" size={15} /> 显示答案
              </button>
            )
          ) : (
            <span className="muted small">{card.demo ? '演示题卡，不揭示答案' : '待审核，不可揭示答案'}</span>
          )}
          <span className="spacer" />
          {!(revealed && canReveal) && peekBtn}
          {controls.includes('review') && (
            <label className="review-check">
              <input type="checkbox" checked={card.reviewed} disabled={card.demo} onChange={(e) => store.updateCard(card.id, { reviewed: e.target.checked })} />
              已核对
            </label>
          )}
          {controls.includes('more') && (
            <button className="icon-btn more-btn" data-card-menu={card.id} title="更多：编辑、换一道、继续出题、加入试卷…" aria-label="更多" onClick={() => ui.setCardMenu(ui.get().cardMenu === card.id ? null : card.id)}>
              ⋯
            </button>
          )}
        </div>
      ) : (
        <>
          {mode === 'shown' && <ChecksCompact checks={q.checks} />}
          <div className="qcard-foot">
            <label className="review-check">
              <input type="checkbox" checked={card.reviewed} disabled={card.demo} onChange={(e) => store.updateCard(card.id, { reviewed: e.target.checked })} />
              我已核对答案
            </label>
            <span className="spacer" />
            {!card.demo && !card.tutorial && (
              <button className="qcard-lesson" disabled={busy} title="用本题制作互动解题课件"
                onClick={() => openStudio(`第 ${index + 1} 题 · ${q.knowledgePoints?.[0] || q.type}\n先让学生尝试，再分步讲解解题思路，加入可操作的演示和易错点提示。`, undefined, undefined,
                  { id: card.id, question: q, reviewed: card.reviewed, number: index + 1 })}>
                <Icon name="present" size={15} />生成课件
              </button>
            )}
            {busy && <span className="spinner" title="正在换一道…" />}
            <button className={`icon-btn ${mode === 'shown' ? 'is-on' : ''}`} title={mode === 'shown' ? '收起答案' : '展开答案'} aria-pressed={mode === 'shown'} onClick={() => setDeskOpen(mode !== 'shown')}>
              <Icon name="eye" size={16} />
            </button>
            <button className="icon-btn" title="编辑与审核（双击题卡也可以）" aria-label="编辑" onClick={() => onEdit(card.id)}>
              <Icon name="edit" size={16} />
            </button>
            <button className="icon-btn more-btn" data-card-menu={card.id} title="更多：换一道、继续出题、题目树、加入试卷、删除" aria-label="更多" onClick={() => ui.setCardMenu(ui.get().cardMenu === card.id ? null : card.id)}>
              ⋯
            </button>
          </div>
        </>
      )}
    </div>
  );
});

function ChecksCompact({ checks }: { checks: { message: string }[] }) {
  if (!checks.length) return null;
  return (
    <details className="checks-compact">
      <summary>⚠ {checks.length} 条校验警示</summary>
      <ul>
        {checks.map((c, i) => (
          <li key={i}>{c.message}</li>
        ))}
      </ul>
    </details>
  );
}
