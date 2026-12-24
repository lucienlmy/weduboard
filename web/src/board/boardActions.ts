// 画布元素的复制 / 剪切 / 粘贴 / 创建副本 / 叠放顺序 / 全选。快捷键、右键菜单共用。
// 剪贴板在内存中；复制时往系统剪贴板写一个标记（weduboard:elements:<token>），
// 粘贴事件据此区分「刚从白板复制的笔迹」与「系统里的图片」（图片照旧走插图流程）。
import { store } from './store';
import type { BoardElement, Vec } from './types';
import { uid } from '../lib/id';
import { CLIP_MARK, bboxOf, cloneElements, pasteOffset, reorderElements } from './arrange';

const PREFIX: Record<BoardElement['kind'], string> = { stroke: 's_', line: 'sh_', arrow: 'sh_', rect: 'sh_', ellipse: 'sh_', text: 't_', image: 'im_', creation: 'demo_' };

let clip: { els: BoardElement[]; token: string; pasted: number } | null = null;

export const hasClip = () => !!clip?.els.length;
export const clipToken = () => clip?.token ?? '';

export function copySelection(writeSystem = true): number {
  const els = store.getElements(store.selection);
  if (!els.length) return 0;
  clip = { els: JSON.parse(JSON.stringify(els)) as BoardElement[], token: uid('clip'), pasted: 0 };
  if (writeSystem) navigator.clipboard?.writeText(CLIP_MARK + clip.token).catch(() => undefined);
  return els.length;
}

export function cutSelection(): number {
  const n = copySelection();
  if (n) store.commitRemove(store.selection);
  return n;
}

/** 粘贴到 at（世界坐标，内容左上角对齐）或在原位置错开。粘贴后选中新内容。 */
export function pasteClip(at: Vec | null = null): number {
  if (!clip?.els.length) return 0;
  clip.pasted++;
  const { dx, dy } = pasteOffset(bboxOf(clip.els), at, clip.pasted);
  const els = cloneElements(clip.els, dx, dy, (k) => uid(PREFIX[k] ?? 'e_'));
  store.commitAdd(els);
  store.setSelection(els.map((e) => e.id));
  return els.length;
}

export function duplicateSelection(): number {
  const els = store.getElements(store.selection);
  if (!els.length) return 0;
  const copies = cloneElements(els, 24, 24, (k) => uid(PREFIX[k] ?? 'e_'));
  store.commitAdd(copies);
  store.setSelection(copies.map((e) => e.id));
  return copies.length;
}

export function arrangeSelection(where: 'front' | 'back'): boolean {
  const next = reorderElements(store.board.elements, store.selection, where);
  if (!next) return false;
  store.commitOrder(next);
  return true;
}

export function selectAll(): number {
  const ids = store.board.elements.map((e) => e.id);
  store.setSelection(ids);
  return ids.length;
}
