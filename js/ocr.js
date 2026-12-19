// 課表圖片 OCR：只有使用者主動選擇圖片匯入、並看過說明後才延遲載入。
// 圖片在本機辨識，永不上傳。辨識結果一律先進「確認畫面」由使用者核對，不直接匯入。

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let loadPromise = null;

export function loadTesseract() {
if (window.Tesseract) return Promise.resolve(window.Tesseract);
if (loadPromise) return loadPromise;
loadPromise = new Promise((resolve, reject) => {
const script = document.createElement('script');
script.src = TESSERACT_CDN;
script.onload = () => window.Tesseract? resolve(window.Tesseract): reject(new Error('OCR 引擎載入失敗'));
script.onerror = () => { loadPromise = null; reject(new Error('無法下載 OCR 引擎，請檢查網路後再試'));};
document.head.appendChild(script);
});
return loadPromise;
}

/** 對圖片 Blob 做 OCR，回傳 words: [{text, confidence, bbox:{x0,y0,x1,y1}}] */
export async function recognizeImage(blob, onProgress) {
const Tesseract = await loadTesseract();
const worker = await Tesseract.createWorker('chi_tra+eng', 1, {
logger: m => {
if (m.status === 'recognizing text' && onProgress) onProgress(Math.round(m.progress * 100));
},
});
try {
const { data} = await worker.recognize(blob);
return data.words || [];
} finally {
await worker.terminate().catch(() => {});
}
}

const WEEKDAY_LABELS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const clean = s => String(s || '').replace(/[\s|｜:：;；,，.。·・\-—_~'"“”‘’()（）[\]]/g, '');

/**
* 把 OCR words 對應到 週一~週六 × 第1~8節 的格子。
* 策略：優先用偵測到的「星期X」標題 x 座標與左側時間 y 座標當錨點推算格線；
* 錨點不足時退回比例格線（依臺灣班級課表常見版式估計）。
* 回傳 {cells: Map key `${weekday}-${period}` -> {text, confidence}, method}
* 這是 best-effort 預填，正確性由確認畫面把關。
*/
export function mapWordsToCells(words, imageWidth, imageHeight) {
const W = imageWidth || 1000, H = imageHeight || 1000;
const items = (words || [])
.map(w => ({
text: clean(w.text), confidence: w.confidence?? 0,
cx: (w.bbox.x0 + w.bbox.x1) / 2, cy: (w.bbox.y0 + w.bbox.y1) / 2,
x0: w.bbox.x0, y0: w.bbox.y0,
}))
.filter(w => w.text);

// --- 欄錨點：星期標題 ---
let colBounds = null, method = '比例格線（未偵測到足夠錨點）';
const weekdayAnchors = [];
for (const w of items) {
const idx = WEEKDAY_LABELS.findIndex(l => w.text.includes(l) || w.text === l.slice(2));
if (idx >= 0 && w.cy < H * 0.3) weekdayAnchors.push({ weekday: idx + 1, cx: w.cx});
}
const uniqAnchors = [...new Map(weekdayAnchors.map(a => [a.weekday, a])).values()]
.sort((a, b) => a.weekday - b.weekday);
if (uniqAnchors.length >= 4) {
// 用錨點線性推估 6 欄中心，再取中點為界
const first = uniqAnchors[0], last = uniqAnchors[uniqAnchors.length - 1];
const spacing = (last.cx - first.cx) / Math.max(1, last.weekday - first.weekday);
const centers = Array.from({ length: 6}, (_, i) => first.cx + (i + 1 - first.weekday) * spacing);
colBounds = centers.map((c, i) => [
i === 0? c - spacing / 2: (centers[i - 1] + c) / 2,
i === 5? c + spacing / 2: (c + centers[i + 1]) / 2,
]);
method = '星期標題錨點';
} else {
const x0 = W * 0.285, x1 = W * 0.985, wdt = (x1 - x0) / 6;
colBounds = Array.from({ length: 6}, (_, i) => [x0 + i * wdt, x0 + (i + 1) * wdt]);
}

// --- 列錨點：左側時間（HH:MM 成對出現） ---
let rowBounds = null;
const timeWords = (words || [])
.filter(w => /^\d{1,2}[:：]\d{2}$/.test(String(w.text).trim()) && (w.bbox.x0 + w.bbox.x1) / 2 < W * 0.3)
.map(w => (w.bbox.y0 + w.bbox.y1) / 2)
.sort((a, b) => a - b);
if (timeWords.length >= 8) {
// 每節有開始/結束兩個時間，取成對中點當列中心
const centers = [];
for (let i = 0; i + 1 < timeWords.length && centers.length < 8; i += 2) {
centers.push((timeWords[i] + timeWords[i + 1]) / 2);
}
if (centers.length >= 6) {
const spacing = (centers[centers.length - 1] - centers[0]) / (centers.length - 1);
while (centers.length < 8) centers.push(centers[centers.length - 1] + spacing);
rowBounds = centers.map((c, i) => [
i === 0? c - spacing / 2: (centers[i - 1] + c) / 2,
i === 7? c + spacing / 2: (c + centers[i + 1]) / 2,
]);
method += '＋時間錨點';
}
}
if (!rowBounds) {
// 臺灣班級課表常見版式：標題列後第1節開始，每節約 7.4% 高，第4/5節間有午休列
const y0 = H * 0.26, hgt = H * 0.07, lunchGap = H * 0.04;
rowBounds = Array.from({ length: 8 }, (_, i) => {
const top = y0 + i * hgt + (i >= 4 ? lunchGap : 0);
return [top, top + hgt];
});
}

const cells = new Map();
for (const w of items) {
if (WEEKDAY_LABELS.some(l => w.text.includes(l))) continue;
if (/^\d{1,2}[:：]\d{2}$/.test(w.text)) continue;
const col = colBounds.findIndex(([a, b]) => w.cx >= a && w.cx < b);
const row = rowBounds.findIndex(([a, b]) => w.cy >= a && w.cy < b);
if (col < 0 || row < 0) continue;
const key = `${col + 1}-${row + 1}`;
if (!cells.has(key)) cells.set(key, []);
cells.get(key).push(w);
}
const result = new Map();
for (const [key, ws] of cells) {
ws.sort((a, b) => (Math.abs(a.cy - b.cy) > 14? a.cy - b.cy: a.cx - b.cx));
result.set(key, {
text: ws.map(w => w.text).join(''),
confidence: Math.round(ws.reduce((s, w) => s + w.confidence, 0) / ws.length),
});
}
return { cells: result, method};
}

/** 清除 OCR 相關快取（Service Worker / Cache Storage 中含 tesseract 的項目）。回傳清除數量。 */
export async function clearOcrCache() {
let cleared = 0;
try {
if ('caches' in window) {
for (const key of await caches.keys()) {
if (/tesseract|ocr/i.test(key)) { await caches.delete(key); cleared++;}
}
}
} catch { /* 快取 API 不可用時靜默 */}
return cleared;
}
