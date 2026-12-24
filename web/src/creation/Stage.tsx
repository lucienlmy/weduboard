import { CORNERS, type Corner } from '../board/geometry';
import { live } from '../board/live';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useStore } from '../board/useStore';
import { store } from '../board/store';
import { worldToScreen } from '../board/camera';
import type { CreationEl } from '../board/types';
import { isProjectorMode } from '../harness/desktopBridge';
import { coverLayout } from './cover';
import { getJson } from '../persistence/api';
import { loadVersion, message, openStudio, root, type Summary, type Version } from './api';
import { Frame, validState, type Linear } from './Frame';

type Active = { board: string; id: string; version: string; full: boolean; ink: boolean; state?: Linear };
type Controls = {
  onLayer: (id: string, ready: boolean) => void;
  onInk: () => void;
  onDrag: (event: PointerEvent, id: string, onTap?: () => void, corner?: Corner) => void;
  present: boolean;
};

export function Stage({
  onTitles,
  onLayer,
  onInk,
  hand,
  onDrag,
  present,
}: Controls & {
  onTitles: (titles: Map<string, string>) => void;
  hand: boolean;
}) {
  useSyncExternalStore(live.subscribe, live.getVersion);
  const vp = useStore((s) => s.board.viewport);
  const elements = useStore((s) => s.board.elements);
  const board = useStore((s) => s.board.id);
  const selection = useStore((s) => s.selection);
  const selected =
    selection.size === 1 ? elements.find((e) => e.kind === 'creation' && selection.has(e.id)) : undefined;
  const projector = isProjectorMode();
  // 旧白板只存了版本号，读取已有标题，不改动白板或撤销记录。
  const legacy = useMemo(() => elements.some((e) => e.kind === 'creation' && !e.title), [elements]);
  const [titles, setTitles] = useState(new Map<string, string>());
  useEffect(() => {
    if (!legacy) return;
    let disposed = false;
    getJson<Summary[]>(root)
      .then((rows) => {
        if (disposed) return;
        const map = new Map(rows.map((row) => [row.id, row.title]));
        setTitles(map);
        onTitles(map);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [legacy, board, onTitles]);
  const [opened, setOpened] = useState<Active[]>([]);
  const [size, resize] = useState([innerWidth, innerHeight]);
  const channel = useRef<BroadcastChannel | null>(null);
  const current = useRef(opened);
  current.current = opened;
  const focused = useRef('');
  const byId = useMemo(
    () => new Map(elements.filter((e): e is CreationEl => e.kind === 'creation').map((e) => [e.id, e])),
    [elements],
  );
  const ids = new Set(opened.map((item) => item.id));
  const full = opened.find((item) => item.full);
  const close = (id: string) => setOpened((items) => items.filter((item) => item.id !== id));
  const patch = (id: string, changes: Partial<Active>) => {
    setOpened((items) =>
      items.map((item) =>
        item.id === id ? { ...item, ...changes } : changes.full && item.full ? { ...item, full: false } : item,
      ),
    );
  };
  function screenBox(item: CreationEl) {
    const override = live.overrides.get(item.id);
    const rect = override?.kind === 'creation' ? override : item;
    const delta = live.moving?.ids.has(item.id) ? live.moving : null;
    const pos = worldToScreen(vp, { x: rect.x + (delta?.dx ?? 0), y: rect.y + (delta?.dy ?? 0) });
    return { ...pos, w: rect.w * vp.zoom, h: rect.h * vp.zoom };
  }
  useEffect(() => {
    const update = () => resize([innerWidth, innerHeight]);
    const key = (e: KeyboardEvent) => {
      if (projector || e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      const items = current.current;
      const target =
        items.find((item) => item.full) ?? items.find((item) => item.id === focused.current) ?? items.at(-1);
      if (!target) return;
      e.stopImmediatePropagation();
      close(target.id);
    };
    window.addEventListener('resize', update);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('keydown', key, true);
    };
  }, []);
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel('weduboard:lesson');
    channel.current = ch;
    ch.onmessage = ({ data }) => {
      if (!projector && data?.request) ch.postMessage({ active: current.current });
      if (projector && Array.isArray(data?.active)) setOpened(data.active);
    };
    if (projector) ch.postMessage({ request: true });
    return () => {
      ch.close();
      channel.current = null;
    };
  }, [projector]);
  useEffect(() => {
    if (!projector) channel.current?.postMessage({ active: opened });
  }, [opened, projector]);
  useEffect(() => {
    if (projector) return;
    setOpened((items) => {
      const kept = items.filter((item) => item.board === board && byId.get(item.id)?.versionId === item.version);
      return kept.length === items.length ? items : kept;
    });
  }, [board, byId, projector]);
  useEffect(() => {
    if (!projector) setOpened([]);
  }, [present, projector]);
  return (
    <>
      {!projector &&
        !present &&
        !full &&
        selected?.kind === 'creation' &&
        !ids.has(selected.id) &&
        (() => {
          const pos = screenBox(selected);
          if (pos.x + pos.w < 0 || pos.y + pos.h < 0 || pos.x > size[0] || pos.y > size[1]) return null;
          return (
            <button
              className="lesson-grip lesson-edit"
              style={{ left: Math.max(58, Math.min(size[0] - 58, pos.x + pos.w / 2)), top: Math.max(66, pos.y - 42) }}
              onClick={() => openStudio('', selected.versionId, selected.id)}
            >
              编辑课件
            </button>
          );
        })()}
      {!projector &&
        !full &&
        elements.map((e) => {
          if (e.kind !== 'creation' || ids.has(e.id) || e.w <= 0 || e.h <= 0) return null;
          const pos = screenBox(e);
          const play = coverLayout(pos.w, pos.h);
          const title = e.title || titles.get(e.versionId);
          const activate = () => {
            store.setSelection([]);
            focused.current = e.id;
            setOpened((items) =>
              items.some((item) => item.id === e.id)
                ? items
                : [...items, { id: e.id, board, version: e.versionId, full: false, ink: false }],
            );
          };
          if (pos.x + pos.w < 0 || pos.y + pos.h < 0 || pos.x > size[0] || pos.y > size[1]) return null;
          return (
            <button
              key={e.id}
              data-lesson={e.id}
              className="lesson-launch"
              aria-label="开始互动"
              title={title || '向课堂展示此课件'}
              style={{
                left: pos.x + play.x,
                top: pos.y + play.y,
                width: Math.max(25, play.radius * 2),
              }}
              onPointerDown={hand ? (event) => onDrag(event.nativeEvent, e.id, activate) : undefined}
              onClick={activate}
            >
              ▶
            </button>
          );
        })}
      {opened.map((item) => {
        const el = byId.get(item.id);
        if (!el || board !== item.board || el.versionId !== item.version) return null;
        return (
          <Lesson
            key={item.id}
            a={item}
            el={el}
            box={screenBox(el)}
            size={size}
            projector={projector}
            covered={!!full && !item.full}
            present={present}
            onInk={onInk}
            onLayer={onLayer}
            onDrag={onDrag}
            focus={() => {
              focused.current = item.id;
            }}
            close={() => close(item.id)}
            patch={(changes) => patch(item.id, changes)}
          />
        );
      })}
    </>
  );
}

function Lesson({
  a,
  el,
  box,
  size,
  projector,
  covered,
  present,
  onLayer,
  onInk,
  onDrag,
  focus,
  close,
  patch,
}: Controls & {
  a: Active;
  el: CreationEl;
  box: { x: number; y: number; w: number; h: number };
  size: number[];
  projector: boolean;
  covered: boolean;
  focus: () => void;
  close: () => void;
  patch: (changes: Partial<Active>) => void;
}) {
  const [lesson, loaded] = useState<Version>();
  const [error, fail] = useState('');
  const { x, y, w, h } = box;
  const outside = !a.full && (x + w < 0 || y + h < 0 || x > size[0] || y > size[1]);
  useEffect(() => {
    loaded(undefined);
    fail('');
    let alive = true;
    loadVersion(el.versionId)
      .then((v) => {
        if (alive) loaded(v);
      })
      .catch((e) => {
        if (alive) fail(message(e));
      });
    return () => {
      alive = false;
    };
  }, [el.versionId]);
  const ready = lesson?.id === el.versionId;
  useEffect(() => {
    if (!ready) return;
    onLayer(el.id, true);
    return () => onLayer(el.id, false);
  }, [ready, el.id, onLayer]);

  // 课件离开视口或被全屏遮盖时保留 iframe，回到白板后沿用原来的交互状态。
  const visible = !covered && !outside;
  const toolbarWidth = Math.min(332, Math.max(258, w), size[0] - 16);
  const left = Math.max(8, Math.min(size[0] - toolbarWidth - 8, x + (w - toolbarWidth) / 2));
  const top = y >= 116 ? y - 50 : y + h + 52 <= size[1] ? Math.max(64, y + h + 8) : Math.max(68, y + 8);
  return (
    <div
      data-active-lesson={el.id}
      style={{ visibility: visible ? 'visible' : 'hidden' }}
      onPointerDownCapture={focus}
      onFocusCapture={focus}
    >
      <div
        className={'lesson-stage' + (a.full ? ' is-full' : '') + (a.ink ? ' is-ink' : '')}
        style={
          a.full
            ? {}
            : {
                left: x,
                top: y,
                width: w,
                height: h,
              }
        }
      >
        {ready && (
          <Frame
            key={lesson.id}
            html={lesson.html}
            exit={projector ? undefined : close}
            state={projector && a.state && validState(a.state) ? a.state : undefined}
            onState={(s) => {
              if (!projector && s.type === 'linear') patch({ state: s });
            }}
          />
        )}
      </div>
      {!projector &&
        !a.full &&
        CORNERS.map((corner) => (
          <button
            key={corner}
            className="lesson-corner"
            data-corner={corner}
            aria-label={'缩放课件' + { nw: '左上角', ne: '右上角', sw: '左下角', se: '右下角' }[corner]}
            title="拖动缩放课件"
            style={{
              left: x + (corner[1] === 'e' ? w : 0),
              top: y + (corner[0] === 's' ? h : 0),
              cursor: corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize',
            }}
            onPointerDown={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              onDrag(event.nativeEvent, el.id, undefined, corner);
            }}
          />
        ))}
      {!projector && visible && (
        <div
          className={'lesson-tools' + (a.full ? ' is-full' : toolbarWidth < 320 ? ' compact' : '')}
          role="group"
          aria-label={lesson?.title || el.title || '互动课件'}
          style={a.full ? undefined : { left, top, width: toolbarWidth }}
        >
          {!a.full && (
            <button
              type="button"
              className="lesson-grip"
              aria-label="移动互动演示"
              title="按住拖动课件"
              onPointerDown={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onDrag(event.nativeEvent, el.id);
              }}
            >
              <svg width="13" height="16" viewBox="0 0 13 16" fill="currentColor" aria-hidden="true">
                {[3, 8, 13].map((cy) => (
                  <g key={cy}>
                    <circle cx="4" cy={cy} r="1.4" />
                    <circle cx="9" cy={cy} r="1.4" />
                  </g>
                ))}
              </svg>
              <span>拖动</span>
            </button>
          )}
          {error ? (
            <span role="alert">{error}</span>
          ) : !ready ? (
            '正在打开…'
          ) : (
            <>
              {!a.full && (
                <button
                  onClick={() => {
                    if (!a.ink) onInk();
                    patch({ ink: !a.ink });
                  }}
                >
                  {a.ink ? '继续互动' : '批注'}
                </button>
              )}
              <button onClick={() => patch({ ink: false, full: !a.full })}>{a.full ? '还原' : '全屏'}</button>
              {!present && (
                <button
                  onClick={() => {
                    close();
                    openStudio('', el.versionId, el.id);
                  }}
                >
                  编辑课件
                </button>
              )}
              {lesson.mode !== 'linear' && !a.state && (
                <small title="副屏独立播放" aria-label="副屏独立播放">
                  副屏
                </small>
              )}
            </>
          )}
          <button onClick={close}>退出互动</button>
        </div>
      )}
    </div>
  );
}
