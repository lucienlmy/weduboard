import { mkdirSync, readFileSync, renameSync, writeFileSync, rmSync, readdirSync, lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ApiError } from '../errors.js';
import type { Repo } from '../storage/repo.js';
import { digest } from './model.js';
import { standalone } from './vendor/index.mjs';

// HTML 源码在 SQLite 中随版本备份。派生的离线文件按内容去重，丢失时直接重建。
function directory(repo: Repo) {
  return repo.dbPath && repo.dbPath !== ':memory:' ? repo.dbPath + '.lessons' : null;
}
export function offlineFile(repo: Repo, html: string) {
  const document = standalone(html) as string;
  const dir = directory(repo);
  if (!dir) return document;
  const path = join(dir, digest(html) + '.html');
  const temp = join(dir, randomUUID() + '.tmp');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (lstatSync(dir).isSymbolicLink()) throw Error();
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size === Buffer.byteLength(document) && readFileSync(path, 'utf8') === document)
      return document;
    writeFileSync(temp, document, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
    return document;
  } catch {
    throw new ApiError('STORAGE_ERROR', '无法写入离线课件，请检查数据目录空间与权限。', 507);
  } finally {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* 稍后清理 */
    }
  }
}

export function pruneFiles(repo: Repo) {
  const dir = directory(repo);
  if (!dir) return;
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const used = repo.db.prepare('SELECT 1 FROM creation_versions WHERE digest=? LIMIT 1');
    for (const name of readdirSync(dir)) {
      if (!/^(?:[a-f0-9]{64}\.html|[a-f0-9-]{36}\.tmp)$/.test(name)) continue;
      if (name.endsWith('.html') && used.get(name.slice(0, 64))) continue;
      const path = join(dir, name);
      if (lstatSync(path).mtimeMs < Date.now() - 86400000) rmSync(path, { force: true });
    }
  } catch {
    /* 清理失败不阻塞旧板书启动 */
  }
}
