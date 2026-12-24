import { Script } from 'node:vm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ApiError } from '../errors.js';
import { branchSchema } from '../schemas.js';
import { ASSET_ID_RE } from '../storage/repo.js';
import { validateDemo } from './vendor/index.mjs';

export const uuid = z.string().uuid();
export const title = z.string().trim().min(1).max(80);
export const prompt = z.string().trim().min(1).max(4000);
export const digest = (html: string) => createHash('sha256').update(html).digest('hex');
export function checked(html: string) {
  try {
    validateDemo(html);
    // 只做语法检查，服务端绝不运行课件脚本。
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
    if (scripts.length !== (html.match(/<script\b/gi) || []).length) throw Error('演示脚本未闭合');
    for (const script of scripts) new Script(script[1], { filename: 'lesson.js' });
    return html;
  } catch (e) {
    throw new ApiError('BAD_REQUEST', (e as Error).message);
  }
}
export const version = z
  .object({
    id: uuid,
    work: uuid,
    parent: uuid.nullable(),
    title,
    prompt,
    html: z.string().min(1),
    created: z.number().int().nonnegative(),
    digest: z.string().length(64),
    mode: z.enum(['linear', 'ai', 'edit', 'restore']),
  })
  .refine((v) => digest(v.html) === v.digest);
export type Version = z.infer<typeof version>;
export const input = z.object({
  id: uuid,
  parent: uuid.optional(),
  prompt,
  mode: z.enum(['linear', 'ai', 'edit', 'restore']),
  title: title.optional(),
  html: z.string().optional(),
  origin: z.object({ boardId: z.string().min(1).max(128), cardId: z.string().min(1).max(128) }).optional(),
  question: branchSchema.shape.question.extend({
    figure: z.string().max(1500).optional(),
    figureId: z.string().regex(ASSET_ID_RE).optional(),
    requiresFigure: z.boolean().optional(),
    reference: z.object({ answer: z.string().max(1500), explanation: z.string().max(4000) }).optional(),
  }).optional(),
  compare: z.boolean().optional(),
  k: z.number().min(-5).max(5).optional(),
  b: z.number().min(-5).max(5).optional(),
});
export type Input = z.infer<typeof input>;
export const insertVersion =
  'INSERT INTO creation_versions(id,work,parent,title,prompt,html,created,digest,mode) VALUES (?,?,?,?,?,?,?,?,?)';
export function values(v: Version) {
  return [v.id, v.work, v.parent, v.title, v.prompt, v.html, v.created, v.digest, v.mode];
}
