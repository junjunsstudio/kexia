// 課表圖片 OCR：只有使用者主動選擇圖片匯入、並看過說明後才延遲載入。
// 圖片在本機辨識，永不上傳。辨識結果一律先進「確認畫面」由使用者核對，不直接匯入。
//
// 辨識策略（依實測調整）：
// 1. 先裁切到課表表格本體（去掉手機截圖的狀態列、瀏覽器列與下方彙總表）。
// 2. 用影像投影偵測表格格線；偵測成功就逐格 OCR（整圖 OCR 會被表格線嚴重干擾）。
// 3. 每格文字經科目字典比對，只留下科目名稱（老師姓名與亂碼丟棄）；
//    比對不到又信心低的格子留空並標示待確認，不填亂碼。

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
let loadPromise = null;

export function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (loadPromise) return loadPromise;
  loadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = TESSERACT_CDN;
    script.onload = () => window.Tesseract ? resolve(window.Tesseract) : reject(new Error('OCR 引擎載入失敗'));
    script.onerror = () => { loadPromise = null; reject(new Error('無法下載 OCR 引擎，請檢查網路後再試')); };
    document.head.appendChild(script);
  });
  return loadPromise;
}

/** 建立 OCR worker（PSM 6：假設整齊的文字區塊，對課表格子效果最好）。用完記得 terminate。 */
export async function createOcrWorker(onProgress) {
  const Tesseract = await loadTesseract();
  const worker = await Tesseract.createWorker('chi_tra+eng', 1, {
    logger: m => {
      if (m.status === 'recognizing text' && onProgress) onProgress(Math.round(m.progress * 100));
    },
  });
  await worker.setParameters({ tessedit_pageseg_mode: '6' });
  return worker;
}

/** 用既有 worker 辨識一張圖（Blob / canvas），回傳 words: [{text, confidence, bbox}] */
export async function recognizeWords(worker, image) {
  const { data } = await worker.recognize(image);
  return data.words || [];
}

/** 對圖片 Blob 做 OCR，回傳 words: [{text, confidence, bbox:{x0,y0,x1,y1}}] */
export async function recognizeImage(blob, onProgress) {
  const worker = await createOcrWorker(onProgress);
  try {
    return await recognizeWords(worker, blob);
  } finally {
    await worker.terminate().catch(() => {});
  }
}

// ---------- 科目字典 ----------
export const SUBJECT_DICTIONARY = [
  // 電機電子群 / 工科常見
  '基本電學', '基電實習', '工配實習', '電子學', '電工機械', '數位邏輯實習', '數邏實習',
  '程控實習', '電子實習', '程式語言', '資訊科技', '計算機概論', '微處理機', '介面電路實習',
  '電路學', '電子電路', '數位邏輯', '工業配線', '室內配線', '自動控制', '可程式控制',
  '專題實作', '專題製作', '專業課輔A', '專業課輔B', '專業課輔C', '專業課輔', '國文課輔',
  // 一般科目
  '國語文', '英語文', '英文讀寫', '基礎英文閱讀與寫作', '生活英語會話', '英文閱讀與寫作',
  '文法與修辭', '數學', '物理', '化學', '生物', '地球科學', '歷史', '地理', '公民與社會',
  '體育', '美術', '音樂', '健康與護理', '全民國防教育', '生涯規劃', '生命教育',
  '家政', '生活科技', '本土語文', '第二外國語', '選修', '彈性學習', '高二彈性', '高一彈性', '高三彈性',
  '班會', '週會社團', '社團活動', '團體活動', '自主學習', '多元選修', '校訂必修', '加深加廣',
];

const normalizeOcrText = s => String(s || '')
  .replace(/[\s|｜:：;；,，.。·・\-—_~'"“”‘’()（）[\]{}<>《》「」『』/\\=+*#$%@!?！？]/g, '')
  .toUpperCase();

function lcsLength(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[a.length][b.length];
}

/**
 * 從一格 OCR 文字中抽出科目名稱（最多 2 科，支援雙科目格）。
 * 精確子字串優先；其次模糊比對（LCS 覆蓋率），容忍一兩個字辨識錯誤。
 * 老師姓名、亂碼不會被抽出。回傳 { subjects: [name...], exact: bool }，
 * exact=false 表示有科目是模糊比對猜的，確認畫面應標示待核對。
 */
export function extractSubjects(rawText) {
  const text = normalizeOcrText(rawText);
  if (!text) return { subjects: [], exact: true };
  const candidates = [];
  for (const name of SUBJECT_DICTIONARY) {
    const key = normalizeOcrText(name);
    const idx = text.indexOf(key);
    if (idx >= 0) {
      candidates.push({ name, start: idx, end: idx + key.length, score: 1 + key.length / 10, exact: true });
      continue;
    }
    if (key.length <= 2) continue; // 兩字科目只接受精確比對，避免誤判
    // 模糊：在文字中找與科目長度相近的視窗，算 LCS 覆蓋率
    let best = null;
    for (let len = Math.max(2, key.length - 1); len <= key.length + 1; len++) {
      for (let i = 0; i + len <= text.length; i++) {
        const win = text.slice(i, i + len);
        const cover = lcsLength(key, win) / key.length;
        if (!best || cover > best.cover) best = { cover, start: i, end: i + len };
      }
    }
    const threshold = key.length >= 5 ? 0.66 : 0.6;
    if (best && best.cover >= threshold) {
      candidates.push({ name, start: best.start, end: best.end, score: best.cover + key.length / 10, exact: false });
    }
  }
  // 依分數高、名稱長優先挑選，彼此不重疊，最多 2 科
  candidates.sort((a, b) => b.score - a.score || b.name.length - a.name.length);
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= 2) break;
    if (picked.some(p => c.start < p.end && p.start < c.end)) continue;
    if (picked.some(p => p.name === c.name)) continue;
    picked.push(c);
  }
  picked.sort((a, b) => a.start - b.start);
  return { subjects: picked.map(p => p.name), exact: picked.every(p => p.exact) };
}

/**
 * 把一格 OCR 原始文字清成可預填的科目。
 * 回傳 { subjects: [s1, s2?], uncertain: bool }
 * - 字典比對到科目 → 用科目名（模糊比對標 uncertain）
 * - 比對不到但信心高、幾乎全中文、長度合理 → 保留原文（可能是字典外科目），標 uncertain
 * - 其餘（低信心 / 亂碼）→ 留空，標 uncertain，絕不填亂碼
 */
export function cleanCellText(rawText, confidence = 0) {
  const { subjects, exact } = extractSubjects(rawText);
  // 模糊比對又信心極低 → 多半是亂碼硬湊，寧可留空讓使用者自己填
  if (subjects.length && (exact || confidence >= 35)) {
    return { subjects, uncertain: !exact || confidence < 55 };
  }
  const text = normalizeOcrText(rawText);
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  if (confidence >= 75 && text.length >= 2 && text.length <= 8 && cjk / text.length >= 0.9) {
    return { subjects: [text], uncertain: true };
  }
  return { subjects: [], uncertain: true };
}

// ---------- 格線偵測 ----------
function projectionPeaks(sums, threshold, mergeDist) {
  const peaks = [];
  let i = 0;
  while (i < sums.length) {
    if (sums[i] >= threshold) {
      let j = i;
      while (j < sums.length && sums[j] >= threshold) j++;
      peaks.push((i + j - 1) / 2);
      i = j;
    } else i++;
  }
  // 合併太接近的峰（雙線邊框等）
  const merged = [];
  for (const p of peaks) {
    if (merged.length && p - merged[merged.length - 1] < mergeDist) {
      merged[merged.length - 1] = (merged[merged.length - 1] + p) / 2;
    } else merged.push(p);
  }
  return merged;
}

/**
 * 從灰階像素偵測課表格線。
 * gray: Uint8Array/Uint8ClampedArray（每像素 1 byte 亮度）或 RGBA ImageData.data（每像素 4 bytes，傳 isRgba=true）
 * 回傳 { cols: [x0..x6] 週一~週六欄界線, rows: [[y0,y1] x8] 第1~8節列範圍 } 或 null。
 * 欄：找 7 條等距垂直線（6 欄）；列：找 8 節等高列，容許第4/5節間有午休列。
 */
export function detectGrid(gray, width, height, isRgba = false) {
  const dark = (x, y) => {
    const i = isRgba ? (y * width + x) * 4 : y * width + x;
    const v = isRgba ? (gray[i] + gray[i + 1] + gray[i + 2]) / 3 : gray[i];
    return v < 170 ? 1 : 0;
  };
  const colSums = new Array(width).fill(0);
  const rowSums = new Array(height).fill(0);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (dark(x, y)) { colSums[x]++; rowSums[y]++; }
    }
  }
  // --- 欄界線：7 條等距垂直線 ---
  const colPeaks = projectionPeaks(colSums, height * 0.35, Math.max(4, width * 0.008));
  // 收集所有等距 7 線候選，取最右邊一組（左邊的時間欄寬度相近，容易誤認成週一欄）
  let cols = null;
  for (let s = 0; s + 6 < colPeaks.length; s++) {
    const lines = colPeaks.slice(s, s + 7);
    const gaps = lines.slice(1).map((v, i) => v - lines[i]);
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (avg < width * 0.05 || avg > width * 0.22) continue;
    if (!gaps.every(g => Math.abs(g - avg) / avg < 0.22)) continue;
    if (!cols || lines[6] > cols[6]) cols = lines;
  }
  if (!cols) return null;
  // --- 列界線：8 節等高列（第4/5節間可夾午休列） ---
  const rowPeaks = projectionPeaks(rowSums, width * 0.45, Math.max(4, height * 0.008));
  // 收集所有候選列序列，挑「節高最大且最等高」的，避免把標題/早讀/升旗列誤認成節次
  const candidates = [];
  const scoreSeq = (periodGaps, lunchGap) => {
    const avg = periodGaps.reduce((a, b) => a + b, 0) / periodGaps.length;
    if (avg <= height * 0.03 || avg >= height * 0.16) return null;
    const cv = Math.max(...periodGaps.map(g => Math.abs(g - avg) / avg));
    if (cv >= 0.22) return null;
    if (lunchGap != null && (lunchGap <= avg * 0.3 || lunchGap >= avg * 0.9)) return null;
    return avg * (1 - cv);
  };
  for (let s = 0; s + 8 < rowPeaks.length; s++) {
    if (s + 9 < rowPeaks.length) {
      const lines = rowPeaks.slice(s, s + 10);
      const gaps = lines.slice(1).map((v, i) => v - lines[i]);
      const score = scoreSeq(gaps.filter((_, i) => i !== 4), gaps[4]);
      if (score) candidates.push({ score, rows: [0, 1, 2, 3, 5, 6, 7, 8].map(i => [lines[i], lines[i + 1]]) });
    }
    const lines = rowPeaks.slice(s, s + 9);
    const gaps = lines.slice(1).map((v, i) => v - lines[i]);
    const score = scoreSeq(gaps, null);
    if (score) candidates.push({ score, rows: gaps.map((_, i) => [lines[i], lines[i + 1]]) });
  }
  candidates.sort((a, b) => b.score - a.score);
  const rows = candidates[0]?.rows || null;
  if (!rows) return null;
  return { cols, rows };
}

// ---------- 整圖 OCR 的格子對應（格線偵測失敗時的備援） ----------
const WEEKDAY_LABELS = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const clean = s => String(s || '').replace(/[\s|｜:：;；,，.。·・\-—_~'"“”‘’()（）[\]]/g, '');

/**
 * 把 OCR words 對應到 週一~週六 × 第1~8節 的格子，再經科目字典清理。
 * 回傳 { cells: Map key `${weekday}-${period}` -> {text, text2, confidence, raw, uncertain}, method }
 */
export function mapWordsToCells(words, imageWidth, imageHeight) {
  const W = imageWidth || 1000, H = imageHeight || 1000;
  const items = (words || [])
    .map(w => ({
      text: clean(w.text), confidence: w.confidence ?? 0,
      cx: (w.bbox.x0 + w.bbox.x1) / 2, cy: (w.bbox.y0 + w.bbox.y1) / 2,
    }))
    .filter(w => w.text);

  // --- 欄錨點：星期標題（「星期」與「一」常被拆成兩個 word） ---
  let colBounds = null, method = '比例格線（未偵測到足夠錨點）';
  const weekdayAnchors = [];
  for (const w of items) {
    if (w.cy > H * 0.35) continue;
    let idx = WEEKDAY_LABELS.findIndex(l => w.text.includes(l));
    if (idx < 0 && /^[一二三四五六]$/.test(w.text)) {
      // 單字「一」..「六」且左邊附近有「星期」
      const hasLabel = items.some(o => o !== w && o.text.includes('星期')
        && Math.abs(o.cy - w.cy) < H * 0.03 && w.cx - o.cx > 0 && w.cx - o.cx < W * 0.08);
      if (hasLabel) idx = '一二三四五六'.indexOf(w.text);
    }
    if (idx >= 0) weekdayAnchors.push({ weekday: idx + 1, cx: w.cx });
  }
  const uniqAnchors = [...new Map(weekdayAnchors.map(a => [a.weekday, a])).values()]
    .sort((a, b) => a.weekday - b.weekday);
  if (uniqAnchors.length >= 4) {
    const first = uniqAnchors[0], last = uniqAnchors[uniqAnchors.length - 1];
    const spacing = (last.cx - first.cx) / Math.max(1, last.weekday - first.weekday);
    const centers = Array.from({ length: 6 }, (_, i) => first.cx + (i + 1 - first.weekday) * spacing);
    colBounds = centers.map((c, i) => [
      i === 0 ? c - spacing / 2 : (centers[i - 1] + c) / 2,
      i === 5 ? c + spacing / 2 : (c + centers[i + 1]) / 2,
    ]);
    method = '星期標題錨點';
  } else {
    const x0 = W * 0.26, x1 = W * 0.99, wdt = (x1 - x0) / 6;
    colBounds = Array.from({ length: 6 }, (_, i) => [x0 + i * wdt, x0 + (i + 1) * wdt]);
  }

  // --- 列錨點：左側時間（HH:MM 成對出現） ---
  let rowBounds = null;
  const timeWords = (words || [])
    .filter(w => /^\d{1,2}[:：]\d{2}$/.test(String(w.text).trim()) && (w.bbox.x0 + w.bbox.x1) / 2 < W * 0.3)
    .map(w => (w.bbox.y0 + w.bbox.y1) / 2)
    .sort((a, b) => a - b);
  if (timeWords.length >= 8) {
    const centers = [];
    for (let i = 0; i + 1 < timeWords.length && centers.length < 8; i += 2) {
      centers.push((timeWords[i] + timeWords[i + 1]) / 2);
    }
    if (centers.length >= 6) {
      const spacing = (centers[centers.length - 1] - centers[0]) / (centers.length - 1);
      while (centers.length < 8) centers.push(centers[centers.length - 1] + spacing);
      rowBounds = centers.map((c, i) => [
        i === 0 ? c - spacing / 2 : (centers[i - 1] + c) / 2,
        i === 7 ? c + spacing / 2 : (c + centers[i + 1]) / 2,
      ]);
      method += '＋時間錨點';
    }
  }
  if (!rowBounds) {
    const y0 = H * 0.18, hgt = H * 0.072, lunchGap = H * 0.034;
    rowBounds = Array.from({ length: 8 }, (_, i) => {
      const top = y0 + i * hgt + (i >= 4 ? lunchGap : 0);
      return [top, top + hgt];
    });
  }

  const cells = new Map();
  for (const w of items) {
    if (WEEKDAY_LABELS.some(l => w.text.includes(l)) || w.text === '星期') continue;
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
    ws.sort((a, b) => (Math.abs(a.cy - b.cy) > 14 ? a.cy - b.cy : a.cx - b.cx));
    const raw = ws.map(w => w.text).join('');
    const confidence = Math.round(ws.reduce((s, w) => s + w.confidence, 0) / ws.length);
    const { subjects, uncertain } = cleanCellText(raw, confidence);
    result.set(key, {
      text: subjects[0] || '', text2: subjects[1] || '',
      confidence, raw, uncertain,
    });
  }
  return { cells: result, method };
}

/** 清除 OCR 相關快取（Service Worker / Cache Storage 中含 tesseract 的項目）。回傳清除數量。 */
export async function clearOcrCache() {
  let cleared = 0;
  try {
    if ('caches' in window) {
      for (const key of await caches.keys()) {
        if (/tesseract|ocr/i.test(key)) { await caches.delete(key); cleared++; }
      }
    }
  } catch { /* 快取 API 不可用時靜默 */ }
  return cleared;
}
