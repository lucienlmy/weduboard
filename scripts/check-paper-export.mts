// 试卷导出：只写入临时目录，模拟原生选择器，不打开系统窗口。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { pickPaperDestination } from '../web/src/export/paperDestination.ts';
import { request, setTransport } from '../web/src/persistence/api.ts';

process.env.WEDUBOARD_ACCESS_CODES = '';
const { registerPaperExport } = await import('../desktop-bun/src/bun/paperExport.ts');
const dir = await mkdtemp(join(tmpdir(), 'weduboard-paper-'));
const app = Fastify();
let picks = 0;
let cancel = false;
registerPaperExport(app, async () => {
  picks++;
  return cancel ? { ok: false, canceled: true } : { ok: true, path: dir };
});
setTransport(async (url, init) => {
  const payload = init.body instanceof Blob ? Buffer.from(await init.body.arrayBuffer()) : init.body as string;
  const res = await app.inject({ method: 'POST', url, headers: init.headers as Record<string, string>, payload });
  return new Response(res.body, { status: res.statusCode });
});

try {
  const names = ['学生版.pdf', '答题卡.pdf', '教师版.pdf'];
  const pdf = new Blob(['%PDF-1.4\n%%EOF']);
  Object.assign(globalThis, { window: { weduboardDesktop: { isDesktop: true } } });
  await assert.rejects(pickPaperDestination(['../越界.pdf']));
  await assert.rejects(pickPaperDestination(['子目录\\越界.pdf']));
  assert.equal(picks, 0);

  await writeFile(join(dir, names[0]), '原文件');
  const dest = await pickPaperDestination(names);
  assert.ok(dest);
  assert.equal(dest.folder, dir);
  assert.equal(picks, 1);
  const noId = await request('/paper-export/save/0', { method: 'POST', body: pdf, contentType: 'application/pdf' });
  assert.equal((await noId.json()).ok, false);
  await assert.rejects(dest.save(0, new Blob(['invalid'])));
  for (const i of names.keys()) await dest.save(i, pdf);
  await assert.rejects(dest.save(0, pdf));
  assert.equal(await readFile(join(dir, names[0]), 'utf8'), '原文件');
  for (const name of ['学生版 (1).pdf', ...names.slice(1)]) {
    assert.equal(await readFile(join(dir, name), 'utf8'), await pdf.text());
  }

  cancel = true;
  assert.equal(await pickPaperDestination(names), null);
  assert.equal((await readdir(dir)).length, 4);
  Object.assign(globalThis, { window: { showDirectoryPicker: async () => { throw new DOMException('', 'AbortError'); } } });
  assert.equal(await pickPaperDestination(names), null);
  console.log('✔ 试卷导出：整套共用目录、同名保留、取消不下载、限制文件名与写入权限');
} finally {
  setTransport(null);
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
