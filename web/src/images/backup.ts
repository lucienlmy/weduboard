import {packLessons} from '../creation/api';
// 备份文件中的插图与题图：导出时把当前板书引用的图片（板书元素 + 题卡题图/解析图/版本历史）以 data URL 附在 assets 字段；
// 导入时校验格式（只接受 PNG/JPEG/WebP 位图，魔数必须与声明一致）后写入本机资源库。
import type { Board } from '../board/store';
import { db, type AssetRecord } from '../persistence/storage';
import { assetIdsOf, sniffKind } from './imageFormat';
import { cardsAssetIds } from '../figures/model';

interface BackupAsset {
  mime: string;
  width: number;
  height: number;
  data: string;
}

function bytesToBase64(b: Uint8Array): string {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < b.length; i += CH) s += String.fromCharCode(...b.subarray(i, i + CH));
  return btoa(s);
}

function base64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

type Reader = (id: string) => Promise<{ blob: Blob; rec: Omit<AssetRecord, 'blob'> } | null>;

export async function exportBackup(board: Board, read: Reader): Promise<string> {
  const assets: Record<string, BackupAsset> = {};
  const missing: string[] = [];
  // 题卡里只存引用：图片本体只在备份文件顶层 assets 中出现一次
  for (const id of new Set([...assetIdsOf(board.elements), ...cardsAssetIds(board.cards)])) {
    const r = await read(id);
    if (!r) {
      missing.push(id);
      continue;
    }
    const bytes = new Uint8Array(await r.blob.arrayBuffer());
    assets[id] = { mime: r.rec.mime, width: r.rec.width, height: r.rec.height, data: `data:${r.rec.mime};base64,${bytesToBase64(bytes)}` };
  }
  if (missing.length) throw new Error(`有 ${missing.length} 张图片未能从本机读取，备份会缺图`);
  const { tutorial: _t, ...rest } = board;
  void _t;
  const lessons = board.elements.some(e=>e.kind==='creation') ? await packLessons(board) : [];
  return JSON.stringify({ ...rest, ...(Object.keys(assets).length ? {assets} : {}), ...(lessons.length ? {lessons} : {}) });
}

const OK_MIME: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

/** 写入备份中的图片资源，返回被跳过（无效）的数量。已存在的同 id 资源不覆盖。 */
export async function importBackupAssets(raw: unknown): Promise<number> {
  if (!raw || typeof raw !== 'object') return 0;
  let skipped = 0;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    const a = v as Partial<BackupAsset> | null;
    const m = typeof a?.data === 'string' ? /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(a.data) : null;
    if (!/^a_[\w-]+$/.test(id) || !m) {
      skipped++;
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(m[2]);
    } catch {
      skipped++;
      continue;
    }
    if (sniffKind(bytes.subarray(0, 32)) !== OK_MIME[m[1]]) {
      skipped++;
      continue;
    }
    if (await db.getAsset(id)) continue;
    await db.putAsset({
      id,
      blob: new Blob([bytes as BlobPart], { type: m[1] }),
      mime: m[1],
      width: Number(a?.width) || 0,
      height: Number(a?.height) || 0,
      bytes: bytes.length,
      createdAt: Date.now(),
    });
  }
  return skipped;
}
