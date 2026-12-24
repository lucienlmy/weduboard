// 最小离线缓存：让白板在断网时也能打开、书写（数据本就在 IndexedDB）。
// /api 永不缓存——AI 功能明确依赖网络。
const CACHE = 'weduboard-shell-v6';

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(['/', '/favicon.svg'])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  // 视频拖动进度条会发起 Range 请求，交给服务器处理，避免向 Cache 写入部分响应。
  if (req.destination === 'video' || req.headers.has('range')) return;

  if (req.mode === 'navigate' && url.pathname !== '/lesson-frame.html') {
    // 页面：网络优先，离线时回退到缓存的应用外壳
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put('/', copy));
          return res;
        })
        .catch(() => caches.match('/')),
    );
    return;
  }
  // 静态资源（文件名带哈希）：缓存优先
  e.respondWith(
    caches.match(req).then(
      (hit) =>
        hit ||
        fetch(req).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        }),
    ),
  );
});
