// A pinned source snapshot keeps standalone installs independent of sibling repos.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const source = resolve(process.env.EDULAB_ROOT || fileURLToPath(new URL('../../edulab/', import.meta.url)));
const vendor = fileURLToPath(new URL('../server/src/creation/vendor/', import.meta.url));
const sync = process.argv.includes('--sync');
// 同步时只移除上游对单份课件的字数限制，保留完整的内容检查。
function snapshot(path, file) {
  const source = readFileSync(path);
  if (file !== 'index.mjs') return source;
  const marker = '// WeduBoard: removed the per-lesson character limit.';
  return Buffer.from(source.toString('utf8')
    .replace('export function validateDemo(html) {', marker + '\nexport function validateDemo(html) {')
    .replace(' || html.length > 150000', '')
    .replace('演示为空或超过 15 万字符', '演示为空'));
}
if (sync || existsSync(resolve(source, 'packages/interactive/index.mjs'))) {
  for (const file of ['LICENSE', 'NOTICE', 'index.mjs', 'sliders.mjs', 'sliders.d.mts']) {
    const path = resolve(source, file.startsWith('sliders.') || file === 'index.mjs' ? 'packages/interactive/' + file : file);
    const target = resolve(vendor, file);
    const expected = snapshot(path, file);
    if (sync) writeFileSync(target, expected);
    assert.deepEqual(expected, readFileSync(target), file + ' 不一致，请核对 EduLab 版本后同步。');
  }
  console.log('✓ 已核对 EduLab 运行时源码及授权文件');
}
const { linearDemo, standalone, validateDemo } = await import('../server/src/creation/vendor/index.mjs');
const output = standalone(linearDemo(2, 1, true));
assert.ok(output.includes('保留对照') && output.includes('sandbox="allow-scripts"'));
assert.ok(output.includes('data-edu-slider'));
assert.throws(() => linearDemo(100, 1));
assert.throws(() => validateDemo('   '));
const long = '<button>开始</button>' + 'x'.repeat(160_000);
assert.equal(validateDemo(long), long);
assert.throws(() => validateDemo(long + '<iframe></iframe>'));
assert.throws(() => validateDemo('<button></button><script src="remote.js"></script>'));
console.log('✓ 独立课件 HTML 契约');
