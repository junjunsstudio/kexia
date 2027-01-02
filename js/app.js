import {
  WEEKDAY_NAMES, DEFAULT_PERIODS, classifyPhoto, shouldReclassify,
  scheduleToCsv, parseScheduleCsv, buildConfigExport, parseConfigImport,
  resolveAliasName, validateAlias,
  computeStreak, reconcileFreezes, pendingMissedDays, localDateKey, parseExifDateTimeOriginal, weekdayOf, timeToMinutes,
  fallbackFingerprint, findDuplicateGroups, mergeDuplicateMetadata, filterClassTimeItems,
  normalizeImportRange, importRangeStartMs, normalizeRegion, periodsForRegion, importRangeEndMs, isWithinImportRange, filterByImportRange,
  migrateToSemesters, photosForSemester, assignLegacyPhotos, deleteSemesterData,
  toggleSelected, selectAllInList, isAllSelected,
  nextReminderDate, reminderBodiesByWeekday,
  isPdfFile, pdfTitleFromName, isPdfItem,
  backupReminderStatus, normalizeDataSafetySettings, BACKUP_REMINDER, THEMES, normalizeTheme, buildExamReview, buildExceptionSlots, slotsForDate, exceptionForDate, APPEARANCE_STYLES, normalizeAppearanceStyle, normalizeAppearanceMode, resolveAppearanceMode,
} from './core.js';
import { applyI18n, currentLang } from './i18n.js';
import * as db from './db.js';
import {
  buildZipBlob, parseZip, isEncryptedBackup, encryptBackupBlob, decryptBackupBlob,
  buildBackupData, validateBackupData, planMergeRestore, planOverwriteRestore,
} from './backup.js';
import {
  createOcrWorker, recognizeWords, mapWordsToCells, parseCalendarSchedule, parseUniversitySchedule, parseAnySchedule, detectGrid, cleanCellText, clearOcrCache, warpPerspective, autoDetectTable,
} from './ocr.js';

const APP_VERSION = '2.1.1';
// 主題配色：localStorage 先行（index.html 開頁前就套用防閃爍），
// settings.theme 隨完整備份/設定 JSON 走，舊備份缺欄位時 normalizeTheme 補預設藍。
function applyTheme(id, { save = true } = {}) {
  const theme = 'blue'; // 點綴色已移除，配色由 A/B/C 版面決定
  if (theme === 'blue') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === 'blue') localStorage.removeItem('kexia-theme');
    else localStorage.setItem('kexia-theme', theme);
  } catch { /* ignore */ }
  state.settings.theme = theme;
  if (save) saveState();
  return theme;
}
function applyAppearance({ save = true } = {}) {
  const style = normalizeAppearanceStyle(state.settings.appearanceStyle);
  const mode = normalizeAppearanceMode(state.settings.appearanceMode);
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const resolved = resolveAppearanceMode(mode, prefersDark);
  document.documentElement.dataset.style = style;
  document.documentElement.dataset.mode = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#171512' : '#F7F5F0');
  try {
    localStorage.setItem('kexia-style', style);
    localStorage.setItem('kexia-mode', mode);
  } catch { /* ignore */ }
  state.settings.appearanceStyle = style;
  state.settings.appearanceMode = mode;
  if (save) saveState();
  return { style, mode, resolved };
}
// 請假卡靠學習補：標重點或寫備註各 +1，滿 5 點換 1 張（上限 2 張）
async function addLearnProgress(key) {
  state.learnAwarded = state.learnAwarded || [];
  if (key && state.learnAwarded.includes(key)) return; // 同一張照片同一種動作只給一次，防刷
  if (key) state.learnAwarded.push(key);
  state.learnProgress = (state.learnProgress || 0) + 1;
  if (state.learnProgress >= 5) {
    state.learnProgress -= 5;
    if ((state.freezes ?? 2) < 2) { state.freezes = (state.freezes ?? 2) + 1; setTimeout(() => toast(`學習進度滿了，換到 1 張請假卡（${state.freezes}/2）`), 300); }
  }
  await saveState();
}
const COLORS = ['#4f46e5', '#0891b2', '#059669', '#d97706', '#dc2626', '#db2777', '#7c3aed', '#2563eb', '#65a30d'];
const EMOJIS = ['📘', '🧮', '🔬', '⚡', '💻', '🌏', '🎨', '🏃', '🎵', '📖', '🧪', '🛠️'];
const SOURCE_LABEL = { exif: 'EXIF 拍攝時間', file: '檔案時間', demo: '模擬時間', manual: '手動調整', pdf: 'PDF 筆記' };

let state = {
  semesters: [{ id: 'semester-1', name: '本學期', subjects: [], slots: [], importedMediaIds: [], exceptions: [] }],
  currentSemesterId: 'semester-1',
  // 目前學期的鏡像參照（與 semesters 內同一份資料，方便既有邏輯直接用）
  subjects: [], slots: [], importedMediaIds: [], exceptions: [],
  checkins: [], freezeDays: [], freezes: 2, freezeMilestones: null, learnProgress: 0, learnAwarded: [], aliases: {},
  settings: { buffer: 10, quality: 'original', reminderTime: '20:00', reminderEnabled: false, onboarded: false, lastNotified: '', onlyClassTimeManual: false, importRange: { mode: 'semester', customDate: '' }, backupReminderEnabled: true, lastBackupAt: null, lastBackupItemCount: 0, backupReminderSnoozedUntil: null, transferNoticeDismissed: false, theme: 'blue', appearanceStyle: 'a', appearanceMode: 'auto', language: 'auto', region: 'tw' },
};
const currentSemester = () => state.semesters.find(x => x.id === state.currentSemesterId) || state.semesters[0];
const semPhotos = () => photosForSemester(photos, state.currentSemesterId);
function syncSemesterMirrors() {
  const sem = currentSemester();
  if (sem) { sem.subjects = state.subjects; sem.slots = state.slots; sem.importedMediaIds = state.importedMediaIds; sem.exceptions = state.exceptions || []; }
}
function loadSemesterMirrors() {
  const sem = currentSemester();
  state.currentSemesterId = sem.id;
  state.subjects = sem.subjects; state.slots = sem.slots; state.importedMediaIds = sem.importedMediaIds; state.exceptions = sem.exceptions || [];
}
let photos = []; // 項目：照片或 PDF 筆記 {id, type:'photo'|'pdf', title?, pageCount?, blob, thumbBlob, captureTime, source, subjectIds, primarySubjectId, manualOverride, starred, note, name}
const urlCache = new Map();
const ui = {
  view: 'home', subjectId: null, search: '', sortDesc: true,
  batch: false, selected: new Set(), weekdayTab: Math.min(weekdayOf(new Date()), 6),
  reviewSubject: 'all', reviewRange: 30,
};

const $ = sel => document.querySelector(sel);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const subjectById = id => state.subjects.find(s => s.id === id);
const subjectsMap = () => Object.fromEntries(state.subjects.map(s => [s.id, s]));
const isAliasSource = name => !!(state.aliases && state.aliases[name]);
/** 可見科目：別名來源科目已合併進目標，不再顯示獨立資料夾 */
const visibleSubjects = () => state.subjects.filter(s => !isAliasSource(s.name));
/** 分類時把別名來源科目 id 解析到目標科目 id（目標不存在時保留原 id） */
const resolveSubjectId = id => {
  const s = subjectById(id);
  if (!s || !isAliasSource(s.name)) return id;
  const target = state.subjects.find(x => x.name === resolveAliasName(s.name, state.aliases));
  return target ? target.id : id;
};
const classify = (date) => classifyPhoto(date, slotsForDate(state.slots, state.exceptions, localDateKey(date)), state.settings.buffer, resolveSubjectId);
const importRange = () => normalizeImportRange(state.settings.importRange);
const RANGE_LABEL = { semester: '本學期', '30d': '最近 30 天', '90d': '最近 90 天', custom: '自訂日期', all: '全部' };
function rangeStartLabel(range = importRange()) {
  const start = importRangeStartMs(range, new Date(), state.settings.region);
  const end = range.endDate ? `～${range.endDate}` : '';
  if (start === null) return end ? `全部（至 ${range.endDate}）` : '全部（不限制日期）';
  return `${RANGE_LABEL[range.mode]}（${localDateKey(new Date(start))} 起${end}）`;
}
function rangeOptionsHtml(name, range) {
  return [['semester', '本學期', '上學期自 9/1、下學期自 2/1 起算（預設，避免匯入多年前的舊照片）'],
          ['30d', '最近 30 天', '含今天共 30 天'],
          ['90d', '最近 90 天', '含今天共 90 天'],
          ['custom', '自訂起始日期', '只匯入這天（含）之後拍的照片'],
          ['all', '全部', '不限制日期，相簿裡上課時間的照片全都會列入']]
    .map(([v, label, desc]) => `<label class="option-row">
      <input type="radio" name="${name}" value="${v}" ${range.mode === v ? 'checked' : ''}>
      <span style="display:block"><strong>${label}</strong><span>${desc}</span></span></label>`).join('')
    + `<div class="field"><label>自訂起始日期</label>
       <input type="date" class="range-custom-date" value="${esc(range.customDate || '')}" aria-label="自訂起始日期"></div>
       <div class="field"><label>結束日期（可留空，不限）</label>
       <input type="date" class="range-end-date" value="${esc(range.endDate || '')}" aria-label="結束日期"></div>`;
}
const ICONS = {
  calendar: '<svg class="icon" viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>',
  camera: '<svg class="icon" viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="14" r="3.5"/></svg>',
  star: '<svg class="icon" viewBox="0 0 24 24"><path d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z"/></svg>',
  folder: '<svg class="icon" viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  flame: '<svg class="icon" viewBox="0 0 24 24"><path d="M12 3c1 3-2 4.5-2 7a2 2 0 0 0 4 0c0-1-.5-1.8-1-2.5 2.3 1.2 4 3.6 4 6.5a5 5 0 0 1-10 0c0-4 3.5-6 5-11z"/></svg>',
  check: '<svg class="icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/></svg>',
};
const emptyState = (icon, title, desc, buttons = '') =>
  `<div class="empty"><span class="empty-ic" aria-hidden="true">${ICONS[icon] || ICONS.folder}</span>
   <strong>${title}</strong><p>${desc}</p>${buttons ? `<div class="row">${buttons}</div>` : ''}</div>`;

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._timer); t._timer = setTimeout(() => t.classList.remove('show'), 3200);
}
function toastAction(msg, label, fn) {
  const t = $('#toast');
  t.innerHTML = '';
  t.append(document.createTextNode(msg));
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = () => { t.classList.remove('show'); fn(); };
  t.append(b);
  t.classList.add('show');
  clearTimeout(t._timer); t._timer = setTimeout(() => t.classList.remove('show'), 6000);
}

// 全域處理進度（橫幅 + APK 原生進度通知，可取消）
let activeProgress = null;
const yieldToUi = () => new Promise(r => setTimeout(r, 0));
function nativeProgress(method, ...args) {
  try {
    if (window.AndroidBridge && typeof AndroidBridge[method] === 'function') {
      AndroidBridge[method](...args);
    }
  } catch { /* 權限未開或舊外殼：只顯示 App 內橫幅 */ }
}
/** 開始一個處理任務。回傳 {update(done,label), finish(title,text), cancelled()}。
 *  橫幅全域顯示，可切換頁面繼續瀏覽；APK 同步顯示系統進度通知。 */
function startProgress({ title, total = 0, cancellable = true } = {}) {
  const banner = $('#progressBanner');
  const titleEl = $('#progressTitle'), textEl = $('#progressText');
  const barEl = $('#progressBar'), cancelBtn = $('#progressCancelBtn');
  const task = { cancelled: false, done: 0, total, title, lastNativeAt: 0 };
  activeProgress = task;
  titleEl.textContent = title;
  textEl.textContent = total ? `0 / ${total}` : '處理中…';
  barEl.style.width = '0%';
  cancelBtn.hidden = !cancellable;
  cancelBtn.onclick = () => {
    task.cancelled = true;
    textEl.textContent = '取消中…已處理的會保留';
    cancelBtn.disabled = true;
  };
  banner.hidden = false;
  nativeProgress('showProgressNotification', title, total ? `0 / ${total}` : '處理中…', 0, total);
  return {
    get cancelled() { return task.cancelled; },
    update(done, label = '') {
      task.done = done;
      const pct = total ? Math.round((done / total) * 100) : 0;
      barEl.style.width = `${pct}%`;
      const text = total ? `${done} / ${total}（${pct}%）${label ? ` · ${label}` : ''}` : label;
      textEl.textContent = text;
      const now = Date.now();
      if (now - task.lastNativeAt > 400 || done >= total) {
        task.lastNativeAt = now;
        nativeProgress('showProgressNotification', title, text, done, total);
      }
    },
    finish(doneTitle, doneText) {
      if (activeProgress === task) activeProgress = null;
      banner.hidden = true;
      cancelBtn.disabled = false;
      if (doneTitle) nativeProgress('finishProgressNotification', doneTitle, doneText || '');
      else nativeProgress('cancelProgressNotification');
    },
  };
}
async function saveState() {
  syncSemesterMirrors();
  const { subjects, slots, importedMediaIds, exceptions, ...persist } = state; // 鏡像不重複存
  await db.kvSet('state', persist);
  // 課表/設定變動時同步原生提醒排程與通知內文（不請求權限）
  if (typeof hasNativeReminder === 'function') syncNativeReminder(false);
}
function mediaUrl(p) { return p.mediaId != null ? `/__media__/${p.mediaId}` : null; }
function photoUrl(p, thumb = false) {
  const key = p.id + (thumb ? ':t' : '');
  if (!urlCache.has(key)) {
    const blob = thumb && p.thumbBlob ? p.thumbBlob : p.blob;
    urlCache.set(key, blob ? URL.createObjectURL(blob) : (mediaUrl(p) || ''));
  }
  return urlCache.get(key);
}
async function fetchPhotoBlob(p) {
  if (p.blob) return p.blob;
  const url = mediaUrl(p);
  if (!url) throw new Error('原圖不在 App 內也找不到相簿編號');
  const res = await fetch(url);
  if (!res.ok) throw new Error('相簿原圖已不存在');
  return res.blob();
}
function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}（${WEEKDAY_NAMES[weekdayOf(d) - 1]}）`;
}

// Modal
function openModal(html, { wide = false, cls = '' } = {}) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="modal-back"><div class="modal${wide ? ' wide' : ''}${cls ? ' ' + cls : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  const back = root.firstElementChild;
  const close = () => { root.innerHTML = ''; };
  back.addEventListener('click', e => { if (e.target === back) close(); });
  return { root: back.querySelector('.modal'), close };
}
function confirmModal(title, bodyHtml, okText = '確定') {
  return new Promise(resolve => {
    const { root, close } = openModal(`<h2>${esc(title)}</h2><div>${bodyHtml}</div>
      <div class="actions"><button class="btn" data-act="cancel">取消</button>
      <button class="btn primary" data-act="ok">${esc(okText)}</button></div>`);
    root.querySelector('[data-act=cancel]').onclick = () => { close(); resolve(false); };
    root.querySelector('[data-act=ok]').onclick = () => { close(); resolve(true); };
  });
}

// 導覽
function navigate(view, subjectId = null) {
  ui.view = view; ui.subjectId = subjectId; ui.batch = false; ui.selected.clear();
  document.querySelectorAll('[data-nav]').forEach(b =>
    b.classList.toggle('active', b.dataset.nav === view || (view === 'subject' && b.dataset.nav === 'home')));
  render();
  $('#view').focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('[data-nav]').forEach(b => b.onclick = () => navigate(b.dataset.nav));

function render() {
  const v = $('#view');
  if (ui.view === 'home') v.innerHTML = homeHtml(), bindHome();
  else if (ui.view === 'subject') v.innerHTML = subjectHtml(), bindSubject();
  else if (ui.view === 'today') v.innerHTML = todayHtml(), bindToday();
  else if (ui.view === 'timetable') v.innerHTML = timetableHtml(), bindTimetable();
  else if (ui.view === 'starred') v.innerHTML = starredHtml(), bindStarred();
  else if (ui.view === 'settings') v.innerHTML = settingsHtml(), bindSettings();
}

// 首頁：科目卡片
function photosOfSubject(id) {
  const list = semPhotos();
  if (id === 'all') return list;
  if (id === 'unclassified') return list.filter(p => !p.subjectIds.length);
  return list.filter(p => p.subjectIds.includes(id));
}
function slotSummary(subjectId) {
  const list = state.slots.filter(s => s.subjectIds.includes(subjectId))
    .sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));
  if (!list.length) return '尚未排課';
  return list.slice(0, 3).map(s => `${WEEKDAY_NAMES[s.weekday - 1]} ${s.start}`).join('、')
    + (list.length > 3 ? ` 等 ${list.length} 堂` : '');
}
// 資料安全：備份提醒 / 資料隔離提示
let persistState = null; // {supported, persisted}，init 時請求後填入
function lastBackupLabel() {
  const at = state.settings.lastBackupAt;
  return at ? fmtDateTime(at) : '尚未備份';
}
function backupReminderCardHtml() {
  const r = backupReminderStatus({
    now: Date.now(), totalItems: photos.length,
    lastBackupAt: state.settings.lastBackupAt,
    lastBackupItemCount: state.settings.lastBackupItemCount,
    snoozedUntil: state.settings.backupReminderSnoozedUntil,
    enabled: state.settings.backupReminderEnabled,
  });
  if (!r.show) return '';
  const why = r.reason === 'never'
    ? `你已有 ${photos.length} 項照片／PDF 筆記，還沒做過完整備份。`
    : r.reason === 'many-new'
      ? `上次備份（${lastBackupLabel()}）之後又新增了 ${r.newItems} 項。`
      : `上次備份是 ${lastBackupLabel()}（${r.daysSinceBackup} 天前）。`;
  return `<div class="alert-card" role="alert">
    <strong>建議做一次完整備份</strong>
    <p>${why}照片與筆記只存在這台裝置，清除資料或解除安裝就會消失；完整備份是唯一的救回方式。</p>
    <div class="row">
      <button class="btn primary" id="backupReminderNowBtn">立即備份</button>
      <button class="btn" id="backupReminderSnoozeBtn">稍後提醒（${BACKUP_REMINDER.snoozeDays} 天後）</button>
    </div></div>`;
}
function transferNoticeCardHtml() {
  if (state.settings.transferNoticeDismissed) return '';
  if (photos.length || state.subjects.length) return ''; // 只在首次/資料為空時提示
  return `<div class="alert-card info">
    <strong>資料存在哪裡？</strong>
    <p>資料只存在這支手機的 App 裡，不上傳。換手機時用「完整備份」匯出備份檔，
    再到新手機還原即可轉移。</p>
    <div class="row">
      <button class="btn" id="transferNoticeDismissBtn">知道了，不再顯示</button>
    </div></div>`;
}
function homeHtml() {
  const mine = semPhotos();
  const archived = mine.filter(p => p.subjectIds.length).length;
  const unclassified = mine.length - archived;
  const q = ui.search.trim();
  const subjects = visibleSubjects().filter(s => !q || s.name.includes(q) || (s.note || '').includes(q));
  const itemMatches = q ? mine.filter(p => (p.title || '').includes(q) || (p.note || '').includes(q) || (p.name || '').includes(q)) : [];
  const cards = subjects.map(s => {
    const list = photosOfSubject(s.id);
    const latest = [...list].sort((a, b) => b.captureTime - a.captureTime)[0];
    return `<button class="card" data-subject="${s.id}" aria-label="開啟${esc(s.name)}">
      <div class="thumb" style="background:linear-gradient(135deg,color-mix(in srgb,${s.color} 30%,var(--surface)),color-mix(in srgb,${s.color} 12%,var(--surface)))">
        ${latest?.thumbBlob ? `<img src="${photoUrl(latest, true)}" alt="">` : latest && isPdfItem(latest) ? `<span class="pdf-thumb-ic" aria-hidden="true">PDF</span>` : latest ? `<img src="${photoUrl(latest, true)}" alt="">` : `<span class="initial" style="color:color-mix(in srgb,${s.color} 70%,var(--text))" aria-hidden="true">${esc(s.name.slice(0, 1))}</span>`}
      </div><div class="body">
        <div class="name"><span class="dot" style="background:${s.color}"></span>${esc(s.name)}</div>
        <div class="meta">${esc(slotSummary(s.id))}${s.note ? ` · ${esc(s.note)}` : ''}</div>
        <div class="count-row"><span class="count">${list.length}</span> 項${list.some(isPdfItem) ? `（含 ${list.filter(isPdfItem).length} 份 PDF）` : '照片'}</div>
      </div></button>`;
  }).join('');
  const unLatest = [...photosOfSubject('unclassified')].sort((a, b) => b.captureTime - a.captureTime)[0];
  return `
  <div class="page-head"><h1>把每堂課，收進對的格子</h1>
  <p>依課表自動分類課堂照片，資料只存在這台裝置。</p></div>
  <div class="semester-bar">
    <label for="semesterSelect"><strong>目前學期</strong></label>
    <select id="semesterSelect" aria-label="切換學期">
      ${state.semesters.map(x => `<option value="${x.id}" ${x.id === state.currentSemesterId ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}
    </select>
    <button class="btn small" id="semesterManageBtn">學期管理</button>
    <span class="muted small">每學期各自的課表、科目與照片；匯入作用於目前學期。</span>
  </div>
  ${backupReminderCardHtml()}${transferNoticeCardHtml()}
  <div class="stats">
    <div class="stat"><b>${visibleSubjects().length}</b><span>科目資料夾</span></div>
    <div class="stat"><b>${archived}</b><span>已歸檔項目</span></div>
    <div class="stat"><b>${unclassified}</b><span>未分類項目</span></div>
  </div>
  <div class="quick-panel">
    <button class="btn primary block" id="oneClickImportBtn">一鍵匯入上課照片</button>
    <p class="muted small">掃描相機相簿，只挑上課時間（含緩衝 ${state.settings.buffer} 分鐘）拍的照片匯入；範圍：${rangeStartLabel()}，可在設定或匯入確認視窗調整。已匯入過的自動跳過。只在本機比對，不上傳；APK 安裝時經 Google Play 安全防護掃描。</p>
    <label class="check-row"><input type="checkbox" id="onlyClassTimeCheck" ${state.settings.onlyClassTimeManual ? 'checked' : ''}>
      <span>手動選照片時，只匯入上課時間且在匯入範圍內的照片（其餘自動濾掉）</span></label>
    <div class="row">
      <button class="btn" id="importPdfBtn">匯入 PDF 筆記</button>
      <button class="btn danger-outline" id="batchDeleteEntryBtn">批次刪除／整理</button>
      <button class="btn small" id="dupCleanupBtn">整理重複項目</button>
    </div>
    <p class="muted small">學習筆記不只照片：老師給的 PDF 講義、掃描筆記也能匯入，選科目與日期後與照片混排。
    目前支援 PDF；Word／PowerPoint 請先轉成 PDF 再匯入。</p>
  </div>
  <div class="toolbar">
    <input class="searchbar" id="search" type="search" placeholder="搜尋科目、教室或 PDF 標題…" value="${esc(ui.search)}" aria-label="搜尋科目或 PDF 標題">
    <div class="actions">
      <button class="btn" id="addSubjectBtn">＋ 新增科目</button>
      <button class="btn" id="reclassifyBtn" title="課表改好後，把未分類照片重新比對（不動手動修正過的）">重新比對未分類</button>
    </div>
  </div>
  ${state.subjects.length === 0 ? emptyState('calendar', '還沒有課表',
    '先匯入課表，之後匯入的照片就會自動分類。',
    '<button class="btn primary" id="emptyImportSchedule">匯入課表</button><button class="btn" id="emptyDemo">載入體驗範例</button>') : ''}
  ${q && itemMatches.length ? `<h2>符合「${esc(q)}」的筆記</h2>${photoGridHtml(itemMatches)}` : ''}
  ${q && !itemMatches.length && !subjects.length ? emptyState('folder', '找不到符合的科目或筆記', '換個關鍵字試試，或清除搜尋。') : ''}
  <div class="grid">${cards}
    <button class="card" data-subject="unclassified" aria-label="開啟未分類照片">
      <div class="thumb">${unLatest?.thumbBlob || (unLatest && !isPdfItem(unLatest)) ? `<img src="${photoUrl(unLatest, true)}" alt="">` : unLatest ? `<span class="pdf-thumb-ic" aria-hidden="true">PDF</span>` : `<span class="folder-ic" aria-hidden="true">${ICONS.folder}</span>`}</div>
      <div class="body"><div class="name"><span class="dot" style="background:#9aa0b5"></span>未分類照片</div>
      <div class="meta">課外或時間對不上課表的照片</div>
      <div class="count-row"><span class="count">${unclassified}</span> 項</div></div>
    </button>
  </div>`;
}
function bindHome() {
  document.querySelectorAll('[data-subject]').forEach(el =>
    el.onclick = () => navigate('subject', el.dataset.subject));
  const search = $('#search');
  search.oninput = () => { ui.search = search.value; const pos = search.selectionStart; render();
    const s2 = $('#search'); s2.focus(); s2.setSelectionRange(pos, pos); };
  const bkNow = $('#backupReminderNowBtn'); if (bkNow) bkNow.onclick = exportBackupFlow;
  const bkSnooze = $('#backupReminderSnoozeBtn');
  if (bkSnooze) bkSnooze.onclick = async () => {
    state.settings.backupReminderSnoozedUntil = Date.now() + BACKUP_REMINDER.snoozeDays * 86400000;
    await saveState(); toast(`${BACKUP_REMINDER.snoozeDays} 天後再提醒備份`); render();
  };
  const tnDismiss = $('#transferNoticeDismissBtn');
  if (tnDismiss) tnDismiss.onclick = async () => {
    state.settings.transferNoticeDismissed = true;
    await saveState(); render();
  };
  $('#oneClickImportBtn').onclick = oneClickImport;
  $('#importPdfBtn').onclick = () => $('#pdfInput').click();
  bindPhotoGrid();
  $('#dupCleanupBtn').onclick = duplicateCleanup;
  $('#batchDeleteEntryBtn').onclick = () => { navigate('subject', 'all'); ui.batch = true; render(); };
  $('#semesterSelect').onchange = e => switchSemester(e.target.value);
  $('#semesterManageBtn').onclick = semesterManageModal;
  $('#onlyClassTimeCheck').onchange = async e => {
    state.settings.onlyClassTimeManual = e.target.checked; await saveState();
    toast(e.target.checked ? '手動匯入將只保留上課時間的照片' : '手動匯入不再過濾時間');
  };
  $('#addSubjectBtn').onclick = () => subjectModal();
  $('#reclassifyBtn').onclick = reclassifyUnclassified;
  const ei = $('#emptyImportSchedule'); if (ei) ei.onclick = scheduleImportMenu;
  const ed = $('#emptyDemo'); if (ed) ed.onclick = loadDemo;
}

async function reclassifyUnclassified() {
  let moved = 0;
  for (const p of semPhotos()) {
    if (!shouldReclassify(p)) continue;
    const r = classify(new Date(p.captureTime));
    if (r.subjectIds.length) {
      p.subjectIds = r.subjectIds; p.primarySubjectId = r.primarySubjectId;
      await db.photoPut(p); moved++;
    }
  }
  toast(moved ? `已補歸檔 ${moved} 張照片` : '沒有可補歸檔的未分類照片');
  render();
}

// 科目內頁 / 照片格
function photoGridHtml(list) {
  if (!list.length) return emptyState('camera', '這裡還沒有照片', '點上方「匯入照片」，把上課拍的黑板或 PPT 照片加進來。');
  const sorted = [...list].sort((a, b) => ui.sortDesc ? b.captureTime - a.captureTime : a.captureTime - b.captureTime);
  let html = '', lastDate = '';
  for (const p of sorted) {
    const d = fmtDate(p.captureTime);
    if (d !== lastDate) { if (lastDate) html += '</div>'; html += `<div class="datehead">${d}</div><div class="photos">`; lastDate = d; }
    const pdf = isPdfItem(p);
    html += `<button class="photo${pdf ? ' pdf-card' : ''}" data-photo="${p.id}" aria-label="${pdf ? `PDF 筆記 ${esc(p.title || p.name || '')}` : `照片 ${fmtDateTime(p.captureTime)}`}">
      ${p.thumbBlob || !pdf ? `<img src="${photoUrl(p, true)}" alt="" loading="lazy">` : `<span class="pdf-card-ic" aria-hidden="true">PDF</span>`}
      ${pdf ? `<span class="pdf-badge">PDF${p.pageCount ? ` · ${p.pageCount} 頁` : ''}</span>
      <span class="pdf-title">${esc(p.title || pdfTitleFromName(p.name))}</span>` : ''}
      ${p.starred ? '<span class="star" aria-label="重點">★</span>' : ''}
      ${ui.batch ? `<input type="checkbox" class="check" data-check="${p.id}" ${ui.selected.has(p.id) ? 'checked' : ''} aria-label="選取項目">` : ''}
      <span class="tag">${fmtDateTime(p.captureTime).slice(5)}</span></button>`;
  }
  return html + '</div>';
}
function bindPhotoGrid() {
  document.querySelectorAll('[data-photo]').forEach(el => el.onclick = e => {
    if (ui.batch) {
      ui.selected = toggleSelected(ui.selected, el.dataset.photo);
      render(); return;
    }
    openItem(el.dataset.photo);
  });
}

/** 共用批次列：全選本頁、已選張數、批次移動、批次刪除（二次確認）。 */
function batchBarHtml(list) {
  if (!ui.batch) return '';
  const all = isAllSelected(ui.selected, list);
  return `<div class="panel batch-bar">
    <strong>已選 ${ui.selected.size} 張</strong>
    <button class="btn small" id="batchSelectAllBtn" ${list.length ? '' : 'disabled'}>${all ? '取消全選' : '全選本頁'}</button>
    <select id="batchMoveTarget" aria-label="移動到科目">
      <option value="">移動到…</option><option value="unclassified">未分類</option>
      ${visibleSubjects().map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}
    </select>
    <button class="btn small" id="batchMoveBtn">批次移動</button>
    <button class="btn small danger" id="batchDeleteBtn">批次刪除（${ui.selected.size}）</button>
    <span class="muted small">刪除只刪 App 內副本，不動相簿原圖。</span>
  </div>`;
}
function bindBatchBar(list) {
  const allBtn = $('#batchSelectAllBtn');
  if (allBtn) allBtn.onclick = () => {
    ui.selected = isAllSelected(ui.selected, list)
      ? new Set([...ui.selected].filter(id => !list.some(p => p.id === id)))
      : selectAllInList(ui.selected, list);
    render();
  };
  const moveBtn = $('#batchMoveBtn');
  if (moveBtn) moveBtn.onclick = async () => {
    const target = $('#batchMoveTarget').value;
    if (!target || !ui.selected.size) return toast('先選照片和目標科目');
    const n = ui.selected.size;
    for (const p of semPhotos().filter(p => ui.selected.has(p.id))) {
      p.subjectIds = target === 'unclassified' ? [] : [target];
      p.primarySubjectId = target === 'unclassified' ? null : target;
      p.manualOverride = true; await db.photoPut(p);
    }
    toast(`已移動 ${n} 張`); ui.selected.clear(); render();
  };
  const delBtn = $('#batchDeleteBtn');
  if (delBtn) delBtn.onclick = async () => {
    if (!ui.selected.size) return toast('先選要刪除的照片');
    const n = ui.selected.size;
    if (!await confirmModal('批次刪除照片',
      `確定刪除選取的 <strong>${n} 張</strong>照片？<br>只刪除 App 內的副本，不影響你相簿裡的原圖，刪除後無法復原。`,
      `刪除 ${n} 張`)) return;
    for (const id of [...ui.selected]) await deletePhoto(id);
    ui.selected.clear(); toast(`已刪除 ${n} 張`); render();
  };
}

function subjectHtml() {
  const isUn = ui.subjectId === 'unclassified';
  const isAll = ui.subjectId === 'all';
  const s = isAll ? { name: '全部照片', color: '#7c3aed' }
    : isUn ? { name: '未分類照片', emoji: '🗃️', color: '#9aa0b5' } : subjectById(ui.subjectId);
  if (!s) return emptyState('folder', '找不到這個科目', '它可能已被刪除。', '<button class="btn" onclick="location.reload()">回首頁</button>');
  const list = photosOfSubject(ui.subjectId);
  return `
  <div class="row"><button class="btn ghost" id="backBtn">← 科目</button><div class="spacer"></div>
    ${isUn || isAll ? '' : '<button class="btn small" id="editSubjectBtn">編輯科目</button>'}
    <button class="btn small" id="sortBtn">${ui.sortDesc ? '新到舊 ↓' : '舊到新 ↑'}</button>
    <button class="btn danger-outline" id="batchBtn">${ui.batch ? '完成整理' : '批次刪除／整理'}</button></div>
  <div class="page-head" style="margin-top:.6rem"><h1><span class="dot" style="background:${s.color};display:inline-block;vertical-align:middle"></span> ${esc(s.name)}</h1>
  <p>${isAll ? `「${esc(currentSemester().name)}」的全部照片，可批次刪除或移動。`
    : isUn ? '時間對不上課表的照片會放這裡，不會遺失。' : esc(slotSummary(s.id))} · 共 ${list.length} 項</p></div>
  ${batchBarHtml(list)}
  ${photoGridHtml(list)}`;
}
function bindSubject() {
  $('#backBtn').onclick = () => navigate('home');
  $('#sortBtn').onclick = () => { ui.sortDesc = !ui.sortDesc; render(); };
  $('#batchBtn').onclick = () => { ui.batch = !ui.batch; ui.selected.clear(); render(); };
  const edit = $('#editSubjectBtn');
  if (edit) edit.onclick = () => subjectModal(subjectById(ui.subjectId));
  bindPhotoGrid();
  bindBatchBar(photosOfSubject(ui.subjectId));
}
async function deletePhoto(id) {
  photos = photos.filter(p => p.id !== id);
  urlCache.delete(id); urlCache.delete(id + ':t');
  await db.photoDelete(id);
}
function examReview() {
  if (ui.reviewSubject !== 'all' && !subjectById(ui.reviewSubject)) ui.reviewSubject = 'all';
  return buildExamReview(semPhotos(), {
    subjectId: ui.reviewSubject,
    rangeDays: ui.reviewRange === 'all' ? null : ui.reviewRange,
    now: Date.now(),
  });
}
function starredHtml() {
  const r = examReview();
  const subjects = visibleSubjects().map(x => ({
    ...x, count: semPhotos().filter(p => p.subjectIds.includes(x.id)).length,
  })).filter(x => x.count > 0);
  const rangeLabel = ui.reviewRange === 'all' ? '本學期' : `最近 ${ui.reviewRange} 天`;
  const list = [...r.starred, ...r.recent];
  return `<div class="row"><div class="spacer"></div>
    <button class="btn danger-outline" id="batchBtn">${ui.batch ? '完成整理' : '批次刪除／整理'}</button></div>
    <div class="page-head" style="margin-top:.6rem"><h1>考前複習</h1>
    <p>「${esc(currentSemester().name)}」依科目整理：星號重點不受時間限制，最近照片與備註依範圍顯示。</p></div>
    <div class="filter-chips" role="group" aria-label="選擇科目">
      <button data-review-subject="all" class="${ui.reviewSubject === 'all' ? 'active' : ''}">全部科目</button>
      ${subjects.map(x => `<button data-review-subject="${x.id}" class="${ui.reviewSubject === x.id ? 'active' : ''}">${esc(x.name)} ${x.count}</button>`).join('')}
    </div>
    <div class="filter-chips" role="group" aria-label="選擇時間範圍">
      ${[[7, '最近 7 天'], [30, '最近 30 天'], ['all', '本學期']].map(([v, label]) =>
        `<button data-review-range="${v}" class="${String(ui.reviewRange) === String(v) ? 'active' : ''}">${label}</button>`).join('')}
    </div>
    ${batchBarHtml(list)}
    <h2>★ 重點（${r.starred.length}）</h2>
    ${r.starred.length ? photoGridHtml(r.starred)
      : emptyState('star', '這科還沒有重點', '打開任一張照片，按「標記重點」，考前就會出現在這裡。')}
    <h2>最近照片（${rangeLabel}，${r.recent.length}）</h2>
    ${r.recent.length ? photoGridHtml(r.recent)
      : emptyState('camera', '這個範圍沒有最近照片', '換一個時間範圍，或先匯入最近上課拍的照片。')}
    <h2>備註整理（${r.notes.length}）</h2>
    ${r.notes.length ? r.notes.map(p => `<div class="review-item">
        ${p.thumbBlob || !isPdfItem(p) ? `<img src="${photoUrl(p, true)}" alt="">` : '<span class="pdf-thumb-ic small" aria-hidden="true">PDF</span>'}
        <div class="grow"><strong>${esc(p.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') || '未分類')}</strong>
        <div>${esc(p.note)}</div>
        <div class="muted small">${fmtDateTime(p.captureTime)}${p.starred ? ' · ★ 重點' : ''}</div></div>
        <button class="btn small" data-review="${p.id}">打開</button></div>`).join('')
      : emptyState('check', '還沒有備註', '打開照片寫下易錯點或公式，考前會整理在這裡。')}`;
}
function bindStarred() {
  const r = examReview();
  $('#batchBtn').onclick = () => { ui.batch = !ui.batch; ui.selected.clear(); render(); };
  document.querySelectorAll('[data-review-subject]').forEach(b => b.onclick = () => {
    ui.reviewSubject = b.dataset.reviewSubject; ui.selected.clear(); render();
  });
  document.querySelectorAll('[data-review-range]').forEach(b => b.onclick = () => {
    ui.reviewRange = b.dataset.reviewRange === 'all' ? 'all' : Number(b.dataset.reviewRange);
    ui.selected.clear(); render();
  });
  document.querySelectorAll('[data-review]').forEach(el => el.onclick = () => openItem(el.dataset.review));
  bindPhotoGrid();
  bindBatchBar([...r.starred, ...r.recent]);
}

// 學期工作區
async function switchSemester(id) {
  if (!state.semesters.some(x => x.id === id) || id === state.currentSemesterId) { render(); return; }
  syncSemesterMirrors();
  state.currentSemesterId = id;
  loadSemesterMirrors();
  ui.batch = false; ui.selected.clear(); ui.search = ''; ui.reviewSubject = 'all';
  await saveState();
  toast(`已切換到「${currentSemester().name}」`);
  navigate('home');
}

function semesterManageModal() {
  syncSemesterMirrors();
  const rows = state.semesters.map(sem => {
    const count = photosForSemester(photos, sem.id).length;
    const isCurrent = sem.id === state.currentSemesterId;
    return `<div class="dup-row"><div style="flex:1">
      <strong>${esc(sem.name)}</strong>${isCurrent ? ' <span class="badge">目前學期</span>' : ''}
      <div class="muted small">${sem.subjects.length} 個科目 · ${sem.slots.length} 個課表時段 · ${count} 張照片</div></div>
      ${isCurrent ? '' : `<button class="btn small" data-sem-switch="${sem.id}">切換</button>`}
      <button class="btn small" data-sem-rename="${sem.id}">改名</button>
      <button class="btn small danger" data-sem-delete="${sem.id}">刪除</button></div>`;
  }).join('');
  const { root, close } = openModal(`<h2>學期管理</h2>
    <p class="muted small">每學期各自的課表、科目、照片與匯入紀錄，互不干擾；科目別名全域共用。
    新學期開始時新增一個（例如 115-2），舊學期照片完整保留。</p>
    <div class="dup-list">${rows}</div>
    <div class="field"><label>新增學期</label>
      <div class="row"><input id="newSemesterName" placeholder="例如：115-2" style="flex:1" aria-label="新學期名稱">
      <button class="btn primary" id="addSemesterBtn">新增並切換</button></div></div>
    <div class="actions"><button class="btn" data-act="cancel">關閉</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelectorAll('[data-sem-switch]').forEach(b => b.onclick = async () => {
    close(); await switchSemester(b.dataset.semSwitch);
  });
  root.querySelectorAll('[data-sem-rename]').forEach(b => b.onclick = () => {
    const sem = state.semesters.find(x => x.id === b.dataset.semRename);
    close(); semesterRenameModal(sem);
  });
  root.querySelectorAll('[data-sem-delete]').forEach(b => b.onclick = async () => {
    const sem = state.semesters.find(x => x.id === b.dataset.semDelete);
    close(); await deleteSemesterFlow(sem);
  });
  root.querySelector('#addSemesterBtn').onclick = async () => {
    const name = root.querySelector('#newSemesterName').value.trim();
    if (!name) return toast('請輸入學期名稱，例如 115-2');
    if (state.semesters.some(x => x.name === name)) return toast(`已經有「${name}」這個學期了`);
    syncSemesterMirrors();
    const sem = { id: uid(), name, subjects: [], slots: [], importedMediaIds: [], exceptions: [] };
    state.semesters.push(sem);
    state.currentSemesterId = sem.id;
    loadSemesterMirrors();
    await saveState(); close();
    toast(`已新增並切換到「${name}」，先匯入這學期的課表吧`);
    navigate('timetable');
  };
}

function semesterRenameModal(sem) {
  if (!sem) return;
  const { root, close } = openModal(`<h2>學期改名</h2>
    <div class="field"><label>學期名稱</label><input id="semNameInput" value="${esc(sem.name)}"></div>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">儲存</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const name = root.querySelector('#semNameInput').value.trim();
    if (!name) return toast('名稱不能空白');
    if (state.semesters.some(x => x.id !== sem.id && x.name === name)) return toast(`已經有「${name}」這個學期了`);
    sem.name = name;
    await saveState(); close(); toast('學期已改名'); render();
  };
}

async function deleteSemesterFlow(sem) {
  if (!sem) return;
  const count = photosForSemester(photos, sem.id).length;
  const lastOne = state.semesters.length === 1;
  if (!await confirmModal('刪除學期',
    `確定刪除「${esc(sem.name)}」整個學期？<br>
     將一併刪除它的課表（${sem.slots.length} 個時段）、科目（${sem.subjects.length} 個）與
     <strong>${count} 張照片副本</strong>（只刪 App 內副本，不動相簿原圖）。<br>
     ${lastOne ? '這是最後一個學期，刪除後會重置為空的「本學期」。' : '其他學期不受影響。'}無法復原。`,
    '繼續刪除')) return;
  if (!await confirmModal('再次確認',
    `真的要刪除「${esc(sem.name)}」和它的 ${count} 張照片副本嗎？`, `刪除「${sem.name}」`)) return;
  syncSemesterMirrors();
  const r = deleteSemesterData(state.semesters, photos, sem.id, state.currentSemesterId);
  for (const id of r.removedPhotoIds) {
    urlCache.delete(id); urlCache.delete(id + ':t');
    await db.photoDelete(id);
  }
  photos = r.photos;
  state.semesters = r.semesters;
  state.currentSemesterId = r.currentSemesterId;
  loadSemesterMirrors();
  ui.batch = false; ui.selected.clear();
  await saveState();
  toast(`已刪除學期「${sem.name}」（${r.removedPhotoIds.length} 張照片副本）`);
  navigate('home');
}

// 今日簽到
function todayHtml() {
  // 漏簽不再自動扣卡：進簽到頁時跳請假卡頁面，按「使用請假卡」才扣（見 bindToday）。
  const streak = computeStreak(state.checkins, new Date(), state.freezeDays);
  const wd = weekdayOf(new Date());
  const todayEx = exceptionForDate(state.exceptions, localDateKey(new Date()));
  const todays = slotsForDate(state.slots, state.exceptions, localDateKey(new Date())).filter(s => s.weekday === wd).sort((a, b) => a.start.localeCompare(b.start));
  const weekAgo = Date.now() - 7 * 864e5;
  const review = semPhotos().filter(p => p.starred || (p.captureTime >= weekAgo && !p.note))
    .sort((a, b) => b.captureTime - a.captureTime).slice(0, 10);
  return `<div class="page-head"><h1>今日簽到</h1><p>每天開啟整理照片、複習重點，連勝才有意義。</p></div>
  <div class="panel streak-card">
    <span class="streak-ic" aria-hidden="true">${ICONS.flame}</span>
    <div><div class="streak">${streak.currentStreak} <small>天連勝</small></div>
    <div class="muted small">最長 ${streak.longestStreak} 天 · 累計 ${streak.totalDays} 天 · 請假卡 ${state.freezes ?? 2}/2 · 學習進度 ${state.learnProgress || 0}/5</div></div>
    <div class="spacer"></div>
    ${streak.checkedToday
      ? `<span class="badge star">${ICONS.check} 今天已簽到</span>`
      : '<button class="btn primary" id="checkinBtn">每日登入簽到</button>'}
  </div>
  <p class="muted small">簽到只存在這台裝置，不需要帳號。請假卡有 2 張：漏簽一天自動用掉 1 張、連勝不中斷（那天不計入天數），用完再漏就歸零。補卡靠學習：標重點或寫備註各 +1 點，滿 5 點換 1 張。</p>
  <button class="btn primary" id="todayImportBtn">＋ 匯入今天的照片</button>
  ${window.AndroidBridge ? '' : `<div class="panel" style="margin-top:1rem">
    <h3 style="margin-top:0">連勝測試</h3>
    <p class="muted small">只在這個測試環境出現，資料跟手機 App 分開，隨便玩不會影響真的連勝。</p>
    <div class="row" style="flex-wrap:wrap;gap:.5rem">
      <button class="btn small" data-streak-test="seed">塞入連續 5 天（到昨天）</button>
      <button class="btn small" data-streak-test="miss1">模擬漏簽 1 天</button>
      <button class="btn small" data-streak-test="miss3">模擬漏簽 3 天</button>
      <button class="btn small" data-streak-test="learn">學習進度 +1</button>
      <button class="btn small" data-streak-test="card">請假卡 +1</button>
      <button class="btn small danger-outline" data-streak-test="reset">重置連勝</button>
    </div>
    <p class="muted small">簽到紀錄：${(state.checkins || []).slice().sort().join('、') || '（無）'}<br>請假卡用掉的日子：${(state.freezeDays || []).join('、') || '（無）'}</p>
  </div>`}
  <h2>今天的課（${WEEKDAY_NAMES[wd - 1]}${todayEx ? ` · ${esc(todayEx.label || '調課例外')}` : ''}）</h2>
  ${todays.length ? todays.map(s => `<div class="slotrow"><strong>${s.start}–${s.end}</strong>
    ${s.subjectIds.map(id => `<span class="badge">${esc(subjectById(id)?.name || '')}</span>`).join('')}</div>`).join('')
    : emptyState('calendar', '今天沒有排課', '課表上今天沒有課程，還是可以匯入照片整理。')}
  <h2>複習佇列</h2>
  <p class="muted small">星號重點＋最近 7 天還沒寫備註的照片與 PDF 筆記。</p>
  ${review.length ? review.map(p => `<div class="review-item">
      ${p.thumbBlob || !isPdfItem(p) ? `<img src="${photoUrl(p, true)}" alt="">` : '<span class="pdf-thumb-ic small" aria-hidden="true">PDF</span>'}
      <div class="grow"><strong>${isPdfItem(p) ? esc(p.title || pdfTitleFromName(p.name)) + ' · ' : ''}${esc(p.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') || '未分類')}</strong>
      <div class="muted small">${fmtDateTime(p.captureTime)}${p.starred ? ' · ★ 重點' : ''}</div></div>
      <button class="btn small" data-review="${p.id}">打開</button></div>`).join('')
    : emptyState('check', '目前沒有待複習的照片', '星號重點和最近 7 天的照片會出現在這裡。')}`;
}
let freezePromptShown = false;
function maybeShowFreezePrompt() {
  if (freezePromptShown) return;
  const missed = pendingMissedDays(state);
  const cards = state.freezes ?? 2;
  if (!missed.length || cards <= 0) return;
  freezePromptShown = true;
  const useCount = Math.min(cards, missed.length);
  const enough = cards >= missed.length;
  const { root, close } = openModal(`
    <div style="text-align:center;padding:.5rem 0">
      <img src="assets/${currentLang(state.settings) === 'en' ? 'leave-card-en.jpg' : 'qingjia-card.jpg'}" alt="請假卡" style="width:min(260px,70vw);border-radius:18px;animation:qingjiaIn .5s ease">
      <h2 style="margin:.8rem 0 .3rem">你漏簽了 ${missed.length} 天</h2>
      <p class="muted" style="margin:0 0 1rem">${missed.join('、')}<br>${enough
        ? `用 ${useCount} 張請假卡就能保住連勝（還剩 ${cards - useCount} 張）。`
        : `請假卡只剩 ${cards} 張，不夠補 ${missed.length} 天，連勝會中斷。`}</p>
      <div class="actions" style="justify-content:center">
        <button class="btn danger-outline" data-act="later">💔 放棄連勝 💔</button>
        <button class="btn primary" data-act="use">使用請假卡</button>
      </div>
    </div>`);
  root.querySelector('[data-act=later]').onclick = async () => {
    state.abandonedThrough = missed[missed.length - 1];
    await saveState(); close();
    toast('連勝已放棄，今天重新開始');
    render();
  };
  root.querySelector('[data-act=use]').onclick = async () => {
    const rec = reconcileFreezes(state);
    state.freezeDays = rec.freezeDays; state.freezes = rec.freezes;
    await saveState(); close();
    toast(enough ? `請假卡用掉 ${rec.usedNow.length} 張，連勝保住了` : '請假卡用完了，連勝重新開始');
    render();
  };
}
function bindToday() {
  maybeShowFreezePrompt();
  const btn = $('#checkinBtn');
  if (btn) btn.onclick = async () => {
    const key = localDateKey(new Date());
    if (!state.checkins.includes(key)) state.checkins.push(key);
    await saveState(); toast('簽到成功，今天也整理一下照片吧'); render();
  };
  $('#todayImportBtn').onclick = () => $('#photoInput').click();
  document.querySelectorAll('[data-streak-test]').forEach(el => el.onclick = async () => {
    const dayKey = offset => localDateKey(new Date(Date.now() + offset * 864e5));
    const act = el.dataset.streakTest;
    if (act === 'seed') {
      state.checkins = [-5, -4, -3, -2, -1].map(dayKey);
      state.freezeDays = []; state.freezes = 2; state.learnProgress = 0; state.learnAwarded = []; freezePromptShown = false;
    } else if (act === 'miss1' || act === 'miss3') {
      const n = act === 'miss1' ? 1 : 3;
      if (!(state.checkins || []).length) { toast('先塞入連續 5 天再模擬漏簽'); return; }
      // 以今天為基準重排：最後簽到在 n+1 天前，中間 n 天漏簽。重複按不會一直往前推。
      const sorted = [...state.checkins].sort();
      state.checkins = sorted.map((d, i) => dayKey(-(n + 1) - (sorted.length - 1 - i)));
      state.freezeDays = [];
      freezePromptShown = false;
    } else if (act === 'learn') {
      await addLearnProgress('test-' + Date.now());
    } else if (act === 'card') {
      state.freezes = Math.min(2, (state.freezes ?? 2) + 1);
    } else if (act === 'reset') {
      state.checkins = []; state.freezeDays = []; state.freezes = 2; state.learnProgress = 0; state.learnAwarded = [];
    }
    await saveState(); render();
  });
  document.querySelectorAll('[data-review]').forEach(el => el.onclick = () => openItem(el.dataset.review));
}

// 課表
function timetableHtml() {
  const wd = ui.weekdayTab;
  const daySlots = state.slots.filter(s => s.weekday === wd).sort((a, b) => a.start.localeCompare(b.start));
  const overviewRows = periodsForRegion(state.settings.region).map(p => {
    const cells = [1, 2, 3, 4, 5, 6].map(day => {
      const slot = state.slots.find(s => s.weekday === day && s.start === p.start);
      const names = slot ? slot.subjectIds.map((id, i) => {
        const name = subjectById(id)?.name || '';
        const srcName = slot.sourceNames?.[i];
        return srcName && srcName !== name ? `${srcName}→${name}` : name;
      }).filter(Boolean).join('／') : '';
      return `<td data-cell="${day}-${p.period}" title="點一下編輯">${esc(names)}</td>`;
    }).join('');
    return `<tr><th>第${p.period}節<span class="period-time">${p.start}</span></th>${cells}</tr>`;
  }).join('');
  return `<div class="page-head"><h1>每週課表</h1><p>「${esc(currentSemester().name)}」的課表，照片依星期與時間自動分類。</p></div>
  <h2 style="margin-top:0">週課表總覽（週一至週六）</h2>
  <p class="muted small">點任一格直接編輯；空格點下去會新增。</p>
  <div class="tablewrap"><table class="overview">
    <tr><th>節次</th>${WEEKDAY_NAMES.slice(0, 6).map(n => `<th>${n}</th>`).join('')}</tr>
    ${overviewRows}</table></div>
  <h2>課表控制</h2>
  <div class="row">
    <button class="btn primary" id="importScheduleBtn">匯入課表（圖片／檔案）</button>
    <button class="btn" id="manualScheduleBtn">手動填課表</button>
    <label class="muted" style="font-size:.92rem">前後緩衝
      <select id="bufferSelect" aria-label="緩衝時間">
        ${[0, 5, 10, 15, 20].map(m => `<option value="${m}" ${state.settings.buffer === m ? 'selected' : ''}>${m} 分鐘</option>`).join('')}
      </select></label>
  </div>
  <p class="muted small">緩衝用來處理壓線拍照：先比對精準時段，沒命中才找緩衝內最近的課。</p>
  <h2>調課／代課例外</h2>
  <p class="muted small">補課日、停課日、段考週這種不照每週課表的日子，加在這裡，那天拍的照片會照例外分類。</p>
  ${(state.exceptions || []).length ? [...state.exceptions].sort((a, b) => a.date.localeCompare(b.date)).map(ex => `
    <div class="slotrow"><strong>${esc(ex.date)}</strong>
      <span class="badge">${esc(ex.label || '調課例外')}</span>
      <span class="muted small">${ex.slots.length ? ex.slots.map(x => esc(x.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／'))).filter(Boolean).join('、') : '無課（停課）'}</span>
      <div class="spacer"></div>
      <button class="btn small ghost" data-del-exception="${esc(ex.date)}">刪除</button></div>`).join('')
    : '<p class="muted small">還沒有例外日。</p>'}
  <button class="btn" id="addExceptionBtn">＋ 新增例外日</button>
  <div class="tabs" role="tablist">${WEEKDAY_NAMES.map((n, i) =>
    `<button data-weekday="${i + 1}" class="${wd === i + 1 ? 'active' : ''}" role="tab">${n}</button>`).join('')}</div>
  ${daySlots.length ? daySlots.map(s => `<div class="slotrow">
      <strong class="time">${s.start}–${s.end}</strong>
      ${s.subjectIds.map((id, i) => {
        const name = subjectById(id)?.name || '';
        const srcName = s.sourceNames?.[i];
        const label = srcName && srcName !== name ? `${srcName}→${name}` : name;
        return `<span class="badge">${esc(label)}${id === s.primarySubjectId && s.subjectIds.length > 1 ? '（主要）' : ''}</span>`;
      }).join('')}
      <div class="spacer"></div>
      <button class="btn small" data-edit-slot="${s.id}">編輯</button>
      <button class="btn small ghost" data-del-slot="${s.id}">刪除</button></div>`).join('')
    : emptyState('calendar', '這天還沒有排課', '可以新增時段，或匯入整張課表自動排程。')}
  <button class="btn" id="addSlotBtn">＋ 新增時段（${WEEKDAY_NAMES[wd - 1]}）</button>`;
}
function bindTimetable() {
  $('#importScheduleBtn').onclick = scheduleImportMenu;
  $('#manualScheduleBtn').onclick = () => scheduleConfirmGrid(null, '手動填課表');
  $('#bufferSelect').onchange = async e => {
    state.settings.buffer = Number(e.target.value); await saveState(); toast('緩衝時間已更新');
  };
  document.querySelectorAll('[data-weekday]').forEach(el =>
    el.onclick = () => { ui.weekdayTab = Number(el.dataset.weekday); render(); });
  $('#addSlotBtn').onclick = () => slotModal(null, ui.weekdayTab);
  document.querySelectorAll('[data-edit-slot]').forEach(el =>
    el.onclick = () => slotModal(state.slots.find(s => s.id === el.dataset.editSlot)));
  document.querySelectorAll('[data-del-slot]').forEach(el => el.onclick = async () => {
    state.slots = state.slots.filter(s => s.id !== el.dataset.delSlot);
    await saveState(); toast('已刪除時段'); render();
  });
  $('#addExceptionBtn').onclick = exceptionModal;
  document.querySelectorAll('[data-del-exception]').forEach(el => el.onclick = async () => {
    state.exceptions = (state.exceptions || []).filter(x => x.date !== el.dataset.delException);
    await saveState(); toast('已刪除例外日'); render();
  });
  document.querySelectorAll('[data-cell]').forEach(el => el.onclick = () => {
    const [day, period] = el.dataset.cell.split('-').map(Number);
    const p = periodsForRegion(state.settings.region)[period - 1];
    const slot = state.slots.find(s => s.weekday === day && s.start === p.start);
    slotModal(slot || null, day, p);
  });
}

function exceptionModal() {
  const today = localDateKey(new Date());
  const { root, close } = openModal(`<h2>新增調課／代課例外</h2>
    <div class="field"><label>日期</label><input type="date" id="exDate" value="${today}"></div>
    <div class="field"><label>這天照哪天的課表上課</label>
      <select id="exSource">
        ${WEEKDAY_NAMES.map((n, i) => `<option value="${i + 1}">照${n}的課表</option>`).join('')}
        <option value="off">停課（這天無課）</option>
      </select></div>
    <p class="muted small">例如週六補週一的課：日期選週六、來源選週一。同一個日期重複新增會覆蓋舊的。</p>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="save">儲存例外</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=save]').onclick = async () => {
    const date = root.querySelector('#exDate').value;
    const source = root.querySelector('#exSource').value;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return toast('請選日期');
    const targetWd = weekdayOf(new Date(`${date}T12:00:00`));
    const slots = buildExceptionSlots(state.slots, source, targetWd);
    if (source !== 'off' && !slots.length) return toast('來源那天還沒有排課，先把課表填好');
    const label = source === 'off' ? '停課' : `照${WEEKDAY_NAMES[Number(source) - 1]}課表`;
    state.exceptions = [...(state.exceptions || []).filter(x => x.date !== date), { date, label, slots }];
    let moved = 0;
    for (const ph of semPhotos()) {
      if (ph.manualOverride || localDateKey(new Date(ph.captureTime)) !== date) continue;
      const r = classify(new Date(ph.captureTime));
      if (JSON.stringify(r.subjectIds) !== JSON.stringify(ph.subjectIds)) {
        ph.subjectIds = r.subjectIds; ph.primarySubjectId = r.primarySubjectId;
        await db.photoPut(ph); moved++;
      }
    }
    await saveState(); close();
    toast(`已新增 ${date} 例外：${label}${moved ? `，已重新判斷 ${moved} 張照片` : ''}`);
    render();
  };
}

function slotModal(slot, weekday = 1, period = null) {
  if (!state.subjects.length) return toast('先新增或匯入科目，才能排課');
  const cur = slot || { weekday, start: period?.start || '08:00', end: period?.end || '08:50', subjectIds: [], primarySubjectId: null };
  const opts = sel => `<option value="">（無）</option>` + state.subjects
    .filter(s => !isAliasSource(s.name) || s.id === sel)
    .map(s => `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.name)}${isAliasSource(s.name) ? `（歸入${esc(resolveAliasName(s.name, state.aliases))}）` : ''}</option>`).join('');
  const { root, close } = openModal(`<h2>${slot ? '編輯' : '新增'}上課時段</h2>
    <div class="field"><label>星期</label><select id="slotWeekday">
      ${WEEKDAY_NAMES.map((n, i) => `<option value="${i + 1}" ${cur.weekday === i + 1 ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
    <div class="row">
      <div class="field" style="flex:1"><label>開始</label><input type="time" id="slotStart" value="${cur.start}"></div>
      <div class="field" style="flex:1"><label>結束</label><input type="time" id="slotEnd" value="${cur.end}"></div>
    </div>
    <div class="field"><label>科目</label><select id="slotSubject">${opts(cur.subjectIds[0])}</select></div>
    <div class="field"><label>同時段第二科目（分組實習等，可留空）</label><select id="slotSubject2">${opts(cur.subjectIds[1])}</select></div>
    <div class="field"><label>主要科目（照片同時掛兩科時的主要歸屬）</label>
      <select id="slotPrimary"><option value="1">第一科目</option><option value="2">第二科目</option></select></div>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="save">儲存</button></div>`);
  if (cur.primarySubjectId && cur.primarySubjectId === cur.subjectIds[1]) root.querySelector('#slotPrimary').value = '2';
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=save]').onclick = async () => {
    const s1 = root.querySelector('#slotSubject').value;
    const s2 = root.querySelector('#slotSubject2').value;
    const start = root.querySelector('#slotStart').value, end = root.querySelector('#slotEnd').value;
    if (!s1) return toast('請選科目');
    if (timeToMinutes(start) === null || timeToMinutes(end) === null || end <= start) return toast('時間不正確');
    const subjectIds = [...new Set([s1, s2].filter(Boolean))];
    const primary = root.querySelector('#slotPrimary').value === '2' && subjectIds[1] ? subjectIds[1] : subjectIds[0];
    const data = { id: slot?.id || uid(), weekday: Number(root.querySelector('#slotWeekday').value), start, end, subjectIds, primarySubjectId: primary };
    if (slot) state.slots = state.slots.map(s => s.id === slot.id ? data : s);
    else state.slots.push(data);
    await saveState(); close(); toast('時段已儲存'); render();
  };
}


// 每日簽到提醒（Android 原生定時通知 / 網頁最佳努力）
const hasNativeReminder = () => !!(window.AndroidBridge
  && typeof AndroidBridge.setDailyReminder === 'function');
function reminderBodiesJson() {
  const names = {};
  for (const sub of state.subjects) names[sub.id] = sub.name;
  return JSON.stringify(reminderBodiesByWeekday(state.slots, names));
}
/** 把開關/時間/整週通知內文同步給原生端排程；回傳狀態物件或 null。 */
function syncNativeReminder(requestPermission = false) {
  if (!hasNativeReminder()) return null;
  try {
    const raw = AndroidBridge.setDailyReminder(
      !!state.settings.reminderEnabled, state.settings.reminderTime || '20:00',
      reminderBodiesJson(), !!requestPermission);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function nativeReminderStatus() {
  if (!hasNativeReminder()) return null;
  try { return JSON.parse(AndroidBridge.getReminderStatus()); } catch { return null; }
}
function reminderStatusText(status) {
  if (!state.settings.reminderEnabled) return '目前狀態：未開啟';
  if (!status) return '目前狀態：已開啟（無法讀取原生排程狀態）';
  if (!status.permissionGranted) return '目前狀態：已開啟，但通知權限未允許，不會跳通知。請按「允許通知權限」或到系統設定開啟。';
  const next = status.nextTriggerMs
    ? new Date(status.nextTriggerMs)
    : nextReminderDate(state.settings.reminderTime);
  const when = `${next.getMonth() + 1}/${next.getDate()} ${String(next.getHours()).padStart(2, '0')}:${String(next.getMinutes()).padStart(2, '0')}`;
  return `目前狀態：已開啟，下次提醒 ${when}${status.exactAlarm ? '' : '（精確鬧鐘未允許，可能延遲幾分鐘）'}`;
}
function reminderPanelHtml() {
  const enabled = !!state.settings.reminderEnabled;
  const toggle = `<label class="option-row">
      <input type="checkbox" id="reminderEnabled" ${enabled ? 'checked' : ''}>
      <span style="display:block"><strong>每日定時提醒</strong>
      <span>每天在設定時間提醒簽到、匯入照片與複習。</span></span></label>`;
  const timeRow = `<div class="row"><label class="muted" style="font-size:.92rem">提醒時間
      <input type="time" id="reminderTime" value="${state.settings.reminderTime}"></label>`;
  if (hasNativeReminder()) {
    const status = nativeReminderStatus();
    return `<div class="panel"><h2 style="margin-top:0">每日簽到提醒</h2>
    ${toggle}
    ${timeRow}
      <button class="btn" id="reminderTestBtn">發送測試通知</button></div>
    <p class="muted small" id="reminderStatus">${esc(reminderStatusText(status))}</p>
    <div class="row" id="reminderFixRow">
      ${status && enabled && !status.permissionGranted
        ? '<button class="btn primary" id="reminderPermBtn">允許通知權限</button>' : ''}
      ${status && enabled && !status.exactAlarm
        ? '<button class="btn" id="reminderExactBtn">開啟精確鬧鐘設定</button>' : ''}
    </div>
    <p class="muted small">Android 版用系統定時通知，App 關閉、手機重開機後都會照常提醒，
    通知內容會列出當天的科目。若通知沒跳出來，請到手機設定把本 App 的電池用量設為「不受限制」
    （三星裝置：設定 → 應用程式 → 課匣 → 電池 → 不受限制）。</p>
  </div>`;
  }
  return `<div class="panel"><h2 style="margin-top:0">每日簽到提醒</h2>
    ${toggle}
    ${timeRow}
      <button class="btn" id="notifyPermBtn">開啟通知權限</button>
      <button class="btn" id="icsBtn">匯出每日提醒（.ics 行事曆）</button></div>
    <p class="muted small">提醒由系統定時通知，App 關閉也會照常提醒；也可以匯出 .ics 加入手機行事曆。</p>
  </div>`;
}
function refreshReminderPanel() {
  const el = document.querySelector('#reminderStatus');
  if (el) el.textContent = reminderStatusText(nativeReminderStatus());
}
window.__reminderStatusChanged = () => { if (ui.view === 'settings') render(); };
window.__nativeOpenView = view => { if (view === 'today') navigate('today'); };

// 設定
function settingsHtml() {
  const q = state.settings.quality;
  return `<div class="page-head"><h1>設定</h1><p>課表、照片保存、提醒與備份都在這裡。</p></div>
  <div class="panel"><h2 style="margin-top:0">課表與科目</h2>
    <div class="row">
      <button class="btn" id="setImportSchedule">匯入課表</button>
      <button class="btn" id="setExportCsv">匯出課表 CSV</button>
      <button class="btn" id="setDemo">載入體驗範例（示範課表＋4 張模擬筆記）</button>
      <button class="btn" id="setSemesterManage">學期管理（目前：${esc(currentSemester().name)}）</button>
    </div>
    <p class="muted small">每學期各自的課表、科目、照片與匯入紀錄；科目別名全域共用。切換學期在首頁上方。</p></div>
  <div class="panel"><h2 style="margin-top:0">外觀</h2>
    <div class="appearance-grid">${APPEARANCE_STYLES.map(x => `<button class="appearance-card ${normalizeAppearanceStyle(state.settings.appearanceStyle) === x.id ? 'active' : ''}" data-appearance-style="${x.id}" aria-pressed="${normalizeAppearanceStyle(state.settings.appearanceStyle) === x.id}"><b>${x.name}</b><span>${x.desc}</span></button>`).join('')}</div>
    <div class="filter-chips" role="group" aria-label="淺色或深色">
      ${[['light','淺色'],['dark','深色'],['auto','跟隨系統']].map(([v,label]) => `<button data-appearance-mode="${v}" class="${normalizeAppearanceMode(state.settings.appearanceMode) === v ? 'active' : ''}">${label}</button>`).join('')}
    </div>
    <p class="muted small">三種版面都能配淺色或深色。B 暖墨建議深色，A／C 建議淺色，自由選。</p>
    <h3>語言</h3>
    <div class="filter-chips" role="group" aria-label="語言">
      ${[['auto','跟隨系統'],['zh','繁體中文'],['en','English']].map(([v,label]) => `<button data-language="${v}" class="${(state.settings.language || 'auto') === v ? 'active' : ''}">${label}</button>`).join('')}
    </div>
    <h3>地區學制</h3>
    <div class="filter-chips" role="group" aria-label="地區學制">
      ${[['tw','臺灣'],['us','美國'],['us-block','美國 Block'],['uk','英國']].map(([v,label]) => `<button data-region="${v}" class="${normalizeRegion(state.settings.region) === v ? 'active' : ''}">${label}</button>`).join('')}
    </div>
    <p class="muted small">影響學期起始日與節次時間範本，不會改你已排好的課表。</p>
  </div>
  <div class="panel"><h2 style="margin-top:0">照片整理</h2>
    <p class="muted small">匯入時會用內容雜湊自動跳過重複照片。已經匯入的重複副本可以在這裡一次清掉：
    保留有星號／備註／手動分類的那張（資訊會合併，不遺失），其餘只刪 App 內副本，不動相簿原圖。</p>
    <div class="row"><button class="btn" id="setDupCleanup">整理重複照片</button>
    <button class="btn" id="setOneClick">一鍵匯入上課照片</button></div>
  </div>
  <div class="panel"><h2 style="margin-top:0">一鍵匯入範圍</h2>
    <p class="muted small">一鍵匯入只處理起始日期（含）之後拍的照片，避免一次把多年前（例如國小時期）的舊照片全部匯進來。
    目前範圍：<strong id="rangeCurrentLabel">${rangeStartLabel()}</strong>。匯入確認視窗裡也可以臨時調整。
    手動選照片並勾選「只匯入上課時間」時，會套用同一個範圍。</p>
    <div id="rangeOptions">${rangeOptionsHtml('importRange', importRange())}</div>
  </div>
  <div class="panel"><h2 style="margin-top:0">科目別名／合併</h2>
    <p class="muted small">課表上的科目名和實際上課科目不同時（例如課輔課其實是某科），
    把它設定歸入目標科目：之後匯入課表與照片都會自動進目標科目資料夾，不再建立獨立資料夾。
    設定當下，來源科目已有的照片與課表時段也會一併合併過去（包含手動移動過的照片）。</p>
    <div id="aliasList">${aliasListHtml()}</div>
    <div class="alias-add">
      <input id="aliasSource" list="subjectNames" placeholder="來源科目（課表上的名稱）" aria-label="來源科目">
      <span aria-hidden="true">→ 歸入</span>
      <input id="aliasTarget" list="subjectNames" placeholder="目標科目" aria-label="目標科目">
      <button class="btn primary" id="aliasAddBtn">新增合併</button>
      <datalist id="subjectNames">${state.subjects.map(s => `<option value="${esc(s.name)}">`).join('')}</datalist>
    </div>
    <p class="muted small">移除別名只影響之後的匯入，已合併過去的照片不會自動搬回來。</p>
  </div>
  <div class="panel"><h2 style="margin-top:0">照片儲存</h2>
    <p class="muted small">一鍵匯入用引用模式：原圖留在相簿不壓縮，App 只存縮圖與編號，空間只算一份，不用選保存方式。相簿原圖刪掉的話課匣裡就打不開，備份時會把原圖抓進備份包。手動選的照片沒有相簿編號，存原圖複本。</p>
    <div class="row"><button class="btn" id="setConvertRef">把已匯入照片轉引用模式釋放空間</button></div>
    <p class="muted small" id="convertRefHint"></p>
    <div class="kv"><span>本機儲存用量</span><strong id="storageUsage">計算中…</strong></div>
    <div class="kv"><span>持久儲存保護</span><strong id="persistStatus">檢查中…</strong></div>
    <p class="muted small" id="persistHint" hidden></p>
    <div class="kv"><span>照片 / PDF 筆記占用</span><strong>${fmtBytes(photos.filter(x => !isPdfItem(x)).reduce((n, x) => n + (x.blob?.size || 0), 0))} / ${fmtBytes(photos.filter(isPdfItem).reduce((n, x) => n + (x.blob?.size || 0), 0))}（${photos.filter(isPdfItem).length} 份 PDF）</strong></div>
  </div>
  ${reminderPanelHtml()}
  <div class="panel"><h2 style="margin-top:0">PDF 筆記模組（選填下載）</h2>
    <p class="muted small">${hasNativePdf()
      ? 'Android 版用系統內建 PDF 渲染，不需另外下載、完全離線，註記（畫筆／螢光筆／橡皮擦）以向量筆畫存在本機，不改原始 PDF。'
      : `開啟 PDF 時才下載閱讀模組（${PDF_MODULE_SIZE}），之後快取離線可用；未下載前 PDF 可先匯入存檔分類。
         目前狀態：<strong>${pdfModuleReady() ? '已下載' : '尚未下載'}</strong>。註記以向量筆畫存在本機，不改原始 PDF。`}</p>
    <div class="row">
      <button class="btn" id="setImportPdf">匯入 PDF 筆記</button>
      ${hasNativePdf() ? '' : '<button class="btn" id="clearPdfModuleBtn">清除 PDF 模組快取（省空間）</button>'}
    </div>
  </div>
  <div class="panel"><h2 style="margin-top:0">完整備份／還原</h2>
    <p class="muted small">把<strong>全部學期、課表、科目、設定與照片原圖</strong>打包成單一備份檔，
    換手機或資料遺失時可完整還原。目前共 ${photos.length} 項（照片 ${photos.filter(x => !isPdfItem(x)).length} 張、PDF ${photos.filter(isPdfItem).length} 份，約 ${fmtBytes(photos.reduce((n, p) => n + (p.blob?.size ?? p.size ?? 0), 0))}）、${state.semesters.length} 個學期。</p>
    <div class="kv"><span>上次備份</span><strong>${lastBackupLabel()}${state.settings.lastBackupAt ? `（當時 ${state.settings.lastBackupItemCount} 項）` : ''}</strong></div>
    <div class="row">
      <button class="btn primary" id="backupExportBtn">匯出完整備份</button>
      <button class="btn" id="backupRestoreBtn">從備份還原</button>
    </div>
    <label class="check-row"><input type="checkbox" id="backupReminderToggle" ${state.settings.backupReminderEnabled ? 'checked' : ''}>
      <span>備份提醒（超過 ${BACKUP_REMINDER.staleDays} 天未備份、備份後新增 ${BACKUP_REMINDER.newItems} 項，或從未備份且已有 ${BACKUP_REMINDER.neverItems} 項時，首頁提醒）</span></label>
    <p class="muted small"><strong>換手機轉移：</strong>① 在舊手機按「匯出完整備份」存好備份檔；
    ② 把備份檔傳到新手機；③ 在新手機按「從備份還原」選該檔案（覆蓋還原可完整搬移）。</p>
    <p class="muted small">備份檔裡是你的全部照片和 PDF，保管好，別傳給不信任的人。可以設密碼加密（AES-256），但密碼忘了就還原不了。</p>
  </div>
  <div class="panel"><h2 style="margin-top:0">設定備份與資料</h2>
    <div class="row">
      <button class="btn" id="exportConfigBtn">匯出設定 JSON（不含照片）</button>
      <button class="btn" id="importConfigBtn">匯入設定 JSON</button>
      <button class="btn" id="clearOcrBtn">清除 OCR 模型快取（省空間）</button>
    </div>
    <p class="muted small">照片與課表只存在這台裝置。清除 App 資料或解除安裝會一併刪掉，請定期做完整備份。</p>
    <button class="btn danger" id="clearAllBtn">清空全部本機資料</button>
  </div>
  <div class="panel"><h2 style="margin-top:0">安全與隱私</h2>
    <p class="small">裝 APK 時 Play Protect 可能跳掃描或警示，每台手機畫面不太一樣。不放心的話，確認是從 GitHub Releases 下載的、核對 SHA-256 再決定裝不裝。</p>
    <p class="small">照片和課表只存在這台裝置，不上傳、沒有帳號、沒有追蹤。代價是清除資料或解除安裝就沒了，記得備份。刪照片只刪 App 裡的副本，不動相簿原圖。</p>
    <p class="small"><strong>權限（Android 版）：</strong></p>
    <ul class="small muted" style="margin:.3rem 0 .6rem;padding-left:1.2rem;line-height:1.7">
      <li>相簿讀取：按一鍵匯入時才用，掃相機相簿比對課表時間，在本機比對。</li>
      <li>網路：第一次下載 OCR 引擎，之後離線。辨識在本機跑。</li>
      <li>通知：開每日提醒才用，排程在本機。</li>
      <li>不用相機、麥克風、位置、聯絡人。</li>
    </ul>
    <p class="small">程式碼公開在 GitHub，可以自己看它怎麼處理照片：
    <a href="https://github.com/junjunsstudio/kexia" target="_blank" rel="noopener">github.com/junjunsstudio/kexia</a></p>
    <p class="small" id="versionLine">目前版本 v${APP_VERSION}。新版 APK 用同一把簽名金鑰才能覆蓋安裝保留資料；下載時可以核對 Release 頁的 SHA-256。</p>
  </div>`;
}
function aliasListHtml() {
  const entries = Object.entries(state.aliases || {});
  if (!entries.length) return '<p class="muted small">目前沒有別名設定。</p>';
  return entries.map(([s, t]) => `<div class="alias-row">
    <span class="badge">${esc(s)}</span><span aria-hidden="true">→</span>
    <span class="badge">${esc(resolveAliasName(s, state.aliases))}</span>
    ${resolveAliasName(s, state.aliases) !== t ? `<span class="muted small">（經 ${esc(t)}）</span>` : ''}
    <div class="spacer"></div>
    <button class="btn small ghost" data-alias-remove="${esc(s)}">移除</button></div>`).join('');
}
async function setAlias(source, target) {
  const check = validateAlias(source, target, state.aliases);
  if (!check.ok) { toast(check.error); return false; }
  const srcName = source.trim(), tgtName = target.trim();
  const srcSubject = state.subjects.find(s => s.name === srcName);
  const photoCount = srcSubject ? semPhotos().filter(p => p.subjectIds.includes(srcSubject.id)).length : 0;
  const ok = await confirmModal('科目合併',
    `把「${esc(srcName)}」歸入「${esc(resolveAliasName(tgtName, { ...state.aliases, [srcName]: tgtName }))}」？<br>
     之後匯入的課表與照片會自動進目標科目；${photoCount ? `目前「${esc(srcName)}」的 ${photoCount} 張照片（含手動移動過的）也會一併搬過去。` : '目前沒有已歸檔照片需要搬移。'}<br>
     之後移除別名，已搬過去的照片不會自動搬回。`, '確定合併');
  if (!ok) return false;
  state.aliases[srcName] = tgtName;
  const targetSubject = ensureSubject(tgtName);
  if (srcSubject && srcSubject.id !== targetSubject.id) {
    for (const slot of state.slots) {
      if (!slot.subjectIds.includes(srcSubject.id)) continue;
      const names = slot.subjectIds.map((id, i) => slot.sourceNames?.[i] || subjectById(id)?.name || '');
      const pairs = slot.subjectIds.map((id, i) => ({
        id: id === srcSubject.id ? targetSubject.id : id, src: names[i],
      }));
      const dedup = [...new Map(pairs.map(p => [p.id, p])).values()];
      slot.subjectIds = dedup.map(p => p.id);
      slot.sourceNames = dedup.map(p => p.src);
      if (slot.primarySubjectId === srcSubject.id) slot.primarySubjectId = targetSubject.id;
    }
    for (const p of semPhotos()) {
      if (!p.subjectIds.includes(srcSubject.id)) continue;
      p.subjectIds = [...new Set(p.subjectIds.map(id => id === srcSubject.id ? targetSubject.id : id))];
      if (p.primarySubjectId === srcSubject.id) p.primarySubjectId = targetSubject.id;
      await db.photoPut(p);
    }
  }
  await saveState();
  toast(`已設定：${srcName} → ${resolveAliasName(srcName, state.aliases)}`);
  return true;
}
function bindSettings() {
  document.querySelectorAll('[data-appearance-style]').forEach(b => b.onclick = async () => {
    state.settings.appearanceStyle = b.dataset.appearanceStyle;
    if (b.dataset.appearanceStyle === 'b' && normalizeAppearanceMode(state.settings.appearanceMode) === 'auto') state.settings.appearanceMode = 'dark';
    await applyAppearance(); render();
  });
  document.querySelectorAll('[data-appearance-mode]').forEach(b => b.onclick = async () => {
    state.settings.appearanceMode = b.dataset.appearanceMode;
    await applyAppearance(); render();
  });
  document.querySelectorAll('[data-theme-id]').forEach(b => b.onclick = async () => {
    await applyTheme(b.dataset.themeId); render();
  });
  const themeReset = $('#themeResetBtn');
  if (themeReset) themeReset.onclick = async () => { await applyTheme('blue'); render(); };
  document.querySelectorAll('input[name=importRange]').forEach(r => r.onchange = async () => {
    const customDate = document.querySelector('#rangeOptions .range-custom-date')?.value || '';
    const endDate = document.querySelector('#rangeOptions .range-end-date')?.value || '';
    if (r.value === 'custom' && !customDate) {
      toast('選下面「自訂起始日期」那天就好');
      const d = document.querySelector('#rangeOptions .range-custom-date');
      if (d) { d.focus(); d.showPicker?.(); }
      return;
    }
    state.settings.importRange = normalizeImportRange({ mode: r.value, customDate, endDate });
    await saveState(); toast(`匯入範圍：${rangeStartLabel()}`);
    render();
  });
  const rangeDate = document.querySelector('#rangeOptions .range-custom-date');
  if (rangeDate) rangeDate.onchange = async () => {
    if (!rangeDate.value) return;
    let endDate = document.querySelector('#rangeOptions .range-end-date')?.value || importRange().endDate;
    if (endDate && endDate < rangeDate.value) { endDate = ''; toast('結束日期比起始早，已清除結束日期'); }
    state.settings.importRange = normalizeImportRange({ mode: 'custom', customDate: rangeDate.value, endDate });
    await saveState(); if (endDate || !document.querySelector('#rangeOptions .range-end-date')?.value) toast(`匯入範圍：${rangeStartLabel()}`); render();
  };
  const rangeEnd = document.querySelector('#rangeOptions .range-end-date');
  if (rangeEnd) rangeEnd.onchange = async () => {
    const cur = importRange();
    if (rangeEnd.value && cur.mode === 'custom' && cur.customDate && rangeEnd.value < cur.customDate) {
      toast('結束日期比起始早，沒有套用'); render(); return;
    }
    state.settings.importRange = normalizeImportRange({ ...cur, endDate: rangeEnd.value });
    await saveState(); toast(`匯入範圍：${rangeStartLabel()}`); render();
  };
  document.querySelectorAll('[data-language]').forEach(b => b.onclick = async () => {
    state.settings.language = b.dataset.language;
    await saveState(); applyI18n(currentLang(state.settings)); render();
  });
  document.querySelectorAll('[data-region]').forEach(b => b.onclick = async () => {
    state.settings.region = b.dataset.region;
    await saveState(); toast('地區學制已更新'); render();
  });
  $('#setDupCleanup').onclick = duplicateCleanup;
  $('#setImportPdf').onclick = () => $('#pdfInput').click();
  const clearPdfBtn = $('#clearPdfModuleBtn');
  if (clearPdfBtn) clearPdfBtn.onclick = async () => {
    await clearPdfModuleCache();
    toast('PDF 模組快取已清除，下次開啟 PDF 會重新下載');
    render();
  };
  $('#setOneClick').onclick = oneClickImport;
  $('#aliasAddBtn').onclick = async () => {
    const source = $('#aliasSource').value, target = $('#aliasTarget').value;
    if (await setAlias(source, target)) render();
  };
  document.querySelectorAll('[data-alias-remove]').forEach(b => b.onclick = async () => {
    const source = b.dataset.aliasRemove;
    if (!await confirmModal('移除別名',
      `移除「${esc(source)}」的合併設定？之後匯入會重新建立獨立科目；已合併過去的照片不會自動搬回。`, '移除')) return;
    delete state.aliases[source];
    await saveState(); toast('別名已移除'); render();
  });
  $('#setSemesterManage').onclick = semesterManageModal;
  $('#setImportSchedule').onclick = scheduleImportMenu;
  $('#setDemo').onclick = loadDemo;
  $('#setExportCsv').onclick = () => download('timetable.csv', scheduleToCsv(state.slots, subjectsMap()), 'text/csv');
  document.querySelectorAll('input[name=quality]').forEach(r => r.onchange = async () => {
    state.settings.quality = r.value; await saveState(); toast('照片保存方式已更新');
  });
  const convertBtn = $('#setConvertRef');
  if (convertBtn) {
    const targets = photos.filter(p => !isPdfItem(p) && p.blob && p.mediaId != null);
    const bytes = targets.reduce((n, p) => n + (p.blob?.size || 0), 0);
    const hint = $('#convertRefHint');
    if (hint) hint.textContent = targets.length
      ? `目前有 ${targets.length} 張可轉，約釋放 ${fmtBytes(bytes)}。轉換前會逐張確認相簿原圖還在，找不到的保留複本不動。`
      : '目前沒有可轉的照片（都已是引用模式，或沒有相簿編號）。';
    convertBtn.disabled = !targets.length;
    convertBtn.onclick = async () => {
      if (!confirm(`把 ${targets.length} 張照片轉成引用模式？App 內複本會刪除，原圖留在相簿。相簿原圖之後被刪，課匣裡就打不開。建議先做一次完整備份。`)) return;
      convertBtn.disabled = true;
      let done = 0, kept = 0, freed = 0;
      for (const p of targets) {
        try {
          const res = await fetch(mediaUrl(p));
          if (!res.ok) throw new Error('missing');
          await res.blob();
          freed += p.blob?.size || 0;
          p.mime = p.blob?.type || p.mime || 'image/jpeg';
          p.size = p.size ?? p.blob?.size ?? 0;
          p.blob = null;
          await db.photoPut(p);
          urlCache.delete(p.id);
          done++;
        } catch { kept++; }
        if (hint) hint.textContent = `轉換中… ${done + kept} / ${targets.length}`;
      }
      toast(`轉換完成：${done} 張改引用，釋放約 ${fmtBytes(freed)}${kept ? `，${kept} 張相簿找不到原圖保留複本` : ''}`);
      render();
    };
  }
  (async () => {
    const el = $('#persistStatus'), hint = $('#persistHint');
    if (!el) return;
    if (isAndroidApp()) {
      el.textContent = '已受保護（App 私有儲存）';
      if (hint) { hint.hidden = false;
        hint.textContent = '資料存在 App 私有空間；解除安裝或清除 App 資料仍會刪除，請定期完整備份。'; }
      return;
    }
    if (!persistState) persistState = await db.requestPersistentStorage();
    if (!document.body.contains(el)) return;
    if (!persistState.supported) {
      el.textContent = '此環境不支援';
      if (hint) { hint.hidden = false;
        hint.textContent = '空間不足時資料可能被系統回收，請定期做完整備份。'; }
    } else if (persistState.persisted) {
      el.textContent = '已受保護';
      if (hint) { hint.hidden = false;
        hint.textContent = '系統不會在空間壓力下自動回收本 App 的資料；但清除網站資料仍會刪除，請定期完整備份。'; }
    } else {
      el.textContent = '未受保護';
      if (hint) { hint.hidden = false;
        hint.textContent = '尚未取得持久儲存保護，空間不足時資料可能被系統回收。把本頁加入主畫面、或改用 Android APK，較不易被回收；也請定期做完整備份。'; }
    }
  })();
  db.storageEstimate().then(est => {
    const el = $('#storageUsage'); if (!el) return;
    if (!est || !est.quota) { el.textContent = '無法估計'; return; }
    const mb = n => (n / 1048576).toFixed(1);
    el.textContent = `已用約 ${mb(est.usage || 0)} MB`;
  });
  const reminderToggle = $('#reminderEnabled');
  if (reminderToggle) reminderToggle.onchange = async e => {
    state.settings.reminderEnabled = e.target.checked;
    await saveState();
    if (hasNativeReminder()) {
      syncNativeReminder(e.target.checked); // 開啟時才請求通知權限
      toast(e.target.checked ? '每日提醒已開啟' : '每日提醒已關閉');
      render();
    } else {
      toast(e.target.checked ? '每日提醒已開啟' : '每日提醒已關閉');
    }
  };
  $('#reminderTime').onchange = async e => {
    if (!e.target.value) return;
    state.settings.reminderTime = e.target.value;
    await saveState();
    syncNativeReminder(false);
    toast(`提醒時間已儲存：每天 ${e.target.value}`);
    if (hasNativeReminder()) render();
  };
  const reminderTestBtn = $('#reminderTestBtn');
  if (reminderTestBtn) reminderTestBtn.onclick = () => {
    syncNativeReminder(false);
    const r = AndroidBridge.testNotification();
    toast(r === 'sent' ? '測試通知已發送，看通知欄' : '請先允許通知權限');
  };
  const reminderPermBtn = $('#reminderPermBtn');
  if (reminderPermBtn) reminderPermBtn.onclick = () => syncNativeReminder(true);
  const reminderExactBtn = $('#reminderExactBtn');
  if (reminderExactBtn) reminderExactBtn.onclick = () => AndroidBridge.openExactAlarmSettings();
  const notifyPermBtn = $('#notifyPermBtn');
  if (notifyPermBtn) notifyPermBtn.onclick = async () => {
    if (!('Notification' in window)) return toast('此裝置不支援通知，請改用 .ics 行事曆提醒');
    const perm = await Notification.requestPermission();
    toast(perm === 'granted' ? '通知已開啟（頁面開著時有效）' : '通知未開啟，可改用 .ics 行事曆提醒');
  };
  const icsBtn = $('#icsBtn');
  if (icsBtn) icsBtn.onclick = exportReminderIcs;
  $('#backupReminderToggle').onchange = async e => {
    state.settings.backupReminderEnabled = e.target.checked;
    await saveState();
    toast(e.target.checked ? '備份提醒已開啟' : '備份提醒已關閉（仍建議定期備份）');
  };
  $('#backupExportBtn').onclick = exportBackupFlow;
  $('#backupRestoreBtn').onclick = () => $('#backupInput').click();
  $('#exportConfigBtn').onclick = () => {
    syncSemesterMirrors();
    download('kexia-config.json', JSON.stringify(buildConfigExport(state), null, 2), 'application/json');
  };
  $('#importConfigBtn').onclick = () => $('#configInput').click();
  $('#clearOcrBtn').onclick = async () => {
    const n = await clearOcrCache();
    toast(n ? `已清除 ${n} 份 OCR 快取` : '目前沒有 OCR 快取');
  };
  $('#clearAllBtn').onclick = async () => {
    if (!await confirmModal('清空全部資料', '科目、課表、照片副本、簽到紀錄都會刪除，<strong>無法復原</strong>。確定嗎？', '全部清空')) return;
    await db.clearAllData();
    photos = []; urlCache.clear();
    state = { semesters: [{ id: 'semester-1', name: '本學期', subjects: [], slots: [], importedMediaIds: [], exceptions: [] }],
      currentSemesterId: 'semester-1', subjects: [], slots: [], importedMediaIds: [],
      checkins: [], aliases: {}, settings: { buffer: 10, quality: 'original', reminderTime: '20:00', reminderEnabled: false, onboarded: true, lastNotified: '', onlyClassTimeManual: false, importRange: { mode: 'semester', customDate: '' }, backupReminderEnabled: true, lastBackupAt: null, lastBackupItemCount: 0, backupReminderSnoozedUntil: null, transferNoticeDismissed: true } };
    loadSemesterMirrors();
    await saveState(); toast('已清空'); navigate('home');
  };
}
function download(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function downloadBlob(filename, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  return true; // Android 版由 build.sh 換成橋接寫入，回傳是否真的存好
}
function fmtBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}
function exportReminderIcs() {
  const [h, m] = (state.settings.reminderTime || '20:00').split(':');
  const now = new Date();
  const dt = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}T${h}${m}00`;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//kexia//ZH', 'BEGIN:VEVENT',
    `UID:${uid()}@kexia`, `DTSTART:${dt}`, 'RRULE:FREQ=DAILY',
    'SUMMARY:課匣：每日簽到＋匯入今天的課堂照片', 'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY',
    'DESCRIPTION:打開課匣簽到，匯入今天拍的黑板/PPT 照片', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  download('daily-checkin-reminder.ics', ics, 'text/calendar');
  toast('已匯出 .ics，請用手機行事曆開啟加入');
}

// 新增 / 編輯科目
function subjectModal(existing = null) {
  let color = existing?.color || COLORS[state.subjects.length % COLORS.length];
  let emoji = existing?.emoji || '📘';
  const { root, close } = openModal(`<h2>${existing ? '編輯' : '新增'}科目相簿</h2>
    <div class="field"><label>科目名稱</label><input id="subjName" value="${esc(existing?.name || '')}" placeholder="例如：基本電學"></div>
    <div class="field"><label>教室／老師備註（選填，只存在本機）</label><input id="subjNote" value="${esc(existing?.note || '')}" placeholder="例如：電機館 2F"></div>
    <div class="field"><label>圖示</label><div class="colorpick" id="emojiPick">
      ${EMOJIS.map(e => `<button type="button" data-emoji="${e}" class="${e === emoji ? 'sel' : ''}" style="background:var(--surface2);font-size:1.1rem">${e}</button>`).join('')}</div></div>
    <div class="field"><label>主題色</label><div class="colorpick" id="colorPick">
      ${COLORS.map(c => `<button type="button" data-color="${c}" class="${c === color ? 'sel' : ''}" style="background:${c}" aria-label="顏色 ${c}"></button>`).join('')}</div></div>
    <div class="actions">
      ${existing ? '<button class="btn danger" data-act="delete">刪除科目</button>' : ''}
      <button class="btn" data-act="cancel">取消</button>
      <button class="btn primary" data-act="save">儲存</button></div>`);
  root.querySelectorAll('[data-emoji]').forEach(b => b.onclick = () => {
    emoji = b.dataset.emoji;
    root.querySelectorAll('[data-emoji]').forEach(x => x.classList.toggle('sel', x === b));
  });
  root.querySelectorAll('[data-color]').forEach(b => b.onclick = () => {
    color = b.dataset.color;
    root.querySelectorAll('[data-color]').forEach(x => x.classList.toggle('sel', x === b));
  });
  root.querySelector('[data-act=cancel]').onclick = close;
  const del = root.querySelector('[data-act=delete]');
  if (del) del.onclick = () => {
    const subjectPhotos = semPhotos().filter(p => p.subjectIds.includes(existing.id));
    const { root: r, close: c } = openModal(`<h2>刪除科目「${esc(existing.name)}」</h2>
      <p>這個科目目前有 ${subjectPhotos.length} 張照片。要怎麼處理？課表時段會移除此科。</p>
      <div class="field"><button class="btn" id="delKeepPhotos" style="width:100%">
        只刪科目，照片移入未分類（雙標籤照片保留另一科）</button></div>
      <div class="field"><button class="btn danger" id="delWithPhotos" style="width:100%">
        連同 ${subjectPhotos.length} 張照片副本一併刪除（不動相簿原圖）</button></div>
      <div class="actions"><button class="btn" data-act="cancel">取消</button></div>`);
    r.querySelector('[data-act=cancel]').onclick = c;
    const doDelete = async (withPhotos) => {
      if (withPhotos && !await confirmModal('刪除科目與照片',
        `確定刪除「${esc(existing.name)}」和它的 ${subjectPhotos.length} 張照片副本？無法復原（相簿原圖不受影響）。`,
        `刪除 ${subjectPhotos.length} 張`)) return;
      state.subjects = state.subjects.filter(s => s.id !== existing.id);
      for (const [s, t] of Object.entries(state.aliases || {})) {
        if (s === existing.name || t === existing.name) delete state.aliases[s];
      }
      state.slots = state.slots.map(s => ({ ...s, subjectIds: s.subjectIds.filter(id => id !== existing.id) }))
        .filter(s => s.subjectIds.length);
      state.exceptions = (state.exceptions || []).map(ex => ({
        ...ex, slots: ex.slots.map(s => ({ ...s, subjectIds: s.subjectIds.filter(id => id !== existing.id) }))
          .filter(s => s.subjectIds.length),
      }));
      for (const p of subjectPhotos) {
        if (withPhotos) { await deletePhoto(p.id); continue; }
        p.subjectIds = p.subjectIds.filter(id => id !== existing.id);
        if (p.primarySubjectId === existing.id) p.primarySubjectId = p.subjectIds[0] || null;
        await db.photoPut(p);
      }
      await saveState(); c(); close();
      toast(withPhotos ? `科目與 ${subjectPhotos.length} 張照片副本已刪除` : '科目已刪除，照片已移入未分類');
      navigate('home');
    };
    r.querySelector('#delKeepPhotos').onclick = () => doDelete(false);
    r.querySelector('#delWithPhotos').onclick = () => doDelete(true);
  };
  root.querySelector('[data-act=save]').onclick = async () => {
    const name = root.querySelector('#subjName').value.trim();
    if (!name) return toast('請輸入科目名稱');
    const note = root.querySelector('#subjNote').value.trim();
    if (existing) {
      if (existing.name !== name) {
        const next = {};
        for (const [s, t] of Object.entries(state.aliases || {})) {
          next[s === existing.name ? name : s] = t === existing.name ? name : t;
        }
        state.aliases = next;
      }
      Object.assign(existing, { name, note, emoji, color });
    }
    else state.subjects.push({ id: uid(), name, note, emoji, color });
    await saveState(); close(); toast('科目已儲存'); render();
  };
}

// 課表匯入
function ensureSubject(name) {
  name = resolveAliasName(name, state.aliases);
  let s = state.subjects.find(x => x.name === name);
  if (!s) {
    s = { id: uid(), name, note: '', emoji: EMOJIS[state.subjects.length % EMOJIS.length],
          color: COLORS[state.subjects.length % COLORS.length] };
    state.subjects.push(s);
  }
  return s;
}
async function applyScheduleEntries(entries, mode) {
  if (mode === 'replace') state.slots = [];
  let added = 0;
  for (const e of entries) {
    const pairs = [...new Map(e.subjectNames.map(n => {
      const subject = ensureSubject(n); // 別名來源會解析到目標科目
      return [subject.id, { id: subject.id, src: n }];
    })).values()];
    const subjectIds = pairs.map(p => p.id);
    const primaryName = resolveAliasName(e.primaryName, state.aliases);
    const primary = pairs.find(p => subjectById(p.id)?.name === primaryName)?.id || subjectIds[0];
    const dup = state.slots.some(s => s.weekday === e.weekday && s.start === e.start && s.end === e.end
      && s.subjectIds.join() === subjectIds.join());
    if (!dup) {
      state.slots.push({
        id: uid(), weekday: e.weekday, start: e.start, end: e.end, subjectIds,
        primarySubjectId: primary, sourceNames: pairs.map(p => p.src),
      });
      added++;
    }
  }
  await saveState();
  return added;
}

function scheduleImportMenu() {
  const { root, close } = openModal(`<h2>匯入課表</h2>
    <p class="muted">匯入後照片會依課表自動分類。課表只存在這台裝置。</p>
    <div class="field"><button class="btn primary" id="impImage" style="width:100%">從課表圖片匯入（OCR 辨識）</button></div>
    <div class="field"><button class="btn" id="impFile" style="width:100%">從 CSV／JSON 檔案匯入</button></div>
    <div class="field"><button class="btn" id="impManual" style="width:100%">手動填課表</button></div>
    <p class="muted small">CSV 格式：weekday,start,end,subject,subject2,primary（weekday 1=週一）</p>
    <div class="actions"><button class="btn" data-act="cancel">取消</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('#impManual').onclick = () => { close(); scheduleConfirmGrid(null, '手動填課表'); };
  root.querySelector('#impFile').onclick = () => { close(); $('#scheduleFileInput').click(); };
  root.querySelector('#impImage').onclick = () => { close(); ocrExplainModal(); };
}

function ocrExplainModal() {
  const { root, close } = openModal(`<h2>圖片辨識課表：先看說明</h2>
    <ul>
      <li><strong>第一次使用需要連網</strong>，下載 OCR 辨識引擎與語言模型（語言模型約 4.6 MB，加上引擎共數 MB）。</li>
      <li>你的課表圖片<strong>不會上傳</strong>，辨識完全在這台裝置上進行。</li>
      <li>下載完成後，之後辨識<strong>可以離線</strong>使用。</li>
      <li>手機效能較弱或空間不足時，辨識可能較慢；模型快取之後可在「設定」清除省空間。</li>
      <li>辨識結果會先跳出<strong>確認畫面</strong>讓你逐格核對修正，不會直接匯入。</li>
    </ul>
    <p class="muted small">不想連網的話，可改用 CSV／JSON 匯入或手動填課表。</p>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">了解，選擇課表圖片</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = () => { close(); $('#scheduleImageInput').click(); };
}

/** 選好圖片後全自動：偵測課表四邊形 -> 透視拉正 -> OCR -> 整週表格確認。不用手動裁切。 */
async function handleScheduleImage(file) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) {
    scheduleConfirmGrid(null, '手動填課表', {
      imageUrl: URL.createObjectURL(file),
      notice: '這張圖片讀取失敗。已改為手動填寫，節次時間已預填，照著課表圖填科目即可。',
    });
    return;
  }
  const imageUrl = URL.createObjectURL(file);
  const runWithCorners = async corners => {
    const canvas = warpToCanvas(bmp, corners);
    await recognizeSchedule(canvas, imageUrl, {
      onAdjust: async () => {
        const adjusted = await cropScheduleImage(file, bmp, corners);
        if (adjusted) await runWithCorners(adjusted.corners);
      },
    });
  };
  // 自動偵測（在拉正/辨識的進度畫面之前先算，通常 1 秒內）
  const src = bitmapToCanvas(bmp, 1600);
  const sctx = src.getContext('2d', { willReadFrequently: true });
  const det = autoDetectTable(sctx.getImageData(0, 0, src.width, src.height));
  const scale = bmp.width / src.width;
  const corners = det.corners.map(([x, y]) => [x * scale / bmp.width, y * scale / bmp.height]);
  await runWithCorners(corners);
}

/** ImageBitmap -> canvas（寬度上限 maxW） */
function bitmapToCanvas(bmp, maxW) {
  const scale = Math.min(1, maxW / bmp.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** 依四角（比例座標）透視拉正成矩形 canvas；輸出寬至少 1600px 確保每格像素足夠 */
function warpToCanvas(bmp, corners) {
  const W = bmp.width, H = bmp.height;
  const srcScale = Math.min(1, 3200 / W);
  const src = document.createElement('canvas');
  src.width = Math.round(W * srcScale); src.height = Math.round(H * srcScale);
  const sctx = src.getContext('2d', { willReadFrequently: true });
  sctx.drawImage(bmp, 0, 0, src.width, src.height);
  const px = corners.map(([x, y]) => [x * src.width, y * src.height]);
  const edge = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const outW = Math.round(Math.min(2600, Math.max(1600, edge(px[0], px[1]), edge(px[3], px[2]))));
  const outH = Math.round(Math.min(3400, Math.max(1000,
    outW * Math.max(edge(px[0], px[3]), edge(px[1], px[2])) / Math.max(edge(px[0], px[1]), edge(px[3], px[2]), 1))));
  const warped = warpPerspective(sctx.getImageData(0, 0, src.width, src.height), px, outW, outH);
  const canvas = document.createElement('canvas');
  canvas.width = outW; canvas.height = outH;
  canvas.getContext('2d').putImageData(new ImageData(warped.data, outW, outH), 0, 0);
  return canvas;
}

/**
 * 手動調整四角（備援）：只有使用者在確認畫面點「辨識範圍不對？手動調整」才會出現。
 * initialCorners 為自動偵測結果（比例座標）。回傳 {corners} 或 null（取消）。
 */
function cropScheduleImage(file, bmp, initialCorners = null) {
  return new Promise(resolve => {
    const W = bmp.width, H = bmp.height;
    // 預設四角（比例座標 0~1，左上/右上/右下/左下）：先試偵測格線推估表格範圍
    let corners = initialCorners ? initialCorners.map(p => [...p])
      : [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]];
    try {
      if (initialCorners) throw new Error('skip auto estimate');
      const scale = Math.min(1, 900 / W);
      const c = document.createElement('canvas');
      c.width = Math.round(W * scale); c.height = Math.round(H * scale);
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      const grid = detectGrid(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height, true);
      if (grid) {
        const colW = grid.cols[1] - grid.cols[0];
        const x0 = Math.max(0, (grid.cols[0] - colW * 1.05) / c.width);
        const x1 = Math.min(1, (grid.cols[6] + colW * 0.15) / c.width);
        const y0 = Math.max(0, grid.rows[0][0] / c.height - 0.14);
        const y1 = Math.min(1, grid.rows[7][1] / c.height + 0.02);
        corners = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      } else if (H / W > 1.6) {
        corners = [[0.02, 0.05], [0.98, 0.05], [0.98, 0.7], [0.02, 0.7]];
      }
    } catch { /* 偵測失敗就用預設四角 */ }
    const defaultCorners = corners.map(p => [...p]);
    const url = URL.createObjectURL(file);
    const { root, close } = openModal(`<h2>手動調整辨識範圍</h2>
      <p class="small notice-box">拖曳四個圓點，對準<strong>課表表格的四個角</strong>（去掉手機狀態列與下方彙總表）。照片斜著拍也沒關係，會自動拉正成矩形再辨識。</p>
      <div class="crop-wrap" id="cropWrap" style="aspect-ratio:${W}/${H};width:min(100%, calc(54dvh * ${W} / ${H}))">
        <img src="${url}" alt="你選擇的課表圖片" draggable="false">
        <svg class="crop-svg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polygon id="cropPoly" points=""></polygon>
        </svg>
        ${['左上', '右上', '右下', '左下'].map((label, i) =>
          `<button class="crop-handle" data-corner="${i}" aria-label="${label}角，拖曳調整"></button>`).join('')}
      </div>
      <div class="actions"><button class="btn" data-act="cancel">取消</button>
      <button class="btn" data-act="reset">重設四角</button>
      <button class="btn" data-act="full">整張辨識</button>
      <button class="btn primary" data-act="ok">拉正並辨識</button></div>`, { wide: true });
    const wrap = root.querySelector('#cropWrap');
    const poly = root.querySelector('#cropPoly');
    const handles = [...root.querySelectorAll('.crop-handle')];
    const render = () => {
      poly.setAttribute('points', corners.map(([x, y]) => `${x * 100},${y * 100}`).join(' '));
      handles.forEach((h, i) => {
        h.style.left = `${corners[i][0] * 100}%`;
        h.style.top = `${corners[i][1] * 100}%`;
      });
    };
    render();
    handles.forEach((handle, i) => {
      handle.addEventListener('pointerdown', e => {
        e.preventDefault();
        handle.setPointerCapture(e.pointerId);
        const move = ev => {
          const r = wrap.getBoundingClientRect();
          corners[i] = [
            Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)),
            Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)),
          ];
          render();
        };
        const up = () => {
          handle.removeEventListener('pointermove', move);
          handle.removeEventListener('pointerup', up);
          handle.removeEventListener('pointercancel', up);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', up);
        handle.addEventListener('pointercancel', up);
      });
    });
    const finish = pts => {
      close();
      URL.revokeObjectURL(url);
      resolve(pts ? { corners: pts } : null);
    };
    root.querySelector('[data-act=cancel]').onclick = () => finish(null);
    root.querySelector('[data-act=reset]').onclick = () => {
      corners = defaultCorners.map(p => [...p]); render();
    };
    root.querySelector('[data-act=full]').onclick = () =>
      finish([[0, 0], [1, 0], [1, 1], [0, 1]]);
    root.querySelector('[data-act=ok]').onclick = () => finish(corners);
  });
}

/** 對拉正後的課表圖做 OCR：偵測到格線就逐格辨識，否則整圖辨識後對應格子。 */
async function recognizeSchedule(canvas, imageUrl, { onAdjust = null } = {}) {
  const { root, close } = openModal(`<h2>正在辨識課表…</h2>
    <p class="muted">在本機辨識中，圖片沒有上傳。手機較慢時請稍等。</p>
    <div class="progress"><i id="ocrBar" style="width:5%"></i></div>
    <p class="small" id="ocrStatus">載入辨識引擎…</p>`);
  const bar = root.querySelector('#ocrBar'), status = root.querySelector('#ocrStatus');
  let worker = null;
  try {
    worker = await createOcrWorker();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    let grid = detectGrid(img.data, canvas.width, canvas.height, true);
    if (!grid) {
      // 對比拉伸後再偵測一次（照片偏灰/黃底時格線容易被門檻吃掉）
      const stretched = new Uint8ClampedArray(img.data);
      for (let i = 0; i < stretched.length; i += 4) {
        for (let c = 0; c < 3; c++) {
          stretched[i + c] = Math.max(0, Math.min(255, (stretched[i + c] - 110) * 2.2));
        }
      }
      grid = detectGrid(stretched, canvas.width, canvas.height, true);
    }
    let cells, method;
    if (grid) {
      method = '表格格線逐格辨識';
      cells = new Map();
      const jobs = [];
      for (let wd = 1; wd <= 6; wd++) {
        for (let p = 1; p <= 8; p++) jobs.push([wd, p]);
      }
      let done = 0;
      for (const [wd, p] of jobs) {
        const insetX = Math.max(2, (grid.cols[wd] - grid.cols[wd - 1]) * 0.015);
        const insetY = Math.max(2, (grid.rows[p - 1][1] - grid.rows[p - 1][0]) * 0.02);
        const x0 = grid.cols[wd - 1] + insetX, x1 = grid.cols[wd] - insetX;
        const [y0, y1] = [grid.rows[p - 1][0] + insetY, grid.rows[p - 1][1] - insetY];
        const makeCellCanvas = (scale, binarize = false) => {
          const pad = 24;
          const cellCanvas = document.createElement('canvas');
          cellCanvas.width = Math.round((x1 - x0) * scale) + pad * 2;
          cellCanvas.height = Math.round((y1 - y0) * scale) + pad * 2;
          const cctx = cellCanvas.getContext('2d', { willReadFrequently: binarize });
          cctx.fillStyle = '#fff'; cctx.fillRect(0, 0, cellCanvas.width, cellCanvas.height);
          cctx.imageSmoothingEnabled = true;
          cctx.drawImage(canvas, x0, y0, x1 - x0, y1 - y0, pad, pad, (x1 - x0) * scale, (y1 - y0) * scale);
          if (binarize) {
            const id = cctx.getImageData(0, 0, cellCanvas.width, cellCanvas.height);
            for (let i = 0; i < id.data.length; i += 4) {
              const v = (id.data[i] + id.data[i + 1] + id.data[i + 2]) / 3;
              const bw = v < 165 ? 0 : 255;
              id.data[i] = id.data[i + 1] = id.data[i + 2] = bw;
            }
            cctx.putImageData(id, 0, 0);
          }
          return cellCanvas;
        };
        const cellCanvas = makeCellCanvas(Math.min(4, Math.max(2, 360 / Math.max(1, x1 - x0))));
        // 空格（幾乎沒有墨跡）直接跳過，省時間也不會辨識出亂碼
        const data = cellCanvas.getContext('2d', { willReadFrequently: true })
          .getImageData(24, 24, cellCanvas.width - 48, cellCanvas.height - 48).data;
        let dark = 0;
        for (let i = 0; i < data.length; i += 16) {
          if ((data[i] + data[i + 1] + data[i + 2]) / 3 < 170) dark++;
        }
        done++;
        bar.style.width = `${Math.round(done / jobs.length * 100)}%`;
        status.textContent = `辨識中 ${done}/${jobs.length} 格`;
        if (dark / (data.length / 16) < 0.0012) continue; // 幾乎全空才跳過，細筆畫不誤跳
        const ocrCell = async (img, psm = '6') => {
          await worker.setParameters({ tessedit_pageseg_mode: psm });
          const words = await recognizeWords(worker, img);
          const raw = words.map(w => w.text).join('');
          const confidence = words.length
            ? Math.round(words.reduce((s, w) => s + w.confidence, 0) / words.length) : 0;
          return { raw, confidence, ...cleanCellText(raw, confidence) };
        };
        const score = r => r.subjects.length * 10 + (r.uncertain ? 0 : 3) + r.confidence / 100;
        let result = await ocrCell(cellCanvas);
        // 沒辨識出科目或不確定：依序換倍率、二值化、PSM 重辨，取最佳結果，盡量不留空
        const retries = [
          () => ocrCell(makeCellCanvas(3)),
          () => ocrCell(makeCellCanvas(3, true)),
          () => ocrCell(makeCellCanvas(2), '11'),
        ];
        for (const retryFn of retries) {
          if (result.subjects.length && !result.uncertain) break;
          const retry = await retryFn();
          if (score(retry) > score(result)) result = retry;
        }
        await worker.setParameters({ tessedit_pageseg_mode: '6' });
        const { raw, confidence, subjects, uncertain } = result;
        cells.set(`${wd}-${p}`, {
          text: subjects[0] || '', text2: subjects[1] || '', confidence, raw, uncertain,
        });
      }
    } else {
      method = '整圖辨識（未偵測到表格格線）';
      status.textContent = '辨識中…';
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      const words = await recognizeWords(worker, blob);
      let cal = [...parseCalendarSchedule(words), ...parseUniversitySchedule(words)];
      if (cal.length < 3) cal = parseAnySchedule(words);
      if (cal.length >= 3) {
        method = '行事曆式課表辨識';
        cells = new Map();
        const periods = periodsForRegion(state.settings.region);
        for (const c of cal) {
          let pi = 0, best = 1e9;
          periods.forEach((p, i) => {
            const d = Math.abs(timeToMinutes(p.start) - timeToMinutes(c.start));
            if (d < best) { best = d; pi = i; }
          });
          const key = `${c.weekday}-${pi + 1}`;
          if (!cells.has(key)) cells.set(key, { text: c.name, text2: '', confidence: 80, raw: `${c.start}-${c.end}`, uncertain: true });
        }
      } else {
        ({ cells } = mapWordsToCells(words, canvas.width, canvas.height));
      }
    }
    close();
    const filled = [...cells.values()].filter(c => c.text).length;
    const unsure = [...cells.values()].filter(c => c.uncertain && c.text).length;
    const blank = 48 - filled;
    scheduleConfirmGrid(cells, '確認辨識結果', {
      imageUrl, onAdjust,
      notice: `辨識方式：${method}；預填 ${filled} 格、標黃待核對 ${unsure} 格、空白 ${blank} 格（週六與沒課時段本來就空）。點任一格可修正；黃格是猜的，請照原圖核對。`,
    });
  } catch (err) {
    close();
    scheduleConfirmGrid(null, '手動填課表', {
      imageUrl, onAdjust,
      notice: `圖片辨識失敗（${esc(err.message || err)}）。已改為手動填寫，節次時間已預填，照著課表圖填科目即可。`,
    });
  } finally {
    if (worker) await worker.terminate().catch(() => {});
  }
}

/**
 * 課表確認畫面：整週表格總覽（週一~週六 × 第1~8節），一眼看完整張課表。
 * 點任一格跳編輯面板（科目/第二科目/主要/時間/原始辨識）。
 * cells 為 OCR 預填 Map（值含 text/text2/confidence/raw/uncertain）或 null（手動填）。
 */
function scheduleConfirmGrid(cells, title, { imageUrl = null, notice = '', onAdjust = null } = {}) {
  const data = {}; // `${wd}-${p}` -> {s1, s2, primary, confidence, raw, uncertain, edited}
  for (let wd = 1; wd <= 6; wd++) {
    for (let p = 1; p <= 8; p++) {
      const c = cells?.get(`${wd}-${p}`);
      data[`${wd}-${p}`] = {
        s1: c?.text || '', s2: c?.text2 || '', primary: 1,
        confidence: c?.confidence ?? null, raw: c?.raw || '',
        uncertain: cells ? (c ? !!c.uncertain : false) : false,
        edited: false,
      };
    }
  }
  const times = periodsForRegion(state.settings.region).map(p => ({ period: p.period, start: p.start, end: p.end }));

  const { root, close } = openModal(`
    <div class="confirm-head">
      <h2>${esc(title)}</h2>
      ${notice ? `<p class="small notice-box">${notice}</p>` : ''}
      ${imageUrl ? `<details class="orig-wrap"><summary>看原圖核對（點開，可放大捲動）</summary>
        <div class="orig-scroll"><img class="orig" src="${imageUrl}" alt="你上傳的課表圖片"></div>
        <p class="muted small">原圖只顯示在這裡核對，不會上傳或存進 App。</p></details>` : ''}
      <p class="small muted" id="confirmSummary"></p>
      ${onAdjust ? '<p class="small"><button class="link-btn" id="adjustRangeBtn">辨識範圍不對？手動調整</button></p>' : ''}
    </div>
    <div class="confirm-body">
      <div class="confirm-tablewrap"><table class="confirm-table" id="confirmTable" aria-label="整週課表確認表"></table></div>
      <p class="small muted confirm-legend">點任一格編輯。黃底＝辨識猜的，請核對；虛線＋＝這格沒辨識到，點下去補填。</p>
    </div>
    <div class="cell-sheet-back" id="cellSheetBack" hidden>
      <div class="cell-sheet" role="dialog" aria-label="編輯這一格">
        <h3 id="sheetTitle"></h3>
        <p class="small muted" id="sheetMeta"></p>
        <div class="field"><label>科目</label>
          <input id="sheetS1" placeholder="科目（沒課就留空）"></div>
        <div class="field"><label>第二科目（同格兩科才填）</label>
          <input id="sheetS2" placeholder="選填"></div>
        <div class="field" id="sheetPrimaryRow"><label>主要科目</label>
          <select id="sheetPrimary">
            <option value="1">第一科</option><option value="2">第二科</option>
          </select></div>
        <div class="sheet-times">
          <div class="field"><label>開始</label><input type="time" id="sheetStart"></div>
          <div class="field"><label>結束</label><input type="time" id="sheetEnd"></div>
        </div>
        <div class="actions">
          <button class="btn danger" id="sheetClear">清空此格</button>
          <button class="btn" id="sheetCancel">取消</button>
          <button class="btn primary" id="sheetOk">完成</button>
        </div>
      </div>
    </div>
    <div class="confirm-foot">
      <div class="imp-modes" role="radiogroup" aria-label="匯入方式">
        <label><input type="radio" name="impMode" value="replace" checked> 取代現有課表</label>
        <label><input type="radio" name="impMode" value="merge"> 合併到現有課表</label>
      </div>
      <div class="actions">
        <button class="btn" data-act="cancel">取消</button>
        <button class="btn primary" data-act="ok">確認無誤，匯入課表</button>
      </div>
    </div>`, { wide: true, cls: 'confirm-modal' });

  const tableEl = root.querySelector('#confirmTable');
  const summaryEl = root.querySelector('#confirmSummary');
  const sheetBack = root.querySelector('#cellSheetBack');

  const renderSummary = () => {
    let filled = 0, unsure = 0;
    for (const d of Object.values(data)) {
      if (d.s1.trim() || d.s2.trim()) filled++;
      if (d.uncertain && (d.s1.trim() || d.s2.trim())) unsure++;
    }
    summaryEl.textContent = `已填 ${filled} 格${unsure ? `，${unsure} 格標黃待核對` : ''}`;
  };
  const renderTable = () => {
    const head = `<tr><th class="ct-period">節次</th>${
      WEEKDAY_NAMES.slice(0, 6).map(n => `<th>${n.replace('週', '週')}</th>`).join('')}</tr>`;
    const rows = times.map(t => {
      const cellsHtml = [1, 2, 3, 4, 5, 6].map(wd => {
        const d = data[`${wd}-${t.period}`];
        const names = [d.s1.trim(), d.s2.trim()].filter(Boolean);
        // OCR 模式下週一~週五的空格標示待補（週六本來多半沒課，不標）
        const missing = cells && !names.length && wd <= 5 && !d.edited;
        const cls = ['ct-cell', d.uncertain && names.length ? 'uncertain' : '', missing ? 'missing' : '']
          .filter(Boolean).join(' ');
        const inner = names.length
          ? names.map((n, i) => `<span class="ct-name${names.length > 1 && d.primary === i + 1 ? ' primary' : ''}">${esc(n)}</span>`).join('')
          : (missing ? '<span class="ct-plus" aria-hidden="true">＋</span>' : '');
        return `<td class="${cls}" data-cell="${wd}-${t.period}" tabindex="0" role="button"
          aria-label="${WEEKDAY_NAMES[wd - 1]}第${t.period}節${names.length ? '：' + esc(names.join('／')) : '：空白'}，點一下編輯">${inner}</td>`;
      }).join('');
      return `<tr><th class="ct-period">第${t.period}節<span>${t.start}</span></th>${cellsHtml}</tr>`;
    }).join('');
    tableEl.innerHTML = head + rows;
    tableEl.querySelectorAll('[data-cell]').forEach(td => {
      const [wd, p] = td.dataset.cell.split('-').map(Number);
      td.onclick = () => openSheet(wd, p);
      td.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSheet(wd, p); } };
    });
    renderSummary();
  };

  let sheetTarget = null;
  const openSheet = (wd, p) => {
    sheetTarget = { wd, p };
    const d = data[`${wd}-${p}`], t = times[p - 1];
    root.querySelector('#sheetTitle').textContent = `${WEEKDAY_NAMES[wd - 1]} 第${p}節`;
    const meta = [];
    if (d.confidence != null) meta.push(`辨識信心 ${d.confidence}%`);
    if (d.raw && d.raw !== d.s1) meta.push(`原始辨識：${d.raw.slice(0, 30)}`);
    root.querySelector('#sheetMeta').textContent = meta.join(' · ');
    root.querySelector('#sheetS1').value = d.s1;
    root.querySelector('#sheetS2').value = d.s2;
    root.querySelector('#sheetPrimary').value = String(d.primary);
    root.querySelector('#sheetStart').value = t.start;
    root.querySelector('#sheetEnd').value = t.end;
    const syncPrimary = () => {
      root.querySelector('#sheetPrimaryRow').hidden =
        !(root.querySelector('#sheetS1').value.trim() && root.querySelector('#sheetS2').value.trim());
    };
    root.querySelector('#sheetS1').oninput = syncPrimary;
    root.querySelector('#sheetS2').oninput = syncPrimary;
    syncPrimary();
    sheetBack.hidden = false;
    root.querySelector('#sheetS1').focus();
  };
  const closeSheet = () => { sheetBack.hidden = true; sheetTarget = null; };
  root.querySelector('#sheetCancel').onclick = closeSheet;
  sheetBack.addEventListener('pointerdown', e => { if (e.target === sheetBack) closeSheet(); });
  root.querySelector('#sheetClear').onclick = () => {
    if (!sheetTarget) return;
    const d = data[`${sheetTarget.wd}-${sheetTarget.p}`];
    d.s1 = ''; d.s2 = ''; d.uncertain = false; d.edited = true;
    closeSheet(); renderTable();
  };
  root.querySelector('#sheetOk').onclick = () => {
    if (!sheetTarget) return;
    const { wd, p } = sheetTarget;
    const d = data[`${wd}-${p}`], t = times[p - 1];
    d.s1 = root.querySelector('#sheetS1').value.trim();
    d.s2 = root.querySelector('#sheetS2').value.trim();
    d.primary = Number(root.querySelector('#sheetPrimary').value);
    d.uncertain = false; d.edited = true;
    t.start = root.querySelector('#sheetStart').value || t.start;
    t.end = root.querySelector('#sheetEnd').value || t.end;
    closeSheet(); renderTable();
  };
  renderTable();
  const adjustBtn = root.querySelector('#adjustRangeBtn');
  if (adjustBtn) adjustBtn.onclick = () => { close(); onAdjust(); };

  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const entries = [];
    for (const t of times) {
      for (let wd = 1; wd <= 6; wd++) {
        const d = data[`${wd}-${t.period}`];
        const names = [d.s1.trim(), d.s2.trim()].filter(Boolean);
        if (!names.length) continue;
        entries.push({
          weekday: wd, start: t.start, end: t.end,
          subjectNames: names, primaryName: names[d.primary - 1] || names[0],
        });
      }
    }
    if (!entries.length) return toast('課表是空的，至少填一格科目');
    const mode = root.querySelector('input[name=impMode]:checked').value;
    const added = await applyScheduleEntries(entries, mode);
    close(); toast(`課表匯入完成，共 ${added} 個時段`);
    navigate('timetable');
    await reclassifyUnclassified();
  };
}

async function handleScheduleFile(file) {
  const text = await file.text();
  try {
    if (file.name.toLowerCase().endsWith('.json')) {
      const cfg = parseConfigImport(text);
      if (!await confirmModal('匯入設定檔', `檔案含 ${cfg.semesters.length} 個學期（目前學期 ${cfg.subjects.length} 個科目、${cfg.slots.length} 個時段）。將取代目前學期/科目與課表（照片保留，歸屬不到學期的照片會移入目前學期）。確定嗎？`, '匯入')) return;
      state.semesters = cfg.semesters; state.currentSemesterId = cfg.currentSemesterId;
      state.aliases = cfg.aliases || {};
      loadSemesterMirrors();
      const reassigned = assignLegacyPhotos(photos, state.currentSemesterId, state.semesters.map(x => x.id));
      photos = reassigned.photos;
      for (const changed of reassigned.changed) await db.photoPut(changed);
      if (cfg.settings && Object.keys(cfg.settings).length) {
        state.settings = { ...state.settings, ...cfg.settings,
          importRange: normalizeImportRange(cfg.settings.importRange ?? state.settings.importRange) };
      }
      applyTheme(state.settings.theme, { save: false }); applyAppearance({ save: false }); applyI18n(currentLang(state.settings));
      if (cfg.importedMediaIds?.length) state.importedMediaIds = [...new Set([...(state.importedMediaIds || []), ...cfg.importedMediaIds])]; // 目前學期
      if (cfg.checkins.length) state.checkins = cfg.checkins;
      await saveState(); toast('匯入完成'); render(); return;
    }
    const { entries, errors } = parseScheduleCsv(text);
    if (!entries.length) return toast(`CSV 讀不到課表${errors.length ? '：' + errors[0] : ''}`);
    const modeOk = await confirmModal('匯入課表 CSV',
      `讀到 ${entries.length} 個時段${errors.length ? `，${errors.length} 行有錯誤將跳過` : ''}。<br>按「取代匯入」會清掉現有課表；想合併請先取消，改用手動填課表。`, '取代匯入');
    if (!modeOk) return;
    const added = await applyScheduleEntries(entries, 'replace');
    toast(`課表匯入完成，共 ${added} 個時段`); navigate('timetable');
    await reclassifyUnclassified();
  } catch (err) { toast(`匯入失敗：${err.message || err}`); }
}

// 照片匯入
async function resizeBlob(blob, maxEdge, quality) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  if (scale >= 1 && maxEdge > 400) return blob; // 不需縮小就保留原檔
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise(res => canvas.toBlob(b => res(b || blob), 'image/jpeg', quality));
}
// 內容雜湊 / 去重
async function hashBuffer(buffer, fallbackMeta) {
  try {
    if (crypto?.subtle?.digest) {
      const digest = await crypto.subtle.digest('SHA-256', buffer);
      return 'sha256:' + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* 落到 fallback 指紋 */ }
  return fallbackFingerprint(fallbackMeta.name, fallbackMeta.size, fallbackMeta.lastModified);
}

/** 舊照片補算 hash 並回存；list 預設目前學期，備份/還原傳全部照片。 */
async function ensurePhotoHashes(onProgress = null, list = null) {
  const missing = (list || semPhotos()).filter(p => !p.hash && p.blob);
  for (let i = 0; i < missing.length; i++) {
    const p = missing[i];
    try {
      p.hash = await hashBuffer(await p.blob.arrayBuffer(),
        { name: p.name, size: p.blob.size, lastModified: p.lastModified || p.captureTime });
      await db.photoPut(p);
    } catch { /* 算不出來就跳過，不擋流程 */ }
    if (onProgress) onProgress(i + 1, missing.length);
  }
  return missing.length;
}

/** 整理既有重複照片：掃描 → 分組 → 確認 → 刪副本（資訊合併進保留的那張）。 */
async function duplicateCleanup() {
  const { root, close } = openModal(`<h2>掃描重複照片中…</h2>
    <div class="progress"><i id="dupBar" style="width:0%"></i></div><p class="small" id="dupStatus">計算內容雜湊中…</p>`);
  await ensurePhotoHashes((done, total) => {
    const bar = root.querySelector('#dupBar'), st = root.querySelector('#dupStatus');
    if (bar) bar.style.width = `${Math.round((done / total) * 100)}%`;
    if (st) st.textContent = `計算內容雜湊中… ${done} / ${total}`;
  });
  close();
  const groups = findDuplicateGroups(semPhotos());
  if (!groups.length) {
    const { root: r, close: c } = openModal(`<h2>整理重複照片</h2>
      <p>「${esc(currentSemester().name)}」沒有重複照片，${semPhotos().length} 張都是不重複的。</p>
      <p class="muted small">之後匯入時也會自動跳過重複照片，不會再累積。</p>
      <div class="actions"><button class="btn primary" data-act="ok">好</button></div>`);
    r.querySelector('[data-act=ok]').onclick = c;
    return;
  }
  const removable = groups.reduce((n, g) => n + g.remove.length, 0);
  const rows = groups.slice(0, 30).map(g => {
    const names = g.keep.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') || '未分類';
    const badges = [g.keep.starred ? '★重點' : '', g.keep.note ? '有備註' : '', g.keep.manualOverride ? '手動分類' : '']
      .filter(Boolean).join(' · ');
    return `<div class="dup-row">${g.keep.thumbBlob || !isPdfItem(g.keep) ? `<img src="${photoUrl(g.keep, true)}" alt="">` : '<span class="pdf-thumb-ic" aria-hidden="true">PDF</span>'}
      <div><strong>${isPdfItem(g.keep) ? esc(g.keep.title || pdfTitleFromName(g.keep.name)) + ' · ' : ''}${esc(names)}</strong> <span class="muted small">${fmtDateTime(g.keep.captureTime)}</span>
      <div class="muted small">共 ${g.count} 項相同，保留 1 項${badges ? `（${badges}）` : ''}，刪 ${g.remove.length} 項副本</div></div></div>`;
  }).join('');
  const { root: r, close: c } = openModal(`<h2>整理重複照片</h2>
    <p>找到 <strong>${groups.length} 組</strong>重複，可刪除 <strong>${removable} 張</strong>副本。</p>
    <p class="muted small">保留原則：有星號／備註／手動分類的優先，其次最早匯入；副本上的星號、備註與手動分類會合併到保留的那張，不會遺失。
    刪除只刪 App 內的副本，<strong>不動你相簿裡的原圖</strong>。</p>
    <div class="dup-list">${rows}${groups.length > 30 ? `<p class="muted small">…還有 ${groups.length - 30} 組</p>` : ''}</div>
    <div class="actions"><button class="btn" data-act="cancel">先不要</button>
    <button class="btn primary" data-act="ok">刪除 ${removable} 張副本</button></div>`);
  r.querySelector('[data-act=cancel]').onclick = c;
  r.querySelector('[data-act=ok]').onclick = async () => {
    c();
    for (const g of groups) {
      Object.assign(g.keep, mergeDuplicateMetadata(g.keep, g.remove));
      await db.photoPut(g.keep);
      for (const dup of g.remove) await deletePhoto(dup.id);
    }
    toast(`已刪除 ${removable} 張重複副本，保留 ${groups.length} 張`);
    render();
  };
}

// 完整備份 / 還原
function backupFilename(encrypted, date = new Date()) {
  const p = n => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`;
  return `課匣備份-${stamp}.zip${encrypted ? '.enc' : ''}`;
}

function exportBackupFlow() {
  syncSemesterMirrors();
  const totalBytes = photos.reduce((n, p) => n + (p.blob?.size ?? p.size ?? 0), 0);
  const { root, close } = openModal(`<h2>匯出完整備份</h2>
    <div class="kv"><span>學期</span><strong>${state.semesters.length} 個（${esc(state.semesters.map(s => s.name).join('、'))}）</strong></div>
    <div class="kv"><span>照片與 PDF 筆記</span><strong>${photos.length} 項（PDF ${photos.filter(isPdfItem).length} 份）</strong></div>
    <div class="kv"><span>預估大小</span><strong>約 ${fmtBytes(totalBytes)}</strong></div>
    <p class="muted small">備份包含全部學期、課表、科目、別名、設定、簽到、照片原圖與 PDF 筆記（縮圖不備份，還原時自動重產）。
    格式為標準 ZIP，之後可用本 App 還原。</p>
    <p class="muted small">⚠️ 備份檔含你的全部照片與 PDF 筆記，請妥善保管，不要傳給不信任的人。</p>
    <label class="check-row"><input type="checkbox" id="bkEncrypt">
      <span>密碼加密備份（AES-256）<span class="muted small" style="display:block">忘記密碼將無法還原，沒有找回方式。</span></span></label>
    <div id="bkPwFields" hidden>
      <div class="field"><label>備份密碼（至少 6 個字元）</label>
        <input type="password" id="bkPw1" autocomplete="new-password"></div>
      <div class="field"><label>再輸入一次密碼</label>
        <input type="password" id="bkPw2" autocomplete="new-password"></div>
      ${totalBytes > 200 * 1048576 ? '<p class="muted small">照片量較大，加密時需要把整份備份讀入記憶體，可能需要一點時間。</p>' : ''}
    </div>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">開始備份</button></div>`);
  const encCheck = root.querySelector('#bkEncrypt');
  encCheck.onchange = () => { root.querySelector('#bkPwFields').hidden = !encCheck.checked; };
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const encrypted = encCheck.checked;
    let password = '';
    if (encrypted) {
      password = root.querySelector('#bkPw1').value;
      if (password.length < 6) return toast('密碼至少 6 個字元');
      if (password !== root.querySelector('#bkPw2').value) return toast('兩次密碼不一致');
    }
    close();
    const prevBackupMark = {
      at: state.settings.lastBackupAt, count: state.settings.lastBackupItemCount,
      snoozed: state.settings.backupReminderSnoozedUntil,
    };
    // 先標記，讓備份檔內的設定也帶著這次備份時間；失敗/取消時還原標記
    state.settings.lastBackupAt = Date.now();
    state.settings.lastBackupItemCount = photos.length;
    state.settings.backupReminderSnoozedUntil = null;
    const progress = startProgress({ title: '正在打包完整備份', total: photos.length });
    const status = { set textContent(v) { progress.update(progressDone, v); } };
    let progressDone = 0;
    try {
      await ensurePhotoHashes((done, total) => {
        status.textContent = `補算照片雜湊中… ${done} / ${total}`;
      }, photos);
      syncSemesterMirrors();
      const { manifest, data } = buildBackupData({ state, photos, appVersion: APP_VERSION });
      const byId = new Map(photos.map(p => [p.id, p]));
      const photoEntries = [];
      for (const m of data.photos) {
        photoEntries.push({ name: m.entry, blob: await fetchPhotoBlob(byId.get(m.id)) });
      }
      const entries = [
        { name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(manifest, null, 2)) },
        { name: 'data.json', bytes: new TextEncoder().encode(JSON.stringify(data)) },
        ...photoEntries,
      ];
      let blob = await buildZipBlob(entries, {
        onProgress: (done, total) => {
          if (progress.cancelled) throw new Error('__cancelled__');
          progressDone = Math.max(0, done - 2);
          progress.update(progressDone, `打包照片與 PDF 中… ${progressDone} / ${photos.length} 項`);
        },
      });
      if (encrypted) {
        status.textContent = '加密中…';
        blob = await encryptBackupBlob(blob, password);
      }
      const filename = backupFilename(encrypted);
      const saved = await downloadBlob(filename, blob);
      if (saved === false) throw new Error('__save_cancelled__');
      await saveState();
      progress.finish('備份打包完成', `${filename}（${fmtBytes(blob.size)}）`);
      toast(`備份完成：${filename}（${fmtBytes(blob.size)}）`);
      render();
    } catch (err) {
      state.settings.lastBackupAt = prevBackupMark.at;
      state.settings.lastBackupItemCount = prevBackupMark.count;
      state.settings.backupReminderSnoozedUntil = prevBackupMark.snoozed;
      if (err.message === '__save_cancelled__') {
        progress.finish('備份未儲存', '沒有存下備份檔');
        return;
      }
      if (err.message === '__cancelled__') {
        progress.finish('備份已取消', '沒有產生備份檔');
        toast('備份已取消');
      } else {
        progress.finish('備份失敗', String(err.message || err));
        toast(`備份失敗：${err.message || err}`);
      }
    }
  };
}

async function restoreBackupFlow(file) {
  const { root: lr, close: lc } = openModal(`<h2>讀取備份中…</h2>
    <p class="small">${esc(file.name)}（${fmtBytes(file.size)}）</p>`);
  let zipBlob = file;
  try {
    if (await isEncryptedBackup(file)) {
      lc();
      const password = await passwordModal('這是加密備份，請輸入備份密碼');
      if (password === null) return;
      zipBlob = await decryptBackupBlob(file, password);
    }
    const zip = await parseZip(zipBlob);
    if (!zip.entries.has('manifest.json') || !zip.entries.has('data.json')) {
      throw new Error('備份缺少 manifest.json / data.json，不是完整的課匣備份');
    }
    const manifest = JSON.parse(await zip.readText('manifest.json'));
    const backup = validateBackupData(JSON.parse(await zip.readText('data.json')));
    lc();
    restorePreviewModal(zip, manifest, backup, file);
  } catch (err) {
    lc();
    const { root, close } = openModal(`<h2>無法還原</h2>
      <p>${esc(err.message || String(err))}</p>
      <p class="muted small">請確認選的是課匣的完整備份檔（.zip 或 .zip.enc），且檔案沒有損壞。</p>
      <div class="actions"><button class="btn primary" data-act="ok">好</button></div>`);
    root.querySelector('[data-act=ok]').onclick = close;
  }
}

function passwordModal(title) {
  return new Promise(resolve => {
    const { root, close } = openModal(`<h2>輸入密碼</h2><p class="small">${esc(title)}</p>
      <div class="field"><label>備份密碼</label>
        <input type="password" id="restorePw" autocomplete="current-password"></div>
      <div class="actions"><button class="btn" data-act="cancel">取消</button>
      <button class="btn primary" data-act="ok">解密</button></div>`);
    root.querySelector('[data-act=cancel]').onclick = () => { close(); resolve(null); };
    root.querySelector('[data-act=ok]').onclick = () => {
      const pw = root.querySelector('#restorePw').value;
      close(); resolve(pw);
    };
  });
}

function restorePreviewModal(zip, manifest, backup, file) {
  const exportedAt = manifest.exportedAt ? fmtDateTime(Date.parse(manifest.exportedAt)) : '未知';
  const { root, close } = openModal(`<h2>還原備份</h2>
    <div class="kv"><span>備份檔案</span><strong>${esc(file.name)}</strong></div>
    <div class="kv"><span>備份時間</span><strong>${exportedAt}</strong></div>
    <div class="kv"><span>備份 App 版本</span><strong>v${esc(manifest.appVersion || backup.appVersion || '?')}</strong></div>
    <div class="kv"><span>學期</span><strong>${backup.semesters.length} 個（${esc(backup.semesters.map(s => s.name).join('、'))}）</strong></div>
    <div class="kv"><span>照片與 PDF 筆記</span><strong>${backup.photos.length} 項（PDF ${manifest.pdfCount ?? backup.photos.filter(m => m.type === 'pdf').length} 份，約 ${fmtBytes(manifest.photoBytes || 0)}）</strong></div>
    <label class="option-row"><input type="radio" name="restoreMode" value="merge" checked>
      <span style="display:block"><strong>合併還原（建議）</strong>
      <span>同名學期合併、不同名新增；同內容照片與 PDF 自動跳過，星號與備註取聯集。本機現有資料保留。</span></span></label>
    <label class="option-row"><input type="radio" name="restoreMode" value="overwrite">
      <span style="display:block"><strong>覆蓋還原</strong>
      <span>清空本機全部資料（目前 ${photos.length} 項、${state.semesters.length} 個學期）後，完全換成備份內容。無法復原。</span></span></label>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">開始還原</button></div>`);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const mode = root.querySelector('input[name=restoreMode]:checked').value;
    if (mode === 'overwrite') {
      const ok = await confirmModal('覆蓋還原',
        `將刪除本機現有 <strong>${photos.length} 項</strong>與 ${state.semesters.length} 個學期的全部資料，
         換成備份的 ${backup.photos.length} 項。<strong>無法復原</strong>，確定嗎？`, '確定覆蓋');
      if (!ok) return;
    }
    close();
    await runRestore(zip, backup, mode);
  };
}

async function runRestore(zip, backup, mode) {
  const progress = startProgress({ title: '正在還原備份', total: backup.photos.length });
  const status = { set textContent(v) { progress.update(0, v); } };
  let added = 0, skipped = 0, failed = 0, addedSemesters = [];
  try {
    let plan;
    if (mode === 'overwrite') {
      plan = planOverwriteRestore(backup);
      addedSemesters = backup.semesters.map(s => s.name);
    } else {
      status.textContent = '比對既有照片中…';
      await ensurePhotoHashes(null, photos);
      syncSemesterMirrors();
      plan = planMergeRestore(
        { semesters: state.semesters, aliases: state.aliases, checkins: state.checkins },
        backup, photos, uid);
      addedSemesters = plan.addedSemesters;
    }
    const total = plan.photoPlan.length;
    const newPhotos = [];
    let restoreCancelled = false;
    for (let i = 0; i < total; i++) {
      if (progress.cancelled) { restoreCancelled = true; break; }
      const item = plan.photoPlan[i];
      progress.update(i, `還原項目中：${item.meta.title || item.meta.name || ''}`);
      await yieldToUi();
      if (item.action === 'skip') {
        skipped++;
        const existing = photos.find(p => p.id === item.existingId);
        if (existing) { Object.assign(existing, item.merged); await db.photoPut(existing); }
        continue;
      }
      try {
        const blob = await zip.readBlob(item.meta.entry, item.meta.mime || 'image/jpeg');
        let thumbBlob = null;
        if (item.meta.type === 'pdf' && pdfModuleReady()) {
          try {
            const doc = await openPdfDocument(blob);
            thumbBlob = await doc.renderPage(0, 360).catch(() => null);
            doc.close();
          } catch { thumbBlob = null; }
        } else {
          try { thumbBlob = await resizeBlob(blob, 360, 0.8); } catch { thumbBlob = null; }
        }
        const photo = {
          id: item.photo.id, blob, thumbBlob,
          type: item.meta.type === 'pdf' ? 'pdf' : 'photo',
          title: item.meta.title || '', pageCount: item.meta.pageCount || 0,
          mime: item.meta.mime || blob.type || '',
          name: item.meta.name || '', hash: item.meta.hash || null,
          size: blob.size, lastModified: item.meta.lastModified ?? item.meta.captureTime,
          importedAt: item.meta.importedAt ?? Date.now(),
          mediaId: item.meta.mediaId ?? null,
          semesterId: item.photo.semesterId,
          captureTime: item.meta.captureTime, source: item.meta.source || 'file',
          subjectIds: item.photo.subjectIds || [],
          primarySubjectId: item.photo.primarySubjectId ?? null,
          manualOverride: !!item.meta.manualOverride,
          starred: !!item.meta.starred, note: item.meta.note || '',
          annotations: item.meta.annotations || {},
        };
        newPhotos.push(photo);
      } catch { failed++; }
    }
    if (restoreCancelled && mode === 'overwrite') {
      progress.finish('還原已取消', '尚未清除本機資料，全部保留');
      toast('還原已取消，本機資料完整保留');
      render();
      return;
    }
    if (mode === 'overwrite') {
      await db.clearAllData();
      photos = [];
      urlCache.clear();
      state = {
        ...state,
        semesters: plan.semesters, currentSemesterId: plan.currentSemesterId,
        aliases: plan.aliases, checkins: plan.checkins, freezeDays: plan.freezeDays || [], freezes: plan.freezes ?? 2, learnProgress: plan.learnProgress || 0, learnAwarded: plan.learnAwarded || [],
        settings: { ...state.settings, ...plan.settings },
      };
    } else {
      state.semesters = plan.semesters;
      state.aliases = plan.aliases;
      state.checkins = plan.checkins;
      if (!state.semesters.some(s => s.id === state.currentSemesterId)) {
        state.currentSemesterId = state.semesters[0].id;
      }
    }
    for (const photo of newPhotos) {
      try { await db.photoPut(photo); photos.push(photo); added++; }
      catch { failed++; }
    }
    loadSemesterMirrors();
    applyTheme(state.settings.theme, { save: false }); applyAppearance({ save: false }); applyI18n(currentLang(state.settings));
    await saveState();
    progress.finish(restoreCancelled ? '還原已取消' : '還原完成',
      `新增 ${added} 項、跳過重複 ${skipped} 項${restoreCancelled ? '，未處理的沒有還原' : ''}`);
    const { root: r2, close: c2 } = openModal(`<h2>${restoreCancelled ? '還原已取消' : '還原完成'}</h2>
      ${restoreCancelled ? '<p class="muted small">已還原的項目保留，未處理的沒有還原。</p>' : ''}
      <div class="kv"><span>新增項目</span><strong>${added} 項</strong></div>
      <div class="kv"><span>跳過重複</span><strong>${skipped} 張</strong></div>
      ${addedSemesters.length ? `<div class="kv"><span>${mode === 'overwrite' ? '學期' : '新增學期'}</span><strong>${esc(addedSemesters.join('、'))}</strong></div>` : ''}
      ${failed ? `<div class="kv"><span>還原失敗</span><strong>${failed} 張</strong></div>
        <p class="muted small">失敗多半是備份檔內照片損壞或儲存空間不足，其餘資料已還原。</p>` : ''}
      <div class="actions"><button class="btn primary" data-act="ok">好</button></div>`);
    r2.querySelector('[data-act=ok]').onclick = c2;
    navigate('home');
  } catch (err) {
    progress.finish('還原失敗', String(err.message || err));
    toast(`還原失敗：${err.message || err}`);
    render();
  }
}

// 一鍵匯入上課照片（APK 原生掃相簿）
const isAndroidApp = () => !!(window.AndroidBridge && typeof AndroidBridge.scanClassPhotos === 'function');

function scanMediaStore(startMs = 0) {
  return new Promise(resolve => {
    let done = false;
    window.__classPhotoScanResult = json => {
      if (done) return; done = true;
      try { resolve(JSON.parse(json)); } catch { resolve({ status: 'error', message: '掃描結果無法讀取' }); }
    };
    try { AndroidBridge.scanClassPhotos(startMs || 0); }
    catch { if (!done) { done = true; resolve({ status: 'error', message: '無法啟動相簿掃描' }); } }
  });
}

async function oneClickImport() {
  if (!state.slots.length) return toast('先匯入課表，才能判斷哪些是上課時間的照片');
  if (!isAndroidApp()) {
    const { root, close } = openModal(`<h2>一鍵匯入上課照片</h2>
      <p>掃描相簿需要照片權限，請確認已允許本 App 讀取相簿。</p>
      <p class="muted small">替代方法：勾選首頁「手動選照片時，只匯入上課時間且在匯入範圍內的照片」
      （目前範圍：${rangeStartLabel()}，可在設定調整），
      再用「匯入照片」一次全選相簿照片，非上課時間與範圍外的會自動濾掉，重複的也會自動跳過。</p>
      <div class="actions"><button class="btn" data-act="cancel">知道了</button>
      <button class="btn primary" data-act="ok">勾選並選照片</button></div>`);
    root.querySelector('[data-act=cancel]').onclick = close;
    root.querySelector('[data-act=ok]').onclick = async () => {
      state.settings.onlyClassTimeManual = true; await saveState(); close(); render();
      $('#photoInput').click();
    };
    return;
  }
  // 原生查詢先以目前範圍起始日下推條件；JS 再擋一層，口徑以 totalCount 對照
  let scannedStartMs = importRangeStartMs(importRange(), new Date(), state.settings.region) ?? 0;
  const { root: scanRoot, close: closeScan } = openModal(`<h2>掃描相機相簿中…</h2>
    <p class="small">範圍：${rangeStartLabel()}。只在本機比對拍攝時間與課表，不上傳任何照片。</p>`);
  let result = await scanMediaStore(scannedStartMs);
  closeScan();
  if (result.status === 'denied') {
    const { root, close } = openModal(`<h2>需要照片權限</h2>
      <p>一鍵匯入需要讀取相機相簿的權限，才能找出上課時間拍的照片。掃描只在本機進行，不上傳。</p>
      <p class="muted small">請到手機「設定 → 應用程式 → 課匣 → 權限 → 照片和影片」開啟允許，再回來按一次。
      也可以改用手動「匯入照片」選取。</p>
      <div class="actions"><button class="btn primary" data-act="ok">知道了</button></div>`);
    root.querySelector('[data-act=ok]').onclick = close;
    return;
  }
  if (result.status !== 'ok') return toast(`掃描失敗：${result.message || '未知錯誤'}`);

  const importedIds = new Set([...(state.importedMediaIds || []).map(String),
    ...semPhotos().filter(p => p.mediaId != null).map(p => String(p.mediaId))]);
  let range = importRange();
  let fresh = [];
  const { root, close } = openModal(`<h2>一鍵匯入上課照片</h2>
    <p class="muted small" style="margin-top:0">只匯入起始日期（含）之後、上課時間（含緩衝 ${state.settings.buffer} 分鐘）拍的照片。
    調整範圍會即時重算（放寬範圍時會重新掃描）；選擇會存回設定。只在本機處理，不上傳。</p>
    <div class="field"><label>匯入範圍（起始日期）</label>
      <select id="ocRangeSelect" aria-label="匯入範圍">
        ${Object.entries(RANGE_LABEL).map(([v, label]) =>
          `<option value="${v}" ${range.mode === v ? 'selected' : ''}>${label}</option>`).join('')}
      </select></div>
    <div class="field" id="ocCustomDateField" ${range.mode === 'custom' ? '' : 'hidden'}>
      <label>自訂起始日期</label>
      <input type="date" class="range-custom-date" value="${esc(range.customDate || '')}" aria-label="自訂起始日期">
    </div>
    <div class="field"><label>結束日期（可留空，不限）</label>
      <input type="date" class="range-end-date" value="${esc(range.endDate || '')}" aria-label="結束日期">
    </div>
    <div id="ocStats"></div>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">匯入</button></div>`);
  const statsEl = root.querySelector('#ocStats');
  const okBtn = root.querySelector('[data-act=ok]');

  const recompute = () => {
    const items = result.items || [];
    const total = Number.isFinite(result.totalCount) ? result.totalCount : items.length;
    const { kept: inRange } = filterByImportRange(items, range);
    const outOfRange = Math.max(0, total - inRange.length);
    const classItems = filterClassTimeItems(inRange, state.slots, state.settings.buffer, resolveSubjectId);
    fresh = classItems.filter(it => !importedIds.has(String(it.id)));
    const already = classItems.length - fresh.length;
    const partialNote = result.partial
      ? '<p class="muted small">你目前只授權了部分照片，可能只掃到其中一部分；想掃全部請到設定改為「允許全部」。</p>' : '';
    statsEl.innerHTML = `
      <div class="kv"><span>目前範圍</span><strong>${rangeStartLabel(range)}</strong></div>
      <div class="kv"><span>相機相簿（DCIM/Camera）共</span><strong>${total} 張</strong></div>
      <div class="kv"><span>範圍外略過（日期範圍外）</span><strong>${outOfRange} 張</strong></div>
      <div class="kv"><span>範圍內上課時間</span><strong>${classItems.length} 張</strong></div>
      <div class="kv"><span>已匯入過</span><strong>${already} 張</strong></div>
      <div class="kv"><span>將匯入新的</span><strong>${fresh.length} 張</strong></div>
      ${fresh.length ? '<p class="muted small">原圖不壓縮（依目前保存設定），重複內容會再以雜湊跳過。</p>'
        : '<p class="muted small">這個範圍內沒有新的上課照片。可以放寬範圍再看。</p>'}
      ${partialNote}`;
    okBtn.textContent = fresh.length ? `匯入 ${fresh.length} 張` : '沒有新的可匯入';
    okBtn.disabled = !fresh.length;
  };

  const applyRange = async (next) => {
    range = normalizeImportRange(next);
    state.settings.importRange = range;
    await saveState();
    const needStartMs = importRangeStartMs(range) ?? 0;
    if (needStartMs < scannedStartMs) {
      // 放寬到比已掃描更早：重新掃描（原生下推新起始日）
      okBtn.disabled = true; okBtn.textContent = '重新掃描中…';
      statsEl.innerHTML = '<p class="small">重新掃描相機相簿中…</p>';
      const res2 = await scanMediaStore(needStartMs);
      if (res2.status === 'ok') { result = res2; scannedStartMs = needStartMs; }
      else toast(`重新掃描失敗：${res2.message || '未知錯誤'}`);
    }
    recompute();
  };

  root.querySelector('#ocRangeSelect').onchange = e => {
    const mode = e.target.value;
    const customDate = root.querySelector('.range-custom-date')?.value || range.customDate || '';
    root.querySelector('#ocCustomDateField').hidden = mode !== 'custom';
    if (mode === 'custom' && !customDate) { toast('請選自訂起始日期'); return; }
    applyRange({ mode, customDate, endDate: root.querySelector('.range-end-date')?.value || '' });
  };
  const dateInput = root.querySelector('.range-custom-date');
  dateInput.onchange = () => {
    if (dateInput.value) applyRange({ mode: 'custom', customDate: dateInput.value, endDate: root.querySelector('.range-end-date')?.value || '' });
  };
  const endInput = root.querySelector('.range-end-date');
  endInput.onchange = () => applyRange({ ...range, endDate: endInput.value });
  root.querySelector('[data-act=cancel]').onclick = () => { close(); render(); };
  okBtn.onclick = async () => {
    if (!fresh.length) return;
    close();
    // 逐張透過虛擬 URL 串流原圖，避免整批塞爆記憶體
    const files = [], mediaIds = [];
    let fetchFailed = 0;
    const fetchProgress = startProgress({ title: '正在處理您的照片', total: fresh.length });
    let fetchCancelled = false;
    for (let fi = 0; fi < fresh.length; fi++) {
      const it = fresh[fi];
      if (fetchProgress.cancelled) { fetchCancelled = true; break; }
      fetchProgress.update(fi, `讀取相簿照片中：${it.name || ''}`);
      await yieldToUi();
      try {
        const res = await fetch(`/__media__/${encodeURIComponent(it.id)}`);
        if (!res.ok) throw new Error(String(res.status));
        const blob = await res.blob();
        files.push(new File([blob], it.name || `photo-${it.id}.jpg`,
          { type: it.mime || blob.type || 'image/jpeg', lastModified: it.dateTaken || Date.now() }));
        mediaIds.push(String(it.id));
      } catch { fetchFailed++; }
    }
    fetchProgress.finish(fetchCancelled ? '一鍵匯入已取消' : null,
      fetchCancelled ? `已讀取 ${files.length} 張，未讀取的沒有匯入` : '');
    if (!files.length) return toast(fetchCancelled ? '已取消匯入' : '照片讀取失敗，請確認權限後再試');
    await importPhotoFiles(files, { onlyClassTime: true, mediaIds, fetchFailed });
  };
  recompute();
}

async function importPhotoFiles(files, { onlyClassTime = null, mediaIds = null, fetchFailed = 0 } = {}) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (!list.length) return toast('沒有可匯入的圖片');
  const onlyClass = onlyClassTime ?? !!state.settings.onlyClassTimeManual;
  const progress = startProgress({ title: '正在處理您的照片', total: list.length });
  await ensurePhotoHashes((done, total) => {
    progress.update(0, `比對既有照片中… ${done} / ${total}`);
  });
  const knownHashes = new Set(semPhotos().map(p => p.hash).filter(Boolean));
  const importedIds = new Set((state.importedMediaIds || []).map(String));
  const counts = new Map();
  let unclassified = 0, skippedDup = 0, skippedNonClass = 0, skippedOutOfRange = 0, imported = 0;
  let cancelled = false, processed = 0;
  for (let i = 0; i < list.length; i++) {
    if (progress.cancelled) { cancelled = true; break; }
    const file = list[i];
    const mediaId = mediaIds ? mediaIds[i] : null;
    processed = i + 1;
    progress.update(i, `讀取分類中：${file.name}`);
    await yieldToUi();
    if (mediaId != null && importedIds.has(String(mediaId))) { skippedDup++; continue; }
    let buffer;
    try { buffer = await file.arrayBuffer(); } catch { continue; }
    let capture = null, source = 'file';
    if (/jpe?g$/i.test(file.type) || /\.jpe?g$/i.test(file.name)) {
      capture = parseExifDateTimeOriginal(buffer);
      if (capture) source = 'exif';
    }
    if (!capture) capture = new Date(file.lastModified || Date.now());
    const r = classify(capture);
    if (onlyClass && r.matchType === 'none') { skippedNonClass++; continue; }
    if (onlyClass && !isWithinImportRange(capture.getTime(), importRange())) { skippedOutOfRange++; continue; }
    const hash = await hashBuffer(buffer,
      { name: file.name, size: file.size, lastModified: file.lastModified || capture.getTime() });
    if (knownHashes.has(hash)) {
      skippedDup++;
      if (mediaId != null) importedIds.add(String(mediaId)); // 內容已在 App 內，之後不用再掃
      continue;
    }
    knownHashes.add(hash);
    const blob = mediaId != null ? null : file; // 引用模式：原圖留在相簿，App 只存縮圖與編號
    let thumbBlob = null;
    try { thumbBlob = await resizeBlob(file, 360, 0.8); } catch { thumbBlob = null; }
    const photo = {
      id: uid(), blob, thumbBlob, name: file.name, hash, mime: file.type || 'image/jpeg',
      size: file.size, lastModified: file.lastModified || capture.getTime(),
      importedAt: Date.now(), mediaId: mediaId != null ? String(mediaId) : null,
      semesterId: state.currentSemesterId,
      captureTime: capture.getTime(), source,
      subjectIds: r.subjectIds, primarySubjectId: r.primarySubjectId,
      manualOverride: false, starred: false, note: '',
    };
    try { await db.photoPut(photo); photos.push(photo); imported++; }
    catch { toast('儲存空間不足，這張照片存不進去'); continue; }
    if (mediaId != null) importedIds.add(String(mediaId));
    if (r.subjectIds.length) for (const id of r.subjectIds) counts.set(id, (counts.get(id) || 0) + 1);
    else unclassified++;
  }
  if (mediaIds) { state.importedMediaIds = [...importedIds]; await saveState(); }
  progress.finish(cancelled ? '照片匯入已取消' : '照片處理完成',
    `成功 ${imported} 張、跳過重複 ${skippedDup} 張${cancelled ? `、未處理 ${list.length - processed} 張` : ''}`);
  const rows = [...counts.entries()].map(([id, n]) =>
    `<div class="kv"><span>${esc(subjectById(id)?.name || '')}</span><strong>${n} 張</strong></div>`).join('');
  const { root: r2, close: c2 } = openModal(`<h2>${cancelled ? '匯入已取消' : '匯入完成'}</h2>
    ${cancelled ? `<p class="muted small">已處理的 ${processed} 張結果保留，未處理的 ${list.length - processed} 張沒有匯入。</p>` : ''}
    ${rows || '<p class="muted">沒有照片命中課表時段。</p>'}
    <div class="kv"><span>未分類</span><strong>${unclassified} 張</strong></div>
    <div class="kv"><span>跳過重複</span><strong>${skippedDup} 張</strong></div>
    ${skippedNonClass ? `<div class="kv"><span>濾掉非上課時間</span><strong>${skippedNonClass} 張</strong></div>` : ''}
    ${skippedOutOfRange ? `<div class="kv"><span>略過範圍外（日期範圍外；範圍：${rangeStartLabel()}）</span><strong>${skippedOutOfRange} 張</strong></div>` : ''}
    ${fetchFailed ? `<div class="kv"><span>讀取失敗</span><strong>${fetchFailed} 張</strong></div>` : ''}
    <p class="muted small">共匯入 ${imported} 張。同時段兩科的照片會同時出現在兩科，所以各科張數加總可能大於匯入張數。</p>
    <div class="actions"><button class="btn primary" data-act="ok">好</button></div>`);
  r2.querySelector('[data-act=ok]').onclick = c2;
  render();
}

// PDF 筆記：引擎（APK 原生 PdfRenderer 離線 / 網頁版 PDF.js 首次下載快取）
const hasNativePdf = () => !!(window.AndroidBridge
  && typeof AndroidBridge.pdfOpenBegin === 'function'
  && typeof AndroidBridge.pdfRenderPage === 'function');
let pdfJsPromise = null;
function loadPdfJs() {
  if (!pdfJsPromise) {
    pdfJsPromise = import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.2.67/build/pdf.min.mjs')
      .then(lib => {
        lib.GlobalWorkerOptions.workerSrc =
          'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.2.67/build/pdf.worker.min.mjs';
        return lib;
      })
      .catch(err => { pdfJsPromise = null; throw err; });
  }
  return pdfJsPromise;
}
const PDF_MODULE_SIZE = '約 1.7 MB';
const pdfModuleReady = () => hasNativePdf()
  || (() => { try { return localStorage.getItem('cpo-pdf-module') === '1'; } catch { return false; } })();
function markPdfModuleReady() { try { localStorage.setItem('cpo-pdf-module', '1'); } catch { /* ignore */ } }
async function clearPdfModuleCache() {
  pdfJsPromise = null;
  try { localStorage.removeItem('cpo-pdf-module'); } catch { /* ignore */ }
  try {
    if ('caches' in window) {
      for (const key of await caches.keys()) {
        if (/pdfjs/i.test(key)) await caches.delete(key);
      }
    }
  } catch { /* ignore */ }
}
const blobToBase64 = async blob => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};
const base64ToBlob = (b64, type) => {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
};
/** 開啟 PDF，回傳 {pageCount, renderPage(i,width)->Promise<Blob jpeg>, close()}。失敗丟中文錯誤。 */
async function openPdfDocument(blob) {
  if (hasNativePdf()) {
    const token = AndroidBridge.pdfOpenBegin();
    try {
      const CHUNK = 384 * 1024;
      for (let off = 0; off < blob.size; off += CHUNK) {
        const part = blob.slice(off, off + CHUNK);
        if (!AndroidBridge.pdfOpenChunk(token, await blobToBase64(part))) {
          throw new Error('PDF 傳入閱讀器失敗');
        }
      }
      const info = JSON.parse(AndroidBridge.pdfOpenFinish(token));
      if (info.error) throw new Error(info.error);
      return {
        pageCount: info.pageCount,
        async renderPage(i, width) {
          const b64 = AndroidBridge.pdfRenderPage(token, i, Math.round(width));
          if (!b64) throw new Error('這一頁渲染失敗');
          return base64ToBlob(b64, 'image/jpeg');
        },
        close() { try { AndroidBridge.pdfClose(token); } catch { /* 已關閉 */ } },
      };
    } catch (err) {
      try { AndroidBridge.pdfClose(token); } catch { /* ignore */ }
      throw err;
    }
  }
  let lib;
  try { lib = await loadPdfJs(); markPdfModuleReady(); }
  catch { throw new Error('PDF 閱讀引擎下載失敗，請確認網路後再試（第一次開啟 PDF 需要下載，之後快取離線可用）'); }
  let doc;
  try {
    doc = await lib.getDocument({ data: await blob.arrayBuffer() }).promise;
  } catch (err) {
    if (err?.name === 'PasswordException') throw new Error('這份 PDF 有密碼保護，目前不支援，請先移除密碼再匯入');
    throw new Error('PDF 無法開啟，檔案可能損壞或格式不支援');
  }
  return {
    pageCount: doc.numPages,
    async renderPage(i, width) {
      const page = await doc.getPage(i + 1);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: width / base.width });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport }).promise;
      return new Promise(res => canvas.toBlob(b => res(b), 'image/jpeg', 0.88));
    },
    close() { doc.destroy().catch(() => {}); },
  };
}

async function openItem(id, listIds) {
  const p = photos.find(x => x.id === id);
  if (!p) return;
  if (!isPdfItem(p) && !p.blob && p.mediaId != null) {
    try {
      const res = await fetch(mediaUrl(p));
      if (!res.ok || !(res.headers.get('content-type') || '').startsWith('image/')) throw new Error('gone');
    } catch {
      toastAction('此照片已被刪除', '刪掉這張', async () => { await deletePhoto(p.id); toast('已刪除'); render(); });
      return;
    }
  }
  const ids = listIds || [...document.querySelectorAll('[data-photo],[data-review]')]
    .map(el => el.dataset.photo || el.dataset.review).filter(Boolean);
  if (isPdfItem(p)) pdfViewer(p, [...new Set(ids)]); else lightbox(id, [...new Set(ids)]);
}

/** 匯入 PDF 筆記：檔案時間常是下載時間不可靠，預設手動選科目/日期/標題；
 *  也可切換依檔案時間自動分類（時間可信時）。 */
async function importPdfFiles(files) {
  const all = [...files];
  const list = all.filter(f => isPdfFile(f.name, f.type));
  const rejected = all.length - list.length;
  if (!list.length) {
    return toast('目前只支援 PDF 筆記，Word／PowerPoint 請先轉成 PDF 再匯入');
  }
  const progress = startProgress({ title: '正在處理您的 PDF 筆記', total: list.length });
  if (!hasNativePdf() && !pdfModuleReady()) {
    progress.update(0, '未下載閱讀模組也能先匯入存檔分類，開啟時再下載');
  }
  await ensurePhotoHashes((done, total) => {
    progress.update(0, `比對既有項目中… ${done} / ${total}`);
  });
  const knownHashes = new Set(semPhotos().map(p => p.hash).filter(Boolean));
  const pending = [];
  let skippedDup = 0;
  const failed = [];
  let pdfCancelled = false;
  for (let i = 0; i < list.length; i++) {
    if (progress.cancelled) { pdfCancelled = true; break; }
    const file = list[i];
    progress.update(i, `讀取中：${file.name}`);
    await yieldToUi();
    try {
      const hash = await hashBuffer(await file.arrayBuffer(),
        { name: file.name, size: file.size, lastModified: file.lastModified || Date.now() });
      if (knownHashes.has(hash)) { skippedDup++; continue; }
      knownHashes.add(hash);
      if (!pdfModuleReady()) {
        // 網頁版未下載 PDF 模組也能先匯入存檔分類，開啟閱讀時再下載
        const head = new TextDecoder().decode(await file.slice(0, 5).arrayBuffer());
        if (!head.startsWith('%PDF-')) throw new Error('不是有效的 PDF 檔');
        pending.push({ file, hash, pageCount: 0, thumbBlob: null });
        continue;
      }
      const doc = await openPdfDocument(file);
      let thumbBlob = null;
      try { thumbBlob = await doc.renderPage(0, 360); } catch { thumbBlob = null; }
      const pageCount = doc.pageCount;
      doc.close();
      pending.push({ file, hash, pageCount, thumbBlob });
    } catch (err) {
      failed.push(`${file.name}：${err.message || err}`);
    }
  }
  progress.finish(pdfCancelled ? 'PDF 匯入已取消' : 'PDF 讀取完成',
    pdfCancelled ? `已讀取 ${pending.length} 份，未處理的沒有匯入`
      : `讀取 ${pending.length} 份，跳過重複 ${skippedDup} 份`);
  if (!pending.length) {
    return toast(failed.length ? `PDF 匯入失敗：${failed[0]}`
      : `沒有新的 PDF（跳過重複 ${skippedDup} 份）`);
  }
  pdfImportConfirmModal(pending, { skippedDup, rejected, failed });
}

function subjectOptionsHtml(selectedId = '', includeUnclassified = true) {
  return `${includeUnclassified ? `<option value="unclassified" ${!selectedId ? 'selected' : ''}>未分類</option>` : ''}
    ${visibleSubjects().map(s => `<option value="${s.id}" ${selectedId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}`;
}

function pdfImportConfirmModal(pending, { skippedDup = 0, rejected = 0, failed = [] } = {}) {
  const today = localDateKey(new Date());
  const rows = pending.map((it, i) => {
    const auto = classify(new Date(it.file.lastModified || Date.now()));
    const autoNames = auto.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') || '未分類';
    return `<div class="pdf-import-row" data-pdf-row="${i}">
      ${it.thumbBlob ? `<img src="${URL.createObjectURL(it.thumbBlob)}" alt="">` : '<span class="pdf-thumb-ic" aria-hidden="true">PDF</span>'}
      <div class="grow">
        <div class="field"><label>標題</label>
          <input class="pdf-title-input" value="${esc(pdfTitleFromName(it.file.name))}" aria-label="PDF 標題"></div>
        <div class="muted small">${esc(it.file.name)} · ${it.pageCount ? `${it.pageCount} 頁` : '頁數開啟時顯示'} · ${fmtBytes(it.file.size)}
          · 檔案時間 ${fmtDateTime(it.file.lastModified || Date.now())}（自動分類會進：${esc(autoNames)}）</div>
        <div class="pdf-fields">
          <div class="field"><label>科目</label>
            <select class="pdf-subject" aria-label="科目">${subjectOptionsHtml()}</select></div>
          <div class="field"><label>第二科目（雙標籤，可不選）</label>
            <select class="pdf-subject2" aria-label="第二科目"><option value="">不選</option>
            ${visibleSubjects().map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
          <div class="field"><label>日期</label>
            <input type="date" class="pdf-date" value="${today}" aria-label="筆記日期"></div>
        </div>
      </div></div>`;
  }).join('');
  const { root, close } = openModal(`<div class="sheet-head"><h2>匯入 PDF 筆記（${pending.length} 份）</h2></div><div class="sheet-body">
    <p class="muted small">PDF 的檔案時間常是下載時間，不一定是上課時間，所以預設由你選科目與日期；
    若檔案時間可信，可切換自動分類。匯入到目前學期「${esc(currentSemester().name)}」，與照片混排。</p>
    ${skippedDup ? `<p class="muted small">已跳過重複 ${skippedDup} 份（內容相同）。</p>` : ''}
    ${rejected ? `<p class="muted small">略過 ${rejected} 個非 PDF 檔案（目前只支援 PDF，Word／PowerPoint 請先轉 PDF）。</p>` : ''}
    ${failed.length ? `<p class="muted small">讀取失敗：${failed.map(esc).join('；')}</p>` : ''}
    <label class="option-row"><input type="radio" name="pdfMode" value="manual" checked>
      <span style="display:block"><strong>手動選科目與日期（建議）</strong>
      <span>逐份設定標題、科目（可雙科目）與日期。</span></span></label>
    <label class="option-row"><input type="radio" name="pdfMode" value="auto">
      <span style="display:block"><strong>依檔案時間自動分類</strong>
      <span>用檔案時間比對課表，日期也用檔案時間。下載的講義時間通常不可信，慎用。</span></span></label>
    <div class="row" id="pdfBatchRow">
      <select id="pdfBatchSubject" aria-label="整批科目">${subjectOptionsHtml()}</select>
      <input type="date" id="pdfBatchDate" value="${today}" aria-label="整批日期">
      <button class="btn small" id="pdfBatchApply">整批套用科目與日期</button>
    </div>
    <div class="pdf-import-list">${rows}</div></div>
    <div class="sheet-foot"><div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">匯入 ${pending.length} 份 PDF</button></div></div>`, { wide: true, cls: 'sheet-modal' });
  const syncMode = () => {
    const manual = root.querySelector('input[name=pdfMode]:checked').value === 'manual';
    root.querySelector('#pdfBatchRow').style.display = manual ? '' : 'none';
    root.querySelectorAll('.pdf-subject,.pdf-subject2,.pdf-date').forEach(el => { el.disabled = !manual; });
  };
  root.querySelectorAll('input[name=pdfMode]').forEach(r => r.onchange = syncMode);
  root.querySelector('#pdfBatchApply').onclick = () => {
    const subject = root.querySelector('#pdfBatchSubject').value;
    const date = root.querySelector('#pdfBatchDate').value;
    root.querySelectorAll('.pdf-subject').forEach(el => { el.value = subject; });
    if (date) root.querySelectorAll('.pdf-date').forEach(el => { el.value = date; });
    toast('已整批套用，可再逐份微調');
  };
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const manual = root.querySelector('input[name=pdfMode]:checked').value === 'manual';
    const rowEls = [...root.querySelectorAll('[data-pdf-row]')];
    close();
    let imported = 0;
    const counts = new Map();
    for (let i = 0; i < pending.length; i++) {
      const it = pending[i], row = rowEls[i];
      let subjectIds, primarySubjectId, captureTime, source;
      if (manual) {
        const s1 = row.querySelector('.pdf-subject').value;
        const s2 = row.querySelector('.pdf-subject2').value;
        subjectIds = [...new Set([s1, s2].filter(v => v && v !== 'unclassified'))];
        primarySubjectId = subjectIds[0] ?? null;
        const dateStr = row.querySelector('.pdf-date').value || today;
        captureTime = new Date(`${dateStr}T12:00:00`).getTime();
        source = 'pdf';
      } else {
        const when = new Date(it.file.lastModified || Date.now());
        const r = classify(when);
        subjectIds = r.subjectIds; primarySubjectId = r.primarySubjectId;
        captureTime = when.getTime(); source = 'file';
      }
      const item = {
        id: uid(), type: 'pdf',
        title: row.querySelector('.pdf-title-input').value.trim() || pdfTitleFromName(it.file.name),
        pageCount: it.pageCount, mime: 'application/pdf',
        blob: it.file, thumbBlob: it.thumbBlob,
        name: it.file.name, hash: it.hash,
        size: it.file.size, lastModified: it.file.lastModified || captureTime,
        importedAt: Date.now(), mediaId: null,
        semesterId: state.currentSemesterId,
        captureTime, source, subjectIds, primarySubjectId,
        manualOverride: manual, starred: false, note: '',
      };
      try {
        await db.photoPut(item); photos.push(item); imported++;
        for (const id of subjectIds) counts.set(id, (counts.get(id) || 0) + 1);
      } catch { toast('儲存空間不足，這份 PDF 存不進去'); }
    }
    const summary = [...counts.entries()]
      .map(([id, n]) => `${subjectById(id)?.name || ''} ${n} 份`).join('、');
    toast(`已匯入 ${imported} 份 PDF 筆記${summary ? `（${summary}）` : ''}`);
    render();
  };
}

/** PDF 閱讀器＋註記：翻頁、縮放（按鈕/捏合/點兩下）、畫筆/螢光筆/橡皮擦、
 *  復原/重做、顏色粗細、逐頁向量註記自動儲存（相對座標，不改原始 PDF）。 */
async function pdfViewer(p, listIds = []) {
  const names = p.subjectIds.map(x => subjectById(x)?.name).filter(Boolean).join('／') || '未分類';
  if (!p.annotations || typeof p.annotations !== 'object') p.annotations = {};
  const { root, close } = openModal(`<h2>${esc(p.title || pdfTitleFromName(p.name))} ${p.starred ? '★' : ''}</h2>
    <div class="pdf-viewer">
      <div class="pdf-toolbar" role="toolbar" aria-label="註記工具">
        <button class="btn small tool active" data-tool="hand" title="移動/縮放">✋ 移動</button>
        <button class="btn small tool" data-tool="pen" title="畫筆">✏️ 畫筆</button>
        <button class="btn small tool" data-tool="highlighter" title="螢光筆">🖍️ 螢光</button>
        <button class="btn small tool" data-tool="eraser" title="橡皮擦">🧽 橡皮</button>
        <span class="pdf-colors" role="group" aria-label="顏色">
          ${['#dc2626', '#2563eb', '#111827', '#059669', '#f59e0b'].map((c, i) =>
            `<button class="color-dot${i === 0 ? ' active' : ''}" data-color="${c}" style="background:${c}" aria-label="顏色 ${c}"></button>`).join('')}
        </span>
        <label class="muted small">粗細 <input type="range" id="pdfStrokeWidth" min="1" max="10" value="3" aria-label="筆畫粗細"></label>
        <button class="btn small" id="pdfUndo" disabled>↩ 復原</button>
        <button class="btn small" id="pdfRedo" disabled>↪ 重做</button>
        <button class="btn small danger-outline" id="pdfClearPage">清除本頁註記</button>
        <button class="btn small primary" id="pdfFullscreen" title="全螢幕閱讀/書寫">⛶ 全螢幕</button>
        <button class="btn small" id="pdfToolbarToggle" title="收合工具列" hidden>⌃</button>
      </div>
      <div class="lightbox-imgwrap pdf-pagewrap" id="pdfWrap">
        <div class="pdf-stage" id="pdfStage">
          <img id="pdfPageImg" alt="PDF 頁面" draggable="false">
          <canvas id="pdfAnnotCanvas"></canvas>
        </div>
        <button class="pdf-fs-exit" id="pdfFsExit" title="退出全螢幕" aria-label="退出全螢幕" hidden>✕</button>
        <div class="pdf-loading" id="pdfLoading">開啟 PDF 中…</div>
        <div class="zoombar" role="group" aria-label="縮放">
          <button id="pdfZoomOut" aria-label="縮小">−</button><span id="pdfZoomLabel">100%</span><button id="pdfZoomIn" aria-label="放大">＋</button>
        </div>
      </div>
      <div class="row pdf-pager">
        <button class="btn small" id="pdfPrev">← 上一頁</button>
        <span class="badge" id="pdfPageLabel">– / ${p.pageCount || '–'}</span>
        <button class="btn small" id="pdfNext">下一頁 →</button>
        <div class="spacer"></div>
        <span class="badge">${esc(names)}</span>
        <span class="badge">${fmtDate(p.captureTime)}</span>
        <span class="badge">PDF 筆記</span>
        ${p.manualOverride ? '<span class="badge">手動歸屬</span>' : ''}
      </div>
      <p class="zoom-hint">選畫筆後直接在頁面上寫字、畫圖、算公式，逐頁自動儲存到 App 裡，不會改到你原本的 PDF 檔；雙指捏合放大，放大後書寫座標自動對應。
      註記是向量筆畫，存在本機且包含在完整備份裡，不改原始 PDF 檔。</p>
      <div id="pdfModulePrompt"></div>
    </div>
    <div class="field"><label>標題</label>
      <input id="pdfTitleInput" value="${esc(p.title || pdfTitleFromName(p.name))}"></div>
    <div class="field"><label>考前複習備註</label>
      <textarea id="pdfNote" rows="2" placeholder="例如：第 3 頁公式期末會考">${esc(p.note || '')}</textarea></div>
    <div class="lb-fields">
      <div class="field"><label>改歸屬科目</label>
        <select id="pdfSubject">${subjectOptionsHtml(p.primarySubjectId || '')}</select></div>
      <div class="field"><label>日期</label>
        <input type="date" id="pdfDate" value="${localDateKey(new Date(p.captureTime))}"></div>
    </div>
    <div class="actions">
      <button class="btn danger" data-act="delete">刪除這張</button>
      <button class="btn" data-act="star">${p.starred ? '取消星號' : '標記重點'}</button>
      <button class="btn" data-act="cancel">關閉</button>
      <button class="btn primary" data-act="save">儲存</button>
    </div>`, { wide: true });

  const img = root.querySelector('#pdfPageImg');
  const wrap = root.querySelector('#pdfWrap');
  const stage = root.querySelector('#pdfStage');
  const canvas = root.querySelector('#pdfAnnotCanvas');
  const ctx = canvas.getContext('2d');
  const loading = root.querySelector('#pdfLoading');
  const pageLabel = root.querySelector('#pdfPageLabel');
  let doc = null, page = 0, pageCount = p.pageCount || 0, renderSeq = 0;
  let zoom = 1, tx = 0, ty = 0, pageUrl = null;
  let tool = 'hand', color = '#dc2626';
  const undoStack = [], redoStack = [];
  const pageStrokes = () => p.annotations[String(page)] || [];
  const syncUndoButtons = () => {
    root.querySelector('#pdfUndo').disabled = !undoStack.length;
    root.querySelector('#pdfRedo').disabled = !redoStack.length;
  };
  let saveTimer = null;
  const persistAnnotations = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { db.photoPut(p).catch(() => {}); }, 250);
  };
  const drawStroke = (stroke, w, h) => {
    if (!stroke.points?.length) return;
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (stroke.tool === 'eraser') {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0,0,0,1)';
      ctx.lineWidth = Math.max(6, stroke.width * w * 4);
    } else if (stroke.tool === 'highlighter') {
      ctx.globalCompositeOperation = 'multiply';
      ctx.globalAlpha = 0.38;
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = Math.max(8, stroke.width * w * 5);
    } else {
      ctx.strokeStyle = stroke.color;
      ctx.lineWidth = Math.max(1.2, stroke.width * w);
    }
    ctx.beginPath();
    stroke.points.forEach(([x, y], i) => {
      if (i === 0) ctx.moveTo(x * w, y * h); else ctx.lineTo(x * w, y * h);
    });
    if (stroke.points.length === 1) {
      const [x, y] = stroke.points[0];
      ctx.lineTo(x * w + 0.1, y * h + 0.1);
    }
    ctx.stroke();
    ctx.restore();
  };
  const redrawAnnotations = () => {
    const w = canvas.width, h = canvas.height;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    for (const stroke of pageStrokes()) drawStroke(stroke, w, h);
  };
  const fitCanvasToImage = () => {
    // canvas 內部解析度跟顯示尺寸走（上限 1600 寬），CSS 尺寸與圖片完全重疊
    const displayW = img.clientWidth, displayH = img.clientHeight;
    if (!displayW || !displayH) return;
    const scale = Math.min(2, 1600 / displayW);
    canvas.width = Math.round(displayW * scale);
    canvas.height = Math.round(displayH * scale);
    canvas.style.width = `${displayW}px`;
    canvas.style.height = `${displayH}px`;
    stage.style.width = `${displayW}px`;
    stage.style.height = `${displayH}px`;
    redrawAnnotations();
  };
  img.addEventListener('load', fitCanvasToImage);
  const applyZoom = () => {
    zoom = Math.min(4, Math.max(1, zoom));
    if (zoom === 1) { tx = 0; ty = 0; }
    const maxX = Math.max(0, (stage.clientWidth * zoom - wrap.clientWidth) / 2);
    const maxY = Math.max(0, (stage.clientHeight * zoom - wrap.clientHeight) / 2);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
    stage.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
    root.querySelector('#pdfZoomLabel').textContent = `${Math.round(zoom * 100)}%`;
  };
  const renderPage = async () => {
    if (!doc) return;
    const seq = ++renderSeq;
    loading.hidden = false; loading.textContent = '渲染頁面中…';
    try {
      const width = Math.min(1800, Math.max(900, wrap.clientWidth * 2));
      const blob = await doc.renderPage(page, width);
      if (seq !== renderSeq) return;
      if (pageUrl) URL.revokeObjectURL(pageUrl);
      pageUrl = URL.createObjectURL(blob);
      img.src = pageUrl;
      pageLabel.textContent = `${page + 1} / ${pageCount}`;
      root.querySelector('#pdfPrev').disabled = page <= 0;
      root.querySelector('#pdfNext').disabled = page >= pageCount - 1;
      zoom = 1; applyZoom();
      if (img.complete) fitCanvasToImage();
    } catch (err) {
      if (seq === renderSeq) loading.textContent = `這一頁開啟失敗：${err.message || err}`;
      return;
    }
    loading.hidden = true;
  };
  root.querySelector('#pdfPrev').onclick = () => { if (page > 0) { page--; renderPage(); } };
  root.querySelector('#pdfNext').onclick = () => { if (page < pageCount - 1) { page++; renderPage(); } };
  root.querySelector('#pdfZoomIn').onclick = e => { e.stopPropagation(); zoom *= 1.5; applyZoom(); };
  root.querySelector('#pdfZoomOut').onclick = e => { e.stopPropagation(); zoom /= 1.5; applyZoom(); };
  root.querySelectorAll('[data-tool]').forEach(btn => btn.onclick = () => {
    tool = btn.dataset.tool;
    root.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('active', b === btn));
    canvas.style.touchAction = tool === 'hand' ? 'none' : 'none';
    wrap.style.cursor = tool === 'hand' ? 'grab' : 'crosshair';
  });
  root.querySelectorAll('[data-color]').forEach(btn => btn.onclick = () => {
    color = btn.dataset.color;
    root.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('active', b === btn));
    if (tool === 'hand' || tool === 'eraser') {
      root.querySelector('[data-tool=pen]').click();
    }
  });
  root.querySelector('#pdfUndo').onclick = () => {
    const last = undoStack.pop();
    if (!last) return;
    const strokes = pageStrokes();
    const idx = strokes.lastIndexOf(last.stroke);
    if (last.page === page && idx >= 0) strokes.splice(idx, 1);
    else if (p.annotations[String(last.page)]) {
      const arr = p.annotations[String(last.page)];
      const i2 = arr.lastIndexOf(last.stroke);
      if (i2 >= 0) arr.splice(i2, 1);
    }
    redoStack.push(last);
    redrawAnnotations(); persistAnnotations(); syncUndoButtons();
  };
  root.querySelector('#pdfRedo').onclick = () => {
    const item = redoStack.pop();
    if (!item) return;
    if (!p.annotations[String(item.page)]) p.annotations[String(item.page)] = [];
    p.annotations[String(item.page)].push(item.stroke);
    undoStack.push(item);
    redrawAnnotations(); persistAnnotations(); syncUndoButtons();
  };
  root.querySelector('#pdfClearPage').onclick = async () => {
    if (!pageStrokes().length) return toast('本頁還沒有註記');
    if (!await confirmModal('清除本頁註記', `確定清除第 ${page + 1} 頁的全部註記？原始 PDF 不受影響。`, '清除')) return;
    p.annotations[String(page)] = [];
    redrawAnnotations(); persistAnnotations();
    toast('本頁註記已清除');
  };

  // 指標：雙指=縮放/平移；單指依工具書寫或平移。座標換算到頁面相對座標，縮放不錯位。
  const pointers = new Map();
  let pinchDist = 0, lastTap = 0, moved = 0, currentStroke = null;
  const toPagePoint = e => {
    const rect = canvas.getBoundingClientRect();
    return [
      Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
      Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)),
    ];
  };
  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('.zoombar,#pdfFsExit')) return;
    wrap.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = 0;
    if (pointers.size === 1) swipeStart = { x: e.clientX, y: e.clientY };
    if (pointers.size === 2) {
      currentStroke = null; // 雙指改縮放，放棄未完成筆畫
      redrawAnnotations();
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    } else if (pointers.size === 1 && tool !== 'hand' && doc) {
      const widthInput = Number(root.querySelector('#pdfStrokeWidth').value) || 3;
      currentStroke = {
        tool, color,
        width: widthInput / 1000, // 相對頁寬
        points: [toPagePoint(e)],
      };
      drawStroke(currentStroke, canvas.width, canvas.height);
    }
  });
  wrap.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) zoom *= dist / pinchDist;
      pinchDist = dist; tx += dx / 2; ty += dy / 2;
      applyZoom();
    } else if (pointers.size === 1 && currentStroke) {
      const pt = toPagePoint(e);
      const last = currentStroke.points[currentStroke.points.length - 1];
      if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) > 0.0015) {
        currentStroke.points.push(pt);
        redrawAnnotations();
        drawStroke(currentStroke, canvas.width, canvas.height);
      }
    } else if (pointers.size === 1 && zoom > 1) {
      tx += dx; ty += dy; applyZoom();
    }
  });
  const endPointer = e => {
    const wasTap = pointers.size === 1 && moved < 8 && tool === 'hand';
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (currentStroke && pointers.size === 0) {
      if (!p.annotations[String(page)]) p.annotations[String(page)] = [];
      p.annotations[String(page)].push(currentStroke);
      undoStack.push({ page, stroke: currentStroke });
      redoStack.length = 0;
      currentStroke = null;
      redrawAnnotations(); persistAnnotations(); syncUndoButtons();
    }
    if (wasTap && e.type === 'pointerup') {
      const now = Date.now();
      if (now - lastTap < 320) { zoom = zoom > 1 ? 1 : 2.5; applyZoom(); lastTap = 0; }
      else lastTap = now;
    }
  };
  wrap.addEventListener('pointerup', endPointer);
  wrap.addEventListener('pointercancel', endPointer);

  // 全螢幕：頁面佔滿螢幕專心書寫。APK 走原生 immersive 隱藏系統列，
  // 網頁版用 Fullscreen API，不支援/失敗就只切 CSS 版面。
  const fsBtn = root.querySelector('#pdfFullscreen');
  const fsExitBtn = root.querySelector('#pdfFsExit');
  const toolbar = root.querySelector('.pdf-toolbar');
  const toolbarToggle = root.querySelector('#pdfToolbarToggle');
  let pdfFs = false, usedNativeFs = false;
  const refitAfterLayout = () => requestAnimationFrame(() =>
    requestAnimationFrame(() => { fitCanvasToImage(); applyZoom(); }));
  const setPdfFullscreen = async on => {
    if (on === pdfFs) return;
    pdfFs = on;
    root.classList.toggle('pdf-fs', on);
    fsExitBtn.hidden = !on;
    toolbarToggle.hidden = !on;
    if (!on) { toolbar.classList.remove('collapsed'); toolbarToggle.textContent = '⌃'; }
    if (window.AndroidBridge && typeof AndroidBridge.setImmersive === 'function') {
      try { AndroidBridge.setImmersive(on); } catch { /* 舊版 APK 沒有就只切版面 */ }
    } else if (on) {
      try { await root.requestFullscreen(); usedNativeFs = true; }
      catch { usedNativeFs = false; }
    } else if (usedNativeFs && document.fullscreenElement) {
      usedNativeFs = false;
      try { await document.exitFullscreen(); } catch { /* ignore */ }
    }
    refitAfterLayout();
  };
  fsBtn.onclick = () => setPdfFullscreen(true);
  fsExitBtn.onclick = () => setPdfFullscreen(false);
  toolbarToggle.onclick = () => {
    const collapsed = toolbar.classList.toggle('collapsed');
    toolbarToggle.textContent = collapsed ? '⌄' : '⌃';
    toolbarToggle.title = collapsed ? '展開工具列' : '收合工具列';
  };
  const onFsChange = () => {
    // 使用者用 Esc/手勢退出瀏覽器全螢幕時，版面一起退回來
    if (pdfFs && usedNativeFs && !document.fullscreenElement) {
      usedNativeFs = false;
      setPdfFullscreen(false);
    } else if (pdfFs) refitAfterLayout();
  };
  document.addEventListener('fullscreenchange', onFsChange);
  const onResize = () => { fitCanvasToImage(); applyZoom(); };
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);

  const cleanup = () => {
    document.removeEventListener('fullscreenchange', onFsChange);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    if (pdfFs) setPdfFullscreen(false);
    clearTimeout(saveTimer);
    db.photoPut(p).catch(() => {});
    if (doc) doc.close();
    if (pageUrl) URL.revokeObjectURL(pageUrl);
  };
  const closeAll = () => { cleanup(); close(); render(); };
  root.querySelector('[data-act=cancel]').onclick = closeAll;
  root.querySelector('[data-act=star]').onclick = async () => {
    p.starred = !p.starred; await db.photoPut(p); if (p.starred) await addLearnProgress(p.id + ':star'); closeAll();
    toast(p.starred ? '已標記重點' : '已取消星號'); render();
  };
  root.querySelector('[data-act=delete]').onclick = async () => {
    if (!await confirmModal('刪除 PDF 筆記', '只刪除 App 內的副本（含註記），不影響你原本的 PDF 檔。確定嗎？', '刪除')) return;
    await deletePhoto(p.id); closeAll(); toast('已刪除'); render();
  };
  root.querySelector('[data-act=save]').onclick = async () => {
    p.title = root.querySelector('#pdfTitleInput').value.trim() || pdfTitleFromName(p.name);
    const newPdfNote = root.querySelector('#pdfNote').value.trim();
    if (newPdfNote && newPdfNote !== p.note) await addLearnProgress(p.id + ':note');
    p.note = newPdfNote;
    const target = root.querySelector('#pdfSubject').value;
    const currentPrimary = p.primarySubjectId || 'unclassified';
    if (target !== currentPrimary) {
      p.subjectIds = target === 'unclassified' ? [] : [target];
      p.primarySubjectId = target === 'unclassified' ? null : target;
      p.manualOverride = true;
    }
    const dateStr = root.querySelector('#pdfDate').value;
    if (dateStr) {
      const t = new Date(`${dateStr}T12:00:00`).getTime();
      if (Number.isFinite(t)) p.captureTime = t;
    }
    await db.photoPut(p); closeAll(); toast('已儲存'); render();
  };

  const startReading = async () => {
    loading.hidden = false;
    loading.textContent = hasNativePdf() ? '開啟 PDF 中…' : '下載 PDF 閱讀模組中…';
    try {
      doc = await openPdfDocument(p.blob);
      pageCount = doc.pageCount;
      if (p.pageCount !== pageCount) { p.pageCount = pageCount; db.photoPut(p).catch(() => {}); }
      if (!p.thumbBlob) {
        try { p.thumbBlob = await doc.renderPage(0, 360); await db.photoPut(p); } catch { /* 縮圖失敗不擋閱讀 */ }
      }
      root.querySelector('#pdfModulePrompt').innerHTML = '';
      await renderPage();
    } catch (err) {
      loading.textContent = `PDF 開啟失敗：${err.message || err}`;
    }
  };
  if (pdfModuleReady()) {
    startReading();
  } else {
    loading.hidden = true;
    root.querySelector('#pdfModulePrompt').innerHTML = `
      <div class="panel" style="margin-top:.8rem">
        <strong>PDF 閱讀模組（選填下載）</strong>
        <p class="muted small">開啟 PDF 需要下載閱讀模組（${PDF_MODULE_SIZE}），下載後快取、之後離線可用，
        可在設定清除釋放空間。PDF 與註記只存在本機，不上傳。</p>
        <button class="btn primary" id="pdfDownloadModuleBtn">下載模組並開啟（${PDF_MODULE_SIZE}）</button>
      </div>`;
    root.querySelector('#pdfDownloadModuleBtn').onclick = startReading;
  }
}

// 燈箱
function lightbox(id, listIds = []) {
  const p = photos.find(x => x.id === id);
  if (!p) return;
  const names = p.subjectIds.map(x => subjectById(x)?.name).filter(Boolean).join('／') || '未分類';
  const idx = listIds.indexOf(id);
  const counter = idx >= 0 && listIds.length > 1 ? ` <span class="badge">${idx + 1}/${listIds.length}</span>` : '';
  const dtLocal = new Date(p.captureTime - new Date(p.captureTime).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const { root, close } = openModal(`<h2>${esc(names)} ${p.starred ? '★' : ''}${counter}</h2>
    <div class="lightbox-imgwrap" id="lbWrap"><img id="lbImg" src="${photoUrl(p)}" alt="課堂照片原圖" draggable="false">
      <div class="zoombar" role="group" aria-label="縮放">
        <button id="zoomOut" aria-label="縮小">−</button><span id="zoomLabel">100%</span><button id="zoomIn" aria-label="放大">＋</button>
      </div>
    </div>
    <p class="zoom-hint">100% 時左右滑換照片；雙指捏合或點兩下放大原圖，放大後可拖曳移動，再點兩下還原。</p>
    <div class="row" style="margin:.5rem 0">
      <span class="badge">${fmtDateTime(p.captureTime)}</span>
      <span class="badge">${SOURCE_LABEL[p.source] || p.source}</span>
      ${p.manualOverride ? '<span class="badge">手動歸屬</span>' : ''}
    </div>
    <div class="field"><label>考前複習備註</label>
      <textarea id="lbNote" rows="2" placeholder="例如：這頁公式期末會考">${esc(p.note || '')}</textarea></div>
    <div class="lb-fields">
      <div class="field"><label>改歸屬科目</label>
        <select id="lbSubject"><option value="unclassified">未分類</option>
        ${visibleSubjects().map(s => `<option value="${s.id}" ${p.primarySubjectId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
      <div class="field"><label>微調拍攝時間</label>
        <input type="datetime-local" id="lbTime" value="${dtLocal}"></div>
    </div>
    <div class="actions">
      <button class="btn danger" data-act="delete">刪除這張</button>
      <button class="btn" data-act="star">${p.starred ? '取消星號' : '標記重點'}</button>
      <button class="btn" data-act="cancel">關閉</button>
      <button class="btn primary" data-act="save">儲存</button>
    </div>`, { wide: true });
  const img = root.querySelector('#lbImg');
  const wrap = root.querySelector('#lbWrap');
  img.onerror = () => {
    wrap.innerHTML = `<div style="padding:2.5rem 1.5rem;text-align:center">
      <p style="margin:0 0 .4rem;font-weight:700">此照片已被刪除</p>
      <p class="muted small" style="margin:0 0 1rem">相簿原圖不在了，課匣只剩縮圖紀錄。可以直接刪掉這張。</p>
      <button class="btn danger" id="lbGoneDelete">刪掉這張</button></div>`;
    wrap.querySelector('#lbGoneDelete').onclick = async () => {
      await deletePhoto(p.id); close(); toast('已刪除'); render();
    };
  };
  // 雙指捏合縮放＋拖曳平移＋點兩下切換（Pointer Events，手機/桌面共用）
  let zoom = 1, tx = 0, ty = 0;
  const clampPan = () => {
    const maxX = Math.max(0, (img.clientWidth * zoom - wrap.clientWidth) / 2);
    const maxY = Math.max(0, (img.clientHeight * zoom - wrap.clientHeight) / 2);
    tx = Math.min(maxX, Math.max(-maxX, tx));
    ty = Math.min(maxY, Math.max(-maxY, ty));
  };
  const applyZoom = () => {
    zoom = Math.min(6, Math.max(1, zoom));
    if (zoom === 1) { tx = 0; ty = 0; }
    clampPan();
    img.style.transform = `translate(${tx}px, ${ty}px) scale(${zoom})`;
    root.querySelector('#zoomLabel').textContent = `${Math.round(zoom * 100)}%`;
  };
  const setZoom = z => { zoom = z; applyZoom(); };
  root.querySelector('#zoomIn').onclick = e => { e.stopPropagation(); setZoom(zoom * 1.5); };
  root.querySelector('#zoomOut').onclick = e => { e.stopPropagation(); setZoom(zoom / 1.5); };
  const pointers = new Map();
  let pinchDist = 0, lastTap = 0, moved = 0, swipeStart = null;
  wrap.addEventListener('pointerdown', e => {
    if (e.target.closest('.zoombar')) return;
    wrap.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved = 0;
    if (pointers.size === 1) swipeStart = { x: e.clientX, y: e.clientY };
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
  });
  wrap.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) zoom *= dist / pinchDist;
      pinchDist = dist;
      tx += dx / 2; ty += dy / 2;
      applyZoom();
    } else if (pointers.size === 1 && zoom > 1) {
      tx += dx; ty += dy;
      applyZoom();
    }
  });
  const endPointer = e => {
    const wasTap = pointers.size === 1 && moved < 8;
    if (e.type === 'pointerup' && zoom === 1 && swipeStart && pointers.size === 1 && idx >= 0) {
      const dx = e.clientX - swipeStart.x, dy = e.clientY - swipeStart.y;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
        const next = listIds[idx + (dx < 0 ? 1 : -1)];
        swipeStart = null; pointers.delete(e.pointerId);
        if (next) {
          const noteEl = root.querySelector('#lbNote');
          if (noteEl && noteEl.value.trim() !== (p.note || '')) { p.note = noteEl.value.trim(); db.photoPut(p); }
          close(); openItem(next, listIds);
        }
        else toast(dx < 0 ? '已經是最後一張' : '已經是第一張');
        return;
      }
    }
    swipeStart = null;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (wasTap && e.type === 'pointerup') {
      const now = Date.now();
      if (now - lastTap < 320) { setZoom(zoom > 1 ? 1 : 2.5); lastTap = 0; }
      else lastTap = now;
    }
  };
  wrap.addEventListener('pointerup', endPointer);
  wrap.addEventListener('pointercancel', endPointer);
  wrap.addEventListener('wheel', e => {
    e.preventDefault();
    setZoom(zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
  }, { passive: false });
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=star]').onclick = async () => {
    p.starred = !p.starred; await db.photoPut(p); if (p.starred) await addLearnProgress(p.id + ':star'); close(); toast(p.starred ? '已標記重點' : '已取消星號'); render();
  };
  root.querySelector('[data-act=delete]').onclick = async () => {
    if (!await confirmModal('刪除照片', '只刪除 App 內的副本，不影響相簿原圖。確定嗎？', '刪除')) return;
    await deletePhoto(p.id); close(); toast('已刪除'); render();
  };
  root.querySelector('[data-act=save]').onclick = async () => {
    const newLbNote = root.querySelector('#lbNote').value.trim();
    if (newLbNote && newLbNote !== p.note) await addLearnProgress(p.id + ':note');
    p.note = newLbNote;
    const target = root.querySelector('#lbSubject').value;
    const newTime = new Date(root.querySelector('#lbTime').value).getTime();
    const timeChanged = Number.isFinite(newTime) && Math.abs(newTime - p.captureTime) > 1000;
    if (timeChanged) { p.captureTime = newTime; p.source = 'manual'; }
    const currentPrimary = p.primarySubjectId || 'unclassified';
    if (target !== currentPrimary) {
      p.subjectIds = target === 'unclassified' ? [] : [target];
      p.primarySubjectId = target === 'unclassified' ? null : target;
      p.manualOverride = true;
    } else if (timeChanged && !p.manualOverride) {
      const r = classify(new Date(p.captureTime));
      p.subjectIds = r.subjectIds; p.primarySubjectId = r.primarySubjectId;
    }
    await db.photoPut(p); close(); toast('已儲存'); render();
  };
}

// 體驗範例（科目名用真實課程名，不含老師姓名；照片為程式產生的模擬圖）
const DEMO_SCHEDULE = [
  // [weekday, period, [subjects]] — 完整一週示範課表（週一至週五第 1–8 節，僅週三、週五第 8 節無課）
  [1, 1, ['基本電學']], [1, 2, ['基電實習', '工配實習']], [1, 3, ['基電實習', '工配實習']],
  [1, 4, ['基電實習', '工配實習']], [1, 5, ['基電實習', '工配實習']],
  [1, 6, ['基電實習', '工配實習']], [1, 7, ['基電實習', '工配實習']], [1, 8, ['專業課輔A']],
  [2, 1, ['數學']], [2, 2, ['數學']], [2, 3, ['國語文']], [2, 4, ['國語文']],
  [2, 5, ['英語文']], [2, 6, ['英語文']], [2, 7, ['資訊科技']], [2, 8, ['專業課輔B']],
  [3, 1, ['物理']], [3, 2, ['物理']], [3, 3, ['基本電學']], [3, 4, ['基本電學']],
  [3, 5, ['體育']], [3, 6, ['體育']], [3, 7, ['音樂']],
  [4, 1, ['健康與護理']], [4, 2, ['全民國防教育']], [4, 3, ['歷史']], [4, 4, ['歷史']],
  [4, 5, ['程式語言']], [4, 6, ['程式語言']], [4, 7, ['國語文']], [4, 8, ['國文課輔']],
  [5, 1, ['生活英語會話']], [5, 2, ['生活英語會話']], [5, 3, ['數學']], [5, 4, ['數學']],
  [5, 5, ['班會']], [5, 6, ['週會社團']], [5, 7, ['週會社團']],
];
async function loadDemo() {
  const entries = DEMO_SCHEDULE.map(([weekday, period, names]) => ({
    weekday, start: DEFAULT_PERIODS[period - 1].start, end: DEFAULT_PERIODS[period - 1].end,
    subjectNames: names, primaryName: names[0],
  }));
  await applyScheduleEntries(entries, state.slots.length ? 'merge' : 'replace');
  // 產生 4 張模擬筆記圖，拍攝時間設在對應時段內，示範自動分類（含雙標籤）
  const samples = [[1, 1, '基本電學'], [1, 2, '實習筆記'], [2, 3, '國語文'], [4, 5, '程式語言']];
  for (const [weekday, period, title] of samples) {
    const canvas = document.createElement('canvas'); canvas.width = 960; canvas.height = 640;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#1d2b26'; ctx.fillRect(0, 0, 960, 640);
    ctx.fillStyle = '#eef3ee'; ctx.font = 'bold 54px sans-serif';
    ctx.fillText(`${title}（模擬筆記）`, 60, 110);
    ctx.strokeStyle = 'rgba(238,243,238,.35)'; ctx.lineWidth = 2;
    for (let y = 190; y < 600; y += 64) { ctx.beginPath(); ctx.moveTo(60, y); ctx.lineTo(900, y); ctx.stroke(); }
    ctx.fillStyle = '#c4d2c6'; ctx.font = '34px sans-serif';
    ctx.fillText('這是示範用的模擬黑板照片', 60, 175);
    ctx.fillText('匯入真實照片後會依課表自動分類', 60, 303);
    const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.9));
    const d = new Date(); d.setHours(0, 0, 0, 0);
    while (weekdayOf(d) !== weekday) d.setDate(d.getDate() - 1); // 最近的該星期
    const [h, m] = DEFAULT_PERIODS[period - 1].start.split(':').map(Number);
    d.setHours(h, m + 20, 0, 0);
    const r = classify(d);
    const photo = { id: uid(), blob, thumbBlob: blob, name: `demo-${title}.jpg`, semesterId: state.currentSemesterId,
      captureTime: d.getTime(), source: 'demo', subjectIds: r.subjectIds,
      primarySubjectId: r.primarySubjectId, manualOverride: false, starred: title === '基本電學', note: '' };
    await db.photoPut(photo); photos.push(photo);
  }
  toast('範例已載入：示範課表＋4 張模擬筆記');
  navigate('home');
}

// 首次開啟
function onboarding() {
  const { root, close } = openModal(`<h2>歡迎使用課匣</h2>
    <p>先匯入你的每週課表，之後匯入黑板／PPT 照片時，就會依拍攝時間自動分到對應科目。</p>
    <p class="muted small">照片與課表只存在這台裝置，不上傳、不需帳號。</p>
    <p class="muted small">之後換手機，用設定裡的「完整備份」匯出再還原即可轉移。</p>
    <div class="field"><button class="btn primary" id="obImage" style="width:100%">從課表圖片匯入</button></div>
    <div class="field"><button class="btn" id="obFile" style="width:100%">從 CSV／JSON 匯入</button></div>
    <div class="field"><button class="btn" id="obManual" style="width:100%">手動填課表</button></div>
    <div class="field"><button class="btn" id="obDemo" style="width:100%">載入體驗範例先玩玩看</button></div>
    <div class="actions"><button class="btn ghost" data-act="skip">先逛逛，之後再匯入</button></div>`);
  const done = async fn => { state.settings.onboarded = true; await saveState(); close(); fn && fn(); };
  root.querySelector('#obImage').onclick = () => done(ocrExplainModal);
  root.querySelector('#obFile').onclick = () => done(() => $('#scheduleFileInput').click());
  root.querySelector('#obManual').onclick = () => done(() => scheduleConfirmGrid(null, '手動填課表'));
  root.querySelector('#obDemo').onclick = () => done(loadDemo);
  root.querySelector('[data-act=skip]').onclick = () => done();
}

// 每日提醒（網頁版：頁面開著時的最佳努力通知；Android 版走原生排程）
setInterval(() => {
  if (hasNativeReminder() || !state.settings.reminderEnabled) return;
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const todayKey = localDateKey(now);
  if (hhmm === state.settings.reminderTime && state.settings.lastNotified !== todayKey
      && !state.checkins.includes(todayKey)) {
    state.settings.lastNotified = todayKey; saveState();
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('課匣：每日簽到', { body: '匯入今天拍的課堂照片，順便複習重點吧！' });
    } else toast('提醒：今天還沒簽到，匯入今天的課堂照片吧');
  }
}, 30000);

// 初始化
// Service Worker 註冊與更新提示（網頁版）
// 新版 SW 安裝後停在 waiting，不自動接管，避免新舊 JS/CSS 混載；
// 顯示更新橫幅，使用者點更新才 SKIP_WAITING 並整組切換後重新載入。
// APK WebView 資產由 App 內建、更新走覆蓋安裝，此流程不影響 APK。
function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !location.protocol.startsWith('http')) return;
  let reloading = false;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return; // 首次安裝 claim 不重新載入
    reloading = true;
    location.reload();
  });
  const showUpdate = worker => {
    const banner = $('#updateBanner');
    if (!banner || !worker) return;
    banner.hidden = false;
    $('#updateLaterBtn').onclick = () => { banner.hidden = true; };
    $('#updateNowBtn').onclick = () => {
      banner.hidden = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    };
  };
  navigator.serviceWorker.register('sw.js').then(reg => {
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) showUpdate(worker);
      });
    });
    reg.update().catch(() => {});
  }).catch(() => {});
}

async function init() {
  const saved = await db.kvGet('state');
  if (saved) state = { ...state, ...saved, settings: { ...state.settings, ...(saved.settings || {}) } };
  state.settings.importRange = normalizeImportRange(state.settings.importRange);
  Object.assign(state.settings, normalizeDataSafetySettings(state.settings));
  applyTheme(state.settings.theme, { save: false }); applyAppearance({ save: false }); applyI18n(currentLang(state.settings));
  // 學期工作區遷移：舊版資料自動包成第一個學期「本學期」，不遺失
  const migrated = migrateToSemesters(saved || state);
  state.semesters = migrated.semesters;
  state.currentSemesterId = migrated.currentSemesterId;
  loadSemesterMirrors();
  photos = await db.photoGetAll();
  const assigned = assignLegacyPhotos(photos, state.currentSemesterId, state.semesters.map(x => x.id));
  photos = assigned.photos;
  for (const changed of assigned.changed) await db.photoPut(changed);
  if (saved && !saved.semesters) await saveState(); // 寫回遷移後的結構
  if (db.usingMemoryFallback) $('#memoryNotice').hidden = false;
  // 請求持久儲存（防系統回收本機資料）；失敗不影響使用，狀態顯示在設定頁
  db.requestPersistentStorage().then(r => { persistState = r; }).catch(() => {});
  syncNativeReminder(false); // 更新整週通知內文並重排（不請求權限）
  navigate('home');
  if (hasNativeReminder()) {
    try {
      const view = AndroidBridge.consumeOpenView();
      if (view === 'today') navigate('today');
    } catch { /* 舊版外殼無此方法 */ }
  }
  if (!state.settings.onboarded && !state.subjects.length) onboarding();
  registerServiceWorker();
}
$('#importPhotosBtn').onclick = () => $('#photoInput').click();
$('#photoInput').onchange = e => { importPhotoFiles(e.target.files); e.target.value = ''; };
$('#pdfInput').onchange = e => { importPdfFiles(e.target.files); e.target.value = ''; };
$('#scheduleImageInput').onchange = e => { if (e.target.files[0]) handleScheduleImage(e.target.files[0]); e.target.value = ''; };
$('#scheduleFileInput').onchange = e => { if (e.target.files[0]) handleScheduleFile(e.target.files[0]); e.target.value = ''; };
$('#configInput').onchange = e => { if (e.target.files[0]) handleScheduleFile(e.target.files[0]); e.target.value = ''; };
$('#backupInput').onchange = e => { if (e.target.files[0]) restoreBackupFlow(e.target.files[0]); e.target.value = ''; };
let dragDepth = 0;
const isFileDrag = e => [...(e.dataTransfer?.types || [])].includes('Files');
const canDrag = () => window.matchMedia('(pointer:fine)').matches;
const hideDropHint = () => { dragDepth = 0; $('#dropHint').hidden = true; };
window.addEventListener('dragenter', e => {
  if (!canDrag() || !isFileDrag(e)) return;
  e.preventDefault(); dragDepth++; $('#dropHint').hidden = false;
});
window.addEventListener('dragover', e => { if (canDrag() && isFileDrag(e)) e.preventDefault(); });
window.addEventListener('dragleave', e => {
  if (!canDrag() || !isFileDrag(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 || !e.relatedTarget) hideDropHint();
});
window.addEventListener('dragend', hideDropHint);
window.addEventListener('drop', e => {
  e.preventDefault(); hideDropHint();
  const dropped = [...(e.dataTransfer?.files || [])];
  const pdfs = dropped.filter(f => isPdfFile(f.name, f.type));
  const images = dropped.filter(f => !isPdfFile(f.name, f.type));
  if (images.length) importPhotoFiles(images);
  if (pdfs.length) importPdfFiles(pdfs);
  if (dropped.length && !images.length && !pdfs.length) {
    toast('目前只支援照片與 PDF 筆記，Word／PowerPoint 請先轉成 PDF');
  }
});
init();
