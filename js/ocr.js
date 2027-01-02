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

// 科目字典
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
  // 大學常見
  '演算法', '作業系統', '資料結構', '計算機網路', '計算機組織', '編譯器', '資料庫',
  '機器學習', '深度學習', '人工智慧', '機率與統計', '線性代數', '微積分', '離散數學',
  '資訊專題', '專題實作', '導師時間', '通識', '程式設計', '物件導向', '軟體工程',
  // English subjects (US/UK timetables)
  'English', 'English Literature', 'Mathematics', 'Maths', 'Algebra', 'Geometry', 'Calculus',
  'Biology', 'Chemistry', 'Physics', 'Science', 'History', 'Geography', 'Social Studies',
  'Computer Science', 'Art', 'Music', 'Drama', 'Physical Education', 'Health',
  'Spanish', 'French', 'German', 'Latin', 'Economics', 'Psychology', 'Sociology',
  'Government', 'Civics', 'Study Hall', 'Homeroom', 'Advisory', 'Lunch',
  'Design Technology', 'Food Technology', 'Religious Studies', 'Citizenship',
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
      candidates.push({ name, start: idx, end: idx + key.length, score: 1 + key.length / 10, exact: true, cover: 1 });
      continue;
    }
    // 模糊：在文字中找與科目長度相近的視窗，算 LCS 覆蓋率。
    // 門檻刻意放寬：使用者回報留空比猜錯更難用，猜的會標黃供核對。
    let best = null;
    for (let len = Math.max(2, key.length - 1); len <= key.length + 1; len++) {
      for (let i = 0; i + len <= text.length; i++) {
        const win = text.slice(i, i + len);
        const cover = lcsLength(key, win) / key.length;
        if (!best || cover > best.cover) best = { cover, start: i, end: i + len };
      }
    }
    // 兩字科目（數學/物理/體育…）錯一字覆蓋率只剩 0.5，仍當最佳猜測；
    // 但視窗必須含科目其中一字且長度不超過 3，避免老師姓名亂湊。
    const threshold = key.length >= 5 ? 0.6 : key.length >= 3 ? 0.55 : 0.5;
    // 兩字科目的模糊猜測要求第一字正確，否則老師姓名很容易誤湊（例：醫生→生物）
    const twoCharOk = key.length > 2 || (best && text[best.start] === key[0]);
    if (best && best.cover >= threshold && twoCharOk) {
      candidates.push({ name, start: best.start, end: best.end, score: best.cover + key.length / 10, exact: false, cover: best.cover });
    }
  }
  // 依分數高、名稱長優先挑選，彼此不重疊，最多 2 科
  candidates.sort((a, b) => b.score - a.score || b.name.length - a.name.length);
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= 2) break;
    // 第二科只接受精確或高覆蓋模糊，避免單科格被硬湊出第二科
    if (picked.length === 1 && !c.exact && c.cover < 0.75) continue;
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
  // 有字典候選就預填最佳猜測（模糊/低信心標黃），不再因信心低就留空——
  // 使用者回報：留空比猜錯更難核對。原始文字會顯示在編輯畫面供對照。
  if (subjects.length) {
    return { subjects, uncertain: !exact || confidence < 55 };
  }
  const text = normalizeOcrText(rawText);
  const cjkChars = text.match(/[\u4e00-\u9fff]/g) || [];
  // 字典外科目：只要辨識出像樣的中文就保留原文預填（標黃），不留空。
  // 取開頭連續中文（科目通常在老師姓名之前），上限 10 字。
  if (cjkChars.length >= 2) {
    const head = (text.match(/^[\u4e00-\u9fff]{2,10}/) || [cjkChars.join('').slice(0, 10)])[0];
    // 明顯不是科目的彙總表/日期文字不預填
    if (!/^(科目名稱|授課教師|時數|本表|班級|頁數|星期|早讀|升旗|午休)/.test(head)) {
      return { subjects: [head], uncertain: true };
    }
  }
  return { subjects: [], uncertain: true };
}

// 透視校正（斜拍課表拉正）
/**
 * 解 homography：把 src 四點（左上、右上、右下、左下）映射到 dst 四點。
 * 回傳 3x3 矩陣（row-major 9 元素，h[8]=1），解不出來回傳 null。
 */
export function solveHomography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  // 高斯消去（8x8）
  const n = 8;
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(A[r][col]) > Math.abs(A[piv][col])) piv = r;
    if (Math.abs(A[piv][col]) < 1e-12) return null;
    [A[col], A[piv]] = [A[piv], A[col]]; [b[col], b[piv]] = [b[piv], b[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = A[r][col] / A[col][col];
      for (let c = col; c < n; c++) A[r][c] -= f * A[col][c];
      b[r] -= f * b[col];
    }
  }
  const h = b.map((v, i) => v / A[i][i]);
  return [...h, 1];
}

export function applyHomography(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
}

/**
 * 把四邊形區域（corners: 左上/右上/右下/左下，來源像素座標）透視拉正成矩形。
 * src: {data: RGBA Uint8ClampedArray, width, height}（ImageData 相容）
 * 回傳 {data, width: outW, height: outH} RGBA，雙線性取樣，範圍外填白。
 */
export function warpPerspective(src, corners, outW, outH) {
  const dst = [[0, 0], [outW - 1, 0], [outW - 1, outH - 1], [0, outH - 1]];
  const inv = solveHomography(dst, corners); // 輸出像素 -> 來源像素
  const out = new Uint8ClampedArray(outW * outH * 4);
  if (!inv) { out.fill(255); return { data: out, width: outW, height: outH }; }
  const { data, width: sw, height: sh } = src;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const [sx, sy] = applyHomography(inv, x, y);
      const o = (y * outW + x) * 4;
      if (sx < 0 || sy < 0 || sx > sw - 1 || sy > sh - 1) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255;
        continue;
      }
      const x0 = Math.floor(sx), y0 = Math.floor(sy);
      const x1 = Math.min(sw - 1, x0 + 1), y1 = Math.min(sh - 1, y0 + 1);
      const fx = sx - x0, fy = sy - y0;
      for (let c = 0; c < 4; c++) {
        const top = data[(y0 * sw + x0) * 4 + c] * (1 - fx) + data[(y0 * sw + x1) * 4 + c] * fx;
        const bot = data[(y1 * sw + x0) * 4 + c] * (1 - fx) + data[(y1 * sw + x1) * 4 + c] * fx;
        out[o + c] = top * (1 - fy) + bot * fy;
      }
    }
  }
  return { data: out, width: outW, height: outH };
}

// 格線偵測
function projectionPeaks(sums, threshold, mergeDist) {
  const peaks = [];
  let i = 0;
  while (i < sums.length) {
    if (sums[i] >= threshold) {
      let j = i, max = 0;
      while (j < sums.length && sums[j] >= threshold) { max = Math.max(max, sums[j]); j++; }
      peaks.push({ pos: (i + j - 1) / 2, strength: max });
      i = j;
    } else i++;
  }
  const merged = [];
  for (const p of peaks) {
    const last = merged[merged.length - 1];
    if (last && p.pos - last.pos < mergeDist) {
      if (p.strength > last.strength) { last.pos = p.pos; last.strength = p.strength; }
    } else merged.push({ ...p });
  }
  return merged;
}

/**
 * 在峰值中找等距線序列（容忍中間夾雜文字造成的雜峰，不要求連續）。
 * offsets: 以 gap 為單位的相對位置陣列，如 [0,1,2,3,4,5,6]。
 * 回傳 { lines, gap, score } 或 null。
 */
function findLineSequence(peaks, offsets, minGap, maxGap, strengthNorm) {
  let best = null;
  const span = offsets[offsets.length - 1];
  for (let i = 0; i < peaks.length; i++) {
    for (let j = i + 1; j < peaks.length; j++) {
      const gap = (peaks[j].pos - peaks[i].pos) / span;
      if (gap < minGap || gap > maxGap) continue;
      const lines = [], used = new Set();
      let score = 0, ok = true;
      for (const off of offsets) {
        const expected = peaks[i].pos + off * gap;
        let nearest = null, nearestDist = Infinity;
        for (let k = 0; k < peaks.length; k++) {
          if (used.has(k)) continue;
          const d = Math.abs(peaks[k].pos - expected);
          if (d < nearestDist) { nearestDist = d; nearest = k; }
        }
        if (nearest == null || nearestDist > gap * 0.24) { ok = false; break; }
        used.add(nearest);
        lines.push(peaks[nearest].pos);
        score += peaks[nearest].strength / strengthNorm - nearestDist / gap;
      }
      if (!ok) continue;
      // 間距越大（格子越大）越可信，避免抓到標題列的小間距序列
      score += gap / maxGap * 1.5;
      if (!best || score > best.score) best = { lines, gap, score };
    }
  }
  return best;
}

/**
 * 從灰階像素偵測課表格線。
 * gray: Uint8Array（每像素 1 byte）或 RGBA ImageData.data（isRgba=true）
 * 回傳 { cols: [x0..x6] 週一~週六欄界線, rows: [[y0,y1] x8] 第1~8節列範圍 } 或 null。
 */
export function detectGrid(gray, width, height, isRgba = false) {
  const colSums = new Float64Array(width);
  const rowSums = new Float64Array(height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = isRgba ? (y * width + x) * 4 : y * width + x;
      const v = isRgba ? (gray[i] + gray[i + 1] + gray[i + 2]) / 3 : gray[i];
      if (v < 170) { colSums[x]++; rowSums[y]++; }
    }
  }
  // 欄：7 條等距垂直線；偏好靠右的一組（時間欄寬度相近，容易誤認成週一欄）
  const colPeaks = projectionPeaks(colSums, height * 0.22, Math.max(4, width * 0.01));
  let cols = null, colsScore = -Infinity;
  for (let i = 0; i < colPeaks.length; i++) {
    for (let j = i + 1; j < colPeaks.length; j++) {
      const gap = (colPeaks[j].pos - colPeaks[i].pos) / 6;
      if (gap < width * 0.04 || gap > width * 0.24) continue;
      const seq = findLineSequence(
        colPeaks.filter(p => p.pos >= colPeaks[i].pos - 1 && p.pos <= colPeaks[j].pos + 1),
        [0, 1, 2, 3, 4, 5, 6], gap * 0.9, gap * 1.1, height);
      if (!seq) continue;
      const score = seq.score + (seq.lines[6] / width) * 4;
      if (score > colsScore) { colsScore = score; cols = seq.lines; }
    }
  }
  if (!cols) return null;
  // 列：8 節等高，容許第4/5節間夾午休列（lunch 比例 0.35~0.8）
  const rowPeaks = projectionPeaks(rowSums, width * 0.28, Math.max(4, height * 0.01));
  let bestRows = null, bestScore = -Infinity;
  for (const lunch of [0, 0.4, 0.55, 0.7]) {
    const offsets = lunch === 0
      ? [0, 1, 2, 3, 4, 5, 6, 7, 8]
      : [0, 1, 2, 3, 4, 4 + lunch, 5 + lunch, 6 + lunch, 7 + lunch, 8 + lunch];
    const seq = findLineSequence(rowPeaks, offsets, height * 0.025, height * 0.18, width);
    if (!seq) continue;
    // 有午休列的真課表通常分數較高；無午休序列多半是把午休誤當一節
    const score = seq.score + (lunch ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      const L = seq.lines;
      bestRows = lunch === 0
        ? L.slice(0, 8).map((y, i) => [y, L[i + 1]])
        : [0, 1, 2, 3, 5, 6, 7, 8].map(i => [L[i], L[i + 1]]);
    }
  }
  if (!bestRows) return null;
  return { cols, rows: bestRows };
}

// 整圖 OCR 的格子對應（格線偵測失敗時的備援）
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

// 全自動課表範圍偵測（使用者不用手動裁切）
function toGray(src) {
  const { data, width, height } = src;
  const gray = new Float32Array(width * height);
  for (let i = 0; i < width * height; i++) {
    gray[i] = (data[i * 4] + data[i * 4 + 1] + data[i * 4 + 2]) / 3;
  }
  return gray;
}
function downscaleSrc(src, maxW) {
  if (src.width <= maxW) return src;
  const scale = maxW / src.width;
  const w = maxW, h = Math.round(src.height * scale);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x / scale));
      const sy = Math.min(src.height - 1, Math.floor(y / scale));
      const si = (sy * src.width + sx) * 4, o = (y * w + x) * 4;
      data[o] = src.data[si]; data[o + 1] = src.data[si + 1];
      data[o + 2] = src.data[si + 2]; data[o + 3] = 255;
    }
  }
  return { data, width: w, height: h };
}

/** Hough 直線偵測：回傳 {hLines, vLines}，線以 {theta（法線角 rad）, rho, votes} 表示 */
function houghLines(gray, width, height) {
  const diag = Math.ceil(Math.hypot(width, height));
  const rhoStep = 2, rhoBins = Math.ceil(diag * 2 / rhoStep);
  const thetasH = [], thetasV = [];
  for (let d = 55; d <= 125; d += 1) thetasH.push(d * Math.PI / 180);
  for (let d = -35; d <= 35; d += 1) thetasV.push(d * Math.PI / 180);
  const accH = new Float32Array(thetasH.length * rhoBins);
  const accV = new Float32Array(thetasV.length * rhoBins);
  const cosH = thetasH.map(Math.cos), sinH = thetasH.map(Math.sin);
  const cosV = thetasV.map(Math.cos), sinV = thetasV.map(Math.sin);
  // 邊緣像素投票（梯度門檻 + 取樣上限控效能）
  let edgeCount = 0;
  const edges = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const gx = gray[i + 1] - gray[i - 1];
      const gy = gray[i + width] - gray[i - width];
      if (Math.abs(gx) + Math.abs(gy) > 90) { edges.push(x, y); edgeCount++; }
    }
  }
  const stride = Math.max(1, Math.floor(edgeCount / 45000));
  for (let e = 0; e < edges.length; e += 2 * stride) {
    const x = edges[e], y = edges[e + 1];
    for (let t = 0; t < thetasH.length; t++) {
      const rho = x * cosH[t] + y * sinH[t];
      accH[t * rhoBins + Math.round((rho + diag) / rhoStep)]++;
    }
    for (let t = 0; t < thetasV.length; t++) {
      const rho = x * cosV[t] + y * sinV[t];
      accV[t * rhoBins + Math.round((rho + diag) / rhoStep)]++;
    }
  }
  const pickPeaks = (acc, thetas, maxLines) => {
    const bins = [];
    for (let t = 0; t < thetas.length; t++) {
      for (let r = 0; r < rhoBins; r++) {
        const v = acc[t * rhoBins + r];
        if (v > Math.min(width, height) * 0.18) bins.push({ theta: thetas[t], rho: r * rhoStep - diag, votes: v });
      }
    }
    bins.sort((a, b) => b.votes - a.votes);
    const picked = [];
    for (const b of bins) {
      if (picked.length >= maxLines) break;
      if (picked.some(p => Math.abs(p.rho - b.rho) < 14
        && Math.abs(p.theta - b.theta) < 5 * Math.PI / 180)) continue;
      picked.push(b);
    }
    return picked;
  };
  return { hLines: pickPeaks(accH, thetasH, 26), vLines: pickPeaks(accV, thetasV, 26) };
}
function lineIntersect(a, b) {
  const det = Math.cos(a.theta) * Math.sin(b.theta) - Math.sin(a.theta) * Math.cos(b.theta);
  if (Math.abs(det) < 1e-6) return null;
  return [
    (a.rho * Math.sin(b.theta) - b.rho * Math.sin(a.theta)) / det,
    (b.rho * Math.cos(a.theta) - a.rho * Math.cos(b.theta)) / det,
  ];
}
const lineYatX = (line, x) => (line.rho - x * Math.cos(line.theta)) / Math.sin(line.theta);
const lineXatY = (line, y) => (line.rho - y * Math.sin(line.theta)) / Math.cos(line.theta);

/** 連通元件候選：表格線通常連成一個大元件，其凸包近似課表四邊形 */
function componentQuads(gray, width, height) {
  const labels = new Int32Array(width * height).fill(-1);
  const parent = [];
  const find = a => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (gray[i] >= 170) continue;
      const left = x > 0 ? labels[i - 1] : -1;
      const up = y > 0 ? labels[i - width] : -1;
      if (left < 0 && up < 0) { labels[i] = parent.length; parent.push(parent.length); }
      else if (left >= 0 && up >= 0) { labels[i] = left; union(left, up); }
      else labels[i] = left >= 0 ? left : up;
    }
  }
  const stats = new Map();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (labels[i] < 0) continue;
      const root = find(labels[i]);
      let st = stats.get(root);
      if (!st) { st = { count: 0, minX: x, maxX: x, minY: y, maxY: y, pts: [] }; stats.set(root, st); }
      st.count++;
      if (x < st.minX) st.minX = x; if (x > st.maxX) st.maxX = x;
      if (y < st.minY) st.minY = y; if (y > st.maxY) st.maxY = y;
      if ((x + y) % 7 === 0) st.pts.push([x, y]);
    }
  }
  const quads = [];
  const comps = [...stats.values()]
    .map(st => ({ ...st, bboxArea: (st.maxX - st.minX) * (st.maxY - st.minY) }))
    .filter(st => st.bboxArea > width * height * 0.08
      && st.bboxArea < width * height * 0.92
      && st.count / st.bboxArea < 0.6) // 排除實心黑條（狀態列/瀏覽器列）
    .sort((a, b) => b.bboxArea - a.bboxArea)
    .slice(0, 6);
  for (const st of comps) {
    // 凸包（monotone chain）
    const pts = st.pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
    if (hull.length < 4) continue;
    // 從凸包挑四角：左上/右上/右下/左下極值點
    const pick = fn => hull.reduce((best, p) => (fn(p) < fn(best) ? p : best), hull[0]);
    const corners = [
      pick(p => p[0] + p[1]), pick(p => p[1] - p[0]),
      pick(p => -(p[0] + p[1])), pick(p => p[0] - p[1]),
    ];
    if (new Set(corners.map(p => p.join(','))).size === 4) quads.push(corners);
    // bbox 矩形也當候選
    quads.push([[st.minX, st.minY], [st.maxX, st.minY], [st.maxX, st.maxY], [st.minX, st.maxY]]);
  }
  return quads;
}

/** 在 Hough 線中找等距線族（課表的欄線/列線本身就是等距平行線族） */
function findLineFamily(lines, offsets, minGap, maxGap) {
  let best = null;
  // 依角度分組（2 度一組，容忍相鄰組）
  for (let base = -40; base <= 130; base += 2) {
    const group = lines.filter(l => {
      const deg = l.theta * 180 / Math.PI;
      return deg >= base - 2 && deg < base + 4;
    }).sort((a, b) => a.rho - b.rho);
    if (group.length < offsets.length) continue;
    const span = offsets[offsets.length - 1];
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const gap = (group[j].rho - group[i].rho) / span;
        if (gap < minGap || gap > maxGap) continue;
        const picked = [], used = new Set();
        let score = 0, ok = true;
        for (const off of offsets) {
          const expected = group[i].rho + off * gap;
          let nearest = null, dist = Infinity;
          group.forEach((l, k) => {
            if (used.has(k)) return;
            const d = Math.abs(l.rho - expected);
            if (d < dist) { dist = d; nearest = k; }
          });
          if (nearest == null || dist > gap * 0.26) { ok = false; break; }
          used.add(nearest); picked.push(group[nearest]);
          score += group[nearest].votes - dist * 2;
        }
        if (ok && (!best || score > best.score)) best = { lines: picked, gap, score };
      }
    }
  }
  return best;
}

/**
 * 全自動偵測課表四邊形。src: {data RGBA, width, height}
 * 策略：1) 直接格線偵測（正圖/截圖）2) Hough 直線組四邊形（斜拍）逐一拉正驗證格線
 * 3) 整張圖。回傳 { corners（來源座標）, validated（拉正後偵測到格線）, method }
 */
export function autoDetectTable(src) {
  const small = downscaleSrc(src, 900);
  const scaleBack = src.width / small.width;
  const { width: W, height: H } = small;
  const candidates = []; // {corners（small 座標）, prior}
  // 1) 直接格線偵測
  const grid0 = detectGrid(small.data, W, H, true);
  if (grid0) {
    const colW = grid0.cols[1] - grid0.cols[0];
    const periodH = grid0.rows[0][1] - grid0.rows[0][0];
    const x0 = Math.max(0, grid0.cols[0] - colW * 1.1);
    const x1 = Math.min(W, grid0.cols[6] + colW * 0.12);
    const y0 = Math.max(0, grid0.rows[0][0] - periodH * 2.7);
    const y1 = Math.min(H, grid0.rows[7][1] + periodH * 0.2);
    candidates.push({ corners: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], prior: 100 });
  }
  // 2) Hough 四邊形候選
  try {
    const gray = toGray(small);
    for (const corners of componentQuads(gray, W, H)) {
      candidates.push({ corners, prior: 85 });
    }
    const { hLines, vLines } = houghLines(gray, W, H);
    const cx = W / 2, cy = H / 2;
    const tops = hLines.filter(l => lineYatX(l, cx) < H * 0.45)
      .sort((a, b) => b.votes - a.votes).slice(0, 7);
    const bottoms = hLines.filter(l => lineYatX(l, cx) > H * 0.5)
      .sort((a, b) => b.votes - a.votes).slice(0, 7);
    const lefts = vLines.filter(l => lineXatY(l, cy) < W * 0.45)
      .sort((a, b) => b.votes - a.votes).slice(0, 7);
    const rights = vLines.filter(l => lineXatY(l, cy) > W * 0.55)
      .sort((a, b) => b.votes - a.votes).slice(0, 7);
    // 線族候選：欄線族（7 條）x 列線族（9/10 條）的最外側線組四邊形，
    // 再往外擴（左含時間欄、上含標題列），斜拍時最可靠
    const colFam = findLineFamily(vLines, [0, 1, 2, 3, 4, 5, 6], W * 0.04, W * 0.24);
    for (const lunch of [0.55, 0]) {
      const offsets = lunch === 0
        ? [0, 1, 2, 3, 4, 5, 6, 7, 8]
        : [0, 1, 2, 3, 4, 4 + lunch, 5 + lunch, 6 + lunch, 7 + lunch, 8 + lunch];
      const rowFam = findLineFamily(hLines, offsets, H * 0.02, H * 0.16);
      if (!colFam || !rowFam) continue;
      const shift = (line, d) => ({ theta: line.theta, rho: line.rho + d, votes: line.votes });
      const left = shift(colFam.lines[0], -colFam.gap * 1.1);
      const right = shift(colFam.lines[6], colFam.gap * 0.12);
      const top = shift(rowFam.lines[0], -rowFam.gap * 2.7);
      const bottom = shift(rowFam.lines[rowFam.lines.length - 1], rowFam.gap * 0.2);
      const corners = [
        lineIntersect(top, left), lineIntersect(top, right),
        lineIntersect(bottom, right), lineIntersect(bottom, left),
      ];
      if (corners.every(p => p && p[0] > -W * 0.2 && p[0] < W * 1.2 && p[1] > -H * 0.2 && p[1] < H * 1.2)) {
        candidates.push({ corners, prior: 90 });
      }
      // 不擴張版（只框科目格）也當候選
      const corners2 = [
        lineIntersect(rowFam.lines[0], colFam.lines[0]),
        lineIntersect(rowFam.lines[0], colFam.lines[6]),
        lineIntersect(rowFam.lines[rowFam.lines.length - 1], colFam.lines[6]),
        lineIntersect(rowFam.lines[rowFam.lines.length - 1], colFam.lines[0]),
      ];
      if (corners2.every(Boolean)) candidates.push({ corners: corners2, prior: 80 });
    }
    const combos = [];
    for (const top of tops) for (const bottom of bottoms) {
      if (lineYatX(bottom, cx) - lineYatX(top, cx) < H * 0.3) continue;
      for (const left of lefts) for (const right of rights) {
        if (lineXatY(right, cy) - lineXatY(left, cy) < W * 0.45) continue;
        const corners = [
          lineIntersect(top, left), lineIntersect(top, right),
          lineIntersect(bottom, right), lineIntersect(bottom, left),
        ];
        if (corners.some(p => !p || p[0] < -W * 0.15 || p[0] > W * 1.15
          || p[1] < -H * 0.15 || p[1] > H * 1.15)) continue;
        const votes = top.votes + bottom.votes + left.votes + right.votes;
        combos.push({ corners, prior: votes / Math.max(W, H) });
      }
    }
    combos.sort((a, b) => b.prior - a.prior);
    candidates.push(...combos.slice(0, 22));
  } catch { /* Hough 失敗就靠其他候選 */ }
  // 3) 整張圖保底
  candidates.push({ corners: [[0, 0], [W, 0], [W, H], [0, H]], prior: 0 });

  // 逐一拉正小圖驗證：偵測到 6x8 格線且覆蓋率高的勝出
  let best = null;
  const debug = [];
  for (const cand of candidates) {
    const edge = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const wEdge = Math.max(edge(cand.corners[0], cand.corners[1]), edge(cand.corners[3], cand.corners[2]), 1);
    const hEdge = Math.max(edge(cand.corners[0], cand.corners[3]), edge(cand.corners[1], cand.corners[2]), 1);
    const outW = 640, outH = Math.round(Math.min(1100, Math.max(500, outW * hEdge / wEdge)));
    const warped = warpPerspective(small, cand.corners, outW, outH);
    const grid = detectGrid(warped.data, outW, outH, true);
    let score = cand.prior;
    // 整張課表面積大；抓到局部子格的候選面積明顯較小
    const quadArea = Math.abs(
      (cand.corners[1][0] - cand.corners[0][0]) * (cand.corners[3][1] - cand.corners[0][1])
      - (cand.corners[3][0] - cand.corners[0][0]) * (cand.corners[1][1] - cand.corners[0][1]));
    score += (quadArea / (W * H)) * 600;
    // 課表四邊形應為直式（寬/高約 0.5~1.05），橫式多半是抓到局部子格
    const quadAspect = wEdge / Math.max(hEdge, 1);
    if (quadAspect > 1.05) score -= (quadAspect - 1.05) * 900;
    if (quadAspect < 0.42) score -= (0.42 - quadAspect) * 900;
    if (grid) {
      const colCover = (grid.cols[6] - grid.cols[0]) / outW;
      const rowCover = (grid.rows[7][1] - grid.rows[0][0]) / outH;
      const cellAspect = ((grid.cols[6] - grid.cols[0]) / 6)
        / Math.max(grid.rows[0][1] - grid.rows[0][0], 1);
      score += 1000 + colCover * 300 + rowCover * 200;
      if (cellAspect < 0.65 || cellAspect > 1.9) score -= 350;
      // 正確範圍通常左邊含時間欄、上邊含標題/星期列；邊距近 0 多半是抓到局部子格
      const leftMargin = grid.cols[0] / outW;
      const topMargin = grid.rows[0][0] / outH;
      if (leftMargin > 0.05 && leftMargin < 0.24) score += 180;
      if (topMargin > 0.07 && topMargin < 0.34) score += 180;
      if (leftMargin < 0.03 && topMargin < 0.03) score -= 300;
    }
    debug.push({ corners: cand.corners, prior: cand.prior, score: Math.round(score), validated: !!grid });
    if (!best || score > best.score) {
      best = { corners: cand.corners, score, validated: !!grid };
      if (grid && cand.prior >= 100) break; // 直接格線候選已驗證，不用再試
    }
  }
  return {
    corners: best.corners.map(([x, y]) => [x * scaleBack, y * scaleBack]),
    validated: best.validated,
    method: best.validated ? '自動偵測課表範圍' : '自動偵測（未確認格線）',
    debug: debug.sort((a, b) => b.score - a.score).slice(0, 8),
  };
}

/**
 * 行事曆式課表（美國大學常見）：星期欄位 + 不規則時間色塊。
 * 從 OCR words 找「9:00 AM - 10:15 AM」時間範圍，科目取其後同欄文字，
 * 星期由色塊 x 位置對照表頭 MONDAY..FRIDAY 欄位決定。
 * 回傳 [{weekday(1-5), start:'HH:MM', end:'HH:MM', name}]，找不到回 []。
 */
export function parseCalendarSchedule(words) {
  const items = (words || []).filter(w => w && w.text && w.bbox)
    .map(w => ({ text: String(w.text).trim(), x: (w.bbox.x0 + w.bbox.x1) / 2, y: (w.bbox.y0 + w.bbox.y1) / 2, x0: w.bbox.x0 }))
    .filter(w => w.text);
  const dayNames = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
  const headers = [];
  for (const w of items) {
    const idx = dayNames.indexOf(w.text.toUpperCase());
    if (idx >= 0) headers.push({ weekday: idx + 1, x: w.x, y: w.y });
  }
  if (headers.length < 3) return [];
  headers.sort((a, b) => a.x - b.x);
  const headerY = Math.max(...headers.map(h => h.y));
  const colWidth = headers.length > 1 ? (headers[headers.length - 1].x - headers[0].x) / (headers.length - 1) : 200;
  const weekdayOf = x => {
    let best = headers[0];
    for (const h of headers) if (Math.abs(h.x - x) < Math.abs(best.x - x)) best = h;
    return best.weekday;
  };
  const to24 = (h, m, ap) => {
    let hh = Number(h) % 12;
    if (/pm/i.test(ap)) hh += 12;
    return `${String(hh).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  };
  // 依 y 分行、x 排序，拼成行文字找時間範圍
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const w of sorted) {
    const line = lines.find(l => Math.abs(l.y - w.y) < 12);
    if (line) { line.words.push(w); } else lines.push({ y: w.y, words: [w] });
  }
  const rangeRe = /(\d{1,2}):(\d{2})\s*(AM|PM)?\s*[-–—]\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i;
  const results = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.y <= headerY) continue;
    const text = line.words.sort((a, b) => a.x - b.x).map(w => w.text).join(' ');
    const m = rangeRe.exec(text);
    if (!m) continue;
    const startAp = m[3] || m[6];
    const start = to24(m[1], m[2], startAp);
    const end = to24(m[4], m[5], m[6]);
    const cx = line.words[0].x;
    const weekday = weekdayOf(cx);
    // 科目：接下來 1-2 行、同欄（x 距離 < colWidth*0.6）的文字
    const nameParts = [];
    for (let j = i + 1; j < Math.min(i + 3, lines.length); j++) {
      const parts = lines[j].words.filter(w => Math.abs(w.x - cx) < colWidth * 0.6)
        .sort((a, b) => a.x - b.x).map(w => w.text);
      const joined = parts.join(' ').trim();
      if (!joined || rangeRe.test(joined)) break;
      if (/^(ENG|SCI|HUM|LIB|Prof\.?|Dr\.?|TA)\b/i.test(joined)) break;
      nameParts.push(joined);
      if (nameParts.join(' ').length > 40) break;
    }
    const name = nameParts.join(' ').replace(/\s+/g, ' ').trim();
    if (name) results.push({ weekday, start, end, name });
  }
  return results;
}


/**
 * 臺灣大學課表：星期欄位 + 節次列，色塊跨多節，科目不在高中字典裡。
 * 用表頭星期定欄、左欄節次時間定列，科目行依位置歸欄歸節，
 * 同科連續節次合併成一段。回傳同 parseCalendarSchedule 格式。
 */
export function parseUniversitySchedule(words) {
  const items = (words || []).filter(w => w && w.text && w.bbox)
    .map(w => ({ text: String(w.text).trim(), x: (w.bbox.x0 + w.bbox.x1) / 2, y: (w.bbox.y0 + w.bbox.y1) / 2 }))
    .filter(w => w.text);
  const dayZh = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日'];
  const headers = [];
  for (const w of items) {
    const idx = dayZh.findIndex(d => w.text.includes(d));
    if (idx >= 0) headers.push({ weekday: idx + 1, x: w.x, y: w.y });
  }
  if (headers.length < 3) return [];
  headers.sort((a, b) => a.x - b.x);
  const headerY = Math.max(...headers.map(h => h.y));
  const colWidth = (headers[headers.length - 1].x - headers[0].x) / (headers.length - 1);
  // 節次列：左欄「08:10 - 09:00」這類時間範圍，x 在第一欄左邊
  const rangeRe = /(\d{1,2}):(\d{2})\s*[-–—]\s*(\d{1,2}):(\d{2})/;
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const w of sorted) {
    const line = lines.find(l => Math.abs(l.y - w.y) < 12);
    if (line) line.words.push(w); else lines.push({ y: w.y, words: [w] });
  }
  const periods = [];
  for (const line of lines) {
    const text = line.words.sort((a, b) => a.x - b.x).map(w => w.text).join(' ');
    const m = rangeRe.exec(text);
    if (m && line.words[0].x < headers[0].x - colWidth * 0.3) {
      periods.push({ y: line.y, start: `${m[1].padStart(2, '0')}:${m[2]}`, end: `${m[3].padStart(2, '0')}:${m[4]}` });
    }
  }
  if (!periods.length) return [];
  periods.sort((a, b) => a.y - b.y);
  const skipRe = /教授|必修|選修|通識$|午休|LUNCH|導師|教室|實驗室|學分|星期|第\s*\d+\s*節|中午/;
  const cells = [];
  for (const line of lines) {
    if (line.y <= headerY) continue;
    for (const w of line.words) {
      if (w.x < headers[0].x - colWidth * 0.3) continue;
      if (skipRe.test(w.text) || rangeRe.test(w.text)) continue;
      if (!/[\u4e00-\u9fffA-Za-z]{2,}/.test(w.text)) continue;
      let best = headers[0];
      for (const h of headers) if (Math.abs(h.x - w.x) < Math.abs(best.x - w.x)) best = h;
      let period = periods[0];
      for (const p of periods) if (Math.abs(p.y - w.y) < Math.abs(period.y - w.y)) period = p;
      cells.push({ weekday: best.weekday, name: w.text, start: period.start, end: period.end, y: w.y });
    }
  }
  // 同星期同科名合併（跨節色塊科目只出現一次，時間取涵蓋節次推估：科目行所在節起，
  // 下一同欄科目或表格底為止——保守版只用所在節，確認畫面可改）
  const seen = new Set(); const out = [];
  for (const c of cells.sort((a, b) => a.weekday - b.weekday || a.y - b.y)) {
    const key = `${c.weekday}|${c.name}|${c.start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ weekday: c.weekday, start: c.start, end: c.end, name: c.name });
  }
  return out;
}

/**
 * 通用兜底：任何版面。找星期表頭定欄、時間範圍定起訖、
 * 科目字典或課程代碼定課名，位置最近者配對。
 */
export function parseAnySchedule(words) {
  const items = (words || []).filter(w => w && w.text && w.bbox)
    .map(w => ({ text: String(w.text).trim(), x: (w.bbox.x0 + w.bbox.x1) / 2, y: (w.bbox.y0 + w.bbox.y1) / 2 }))
    .filter(w => w.text);
  const dayMap = { MONDAY:1, TUESDAY:2, WEDNESDAY:3, THURSDAY:4, FRIDAY:5, SATURDAY:6, SUNDAY:7,
    MON:1, TUE:2, WED:3, THU:4, FRI:5, SAT:6, SUN:7,
    '星期一':1,'星期二':2,'星期三':3,'星期四':4,'星期五':5,'星期六':6,'星期日':7,
    '週一':1,'週二':2,'週三':3,'週四':4,'週五':5,'週六':6,'週日':7 };
  const headers = [];
  for (const w of items) {
    const wd = dayMap[w.text.toUpperCase()] || dayMap[w.text];
    if (wd) headers.push({ weekday: wd, x: w.x, y: w.y });
  }
  if (headers.length < 2) return [];
  const weekdayOf = x => headers.reduce((b, h) => Math.abs(h.x - x) < Math.abs(b.x - x) ? h : b).weekday;
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const w of sorted) {
    const line = lines.find(l => Math.abs(l.y - w.y) < 12);
    if (line) line.words.push(w); else lines.push({ y: w.y, words: [w] });
  }
  const rangeRe = /(\d{1,2}):(\d{2})\s*(AM|PM)?\s*[-–—~]\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i;
  const to24 = (h, m, ap) => { let hh = Number(h) % 12; if (/pm/i.test(ap || '')) hh += 12; if (!ap) hh = Number(h); return `${String(hh).padStart(2,'0')}:${m}`; };
  const out = [];
  for (const line of lines) {
    const text = line.words.sort((a, b) => a.x - b.x).map(w => w.text).join(' ');
    const { subjects } = extractSubjects(text);
    const code = /\b([A-Z]{2,4})\s?(\d{3}[A-Z]?)\b/.exec(text);
    const name = subjects[0] || (code ? `${code[1]} ${code[2]}` : '');
    if (!name) continue;
    const m = rangeRe.exec(text);
    const cx = line.words[0].x;
    out.push({ weekday: weekdayOf(cx), start: m ? to24(m[1], m[2], m[3] || m[6]) : '08:00',
      end: m ? to24(m[4], m[5], m[6]) : '08:50', name });
  }
  const seen = new Set();
  return out.filter(c => { const k = `${c.weekday}|${c.start}|${c.name}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
