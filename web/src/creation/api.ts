import { getAccessCode } from '../ai/api';
import { getJson, sendJson, isOffline } from '../persistence/api';
import { db } from '../persistence/db';
import type { Question } from '../ai/types';
import type { Board } from '../board/store';

export type Summary = {
  id: string;
  work: string;
  parent: string | null;
  title: string;
  prompt: string;
  mode: 'ai' | 'linear' | 'edit' | 'restore';
  created: number;
  bytes: number;
};
export type Origin = { boardId: string; cardId: string };
export type Version = Omit<Summary, 'bytes'> & { html: string; digest: string; origin?: Origin };
export type Input = {
  mode: Summary['mode'];
  prompt: string;
  parent?: string;
  html?: string;
  title?: string;
  origin?: Origin;
  question?: Pick<Question, 'type' | 'stem' | 'options' | 'knowledgePoints'> & {
    figure?: string;
    figureId?: string;
    requiresFigure?: boolean;
    reference?: Pick<Question, 'answer' | 'explanation'>;
  };
  compare?: boolean;
  k?: number;
  b?: number;
};
export type Progress = {
  started: number; chars: number; attempts: number; repair: boolean;
  revision: number; model: string; speed: number | null; estimated: boolean; preview?: string;
};

export async function watchProgress(id: string, signal: AbortSignal, update: (p: Progress) => void) {
  const code = getAccessCode();
  const res = await fetch('/api/data' + root + '/jobs/' + id + '/events', {
    signal, headers: code ? { 'X-Access-Code': code } : {},
  });
  if (!res.ok || !res.body) return;
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  while (!signal.aborted) {
    const { done, value } = await reader.read();
    if (done) return;
    const events = (buffer + value).split('\n\n');
    buffer = events.pop()!;
    for (const event of events) {
      const prefix = 'event: progress\ndata: ';
      if (event.startsWith(prefix)) update(JSON.parse(event.slice(prefix.length)));
    }
  }
}
export type Job = {
  progress?: Progress;
  id: string;
  status: string;
  result: string | null;
  error: string | null;
  prompt: string;
  input: Input;
  events?: { phase: string; seq: number; created: number }[];
};
export const root = '/creations';
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function requestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (x, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('');
}
export async function loadVersion(id: string) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('课件编号无效');
  const key = 'lesson:' + id;
  try {
    const v = await getJson<Version>(root + '/versions/' + id);
    void db.setMeta(key, v).catch(() => {});
    return v;
  } catch (e) {
    if (isOffline(e)) {
      const v = await db.getMeta<Version>(key);
      if (v) return v;
    }
    throw e;
  }
}
export async function packLessons(board: Board) {
  const ids = new Set(board.elements.flatMap((el) => (el.kind === 'creation' ? [el.versionId] : [])));
  return Promise.all([...ids].map(loadVersion));
}
export async function importLessons(board: Board, rows: unknown) {
  if (!Array.isArray(rows) || !rows.length) return;
  const mapping = await sendJson<Record<string, string>>(root + '/import', 'POST', rows);
  for (const el of board.elements)
    if (el.kind === 'creation' && Object.hasOwn(mapping, el.versionId)) el.versionId = mapping[el.versionId];
}
export type CardSource = { id: string; question: Question; reviewed: boolean; number: number };
export function openStudio(point = '', id?: string, target?: string, card?: CardSource) {
  window.dispatchEvent(new CustomEvent('wedu:studio', { detail: { point, id, target, card } }));
}
