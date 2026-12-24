import { getImageSource } from '../images/assets';
import type { CreationEl } from '../board/types';

// 画布封面与上层播放按钮共用同一套坐标，缩放时保持圆形和点击范围对齐。
export function coverLayout(w: number, h: number) {
  const unit = Math.min(w / 620, h / 480);
  return { x: w / 2, y: h * 0.39, radius: 54 * unit, unit };
}

function titleLines(ctx: CanvasRenderingContext2D, title: string, width: number) {
  const lines: string[] = [];
  let line = '';
  for (const char of title) {
    if (ctx.measureText(line + char).width > width) {
      if (lines.length) {
        const chars = Array.from(line);
        while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop();
        return [...lines, chars.join('') + '…'];
      }
      lines.push(line);
      line = '';
    }
    line += char;
  }
  return [...lines, line];
}

export function drawCover(ctx: CanvasRenderingContext2D, el: CreationEl, title?: string, showImage = true) {
  const { w, h } = el;
  const { x, y, radius, unit } = coverLayout(w, h);
  ctx.save();
  ctx.translate(el.x, el.y);
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#10343e');
  bg.addColorStop(1, '#125654');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);
  ctx.textBaseline = 'middle';
  const image = showImage && el.assetId ? getImageSource(el.assetId).source : undefined;
  if (image) {
    const scale = Math.min(w / image.width, h / image.height);
    const iw = image.width * scale, ih = image.height * scale;
    ctx.drawImage(image, (w - iw) / 2, (h - ih) / 2, iw, ih);
    const shade = ctx.createLinearGradient(0, 0, 0, h);
    shade.addColorStop(0, 'rgba(4,20,29,.08)');
    shade.addColorStop(.52, 'rgba(4,20,29,.12)');
    shade.addColorStop(.82, 'rgba(4,20,29,.87)');
    shade.addColorStop(1, 'rgba(4,20,29,.96)');
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, w, h);
  } else {
    ctx.textAlign = 'left';
    ctx.fillStyle = '#abe7d4';
    ctx.font = '600 ' + 21 * unit + 'px system-ui';
    ctx.fillText('WeduBoard   /   互动演示', 34 * unit, 42 * unit);
  }
  ctx.beginPath();
  ctx.arc(x, y, radius + 10 * unit, 0, Math.PI * 2);
  ctx.fillStyle = image ? '#06272e66' : '#abf7da1a';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#b8f0d9';
  ctx.fill();
  ctx.fillStyle = '#123e42';
  ctx.beginPath();
  ctx.moveTo(x - 13 * unit, y - 23 * unit);
  ctx.lineTo(x + 24 * unit, y);
  ctx.lineTo(x - 13 * unit, y + 23 * unit);
  ctx.fill();

  ctx.textAlign = 'center';
  ctx.fillStyle = '#fff';
  ctx.font = 'bold ' + 40 * unit + 'px system-ui';
  const name = typeof title === 'string' && title.trim() ? title.trim().replace(/\s+/g, ' ') : '互动演示';
  const lines = titleLines(ctx, name, w * 0.88);
  const center = image ? h - (lines.length > 1 ? 78 : 52) * unit : h * 0.68;
  lines.forEach((line, i) => ctx.fillText(line, x, center + (i - (lines.length - 1) / 2) * 52 * unit));
  if (!image) {
    ctx.fillStyle = '#bce8de';
    ctx.font = 22 * unit + 'px system-ui';
    ctx.fillText('点击播放或双击封面开始互动', x, h - 50 * unit);
  }
  ctx.restore();
}
