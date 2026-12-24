import type { BBox, BoardElement, ResizableEl, ShapeEl, TextEl, Vec } from './types';

export const TEXT_FONT_FAMILY =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", sans-serif';
export const TEXT_LINE_HEIGHT = 1.3;

export function emptyBBox(): BBox {
  return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
}

export function isEmptyBBox(b: BBox): boolean {
  return !(b.maxX >= b.minX && b.maxY >= b.minY);
}

export function unionBBox(a: BBox, b: BBox): BBox {
  return {
    minX: Math.min(a.minX, b.minX),
    minY: Math.min(a.minY, b.minY),
    maxX: Math.max(a.maxX, b.maxX),
    maxY: Math.max(a.maxY, b.maxY),
  };
}

export function expandBBox(b: BBox, d: number): BBox {
  return { minX: b.minX - d, minY: b.minY - d, maxX: b.maxX + d, maxY: b.maxY + d };
}

export function bboxIntersects(a: BBox, b: BBox): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function bboxContainsPoint(b: BBox, p: Vec): boolean {
  return p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
}

export function bboxFromPoints(pts: Vec[]): BBox {
  const b = emptyBBox();
  for (const p of pts) {
    if (p.x < b.minX) b.minX = p.x;
    if (p.y < b.minY) b.minY = p.y;
    if (p.x > b.maxX) b.maxX = p.x;
    if (p.y > b.maxY) b.maxY = p.y;
  }
  return b;
}

export function rectToBBox(a: Vec, b: Vec): BBox {
  return {
    minX: Math.min(a.x, b.x),
    minY: Math.min(a.y, b.y),
    maxX: Math.max(a.x, b.x),
    maxY: Math.max(a.y, b.y),
  };
}

const bboxCache = new WeakMap<BoardElement, BBox>();

/** 元素包围盒（含线宽一半）。元素不可变，结果按对象缓存。 */
export function elementBBox(el: BoardElement): BBox {
  const cached = bboxCache.get(el);
  if (cached) return cached;
  let b: BBox;
  switch (el.kind) {
    case 'stroke': {
      b = emptyBBox();
      for (const [x, y] of el.points) {
        if (x < b.minX) b.minX = x;
        if (y < b.minY) b.minY = y;
        if (x > b.maxX) b.maxX = x;
        if (y > b.maxY) b.maxY = y;
      }
      b = expandBBox(b, el.size);
      break;
    }
    case 'text':
    case 'creation':
    case 'image':
      b = { minX: el.x, minY: el.y, maxX: el.x + el.w, maxY: el.y + el.h };
      break;
    default: {
      const pad = el.kind === 'arrow' ? el.size * 4 + 6 : el.size;
      b = expandBBox(rectToBBox({ x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 }), pad);
    }
  }
  bboxCache.set(el, b);
  return b;
}

export function elementsBBox(els: Iterable<BoardElement>): BBox {
  let b = emptyBBox();
  for (const el of els) b = unionBBox(b, elementBBox(el));
  return b;
}

export function distToSegment(p: Vec, a: Vec, b: Vec): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return Math.hypot(p.x - cx, p.y - cy);
}

function distToPolyline(p: Vec, pts: Vec[], closed = false): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  let d = Infinity;
  for (let i = 1; i < pts.length; i++) d = Math.min(d, distToSegment(p, pts[i - 1], pts[i]));
  if (closed) d = Math.min(d, distToSegment(p, pts[pts.length - 1], pts[0]));
  return d;
}

export function ellipsePoints(el: ShapeEl, n = 48): Vec[] {
  const cx = (el.x1 + el.x2) / 2;
  const cy = (el.y1 + el.y2) / 2;
  const rx = Math.abs(el.x2 - el.x1) / 2;
  const ry = Math.abs(el.y2 - el.y1) / 2;
  const out: Vec[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    out.push({ x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) });
  }
  return out;
}

function rectPoints(el: ShapeEl): Vec[] {
  return [
    { x: el.x1, y: el.y1 },
    { x: el.x2, y: el.y1 },
    { x: el.x2, y: el.y2 },
    { x: el.x1, y: el.y2 },
  ];
}

/** 用于套索/框选判断的采样点（世界坐标）。 */
export function samplePoints(el: BoardElement): Vec[] {
  switch (el.kind) {
    case 'stroke': {
      const step = Math.max(1, Math.floor(el.points.length / 64));
      const out: Vec[] = [];
      for (let i = 0; i < el.points.length; i += step) out.push({ x: el.points[i][0], y: el.points[i][1] });
      const last = el.points[el.points.length - 1];
      if (last) out.push({ x: last[0], y: last[1] });
      return out;
    }
    case 'text':
    case 'creation':
    case 'image':
      return [
        { x: el.x, y: el.y },
        { x: el.x + el.w, y: el.y },
        { x: el.x, y: el.y + el.h },
        { x: el.x + el.w, y: el.y + el.h },
        { x: el.x + el.w / 2, y: el.y + el.h / 2 },
      ];
    case 'rect':
      return rectPoints(el);
    case 'ellipse':
      return ellipsePoints(el, 16);
    default: {
      const out: Vec[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        out.push({ x: el.x1 + (el.x2 - el.x1) * t, y: el.y1 + (el.y2 - el.y1) * t });
      }
      return out;
    }
  }
}

/** 点到元素「笔迹」的距离是否在容差内。tol 为世界坐标。 */
export function hitTestElement(el: BoardElement, p: Vec, tol: number): boolean {
  if (!bboxContainsPoint(expandBBox(elementBBox(el), tol), p)) return false;
  switch (el.kind) {
    case 'stroke': {
      const pts = el.points.map(([x, y]) => ({ x, y }));
      return distToPolyline(p, pts) <= tol + el.size / 2;
    }
    case 'text':
    case 'creation':
    case 'image':
      return true; // 已在包围盒内
    case 'rect':
      return distToPolyline(p, rectPoints(el), true) <= tol + el.size / 2;
    case 'ellipse':
      return distToPolyline(p, ellipsePoints(el), true) <= tol + el.size / 2;
    default:
      return distToSegment(p, { x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 }) <= tol + el.size / 2;
  }
}

export function pointInPolygon(p: Vec, poly: Vec[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** 元素有至少 ratio 比例的采样点落在多边形内即视为被圈中。 */
export function elementInPolygon(el: BoardElement, poly: Vec[], ratio = 0.6): boolean {
  if (poly.length < 3) return false;
  const pb = bboxFromPoints(poly);
  if (!bboxIntersects(pb, elementBBox(el))) return false;
  const pts = samplePoints(el);
  if (pts.length === 0) return false;
  let n = 0;
  for (const p of pts) if (pointInPolygon(p, poly)) n++;
  return n / pts.length >= ratio;
}

export function translateElement<T extends BoardElement>(el: T, dx: number, dy: number): T {
  switch (el.kind) {
    case 'stroke':
      return { ...el, points: el.points.map(([x, y, p]) => [x + dx, y + dy, p]) } as T;
    case 'text':
    case 'creation':
    case 'image':
      return { ...el, x: el.x + dx, y: el.y + dy } as T;
    default: {
      const s = el as ShapeEl;
      return { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy } as unknown as T;
    }
  }
}

let measureCtx: CanvasRenderingContext2D | null = null;

/** 测量多行文本的世界坐标尺寸。 */
export function measureText(text: string, fontSize: number): { w: number; h: number } {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  const lines = text.split('\n');
  let w = 0;
  if (measureCtx) {
    measureCtx.font = `${fontSize}px ${TEXT_FONT_FAMILY}`;
    for (const line of lines) w = Math.max(w, measureCtx.measureText(line).width);
  } else {
    for (const line of lines) w = Math.max(w, line.length * fontSize);
  }
  return { w: Math.max(w, fontSize * 0.5), h: lines.length * fontSize * TEXT_LINE_HEIGHT };
}

export function textElWithSize(el: Omit<TextEl, 'w' | 'h'>): TextEl {
  const { w, h } = measureText(el.text, el.fontSize);
  return { ...el, w, h };
}

// ---------- 插图：等比缩放 ----------

export type Corner = 'nw' | 'ne' | 'sw' | 'se';
export const CORNERS: readonly Corner[] = ['nw', 'ne', 'sw', 'se'];

export function cornerPoint(b: { x: number; y: number; w: number; h: number }, c: Corner): Vec {
  return { x: c[1] === 'w' ? b.x : b.x + b.w, y: c[0] === 'n' ? b.y : b.y + b.h };
}

/**
 * 拖动角点等比缩放：对角固定不动，按指针相对对角的位移取较大比例。
 * minSide 为世界坐标下的最短边（防止缩成一个点）。纯函数，可在 Node 下验证。
 */
export function resizeImageFromCorner<T extends ResizableEl>(el: T, corner: Corner, p: Vec, minSide: number): T {
  const opp: Corner = `${corner[0] === 'n' ? 's' : 'n'}${corner[1] === 'w' ? 'e' : 'w'}` as Corner;
  const a = cornerPoint(el, opp);
  const sx = corner[1] === 'e' ? 1 : -1;
  const sy = corner[0] === 's' ? 1 : -1;
  const w0 = Math.max(1e-6, el.w);
  const h0 = Math.max(1e-6, el.h);
  let s = Math.max(((p.x - a.x) * sx) / w0, ((p.y - a.y) * sy) / h0);
  const sMin = minSide / Math.min(w0, h0);
  if (!Number.isFinite(s) || s < sMin) s = sMin;
  const w = w0 * s;
  const h = h0 * s;
  return { ...el, x: sx > 0 ? a.x : a.x - w, y: sy > 0 ? a.y : a.y - h, w, h };
}

/** 一组元素在「临时位移 + 临时替换」后的包围盒（拖动/缩放过程中的实时几何）。 */
export function liveElementsBBox(
  els: Iterable<BoardElement>,
  moving: { ids: ReadonlySet<string>; dx: number; dy: number } | null,
  overrides?: ReadonlyMap<string, BoardElement>,
): BBox {
  let b = emptyBBox();
  for (const el of els) {
    const cur = overrides?.get(el.id) ?? el;
    let eb = elementBBox(cur);
    if (moving && moving.ids.has(el.id)) eb = { minX: eb.minX + moving.dx, minY: eb.minY + moving.dy, maxX: eb.maxX + moving.dx, maxY: eb.maxY + moving.dy };
    b = unionBBox(b, eb);
  }
  return b;
}
