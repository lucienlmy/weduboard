// 试卷 PDF：按试卷选定的纸张规格分页（A4/A3/B4/8开/16开/B5，单栏或双栏，学生版可带密封线），学生版 / 教师版。
// 策略延续题目 PDF：标题区、节标题、每道题各自用 html2canvas 栅格化（不打包中文字体，中文与 KaTeX 不丢字），
// 再按题目块分页（paperLayout），而不是把整卷渲染成一张长图再缩放切片。
// 学生版走不含答案字段的分支：不渲染答案、解析、警示、审核状态。
import { resolveTypography, type ResolvedTypography } from '../exam/typography';
import type { ExamPaper } from '../exam/types';
import { cleanScore, formatScore, paperTotals, sectionOrdinal, sections, sectionTitle, sectionUniformScore } from '../exam/paperOps';
import { renderMathHtml } from '../ui/math';
import { questionBlock, offscreen, fontsReady, imagesReady } from './questionHtml';
import { exportFigureIds, figureIssues, type FigureIssue } from '../figures/model';
import { loadFigureUrls } from '../figures/figureAssets';
import { layoutPages, type LBlock } from './paperLayout';
import { footerText, groupIntoSheets, normalizeLayout, pdfFormat, sealFields, sheetGeometry, type PaperSize, type SheetGeometry } from './paperFormat';

export type PaperKind = 'student' | 'teacher';

const CONT_H = 22;
const FONT = `'Songti SC','STSong','SimSun','Noto Serif CJK SC','Times New Roman',serif`;
const HEAD_FONT = `'STHeiti','Heiti SC','SimHei','PingFang SC','Microsoft YaHei',sans-serif`;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface PaperPages {
  kind: PaperKind;
  /** 每张纸一个 JPEG dataURL（预览 @2x，印刷 @3x）。双栏时一张纸含两个逻辑页 */
  pages: string[];
  title: string;
  /** 纸张规格（PDF 按它的真实毫米尺寸写入） */
  size: PaperSize;
  /** 逻辑页数（双栏时 = 栏数，页脚按它编号） */
  logicalPages: number;
  /** 每张纸上的可点击区域（CSS px，相对纸面左上角）：卷头 / 某道题。用于工作台里纸面与大纲互相定位 */
  regions: PageRegion[][];
  /** 纸面 CSS 尺寸（与 regions 同一坐标系） */
  pageW: number;
  pageH: number;
}

export interface PageRegion {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 'header' = 卷头；其他为试卷题目 id */
  ref: string;
}

/** 题块栅格缓存：key = 栏宽 + 块 HTML。实时预览时只重绘改动过的题块，分页每次重算。 */
export type BlockCache = Map<string, { canvas: HTMLCanvasElement; scale: number; h: number }>;
const CACHE_MAX = 160;
function cacheKey(colW: number, el: HTMLElement): string {
  const s = `${colW}|${el.outerHTML}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}:${s.length}`;
}

const half = (v: number) => Math.round(v * 2) / 2;

// 每条线只画一次，避免 html2canvas 重叠绘制相邻单元格的边框。
function scoreTable(labels: string[], T: ResolvedTypography, summary: boolean): string {
  const fs = Math.min(16, Math.max(12, T.info - 0.5));
  const rule = '1px solid #222';
  const table = `border-spacing:0;border-collapse:separate;border-top:${rule};border-left:${rule};font-family:${FONT};font-size:${fs}px;font-weight:400;line-height:1.4;color:#111;`;
  const layout = summary ? `margin:10px auto 2px;width:${Math.min(100, Math.max(58, labels.length * 10))}%;table-layout:fixed;` : 'flex:none;';
  const row = (blank: boolean) => {
    const style = `border-right:${rule};border-bottom:${rule};text-align:center;vertical-align:middle;white-space:nowrap;height:${blank ? 2.25 : 1.95}em;padding:0 ${summary ? 0 : 0.75}em;`;
    const cells = blank ? labels.map((_, i) => summary && i === 0 ? '得分' : '') : labels;
    return '<tr>' + cells.map((label) => `<td style="${style}">${label}</td>`).join('') + '</tr>';
  };
  return `<table style="${table}${layout}">${row(false)}${row(true)}</table>`;
}

function headerBlock(p: ExamPaper, kind: PaperKind, sealed: boolean, T: ResolvedTypography): HTMLElement {
  const { total, unscored } = paperTotals(p);
  const secs = sections(p);
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};color:#111;padding-bottom:8px;`;
  const info: string[] = [];
  if (p.durationMin) info.push(`考试时间：${p.durationMin} 分钟`);
  if (p.items.length && unscored === 0) info.push(`满分：${formatScore(total)} 分`);
  if (!info.length) info.push(`共 ${p.items.length} 题`);
  let html =
    `<div style="font-family:${HEAD_FONT};font-size:${T.title}px;font-weight:600;text-align:center;line-height:1.4;letter-spacing:0.1em;color:#111">${esc(p.title.trim() || '试卷')}</div>` +
    (p.subtitle.trim() ? `<div style="font-size:${T.subtitle}px;color:#222;text-align:center;margin-top:4px;letter-spacing:0.04em">${esc(p.subtitle.trim())}</div>` : '') +
    (kind === 'teacher' ? `<div style="font-size:${T.info}px;color:#a35a00;text-align:center;margin-top:6px;font-weight:600">教师版（含答案与解析，请勿发给学生）</div>` : '') +
    `<div style="font-size:${T.info}px;color:#222;text-align:center;margin-top:6px">（${esc(info.join('　'))}）</div>`;
  const fields = p.fields.enabled ? p.fields.text.split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean).slice(0, 6) : [];
  // 带密封线时填写栏改为竖排在装订区（见 drawSeal），卷头不再重复
  if (kind === 'student' && fields.length && !sealed) {
    html += `<div style="font-size:${half(T.info + 1)}px;margin-top:12px;text-align:center;color:#111">${fields.map((f) => `${esc(f.slice(0, 12))} <span style="display:inline-block;width:104px;border-bottom:1px solid #222"></span>`).join('　　')}</div>`;
  }
  // 学生版正式统分表（按题型分节时呈现经典「题号 / 一 二 三 / 总分」得分表）
  if (kind === 'student' && p.groupByType && secs.length > 0 && secs.every((s) => s.type)) {
    html += scoreTable(['题号', ...secs.map((_, i) => sectionOrdinal(i)), '总分'], T, true);
  }
  if (p.instructions.trim()) {
    html += `<div style="font-size:${T.info}px;line-height:1.65;color:#222;margin-top:10px;padding:6px 10px;border:1px solid #555"><b>注意事项：</b>${renderMathHtml(p.instructions.trim())}</div>`;
  }
  html += '<div style="border-top:2px solid #222;border-bottom:1px solid #222;height:6px;box-sizing:border-box;margin-top:10px"></div>';
  el.innerHTML = html;
  return el;
}

function teacherNotice(p: ExamPaper, T: ResolvedTypography): HTMLElement | null {
  const list = (pred: (i: number) => boolean) => p.items.map((_, i) => i).filter(pred).map((i) => i + 1);
  const pending = list((i) => !p.items[i].reviewed);
  const demo = list((i) => p.items[i].demo || p.items[i].tutorial);
  if (!pending.length && !demo.length) return null;
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};font-size:${T.info}px;line-height:1.7;color:#7a4500;background:#fff4dc;border:1px solid #e9c46a;border-radius:6px;padding:8px 12px;margin:4px 0 8px;`;
  const parts: string[] = [];
  if (pending.length) parts.push(`<b>⚠ 第 ${pending.join('、')} 题待审核</b>：答案未经老师核对，可能有误（模型生成内容不保证正确），使用前请逐题核对。`);
  if (demo.length) parts.push(`<b>第 ${demo.join('、')} 题为演示数据</b>：非识别结果、非真实 AI 生成，仅供体验。`);
  el.innerHTML = parts.join('<br/>');
  return el;
}

function sectionHead(text: string, T: ResolvedTypography, kind: PaperKind): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `font-family:${HEAD_FONT};font-size:${T.heading}px;font-weight:600;color:#111;padding:12px 0 4px;display:flex;align-items:center;gap:10px;`;
  const heading = esc(text).replace(/本大题共 [\d.]+ 小题|每小题 [\d.]+ 分|共 [\d.]+ 分/g, '<span style="white-space:nowrap">$&</span>');
  const table = kind === 'student' ? scoreTable(['得分', '评卷人'], T, false) : '';
  el.innerHTML = table + `<span style="line-height:1.45;text-wrap:balance">${heading}</span>`;
  return el;
}

export interface PaperFigures {
  urls: Map<string, string>;
  /** 缺图的题（按 paper.items 下标） */
  issues: FigureIssue[];
}

/** 读取本次导出需要的题图（学生版不读解析图），并列出缺图的题。只读本机，不联网。 */
export async function preparePaperFigures(p: ExamPaper, kind: PaperKind): Promise<PaperFigures> {
  const ids = p.items.flatMap((it) => exportFigureIds(it.question, kind));
  const { urls, failed } = await loadFigureUrls(ids);
  return { urls, issues: figureIssues(p.items.map((it) => it.question), new Set(failed)) };
}

/** 排除缺图的题后的试卷（题号随之重排）。 */
export function withoutIssues(p: ExamPaper, issues: FigureIssue[]): ExamPaper {
  const drop = new Set(issues.map((i) => p.items[i.index]?.id));
  return { ...p, items: p.items.filter((it) => !drop.has(it.id)) };
}

/** 构建块 DOM（按显示顺序），返回块与可读标签（用于续页标记）。 */
export function buildBlocks(p: ExamPaper, kind: PaperKind, g: SheetGeometry, figures?: ReadonlyMap<string, string>): { el: HTMLElement; keepWithNext?: boolean; label?: string; ref?: string }[] {
  const T = resolveTypography(p.typography);
  const out: { el: HTMLElement; keepWithNext?: boolean; label?: string; ref?: string }[] = [{ el: headerBlock(p, kind, !!g.seal, T), ref: 'header' }];
  if (kind === 'teacher') {
    const n = teacherNotice(p, T);
    if (n) out.push({ el: n });
  }
  sections(p).forEach((s, si) => {
    if (s.type) out.push({ el: sectionHead(sectionTitle(s, si), T, kind), keepWithNext: true });
    // 客观题（单选/多选/填空/判断）若本大题所有小题分值统一，大题标题已写明「每小题 X 分」，小题前不再重复印分值
    const uniformObjective = Boolean(s.type && s.type !== '解答' && sectionUniformScore(s) != null);
    s.items.forEach((it, k) => {
      const no = s.startNo + k;
      const el = questionBlock(it.question, {
        index: no - 1,
        withAnswer: kind === 'teacher',
        typo: T,
        knowledge: kind === 'teacher' && p.teacherKnowledge !== false,
        pendingMark: kind === 'teacher' && !it.reviewed,
        demo: it.demo,
        tutorial: it.tutorial && !it.demo,
        score: uniformObjective ? null : cleanScore(it.score),
        hideType: p.groupByType,
        answerLines: kind === 'student' ? it.answerLines : 0,
        figures,
        figurePosition: it.figurePosition,
        figureMaxH: g.figureMaxH,
        explanationFigureMaxH: g.explanationFigureMaxH,
        optionColumns: g.colW < 28 * T.option ? 1 : g.optionColumns,
      });
      out.push({ el, label: `第 ${no} 题`, ref: it.id });
    });
  });
  return out;
}

/** 在 [from, to]（CSS px）内自下而上找一段连续空白像素行，避免横切文字、公式和图。 */
function whitespaceBreak(canvas: HTMLCanvasElement, scale: number, from: number, to: number): number {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return -1;
  const lo = Math.floor((from + (to - from) * 0.3) * scale);
  const hi = Math.min(canvas.height - 1, Math.floor(to * scale));
  if (hi <= lo) return -1;
  const data = ctx.getImageData(0, lo, canvas.width, hi - lo + 1).data;
  const w = canvas.width;
  const need = Math.max(4, Math.round(3 * scale));
  let run = 0;
  for (let y = hi - lo; y >= 0; y--) {
    let white = true;
    const base = y * w * 4;
    for (let x = 0; x < w; x += 2) {
      const o = base + x * 4;
      if (data[o] < 238 || data[o + 1] < 238 || data[o + 2] < 238) {
        white = false;
        break;
      }
    }
    if (white) {
      run++;
      if (run >= need) return (lo + y + run / 2) / scale;
    } else run = 0;
  }
  return -1;
}

function drawMarker(ctx: CanvasRenderingContext2D, text: string, right: number, y: number) {
  ctx.save();
  ctx.font = `12px ${FONT}`;
  ctx.fillStyle = '#8a8d94';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillText(text, right, y);
  ctx.restore();
}

/** 竖排文字（逆时针转 90°，自下而上读），中心在 (cx, cy) */
function verticalText(ctx: CanvasRenderingContext2D, text: string, cx: number, cy: number, sizePx: number, color: string) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(-Math.PI / 2);
  ctx.font = `${sizePx}px ${FONT}`;
  ctx.fillStyle = color;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

/**
 * 密封线：每张纸左侧一条虚线，线上断开写「密 封 线」；第一张纸在虚线外侧竖排学生填写栏，
 * 内侧写「密封线内不要答题」。只出现在学生版。
 */
function drawSeal(ctx: CanvasRenderingContext2D, g: SheetGeometry, first: boolean, fields: string[]) {
  const s = g.seal;
  if (!s) return;
  const len = s.bottom - s.top;
  const marks = [0.22, 0.5, 0.78].map((t) => s.top + len * t);
  const gap = 16;
  ctx.save();
  ctx.strokeStyle = '#555';
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 4]);
  let y = s.top;
  for (const m of [...marks, s.bottom + gap]) {
    ctx.beginPath();
    ctx.moveTo(s.lineX, y);
    ctx.lineTo(s.lineX, Math.min(s.bottom, m - gap));
    ctx.stroke();
    y = m + gap;
  }
  ctx.restore();
  ['密', '封', '线'].forEach((ch, i) => verticalText(ctx, ch, s.lineX, marks[i], 13, '#222'));
  if (!first) return;
  verticalText(ctx, '密 封 线 内 不 要 答 题', s.lineX + 12, s.top + len * 0.36, 10, '#444');
  if (fields.length) {
    const text = fields.map((f) => `${f}＿＿＿＿＿＿＿＿`).join('　　');
    verticalText(ctx, text, s.textX, s.top + len / 2, 13, '#111');
  }
}

/** 渲染分页结果（预览与导出共用同一结果）。纸张规格取自 p.layout。 */
export async function renderPaperPages(
  p: ExamPaper,
  kind: PaperKind,
  onProgress?: (msg: string) => void,
  figures?: ReadonlyMap<string, string>,
  opts: { cache?: BlockCache; signal?: { cancelled: boolean }; print?: boolean } = {},
): Promise<PaperPages> {
  if (!p.items.length) throw new Error('试卷还没有题目');
  const g = sheetGeometry(normalizeLayout(p.layout), kind);
  const colW = g.colW;
  const px = opts.print ? 3 : 2;
  const { default: html2canvas } = await import('html2canvas');
  // 防御：学生版即使传入了解析图 URL 也不会渲染（questionBlock 只在含答案分支画解析图）
  const blocks = buildBlocks(p, kind, g, figures);
  const { root, dispose } = offscreen(colW);
  const rendered: { canvas: HTMLCanvasElement; scale: number; h: number }[] = [];
  try {
    for (const b of blocks) root.append(b.el);
    await imagesReady(root);
    root.getBoundingClientRect(); // 先触发布局，让本卷用到的 KaTeX 字体开始加载
    await fontsReady();
    const cache = opts.print ? undefined : opts.cache;
    const used = new Set<string>();
    for (const [i, b] of blocks.entries()) {
      if (opts.signal?.cancelled) throw new Error('已取消');
      const key = cache ? cacheKey(colW, b.el) : '';
      if (cache) used.add(key);
      const hit = cache?.get(key);
      if (hit) {
        rendered.push(hit);
        continue;
      }
      onProgress?.(`正在排版 ${i + 1}/${blocks.length}…`);
      const h = Math.max(1, Math.ceil(b.el.getBoundingClientRect().height));
      // 超长题降低倍率，防止单张画布超出浏览器上限
      const scale = Math.max(0.5, Math.min(px, 30000 / h));
      const canvas = await html2canvas(b.el, { scale, backgroundColor: '#ffffff', logging: false, windowWidth: colW, width: colW, height: h });
      const r = { canvas, scale, h };
      rendered.push(r);
      if (cache) {
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(key, r);
      }
    }
    // 只保留本次用到的块：缓存跟着当前试卷走，不会越积越多
    if (cache) for (const k of [...cache.keys()]) if (!used.has(k)) cache.delete(k);
  } finally {
    dispose();
  }

  // 按栏分页（每栏一个逻辑页），再按纸张编排
  const lblocks: LBlock[] = blocks.map((b, i) => ({ h: rendered[i].h, keepWithNext: b.keepWithNext }));
  const logical = layoutPages(lblocks, g.colH, (i, from, to) => whitespaceBreak(rendered[i].canvas, rendered[i].scale, from, to), { contH: CONT_H, minSlice: Math.min(200, g.colH * 0.25) });
  const cols = g.size.columns;
  const sheets = groupIntoSheets(logical, cols);
  const fields = kind === 'student' ? sealFields(p.fields.text, p.fields.enabled) : [];

  const title = p.title.trim() || '试卷';
  const pages: string[] = [];
  const regions: PageRegion[][] = [];
  const page = document.createElement('canvas');
  page.width = g.pageW * px;
  page.height = g.pageH * px;
  const ctx = page.getContext('2d')!;
  ctx.scale(px, px);
  sheets.forEach((sheet, si) => {
    onProgress?.(`正在生成第 ${si + 1}/${sheets.length} 张…`);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, g.pageW, g.pageH);
    const regs: PageRegion[] = [];
    regions.push(regs);
    sheet.forEach((placements, ci) => {
      const col = g.columns[ci];
      for (const pl of placements) {
        const r = rendered[pl.block];
        const label = blocks[pl.block].label ?? '上文';
        const sy = Math.round(pl.y0 * r.scale);
        const sh = Math.max(1, Math.min(r.canvas.height - sy, Math.round((pl.y1 - pl.y0) * r.scale)));
        const dy = col.y + pl.top;
        ctx.drawImage(r.canvas, 0, sy, r.canvas.width, sh, col.x, dy, col.w, sh / r.scale);
        const ref = blocks[pl.block].ref;
        if (ref) regs.push({ x: col.x, y: dy, w: col.w, h: sh / r.scale, ref });
        if (opts.print && !pl.contAfter) r.canvas.width = r.canvas.height = 0;
        if (pl.contBefore) drawMarker(ctx, `（接上页 · ${label}）`, col.x + col.w, dy - CONT_H / 2);
        if (pl.contAfter) drawMarker(ctx, `（${label}未完，续下页）`, col.x + col.w, dy + (pl.y1 - pl.y0) + CONT_H / 2);
      }
      // 页脚：双栏每栏各一个页码（逻辑页），单栏居中
      ctx.save();
      ctx.font = `11px ${FONT}`;
      ctx.fillStyle = '#333';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const n = si * cols + ci + 1;
      const cx = cols > 1 ? col.x + col.w / 2 : g.pageW / 2;
      ctx.fillText(footerText(title, kind === 'teacher', n, logical.length, cols), cx, g.footerY);
      ctx.restore();
    });
    drawSeal(ctx, g, si === 0, fields);
    pages.push(page.toDataURL('image/jpeg', opts.print ? 0.97 : 0.92));
  });
  page.width = page.height = 0;
  return { kind, pages, title, size: g.size, logicalPages: logical.length, regions, pageW: g.pageW, pageH: g.pageH };
}

export async function createPaperPdf(r: PaperPages, title = r.title) {
  const { jsPDF } = await import('jspdf');
  const pdf = new jsPDF({ ...pdfFormat(r.size), compress: true });
  const w = pdf.internal.pageSize.getWidth();
  const h = pdf.internal.pageSize.getHeight();
  r.pages.forEach((img, i) => {
    if (i > 0) pdf.addPage();
    pdf.addImage(img, 'JPEG', 0, 0, w, h);
  });
  pdf.setProperties({ title, creator: 'WeduBoard' });
  return pdf.output('blob');
}
