// 純邏輯模組：分類、課表 CSV/JSON、連勝、EXIF 解析。
// 不碰 DOM / IndexedDB，可在瀏覽器與 Node 測試中共用。

export const WEEKDAY_NAMES = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'];

// 固定節次（臺灣高中常見格式，作為匯入預填與手動編輯的預設值）
export const DEFAULT_PERIODS = [
  { period: 1, start: '08:00', end: '08:50' },
  { period: 2, start: '09:10', end: '10:00' },
  { period: 3, start: '10:10', end: '11:00' },
  { period: 4, start: '11:10', end: '12:00' },
  { period: 5, start: '13:10', end: '14:00' },
  { period: 6, start: '14:10', end: '15:00' },
  { period: 7, start: '15:10', end: '16:00' },
  { period: 8, start: '16:10', end: '17:00' },
];

export function timeToMinutes(t) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export function minutesToTime(mins) {
  const h = Math.floor(mins / 60), m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// JS getDay(): 0=週日..6=週六 → 本專案 weekday: 1=週一..7=週日
export function weekdayOf(date) {
  const d = date.getDay();
  return d === 0 ? 7 : d;
}

/**
 * 依拍攝時間分類。
 * slots: [{id, weekday(1-7), start:'HH:MM', end:'HH:MM', subjectIds:[], primarySubjectId}]
 * 規則：先找精準命中時段；沒命中才找緩衝範圍內距離最近的時段。
 * 同時段多科目（或多時段同時命中）→ 全部標籤都給，primary 取第一個時段的 primary。
 * 回傳 {subjectIds, primarySubjectId, matchType:'exact'|'buffer'|'none', slotIds}
 */
export function classifyPhoto(captureDate, slots, bufferMinutes = 10, resolveId = null) {
  const none = { subjectIds: [], primarySubjectId: null, matchType: 'none', slotIds: [] };
  if (!(captureDate instanceof Date) || Number.isNaN(captureDate.getTime())) return none;
  const wd = weekdayOf(captureDate);
  const mins = captureDate.getHours() * 60 + captureDate.getMinutes() + captureDate.getSeconds() / 60;
  const todays = (slots || []).filter(s => s.weekday === wd && Array.isArray(s.subjectIds) && s.subjectIds.length);
  const withRange = todays.map(s => ({ s, start: timeToMinutes(s.start), end: timeToMinutes(s.end) }))
    .filter(x => x.start !== null && x.end !== null && x.end > x.start);

  const exact = withRange.filter(x => mins >= x.start && mins <= x.end);
  let chosen = exact, matchType = 'exact';
  if (!exact.length) {
    if (!bufferMinutes || bufferMinutes <= 0) return none;
    let best = Infinity;
    const scored = withRange.map(x => {
      const dist = mins < x.start ? x.start - mins : mins - x.end;
      if (dist < best) best = dist;
      return { ...x, dist };
    });
    if (best > bufferMinutes) return none;
    chosen = scored.filter(x => x.dist === best);
    matchType = 'buffer';
  }
  const resolve = id => (resolveId ? resolveId(id) : id);
  const subjectIds = [];
  for (const x of chosen) {
    for (const rawId of x.s.subjectIds) {
      const id = resolve(rawId);
      if (id && !subjectIds.includes(id)) subjectIds.push(id);
    }
  }
  let primary = null;
  for (const x of chosen) {
    const pid = x.s.primarySubjectId ? resolve(x.s.primarySubjectId) : null;
    if (pid && subjectIds.includes(pid)) { primary = pid; break; }
  }
  if (!primary) primary = subjectIds[0] || null;
  return { subjectIds, primarySubjectId: primary, matchType, slotIds: chosen.map(x => x.s.id) };
}

/** 重新比對時是否可動這張照片：手動修正過的永遠不覆蓋；只補未分類。 */
export function shouldReclassify(photo) {
  if (!photo || photo.manualOverride) return false;
  return !Array.isArray(photo.subjectIds) || photo.subjectIds.length === 0;
}

// PDF 筆記
// photos 陣列混入 PDF 筆記：{type:'pdf', title, pageCount, mime:'application/pdf', ...}，
// 其餘欄位（subjectIds / starred / note / hash / semesterId…）與照片共用。
// 舊照片沒有 type，一律視為 'photo'。

export const PDF_MIME = 'application/pdf';

/** 檔案是否為 PDF：副檔名 .pdf（不分大小寫）或 MIME 為 application/pdf，任一成立即可。 */
export function isPdfFile(name, type) {
  const mime = String(type || '').split(';')[0].trim().toLowerCase();
  if (mime === PDF_MIME) return true;
  return /\.pdf$/i.test(String(name || '').trim());
}

/**
 * 由檔名推導 PDF 標題：去掉路徑與 .pdf 副檔名，底線/連字號轉空格並壓縮連續空白。
 * 結果為空（無檔名、只有副檔名或符號）時回「未命名筆記」。
 */
export function pdfTitleFromName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const title = base.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return title || '未命名筆記';
}

/**
 * 項目類型：'pdf' | 'photo'。type 明確標示時以 type 為準；
 * 無 type 時由 mime/檔名推斷（舊照片兩者皆非 PDF → 'photo'）。
 */
export function itemType(item) {
  if (!item || typeof item !== 'object') return 'photo';
  if (item.type === 'pdf' || item.type === 'photo') return item.type;
  return isPdfFile(item.name, item.mime || item.blob?.type) ? 'pdf' : 'photo';
}

export function isPdfItem(item) {
  return itemType(item) === 'pdf';
}

/**
 * PDF 匯入分類規劃（純函式）：手動選了科目就用手動的（manualOverride=true），
 * 否則依檔案時間用 classifyPhoto 比對課表；兩者皆無 → 未分類。
 * options: {subjectIds?, primarySubjectId?, fileTime?（ms 或 Date；captureTime/lastModified 亦可）,
 *           slots?, bufferMinutes?, resolveId?}
 * 回傳 {subjectIds, primarySubjectId, manualOverride, matchType:'manual'|'exact'|'buffer'|'none', slotIds}
 */
export function planPdfImportClassification(options = {}) {
  const manualIds = [...new Set((options.subjectIds || []).filter(Boolean))];
  if (manualIds.length) {
    return {
      subjectIds: manualIds,
      primarySubjectId: manualIds.includes(options.primarySubjectId)
        ? options.primarySubjectId : manualIds[0],
      manualOverride: true, matchType: 'manual', slotIds: [],
    };
  }
  const rawTime = options.fileTime ?? options.captureTime ?? options.lastModified;
  const date = rawTime instanceof Date ? rawTime
    : (Number.isFinite(rawTime) && rawTime > 0 ? new Date(rawTime) : null);
  if (!date || Number.isNaN(date.getTime())) {
    return { subjectIds: [], primarySubjectId: null, manualOverride: false, matchType: 'none', slotIds: [] };
  }
  const r = classifyPhoto(date, options.slots || [], options.bufferMinutes ?? 10, options.resolveId || null);
  return { ...r, manualOverride: false };
}

// PDF 註記（手寫筆畫）
// annotations: { "0": [stroke, ...], "2": [...] }，key 為 0 起算頁碼（字串）。
// stroke: {tool:'pen'|'highlighter'|'eraser', color:'#rrggbb',
//          width: 相對頁寬（0.004 ≈ 細筆）, points:[[x,y],...] 座標相對頁面 0-1}
// 備份還原會吃外部檔案，正規化同時是防惡意備份的邊界：非法資料丟棄、座標夾值、數量截斷。

export const ANNOTATION_TOOLS = ['pen', 'highlighter', 'eraser'];
export const ANNOTATION_LIMITS = Object.freeze({
  maxPageIndex: 9999,       // 合法頁碼上限
  maxPages: 1000,           // 最多保留有註記的頁數（取頁碼最小者）
  maxStrokesPerPage: 2000,
  maxTotalStrokes: 20000,
  maxPointsPerStroke: 5000,
  maxTotalPoints: 200000,
  maxWidth: 0.1,            // 筆寬上限（頁寬的 10%）
});

const clamp01 = v => Math.min(1, Math.max(0, v));

/** 單一筆畫正規化；不合法回 null。只保留 tool/color/width/points，深拷貝。 */
function normalizeStroke(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!ANNOTATION_TOOLS.includes(raw.tool)) return null;
  let color = typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color)
    ? raw.color.toLowerCase() : null;
  if (!color) {
    if (raw.tool !== 'eraser') return null; // 橡皮擦顏色無意義，缺省補黑；其餘工具必須有合法顏色
    color = '#000000';
  }
  if (typeof raw.width !== 'number' || !Number.isFinite(raw.width) || raw.width <= 0) return null;
  const width = Math.min(raw.width, ANNOTATION_LIMITS.maxWidth);
  if (!Array.isArray(raw.points)) return null;
  const points = [];
  for (const pt of raw.points.slice(0, ANNOTATION_LIMITS.maxPointsPerStroke)) {
    if (Array.isArray(pt) && pt.length >= 2 &&
        typeof pt[0] === 'number' && Number.isFinite(pt[0]) &&
        typeof pt[1] === 'number' && Number.isFinite(pt[1])) {
      points.push([clamp01(pt[0]), clamp01(pt[1])]);
    }
  }
  if (!points.length) return null;
  return { tool: raw.tool, color, width, points };
}

/**
 * 註記正規化（深拷貝，不改原物件）：
 * - 只保留合法頁碼 key（非負整數；"01" 正規化為 "1" 並與同頁合併）與合法筆畫；
 * - 座標夾在 0-1、筆寬夾上限、顏色轉小寫、額外欄位丟棄、空頁省略；
 * - 超過 ANNOTATION_LIMITS 的頁/筆畫/點數依頁碼與原順序截斷（不整份拒絕）。
 * 非物件輸入（含舊備份缺欄位）回 {}。
 */
export function normalizeAnnotations(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const byPage = new Map(); // pageIndex -> raw strokes（合併 "01"/"1" 這類同頁 key）
  for (const [key, strokes] of Object.entries(raw)) {
    if (!/^\d+$/.test(key) || !Array.isArray(strokes)) continue;
    const page = Number(key);
    if (page > ANNOTATION_LIMITS.maxPageIndex) continue;
    byPage.set(page, [...(byPage.get(page) || []), ...strokes]);
  }
  const out = {};
  let totalStrokes = 0, totalPoints = 0;
  const pages = [...byPage.keys()].sort((a, b) => a - b).slice(0, ANNOTATION_LIMITS.maxPages);
  for (const page of pages) {
    const kept = [];
    for (const rawStroke of byPage.get(page).slice(0, ANNOTATION_LIMITS.maxStrokesPerPage)) {
      if (totalStrokes >= ANNOTATION_LIMITS.maxTotalStrokes) break;
      if (totalPoints >= ANNOTATION_LIMITS.maxTotalPoints) break;
      const stroke = normalizeStroke(rawStroke);
      if (!stroke) continue;
      const budget = ANNOTATION_LIMITS.maxTotalPoints - totalPoints;
      if (stroke.points.length > budget) stroke.points = stroke.points.slice(0, budget);
      kept.push(stroke);
      totalStrokes++;
      totalPoints += stroke.points.length;
    }
    if (kept.length) out[String(page)] = kept;
    if (totalStrokes >= ANNOTATION_LIMITS.maxTotalStrokes ||
        totalPoints >= ANNOTATION_LIMITS.maxTotalPoints) break;
  }
  return out;
}

/**
 * 兩份註記取聯集（深拷貝）：同頁筆畫合併（a 在前、b 的新筆畫接後），
 * 完全相同的筆畫（tool/color/width/points 皆同，經正規化後比較）去重。
 * 結果再套一次數量上限。橡皮擦筆畫順序保留原相對位置，聯集為盡力而為。
 */
export function mergeAnnotations(a, b) {
  const merged = normalizeAnnotations(a);
  const seen = new Map(); // page -> Set<stroke JSON>
  for (const [page, strokes] of Object.entries(merged)) {
    seen.set(page, new Set(strokes.map(s => JSON.stringify(s))));
  }
  for (const [page, strokes] of Object.entries(normalizeAnnotations(b))) {
    if (!merged[page]) { merged[page] = []; seen.set(page, new Set()); }
    for (const stroke of strokes) {
      const key = JSON.stringify(stroke);
      if (seen.get(page).has(key)) continue;
      seen.get(page).add(key);
      merged[page].push(stroke);
    }
  }
  return normalizeAnnotations(merged);
}


// 科目別名 / 合併
// aliases: { 來源科目名: 目標科目名 }，例如 { '專業課輔A': '電工機械' }
// 以名稱對應，匯入課表（CSV/JSON/OCR）時自動歸入目標科目，不建立來源科目資料夾。

/** 沿別名鏈解析到最終目標名稱（循環時停在重複前，不無限迴圈）。 */
export function resolveAliasName(name, aliases) {
  let cur = String(name || '').trim();
  const seen = new Set([cur]);
  while (aliases && aliases[cur] && !seen.has(aliases[cur])) {
    cur = aliases[cur];
    seen.add(cur);
  }
  return cur;
}

/** 檢查新增別名是否合法：不可空白、不可自己歸自己、不可形成循環。回傳 {ok, error} */
export function validateAlias(source, target, aliases) {
  const s = String(source || '').trim(), t = String(target || '').trim();
  if (!s || !t) return { ok: false, error: '來源科目與目標科目都要填' };
  if (s === t) return { ok: false, error: '不能把科目歸入它自己' };
  // 若目標沿現有別名鏈最後會回到來源，就是循環
  let cur = t;
  const seen = new Set();
  while (cur) {
    if (cur === s) return { ok: false, error: `會形成循環：${s} → ${t} → … → ${s}` };
    if (seen.has(cur)) break;
    seen.add(cur);
    cur = aliases?.[cur];
  }
  return { ok: true, error: '' };
}

/** 把課表 entries 的科目名套用別名（去重、primary 同步），回傳新 entries，不改原陣列。 */
export function applyAliasesToEntries(entries, aliases) {
  if (!aliases || !Object.keys(aliases).length) return entries;
  return (entries || []).map(e => {
    const subjectNames = [...new Set(e.subjectNames.map(n => resolveAliasName(n, aliases)))];
    return { ...e, subjectNames, primaryName: resolveAliasName(e.primaryName, aliases) };
  });
}

// 課表 CSV
// 格式：weekday,start,end,subject,subject2,primary
// weekday 用 1-7（1=週一）或中文「週一」皆可讀；輸出用數字。
function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function parseCsvLine(line) {
  const out = []; let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

export function scheduleToCsv(slots, subjectsById) {
  const rows = [['weekday', 'start', 'end', 'subject', 'subject2', 'primary']];
  const sorted = [...(slots || [])].sort((a, b) =>
    a.weekday - b.weekday || String(a.start).localeCompare(String(b.start)));
  for (const s of sorted) {
    const names = (s.subjectIds || []).map(id => subjectsById[id]?.name || '').filter(Boolean);
    if (!names.length) continue;
    const primaryName = subjectsById[s.primarySubjectId]?.name || names[0];
    rows.push([s.weekday, s.start, s.end, names[0] || '', names[1] || '', primaryName]);
  }
  return rows.map(r => r.map(csvEscape).join(',')).join('\n') + '\n';
}

const WEEKDAY_ALIASES = { '週一': 1, '星期一': 1, '一': 1, '週二': 2, '星期二': 2, '二': 2, '週三': 3, '星期三': 3, '三': 3, '週四': 4, '星期四': 4, '四': 4, '週五': 5, '星期五': 5, '五': 5, '週六': 6, '星期六': 6, '六': 6, '週日': 7, '星期日': 7, '日': 7, '天': 7 };

/** 回傳 [{weekday,start,end,subjectNames:[],primaryName}]，格式錯誤的行跳過並收集 errors。 */
export function parseScheduleCsv(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(l => l.trim());
  const entries = [], errors = [];
  lines.forEach((line, idx) => {
    const cells = parseCsvLine(line);
    if (idx === 0 && /weekday/i.test(cells[0])) return; // header
    const [wdRaw, start, end, subject, subject2, primary] = cells;
    const weekday = WEEKDAY_ALIASES[wdRaw] ?? Number(wdRaw);
    if (!(weekday >= 1 && weekday <= 7)) { errors.push(`第 ${idx + 1} 行：星期無法辨識（${wdRaw}）`); return; }
    if (timeToMinutes(start) === null || timeToMinutes(end) === null) { errors.push(`第 ${idx + 1} 行：時間格式錯誤`); return; }
    const subjectNames = [subject, subject2].map(s => (s || '').trim()).filter(Boolean);
    if (!subjectNames.length) { errors.push(`第 ${idx + 1} 行：缺少科目`); return; }
    entries.push({
      weekday, start: minutesToTime(timeToMinutes(start)), end: minutesToTime(timeToMinutes(end)),
      subjectNames, primaryName: (primary || '').trim() || subjectNames[0],
    });
  });
  return { entries, errors };
}

// 設定 JSON（不含照片本體）
export function buildConfigExport(state) {
  const { semesters, currentSemesterId } = migrateToSemesters(state);
  const current = semesters.find(x => x.id === currentSemesterId) || semesters[0];
  return {
    app: 'kexia', version: 2, exportedAt: new Date().toISOString(),
    semesters, currentSemesterId,
    // 舊版相容欄位：目前學期的科目/課表/匯入紀錄
    subjects: current.subjects, slots: current.slots,
    settings: state.settings || {}, checkins: state.checkins || [], aliases: state.aliases || {},
    freezeDays: state.freezeDays || [], freezes: state.freezes ?? 2, learnProgress: state.learnProgress || 0, learnAwarded: state.learnAwarded || [],
    importedMediaIds: current.importedMediaIds,
  };
}
export function parseConfigImport(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object') throw new Error('檔案格式不正確');
  const hasSemesters = Array.isArray(data.semesters) && data.semesters.length > 0;
  if (!hasSemesters && (!Array.isArray(data.subjects) || !Array.isArray(data.slots))) {
    throw new Error('缺少 subjects / slots 欄位');
  }
  const aliases = {};
  if (data.aliases && typeof data.aliases === 'object') {
    for (const [s, t] of Object.entries(data.aliases)) {
      if (typeof s === 'string' && typeof t === 'string' && validateAlias(s, t, aliases).ok) {
        aliases[s.trim()] = t.trim();
      }
    }
  }
  const migrated = migrateToSemesters(data);
  const current = migrated.semesters.find(x => x.id === migrated.currentSemesterId) || migrated.semesters[0];
  return {
    semesters: migrated.semesters, currentSemesterId: migrated.currentSemesterId,
    subjects: current.subjects,
    slots: current.slots,
    settings: (data.settings && typeof data.settings === 'object')
      ? { ...data.settings, importRange: normalizeImportRange(data.settings.importRange) } : {},
    checkins: Array.isArray(data.checkins) ? data.checkins.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    freezeDays: Array.isArray(data.freezeDays) ? data.freezeDays.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    freezes: Number.isFinite(data.freezes) ? Math.max(0, Math.min(2, data.freezes)) : 2,
    learnProgress: Number.isFinite(data.learnProgress) ? Math.max(0, Math.min(4, data.learnProgress)) : 0,
    learnAwarded: Array.isArray(data.learnAwarded) ? data.learnAwarded.filter(x => typeof x === 'string') : [],
    aliases,
    importedMediaIds: current.importedMediaIds,
  };
}

// 每日簽到連勝
export function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function addDaysKey(key, delta) {
  const [y, m, d] = key.split('-').map(Number);
  const dt = new Date(y, m - 1, d + delta);
  return localDateKey(dt);
}
/**
 * checkins: ['YYYY-MM-DD', ...]（本機日期）
 * 回傳 {checkedToday, currentStreak, longestStreak, totalDays}
 * currentStreak：漏簽日有連勝保護覆蓋才不中斷（保護日不計數），沒保護就歸零。
 */
export function computeStreak(checkins, today = new Date(), freezeDays = []) {
  const days = [...new Set((checkins || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  const set = new Set(days);
  const frozen = new Set((freezeDays || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)));
  const todayKey = localDateKey(today);
  const checkedToday = set.has(todayKey);
  // 連勝保護（參考 Duolingo Streak Freeze）：漏簽那天有保護覆蓋才不中斷，保護日不計入天數
  const bridged = (a, b) => {
    let cur = addDaysKey(a, 1);
    while (cur < b) { if (!frozen.has(cur)) return false; cur = addDaysKey(cur, 1); }
    return true;
  };
  const chains = [];
  for (const d of days) {
    const last = chains[chains.length - 1];
    if (last && bridged(last[last.length - 1], d)) last.push(d);
    else chains.push([d]);
  }
  const longestStreak = chains.reduce((m, ch) => Math.max(m, ch.length), 0);
  const lastChain = chains[chains.length - 1];
  const alive = lastChain && bridged(lastChain[lastChain.length - 1], todayKey)
    && lastChain[lastChain.length - 1] <= todayKey;
  return { checkedToday, currentStreak: alive ? lastChain.length : 0, longestStreak, totalDays: set.size };
}

/**
 * 連勝保護結算（Duolingo 式）：起始 2 個、上限 2 個；漏簽一天自動消耗 1 個覆蓋那天，
 * 保護用完再漏就中斷、不再消耗。補卡靠學習進度（標重點/寫備註），見 app.js。
 * 輸入/回傳 {checkins, freezeDays, freezes, freezeMilestones, usedNow:[日期]}
 */
export function reconcileFreezes(input, today = new Date()) {
  const checkins = [...new Set((input.checkins || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  const freezeDays = [...new Set((input.freezeDays || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  let freezes = Number.isFinite(input.freezes) ? Math.max(0, Math.min(2, input.freezes)) : 2;
  const freezeMilestones = input.freezeMilestones ?? null; // 請假卡靠學習進度補，不靠天數
  const usedNow = [];
  const todayKey = localDateKey(today);
  const lastActivity = [...checkins, ...freezeDays].sort().pop();
  if (lastActivity && lastActivity < todayKey) {
    let cur = addDaysKey(lastActivity, 1);
    while (cur < todayKey) {
      if (freezes <= 0) break; // 保護用完：連勝中斷，之後的漏簽不再消耗
      freezes--; freezeDays.push(cur); usedNow.push(cur);
      cur = addDaysKey(cur, 1);
    }
  }
  return { checkins, freezeDays: freezeDays.sort(), freezes, freezeMilestones, usedNow };
}

// JPEG EXIF 解析（純 JS，只讀 DateTimeOriginal / DateTime）
/**
 * 輸入 ArrayBuffer，回傳 Date 或 null。
 * 只處理 JPEG APP1 Exif；非 JPEG / 無 EXIF / 格式異常一律回 null，不丟例外。
 */
export function parseExifDateTimeOriginal(buffer) {
  try {
    const view = new DataView(buffer);
    if (view.byteLength < 4 || view.getUint16(0) !== 0xFFD8) return null; // 非 JPEG
    let offset = 2;
    while (offset + 4 <= view.byteLength) {
      const marker = view.getUint16(offset);
      if ((marker & 0xFF00) !== 0xFF00) return null;
      if (marker === 0xFFDA) break; // SOS，後面是影像資料
      const size = view.getUint16(offset + 2);
      if (size < 2) return null;
      if (marker === 0xFFE1 && offset + 10 <= view.byteLength &&
          view.getUint32(offset + 4) === 0x45786966 && view.getUint16(offset + 8) === 0x0000) {
        return readExifTiff(view, offset + 10);
      }
      offset += 2 + size;
    }
    return null;
  } catch { return null; }
}

function readExifTiff(view, tiffStart) {
  const byteOrder = view.getUint16(tiffStart);
  const little = byteOrder === 0x4949; // 'II'
  if (!little && byteOrder !== 0x4D4D) return null; // 'MM'
  const u16 = o => view.getUint16(o, little);
  const u32 = o => view.getUint32(o, little);
  if (u16(tiffStart + 2) !== 42) return null;

  const readAscii = (entryOffset) => {
    const count = u32(entryOffset + 4);
    if (count <= 0 || count > 64) return null;
    const valueOffset = count <= 4 ? entryOffset + 8 : tiffStart + u32(entryOffset + 8);
    let s = '';
    for (let i = 0; i < count; i++) {
      const code = view.getUint8(valueOffset + i);
      if (code === 0) break;
      s += String.fromCharCode(code);
    }
    return s.trim();
  };
  const scanIfd = (ifdOffset) => {
    const found = {};
    if (ifdOffset <= 0 || tiffStart + ifdOffset + 2 > view.byteLength) return found;
    const count = u16(tiffStart + ifdOffset);
    for (let i = 0; i < count; i++) {
      const e = tiffStart + ifdOffset + 2 + i * 12;
      if (e + 12 > view.byteLength) break;
      const tag = u16(e);
      if (tag === 0x9003) found.original = readAscii(e);        // DateTimeOriginal
      else if (tag === 0x0132) found.modified = readAscii(e);   // DateTime
      else if (tag === 0x8769) found.exifIfd = u32(e + 8);      // ExifIFD pointer
    }
    return found;
  };
  const ifd0 = scanIfd(u32(tiffStart + 4));
  let str = null;
  if (ifd0.exifIfd) str = scanIfd(ifd0.exifIfd).original;
  if (!str) str = ifd0.original || ifd0.modified || null;
  if (!str) return null;
  const m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(str);
  if (!m) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  return Number.isNaN(date.getTime()) ? null : date;
}

// 重複照片去重
// hash：'sha256:<hex>'（內容雜湊）；crypto.subtle 不可用時 fallback 指紋。
export function fallbackFingerprint(name, size, lastModified) {
  return `fp:${String(name || '')}|${Number(size) || 0}|${Number(lastModified) || 0}`;
}

/** 保留優先分數：星號 > 備註 > 手動改分類；同分比最早匯入。 */
export function photoKeepScore(p) {
  return (p?.starred ? 4 : 0) + (p?.note && String(p.note).trim() ? 2 : 0) + (p?.manualOverride ? 1 : 0);
}
const importedAtOf = p => (Number.isFinite(p?.importedAt) ? p.importedAt
  : Number.isFinite(p?.captureTime) ? p.captureTime : Infinity);

/** 一組重複照片中決定保留哪張、刪哪些（不改原陣列）。 */
export function pickDuplicateKeeper(group) {
  const sorted = [...group].sort((a, b) =>
    photoKeepScore(b) - photoKeepScore(a) || importedAtOf(a) - importedAtOf(b));
  return { keep: sorted[0], remove: sorted.slice(1) };
}

/** 依 hash 分組找重複；沒 hash 的照片不參與（呼叫端先補算）。 */
export function findDuplicateGroups(photos) {
  const byHash = new Map();
  for (const p of photos || []) {
    if (!p?.hash) continue;
    if (!byHash.has(p.hash)) byHash.set(p.hash, []);
    byHash.get(p.hash).push(p);
  }
  return [...byHash.entries()].filter(([, g]) => g.length > 1)
    .map(([hash, group]) => ({ hash, count: group.length, ...pickDuplicateKeeper(group) }));
}

/**
 * 刪除副本前把資訊合併進保留的那張：星號、備註、手動分類都不遺失。
 * 回傳要寫回 keep 的欄位（不直接改物件）。
 */
export function mergeDuplicateMetadata(keep, removes) {
  const all = [keep, ...(removes || [])];
  const notes = [...new Set(all.map(p => String(p.note || '').trim()).filter(Boolean))];
  const manual = all.find(p => p.manualOverride);
  return {
    starred: all.some(p => p.starred),
    note: notes.join('\n'),
    manualOverride: !!manual,
    subjectIds: manual ? [...(manual.subjectIds || [])] : [...(keep.subjectIds || [])],
    primarySubjectId: manual ? (manual.primarySubjectId ?? null) : (keep.primarySubjectId ?? null),
    mediaId: keep.mediaId ?? all.find(p => p.mediaId != null)?.mediaId ?? null,
    // PDF 重複檔：各副本的註記取聯集，刪副本不遺失筆畫（照片恆為 {}）
    annotations: all.reduce((acc, p) => mergeAnnotations(acc, p.annotations), {}),
  };
}

// 上課時間篩選（重用 classifyPhoto，避免兩套邏輯）
export function isClassTime(date, slots, bufferMinutes = 10, resolveId = null) {
  return classifyPhoto(date, slots, bufferMinutes, resolveId).matchType !== 'none';
}

/** items: [{dateTaken(ms)|captureTime(ms), ...}] → 只留上課時間（含緩衝）內的。 */
export function filterClassTimeItems(items, slots, bufferMinutes = 10, resolveId = null) {
  return (items || []).filter(it => {
    const ms = it.dateTaken ?? it.captureTime;
    return Number.isFinite(ms) && ms > 0 && isClassTime(new Date(ms), slots, bufferMinutes, resolveId);
  });
}

// 一鍵匯入日期範圍
// range: {mode:'semester'|'30d'|'90d'|'custom'|'all', customDate:'YYYY-MM-DD'}
// 預設本學期，避免一次把多年前的舊照片全部匯入。
export const IMPORT_RANGE_MODES = ['semester', '30d', '90d', 'custom', 'all'];
export const DEFAULT_IMPORT_RANGE = { mode: 'semester', customDate: '', endDate: '' };

/** 驗證/正規化匯入範圍設定；不合法一律退回預設（本學期）。 */
export function normalizeImportRange(raw) {
  if (!raw || typeof raw !== 'object' || !IMPORT_RANGE_MODES.includes(raw.mode)) {
    return { ...DEFAULT_IMPORT_RANGE };
  }
  const customDate = /^\d{4}-\d{2}-\d{2}$/.test(raw.customDate || '') ? raw.customDate : '';
  const endDate = /^\d{4}-\d{2}-\d{2}$/.test(raw.endDate || '') ? raw.endDate : '';
  if (raw.mode === 'custom' && !customDate) return { ...DEFAULT_IMPORT_RANGE, endDate };
  return { mode: raw.mode, customDate, endDate };
}

/** 本學期起始日（本機 00:00）：9–1 月為上學期（起始 9/1，1 月屬前一年 9/1），2–8 月為下學期（起始 2/1）。 */
// 地區學制範本：學期起始月、節次時間、週起始。
// tw 臺灣學期制；us 美國 semester（8 月/1 月）；uk 英國三學期（9 月/1 月/4 月）。
export const REGION_PRESETS = {
  tw: { id: 'tw', termStarts: [9, 2], weekStart: 1, periods: DEFAULT_PERIODS },
  us: { id: 'us', termStarts: [8, 1], weekStart: 0, periods: [
    { period: 1, start: '08:00', end: '08:50' }, { period: 2, start: '08:55', end: '09:45' },
    { period: 3, start: '09:50', end: '10:40' }, { period: 4, start: '10:45', end: '11:35' },
    { period: 5, start: '12:10', end: '13:00' }, { period: 6, start: '13:05', end: '13:55' },
    { period: 7, start: '14:00', end: '14:50' } ] },
  'us-block': { id: 'us-block', termStarts: [8, 1], weekStart: 0, periods: [
    { period: 1, start: '08:00', end: '09:30' }, { period: 2, start: '09:35', end: '11:05' },
    { period: 3, start: '11:40', end: '13:10' }, { period: 4, start: '13:15', end: '14:45' } ] },
  uk: { id: 'uk', termStarts: [9, 1, 4], weekStart: 1, periods: [
    { period: 1, start: '09:00', end: '10:00' }, { period: 2, start: '10:00', end: '11:00' },
    { period: 3, start: '11:20', end: '12:20' }, { period: 4, start: '13:20', end: '14:20' },
    { period: 5, start: '14:20', end: '15:20' } ] },
};
export function normalizeRegion(v) { return REGION_PRESETS[v] ? v : 'tw'; }
export function periodsForRegion(region) { return REGION_PRESETS[normalizeRegion(region)].periods; }

export function semesterStartDate(now = new Date(), region = 'tw') {
  const starts = REGION_PRESETS[normalizeRegion(region)].termStarts;
  const y = now.getFullYear(), m = now.getMonth() + 1;
  let best = null;
  for (const yy of [y - 1, y]) for (const sm of starts) {
    const d = new Date(yy, sm - 1, 1);
    if (d <= now && (!best || d > best)) best = d;
  }
  return best;
}

/**
 * 範圍起始時間（ms，本機 00:00，含當天）；'all' 回傳 null（不限制）。
 * 最近 N 天含今天共 N 個日曆天。
 */
export function importRangeStartMs(range, now = new Date(), region = 'tw') {
  const r = normalizeImportRange(range);
  if (r.mode === 'all') return null;
  if (r.mode === 'semester') return semesterStartDate(now, region).getTime();
  if (r.mode === '30d' || r.mode === '90d') {
    const days = r.mode === '30d' ? 30 : 90;
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();
  }
  const [y, m, d] = r.customDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  // 擋 2026-02-31 這類溢位日期
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    return semesterStartDate(now, region).getTime();
  }
  return dt.getTime();
}

/** ms 是否在範圍內（起始日當天含；無效時間戳視為範圍外）。 */
export function importRangeEndMs(range) {
  const r = normalizeImportRange(range);
  if (!r.endDate) return null;
  const [y, m, d] = r.endDate.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return new Date(y, m - 1, d + 1).getTime() - 1; // 結束日當天含
}
export function isWithinImportRange(ms, range, now = new Date()) {
  if (!Number.isFinite(ms)) return false;
  const start = importRangeStartMs(range, now);
  if (start !== null && ms < start) return false;
  const end = importRangeEndMs(range);
  if (end !== null && ms > end) return false;
  return true;
}

/** items → {kept, skipped}，依 dateTaken/captureTime 篩日期範圍。 */
export function filterByImportRange(items, range, now = new Date()) {
  const kept = [], skipped = [];
  for (const it of items || []) {
    const ms = it.dateTaken ?? it.captureTime;
    (isWithinImportRange(ms, range, now) ? kept : skipped).push(it);
  }
  return { kept, skipped };
}

// 學期工作區
// 每學期各自的科目、課表、匯入紀錄；照片以 semesterId 歸屬學期。
// 別名、簽到、設定為全域共用。舊版資料（無 semesters）自動遷移為「本學期」。
export const DEFAULT_SEMESTER_ID = 'semester-1';
export const DEFAULT_SEMESTER_NAME = '本學期';

const cleanSubjects = list => (Array.isArray(list) ? list.filter(x => x && x.id && x.name) : []);
const cleanSlots = list => (Array.isArray(list)
  ? list.filter(x => x && x.weekday >= 1 && x.weekday <= 7 && Array.isArray(x.subjectIds)) : []);
const cleanMediaIds = list => (Array.isArray(list)
  ? [...new Set(list.filter(x => typeof x === 'string' || typeof x === 'number').map(String))] : []);
const cleanExceptions = list => (Array.isArray(list)
  ? list.filter(x => x && /^\d{4}-\d{2}-\d{2}$/.test(x.date) && Array.isArray(x.slots))
      .map(x => ({ date: x.date, label: String(x.label || ''), slots: cleanSlots(x.slots) }))
  : []);

export function makeSemester(id, name, data = {}) {
  return {
    id: String(id || DEFAULT_SEMESTER_ID),
    name: String(name || '').trim() || DEFAULT_SEMESTER_NAME,
    subjects: cleanSubjects(data.subjects),
    slots: cleanSlots(data.slots),
    importedMediaIds: cleanMediaIds(data.importedMediaIds),
    exceptions: cleanExceptions(data.exceptions),
  };
}

/**
 * 把任意舊/新 state 正規化為 {semesters, currentSemesterId}。
 * 舊版（subjects/slots/importedMediaIds 在頂層）→ 包成第一個學期「本學期」，資料不遺失。
 * 已有 semesters → 驗證每學期欄位、去重 id、current 不存在時退回第一個。
 */
export function migrateToSemesters(saved) {
  const src = (saved && typeof saved === 'object') ? saved : {};
  if (Array.isArray(src.semesters) && src.semesters.length) {
    const seen = new Set();
    const semesters = [];
    for (const raw of src.semesters) {
      if (!raw || typeof raw !== 'object') continue;
      let id = String(raw.id || `semester-${semesters.length + 1}`);
      while (seen.has(id)) id = `${id}-x`;
      seen.add(id);
      semesters.push(makeSemester(id, raw.name, raw));
    }
    if (semesters.length) {
      const currentSemesterId = semesters.some(x => x.id === src.currentSemesterId)
        ? src.currentSemesterId : semesters[0].id;
      return { semesters, currentSemesterId };
    }
  }
  const first = makeSemester(DEFAULT_SEMESTER_ID, DEFAULT_SEMESTER_NAME, src);
  return { semesters: [first], currentSemesterId: first.id };
}

/** 某學期的照片（隔離：A 學期照片不會出現在 B 學期）。 */
export function photosForSemester(photos, semesterId) {
  return (photos || []).filter(p => p && p.semesterId === semesterId);
}

/**
 * 舊照片（無 semesterId 或指向不存在的學期）歸入指定學期。
 * 回傳 {photos: 新陣列（只複製有改的）, changed: 被改的照片（呼叫端回存）}。
 * 星號/備註/手動分類等欄位原樣保留。
 */
export function assignLegacyPhotos(photos, semesterId, validSemesterIds = null) {
  const valid = validSemesterIds ? new Set(validSemesterIds) : null;
  const changed = [];
  const out = (photos || []).map(p => {
    if (p && p.semesterId && (!valid || valid.has(p.semesterId))) return p;
    const next = { ...p, semesterId };
    changed.push(next);
    return next;
  });
  return { photos: out, changed };
}

/**
 * 刪除整個學期：只刪該學期照片與課表/科目，其他學期不受影響。
 * 刪到剩最後一個時，重置為空的「本學期」（App 永遠至少有一個學期）。
 * 回傳 {semesters, currentSemesterId, photos, removedPhotoIds}，不改原陣列。
 */
export function deleteSemesterData(semesters, photos, semesterId, currentSemesterId) {
  const removedPhotoIds = photosForSemester(photos, semesterId).map(p => p.id);
  const keptPhotos = (photos || []).filter(p => !p || p.semesterId !== semesterId);
  let nextSemesters = (semesters || []).filter(x => x.id !== semesterId);
  if (!nextSemesters.length) nextSemesters = [makeSemester(DEFAULT_SEMESTER_ID, DEFAULT_SEMESTER_NAME)];
  const nextCurrent = nextSemesters.some(x => x.id === currentSemesterId)
    ? currentSemesterId : nextSemesters[0].id;
  return { semesters: nextSemesters, currentSemesterId: nextCurrent, photos: keptPhotos, removedPhotoIds };
}

// 批次選取
/** 切換單張選取，回傳新 Set（不改原集合）。 */
export function toggleSelected(selected, id) {
  const next = new Set(selected || []);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}
/** 全選本頁：把 list 全部 id 加入選取（保留既有選取）。 */
export function selectAllInList(selected, list) {
  const next = new Set(selected || []);
  for (const p of list || []) if (p && p.id != null) next.add(p.id);
  return next;
}
/** 本頁是否已全選（空清單視為未全選）。 */
export function isAllSelected(selected, list) {
  const ids = (list || []).filter(p => p && p.id != null).map(p => p.id);
  return ids.length > 0 && ids.every(id => selected && selected.has(id));
}

// 每日簽到提醒
/** 解析 "HH:MM" 提醒時間；不合法回傳 null。 */
export function parseReminderTime(value) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(value || '').trim());
  if (!m) return null;
  return { hour: Number(m[1]), minute: Number(m[2]) };
}
/**
 * 下一次提醒時間：今天的時間還沒到就今天，到了（含剛好）就明天。
 * time 不合法時用預設 20:00。回傳 Date。
 */
export function nextReminderDate(time, now = new Date()) {
  const t = parseReminderTime(time) || { hour: 20, minute: 0 };
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), t.hour, t.minute, 0, 0);
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
  return next;
}
/**
 * 某星期（1=週一…7=週日）的通知內文：列出當天科目（依上課順序去重）。
 * subjectsById: {id: name}。沒課或沒科目時用通用文案。
 */
export function reminderBodyForWeekday(slots, subjectsById, weekday) {
  const names = [];
  const todays = (slots || []).filter(s => s && s.weekday === weekday)
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  for (const slot of todays) {
    for (const id of slot.subjectIds || []) {
      const name = subjectsById && subjectsById[id];
      if (name && !names.includes(name)) names.push(name);
    }
  }
  if (!names.length) return '匯入今天拍的課堂照片，順便複習重點吧！';
  const list = names.length > 4 ? `${names.slice(0, 4).join('、')}等 ${names.length} 科` : names.join('、');
  return `今天有${list}，匯入今天拍的課堂照片，順便複習重點吧！`;
}
/** 整週通知內文 {1..7: text}，傳給原生端依星期取用，避免隔天文案過期。 */
export function reminderBodiesByWeekday(slots, subjectsById) {
  const out = {};
  for (let wd = 1; wd <= 7; wd++) out[wd] = reminderBodyForWeekday(slots, subjectsById, wd);
  return out;
}

// 資料安全：備份提醒
// 照片與 PDF 只存在本機，完整備份是唯一救回手段；提醒節奏要克制，不煩人。
export const BACKUP_REMINDER = {
  staleDays: 14,        // 超過 14 天未備份（且有資料）提醒
  newItems: 50,         // 備份後新增 >= 50 項提醒
  neverItems: 20,       // 從未備份且已有 >= 20 項提醒
  snoozeDays: 3,        // 「稍後提醒」3 天內不再顯示
};
const DAY_MS = 86400000;
const validTime = v => (Number.isFinite(v) && v > 0 ? v : null);
const validCount = v => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

// 主題配色：只改 App 介面主色（--accent 等 CSS 變數），不影響桌面圖示。
export const THEMES = [
  { id: 'blue', name: '藍（預設）', swatch: '#3b82f6' },
  { id: 'teal', name: '青綠', swatch: '#14b8a6' },
  { id: 'amber', name: '琥珀橘', swatch: '#f59e0b' },
  { id: 'violet', name: '紫羅蘭', swatch: '#8b5cf6' },
  { id: 'rose', name: '玫瑰紅', swatch: '#f43f5e' },
];
export const normalizeTheme = v => (THEMES.some(t => t.id === v) ? v : 'blue');

/** 正規化資料安全相關設定（舊版設定缺欄位時補預設，不遺失既有值）。 */
export function normalizeDataSafetySettings(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  return {
    backupReminderEnabled: s.backupReminderEnabled !== false,
    lastBackupAt: validTime(s.lastBackupAt),
    lastBackupItemCount: validCount(s.lastBackupItemCount),
    backupReminderSnoozedUntil: validTime(s.backupReminderSnoozedUntil),
    transferNoticeDismissed: !!s.transferNoticeDismissed,
  };
}

/**
 * 是否該顯示備份提醒。
 * input: {now, totalItems, lastBackupAt, lastBackupItemCount, snoozedUntil, enabled}
 * 回傳 {show, reason:'never'|'stale'|'many-new'|null, newItems, daysSinceBackup}
 * 還原不算備份：呼叫端只在匯出備份成功時更新 lastBackupAt。
 */
export function backupReminderStatus(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const total = validCount(input.totalItems);
  const last = validTime(input.lastBackupAt);
  const newItems = last ? Math.max(0, total - validCount(input.lastBackupItemCount)) : total;
  const daysSinceBackup = last ? Math.max(0, Math.floor((now - last) / DAY_MS)) : null;
  const none = { show: false, reason: null, newItems, daysSinceBackup };
  if (input.enabled === false) return none;
  if (validTime(input.snoozedUntil) && input.snoozedUntil > now) return none;
  if (!total) return none;
  if (!last) {
    return total >= BACKUP_REMINDER.neverItems
      ? { show: true, reason: 'never', newItems, daysSinceBackup } : none;
  }
  if (newItems >= BACKUP_REMINDER.newItems) {
    return { show: true, reason: 'many-new', newItems, daysSinceBackup };
  }
  if (now - last > BACKUP_REMINDER.staleDays * DAY_MS) {
    return { show: true, reason: 'stale', newItems, daysSinceBackup };
  }
  return none;
}

// 考前複習：依科目與時間範圍整理重點、最近項目與備註
/**
 * items: 本學期照片/PDF；options: {subjectId('all'|科目 id), rangeDays(7|30|null), now}
 * 回傳 {starred, recent, notes, total}，皆依拍攝時間新到舊。
 * starred 不受時間範圍限制（重點就是要留著）；recent 只放非重點且在範圍內；
 * notes 放範圍內有備註的項目（可與 starred/recent 重疊，UI 分區顯示）。
 */
export function buildExamReview(items, options = {}) {
  const subjectId = options.subjectId || 'all';
  const rangeDays = Number.isFinite(options.rangeDays) && options.rangeDays > 0 ? options.rangeDays : null;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const since = rangeDays ? now - rangeDays * 86400000 : null;
  const inScope = (items || []).filter(p => p &&
    (subjectId === 'all' || (p.subjectIds || []).includes(subjectId)));
  const desc = (a, b) => (b.captureTime || 0) - (a.captureTime || 0);
  const starred = inScope.filter(p => p.starred).sort(desc);
  const recent = inScope.filter(p => !p.starred && (since === null || p.captureTime >= since)).sort(desc);
  const notes = inScope.filter(p => String(p.note || '').trim() && (since === null || p.captureTime >= since || p.starred)).sort(desc);
  return { starred, recent, notes, total: inScope.length };
}

// 調課／代課例外：某一天不照每週課表（補課日照別天課表、停課日無課）
/** 由來源星期複製出例外日 slots（weekday 改成例外日當天星期）；sourceWeekday='off' 回傳空陣列。 */
export function buildExceptionSlots(slots, sourceWeekday, targetWeekday) {
  if (sourceWeekday === 'off') return [];
  return (slots || []).filter(x => x && x.weekday === Number(sourceWeekday))
    .map(x => ({ ...x, weekday: targetWeekday, subjectIds: [...(x.subjectIds || [])] }));
}
/** 某日期實際生效的 slots：有例外就用例外，沒有就用每週課表。dateKey 為 YYYY-MM-DD（本機）。 */
export function slotsForDate(slots, exceptions, dateKey) {
  const ex = (exceptions || []).find(x => x && x.date === dateKey);
  return ex ? (ex.slots || []) : (slots || []);
}
export function exceptionForDate(exceptions, dateKey) {
  return (exceptions || []).find(x => x && x.date === dateKey) || null;
}

// 外觀：三種版面風格 × 淺色/深色/跟隨系統
export const APPEARANCE_STYLES = [
  { id:'a', name:'A 暖紙', desc:'暖紙底（深色暖深底）、深藍綠主色、科目色票索引' },
  { id:'b', name:'B 暖墨', desc:'芥末金主色、編輯排版（深色暖黑底）' },
  { id:'c', name:'C 活頁索引', desc:'襯線大標、黑白索引標記（深色為白）' },
];
export const normalizeAppearanceStyle = v => (APPEARANCE_STYLES.some(x=>x.id===v) ? v : 'a');
export const normalizeAppearanceMode = v => (['light','dark','auto'].includes(v) ? v : 'auto');
export function resolveAppearanceMode(mode, prefersDark) {
  const m = normalizeAppearanceMode(mode);
  return m === 'auto' ? (prefersDark ? 'dark' : 'light') : m;
}

/** 尚未處理的漏簽日（最後活動之後、今天之前，且沒被請假卡覆蓋）。 */
export function pendingMissedDays(input, today = new Date()) {
  const checkins = [...new Set((input.checkins || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)))].sort();
  const freezeDays = new Set((input.freezeDays || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)));
  const todayKey = localDateKey(today);
  const lastActivity = [...checkins, ...freezeDays].sort().pop();
  if (!lastActivity || lastActivity >= todayKey) return [];
  const missed = [];
  let cur = addDaysKey(lastActivity, 1);
  while (cur < todayKey) { if (!freezeDays.has(cur) && cur > (input.abandonedThrough || '')) missed.push(cur); cur = addDaysKey(cur, 1); }
  return missed;
}
