// 高考 / 中考标准机读答题卡 PDF：与试卷共用同一套纸张规格（A4/A3/B4/8开/16开/B5，单栏或双栏）与分页管线。
// 包含：四角 OMR 定位黑块、考生信息栏 + 贴条形码区 + 注意事项与填涂样例、选择题 2B 填涂区（每 5 题一组）、
// 填空题规范横线作答区、解答题黑色矩形边框作答区（含几何题图复用）与页脚防越界提示。
import { resolveTypography, type ResolvedTypography } from '../exam/typography';
import type { ExamItem, ExamPaper } from '../exam/types';
import { cleanScore, formatScore } from '../exam/paperOps';
import { displayNumbers } from '../exam/outline';
import { normalizeFigureScale } from '../figures/model';
import { fontsReady, imagesReady, offscreen } from './questionHtml';
import { layoutPages, type LBlock } from './paperLayout';
import { groupIntoSheets, normalizeLayout, sealFields, sheetGeometry, type SheetGeometry } from './paperFormat';
import type { BlockCache, PageRegion, PaperPages } from './paperPdf';

const PX = 2;
const CONT_H = 22;
const CACHE_MAX = 160;
const FONT = '"Songti SC","STSong","SimSun","Noto Serif CJK SC","Times New Roman",serif';
const HEAD_FONT = '"STHeiti","Heiti SC","SimHei","PingFang SC","Microsoft YaHei",sans-serif';
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function cacheKey(colW: number, el: HTMLElement): string {
  const s = `sheet|${colW}|${el.outerHTML}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}:${s.length}`;
}

function sheetHeaderBlock(p: ExamPaper, colW: number, T: ResolvedTypography): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};color:#111;padding-bottom:10px;`;
  const title = `${p.title.trim() || '试卷'} 答题卡`;
  const rawFields = sealFields(p.fields.text, p.fields.enabled);
  const fields = rawFields.length ? rawFields.slice(0, 4) : ['姓名', '班级', '考号'];
  const compact = colW < 460;
  const smallFs = Math.max(9.5, T.info - 1.5);
  const fieldLine = fields
    .map(
      (f) =>
        `<span style="display:inline-flex;align-items:baseline;gap:4px;white-space:nowrap"><b>${esc(f)}</b><span style="display:inline-block;width:${compact ? 62 : 84}px;border-bottom:1px solid #111"></span></span>`,
    )
    .join('');

  el.innerHTML =
    `<div style="font-family:${HEAD_FONT};font-size:${T.title}px;font-weight:600;text-align:center;letter-spacing:0.1em;line-height:1.35;color:#111">${esc(title)}</div>` +
    (p.subtitle.trim() ? `<div style="font-size:${T.info}px;color:#333;text-align:center;margin-top:2px">${esc(p.subtitle.trim())}</div>` : '') +
    `<div style="display:flex;flex-wrap:wrap;justify-content:center;gap:6px ${compact ? 12 : 20}px;margin-top:8px;font-size:${T.info}px">${fieldLine}</div>` +
    `<div style="display:grid;grid-template-columns:${compact ? '1.35fr 1fr' : '1.65fr 1fr'};gap:8px;margin-top:8px;align-items:stretch">` +
    `<div style="border:1px solid #222;padding:6px 8px;display:flex;flex-direction:column;justify-content:space-between;gap:5px">` +
    `<div style="font-size:${smallFs}px;line-height:1.5;color:#222">` +
    `<div style="font-family:${HEAD_FONT};font-weight:600;margin-bottom:2px;color:#111">注意事项</div>` +
    `<div>1. 选择题必须使用 2B 铅笔填涂；非选择题必须使用 0.5mm 黑色签字笔书写。</div>` +
    `<div>2. 请按题号顺序在各题目的答题区域内作答，超出答题区域书写的答案无效。</div>` +
    `<div>3. 保持卡面清洁，不要折叠、不要弄破、弄皱，严禁使用涂改液。</div>` +
    `</div>` +
    `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px dashed #666;padding-top:4px;font-size:${smallFs}px;color:#111">` +
    `<span style="display:inline-flex;align-items:center;gap:4px">正确填涂 <span style="display:inline-block;width:12px;height:8px;background:#111;border:1px solid #111"></span></span>` +
    `<span style="display:inline-flex;align-items:center;gap:4px">缺考标记 <span style="display:inline-block;width:12px;height:8px;border:1px solid #111;background:#fff"></span>（禁填）</span>` +
    `</div>` +
    `</div>` +
    `<div style="border:1.5px dashed #333;border-radius:4px;background:#fafafa;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:8px;text-align:center">` +
    `<div style="font-family:${HEAD_FONT};font-size:${Math.max(12, T.info + 1)}px;font-weight:600;letter-spacing:0.08em;color:#222">贴条形码区</div>` +
    `<div style="font-size:${Math.max(9, smallFs - 0.5)}px;color:#555;margin-top:4px;line-height:1.4">（正面朝上，切勿贴出虚线方框）</div>` +
    `</div>` +
    `</div>`;
  return el;
}

function optionBubbles(it: ExamItem): string[] {
  if (it.question.type === '判断') return ['T', 'F'];
  const labels = it.question.options
    .map((o) => o.label.replace(/[^A-Za-z]/g, '').toUpperCase())
    .filter(Boolean);
  return labels.length ? labels.slice(0, 6) : ['A', 'B', 'C', 'D'];
}

function objectiveBlock(items: { it: ExamItem; no: number }[], colW: number, T: ResolvedTypography): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};color:#111;padding:4px 0 10px;`;
  const perGroup = 5;
  const groups: { it: ExamItem; no: number }[][] = [];
  for (let i = 0; i < items.length; i += perGroup) groups.push(items.slice(i, i + perGroup));
  const maxCols = colW >= 540 ? 4 : colW >= 400 ? 3 : 2;
  const cols = Math.min(maxCols, Math.max(1, groups.length));
  const smallFs = Math.max(10, T.info - 0.5);

  const renderGroup = (g: { it: ExamItem; no: number }[]) =>
    `<div style="display:flex;flex-direction:column;gap:5px;padding:6px 8px;border:1px solid #d5d5d5;border-radius:2px">` +
    g
      .map(({ it, no }) => {
        const bubbles = optionBubbles(it)
          .map(
            (b) =>
              `<span style="display:inline-flex;align-items:center;justify-content:center;min-width:19px;height:13px;border:1px solid #222;font-family:'Times New Roman',serif;font-size:10px;line-height:1;letter-spacing:0;color:#111">[${b}]</span>`,
          )
          .join('');
        return `<div style="display:flex;align-items:center;gap:6px"><span style="display:inline-block;min-width:20px;text-align:right;font-family:'Times New Roman',serif;font-weight:700;font-size:${smallFs + 1}px">${no}</span><span style="display:inline-flex;align-items:center;gap:4px">${bubbles}</span></div>`;
      })
      .join('') +
    `</div>`;

  el.innerHTML =
    `<div style="border:1.5px solid #111">` +
    `<div style="background:#f3f3f3;border-bottom:1px solid #111;padding:4px 10px;display:flex;align-items:center;justify-content:space-between">` +
    `<span style="font-family:${HEAD_FONT};font-size:${Math.max(12, T.heading - 2)}px;font-weight:600">选择题填涂区</span>` +
    `<span style="font-size:${Math.max(9.5, T.info - 1.5)}px;color:#333">请用 2B 铅笔规范填涂</span>` +
    `</div>` +
    `<div style="padding:8px;display:grid;grid-template-columns:repeat(${cols}, minmax(0, 1fr));gap:8px">${groups.map(renderGroup).join('')}</div>` +
    `</div>`;
  return el;
}

function fillInBlock(items: { it: ExamItem; no: number }[], colW: number, T: ResolvedTypography): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};color:#111;padding:2px 0 10px;`;
  const cols = colW >= 460 && items.length >= 2 ? 2 : 1;
  const fs = Math.max(12.5, T.stem - 1);
  const rows = items
    .map(({ it, no }) => {
      const sc = cleanScore(it.score);
      const scText = sc != null ? `<span style="font-size:${Math.max(10, T.info - 1)}px;color:#444;margin-left:2px">（${formatScore(sc)}分）</span>` : '';
      return (
        `<div style="display:flex;align-items:flex-end;gap:6px;min-height:34px;padding:4px 2px">` +
        `<span style="font-family:'Times New Roman',serif;font-weight:700;font-size:${fs}px;white-space:nowrap">${no}.${scText}</span>` +
        `<span style="flex:1;border-bottom:1px solid #111;height:1px;margin-bottom:3px"></span>` +
        `</div>`
      );
    })
    .join('');

  el.innerHTML =
    `<div style="border:1.5px solid #111">` +
    `<div style="background:#f3f3f3;border-bottom:1px solid #111;padding:4px 10px;display:flex;align-items:center;justify-content:space-between">` +
    `<span style="font-family:${HEAD_FONT};font-size:${Math.max(12, T.heading - 2)}px;font-weight:600">填空题作答区</span>` +
    `<span style="font-size:${Math.max(9.5, T.info - 1.5)}px;color:#333">请用 0.5mm 黑色签字笔书写</span>` +
    `</div>` +
    `<div style="padding:6px 12px 12px;display:grid;grid-template-columns:repeat(${cols}, minmax(0, 1fr));gap:6px 20px">${rows}</div>` +
    `</div>`;
  return el;
}

function subjectiveBlock(
  it: ExamItem,
  no: number,
  g: SheetGeometry,
  T: ResolvedTypography,
  figures?: ReadonlyMap<string, string>,
): HTMLElement {
  const el = document.createElement('div');
  el.style.cssText = `font-family:${FONT};color:#111;padding:2px 0 10px;`;
  const sc = cleanScore(it.score);
  const scText = sc != null ? `（${formatScore(sc)}分）` : '';
  const lines = it.answerLines > 0 ? it.answerLines : 7;
  const boxH = Math.min(Math.round(g.colH * 0.72), Math.max(150, Math.round(lines * Math.max(24, T.lineGap * 0.88))));

  const img = it.question.figure?.image;
  const figUrl = img ? figures?.get(img.assetId) : undefined;
  let figHtml = '';
  if (figUrl && img) {
    const s = normalizeFigureScale(img.scale);
    const maxH = Math.round(Math.min(132, g.figureMaxH * 0.5) * s);
    figHtml =
      `<div style="float:right;margin:2px 0 6px 12px;padding:3px;border:1px solid #e2e2e2;background:#fff">` +
      `<img src="${figUrl}" alt="题图" style="display:block;max-width:${Math.round(g.colW * 0.36)}px;max-height:${maxH}px;object-fit:contain" />` +
      `</div>`;
  }

  const headFs = Math.max(13, T.stem);
  el.innerHTML =
    `<div style="border:1.5px solid #111;min-height:${boxH}px;display:flex;flex-direction:column;justify-content:space-between;background:#fff">` +
    `<div style="padding:7px 10px 6px;flex:1">` +
    figHtml +
    `<div style="font-size:${headFs}px;line-height:1.5"><b style="font-family:'Times New Roman',serif">${no}.</b>${esc(scText)}</div>` +
    `<div style="font-size:${Math.max(12, headFs - 1)}px;color:#333;margin-top:4px">解：</div>` +
    `</div>` +
    `<div style="border-top:1px dashed #bdbdbd;padding:2px 8px;text-align:center;font-size:9.5px;color:#555">请在各题目的答题区域内作答，超出黑色矩形边框限定区域的答案无效</div>` +
    `</div>`;
  return el;
}

/** 绘制四角 OMR 机读定位黑块。 */
function drawOmrAnchors(ctx: CanvasRenderingContext2D, g: SheetGeometry) {
  const m = 14;
  const w = 11;
  const h = 6;
  ctx.save();
  ctx.fillStyle = '#111111';
  const pts: [number, number][] = [
    [m, m],
    [g.pageW - m - w, m],
    [m, g.pageH - m - h],
    [g.pageW - m - w, g.pageH - m - h],
  ];
  for (const [x, y] of pts) ctx.fillRect(x * PX, y * PX, w * PX, h * PX);
  ctx.restore();
}

function drawMarker(ctx: CanvasRenderingContext2D, text: string, right: number, y: number) {
  ctx.save();
  ctx.font = `${11 * PX}px ${FONT}`;
  ctx.fillStyle = '#444';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  ctx.fillText(text, right * PX, y * PX);
  ctx.restore();
}

export function buildAnswerSheetBlocks(
  p: ExamPaper,
  g: SheetGeometry,
  figures?: ReadonlyMap<string, string>,
): { el: HTMLElement; keepWithNext?: boolean; label?: string; ref?: string }[] {
  const T = resolveTypography(p.typography);
  const nos = displayNumbers(p);
  const out: { el: HTMLElement; keepWithNext?: boolean; label?: string; ref?: string }[] = [
    { el: sheetHeaderBlock(p, g.colW, T), ref: 'header' },
  ];

  const objectives: { it: ExamItem; no: number }[] = [];
  const fillIns: { it: ExamItem; no: number }[] = [];
  const subjectives: { it: ExamItem; no: number }[] = [];

  // 按全卷显示题号顺序归类到答题卡三大功能区
  const ordered = [...p.items].sort((a, b) => (nos.get(a.id) ?? 0) - (nos.get(b.id) ?? 0));
  for (const it of ordered) {
    const no = nos.get(it.id) ?? 0;
    if (it.question.type === '单选' || it.question.type === '多选' || it.question.type === '判断') {
      objectives.push({ it, no });
    } else if (it.question.type === '填空') {
      fillIns.push({ it, no });
    } else {
      subjectives.push({ it, no });
    }
  }

  if (objectives.length) {
    out.push({ el: objectiveBlock(objectives, g.colW, T), label: '选择题填涂区', ref: objectives[0].it.id });
  }
  if (fillIns.length) {
    out.push({ el: fillInBlock(fillIns, g.colW, T), label: '填空题作答区', ref: fillIns[0].it.id });
  }
  for (const { it, no } of subjectives) {
    out.push({ el: subjectiveBlock(it, no, g, T, figures), label: `第 ${no} 题作答区`, ref: it.id });
  }
  return out;
}

/** 渲染答题卡分页结果（实时预览与 PDF 导出共用）。 */
export async function renderAnswerSheetPages(
  p: ExamPaper,
  onProgress?: (msg: string) => void,
  figures?: ReadonlyMap<string, string>,
  opts: { cache?: BlockCache; signal?: { cancelled: boolean } } = {},
): Promise<PaperPages> {
  if (!p.items.length) throw new Error('试卷还没有题目');
  // 答题卡使用四角 OMR 定位块与顶部考生信息/条形码区，不占左侧装订密封条
  const layout = { ...normalizeLayout(p.layout), sealLine: false };
  const g = sheetGeometry(layout, 'student');
  const colW = g.colW;
  const { default: html2canvas } = await import('html2canvas');
  await fontsReady();
  const blocks = buildAnswerSheetBlocks(p, g, figures);
  const { root, dispose } = offscreen(colW);
  const rendered: { canvas: HTMLCanvasElement; scale: number; h: number }[] = [];
  try {
    for (const b of blocks) root.append(b.el);
    await imagesReady(root);
    const cache = opts.cache;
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
      onProgress?.(`正在排版答题卡 ${i + 1}/${blocks.length}…`);
      const h = Math.max(1, Math.ceil(b.el.getBoundingClientRect().height));
      const scale = Math.max(0.5, Math.min(PX, 30000 / h));
      const canvas = await html2canvas(b.el, { scale, backgroundColor: '#ffffff', logging: false, windowWidth: colW, width: colW, height: h });
      const r = { canvas, scale, h };
      rendered.push(r);
      if (cache) {
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(key, r);
      }
    }
    if (cache) for (const k of [...cache.keys()]) if (!used.has(k)) cache.delete(k);
  } finally {
    dispose();
  }

  const lblocks: LBlock[] = blocks.map((b, i) => ({ h: rendered[i].h, keepWithNext: b.keepWithNext }));
  const logical = layoutPages(lblocks, g.colH, () => -1, { contH: CONT_H, minSlice: Math.min(200, g.colH * 0.3) });
  const cols = g.size.columns;
  const sheets = groupIntoSheets(logical, cols);
  const title = p.title.trim() || '试卷';
  const pages: string[] = [];
  const regions: PageRegion[][] = [];
  const page = document.createElement('canvas');
  page.width = g.pageW * PX;
  page.height = g.pageH * PX;
  const ctx = page.getContext('2d')!;

  sheets.forEach((sheet, si) => {
    onProgress?.(`正在生成答题卡第 ${si + 1}/${sheets.length} 张…`);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, page.width, page.height);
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
        ctx.drawImage(r.canvas, 0, sy, r.canvas.width, sh, col.x * PX, dy * PX, col.w * PX, (sh / r.scale) * PX);
        const ref = blocks[pl.block].ref;
        if (ref) regs.push({ x: col.x, y: dy, w: col.w, h: sh / r.scale, ref });
        if (pl.contBefore) drawMarker(ctx, `（接上栏 · ${label}）`, col.x + col.w, dy - CONT_H / 2);
        if (pl.contAfter) drawMarker(ctx, `（${label}续下栏）`, col.x + col.w, dy + (pl.y1 - pl.y0) + CONT_H / 2);
      }
      // 栏底页码
      ctx.save();
      ctx.font = `${10.5 * PX}px ${FONT}`;
      ctx.fillStyle = '#333';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const n = si * cols + ci + 1;
      const cx = cols > 1 ? col.x + col.w / 2 : g.pageW / 2;
      const t = Array.from(title).slice(0, cols > 1 ? 16 : 24).join('');
      const label = cols > 1 ? `${t} · 答题卡　第 ${n} 页（共 ${logical.length} 页）` : `${t} · 答题卡　第 ${n} 页 / 共 ${logical.length} 页`;
      ctx.fillText(label, cx * PX, g.footerY * PX);
      ctx.restore();
    });
    drawOmrAnchors(ctx, g);
    pages.push(page.toDataURL('image/jpeg', 0.92));
  });
  page.width = page.height = 0;
  return { kind: 'student', pages, title, size: g.size, logicalPages: logical.length, regions, pageW: g.pageW, pageH: g.pageH };
}
