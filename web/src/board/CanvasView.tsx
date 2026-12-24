import { Stage } from '../creation/Stage';
import { useEffect, useRef, useCallback } from 'react';
import { store } from './store';
import { HANDLE_SIZE_PX, Interaction, type InteractionOptions } from './interaction';
import { visibleWorld } from './camera';
import { drawElement, drawElements, drawHighlights } from './render';
import { CORNERS, cornerPoint, elementsBBox, isEmptyBBox } from './geometry';
import { assetsVersion, pruneAssets, subscribeAssets } from '../images/assets';
import { assetIdsOf } from '../images/imageFormat';
import { live } from './live';
import type { TextEl, Vec } from './types';

/** 后备缓冲像素上限（约 4096×4096），防止 4K 一体机上画布过大导致卡顿。 */
const MAX_BACKING_PIXELS = 16_777_216;
const ACCENT = '#2b59c3';

interface Props {
  onInk: () => void;
  present: boolean;
  options: InteractionOptions;
  onPenDetected: () => void;
  /** 右键 / 触屏长按：屏幕坐标、命中的元素 id、画布矩形 */
  onCanvasMenu?: (x: number, y: number, hitId: string | null, rect: DOMRect) => void;
  onTextRequest: (world: Vec, existing?: TextEl) => void;
  interactionRef: React.MutableRefObject<Interaction | null>;
}

export function CanvasView({ onInk, present, options, onPenDetected, onTextRequest, interactionRef, onCanvasMenu }: Props) {
  const titles = useRef(new Map<string, string>());
  const active = useRef(new Set<string>());
  const redraw = useRef<() => void>(()=>{});
  const setTitles = useCallback((map: Map<string, string>) => {
    titles.current = map;
    redraw.current();
  }, []);
  const setLayer = useCallback((id: string, ready: boolean) => {
    const ids = new Set(active.current);
    if (ready) ids.add(id);
    else ids.delete(id);
    active.current = ids;
    redraw.current();
  }, []);
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const cbRef = useRef({ onPenDetected, onTextRequest, onCanvasMenu });
  cbRef.current = { onPenDetected, onTextRequest, onCanvasMenu };
  const optsRef = useRef(options);
  optsRef.current = options;

  useEffect(() => {
    const canvas = canvasRef.current!;
    const wrap = wrapRef.current!;
    const ctx = canvas.getContext('2d')!;
    const staticLayer = document.createElement('canvas');
    const sctx = staticLayer.getContext('2d')!;
    let cssW = 1;
    let cssH = 1;
    let dpr = 1;
    let raf = 0;
    let staticKey: unknown[] = [];

    const requestRender = () => {
      if (!raf) raf = requestAnimationFrame(render);
    };

    redraw.current = requestRender;
    const it = new Interaction(store, {
      requestRender,
      onPenDetected: () => cbRef.current.onPenDetected(),
      onTextRequest: (w, ex) => cbRef.current.onTextRequest(w, ex),
      onCursor: (c) => {
        canvas.style.cursor = c;
      },
    });
    it.setOptions(optsRef.current);
    it.attach(canvas);
    interactionRef.current = it;

    const resize = () => {
      const r = wrap.getBoundingClientRect();
      cssW = Math.max(1, r.width);
      cssH = Math.max(1, r.height);
      dpr = window.devicePixelRatio || 1;
      if (cssW * cssH * dpr * dpr > MAX_BACKING_PIXELS) dpr = Math.sqrt(MAX_BACKING_PIXELS / (cssW * cssH));
      const pw = Math.round(cssW * dpr);
      const ph = Math.round(cssH * dpr);
      canvas.width = pw;
      canvas.height = ph;
      staticLayer.width = pw;
      staticLayer.height = ph;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      staticKey = [];
      it.invalidateRect();
      requestRender();
    };

    function drawGrid(c: CanvasRenderingContext2D) {
      const vp = store.board.viewport;
      const step = 32 * vp.zoom;
      if (step < 14) return;
      c.fillStyle = 'rgba(30, 35, 45, 0.11)';
      const ox = (-vp.x * vp.zoom) % step;
      const oy = (-vp.y * vp.zoom) % step;
      const r = Math.min(1.4, Math.max(0.8, vp.zoom));
      for (let x = ox < 0 ? ox + step : ox; x < cssW; x += step)
        for (let y = oy < 0 ? oy + step : oy; y < cssH; y += step) c.fillRect(x - r / 2, y - r / 2, r, r);
    }

    function setWorld(c: CanvasRenderingContext2D) {
      const vp = store.board.viewport;
      const k = dpr * vp.zoom;
      c.setTransform(k, 0, 0, k, -vp.x * k, -vp.y * k);
    }

    function render() {
      raf = 0;
      const vp = store.board.viewport;
      const view = visibleWorld(vp, cssW, cssH);
      const els = store.board.elements;
      const drawOptions = { activeCreations: active.current, creationTitles: titles.current };
      const hidden = new Set<string>();
      if (it.erasing) for (const id of it.erasing) hidden.add(id);
      if (it.moving) for (const id of it.moving.ids) hidden.add(id);
      if (it.resizing) hidden.add(it.resizing.orig.id);

      // 静态层：已完成的笔迹，只在元素/视口/隐藏集/图片加载状态变化时重绘
      const key = [active.current, titles.current, els, vp, cssW, cssH, dpr, it.erasing?.size ?? -1, it.moving ? it.moving.ids : null, it.resizing?.orig ?? null, assetsVersion()];
      if (key.some((v, i) => v !== staticKey[i])) {
        staticKey = key;
        sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        sctx.fillStyle = '#fbfbfa';
        sctx.fillRect(0, 0, cssW, cssH);
        drawGrid(sctx);
        setWorld(sctx);
        drawElements(sctx, els, view, drawOptions, hidden);
      }

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      if (active.current.size) ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(staticLayer, 0, 0);
      setWorld(ctx);

      if (it.moving) {
        ctx.save();
        ctx.translate(it.moving.dx, it.moving.dy);
        for (const el of store.getElements(it.moving.ids)) drawElement(ctx, el, drawOptions);
        ctx.restore();
      }
      if (it.resizing) drawElement(ctx, it.resizing.el, drawOptions);
      if (it.currentStroke) drawElement(ctx, it.currentStroke, {}, true);
      if (it.currentShape) drawElement(ctx, it.currentShape);

      drawHighlights(ctx, store.highlights, vp.zoom);

      // 选区框
      if (store.selection.size) {
        const sel = store.getElements(store.selection).map((el) => (it.resizing && el.id === it.resizing.orig.id ? it.resizing.el : el));
        const b = elementsBBox(sel);
        if (!isEmptyBBox(b)) {
          const dx = it.moving?.dx ?? 0;
          const dy = it.moving?.dy ?? 0;
          const pad = 6 / vp.zoom;
          ctx.save();
          ctx.strokeStyle = ACCENT;
          ctx.lineWidth = 1.5 / vp.zoom;
          ctx.setLineDash([5 / vp.zoom, 4 / vp.zoom]);
          ctx.strokeRect(b.minX - pad + dx, b.minY - pad + dy, b.maxX - b.minX + pad * 2, b.maxY - b.minY + pad * 2);
          ctx.restore();
        }
        // 单选插图：四角等比缩放手柄
        const img = it.resizing?.el ?? (!it.moving ? it.selectedImage() : null);
        const t = optsRef.current.tool;
        if (img && (t === 'select' || t === 'lasso') && !optsRef.current.readOnly) {
          const hs = HANDLE_SIZE_PX / vp.zoom;
          ctx.save();
          ctx.fillStyle = '#ffffff';
          ctx.strokeStyle = ACCENT;
          ctx.lineWidth = 1.5 / vp.zoom;
          for (const c of CORNERS) {
            const q = cornerPoint(img, c);
            ctx.fillRect(q.x - hs / 2, q.y - hs / 2, hs, hs);
            ctx.strokeRect(q.x - hs / 2, q.y - hs / 2, hs, hs);
          }
          ctx.restore();
        }
      }
      if (it.lasso && it.lasso.length > 1) {
        ctx.save();
        ctx.strokeStyle = ACCENT;
        ctx.fillStyle = 'rgba(43, 89, 195, 0.06)';
        ctx.lineWidth = 1.5 / vp.zoom;
        ctx.setLineDash([5 / vp.zoom, 4 / vp.zoom]);
        ctx.beginPath();
        ctx.moveTo(it.lasso[0].x, it.lasso[0].y);
        for (const p of it.lasso) ctx.lineTo(p.x, p.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
      if (it.marquee) {
        const { a, b } = it.marquee;
        ctx.save();
        ctx.strokeStyle = ACCENT;
        ctx.fillStyle = 'rgba(43, 89, 195, 0.06)';
        ctx.lineWidth = 1.5 / vp.zoom;
        ctx.setLineDash([5 / vp.zoom, 4 / vp.zoom]);
        ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        ctx.strokeRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        ctx.restore();
      }
      if (it.eraserAt && optsRef.current.tool === 'eraser') {
        ctx.save();
        ctx.strokeStyle = 'rgba(30,30,30,0.55)';
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.lineWidth = 1 / vp.zoom;
        ctx.beginPath();
        ctx.arc(it.eraserAt.x, it.eraserAt.y, 10 / vp.zoom, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    }

    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    resize();
    // DPR 变化（拖到另一块屏幕、浏览器缩放）
    let mq: MediaQueryList | null = null;
    const watchDpr = () => {
      mq?.removeEventListener('change', onDpr);
      mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener('change', onDpr);
    };
    const onDpr = () => {
      resize();
      watchDpr();
    };
    watchDpr();
    const onScroll = () => it.invalidateRect();
    window.addEventListener('scroll', onScroll, true);

    const unsub = store.subscribe((k) => {
      if (k === 'load') {
        // 换板：中断进行中的拖动，释放不再引用的解码图片（撤销历史已随换板清空）
        it.cancelActive();
        live.reset();
        pruneAssets(assetIdsOf(store.board.elements));
      }
      requestRender();
    });
    const unsubAssets = subscribeAssets(requestRender);
    canvas.addEventListener('pointerdown', it.pointerDown);
    canvas.addEventListener('pointermove', it.pointerMove);
    canvas.addEventListener('pointerup', it.pointerUp);
    canvas.addEventListener('pointercancel', it.pointerCancel);
    canvas.addEventListener('pointerleave', it.pointerLeave);
    canvas.addEventListener('wheel', it.wheel, { passive: false });
    // 右键菜单：鼠标右键 / 笔的侧键；触屏长按见下（只在不会落笔的情况下触发，避免和书写冲突）
    let lastLong = 0;
    const openMenu = (x: number, y: number) => cbRef.current.onCanvasMenu?.(x, y, it.elementAt(x, y), canvas.getBoundingClientRect());
    const noCtx = (e: MouseEvent) => {
      e.preventDefault();
      if (Date.now() - lastLong < 900) return;
      openMenu(e.clientX, e.clientY);
    };
    canvas.addEventListener('contextmenu', noCtx);
    let lp: { id: number; x: number; y: number; timer: number } | null = null;
    const touches = new Set<number>();
    const lpClear = () => {
      if (lp) clearTimeout(lp.timer);
      lp = null;
    };
    const lpDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      touches.add(e.pointerId);
      lpClear();
      const o = optsRef.current;
      // 手指会写字时（画笔/图形工具且未开「仅笔书写」）不做长按，免得写一个点就弹菜单
      const fingerNavigates = o.penOnly || ['select', 'lasso', 'hand'].includes(o.tool);
      if (!fingerNavigates || touches.size > 1 || o.readOnly) return;
      const x = e.clientX;
      const y = e.clientY;
      lp = {
        id: e.pointerId,
        x,
        y,
        timer: window.setTimeout(() => {
          lp = null;
          lastLong = Date.now();
          it.cancelActive();
          openMenu(x, y);
        }, 520),
      };
    };
    const lpMove = (e: PointerEvent) => {
      if (lp && lp.id === e.pointerId && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 8) lpClear();
    };
    const lpUp = (e: PointerEvent) => {
      touches.delete(e.pointerId);
      if (lp && lp.id === e.pointerId) lpClear();
    };
    canvas.addEventListener('pointerdown', lpDown);
    canvas.addEventListener('pointermove', lpMove);
    canvas.addEventListener('pointerup', lpUp);
    canvas.addEventListener('pointercancel', lpUp);
    // iOS Safari：阻止双指手势触发页面缩放
    const noGesture = (e: Event) => e.preventDefault();
    document.addEventListener('gesturestart', noGesture);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      mq?.removeEventListener('change', onDpr);
      window.removeEventListener('scroll', onScroll, true);
      unsub();
      unsubAssets();
      canvas.removeEventListener('pointerdown', it.pointerDown);
      canvas.removeEventListener('pointermove', it.pointerMove);
      canvas.removeEventListener('pointerup', it.pointerUp);
      canvas.removeEventListener('pointercancel', it.pointerCancel);
      canvas.removeEventListener('pointerleave', it.pointerLeave);
      canvas.removeEventListener('wheel', it.wheel);
      canvas.removeEventListener('contextmenu', noCtx);
      canvas.removeEventListener('pointerdown', lpDown);
      canvas.removeEventListener('pointermove', lpMove);
      canvas.removeEventListener('pointerup', lpUp);
      canvas.removeEventListener('pointercancel', lpUp);
      lpClear();
      document.removeEventListener('gesturestart', noGesture);
      interactionRef.current = null;
    };
  }, [interactionRef]);

  useEffect(() => {
    interactionRef.current?.setOptions(options);
  }, [options, interactionRef]);

  return (
    <div ref={wrapRef} className="canvas-wrap">
      <canvas ref={canvasRef} className="board-canvas" onDoubleClick={e=>{
        const id=interactionRef.current?.elementAt(e.clientX,e.clientY);
        if (id && store.getElement(id)?.kind==='creation') wrapRef.current?.querySelector<HTMLButtonElement>(`[data-lesson="${CSS.escape(id)}"]`)?.click();
      }}/>
      <Stage onTitles={setTitles} onLayer={setLayer} onInk={onInk} present={present} hand={options.tool === 'hand'}
        onDrag={(event, id, onTap, corner) => interactionRef.current?.beginCreationDrag(event, id, onTap, corner)} />
    </div>
  );
}
