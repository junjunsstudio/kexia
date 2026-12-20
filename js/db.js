// 本機儲存：IndexedDB 優先；不可用時退回記憶體暫存（呼叫端須顯示提示）。
// 照片本體（Blob）只存在使用者裝置，永不上傳。

// 資料庫名是內部識別碼，改名會讓既有使用者資料消失，維持原值不跟著品牌改。
const DB_NAME = 'class-photo-organizer';
const DB_VERSION = 1;

let dbPromise = null;
export let usingMemoryFallback = false;
const mem = { kv: new Map(), photos: new Map() };

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!('indexedDB' in window)) { usingMemoryFallback = true; resolve(null); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); }
    catch { usingMemoryFallback = true; resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { usingMemoryFallback = true; resolve(null); };
    req.onblocked = () => { usingMemoryFallback = true; resolve(null); };
  });
  return dbPromise;
}

function tx(db, store, mode, run) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = run(t.objectStore(store));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    t.onerror = () => reject(t.error);
  });
}

export async function kvGet(key) {
  const db = await openDb();
  if (!db) return mem.kv.get(key);
  return tx(db, 'kv', 'readonly', s => s.get(key));
}
export async function kvSet(key, value) {
  const db = await openDb();
  if (!db) { mem.kv.set(key, value); return; }
  await tx(db, 'kv', 'readwrite', s => s.put(value, key));
}
export async function photoPut(photo) {
  const db = await openDb();
  if (!db) { mem.photos.set(photo.id, photo); return; }
  await tx(db, 'photos', 'readwrite', s => s.put(photo));
}
export async function photoDelete(id) {
  const db = await openDb();
  if (!db) { mem.photos.delete(id); return; }
  await tx(db, 'photos', 'readwrite', s => s.delete(id));
}
export async function photoGetAll() {
  const db = await openDb();
  if (!db) return [...mem.photos.values()];
  return (await tx(db, 'photos', 'readonly', s => s.getAll())) || [];
}
export async function clearAllData() {
  const db = await openDb();
  mem.kv.clear(); mem.photos.clear();
  if (!db) return;
  await tx(db, 'kv', 'readwrite', s => s.clear());
  await tx(db, 'photos', 'readwrite', s => s.clear());
}
export async function storageEstimate() {
  try {
    if (navigator.storage?.estimate) return await navigator.storage.estimate();
  } catch { /* 不支援就回 null */ }
  return null;
}

/**
 * 請求持久儲存：讓瀏覽器不要在空間壓力下自動回收本機資料。
 * 回傳 {supported, persisted}；不支援或被拒都誠實回報，不丟例外。
 * 注意：持久儲存防的是系統自動回收，防不了使用者清除資料/解除安裝。
 */
export async function requestPersistentStorage() {
  try {
    if (!navigator.storage || typeof navigator.storage.persist !== 'function') {
      return { supported: false, persisted: false };
    }
    if (typeof navigator.storage.persisted === 'function'
        && await navigator.storage.persisted()) {
      return { supported: true, persisted: true };
    }
    return { supported: true, persisted: !!(await navigator.storage.persist()) };
  } catch {
    return { supported: false, persisted: false };
  }
}
