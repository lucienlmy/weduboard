import { createServer, type ServerResponse } from 'node:http';
// npm run build && npm run check:embed. Uses local Chrome and a disposable DB.
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
const dir = mkdtempSync(join(tmpdir(), 'wedu-embed-'));
let pending: ServerResponse | undefined;
let requestBody: Record<string, unknown> = {};
const mock = createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', chunk => { body += chunk; });
  req.on('end', () => { requestBody = JSON.parse(body); pending = res; });
});
await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
const address = mock.address();
assert.ok(address && typeof address === 'object');
Object.assign(process.env, {
  WEDUBOARD_ENV_FILE: join(dir, 'none'),
  WEDUBOARD_ACCESS_CODES: '',
  WEDUBOARD_AI_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1',
  WEDUBOARD_AI_API_KEY: 'mock',
  WEDUBOARD_AI_MODEL: 'fixture',
  WEDUBOARD_AI_STREAM: 'true',
});
const { startServer } = await import('../server/src/start.ts');
const service = await startServer({ host: '127.0.0.1', port: 0, logger: false, dbPath: join(dir, 'lesson.sqlite') });
const base = 'http://127.0.0.1:' + service.port;
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' },
);
try {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const p = await ctx.newPage();
  const errors: string[] = [];
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => {
    if (m.type() === 'error' && m.text().includes('Content Security Policy')) errors.push(m.text());
  });
  p.setDefaultTimeout(5500);
  const button = (label: string) => p.getByRole('button', { name: label, exact: true });
  const click = (s: string) => button(s).click();
  const frame = (page: Page) => page.frameLocator('.lesson-frame').frameLocator('iframe');
  const f = frame(p);
  await p.goto(base);
  await p.locator('.board-canvas').waitFor();
  await p.waitForTimeout(500);
  if (await button('跳过').isVisible()) await click('跳过');
  await click('AI 创作');
  await p.getByText(/一次函数模板/).click();
  await click('使用模板创建');
  await f.locator('output').waitFor();
  const slider = f.locator('input[type="range"]').first();
  await f.locator('[data-edu-slider="light"]').first().waitFor();
  const fill = () => slider.evaluate(el => el.style.getPropertyValue('--edu-fill'));
  assert.equal(await fill(), '60%');
  await slider.press('ArrowRight');
  assert.equal(await fill(), '61%');
  await f.getByText('重置').click();
  await f.locator('input[style*="--edu-fill: 60%"]').waitFor();
  assert.equal(await fill(), '60%');
  // 运行中新增的深色滑块与直接写 value 的动画都应同步填充。
  await slider.evaluate(el => {
    const group = el.ownerDocument.createElement('div');
    group.style.background = '#152439';
    group.innerHTML = '<input type="range" min="-2" max="2" value="0" id="probe">';
    el.ownerDocument.body.append(group);
  });
  const probe = f.locator('#probe[data-edu-slider="dark"]');
  await probe.waitFor();
  await probe.evaluate(el => { (el as HTMLInputElement).value = '1'; });
  await f.locator('#probe[style*="--edu-fill: 75%"]').waitFor();
  await probe.evaluate(el => el.parentElement!.remove());
  console.log('✓ 课件滑块主题、键盘、重置、动态控件与程序赋值同步');
  // 课件重绘时改变被观察元素的尺寸，不能触发 ResizeObserver 循环警告。
  const widths = await f.locator('output').evaluate(() => new Promise<number[]>(resolve => {
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;width:100px;height:1px';
    document.body.append(box);
    const seen: number[] = [];
    const observer = new ResizeObserver(([entry], self) => {
      seen.push(entry.contentRect.width);
      if (seen.length === 1) box.style.width = '130px';
      else {
        self.disconnect();
        box.remove();
        resolve(seen);
      }
    });
    observer.observe(box);
  }));
  assert.deepEqual(widths, [100, 130]);
  assert.equal(await p.locator('.lesson-error').count(), 0);
  console.log('✓ 课件尺寸回调中调整布局不会误报脚本错误');
  for (const width of [1366, 1041, 390]) {
    await p.setViewportSize({width, height: width===390 ? 844 : 768});
    await p.waitForTimeout(260);
    assert.equal(await p.locator('.creation-studio').evaluate(el => el.scrollWidth <= el.clientWidth + 1), true);
    assert.ok((await p.locator('.lesson-frame').boundingBox())!.height > 200);
    if (width === 390) {
      await click('课件库');
      await p.locator('.studio-work').first().waitFor();
      await click('收起课件库');
    } else {
      const library = (await p.locator('.studio-library').boundingBox())!;
      const area = (await p.locator('.creation-studio main').boundingBox())!;
      assert.ok(area.width > library.width && area.x + area.width <= library.x + 1);
    }
  }
  await p.setViewportSize({width:1366,height:768});
  await p.getByLabel('搜索课件').fill('找不到的课件');
  await p.getByText('没有匹配的课件').waitFor();
  await click('清空搜索');
  await click('放大主图');
  assert.equal(await p.getByLabel('课件需求').inputValue(), '放大主图');
  await p.getByLabel('课件需求').fill('');
  console.log('✓ 三栏预览、窄屏课件库、搜索、快捷修改');
  await p.locator('.studio-work').first().waitFor();
  const download = p.waitForEvent('download');
  await click('导出 HTML');
  const file = join(dir, '一次 函数.html');
  await (await download).saveAs(file);
  await f.locator('output').evaluate(() => {
    window.dispatchEvent(new ErrorEvent('error', { message: '课件脚本测试异常' }));
  });
  await p.locator('.lesson-error').filter({ hasText: '课件脚本测试异常' }).waitFor();
  await click('源码');
  const editor = p.getByLabel('演示源码');
  await editor.fill((await editor.inputValue()).replace('斜率与截距', '对比斜率'));
  await click('保存新版');
  await f.getByText('对比斜率', { exact: false }).first().waitFor();
  await p.locator('summary').filter({ hasText: '历史版本' }).click();
  await p.locator('details button').filter({ hasText: 'v1' }).click();
  await click('恢复此版');
  await p.getByText('历史版本 · v3').waitFor();
  await click('插入白板');
  const drag = async (x: number, y: number, dx: number, dy: number) => {
    await p.mouse.move(x, y);
    await p.mouse.down();
    await p.mouse.move(x + dx, y + dy, { steps: 10 });
    await p.mouse.up();
    await p.waitForTimeout(90);
  };
  await p.getByRole('button', { name: /^平移/ }).first().click();
  const cover = p.locator('.lesson-launch');
  const checkCover = async (title: string) => {
    const launch = cover.last();
    await launch.waitFor();
    assert.equal(await launch.getAttribute('title'), title);
    const box = (await launch.boundingBox())!;
    // 圆钮四个轴向边缘在点击区内，两条对角线上的角点在圆外。
    const samples = await p.locator('.board-canvas').evaluate((node, b) => {
      const canvas = node as HTMLCanvasElement;
      const rect = canvas.getBoundingClientRect();
      const ctx = canvas.getContext('2d')!;
      return [[0, .91], [0, -.91], [.91, 0], [-.91, 0], [.86, .86], [-.86, -.86]].map(([dx, dy]) => {
        const x = (b.x + b.width * (1 + dx) / 2 - rect.left) * canvas.width / rect.width;
        const y = (b.y + b.height * (1 + dy) / 2 - rect.top) * canvas.height / rect.height;
        return ctx.getImageData(x, y, 1, 1).data[1] > 190;
      });
    }, box);
    assert.deepEqual(samples.slice(0, 4), [true, true, true, true]);
  };
  await checkCover('一次函数 · 斜率与截距');
  // 预览中浅色的坐标网格应出现在封面里。
  await p.waitForTimeout(100);
  const graph = await cover.boundingBox();
  assert.ok(graph);
  const light = await p.locator('.board-canvas').evaluate((node, b) => {
    const canvas = node as HTMLCanvasElement;
    const rect = canvas.getBoundingClientRect();
    const scale = canvas.width / rect.width;
    return canvas.getContext('2d')!.getImageData((b.x - b.width - rect.left) * scale, (b.y - rect.top) * scale, 1, 1).data[0];
  }, graph);
  assert.ok(light > 145);
  const origin = (await cover.boundingBox())!;
  await drag(origin.x - 80, origin.y + 40, 68, 21);
  assert.ok(Math.abs((await cover.boundingBox())!.x - origin.x - 68) < 1);
  await drag(origin.x + 68 + origin.width/2, origin.y + 21 + origin.height/2, -68, -21);
  assert.ok(Math.abs((await cover.boundingBox())!.x - origin.x) < 1);
  await click('开始互动');
  await f.locator('output').waitFor();
  await f.locator('input').first().press('ArrowRight');
  const grip=button('移动互动演示');
  const handle=(await grip.boundingBox())!;
  const frameBox=async () => (await p.locator('.lesson-frame').boundingBox())!;
  const initial=await frameBox();
  await drag(handle.x+22,handle.y+14,72,25);
  assert.ok(Math.abs((await frameBox()).x-initial.x-72)<1);
  assert.ok(Math.abs((await frameBox()).y-initial.y-25)<1);
  assert.equal(await f.locator('output').innerText(),'y = 1.1x');
  await p.keyboard.press('Control+z');
  await p.waitForTimeout(90);
  assert.ok(Math.abs((await frameBox()).x-initial.x)<1);
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const control = (await p.locator('[data-corner="' + corner + '"]').boundingBox())!;
    const west = corner[1] === 'w', north = corner[0] === 'n';
    await drag(control.x + 15, control.y + 15, west ? 80 : -80, north ? 48 : -48);
    const box = await frameBox();
    assert.ok(box.width < initial.width - 35 && box.height < initial.height - 20);
    assert.ok(Math.abs(box.x - initial.x + (west ? box.width - initial.width : 0)) < 1);
    assert.ok(Math.abs(box.y - initial.y + (north ? box.height - initial.height : 0)) < 1);
    assert.equal(await f.locator('output').innerText(), 'y = 1.1x');
    await p.keyboard.press('Control+z');
    await p.waitForTimeout(90);
    assert.ok(Math.abs((await frameBox()).width - initial.width) < 1);
  }
  await drag(65,330,38,24);
  assert.ok(Math.abs((await frameBox()).x-initial.x-38)<1);
  await drag(103,354,-38,-24);
  console.log('✓ 平移工具拖动课件和空白、播放按钮区分点击与拖动、互动手柄移动、四角缩放、状态保留与撤销');
  await click('全屏');
  await click('还原');
  await click('批注');
  await p.mouse.move(440, 330);
  await p.mouse.down();
  await p.mouse.move(525, 412, { steps: 12 });
  await p.mouse.up();
  await click('继续互动');
  await click('退出互动');
  await p.waitForTimeout(1400);
  const board = JSON.parse(
    String(service.repo.db.prepare('SELECT data FROM boards ORDER BY updated_at DESC').get()?.data),
  );
  assert.ok(board.elements.some((e: any) => e.kind === 'stroke'));
  assert.equal(board.elements.find((e: any) => e.kind === 'creation')?.title, '一次函数 · 斜率与截距');
  assert.ok(!JSON.stringify(board).includes('<script>'));
  const coverId = board.elements.find((e: any) => e.kind === 'creation').assetId;
  assert.match(coverId, /^a_/);
  const asset = service.repo.db.prepare('SELECT mime,width,height,bytes FROM assets WHERE id=?').get(coverId);
  assert.ok(asset && asset.mime === 'image/jpeg' && Number(asset.bytes) > 1024);
  assert.ok(Number(asset.width) <= 960 && Number(asset.height) <= 960);
  const { exportData } = await import('../server/src/storage/backup.ts');
  const backup = JSON.parse(exportData(service.repo));
  const saved = backup.payload.tables.assets.find((row: { id: string }) => row.id === coverId);
  assert.equal(Buffer.from(saved.data, 'base64').length, asset.bytes);
  // 模拟旧版本保存的白板，仅保留版本引用。
  delete board.elements.find((e: any) => e.kind === 'creation').title;
  service.repo.db.prepare('UPDATE boards SET data=? WHERE id=?').run(JSON.stringify(board), board.id);
  await p.reload();
  await p.locator('.lesson-launch[title="一次函数 · 斜率与截距"]').waitFor();
  console.log('✓ 封面播放区域等比绘制、标题保存及旧白板标题恢复');
  await click('开始互动');
  await f.locator('output').waitFor();
  await click('退出互动');
  await click('AI 创作');
  await p.locator('.studio-work').first().click();
  await p.locator('summary').filter({ hasText: '历史版本' }).click();
  await p.locator('details button').filter({ hasText: 'v1' }).click();
  await f.locator('output').waitFor();
  await click('插入白板');
  const project = await ctx.newPage();
  project.setDefaultTimeout(5000);
  await project.goto(base + '/?projector=1');
  await p.locator('.lesson-launch').last().click();
  await frame(project).locator('output').waitFor();
  await f.locator('input').first().press('ArrowRight');
  await frame(project).getByText('y = 1.1x').waitFor();
  await p.bringToFront();
  const opened = p.locator('[data-active-lesson]');
  const right = opened.first(), left = opened.nth(1);
  const shrink = async (slot: typeof right, corner: 'nw' | 'ne') => {
    await p.waitForTimeout(300);
    const handle = (await slot.locator('[data-corner="' + corner + '"]').boundingBox())!;
    const box = (await slot.locator('.lesson-frame').boundingBox())!;
    await drag(handle.x + 15, handle.y + 15, box.width * (corner === 'nw' ? .57 : -.57), box.height * .57);
  };
  await shrink(right, 'nw');
  await click('开始互动');
  const second = left.frameLocator('.lesson-frame').frameLocator('iframe');
  await second.locator('output').waitFor();
  await shrink(left, 'ne');
  await second.locator('input').first().press('ArrowLeft');
  const first = right.frameLocator('.lesson-frame').frameLocator('iframe');
  assert.equal(await first.locator('output').innerText(), 'y = 1.1x');
  assert.equal(await second.locator('output').innerText(), 'y = 0.9x');
  const projection = project.locator('[data-active-lesson]');
  await projection.nth(1).frameLocator('.lesson-frame').frameLocator('iframe').getByText('y = 0.9x').waitFor();
  for (const slot of [left, right]) {
    const bar = (await slot.locator('.lesson-tools').boundingBox())!;
    const box = (await slot.locator('.lesson-frame').boundingBox())!;
    assert.ok(Math.abs(bar.y + bar.height - box.y) < 12);
    assert.ok(Math.abs(bar.x + bar.width / 2 - box.x - box.width / 2) < 2);
  }
  await left.getByText('批注').click();
  assert.equal(await right.locator('.lesson-stage.is-ink').count(), 0);
  await left.getByText('继续互动').click();
  await right.getByText('全屏').click();
  await right.getByText('还原').click();
  assert.equal(await second.locator('output').innerText(), 'y = 0.9x');
  await left.getByText('退出互动').click();
  assert.equal(await first.locator('output').innerText(), 'y = 1.1x');
  await projection.nth(1).waitFor({state:'detached'});
  console.log('✓ 双课件独立操作、随课件定位的工具栏、全屏还原、单独退出和双屏同步');
  await click('退出互动');
  await frame(project).locator('output').waitFor({ state: 'detached' });
  await project.close();
  await click('AI 创作');
  await p.locator('.studio-create textarea').fill('后台演示');
  await click('快速生成演示');
  await p.getByRole('status').filter({hasText:'等待模型返回'}).waitFor();
  assert.ok(pending);
  const result = JSON.stringify({ title: '后台完成', html:
    '<style>body{margin:0}main{width:1100px;height:1050px;display:grid;align-content:space-between;background:#123;color:white}</style>' +
    '<main><strong>平抛运动</strong><canvas width="1100" height="800"></canvas><button onclick="this.textContent=42">后台作品</button></main>' });
  const chunk=(content:string)=>'data: '+JSON.stringify({ choices: [{delta:{content}}] })+'\n\n';
  pending.setHeader('content-type','text/event-stream');
  assert.equal(requestBody.max_tokens, undefined);
  assert.equal(requestBody.max_completion_tokens, undefined);
  pending.write(chunk('<thi') + chunk('nk>hidden content'));
  await p.locator('.gen-model').getByText('fixture').waitFor();
  await p.locator('.gen-model strong').filter({hasText:/≈.*[0-9] token\/s/}).waitFor();
  assert.equal(await p.locator('.gen-answer').count(), 0);
  pending.write(chunk('</think>') + chunk(result.slice(0,50)));
  await p.locator('.gen-answer').filter({hasText:'body{margin'}).waitFor();
  await p.locator('.gen-info').getByText('50').waitFor();
  await click('后台运行');
  await p.locator('.creation-pill').getByText(/50 字符/).waitFor();
  await p.getByText('课件后台生成中').waitFor();
  await p.reload();
  await p.getByText('课件后台生成中').waitFor();
  await click('查看进度');
  await p.locator('.gen-answer').filter({hasText:'body{margin'}).waitFor();
  pending.write(chunk(result.slice(50, -5)));
  await p.locator('.gen-answer').filter({hasText:'平抛运动'}).waitFor();
  assert.equal(await p.locator('.gen-answer canvas').count(), 0);
  assert.ok(!(await p.locator('.gen-answer').innerText()).includes('hidden content'));
  await click('关闭创作');
  await p.getByText('课件后台生成中').waitFor();
  assert.ok(pending);
  pending.end(chunk(result.slice(-5)) + 'data: [DONE]\n\n');
  await button('打开课件').waitFor();
  await p.reload();
  await click('打开课件');
  const checkFit = async () => {
    const control = f.getByText('后台作品');
    await control.waitFor();
    // 两层 iframe 通过 postMessage 异步完成测量和缩放。
    const deadline = Date.now() + 2500;
    for (;;) {
      await p.waitForTimeout(100);
      const outer = await frameBox();
      const bottom = await control.boundingBox();
      assert.ok(outer && bottom);
      if (bottom.y + bottom.height <= outer.y + outer.height + 1 &&
          bottom.x + bottom.width <= outer.x + outer.width + 1) return;
      assert.ok(Date.now() < deadline, JSON.stringify({outer,bottom}));
    }
  };
  await checkFit();
  await click('插入白板');
  await p.waitForTimeout(150);
  await checkCover('后台完成');
  const beforeEdit = await cover.last().boundingBox();
  const count = await cover.count();
  await click('编辑课件');
  await p.getByLabel('课件标题').waitFor();
  assert.equal(await p.getByLabel('课件标题').inputValue(), '后台完成');
  await p.locator('.studio-create textarea').fill('把深色背景改为蓝色');
  const previous = pending;
  await click('AI 修改并保存新版');
  await p.getByRole('status').filter({hasText:'等待模型返回'}).waitFor();
  assert.ok(pending && pending !== previous);
  const messages = requestBody.messages as {content:string}[];
  assert.match(messages[0].content, /主图占可用空间/);
  assert.match(JSON.stringify(messages), /后台作品/);
  await click('后台运行');
  await p.getByText('课件后台生成中').waitFor();
  await p.reload();
  await p.getByText('课件后台生成中').waitFor();
  pending.setHeader('content-type','text/event-stream');
  pending.end(chunk(result.replace('后台完成', '改版演示').replace('#123', '#1464af')) + 'data: [DONE]\n\n');
  await click('打开课件');
  await f.getByText('后台作品').waitFor();
  assert.equal(await p.getByLabel('课件标题').inputValue(), '改版演示');
  await click('更新原课件');
  await checkCover('改版演示');
  assert.equal(await cover.count(), count);
  assert.deepEqual(await cover.last().boundingBox(), beforeEdit);
  console.log('✓ 实际画面缩略图、选中封面继续修改、提示词与原位更新');
  await p.locator('.lesson-launch').last().click();
  await checkFit();
  const southeast = (await p.locator('[data-corner="se"]').boundingBox())!;
  const beforeResize = await frameBox();
  await drag(southeast.x + 15, southeast.y + 15, -72, -72);
  assert.ok((await frameBox()).width < beforeResize.width - 20);
  await checkFit();
  await click('全屏');
  await checkFit();
  await click('还原');
  await checkFit();
  await f.getByText('后台作品').click();
  await f.getByText('42').waitFor();
  await click('退出互动');
  console.log('✓ 流式正文、模型与速度、超宽超高页面缩放自适应、全屏还原与底部控件交互');
  await p.locator('.creation-pill').waitFor({state:'detached'});
  await click('AI 创作');
  await p.locator('.studio-create textarea').fill('取消演示');
  await click('快速生成演示');
  await click('关闭创作');
  await p.locator('.creation-pill').getByText('取消生成').click();
  await p.locator('.creation-pill').waitFor({state:'detached'});
  assert.equal(service.repo.db.prepare("SELECT status FROM creation_jobs ORDER BY rowid DESC LIMIT 1").get()?.status,'cancelled');
  console.log('✓ 收起后继续运行、刷新恢复、查看进度、完成提醒、直达作品、后台取消');
  const questionBoard = JSON.parse(String(service.repo.db.prepare('SELECT data FROM boards ORDER BY updated_at DESC').get()?.data));
  questionBoard.elements = [];
  questionBoard.viewport = { x: 0, y: 0, zoom: 1 };
  questionBoard.cards = [{
    id: 'card_question', x: 140, y: 85, w: 380, createdAt: Date.now(), updatedAt: Date.now(),
    reviewed: false, demo: false, versions: [],
    question: {
      type: '单选', stem: '一次函数 $y=2x+1$ 的斜率是多少？',
      options: [{ label: 'A', text: '斜率为二' }, { label: 'B', text: '斜率为一' }],
      knowledgePoints: ['斜率判断'], answer: 'PRIVATE_ANSWER', explanation: 'PRIVATE_EXPLANATION',
      checks: [], sourceRegionIds: [],
      figure: { required: true, image: { assetId: coverId, origin: 'board-image', width: 960, height: 540, attachedAt: Date.now() } },
    },
  }];
  service.repo.db.prepare('UPDATE boards SET data=? WHERE id=?').run(JSON.stringify(questionBoard), questionBoard.id);
  await p.reload();
  await click('生成课件');
  await p.locator('.studio-question').getByText('斜率为二').waitFor();
  assert.ok(await p.getByLabel('附上题图').isChecked());
  await click('生成解题课件');
  await p.getByRole('status').filter({hasText:'等待模型返回'}).waitFor();
  await p.locator('.gen-top .lesson-particles').waitFor();
  await click('后台运行');
  await p.locator('.lesson-particle-source').waitFor();
  const particleBox = (await p.locator('.lesson-particle-source').boundingBox())!;
  const questionBox = (await p.locator('.qcard[data-card-id="card_question"]').boundingBox())!;
  assert.ok(Math.abs(particleBox.x - questionBox.x - questionBox.width) < 3);
  const payload = JSON.stringify(requestBody);
  assert.ok(!payload.includes('card_question'));
  for (const part of ['image_url', 'data:image/jpeg', 'y=2x+1', '斜率为一', '斜率判断']) assert.ok(payload.includes(part), part);
  assert.ok(!payload.includes('PRIVATE_') && !payload.includes(coverId));
  pending.setHeader('content-type','text/event-stream');
  pending.end(chunk(JSON.stringify({title:'互动解题',html:'<button>显示提示</button>'})) + 'data: [DONE]\n\n');
  await click('打开课件');
  await f.getByText('显示提示').waitFor();
  await click('插入白板');
  const link = p.locator('.prov-link.is-lesson path');
  await link.waitFor();
  const originalPath = await link.getAttribute('d');
  assert.ok(await link.getAttribute('stroke-dasharray'));
  await p.locator('.lesson-particle-source').waitFor({state:'detached'});
  await p.locator('.lesson-launch').last().click();
  await f.getByText('显示提示').waitFor();
  const lessonGrip = (await grip.boundingBox())!;
  await drag(lessonGrip.x+22, lessonGrip.y+14, 28, 28);
  assert.notEqual(await link.getAttribute('d'), originalPath);
  await click('退出互动');
  await p.waitForTimeout(850);
  await p.reload();
  await link.waitFor();
  console.log('✓ 后台生成粒子、题目课件点线、互动拖动跟随与刷新恢复');
  console.log('✓ 题卡预览、附图生成、隔离待审核答案、插入互动');
  await p.locator('.qcard-foot .review-check input').check();
  await click('生成课件');
  assert.ok(await p.getByLabel('参考已核对的答案与解析').isChecked());
  await p.getByLabel('附上题图').uncheck();
  await click('生成解题课件');
  await p.getByRole('status').filter({hasText:'等待模型返回'}).waitFor();
  const textPayload = JSON.stringify(requestBody);
  assert.ok(textPayload.includes('PRIVATE_ANSWER') && textPayload.includes('PRIVATE_EXPLANATION'));
  assert.ok(!textPayload.includes('image_url') && !textPayload.includes(coverId));
  pending.setHeader('content-type','text/event-stream');
  pending.end(chunk(JSON.stringify({title:'斜率判断',html:'<button>开始验算</button>'})) + 'data: [DONE]\n\n');
  await f.getByText('开始验算').waitFor();
  await click('关闭创作');
  console.log('✓ 已核对答案与解析可作参考、取消附图后走纯文本');
  const page = await ctx.newPage();
  await ctx.setOffline(true);
  await page.goto(pathToFileURL(file).href);
  const offline = page.frameLocator('iframe');
  await offline.locator('[data-edu-slider]').first().press('ArrowRight');
  assert.equal(await offline.locator('input').first().evaluate(el=>el.style.getPropertyValue('--edu-fill')), '61%');
  assert.match(await offline.locator('output').innerText(), /1\.1x/);
  assert.deepEqual(errors, []);
  console.log('✓ 生成、源码修改、版本恢复、插入、互动、全屏、批注、刷新、模拟副屏同步、断网 HTML');
} finally {
  await browser.close();
  await service.close();
  mock.closeAllConnections();
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
