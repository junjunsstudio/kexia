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


// ---------- 科目別名 / 合併 ----------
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

// ---------- 課表 CSV ----------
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

// ---------- 設定 JSON（不含照片本體） ----------
export function buildConfigExport(state) {
  return {
    app: 'class-photo-organizer', version: 1, exportedAt: new Date().toISOString(),
    subjects: state.subjects || [], slots: state.slots || [],
    settings: state.settings || {}, checkins: state.checkins || [], aliases: state.aliases || {},
    importedMediaIds: state.importedMediaIds || [],
  };
}
export function parseConfigImport(text) {
  const data = JSON.parse(text);
  if (!data || typeof data !== 'object') throw new Error('檔案格式不正確');
  if (!Array.isArray(data.subjects) || !Array.isArray(data.slots)) throw new Error('缺少 subjects / slots 欄位');
  const aliases = {};
  if (data.aliases && typeof data.aliases === 'object') {
    for (const [s, t] of Object.entries(data.aliases)) {
      if (typeof s === 'string' && typeof t === 'string' && validateAlias(s, t, aliases).ok) {
        aliases[s.trim()] = t.trim();
      }
    }
  }
  return {
    subjects: data.subjects.filter(s => s && s.id && s.name),
    slots: data.slots.filter(s => s && s.weekday >= 1 && s.weekday <= 7 && Array.isArray(s.subjectIds)),
    settings: (data.settings && typeof data.settings === 'object') ? data.settings : {},
    checkins: Array.isArray(data.checkins) ? data.checkins.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    aliases,
    importedMediaIds: Array.isArray(data.importedMediaIds)
      ? data.importedMediaIds.filter(x => typeof x === 'string' || typeof x === 'number').map(String) : [],
  };
}

// ---------- 每日簽到連勝 ----------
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
 * currentStreak：今天已簽到 → 連到今天；今天未簽但昨天有 → 連勝尚未中斷，計到昨天。
 */
export function computeStreak(checkins, today = new Date()) {
  const set = new Set((checkins || []).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)));
  const todayKey = localDateKey(today);
  const checkedToday = set.has(todayKey);
  let cursor = checkedToday ? todayKey : addDaysKey(todayKey, -1);
  let currentStreak = 0;
  while (set.has(cursor)) { currentStreak++; cursor = addDaysKey(cursor, -1); }
  let longestStreak = 0;
  for (const key of set) {
    if (!set.has(addDaysKey(key, -1))) { // 連續段起點
      let len = 0, c = key;
      while (set.has(c)) { len++; c = addDaysKey(c, 1); }
      if (len > longestStreak) longestStreak = len;
    }
  }
  return { checkedToday, currentStreak, longestStreak, totalDays: set.size };
}

// ---------- JPEG EXIF 解析（純 JS，只讀 DateTimeOriginal / DateTime） ----------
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

// ---------- 重複照片去重 ----------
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
  };
}

// ---------- 上課時間篩選（重用 classifyPhoto，避免兩套邏輯） ----------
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
