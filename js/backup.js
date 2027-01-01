// 完整備份/還原：標準 ZIP（store 無壓縮，照片本身已是壓縮格式）+ 可選密碼加密。
// 純 JS 自寫 ZIP writer/reader + CRC32，不引外部套件，維持離線與隱私。
// 加密：WebCrypto AES-256-GCM + PBKDF2-HMAC-SHA256（檔案副檔名 .zip.enc）。
// 不碰 DOM / IndexedDB，可在瀏覽器與 Node 測試中共用（Blob / crypto.subtle 兩邊都有）。

import {
  migrateToSemesters, normalizeImportRange, validateAlias,
  itemType, isPdfItem, pdfTitleFromName, PDF_MIME,
  normalizeAnnotations, mergeAnnotations,
} from './core.js';

export const BACKUP_FORMAT = 'kexia-backup';
// 改名前匯出的備份 format，驗證時一併接受（還原相容）。
const LEGACY_BACKUP_FORMAT = 'class-photo-organizer-backup';
// v1：只有照片（項目無 type/title/pageCount）；v2：項目帶 type/title/pageCount，可含 PDF 筆記。
// 還原接受 v1 與 v2（v1 項目補 type:'photo'），>2 拒絕（舊版 App 讀到 v2 也會以同理拒絕）。
export const BACKUP_FORMAT_VERSION = 2;
const ENC_MAGIC = 'CPOBK1\n'; // 加密備份檔頭，靠內容辨識不靠副檔名
const PBKDF2_ITERATIONS = 210000;

// CRC32（ZIP 標準多項式）
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// DOS 時間（ZIP 欄位；只作資訊用途，1980 年以前夾到下限）
function dosDateTime(date) {
  const y = Math.max(1980, date.getFullYear());
  const dosDate = ((y - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  return { dosDate, dosTime };
}

/**
 * 組 ZIP Blob（store 無壓縮）。entries: [{name, blob} | {name, bytes:Uint8Array}]
 * 逐項讀取算 CRC（一次只讀一張照片進記憶體），資料本身以 Blob parts 組裝，
 * 不把整份備份複製成單一 ArrayBuffer。onProgress(done,total,name) 可選。
 * 單檔或總大小超過 4GB（ZIP32 上限）直接丟錯，不產生壞檔。
 */
export async function buildZipBlob(entries, { onProgress = null, date = new Date() } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  const { dosDate, dosTime } = dosDateTime(date);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const nameBytes = textEncoder.encode(entry.name);
    const blob = entry.blob || new Blob([entry.bytes]);
    const size = blob.size;
    if (size > 0xFFFFFFFF || offset > 0xFFFFFFFF) {
      throw new Error('備份超過 4GB，超過 ZIP 格式上限，請先刪除部分照片或分學期備份');
    }
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);      // local file header
    local.setUint16(4, 20, true);              // version needed
    local.setUint16(6, 0x0800, true);          // UTF-8 檔名旗標
    local.setUint16(8, 0, true);               // method: store
    local.setUint16(10, dosTime, true);
    local.setUint16(12, dosDate, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, size, true);           // compressed = stored
    local.setUint32(22, size, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);              // extra length
    parts.push(local.buffer, nameBytes, blob);
    central.push({ nameBytes, crc, size, offset });
    offset += 30 + nameBytes.length + size;
    if (onProgress) onProgress(i + 1, entries.length, entry.name);
  }
  const centralStart = offset;
  for (const c of central) {
    const head = new DataView(new ArrayBuffer(46));
    head.setUint32(0, 0x02014b50, true);       // central directory
    head.setUint16(4, 20, true);               // version made by
    head.setUint16(6, 20, true);
    head.setUint16(8, 0x0800, true);
    head.setUint16(10, 0, true);
    head.setUint16(12, dosTime, true);
    head.setUint16(14, dosDate, true);
    head.setUint32(16, c.crc, true);
    head.setUint32(20, c.size, true);
    head.setUint32(24, c.size, true);
    head.setUint16(28, c.nameBytes.length, true);
    // extra/comment/disk/attrs 全 0（offset 30..41）
    head.setUint32(42, c.offset, true);
    parts.push(head.buffer, c.nameBytes);
    offset += 46 + c.nameBytes.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);          // end of central directory
  end.setUint16(8, central.length, true);
  end.setUint16(10, central.length, true);
  end.setUint32(12, offset - centralStart, true);
  end.setUint32(16, centralStart, true);
  parts.push(end.buffer);
  return new Blob(parts, { type: 'application/zip' });
}

/**
 * 解析 ZIP（讀 central directory）。回傳 {entries:Map, read(name), readBlob(name,type)}。
 * 支援 store；deflate 條目在支援 DecompressionStream 的環境也可讀（外部工具壓的備份）。
 * 格式損壞一律丟出中文錯誤，不回傳半套資料。
 */
export async function parseZip(blob) {
  if (!blob || blob.size < 22) throw new Error('檔案太小，不是有效的備份檔');
  const tailSize = Math.min(blob.size, 22 + 65536);
  const tail = new DataView(await blob.slice(blob.size - tailSize).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 結尾記錄，檔案可能損壞或不是備份檔');
  const count = tail.getUint16(eocd + 10, true);
  const centralSize = tail.getUint32(eocd + 12, true);
  const centralStart = tail.getUint32(eocd + 16, true);
  if (centralStart + centralSize > blob.size) throw new Error('ZIP 目錄超出檔案範圍，檔案可能損壞');
  const central = new DataView(await blob.slice(centralStart, centralStart + centralSize).arrayBuffer());
  const entries = new Map();
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > central.byteLength || central.getUint32(p, true) !== 0x02014b50) {
      throw new Error('ZIP 目錄損壞，無法還原');
    }
    const method = central.getUint16(p + 10, true);
    const crc = central.getUint32(p + 16, true);
    const compressedSize = central.getUint32(p + 20, true);
    const size = central.getUint32(p + 24, true);
    const nameLen = central.getUint16(p + 28, true);
    const extraLen = central.getUint16(p + 30, true);
    const commentLen = central.getUint16(p + 32, true);
    const localOffset = central.getUint32(p + 42, true);
    if (compressedSize === 0xFFFFFFFF || size === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
      throw new Error('此備份使用 ZIP64（超過 4GB），目前版本無法還原');
    }
    const name = textDecoder.decode(new Uint8Array(central.buffer, central.byteOffset + p + 46, nameLen));
    entries.set(name, { name, method, crc, size, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  async function readRaw(entry) {
    const head = new DataView(await blob.slice(entry.localOffset, entry.localOffset + 30).arrayBuffer());
    if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) {
      throw new Error(`備份內檔案「${entry.name}」位置損壞`);
    }
    const dataStart = entry.localOffset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    if (dataStart + entry.compressedSize > blob.size) {
      throw new Error(`備份內檔案「${entry.name}」超出檔案範圍，備份可能不完整`);
    }
    return blob.slice(dataStart, dataStart + entry.compressedSize);
  }

  async function read(name) {
    const entry = entries.get(name);
    if (!entry) throw new Error(`備份缺少「${name}」`);
    const raw = await readRaw(entry);
    let bytes;
    if (entry.method === 0) {
      bytes = new Uint8Array(await raw.arrayBuffer());
    } else if (entry.method === 8 && typeof DecompressionStream !== 'undefined') {
      const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
      bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    } else {
      throw new Error(`備份內檔案「${name}」使用不支援的壓縮方式（method ${entry.method}）`);
    }
    if (bytes.length !== entry.size) throw new Error(`備份內檔案「${name}」大小不符，檔案可能損壞`);
    if (crc32(bytes) !== entry.crc) throw new Error(`備份內檔案「${name}」校驗失敗（CRC 不符），檔案可能損壞`);
    return bytes;
  }

  return {
    entries,
    read,
    async readText(name) { return textDecoder.decode(await read(name)); },
    async readBlob(name, type = 'application/octet-stream') {
      return new Blob([await read(name)], { type });
    },
  };
}

// 密碼加密（AES-256-GCM + PBKDF2）
// 檔案格式：ENC_MAGIC + 4-byte BE header 長度 + header JSON {kdf,iter,salt,iv} + 密文
const b64encode = bytes => btoa(String.fromCharCode(...bytes));
const b64decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function deriveKey(password, salt, iterations) {
  const material = await crypto.subtle.importKey(
    'raw', textEncoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export async function isEncryptedBackup(blob) {
  if (!blob || blob.size < ENC_MAGIC.length) return false;
  const head = textDecoder.decode(await blob.slice(0, ENC_MAGIC.length).arrayBuffer());
  return head === ENC_MAGIC;
}

export async function encryptBackupBlob(zipBlob, password) {
  if (!crypto?.subtle) throw new Error('此環境不支援 WebCrypto，無法加密備份');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, PBKDF2_ITERATIONS);
  // AES-GCM 一次性加密需整份讀入；照片量大時記憶體用量約為備份大小，UI 會先提示
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, await zipBlob.arrayBuffer());
  const header = textEncoder.encode(JSON.stringify({
    kdf: 'PBKDF2-HMAC-SHA256', iter: PBKDF2_ITERATIONS,
    salt: b64encode(salt), iv: b64encode(iv), cipher: 'AES-256-GCM',
  }));
  const len = new DataView(new ArrayBuffer(4));
  len.setUint32(0, header.length, false);
  return new Blob([ENC_MAGIC, len.buffer, header, cipher], { type: 'application/octet-stream' });
}

export async function decryptBackupBlob(blob, password) {
  if (!crypto?.subtle) throw new Error('此環境不支援 WebCrypto，無法解密備份');
  const head = new DataView(await blob.slice(0, ENC_MAGIC.length + 4).arrayBuffer());
  if (textDecoder.decode(new Uint8Array(head.buffer, 0, ENC_MAGIC.length)) !== ENC_MAGIC) {
    throw new Error('這不是加密備份檔');
  }
  const headerLen = head.getUint32(ENC_MAGIC.length, false);
  if (headerLen <= 0 || headerLen > 4096 || ENC_MAGIC.length + 4 + headerLen > blob.size) {
    throw new Error('加密備份檔頭損壞');
  }
  let header;
  try {
    header = JSON.parse(textDecoder.decode(
      await blob.slice(ENC_MAGIC.length + 4, ENC_MAGIC.length + 4 + headerLen).arrayBuffer()));
  } catch { throw new Error('加密備份檔頭損壞'); }
  const key = await deriveKey(password, b64decode(header.salt), header.iter || PBKDF2_ITERATIONS);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: b64decode(header.iv) }, key,
      await blob.slice(ENC_MAGIC.length + 4 + headerLen).arrayBuffer());
    return new Blob([plain], { type: 'application/zip' });
  } catch {
    throw new Error('密碼不正確，或備份檔已損壞');
  }
}

// 備份資料（manifest.json + data.json）
export function photoExtension(name, type) {
  const mime = String(type || '').split(';')[0].trim().toLowerCase();
  if (mime === PDF_MIME) return 'pdf';
  const fromName = /\.([a-z0-9]{2,5})$/i.exec(String(name || ''));
  if (fromName) return fromName[1].toLowerCase().replace('jpeg', 'jpg');
  const byType = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif' };
  return byType[mime] || 'jpg';
}

// pageCount 正規化：正整數才保留，其餘（未知/壞值）一律 null。
const normalizePageCount = v => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
};
const cleanTitle = v => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * 把備份項目 metadata 的 type/title/pageCount/mime/annotations 正規化（回傳新物件，不改原物件）。
 * PDF：mime 固定 application/pdf、title 缺失時由檔名推導、pageCount 正規化；
 * 照片（含 v1 無 type 項目）：type:'photo'、pageCount:null。
 * annotations 一律經 normalizeAnnotations 深拷貝驗證（舊備份缺欄位補 {}，惡意/壞資料丟棄夾值）。
 */
function normalizeItemMeta(meta) {
  const type = itemType(meta);
  const annotations = normalizeAnnotations(meta.annotations);
  if (type === 'pdf') {
    return {
      ...meta, type, mime: PDF_MIME, annotations,
      title: cleanTitle(meta.title) || pdfTitleFromName(meta.name),
      pageCount: normalizePageCount(meta.pageCount),
    };
  }
  return { ...meta, type, annotations, title: cleanTitle(meta.title), pageCount: null };
}

const photoMeta = p => {
  const type = itemType(p);
  const pdf = type === 'pdf';
  return {
    id: p.id,
    type,
    title: cleanTitle(p.title) || (pdf ? pdfTitleFromName(p.name) : null),
    pageCount: pdf ? normalizePageCount(p.pageCount) : null,
    // PDF 手寫註記深拷貝入備份（正規化同時擋壞資料）；照片恆為 {}
    annotations: normalizeAnnotations(p.annotations),
    entry: `photos/${p.id}.${pdf ? 'pdf' : photoExtension(p.name, p.blob?.type || p.mime)}`,
    mime: pdf ? PDF_MIME : (p.blob?.type || p.mime || 'image/jpeg'),
    size: p.blob?.size ?? p.size ?? 0,
    semesterId: p.semesterId,
    subjectIds: [...(p.subjectIds || [])],
    primarySubjectId: p.primarySubjectId ?? null,
    captureTime: p.captureTime, source: p.source || 'file',
    starred: !!p.starred, note: p.note || '',
    manualOverride: !!p.manualOverride,
    hash: p.hash || null, name: p.name || '',
    importedAt: p.importedAt ?? null,
    lastModified: p.lastModified ?? null,
    mediaId: p.mediaId ?? null,
  };
};

/**
 * 組備份資料。photos 為含 blob 的照片/PDF 物件（只取 metadata，縮圖不備份、還原時重產）。
 * 回傳 {manifest, data}；data.version 為資料格式版本（目前 v2，含 PDF 筆記）。
 */
export function buildBackupData({ state, photos, appVersion, exportedAt = new Date() }) {
  const { semesters, currentSemesterId } = migrateToSemesters(state);
  const metas = (photos || []).map(photoMeta);
  const manifest = {
    format: BACKUP_FORMAT, formatVersion: BACKUP_FORMAT_VERSION,
    appVersion, exportedAt: exportedAt.toISOString(),
    semesterCount: semesters.length,
    semesterNames: semesters.map(s => s.name),
    subjectCount: semesters.reduce((n, s) => n + s.subjects.length, 0),
    // photoCount 語意維持「總項目數」（照片+PDF），舊 UI 顯示不變；
    // 需要拆分時看 pdfCount / photoOnlyCount（photoCount = 兩者之和）。
    photoCount: metas.length,
    pdfCount: metas.filter(m => m.type === 'pdf').length,
    photoOnlyCount: metas.filter(m => m.type !== 'pdf').length,
    photoBytes: metas.reduce((n, m) => n + (m.size || 0), 0),
  };
  const data = {
    format: BACKUP_FORMAT, version: BACKUP_FORMAT_VERSION,
    appVersion, exportedAt: manifest.exportedAt,
    semesters, currentSemesterId,
    aliases: state.aliases || {}, checkins: state.checkins || [], freezeDays: state.freezeDays || [], freezes: state.freezes ?? 2, learnProgress: state.learnProgress || 0, learnAwarded: state.learnAwarded || [],
    settings: state.settings || {},
    photos: metas,
  };
  return { manifest, data };
}

/**
 * 驗證並正規化 data.json；格式不符丟中文錯誤。
 * 接受 v1（只有照片）與 v2（含 PDF）；v1 項目無 type，正規化時補 type:'photo'。
 * 版本比目前格式新（>2）拒絕，避免舊版 App 誤還原看不懂的資料。
 */
export function validateBackupData(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('備份資料格式不正確');
  if (raw.format !== BACKUP_FORMAT && raw.format !== LEGACY_BACKUP_FORMAT) {
    throw new Error('這不是課匣的備份檔（format 不符）');
  }
  if (typeof raw.version === 'number' && raw.version > BACKUP_FORMAT_VERSION) {
    throw new Error(`備份格式版本 v${raw.version} 比目前 App 新，請先更新 App 再還原`);
  }
  if (!Number.isInteger(raw.version) || raw.version < 1) {
    throw new Error('備份格式版本不正確');
  }
  if (!Array.isArray(raw.photos)) throw new Error('備份缺少照片清單');
  const { semesters, currentSemesterId } = migrateToSemesters(raw);
  const aliases = {};
  if (raw.aliases && typeof raw.aliases === 'object') {
    for (const [s, t] of Object.entries(raw.aliases)) {
      if (typeof s === 'string' && typeof t === 'string' && validateAlias(s, t, aliases).ok) {
        aliases[s.trim()] = t.trim();
      }
    }
  }
  const valid = raw.photos.filter(m => m && m.id && m.entry && /^photos\/[^/]+$/.test(m.entry));
  if (valid.length !== raw.photos.length) throw new Error('備份照片清單有損壞的項目');
  // 正規化 type/title/pageCount/mime（v1 項目在此補 type:'photo'），不改原 raw 物件
  const photos = valid.map(normalizeItemMeta);
  return {
    version: raw.version, appVersion: raw.appVersion || '',
    exportedAt: raw.exportedAt || '',
    semesters, currentSemesterId, aliases,
    checkins: Array.isArray(raw.checkins)
      ? raw.checkins.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    freezeDays: Array.isArray(raw.freezeDays) ? raw.freezeDays.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)) : [],
    freezes: Number.isFinite(raw.freezes) ? Math.max(0, Math.min(2, raw.freezes)) : 2,
    learnProgress: Number.isFinite(raw.learnProgress) ? Math.max(0, Math.min(4, raw.learnProgress)) : 0,
    learnAwarded: Array.isArray(raw.learnAwarded) ? raw.learnAwarded.filter(x => typeof x === 'string') : [],
    settings: (raw.settings && typeof raw.settings === 'object')
      ? { ...raw.settings, importRange: normalizeImportRange(raw.settings.importRange) } : {},
    photos,
  };
}

// 還原規劃（純函式，不碰 DB）
// 合併規則：
// - 學期同名合併、不同名新增；科目同名（同學期內）合併、不同名新增；
//   課表時段以（星期,起,訖,科目名集合）去重後併入；importedMediaIds 取聯集。
// - 別名：本機已有設定優先，備份補上缺少的；簽到取聯集；設定保留本機現行值。
// - 照片以（目標學期 + 內容 hash）去重：重複跳過，但星號/備註取聯集合併進既有那張；
//   本機未手動分類而備份有手動分類時，採用備份的分類。
//   PDF 重複跳過時 annotations 同樣取聯集（同頁合併、相同筆畫去重）。
const slotKey = (slot, subjectsById) => [
  slot.weekday, slot.start, slot.end,
  ...(slot.subjectIds || []).map(id => subjectsById[id]?.name || id).sort(),
].join('|');

export function planMergeRestore(current, backup, existingPhotos, newId) {
  const semesters = structuredClone(current.semesters);
  const aliases = { ...backup.aliases, ...current.aliases }; // 本機優先
  const checkins = [...new Set([...(current.checkins || []), ...backup.checkins])].sort();
  const addedSemesters = [];
  const semesterIdMap = new Map();   // 備份學期 id → 本機學期 id
  const subjectIdMap = new Map();    // `${備份學期id}:${備份科目id}` → 本機科目 id

  for (const bSem of backup.semesters) {
    let target = semesters.find(s => s.name === bSem.name);
    if (!target) {
      const id = semesters.some(s => s.id === bSem.id) ? newId() : bSem.id;
      target = { id, name: bSem.name, subjects: [], slots: [], importedMediaIds: [] };
      semesters.push(target);
      addedSemesters.push(bSem.name);
    }
    semesterIdMap.set(bSem.id, target.id);
    for (const bSub of bSem.subjects) {
      let subject = target.subjects.find(s => s.name === bSub.name);
      if (!subject) {
        const taken = semesters.some(s => s.subjects.some(x => x.id === bSub.id));
        subject = { ...structuredClone(bSub), id: taken ? newId() : bSub.id };
        target.subjects.push(subject);
      }
      subjectIdMap.set(`${bSem.id}:${bSub.id}`, subject.id);
    }
    const targetById = Object.fromEntries(target.subjects.map(s => [s.id, s]));
    const existingSlotKeys = new Set(target.slots.map(s => slotKey(s, targetById)));
    for (const bSlot of bSem.slots) {
      const mapped = {
        ...structuredClone(bSlot),
        subjectIds: (bSlot.subjectIds || [])
          .map(id => subjectIdMap.get(`${bSem.id}:${id}`)).filter(Boolean),
        primarySubjectId: subjectIdMap.get(`${bSem.id}:${bSlot.primarySubjectId}`) ?? null,
      };
      if (!mapped.subjectIds.length) continue;
      if (!mapped.primarySubjectId || !mapped.subjectIds.includes(mapped.primarySubjectId)) {
        mapped.primarySubjectId = mapped.subjectIds[0];
      }
      const key = slotKey(mapped, targetById);
      if (existingSlotKeys.has(key)) continue;
      existingSlotKeys.add(key);
      if (target.slots.some(s => s.id === mapped.id)) mapped.id = newId();
      target.slots.push(mapped);
    }
    target.importedMediaIds = [...new Set([
      ...(target.importedMediaIds || []), ...(bSem.importedMediaIds || []).map(String)])];
  }

  // 照片去重索引：（學期 + hash）→ 既有/已規劃照片
  const byHash = new Map();
  for (const p of existingPhotos || []) {
    if (p.hash) byHash.set(`${p.semesterId}\n${p.hash}`, p);
  }
  const usedIds = new Set((existingPhotos || []).map(p => p.id));
  const photoPlan = [];
  let added = 0, skipped = 0;
  for (const rawMeta of backup.photos) {
    // 即使呼叫端沒先 validate，也保證 type/title/pageCount/mime 完整保留到規劃結果
    const meta = normalizeItemMeta(rawMeta);
    const targetSemesterId = semesterIdMap.get(meta.semesterId)
      || semesters[0].id;
    const subjectIds = (meta.subjectIds || [])
      .map(id => subjectIdMap.get(`${meta.semesterId}:${id}`)).filter(Boolean);
    const primarySubjectId = subjectIdMap.get(`${meta.semesterId}:${meta.primarySubjectId}`)
      ?? subjectIds[0] ?? null;
    const dup = meta.hash ? byHash.get(`${targetSemesterId}\n${meta.hash}`) : null;
    if (dup) {
      skipped++;
      const notes = [...new Set([dup.note, meta.note].map(n => String(n || '').trim()).filter(Boolean))];
      const adoptManual = !dup.manualOverride && meta.manualOverride;
      photoPlan.push({
        meta, action: 'skip', existingId: dup.id,
        merged: {
          starred: !!dup.starred || !!meta.starred,
          note: notes.join('\n'),
          ...(adoptManual ? { manualOverride: true, subjectIds, primarySubjectId } : {}),
          // 同內容即同一份 PDF：本機缺 type/title/pageCount 時用備份的補上（本機已有標題優先）；
          // 註記取聯集（同頁合併、相同筆畫去重），兩邊的筆畫都不遺失
          ...(isPdfItem(meta) ? {
            type: 'pdf',
            title: cleanTitle(dup.title) || meta.title,
            pageCount: normalizePageCount(dup.pageCount) ?? meta.pageCount,
            annotations: mergeAnnotations(dup.annotations, meta.annotations),
          } : {}),
        },
      });
      continue;
    }
    const id = usedIds.has(meta.id) ? newId() : meta.id;
    usedIds.add(id);
    // annotations 再深拷貝一份，planned 與 meta 不共用同一物件
    const planned = {
      ...meta, id, semesterId: targetSemesterId, subjectIds, primarySubjectId,
      annotations: normalizeAnnotations(meta.annotations),
    };
    if (meta.hash) byHash.set(`${targetSemesterId}\n${meta.hash}`, planned);
    added++;
    photoPlan.push({ meta, action: 'add', photo: planned });
  }
  return {
    semesters, aliases, checkins, freezeDays: backup.freezeDays || [], freezes: backup.freezes ?? 2, learnProgress: backup.learnProgress || 0, learnAwarded: backup.learnAwarded || [], addedSemesters, photoPlan,
    stats: { addedPhotos: added, skippedDuplicates: skipped, addedSemesters: addedSemesters.length },
  };
}

/** 覆蓋還原規劃：全部換成備份內容（設定也還原，onboarded 強制 true）。 */
export function planOverwriteRestore(backup) {
  return {
    semesters: structuredClone(backup.semesters),
    currentSemesterId: backup.currentSemesterId,
    aliases: { ...backup.aliases },
    checkins: [...backup.checkins], freezeDays: [...(backup.freezeDays || [])], freezes: backup.freezes ?? 2, learnProgress: backup.learnProgress || 0, learnAwarded: [...(backup.learnAwarded || [])],
    settings: { ...backup.settings, onboarded: true },
    // normalizeItemMeta 保證 type/title/pageCount/mime/annotations 完整保留
    // （v1 項目補 type:'photo'、舊備份缺 annotations 補 {}）；photo 的註記再深拷貝不與 meta 共用
    photoPlan: backup.photos.map(rawMeta => {
      const meta = normalizeItemMeta(rawMeta);
      return { meta, action: 'add', photo: { ...meta, annotations: normalizeAnnotations(meta.annotations) } };
    }),
    stats: { addedPhotos: backup.photos.length, skippedDuplicates: 0, addedSemesters: backup.semesters.length },
  };
}
