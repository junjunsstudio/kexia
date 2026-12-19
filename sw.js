// Service Worker：快取 App 外殼讓它可離線開啟。
// OCR 引擎/模型不在預快取清單內；只有使用者主動用圖片匯入課表時才會下載，
// 之後由瀏覽器 HTTP 快取保存，可在 App 設定中清除 OCR 快取。
const CACHE = 'class-photo-organizer-shell-v11';
const SHELL = [
  '.', 'index.html', 'css/styles.css',
  'js/app.js', 'js/core.js', 'js/db.js', 'js/ocr.js', 'js/backup.js',
  'manifest.webmanifest', 'icon.svg',
];
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE && !/tesseract|ocr/i.test(k)).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return; // 跨網域（OCR CDN）不攔截
  // stale-while-revalidate：先回快取（快、離線可用），同時背景更新，避免版本卡死
  event.respondWith(
    caches.match(event.request).then(cached => {
      const network = fetch(event.request).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(event.request, copy));
        return res;
      }).catch(() => cached || caches.match('index.html'));
      return cached || network;
    })
  );
});
