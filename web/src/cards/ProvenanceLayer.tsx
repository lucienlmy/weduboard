// 出处层：来源锚框、「原题 A · N 题」标签、原题 → 题卡（实线箭头）、父题 → 子题（虚线箭头）。
// 订阅 live：拖动题卡或来源笔迹时每帧随动。悬停 / 选中时整条谱系加深、其余淡化。
// 线宽、箭头、标签字号都按屏幕像素换算（÷ 缩放），缩小或投屏时同样清楚。
import { useMemo, useRef, useSyncExternalStore } from 'react';
import { live } from '../board/live';
import { liveElementsBBox, isEmptyBBox } from '../board/geometry';
import { store } from '../board/store';
import type { BoardElement } from '../board/types';
import type { QuestionCard } from './types';
import { anchorBox, anchorPort, cardPort, linkPath, mergedLink, sourceKeyOf, type Box } from './provenance';
import { KpChips } from './KpChips';
import { cardHeight, toBox } from './arrange';
import { findSourceFigure } from '../figures/ai/boardFigure';
import { openContextMenu } from '../ui/ContextMenu';
import { ui } from '../ui/uiStore';
import { Icon } from '../ui/icons';
import { screenToWorld } from '../board/camera';

export interface Hot {
  /** 谱系中的题卡 id */
  cards: ReadonlySet<string>;
  /** 谱系所属的来源键 */
  source: string | null;
}

interface Props {
  cards: readonly QuestionCard[];
  elements: readonly BoardElement[];
  zoom: number;
  present: boolean;
  letters: ReadonlyMap<string, string>;
  hot: Hot | null;
  onHoverSource: (key: string | null) => void;
}

const off = (id: string) => live.cards.get(id);
const boxOf = (c: QuestionCard): Box => {
  const o = off(c.id);
  return { x: c.x + (o?.dx ?? 0), y: c.y + (o?.dy ?? 0), w: c.w, h: cardHeight(c) };
};

export function useAnchors(cards: readonly QuestionCard[], elements: readonly BoardElement[]) {
  useSyncExternalStore(live.subscribe, live.getVersion);
  const byId = useMemo(() => new Map(elements.map((e) => [e.id, e])), [elements]);
  const groups = new Map<string, { ids: string[]; box: Box; roots: QuestionCard[] }>();
  for (const c of cards) {
    if (!c.source?.elementIds.length || c.parentId) continue;
    const key = sourceKeyOf(c.source.elementIds);
    let g = groups.get(key);
    if (!g) {
      const els = c.source.elementIds.map((id) => byId.get(id)).filter((e): e is BoardElement => !!e);
      if (!els.length) continue;
      const b = liveElementsBBox(els, live.moving, live.overrides);
      if (isEmptyBBox(b)) continue;
      g = { ids: c.source.elementIds, box: anchorBox(b), roots: [] };
      groups.set(key, g);
    }
    g.roots.push(c);
  }
  return groups;
}

/** 「知识点」来源框：按知识点出题（没有来源题）的一批题卡共用一个框（按批次分组）。 */
export function useKpFrames(cards: readonly QuestionCard[]) {
  return useMemo(() => {
    const m = new Map<string, { box: Box; points: string[]; cards: QuestionCard[] }>();
    for (const c of cards) {
      const g = c.gen?.mode === 'compose' ? c.gen : undefined;
      const a = g?.compose?.anchor;
      if (!g || !a || c.parentId) continue;
      const key = g.batchId ?? c.id;
      const f = m.get(key) ?? { box: a, points: g.compose!.points, cards: [] };
      f.cards.push(c);
      m.set(key, f);
    }
    return m;
  }, [cards]);
}

/** 拖动中的知识点框用 live.cards 里的伪 id 存临时位移（不进存储，松手才提交） */
export const kpFrameLiveId = (key: string) => `kpf:${key}`;
const frameBox = (key: string, b: Box): Box => {
  const o = live.cards.get(kpFrameLiveId(key));
  return o ? { ...b, x: b.x + o.dx, y: b.y + o.dy } : b;
};

/** 松手：把整批题卡的 compose.anchor 一起平移 */
function commitFrameMove(cardIds: readonly string[], dx: number, dy: number) {
  const ids = new Set(cardIds);
  const now = Date.now();
  store.replaceCards(
    store.board.cards.map((c) => {
      const a = c.gen?.compose?.anchor;
      if (!ids.has(c.id) || !a || !c.gen?.compose) return c;
      return { ...c, gen: { ...c.gen, compose: { ...c.gen.compose, anchor: { ...a, x: a.x + dx, y: a.y + dy } } }, updatedAt: now };
    }),
  );
}

function KpFrame({ fkey, f, cls, present }: { fkey: string; f: { box: Box; points: string[]; cards: QuestionCard[] }; cls: string; present: boolean }) {
  const drag = useRef<{ pointerId: number; rect: DOMRect; start: { x: number; y: number }; dx: number; dy: number } | null>(null);
  const box = frameBox(fkey, f.box);
  const worldAt = (e: { clientX: number; clientY: number }, rect: DOMRect) =>
    screenToWorld(store.board.viewport, { x: e.clientX - rect.left, y: e.clientY - rect.top });
  const end = (commit: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    live.setCard(kpFrameLiveId(fkey), null);
    if (commit && (Math.abs(d.dx) > 0.5 || Math.abs(d.dy) > 0.5)) commitFrameMove(f.cards.map((c) => c.id), d.dx, d.dy);
    live.flushNow();
  };
  return (
    <div
      className={`prov-kp-frame ${cls} ${drag.current ? 'is-dragging' : ''}`}
      style={{ left: box.x, top: box.y, width: box.w, minHeight: box.h }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if ((e.target as HTMLElement).closest('button, input, a')) return;
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (drag.current) return;
        const layer = e.currentTarget.closest('.card-layer') ?? e.currentTarget.offsetParent ?? e.currentTarget;
        const rect = (layer as HTMLElement).getBoundingClientRect();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { pointerId: e.pointerId, rect, start: worldAt(e, rect), dx: 0, dy: 0 };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.pointerId !== e.pointerId) return;
        const w = worldAt(e, d.rect);
        d.dx = w.x - d.start.x;
        d.dy = w.y - d.start.y;
        live.setCard(kpFrameLiveId(fkey), { dx: d.dx, dy: d.dy });
      }}
      onPointerUp={(e) => {
        if (drag.current?.pointerId === e.pointerId) end(true);
      }}
      onPointerCancel={(e) => {
        if (drag.current?.pointerId === e.pointerId) end(false);
      }}
      title={`这些题按知识点出题（没有板书原题）：${f.points.join('、')}。拖动可移动`}
    >
      <div className="prov-kp-title">知识点 · {f.cards.length} 题</div>
      <KpChips
        points={f.points}
        max={8}
        budget={999}
        size={present ? 'md' : 'sm'}
        onPick={present ? undefined : (p) => ui.openCompose({ points: [p] })}
      />
    </div>
  );
}

export function ProvenanceLayer({ cards, elements, zoom, present, letters, hot, onHoverSource }: Props) {
  const groups = useAnchors(cards, elements);
  const frames = useKpFrames(cards);
  const byId = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const elById = useMemo(() => new Map(elements.map((e) => [e.id, e])), [elements]);
  /** 综合题引用的原题（来源键）→ 锚框；已作为题卡来源的直接复用 */
  const keyBox = (key: string): Box | null => {
    const g = groups.get(key);
    if (g) return g.box;
    const els = key.split('|').map((id) => elById.get(id)).filter((e): e is BoardElement => !!e);
    if (!els.length) return null;
    const b = liveElementsBBox(els, live.moving, live.overrides);
    return isEmptyBBox(b) ? null : anchorBox(b);
  };
  const k = 1 / Math.max(0.05, zoom);
  const sw = (present ? 3 : 2) * k;
  const arrow = (present ? 12 : 9) * k;
  const dimmed = !!hot;
  const cls = (isHot: boolean) => (isHot ? 'is-hot' : dimmed ? 'is-dim' : '');

  return (
    <>
      <svg className="prov-layer" width="1" height="1" aria-hidden="true">
        {elements.map((el) => {
          if (el.kind !== 'creation' || !el.sourceCardId) return null;
          const card = byId.get(el.sourceCardId);
          if (!card) return null;
          const a = boxOf(card);
          const b = toBox(liveElementsBBox([el], live.moving, live.overrides));
          // 左右排列从两侧连，上下排列改用上下边，避免曲线穿过课件。
          const horizontal = a.x + a.w <= b.x || b.x + b.w <= a.x;
          if (!horizontal && a.y < b.y + b.h && b.y < a.y + a.h) return null;
          const flip = (r: Box) => horizontal ? r : { x: r.y, y: r.x, w: r.h, h: r.w };
          const from = anchorPort(flip(a), flip(b));
          const to = anchorPort(flip(b), flip(a)).p;
          const line = linkPath(from.p, to, from.side, 0);
          return (
            <g key={el.id} className={`prov-link is-lesson ${cls(!!hot?.cards.has(card.id))}`}
              transform={horizontal ? undefined : 'matrix(0 1 1 0 0 0)'}>
              <path d={line.d} strokeWidth={sw * 1.3} strokeDasharray={`0 ${6 * k}`} />
              <circle cx={from.p.x} cy={from.p.y} r={4 * k} strokeWidth={sw} />
              <circle cx={to.x} cy={to.y} r={5 * k} strokeWidth={sw} />
              <circle cx={to.x} cy={to.y} r={2 * k} fill="currentColor" />
            </g>
          );
        })}
        {[...groups.entries()].map(([key, g]) => (
          <rect
            key={`a_${key}`}
            className={`prov-anchor ${cls(hot?.source === key)}`}
            x={g.box.x}
            y={g.box.y}
            width={g.box.w}
            height={g.box.h}
            rx={12 * k}
            strokeWidth={1.5 * k}
            strokeDasharray={`${6 * k} ${4 * k}`}
          />
        ))}
        {[...groups.values()].flatMap((g) =>
          g.roots.map((c) => {
            const t = boxOf(c);
            const { p, side } = anchorPort(g.box, t);
            const lp = linkPath(p, cardPort(t, side), side, arrow);
            const isHot = !!hot && hot.cards.has(c.id);
            return (
              <g key={`s_${c.id}`} className={`prov-link lvl-1 ${cls(isHot)}`}>
                <path d={lp.d} strokeWidth={sw} />
                <polygon points={lp.arrow} />
                <circle cx={p.x} cy={p.y} r={3.2 * k} className="prov-port" />
              </g>
            );
          }),
        )}
        {[...frames.entries()].flatMap(([key, f]) =>
          f.cards.map((c) => {
            const t = boxOf(c);
            const { p, side } = anchorPort(frameBox(key, f.box), t);
            const lp = linkPath(p, cardPort(t, side), side, arrow);
            const isHot = !!hot && hot.cards.has(c.id);
            return (
              <g key={`k_${key}_${c.id}`} className={`prov-link lvl-1 is-kp ${cls(isHot)}`}>
                <path d={lp.d} strokeWidth={sw} />
                <polygon points={lp.arrow} />
                <circle cx={p.x} cy={p.y} r={3.2 * k} className="prov-port" />
              </g>
            );
          }),
        )}
        {cards.map((c) => {
          // 父题（主父题 + 综合题的其他来源题）与综合题引用的原题：多个来源 → 先汇合再一条箭头进入题卡
          const parents = [c.parentId, ...(c.alsoFrom ?? [])].map((id) => (id ? byId.get(id) : undefined)).filter((x): x is QuestionCard => !!x);
          const srcKeys = c.gen?.mode === 'compose' ? (c.gen.compose?.sources ?? []).map((s) => s.sourceKey).filter((x): x is string => !!x) : [];
          const keyBoxes = srcKeys.map(keyBox).filter((b): b is Box => !!b);
          if (!parents.length && !keyBoxes.length) return null;
          const cb = boxOf(c);
          const isHot = !!hot && hot.cards.has(c.id) && parents.every((p) => hot.cards.has(p.id));
          const boxes = [...parents.map(boxOf), ...keyBoxes];
          if (boxes.length > 1) {
            const m = mergedLink(boxes, cb, arrow * 0.85)!;
            return (
              <g key={`t_${c.id}`} className={`prov-link lvl-2 is-merged ${cls(isHot)}`}>
                {m.feeders.map((d, i) => (
                  <path key={i} className="is-feeder" d={d} strokeWidth={sw * 0.7} strokeDasharray={`${7 * k} ${5 * k}`} />
                ))}
                <path d={m.trunk.d} strokeWidth={sw * 0.9} />
                <circle cx={m.merge.x} cy={m.merge.y} r={3 * k} className="prov-port" />
                <polygon points={m.trunk.arrow} />
              </g>
            );
          }
          if (!parents.length) {
            const { p, side } = anchorPort(keyBoxes[0], cb);
            const lp = linkPath(p, cardPort(cb, side), side, arrow);
            return (
              <g key={`t_${c.id}`} className={`prov-link lvl-1 ${cls(isHot)}`}>
                <path d={lp.d} strokeWidth={sw} />
                <polygon points={lp.arrow} />
              </g>
            );
          }
          const pb = boxes[0];
          const right = cb.x + cb.w / 2 >= pb.x + pb.w / 2;
          const side = right ? 'right' : 'left';
          const from = { x: right ? pb.x + pb.w : pb.x, y: pb.y + 24 };
          const lp = linkPath(from, cardPort(cb, side), side, arrow * 0.85);
          return (
            <g key={`t_${c.id}`} className={`prov-link lvl-2 ${cls(isHot)}`}>
              <path d={lp.d} strokeWidth={sw * 0.8} strokeDasharray={`${7 * k} ${5 * k}`} />
              <polygon points={lp.arrow} />
            </g>
          );
        })}
      </svg>
      {[...frames.entries()].map(([key, f]) => {
        const isHot = !!hot && f.cards.some((c) => hot.cards.has(c.id));
        return <KpFrame key={`kf_${key}`} fkey={key} f={f} cls={cls(isHot)} present={present} />;
      })}
      {[...groups.entries()].map(([key, g]) => {
        const fig = findSourceFigure(elements, g.ids);
        const menu = (x: number, y: number) =>
          openContextMenu({
            x,
            y,
            label: '原题',
            entries: [
              { kind: 'item', id: 'select', label: '选中这段原题', hint: '选中后可再次出题或手绘转图' },
              { kind: 'item', id: 'figure', label: fig ? '重新为原题配图…' : 'AI 为原题配图…', icon: 'image' },
              { kind: 'item', id: 'synth', label: '以这段原题出综合题…', icon: 'spark', hint: '可再加题卡或知识点，融合成新题' },
              ...(fig
                ? ([
                    { kind: 'item', id: 'adjust', label: '调整原题配图…' },
                    { kind: 'item', id: 'remove', label: '移除原题配图', icon: 'trash', danger: true },
                  ] as const)
                : []),
            ],
            onSelect: (id) => {
              if (id === 'select') store.setSelection(g.ids.filter((x) => store.getElement(x)));
              else if (id === 'figure') ui.openStudio({ mode: 'source', sourceIds: g.ids, ...(fig ? { existingId: fig.id } : {}) });
              else if (id === 'adjust' && fig) ui.openStudio({ mode: 'source', sourceIds: g.ids, existingId: fig.id });
              else if (id === 'remove' && fig) store.commitRemove([fig.id]);
              else if (id === 'synth') ui.openCompose({ sourceKeys: [key], synthesis: true });
            },
          });
        return (
          <div
            key={`l_${key}`}
            className={`src-tag-wrap ${cls(hot?.source === key)} ${present ? 'is-present' : ''}`}
            style={{ left: g.box.x, top: g.box.y, transform: `translateY(-100%) scale(${k})`, transformOrigin: 'left bottom' }}
            onPointerEnter={() => onHoverSource(key)}
            onPointerLeave={() => onHoverSource(null)}
            onPointerDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              menu(e.clientX, e.clientY);
            }}
          >
            <button className={`src-tag ${cls(hot?.source === key)} ${present ? 'is-present' : ''}`} title="这些题出自这段板书。点击选中它（可再次出题）；右键更多" onClick={() => store.setSelection(g.ids.filter((id) => store.getElement(id)))}>
              <span className="src-tag-letter">{letters.get(key) ?? '·'}</span>
              原题 · {g.roots.length} 题
            </button>
            {!present && (
              <button
                className={`src-tag src-fig-btn ${fig ? 'has-fig' : ''}`}
                title={fig ? '原题已有配图：调整或重新生成' : 'AI 为原题配图（按识别确认的题干画规范的图，放在原题旁边）'}
                onClick={() => ui.openStudio({ mode: 'source', sourceIds: g.ids, ...(fig ? { existingId: fig.id } : {}) })}
              >
                <Icon name="image" size={13} /> {fig ? '配图 ✓' : '配图'}
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}
