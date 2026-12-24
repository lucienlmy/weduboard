// Isolated API, migration, cancellation and backup checks. No external requests.
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const dir = mkdtempSync(join(tmpdir(), 'wedu-creation-'));
const path = join(dir, 'test.sqlite');
const longHtml = '<button>重置</button><!--' + 'x'.repeat(160_000) + '-->';
let calls = 0;
const mock = createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => (text += chunk));
  req.on('end', () => {
    calls++;
    const body = JSON.parse(text);
    const system = body.messages.find((m: { role: string }) => m.role === 'system').content;
    assert.match(system, /禁止使用装饰性左边框/);
    assert.match(system, /移除旧版内容块的装饰性左边框/);
    assert.ok(!('max_tokens' in body || 'max_completion_tokens' in body));
    assert.equal(body.response_format.json_schema.schema.properties.html.maxLength, undefined);
    if (text.includes('WAIT')) return;
    assert.ok(text.includes('一次函数'));
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ title: '已修改', html: longHtml }) } }],
      }),
    );
  });
});
await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
const addr = mock.address();
assert.ok(addr && typeof addr === 'object');
Object.assign(process.env, {
  WEDUBOARD_ENV_FILE: join(dir, 'none'),
  WEDUBOARD_AI_BASE_URL: 'http://127.0.0.1:' + addr.port + '/v1',
  WEDUBOARD_AI_MODEL: 'mock',
  WEDUBOARD_AI_API_KEY: 'fake-key',
  WEDUBOARD_AI_STREAM: 'false',
  WEDUBOARD_AI_RESPONSE_FORMAT: 'json_schema',
  // 旧环境中的预算配置不能重新引入上限。
  WEDUBOARD_AI_MAX_TOKENS: '8000',
  WEDUBOARD_AI_MAX_TOKENS_CAP: '32000',
  WEDUBOARD_AI_REASONING_HEADROOM: '8000',
  WEDUBOARD_ACCESS_CODES: 'local-test',
  WEDUBOARD_DB_PATH: path,
});
const { openDatabase } = await import('../server/src/storage/sqlite.ts');
const { Repo } = await import('../server/src/storage/repo.ts');
const { buildApp } = await import('../server/src/app.ts');
const { exportData, importData } = await import('../server/src/storage/backup.ts');
const { packLessons } = await import('../web/src/creation/api.ts');
const { setTransport } = await import('../web/src/persistence/api.ts');
const repo = new Repo(openDatabase(path), { dbPath: path });
const other = new Repo(openDatabase(':memory:'));
const app = await buildApp(repo, { logger: false, serveWeb: false });
const root = '/api/data/creations';
const headers = { 'x-access-code': 'local-test' };
async function request(method: 'POST' | 'GET' | 'DELETE', suffix = '', payload?: object, expected = 200) {
  const r = await app.inject({ url: root + suffix, method, headers, payload });
  assert.equal(r.statusCode, expected, r.body.slice(0, 300));
  return r.json();
}
async function task(payload: object) {
  const id = randomUUID();
  await request('POST', '/jobs', { ...payload, id });
  const get = () => request('GET', '/jobs/' + id);
  for (let i = 0; i < 100; i++) {
    const job = await get();
    if (job.status !== 'running') return job;
    await delay(30);
  }
  throw Error('job timeout');
}
try {
  assert.equal((await app.inject({ url: root })).statusCode, 401);
  const seed = { mode: 'linear', prompt: '一次函数', compare: true };
  const a = await task(seed);
  assert.equal(a.status, 'done', a.error);
  assert.deepEqual(
    a.events.map((e: { phase: string }) => e.phase),
    ['prepare', 'validate', 'package', 'done'],
  );
  const stream = await app.inject({
    url: root + '/jobs/' + a.id + '/events',
    headers: { ...headers, 'last-event-id': String(a.events[1].seq) },
  });
  assert.match(stream.body, /"phase":"done"/);
  assert.doesNotMatch(stream.body, /"phase":"validate"/);
  await request('POST', '/jobs', { ...seed, id: a.id });
  await request('POST', '/jobs', { ...seed, id: a.id, k: 3 }, 409);
  assert.equal((await request('GET')).length, 1);
  const v = await request('GET', '/versions/' + a.result);
  assert.ok(v.html.includes('保留对照'));
  const exported = await request('GET', '/versions/' + v.id + '?export=1');
  assert.match(exported.document, /sandbox="allow-scripts"/);
  assert.equal(readdirSync(path + '.lessons').length, 1);
  const ai = await task({ mode: 'ai', prompt: '改为按钮', parent: v.id });
  assert.equal(ai.status, 'done', ai.error);
  assert.equal(calls, 1);
  assert.equal((await request('GET', '/versions/' + ai.result)).html, longHtml);
  assert.equal((await request('GET','/background'))[0].result, ai.result);
  await request('POST','/jobs/'+ai.id+'/seen',{});
  assert.deepEqual(await request('GET','/background'), []);
  const restored = await task({ mode: 'restore', parent: v.id, prompt: '恢复' });
  assert.equal(restored.status, 'done');
  assert.equal((await request('GET', '/versions/' + restored.result)).digest, v.digest);
  assert.equal(readdirSync(path + '.lessons').length, 2);
  const invalid = await task({ mode: 'edit', prompt: '外链', html: '<button>test</button><iframe></iframe>' });
  assert.equal(invalid.status, 'failed');
  const id = randomUUID();
  await request('POST', '/jobs', { id, mode: 'ai', prompt: 'WAIT' });
  await request('DELETE', '/jobs/' + id);
  assert.equal((await request('GET', '/jobs/' + id)).status, 'cancelled');
  const data = exportData(repo);
  assert.ok(!data.includes('fake-key') && !data.includes('WAIT'));
  assert.equal(importData(other, JSON.parse(data)).added.creation_versions, 3);
  assert.equal(importData(other, JSON.parse(data)).added.creation_versions, 0);
  const old = JSON.parse(data);
  delete old.payload.tables.creation_versions;
  old.checksum = createHash('sha256').update(JSON.stringify(old.payload)).digest('hex');
  assert.equal(importData(other, old).added.creation_versions, 0);
  setTransport(async (url) => {
    const r = await app.inject({ url, headers });
    return new Response(r.body, { status: r.statusCode });
  });
  const rows = await packLessons({
    elements: [
      { kind: 'creation', versionId: v.id },
      { kind: 'creation', versionId: v.id },
    ],
  } as any);
  assert.equal(rows.length, 1);
  assert.equal((await request('POST', '/import', rows))[v.id], v.id);
  await request('POST', '/import', [{ ...v, html: '<button>tampered</button>' }], 400);
  repo.db.prepare("UPDATE creation_jobs SET status='running' WHERE id=?").run(id);
  await app.close();
  const restart = await buildApp(repo, { logger: false, serveWeb: false });
  assert.equal(repo.db.prepare('SELECT status FROM creation_jobs WHERE id=?').get(id)?.status, 'interrupted');
  await restart.close();
  console.log('✓ 认证、模板、幂等、AI 修改、回退、去重、取消、备份、新旧恢复、中断处理');
} finally {
  setTransport(null);
  await app.close();
  repo.db.close();
  other.db.close();
  mock.closeAllConnections();
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
