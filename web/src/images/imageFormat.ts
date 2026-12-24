// 插图导入的纯逻辑（不依赖 DOM，可在 Node 下验证）：
// - 按文件头魔数识别格式（不信任扩展名与 MIME），只接受 PNG / JPEG / WebP / GIF；SVG 等一律拒绝
// - 从文件头读出像素尺寸，在解码前拦下超大图片，避免浏览器解码时卡死或内存暴涨
// - 计算压缩后的存储尺寸与放入视口的世界尺寸

export type RasterKind = 'png' | 'jpeg' | 'webp' | 'gif';

/** 原始文件大小上限 */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** 原图像素上限（解码前按文件头判断） */
export const MAX_SOURCE_PIXELS = 50_000_000;
export const MAX_SOURCE_SIDE = 20_000;
/** 存储时的长边上限：投屏/板书阅读足够清晰，又不会让本机存储迅速膨胀 */
export const STORE_MAX_SIDE = 2400;
/** 压缩后单张图片存储上限 */
export const MAX_STORED_BYTES = 8 * 1024 * 1024;
/** 一次最多插入的图片数 */
export const MAX_FILES_PER_INSERT = 10;

export const ACCEPT_ATTR = 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif';

export class ImageImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageImportError';
  }
}

const ascii = (b: Uint8Array, off: number, s: string) => {
  if (b.length < off + s.length) return false;
  for (let i = 0; i < s.length; i++) if (b[off + i] !== s.charCodeAt(i)) return false;
  return true;
};

/** 按魔数判断格式；无法识别返回 null（包括 SVG、HEIC、BMP、PDF 等）。 */
export function sniffKind(head: Uint8Array): RasterKind | null {
  if (head.length >= 8 && head[0] === 0x89 && ascii(head, 1, 'PNG') && head[4] === 0x0d && head[5] === 0x0a) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (ascii(head, 0, 'RIFF') && ascii(head, 8, 'WEBP')) return 'webp';
  if (ascii(head, 0, 'GIF87a') || ascii(head, 0, 'GIF89a')) return 'gif';
  return null;
}

/** 识别失败时给出友好的原因（例如 SVG/HEIC）。 */
export function describeUnsupported(name: string, mime: string, head: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(head.slice(0, 256)).trimStart().toLowerCase();
  const lower = name.toLowerCase();
  if (mime === 'image/svg+xml' || lower.endsWith('.svg') || text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg')))
    return `「${name}」是 SVG 矢量图。为安全起见不直接导入 SVG（其中可能含脚本），请先另存为 PNG 再插入。`;
  if (/hei[cf]/.test(mime) || /\.(heic|heif)$/.test(lower) || (ascii(head, 4, 'ftyp') && /hei|mif1|msf1/.test(text.slice(8, 12))))
    return `「${name}」是 HEIC 照片，浏览器通常无法直接读取。请在手机/电脑上导出为 JPEG 后再插入。`;
  return `「${name}」不是支持的图片格式。目前支持 PNG、JPEG、WebP、GIF（GIF 只取第一帧）。`;
}

const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u24le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);

/**
 * 从文件头读出像素尺寸（不解码）。读不到返回 null（调用方在解码后再校验一次）。
 * JPEG 需要扫描到 SOF 段，调用方应传入足够长的头部（建议 ≥ 256KB，或整个文件）。
 */
export function readDimensions(kind: RasterKind, b: Uint8Array): { width: number; height: number } | null {
  try {
    switch (kind) {
      case 'png':
        if (b.length >= 24 && ascii(b, 12, 'IHDR')) return { width: u32be(b, 16), height: u32be(b, 20) };
        return null;
      case 'gif':
        if (b.length >= 10) return { width: u16le(b, 6), height: u16le(b, 8) };
        return null;
      case 'webp': {
        if (b.length < 30) return null;
        if (ascii(b, 12, 'VP8X')) return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
        if (ascii(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a)
          return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
        if (ascii(b, 12, 'VP8L') && b[20] === 0x2f) {
          const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
          return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
        }
        return null;
      }
      case 'jpeg': {
        let o = 2;
        while (o + 9 < b.length) {
          if (b[o] !== 0xff) {
            o++;
            continue;
          }
          const m = b[o + 1];
          if (m === 0xff) {
            o++;
            continue;
          }
          if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) {
            o += 2;
            continue;
          }
          const len = u16be(b, o + 2);
          // SOF0..SOF15（排除 DHT C4、JPG C8、DAC CC）
          if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: u16be(b, o + 7), height: u16be(b, o + 5) };
          if (len < 2) return null;
          o += 2 + len;
        }
        return null;
      }
    }
  } catch {
    return null;
  }
}

/** 尺寸校验，返回错误文案或 null。 */
export function checkDimensions(name: string, d: { width: number; height: number }): string | null {
  if (!(d.width > 0 && d.height > 0)) return `「${name}」的图片尺寸无效，可能已损坏。`;
  if (d.width > MAX_SOURCE_SIDE || d.height > MAX_SOURCE_SIDE || d.width * d.height > MAX_SOURCE_PIXELS)
    return `「${name}」像素过大（${d.width}×${d.height}）。请先缩小到 ${MAX_SOURCE_PIXELS / 1e6 | 0} 百万像素以内再插入。`;
  return null;
}

export function checkFileSize(name: string, bytes: number): string | null {
  if (bytes <= 0) return `「${name}」是空文件。`;
  if (bytes > MAX_FILE_BYTES) return `「${name}」有 ${(bytes / 1024 / 1024).toFixed(1)} MB，超过 ${MAX_FILE_BYTES / 1024 / 1024} MB 上限。请先压缩后再插入。`;
  return null;
}

/** 存储尺寸：长边不超过 STORE_MAX_SIDE，等比缩小，不放大。 */
export function storeSize(w: number, h: number, maxSide = STORE_MAX_SIDE): { width: number; height: number } {
  const k = Math.min(1, maxSide / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
}

/**
 * 放入视口时的世界尺寸：不超过可见区域的 60%（按当前缩放换算成世界坐标），
 * 也不超过图片以 1 CSS 像素 = 1 世界单位时的原始大小（小图不被放大发虚）。
 */
export function placeSize(
  natural: { width: number; height: number },
  viewWorld: { w: number; h: number },
  dpr = 1,
): { w: number; h: number } {
  const nw = natural.width / Math.max(1, Math.min(dpr, 2));
  const nh = natural.height / Math.max(1, Math.min(dpr, 2));
  const k = Math.min(1, (viewWorld.w * 0.6) / nw, (viewWorld.h * 0.6) / nh);
  return { w: nw * k, h: nh * k };
}

/** 存储编码：JPEG 原图保持 JPEG；其余（可能含透明/线稿）用 PNG。 */
export function preferredOutput(kind: RasterKind): 'image/png' | 'image/jpeg' {
  return kind === 'jpeg' ? 'image/jpeg' : 'image/png';
}

/** 收集板书元素引用的图片资源 id（防御脏数据）。 */
export function assetIdsOf(elements: readonly unknown[]): string[] {
  const out = new Set<string>();
  for (const e of elements) {
    const el = e as { kind?: unknown; assetId?: unknown } | null;
    if (el && (el.kind === 'image' || el.kind === 'creation') && typeof el.assetId === 'string' && el.assetId) out.add(el.assetId);
  }
  return [...out];
}

/** 资源 id 内嵌创建时间（36 进制毫秒），清理无引用资源时无需把图片读进内存即可判断年龄。 */
export function makeAssetId(rand: string, now = Date.now()): string {
  return `a_${now.toString(36)}_${rand}`;
}

export function assetIdTime(id: string): number | null {
  const m = /^a_([0-9a-z]{6,10})_/.exec(id);
  if (!m) return null;
  const t = parseInt(m[1], 36);
  return Number.isFinite(t) && t > 0 ? t : null;
}

/** 无引用资源至少保留这么久才清理：其他标签页可能刚插入还没保存，或仍在撤销历史里 */
export const ASSET_GC_MIN_AGE_MS = 7 * 24 * 3600 * 1000;

/** 是否可以清理：未被引用、id 能解析出创建时间且足够旧。解析不了的一律保留。 */
export function canCollectAsset(id: string, referenced: ReadonlySet<string>, now = Date.now()): boolean {
  if (referenced.has(id)) return false;
  const t = assetIdTime(id);
  return t !== null && now - t >= ASSET_GC_MIN_AGE_MS;
}
