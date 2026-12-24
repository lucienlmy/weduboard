// 插图与题卡连线的纯逻辑验证（Node + 模拟 IndexedDB；不启动浏览器、不触碰真实用户数据）。
// 用法：npm run check:images
// 覆盖：格式识别/拒绝 SVG、文件头尺寸、尺寸限制、放置尺寸；等比缩放；v2→v3 升级不丢板书与试卷；
//       图片资源只在内存→先写图片再写板书；跨板不串图、无引用清理；连线随拖动的临时位移/缩放实时计算。
import assert from 'node:assert/strict';
import { createFakeIndexedDB } from './lib/fake-idb.mjs';

const idb = createFakeIndexedDB();
(globalThis as Record<string, unknown>).indexedDB = idb;
const src = (p: string) => new URL(`../web/src/${p}`, import.meta.url).href;

const fmt = await import(src('images/imageFormat.ts'));
const geo = await import(src('board/geometry.ts'));
const links = await import(src('cards/links.ts'));

let n = 0;
const ok = (name: string) => console.log(`✔ ${++n}. ${name}`);
const bytes = (...xs: (number | string)[]) => {
  const out: number[] = [];
  for (const x of xs) if (typeof x === 'string') for (const c of x) out.push(c.charCodeAt(0));
  else out.push(x);
  return new Uint8Array(out);
};

// ---------- 格式识别 ----------
{
  const png = bytes(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 'IHDR', 0, 0, 0x07, 0x80, 0, 0, 0x04, 0x38);
  assert.equal(fmt.sniffKind(png), 'png');
  assert.deepEqual(fmt.readDimensions('png', png), { width: 1920, height: 1080 });
  const gif = bytes('GIF89a', 0x40, 0x01, 0xf0, 0x00);
  assert.equal(fmt.sniffKind(gif), 'gif');
  assert.deepEqual(fmt.readDimensions('gif', gif), { width: 320, height: 240 });
  // JPEG：APP1(EXIF) 段后跟 SOF0
  const jpg = bytes(0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 'Exif', 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 0x03);
  assert.equal(fmt.sniffKind(jpg), 'jpeg');
  assert.deepEqual(fmt.readDimensions('jpeg', jpg), { width: 4000, height: 3000 });
  const webp = bytes('RIFF', 0, 0, 0, 0, 'WEBP', 'VP8X', 10, 0, 0, 0, 0, 0, 0, 0, 0x7f, 0x07, 0x00, 0x37, 0x04, 0x00);
  assert.equal(fmt.sniffKind(webp), 'webp');
  assert.deepEqual(fmt.readDimensions('webp', webp), { width: 1920, height: 1080 });
  ok('PNG / JPEG(含 EXIF 段) / WebP / GIF 按魔数识别，并从文件头读出像素尺寸');

  const svg = new TextEncoder().encode('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.equal(fmt.sniffKind(svg), null);
  assert.match(fmt.describeUnsupported('x.png', 'image/png', svg), /SVG/);
  assert.equal(fmt.sniffKind(new TextEncoder().encode('<html><img src=x onerror=alert(1)>')), null);
  ok('SVG（即使改名为 .png）与 HTML 等非位图被拒绝，并给出友好原因');

  assert.ok(fmt.checkDimensions('a', { width: 30000, height: 10 }));
  assert.ok(fmt.checkDimensions('a', { width: 9000, height: 9000 }));
  assert.equal(fmt.checkDimensions('a', { width: 4000, height: 3000 }), null);
  assert.ok(fmt.checkFileSize('a', 0));
  assert.ok(fmt.checkFileSize('a', fmt.MAX_FILE_BYTES + 1));
  assert.deepEqual(fmt.storeSize(4000, 3000), { width: 2400, height: 1800 });
  assert.deepEqual(fmt.storeSize(300, 200), { width: 300, height: 200 });
  const ps = fmt.placeSize({ width: 2400, height: 1800 }, { w: 1000, h: 600 }, 1);
  assert.ok(Math.abs(ps.w / ps.h - 4 / 3) < 1e-9 && ps.h <= 360 + 1e-9 && ps.w <= 600 + 1e-9);
  const small = fmt.placeSize({ width: 200, height: 100 }, { w: 1000, h: 600 }, 2);
  assert.deepEqual(small, { w: 100, h: 50 });
  ok('超大像素/超大文件/空文件被拦下；存储长边压到 2400；放入视口不超过 60% 且保持比例、小图不放大');
}

// ---------- 等比缩放 ----------
{
  const img = { id: 'i1', kind: 'image', x: 100, y: 100, w: 200, h: 100, assetId: 'a_1', naturalW: 400, naturalH: 200, createdAt: 0 } as const;
  const r = geo.resizeImageFromCorner(img, 'se', { x: 500, y: 150 }, 12);
  assert.deepEqual([r.x, r.y, r.w, r.h], [100, 100, 400, 200]);
  const l = geo.resizeImageFromCorner(img, 'nw', { x: 200, y: 180 }, 12);
  assert.equal(l.x + l.w, 300);
  assert.equal(l.y + l.h, 200);
  assert.ok(Math.abs(l.w / l.h - 2) < 1e-9);
  const tiny = geo.resizeImageFromCorner(img, 'se', { x: -999, y: -999 }, 12);
  assert.ok(tiny.h >= 12 - 1e-9 && Math.abs(tiny.w / tiny.h - 2) < 1e-9);
  assert.deepEqual(geo.elementBBox(img), { minX: 100, minY: 100, maxX: 300, maxY: 200 });
  assert.equal(geo.translateElement(img, 5, -5).x, 105);
  ok('插图角点等比缩放：对角固定、比例不变、不会缩成一点；包围盒与平移正确');
}

// ---------- 数据库 v2 → v3：只新增 assets，原板书与试卷原样保留 ----------
const board = (id: string, els: unknown[] = []) => ({ schema: 1, id, title: id, elements: els, cards: [], viewport: { x: 0, y: 0, zoom: 1 }, createdAt: 1, updatedAt: 1 });
{
  const st = idb._get('weduboard');
  st.version = 2;
  st.stores.set('boards', { keyPath: 'id', data: new Map([['b_old', board('b_old', [{ id: 's1', kind: 'stroke' }])]]) });
  st.stores.set('snapshots', { data: new Map() });
  st.stores.set('meta', { data: new Map([['lastBoardId', 'b_old']]) });
  st.stores.set('papers', { keyPath: 'id', data: new Map([['p1', { id: 'p1', title: '期中卷' }]]) });
}
const { db } = await import(src('persistence/db.ts'));
{
  const b = await db.getBoard('b_old');
  assert.equal(b.elements.length, 1);
  assert.equal((await db.getPaper('p1')).title, '期中卷');
  assert.equal(await db.getMeta('lastBoardId'), 'b_old');
  const st = idb._get('weduboard');
  assert.equal(st.version, 4);
  assert.ok(st.stores.has('assets'));
  assert.ok(st.stores.has('outbox'));
  ok('v2 → v4 升级：新增 assets、outbox 库，已有板书、试卷、lastBoardId 原样保留');
}

// ---------- 资源：先写图片再写板书；跨板不串图；无引用清理 ----------
{
  const assets = await import(src('images/assets.ts'));
  const rec = (id: string) => ({ id, blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), mime: 'image/png', width: 1, height: 1, bytes: 3, createdAt: Date.now() });
  const fakeSource = {} as never;
  const imgEl = (id: string, assetId: string) => ({ id, kind: 'image', x: 0, y: 0, w: 10, h: 10, assetId, naturalW: 1, naturalH: 1, createdAt: 0 });

  assets.registerAsset(rec('a_one'), fakeSource);
  const elsA = [imgEl('i1', 'a_one')];
  assert.equal(assets.hasUnsavedAssets(elsA), true);
  assert.equal(await db.getAsset('a_one'), undefined, '插入后、保存前（例如临时画布）不得写库');
  await assets.persistBoardAssets(elsA);
  const got = await db.getAsset('a_one');
  assert.ok(got && got.blob instanceof Blob && got.blob.size === 3, '资源以 Blob 存入 assets 库');
  assert.equal(assets.hasUnsavedAssets(elsA), false);
  // 板书 JSON 只含 assetId，不含图片数据
  await db.putBoard(board('b_a', elsA));
  const saved = JSON.stringify(await db.getBoard('b_a'));
  assert.ok(saved.includes('a_one') && !saved.includes('base64'));
  ok('插图先只在内存；保存时先写资源（Blob）再写板书，板书记录只含 assetId、不含 base64');

  assets.registerAsset(rec('a_two'), fakeSource);
  await assets.persistBoardAssets([imgEl('i2', 'a_two')]);
  await db.putBoard(board('b_b', [imgEl('i2', 'a_two')]));
  assert.deepEqual(fmt.assetIdsOf((await db.getBoard('b_a')).elements), ['a_one']);
  assert.deepEqual(fmt.assetIdsOf((await db.getBoard('b_b')).elements), ['a_two']);
  ok('不同板书的插图使用各自独立的资源 id，互不串图');

  // 孤立资源：一个足够旧、一个刚创建（可能是别的标签页刚插入还没保存）、一个 id 无法解析时间
  const old = fmt.makeAssetId('old1', Date.now() - fmt.ASSET_GC_MIN_AGE_MS - 1000);
  const recent = fmt.makeAssetId('new1');
  await db.putAsset(rec(old));
  await db.putAsset(rec(recent));
  await db.putAsset(rec('a_orphan'));
  assets.registerAsset(rec('a_fresh'), fakeSource);
  await db.putAsset(rec('a_fresh'));
  await db.deleteBoard('b_b');
  const removed = await assets.collectGarbage([]);
  const keys = await db.listAssetKeys();
  assert.ok(keys.includes('a_one'), '仍被板书引用的资源保留');
  assert.ok(keys.includes('a_fresh'), '内存中尚可能用到的资源保留');
  assert.ok(keys.includes('a_two'), 'a_two 仍在内存缓存（当前会话可能撤销回来），保留');
  assert.ok(keys.includes(recent), '刚创建的无引用资源保留（其他标签页可能还没保存）');
  assert.ok(keys.includes('a_orphan'), '无法判断创建时间的资源保留');
  assert.ok(!keys.includes(old), '足够旧且无引用的资源被清理');
  assert.equal(removed, 1);
  assert.equal(fmt.assetIdTime(fmt.makeAssetId('x', 1_700_000_000_000)), 1_700_000_000_000);
  ok('删除板书后只清理「无引用且超过 7 天」的资源；当前板书、撤销历史、内存中与新近资源一律保留');

  const raw = [{ kind: 'image', assetId: 'a_x' }, { kind: 'image' }, null, { kind: 'stroke', assetId: 'a_y' }, { kind: 'image', assetId: 'a_x' }];
  assert.deepEqual(fmt.assetIdsOf(raw), ['a_x']);
  assert.deepEqual(fmt.assetIdsOf([...raw, {kind:'creation', assetId:'a_cover'}, {kind:'creation'}]), ['a_x', 'a_cover']);
  ok('脏数据中的图片引用被安全忽略');
}

// ---------- 撤销历史中的插图引用 ----------
{
  const { BoardStore } = await import(src('board/store.ts'));
  const s = new BoardStore();
  const el = { id: 'i9', kind: 'image', x: 0, y: 0, w: 10, h: 10, assetId: 'a_nine', naturalW: 1, naturalH: 1, createdAt: 0 };
  s.commitAdd([el]);
  s.commitUpdate([{ ...el, w: 20, h: 20 }]);
  s.commitRemove(['i9']);
  assert.equal(s.board.elements.length, 0);
  assert.deepEqual(fmt.assetIdsOf(s.sessionElements()), ['a_nine'], '删除后仍在撤销历史中，资源必须保留');
  s.undo();
  assert.equal(s.board.elements[0].w, 20);
  s.undo();
  assert.equal(s.board.elements[0].w, 10);
  assert.ok(!JSON.stringify(s.sessionElements()).includes('base64'));
  ok('插入/缩放/删除各记一步撤销；撤销历史只引用 assetId');
}

// ---------- 题卡连线：两端随临时位移实时更新 ----------
{
  const stroke = { id: 's1', kind: 'stroke', points: [[0, 0, 0.5], [100, 50, 0.5]], color: '#000', size: 2, pressure: false, createdAt: 0 };
  const img = { id: 'i1', kind: 'image', x: 0, y: 100, w: 100, h: 50, assetId: 'a_1', naturalW: 1, naturalH: 1, createdAt: 0 };
  const byId = new Map<string, unknown>([['s1', stroke], ['i1', img]]);
  const card = { id: 'c1', x: 300, y: 0, w: 380, source: { elementIds: ['s1', 'i1'] } };
  const base = links.linkGeometry(card, byId, { moving: null });
  assert.ok(base);
  assert.equal(base.tx, 300);
  assert.equal(base.ty, 24);
  assert.equal(base.sx, 102); // stroke bbox 外扩 size
  // 拖动题卡中（未提交）：题卡端跟随
  const drag = links.linkGeometry(card, byId, { moving: null, cards: new Map([['c1', { dx: 40, dy: 70 }]]) });
  assert.equal(drag.tx, 340);
  assert.equal(drag.ty, 94);
  assert.equal(drag.sx, base.sx);
  ok('拖动题卡时（未松手）连线的题卡端按瞬时位移更新，来源端不动');

  // 拖动来源笔迹中：来源端跟随，只移动了其中一个元素时包围盒按当前有效位置合并
  const mv = links.linkGeometry(card, byId, { moving: { ids: new Set(['s1', 'i1']), dx: 50, dy: 10 } });
  assert.equal(mv.sx, base.sx + 50);
  assert.equal(mv.sy, base.sy + 10);
  const part = links.linkGeometry(card, byId, { moving: { ids: new Set(['i1']), dx: 0, dy: 100 } });
  assert.equal(part.sy, (-2 + 250) / 2);
  // 缩放来源图片中
  const big = links.linkGeometry(card, byId, { moving: null, overrides: new Map([['i1', { ...img, w: 200, h: 100 }]]) });
  assert.equal(big.sx, 200);
  ok('拖动/缩放来源笔迹或图片时，连线来源端按当前有效变换计算（含部分元素移动）');

  // 同时拖动题卡与来源；多题卡各自独立
  const card2 = { id: 'c2', x: 300, y: 400, w: 380, source: { elementIds: ['s1'] } };
  const lv = { moving: { ids: new Set(['s1']), dx: 10, dy: 0 }, cards: new Map([['c2', { dx: -5, dy: 5 }]]) };
  assert.equal(links.linkGeometry(card, byId, lv).tx, 300);
  assert.equal(links.linkGeometry(card2, byId, lv).tx, 295);
  assert.equal(links.linkGeometry(card2, byId, lv).sx, 112);
  ok('多题卡/多连线：每条线只受自己题卡与来源的临时位移影响');

  // 来源全部被删 → 不画；部分被删 → 按剩余元素
  assert.equal(links.linkGeometry(card, new Map(), { moving: null }), null);
  assert.equal(links.linkGeometry({ ...card, source: undefined }, byId, { moving: null }), null);
  assert.equal(links.linkGeometry(card, new Map([['i1', img]]), { moving: null }).sx, 100);
  // 题卡被拖到来源左侧：改为来源左边 → 题卡右边
  const left = links.linkGeometry({ ...card, x: -600 }, byId, { moving: null });
  assert.equal(left.sx, -2);
  assert.equal(left.tx, -600 + 380);
  ok('来源已全部删除或无来源时不渲染悬挂连线；题卡拖到左侧时连线换边');
}

console.log(`\n全部 ${n} 项通过`);
process.exit(0);
