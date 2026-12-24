import { drawCover } from '../creation/cover';
import { getStroke } from 'perfect-freehand';
import type { BoardElement, Highlight, ImageEl, ShapeEl, StrokeEl, TextEl, Vec } from './types';
import { getImageSource } from '../images/assets';
import { TEXT_FONT_FAMILY, TEXT_LINE_HEIGHT, bboxIntersects, elementBBox } from './geometry';
import type { BBox } from './types';

export interface DrawOptions {
  activeCreations?: ReadonlySet<string>;
  creationTitles?: ReadonlyMap<string, string>;
  /** 统一线宽渲染（用于 AI 快照）：忽略压感与笔宽，线宽为该值（世界坐标）。 */
  uniformWidth?: number;
  /** 统一渲染为黑色（用于 AI 快照，降低颜色干扰） */
  monochrome?: string;
}

const pathCache = new WeakMap<StrokeEl, Path2D>();

function strokeOutline(el: StrokeEl, last = true): number[][] {
  return getStroke(el.points, {
    size: el.size,
    thinning: el.pressure ? 0.6 : 0.45,
    smoothing: 0.5,
    streamline: 0.4,
    simulatePressure: !el.pressure,
    last,
  });
}

function outlineToPath(outline: number[][]): Path2D {
  const path = new Path2D();
  if (outline.length === 0) return path;
  // 二次贝塞尔中点平滑，perfect-freehand 推荐写法
  path.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) {
    const [x0, y0] = outline[i - 1];
    const [x1, y1] = outline[i];
    path.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  path.closePath();
  return path;
}

export function strokePath(el: StrokeEl, live = false): Path2D {
  if (live) return outlineToPath(strokeOutline(el, false));
  let p = pathCache.get(el);
  if (!p) {
    p = outlineToPath(strokeOutline(el, true));
    pathCache.set(el, p);
  }
  return p;
}

function drawStroke(ctx: CanvasRenderingContext2D, el: StrokeEl, opts: DrawOptions, live: boolean) {
  if (opts.uniformWidth) {
    ctx.strokeStyle = opts.monochrome ?? el.color;
    ctx.lineWidth = opts.uniformWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    const pts = el.points;
    if (pts.length === 1) {
      ctx.arc(pts[0][0], pts[0][1], opts.uniformWidth / 2, 0, Math.PI * 2);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
      return;
    }
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    return;
  }
  ctx.fillStyle = el.color;
  ctx.fill(strokePath(el, live));
}

function arrowHead(ctx: CanvasRenderingContext2D, from: Vec, to: Vec, size: number) {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  const len = Math.max(12, size * 4);
  const spread = Math.PI / 7;
  ctx.beginPath();
  ctx.moveTo(to.x - len * Math.cos(ang - spread), to.y - len * Math.sin(ang - spread));
  ctx.lineTo(to.x, to.y);
  ctx.lineTo(to.x - len * Math.cos(ang + spread), to.y - len * Math.sin(ang + spread));
  ctx.stroke();
}

function drawShape(ctx: CanvasRenderingContext2D, el: ShapeEl, opts: DrawOptions) {
  ctx.strokeStyle = opts.monochrome ?? el.color;
  ctx.lineWidth = opts.uniformWidth ?? el.size;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  switch (el.kind) {
    case 'line':
    case 'arrow':
      ctx.moveTo(el.x1, el.y1);
      ctx.lineTo(el.x2, el.y2);
      ctx.stroke();
      if (el.kind === 'arrow') arrowHead(ctx, { x: el.x1, y: el.y1 }, { x: el.x2, y: el.y2 }, el.size);
      return;
    case 'rect':
      ctx.rect(Math.min(el.x1, el.x2), Math.min(el.y1, el.y2), Math.abs(el.x2 - el.x1), Math.abs(el.y2 - el.y1));
      ctx.stroke();
      return;
    case 'ellipse': {
      const rx = Math.abs(el.x2 - el.x1) / 2;
      const ry = Math.abs(el.y2 - el.y1) / 2;
      ctx.ellipse((el.x1 + el.x2) / 2, (el.y1 + el.y2) / 2, Math.max(rx, 0.5), Math.max(ry, 0.5), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function drawText(ctx: CanvasRenderingContext2D, el: TextEl, opts: DrawOptions) {
  ctx.fillStyle = opts.monochrome ?? el.color;
  ctx.font = `${el.fontSize}px ${TEXT_FONT_FAMILY}`;
  ctx.textBaseline = 'top';
  const lh = el.fontSize * TEXT_LINE_HEIGHT;
  const pad = (lh - el.fontSize) / 2;
  el.text.split('\n').forEach((line, i) => ctx.fillText(line, el.x, el.y + pad + i * lh));
}

function drawImageEl(ctx: CanvasRenderingContext2D, el: ImageEl) {
  if (![el.x, el.y, el.w, el.h].every(Number.isFinite) || el.w <= 0 || el.h <= 0) return;
  const img = typeof el.assetId === 'string' ? getImageSource(el.assetId) : { state: 'missing' as const };
  if (img.state === 'ready' && img.source) {
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img.source, el.x, el.y, el.w, el.h);
    ctx.restore();
    return;
  }
  // 占位：加载中 / 本机找不到图片（不会把占位当成图片内容导出或发送，见 ensureAssets）
  ctx.save();
  ctx.fillStyle = img.state === 'loading' ? '#f1f1ee' : '#f7ecea';
  ctx.fillRect(el.x, el.y, el.w, el.h);
  ctx.strokeStyle = img.state === 'loading' ? '#d6d5d0' : '#d9a9a3';
  ctx.lineWidth = Math.max(1, Math.min(el.w, el.h) / 200);
  ctx.setLineDash([8, 6]);
  ctx.strokeRect(el.x, el.y, el.w, el.h);
  const fs = Math.max(10, Math.min(28, el.w / 12));
  ctx.setLineDash([]);
  ctx.fillStyle = '#8a8d94';
  ctx.font = `${fs}px ${TEXT_FONT_FAMILY}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(img.state === 'loading' ? '图片加载中…' : '图片未能从本机读取', el.x + el.w / 2, el.y + el.h / 2);
  ctx.restore();
}

export function drawElement(ctx: CanvasRenderingContext2D, el: BoardElement, opts: DrawOptions = {}, live = false) {
  switch (el.kind) {
    case 'creation': {
      if (![el.x,el.y,el.w,el.h].every(Number.isFinite) || el.w <= 0 || el.h <= 0) return;
      if (opts.activeCreations?.has(el.id)) {
        ctx.clearRect(el.x, el.y, el.w, el.h);
        return;
      }
      drawCover(ctx, el, opts.monochrome ? undefined : el.title || opts.creationTitles?.get(el.versionId), !opts.monochrome);
      return;
    }
    case 'image':
      drawImageEl(ctx, el);
      return;
    case 'stroke':
      drawStroke(ctx, el, opts, live);
      return;
    case 'text':
      drawText(ctx, el, opts);
      return;
    default:
      drawShape(ctx, el, opts);
  }
}

/** 绘制一批元素，跳过视野外的元素。 */
export function drawElements(
  ctx: CanvasRenderingContext2D,
  els: readonly BoardElement[],
  view: BBox | null,
  opts: DrawOptions = {},
  hidden?: ReadonlySet<string>,
) {
  for (const el of els) {
    if (hidden?.has(el.id)) continue;
    if (view && !bboxIntersects(view, elementBBox(el))) continue;
    drawElement(ctx, el, opts);
  }
}

export function drawHighlights(ctx: CanvasRenderingContext2D, hs: readonly Highlight[], zoom: number) {
  for (const h of hs) {
    const { minX, minY, maxX, maxY } = h.bbox;
    ctx.save();
    ctx.strokeStyle = h.color;
    ctx.lineWidth = 2 / zoom;
    if (h.dashed) ctx.setLineDash([6 / zoom, 4 / zoom]);
    ctx.strokeRect(minX, minY, maxX - minX, maxY - minY);
    if (h.label) {
      const fs = 12 / zoom;
      ctx.font = `${fs}px ${TEXT_FONT_FAMILY}`;
      const w = ctx.measureText(h.label).width + 8 / zoom;
      ctx.fillStyle = h.color;
      ctx.fillRect(minX, minY - fs - 6 / zoom, w, fs + 6 / zoom);
      ctx.fillStyle = '#fff';
      ctx.textBaseline = 'top';
      ctx.fillText(h.label, minX + 4 / zoom, minY - fs - 3 / zoom);
    }
    ctx.restore();
  }
}
