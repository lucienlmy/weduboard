// 指针交互控制器：把 Pointer Events 翻译为画布操作。
// - 书写时 setPointerCapture，拖出画布不丢点
// - 检测到触控笔后（或开启「仅笔书写」），手指只用于平移/缩放；笔落下时忽略同时发生的触摸书写
// - 所有落盘的坐标都是世界坐标
import { panBy, screenToWorld, zoomAt } from './camera';
import {
  CORNERS,
  type Corner,
  bboxContainsPoint,
  cornerPoint,
  elementInPolygon,
  elementsBBox,
  expandBBox,
  hitTestElement,
  isEmptyBBox,
  resizeImageFromCorner,
  translateElement,
} from './geometry';
import { live } from './live';
import type { BoardStore } from './store';
import type { BoardElement, ResizableEl, ShapeEl, StrokeEl, TextEl, Tool, Vec } from './types';

/** 插图缩放手柄的触发半径（屏幕像素） */
export const HANDLE_HIT_PX = 12;
/** 手柄绘制边长（屏幕像素） */
export const HANDLE_SIZE_PX = 10;
import { uid } from '../lib/id';

export interface InteractionOptions {
  tool: Tool;
  color: string;
  size: number;
  penOnly: boolean;
  /** 投屏等只读场景下仍可书写；此项为 true 时禁止一切编辑 */
  readOnly: boolean;
}

export interface InteractionCallbacks {
  requestRender: () => void;
  onPenDetected: () => void;
  onTextRequest: (world: Vec, existing?: TextEl) => void;
  onCursor: (cursor: string) => void;
}

interface PtrInfo {
  x: number;
  y: number;
  type: string;
}

export class Interaction {
  // ---- 临时状态（渲染器读取）----
  currentStroke: StrokeEl | null = null;
  currentShape: ShapeEl | null = null;
  lasso: Vec[] | null = null;
  marquee: { a: Vec; b: Vec } | null = null;
  moving: { ids: Set<string>; start: Vec; dx: number; dy: number; onTap?: () => void; lesson?: boolean } | null = null;
  /** 正在等比缩放的插图：orig 为按下时的元素，el 为当前预览 */
  resizing: { orig: ResizableEl; corner: Corner; el: ResizableEl; offset?: Vec } | null = null;
  erasing: Set<string> | null = null;
  /** 橡皮光标（世界坐标），null 表示不显示 */
  eraserAt: Vec | null = null;

  private opts: InteractionOptions = { tool: 'pen', color: '#1d1d1f', size: 4, penOnly: false, readOnly: false };
  private canvas: HTMLCanvasElement | null = null;
  private rect: DOMRect | null = null;
  private pointers = new Map<number, PtrInfo>();
  private navTouches = new Set<number>();
  private drawPointerId: number | null = null;
  private drawPointerType = '';
  private penDown = false;
  private penSeen = false;
  private spaceDown = false;
  private panPointer: { id: number; last: Vec } | null = null;
  private pinch: { startDist: number; startZoom: number; anchorWorld: Vec } | null = null;
  private lastClick: { t: number; x: number; y: number } | null = null;
  private hoverCursor: string | null = null;
  private store: BoardStore;
  private cb: InteractionCallbacks;

  constructor(store: BoardStore, cb: InteractionCallbacks) {
    this.store = store;
    this.cb = cb;
  }

  setOptions(o: Partial<InteractionOptions>) {
    const prevTool = this.opts.tool;
    this.opts = { ...this.opts, ...o };
    if (o.tool && o.tool !== prevTool) {
      this.cancelActive();
      this.hoverCursor = null;
      this.eraserAt = null;
      if (o.tool !== 'select' && o.tool !== 'lasso') this.store.setSelection([]);
      this.cb.requestRender();
    }
    this.updateCursor();
  }

  setSpace(down: boolean) {
    if (this.spaceDown === down) return;
    this.spaceDown = down;
    this.updateCursor();
  }

  attach(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.rect = canvas.getBoundingClientRect();
    this.updateCursor();
  }

  invalidateRect() {
    if (this.canvas) this.rect = this.canvas.getBoundingClientRect();
  }

  private updateCursor() {
    const t = this.opts.tool;
    let c = 'crosshair';
    if (this.spaceDown || t === 'hand') c = this.panPointer ? 'grabbing' : 'grab';
    else if (t === 'select') c = 'default';
    else if (t === 'text') c = 'text';
    else if (t === 'eraser') c = 'none';
    this.cb.onCursor(c);
  }

  private screenPt(e: PointerEvent | WheelEvent | { clientX: number; clientY: number }): Vec {
    const r = this.rect ?? this.canvas!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private worldPt(e: { clientX: number; clientY: number }): Vec {
    return screenToWorld(this.store.board.viewport, this.screenPt(e));
  }

  /** 中断进行中的操作（不提交） */
  cancelActive() {
    if (this.drawPointerId !== null && this.canvas?.hasPointerCapture(this.drawPointerId)) {
      try {
        this.canvas.releasePointerCapture(this.drawPointerId);
      } catch {
        /* ignore */
      }
    }
    this.drawPointerId = null;
    this.canvas?.classList.remove('lesson-dragging');
    this.currentStroke = null;
    this.currentShape = null;
    this.lasso = null;
    this.marquee = null;
    this.moving = null;
    this.resizing = null;
    this.erasing = null;
    live.setMoving(null);
    live.setOverride(null);
    this.cb.requestRender();
  }

  /** 当前唯一选中的插图（显示缩放手柄） */
  selectedImage(): ResizableEl | null {
    if (this.store.selection.size !== 1) return null;
    const [id] = this.store.selection;
    const el = this.store.getElement(id);
    return el && (el.kind === 'image' || el.kind === 'creation') ? el : null;
  }

  private handleAt(p: Vec): { el: ResizableEl; corner: Corner } | null {
    if (this.opts.tool !== 'select' && this.opts.tool !== 'lasso') return null;
    const el = this.selectedImage();
    if (!el) return null;
    const tol = HANDLE_HIT_PX / this.store.board.viewport.zoom;
    for (const c of CORNERS) {
      const q = cornerPoint(el, c);
      if (Math.abs(q.x - p.x) <= tol && Math.abs(q.y - p.y) <= tol) return { el, corner: c };
    }
    return null;
  }

  private touchIsNav(): boolean {
    return this.opts.penOnly || this.penSeen || this.penDown;
  }

  // 课件手柄、播放按钮和抓手工具共用已有拖动流程。指针离开手柄或经过 iframe 时仍交给画布。
  beginCreationDrag(e: PointerEvent, id: string, onTap?: () => void, corner?: Corner): boolean {
    const el = this.store.getElement(id);
    if (!this.canvas || this.opts.readOnly || e.button !== 0 || this.spaceDown ||
        this.drawPointerId !== null || this.panPointer || this.navTouches.size ||
        (e.pointerType === 'touch' && (!e.isPrimary || this.penDown)) ||
        el?.kind !== 'creation') return false;
    this.invalidateRect();
    const sp = this.screenPt(e);
    this.pointers.set(e.pointerId, { ...sp, type: e.pointerType });
    this.canvas.setPointerCapture(e.pointerId);
    this.drawPointerId = e.pointerId;
    this.drawPointerType = e.pointerType;
    // 首次移动可能直接进入另一份课件，按下时就暂停所有 iframe 的指针命中。
    this.canvas.classList.add('lesson-dragging');
    const start = this.worldPt(e);
    if (corner) {
      const point = cornerPoint(el, corner);
      this.resizing = { orig: el, el, corner, offset: { x: point.x - start.x, y: point.y - start.y } };
      this.cb.onCursor(corner === 'nw' || corner === 'se' ? 'nwse-resize' : 'nesw-resize');
    } else {
      this.moving = { ids: new Set([id]), start, dx: 0, dy: 0, onTap, lesson: true };
      this.cb.onCursor('grabbing');
    }
    e.preventDefault();
    return true;
  }

  // ======================= Pointer Events =======================
  pointerDown = (e: PointerEvent) => {
    if (!this.canvas) return;
    this.rect = this.canvas.getBoundingClientRect();
    const sp = this.screenPt(e);
    this.pointers.set(e.pointerId, { x: sp.x, y: sp.y, type: e.pointerType });

    if (e.pointerType === 'pen') {
      this.penDown = true;
      if (!this.penSeen) {
        this.penSeen = true;
        this.cb.onPenDetected();
      }
      // 手指正在画的笔画让位于触控笔（典型的掌压场景）
      if (this.drawPointerId !== null && this.drawPointerType === 'touch') this.cancelActive();
    }

    // 空格和中键仍可从课件封面上平移整块白板。
    if (this.opts.tool === 'hand' && e.button === 0 && !this.spaceDown) {
      const hit = this.hitTop(this.worldPt(e));
      if (hit?.kind === 'creation' && this.beginCreationDrag(e, hit.id)) return;
    }

    if (e.pointerType === 'touch') {
      const touchCount = [...this.pointers.values()].filter((p) => p.type === 'touch').length;
      if (this.touchIsNav() || touchCount >= 2 || this.navTouches.size > 0) {
        // 第二根手指到来：放弃刚开始的触摸书写，进入双指缩放
        if (this.drawPointerId !== null && this.drawPointerType === 'touch') this.cancelActive();
        for (const [id, p] of this.pointers) if (p.type === 'touch') this.navTouches.add(id);
        this.navTouches.add(e.pointerId);
        this.resetNavBaseline();
        e.preventDefault();
        return;
      }
    }

    // 鼠标中键、空格+拖动、抓手工具 → 平移
    if (
      (e.pointerType === 'mouse' && e.button === 1) ||
      ((this.spaceDown || this.opts.tool === 'hand') && e.button === 0)
    ) {
      this.panPointer = { id: e.pointerId, last: sp };
      this.canvas.setPointerCapture(e.pointerId);
      this.updateCursor();
      e.preventDefault();
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.drawPointerId !== null) return; // 已有一支笔在写
    if (this.opts.readOnly) return;

    e.preventDefault();
    this.drawPointerId = e.pointerId;
    this.drawPointerType = e.pointerType;
    this.canvas.setPointerCapture(e.pointerId);
    this.startTool(e);
  };

  pointerMove = (e: PointerEvent) => {
    if (!this.canvas) return;
    const sp = this.screenPt(e);
    const info = this.pointers.get(e.pointerId);
    if (info) {
      info.x = sp.x;
      info.y = sp.y;
    }

    if (this.navTouches.has(e.pointerId)) {
      this.navMove();
      return;
    }
    if (this.panPointer && this.panPointer.id === e.pointerId) {
      const dx = sp.x - this.panPointer.last.x;
      const dy = sp.y - this.panPointer.last.y;
      this.panPointer.last = sp;
      this.store.setViewport(panBy(this.store.board.viewport, dx, dy));
      return;
    }

    if (this.opts.tool === 'eraser' && (e.pointerType !== 'touch' || this.drawPointerId === e.pointerId)) {
      this.eraserAt = this.worldPt(e);
      this.cb.requestRender();
    }

    if (this.drawPointerId === null && e.pointerType === 'mouse' && !this.spaceDown && (this.opts.tool === 'select' || this.opts.tool === 'lasso')) {
      const h = this.handleAt(this.worldPt(e));
      const c = h ? (h.corner === 'nw' || h.corner === 'se' ? 'nwse-resize' : 'nesw-resize') : null;
      if (c !== this.hoverCursor) {
        this.hoverCursor = c;
        if (c) this.cb.onCursor(c);
        else this.updateCursor();
      }
    }

    if (this.drawPointerId !== e.pointerId) return;
    const events =
      typeof e.getCoalescedEvents === 'function' && this.currentStroke ? e.getCoalescedEvents() : [];
    this.moveTool(events.length ? events : [e]);
  };

  pointerUp = (e: PointerEvent) => {
    this.finishPointer(e, false);
  };

  pointerCancel = (e: PointerEvent) => {
    this.finishPointer(e, true);
  };

  pointerLeave = (e: PointerEvent) => {
    if (e.pointerType !== 'touch' && this.eraserAt && this.drawPointerId === null) {
      this.eraserAt = null;
      this.cb.requestRender();
    }
  };

  private finishPointer(e: PointerEvent, cancelled: boolean) {
    this.pointers.delete(e.pointerId);
    if (e.pointerType === 'pen') this.penDown = false;
    if (this.navTouches.delete(e.pointerId)) {
      this.resetNavBaseline();
      return;
    }
    if (this.panPointer && this.panPointer.id === e.pointerId) {
      this.panPointer = null;
      this.updateCursor();
      return;
    }
    if (this.drawPointerId !== e.pointerId) return;
    this.canvas?.classList.remove('lesson-dragging');
    try {
      if (this.canvas?.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (!cancelled && (this.moving?.lesson || this.resizing?.offset)) this.moveTool([e]);
    this.drawPointerId = null;
    this.endTool(e, cancelled);
  }

  // ---- 触摸导航（单指平移 / 双指缩放平移） ----
  private navPoints(): Vec[] {
    return [...this.navTouches].map((id) => this.pointers.get(id)).filter((p): p is PtrInfo => !!p);
  }

  private resetNavBaseline() {
    const pts = this.navPoints();
    const vp = this.store.board.viewport;
    if (pts.length === 0) {
      this.pinch = null;
      return;
    }
    const mid = pts.length >= 2 ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : pts[0];
    const dist = pts.length >= 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    this.pinch = { startDist: dist, startZoom: vp.zoom, anchorWorld: screenToWorld(vp, mid) };
  }

  private navMove() {
    const pts = this.navPoints();
    if (!this.pinch || pts.length === 0) return;
    const vp = this.store.board.viewport;
    const mid = pts.length >= 2 ? { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 } : pts[0];
    let zoom = vp.zoom;
    if (pts.length >= 2 && this.pinch.startDist > 10) {
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      zoom = this.pinch.startZoom * (dist / this.pinch.startDist);
    }
    // 让起始锚点（世界坐标）始终停在当前手指中点下方
    const z = zoomAt(vp, mid, zoom).zoom;
    this.store.setViewport({ zoom: z, x: this.pinch.anchorWorld.x - mid.x / z, y: this.pinch.anchorWorld.y - mid.y / z });
  }

  // ---- 滚轮：Ctrl/⌘+滚轮或触控板捏合缩放，普通滚轮平移 ----
  wheel = (e: WheelEvent) => {
    e.preventDefault();
    if (!this.canvas) return;
    this.rect = this.canvas.getBoundingClientRect();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    const vp = this.store.board.viewport;
    if (e.ctrlKey || e.metaKey) {
      const d = Math.max(-60, Math.min(60, e.deltaY * unit));
      this.store.setViewport(zoomAt(vp, this.screenPt(e), vp.zoom * Math.exp(-d * 0.01)));
    } else {
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX;
      const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY;
      this.store.setViewport(panBy(vp, -dx * unit, -dy * unit));
    }
  };

  // ======================= 工具逻辑 =======================
  private pressureOf(e: PointerEvent): number {
    if (e.pointerType === 'pen') return e.pressure > 0 ? e.pressure : 0.5;
    return 0.5;
  }

  /** 屏幕坐标处最上层的元素 id（右键菜单用）。 */
  elementAt(clientX: number, clientY: number): string | null {
    return this.hitTop(this.worldPt({ clientX, clientY }))?.id ?? null;
  }

  private hitTop(p: Vec, skipImages = false): BoardElement | null {
    const tol = 6 / this.store.board.viewport.zoom;
    const els = this.store.board.elements;
    for (let i = els.length - 1; i >= 0; i--) {
      if (skipImages && (els[i].kind === 'image' || els[i].kind === 'creation')) continue;
      if (hitTestElement(els[i], p, tol)) return els[i];
    }
    return null;
  }

  private startTool(e: PointerEvent) {
    const p = this.worldPt(e);
    const { tool, color, size } = this.opts;
    switch (tool) {
      case 'pen':
        this.currentStroke = {
          id: uid('s_'),
          kind: 'stroke',
          points: [[p.x, p.y, this.pressureOf(e)]],
          color,
          size,
          pressure: e.pointerType === 'pen',
          createdAt: Date.now(),
        };
        break;
      case 'eraser':
        this.erasing = new Set();
        this.eraserAt = p;
        this.eraseAt(p);
        break;
      case 'line':
      case 'arrow':
      case 'rect':
      case 'ellipse':
        this.currentShape = {
          id: uid('h_'),
          kind: tool,
          x1: p.x,
          y1: p.y,
          x2: p.x,
          y2: p.y,
          color,
          size: Math.max(2, size * 0.6),
          createdAt: Date.now(),
        };
        break;
      case 'select':
      case 'lasso': {
        const h = this.handleAt(p);
        if (h) {
          this.resizing = { orig: h.el, corner: h.corner, el: h.el };
          break;
        }
        const now = performance.now();
        // 套索从图片内部起笔时应开始圈选（圈图上写的字），而不是抓起整张图；拖图请用「选择」工具
        const hit = this.hitTop(p, tool === 'lasso');
        const dbl =
          this.lastClick && now - this.lastClick.t < 350 && Math.hypot(this.lastClick.x - p.x, this.lastClick.y - p.y) < 8 / this.store.board.viewport.zoom;
        this.lastClick = { t: now, x: p.x, y: p.y };
        if (dbl && hit?.kind === 'text') {
          this.drawPointerId = null;
          this.cb.onTextRequest({ x: hit.x, y: hit.y }, hit);
          return;
        }
        const sel = this.store.selection;
        const selBox = sel.size ? expandBBox(elementsBBox(this.store.getElements(sel)), 4 / this.store.board.viewport.zoom) : null;
        if (hit && !sel.has(hit.id)) {
          const next = e.shiftKey ? new Set([...sel, hit.id]) : new Set([hit.id]);
          this.store.setSelection(next);
          this.moving = { ids: next, start: p, dx: 0, dy: 0 };
        } else if ((hit && sel.has(hit.id)) || (selBox && !isEmptyBBox(selBox) && bboxContainsPoint(selBox, p))) {
          this.moving = { ids: new Set(sel), start: p, dx: 0, dy: 0 };
        } else {
          if (!e.shiftKey) this.store.setSelection([]);
          if (tool === 'lasso') this.lasso = [p];
          else this.marquee = { a: p, b: p };
        }
        break;
      }
      case 'text':
        // 在抬笔时打开输入框，避免焦点被画布抢走
        break;
      default:
        break;
    }
    this.cb.requestRender();
  }

  private moveTool(events: PointerEvent[]) {
    const zoom = this.store.board.viewport.zoom;
    for (const ev of events) {
      const p = this.worldPt(ev);
      if (this.currentStroke) {
        const pts = this.currentStroke.points;
        const last = pts[pts.length - 1];
        if (Math.hypot(last[0] - p.x, last[1] - p.y) < 0.6 / zoom) continue;
        pts.push([p.x, p.y, this.pressureOf(ev)]);
      } else if (this.currentShape) {
        this.currentShape = { ...this.currentShape, x2: p.x, y2: p.y };
      } else if (this.erasing) {
        this.eraserAt = p;
        this.eraseAt(p);
      } else if (this.lasso) {
        const last = this.lasso[this.lasso.length - 1];
        if (Math.hypot(last.x - p.x, last.y - p.y) > 2 / zoom) this.lasso.push(p);
      } else if (this.marquee) {
        this.marquee = { a: this.marquee.a, b: p };
      } else if (this.moving) {
        this.moving.dx = p.x - this.moving.start.x;
        this.moving.dy = p.y - this.moving.start.y;
        if (this.moving.onTap) {
          if (Math.hypot(this.moving.dx, this.moving.dy) * zoom < 5) {
            this.moving.dx = this.moving.dy = 0;
          } else this.moving.onTap = undefined;
        }
      } else if (this.resizing) {
        const { orig, corner, offset } = this.resizing;
        const point = offset ? { x: p.x + offset.x, y: p.y + offset.y } : p;
        const min = offset ? Math.min(orig.w, orig.h, 96 / zoom) : 12 / zoom;
        this.resizing.el = resizeImageFromCorner(orig, corner, point, min);
      }
    }
    // 拖动/缩放的临时几何同步给题卡连线（live 内部按动画帧合并通知）
    if (this.moving) live.setMoving({ ids: this.moving.ids, dx: this.moving.dx, dy: this.moving.dy });
    if (this.resizing) live.setOverride(this.resizing.el);
    this.cb.requestRender();
  }

  private eraseAt(p: Vec) {
    if (!this.erasing) return;
    const tol = 10 / this.store.board.viewport.zoom;
    for (const el of this.store.board.elements) {
      // 橡皮只擦笔迹；插图请用「选择」后删除，避免在图上擦字时误删整张图
      if (el.kind === 'image' || el.kind === 'creation') continue;
      if (!this.erasing.has(el.id) && hitTestElement(el, p, tol)) this.erasing.add(el.id);
    }
  }

  private endTool(e: PointerEvent, cancelled: boolean) {
    const zoom = this.store.board.viewport.zoom;
    if (this.currentStroke) {
      const s = this.currentStroke;
      this.currentStroke = null;
      if (s.pressure) {
        // 部分电容笔报告恒定压力：此时改用速度模拟笔锋
        const p0 = s.points[0][2];
        if (s.points.every((pt) => pt[2] === p0)) s.pressure = false;
      }
      this.store.commitAdd([s]);
    } else if (this.currentShape) {
      const s = this.currentShape;
      this.currentShape = null;
      if (!cancelled && Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 3 / zoom) this.store.commitAdd([s]);
    } else if (this.erasing) {
      const ids = this.erasing;
      this.erasing = null;
      if (e.pointerType !== 'mouse') this.eraserAt = null;
      this.store.commitRemove(ids);
    } else if (this.lasso) {
      const poly = this.lasso;
      this.lasso = null;
      if (!cancelled && poly.length >= 3) {
        const ids = this.store.board.elements.filter((el) => elementInPolygon(el, poly, 0.6)).map((el) => el.id);
        this.store.setSelection(e.shiftKey ? [...this.store.selection, ...ids] : ids);
      }
    } else if (this.marquee) {
      const { a, b } = this.marquee;
      this.marquee = null;
      if (!cancelled && Math.hypot(a.x - b.x, a.y - b.y) > 3 / zoom) {
        const poly = [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];
        const ids = this.store.board.elements.filter((el) => elementInPolygon(el, poly, 0.6)).map((el) => el.id);
        this.store.setSelection(e.shiftKey ? [...this.store.selection, ...ids] : ids);
      }
    } else if (this.moving) {
      const m = this.moving;
      this.moving = null;
      // 先清临时位移再提交：提交触发的重绘里连线直接读到新位置，不会叠加两次位移
      live.setMoving(null);
      this.updateCursor();
      if (!cancelled) m.onTap?.();
      if (!cancelled && (m.dx !== 0 || m.dy !== 0)) {
        this.store.commitUpdate(this.store.getElements(m.ids).map((el) => translateElement(el, m.dx, m.dy)));
      }
    } else if (this.resizing) {
      const r = this.resizing;
      this.resizing = null;
      live.setOverride(null, r.orig.id);
      this.updateCursor();
      if (!cancelled && (r.el.w !== r.orig.w || r.el.x !== r.orig.x || r.el.y !== r.orig.y)) this.store.commitUpdate([r.el]);
    } else if (this.opts.tool === 'text' && !cancelled) {
      this.cb.onTextRequest(this.worldPt(e));
    }
    this.cb.requestRender();
  }
}
