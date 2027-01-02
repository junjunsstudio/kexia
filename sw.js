// Service Worker：快取 App 外殼讓它可離線開啟（網頁版）。
// Android APK 走 WebView 本機資產載入，不依賴此 SW；即使 WebView 註冊了 SW，
// 資產由 App 內建提供，更新走 APK 覆蓋安裝，不受下方更新提示流程影響。
//
// 更新策略（避免新舊混載）：
// - install 只預快取新版外殼到「新版號快取」，不呼叫 skipWaiting()。
//   新 SW 會停在 waiting，頁面顯示「有新版本」提示；使用者點更新後
//   頁面 postMessage('SKIP_WAITING')，新 SW 才 activate 並整組切換，
//   5 支 ES module 與 CSS 永遠同版，不會新舊混載。
// - fetch 對外殼採 cache-first（只讀目前版號快取），不做背景 revalidate，
//   避免伺服器已更新、快取只更新一半時混載；版本更新一律走 SW 版號。
// - 每次改版必須 bump CACHE 版號，否則已開啟過的裝置不會安裝新 SW。
//
// 模組快取保留策略：
// - OCR（Tesseract）與網頁版 PDF.js 引擎不在預快取清單內；使用者主動使用時
//   才從 CDN 下載，之後由瀏覽器 HTTP 快取保存（跨網域請求不攔截）。
// - activate 清理時保留名稱含 tesseract/ocr/pdfjs 的 Cache Storage，
//   避免每次改版就逼使用者重下載引擎；使用者可在 App 設定手動清除。
// - 引擎升級時 CDN URL 帶版本號（如 pdfjs-dist@4.2.67、tesseract.js@5.1.1），
//   新版走新 URL，舊 HTTP 快取自然過期；若未來改用 Cache Storage 存引擎，
//   快取名必須帶引擎版本（如 pdfjs-4.2.67），activate 只保留目前版本、
//   其餘同前綴舊版一併刪除。
const CACHE = 'kexia-shell-v60';
// shell-hash: b0d9f8c5dc494888eb0602b24347136f4502084087808b53339176f30fb71826
// 上面這行是外殼檔案的內容雜湊，測試會核對；改了外殼跑 npm run bump-shell。
const SHELL = [
  '.', 'index.html', 'css/styles.css',
  'js/app.js', 'js/core.js', 'js/db.js', 'js/ocr.js', 'js/backup.js', 'js/i18n.js',
  'manifest.webmanifest', 'icon-192.png',
];
// 圖示 PNG 為加分項：個別 best-effort 快取，缺檔/404 不讓整個 install 失敗。
const OPTIONAL_SHELL = ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png'];
const MODULE_CACHE_RE = /tesseract|ocr|pdfjs/i;

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE).then(async c => {
      await c.addAll(SHELL);
      await Promise.allSettled(OPTIONAL_SHELL.map(u => c.add(u)));
    })
    // 不 skipWaiting：等使用者在頁面點「更新」再切換（見 message 事件）。
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys
      .filter(k => k !== CACHE && !MODULE_CACHE_RE.test(k))
      .map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // 跨網域（OCR/PDF CDN）不攔截

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    // 頁面導覽：先回快取的外殼（與同版 JS/CSS 整組一致），離線也能開。
    if (request.mode === 'navigate') {
      const shell = await cache.match('index.html');
      if (shell) return shell;
      try {
        const res = await fetch(request);
        if (res && res.ok) cache.put('index.html', res.clone());
        return res;
      } catch {
        return Response.error();
      }
    }
    // JS/CSS/圖示等子資源：cache-first；快取沒有才走網路。
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const res = await fetch(request);
      // 只快取成功回應，避免暫時性 404/500 覆蓋/污染離線快取。
      if (res && res.ok) cache.put(request, res.clone());
      return res;
    } catch {
      // 子資源離線失敗就回錯誤，絕不回 index.html（會造成 MIME/語法錯誤）。
      return Response.error();
    }
  })());
});
