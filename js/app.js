import {
  WEEKDAY_NAMES, DEFAULT_PERIODS, classifyPhoto, shouldReclassify,
  scheduleToCsv, parseScheduleCsv, buildConfigExport, parseConfigImport,
  computeStreak, localDateKey, parseExifDateTimeOriginal, weekdayOf, timeToMinutes,
} from './core.js';
import * as db from './db.js';
import { recognizeImage, mapWordsToCells, clearOcrCache } from './ocr.js';

const COLORS = ['#4f46e5', '#0891b2', '#059669', '#d97706', '#dc2626', '#db2777', '#7c3aed', '#2563eb', '#65a30d'];
const EMOJIS = ['📘', '🧮', '🔬', '⚡', '💻', '🌏', '🎨', '🏃', '🎵', '📖', '🧪', '🛠️'];
const SOURCE_LABEL = { exif: 'EXIF 拍攝時間', file: '檔案時間', demo: '模擬時間', manual: '手動調整' };

let state = {
  subjects: [], slots: [], checkins: [],
  settings: { buffer: 10, quality: 'original', reminderTime: '20:00', onboarded: false, lastNotified: '' },
};
let photos = []; // {id, blob, thumbBlob, captureTime(ms), source, subjectIds, primarySubjectId, manualOverride, starred, note, name}
const urlCache = new Map();
const ui = {
  view: 'home', subjectId: null, search: '', sortDesc: true,
  batch: false, selected: new Set(), weekdayTab: Math.min(weekdayOf(new Date()), 6),
};

const $ = sel => document.querySelector(sel);
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const subjectById = id => state.subjects.find(s => s.id === id);
const subjectsMap = () => Object.fromEntries(state.subjects.map(s => [s.id, s]));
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
async function saveState() { await db.kvSet('state', state); }
function photoUrl(p, thumb = false) {
  const key = p.id + (thumb ? ':t' : '');
  if (!urlCache.has(key)) urlCache.set(key, URL.createObjectURL(thumb && p.thumbBlob ? p.thumbBlob : p.blob));
  return urlCache.get(key);
}
function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function fmtDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}（${WEEKDAY_NAMES[weekdayOf(d) - 1]}）`;
}

// ---------- Modal ----------
function openModal(html, { wide = false } = {}) {
  const root = $('#modalRoot');
  root.innerHTML = `<div class="modal-back"><div class="modal${wide ? ' wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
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

// ---------- 導覽 ----------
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
  else if (ui.view === 'starred') v.innerHTML = starredHtml(), bindPhotoGrid();
  else if (ui.view === 'settings') v.innerHTML = settingsHtml(), bindSettings();
}

// ---------- 首頁：科目卡片 ----------
function photosOfSubject(id) {
  if (id === 'unclassified') return photos.filter(p => !p.subjectIds.length);
  return photos.filter(p => p.subjectIds.includes(id));
}
function slotSummary(subjectId) {
  const list = state.slots.filter(s => s.subjectIds.includes(subjectId))
    .sort((a, b) => a.weekday - b.weekday || a.start.localeCompare(b.start));
  if (!list.length) return '尚未排課';
  return list.slice(0, 3).map(s => `${WEEKDAY_NAMES[s.weekday - 1]} ${s.start}`).join('、')
    + (list.length > 3 ? ` 等 ${list.length} 堂` : '');
}
function homeHtml() {
  const archived = photos.filter(p => p.subjectIds.length).length;
  const unclassified = photos.length - archived;
  const q = ui.search.trim();
  const subjects = state.subjects.filter(s => !q || s.name.includes(q) || (s.note || '').includes(q));
  const cards = subjects.map(s => {
    const list = photosOfSubject(s.id);
    const latest = [...list].sort((a, b) => b.captureTime - a.captureTime)[0];
    return `<button class="card" data-subject="${s.id}" aria-label="開啟${esc(s.name)}">
      <div class="thumb" style="background:linear-gradient(135deg,color-mix(in srgb,${s.color} 34%,#171a24),color-mix(in srgb,${s.color} 14%,#171a24))">
        ${latest ? `<img src="${photoUrl(latest, true)}" alt="">` : `<span class="initial" style="color:color-mix(in srgb,${s.color} 55%,#fff)" aria-hidden="true">${esc(s.name.slice(0, 1))}</span>`}
      </div><div class="body">
        <div class="name"><span class="dot" style="background:${s.color}"></span>${esc(s.name)}</div>
        <div class="meta">${esc(slotSummary(s.id))}${s.note ? ` · ${esc(s.note)}` : ''}</div>
        <div class="count-row"><span class="count">${list.length}</span> 張照片</div>
      </div></button>`;
  }).join('');
  const unLatest = [...photosOfSubject('unclassified')].sort((a, b) => b.captureTime - a.captureTime)[0];
  return `
  <div class="page-head"><h1>我的課堂照片</h1>
  <p>拍照後匯入，依課表自動歸檔。照片只存在這台裝置，不上傳。</p></div>
  <div class="stats">
    <div class="stat"><b>${state.subjects.length}</b><span>科目資料夾</span></div>
    <div class="stat"><b>${archived}</b><span>已歸檔照片</span></div>
    <div class="stat"><b>${unclassified}</b><span>未分類照片</span></div>
  </div>
  <div class="toolbar">
    <input class="searchbar" id="search" type="search" placeholder="搜尋科目或教室…" value="${esc(ui.search)}" aria-label="搜尋科目">
    <div class="actions">
      <button class="btn" id="addSubjectBtn">＋ 新增科目</button>
      <button class="btn" id="reclassifyBtn" title="課表改好後，把未分類照片重新比對（不動手動修正過的）">重新比對未分類</button>
    </div>
  </div>
  ${state.subjects.length === 0 ? emptyState('calendar', '還沒有課表',
    '先匯入課表，之後匯入的照片就會自動分類。',
    '<button class="btn primary" id="emptyImportSchedule">匯入課表</button><button class="btn" id="emptyDemo">載入體驗範例</button>') : ''}
  <div class="grid">${cards}
    <button class="card" data-subject="unclassified" aria-label="開啟未分類照片">
      <div class="thumb">${unLatest ? `<img src="${photoUrl(unLatest, true)}" alt="">` : `<span class="folder-ic" aria-hidden="true">${ICONS.folder}</span>`}</div>
      <div class="body"><div class="name"><span class="dot" style="background:#9aa0b5"></span>未分類照片</div>
      <div class="meta">課外或時間對不上課表的照片</div>
      <div class="count-row"><span class="count">${unclassified}</span> 張照片</div></div>
    </button>
  </div>`;
}
function bindHome() {
  document.querySelectorAll('[data-subject]').forEach(el =>
    el.onclick = () => navigate('subject', el.dataset.subject));
  const search = $('#search');
  search.oninput = () => { ui.search = search.value; const pos = search.selectionStart; render();
    const s2 = $('#search'); s2.focus(); s2.setSelectionRange(pos, pos); };
  $('#addSubjectBtn').onclick = () => subjectModal();
  $('#reclassifyBtn').onclick = reclassifyUnclassified;
  const ei = $('#emptyImportSchedule'); if (ei) ei.onclick = scheduleImportMenu;
  const ed = $('#emptyDemo'); if (ed) ed.onclick = loadDemo;
}

async function reclassifyUnclassified() {
  let moved = 0;
  for (const p of photos) {
    if (!shouldReclassify(p)) continue;
    const r = classifyPhoto(new Date(p.captureTime), state.slots, state.settings.buffer);
    if (r.subjectIds.length) {
      p.subjectIds = r.subjectIds; p.primarySubjectId = r.primarySubjectId;
      await db.photoPut(p); moved++;
    }
  }
  toast(moved ? `已補歸檔 ${moved} 張照片` : '沒有可補歸檔的未分類照片');
  render();
}

// ---------- 科目內頁 / 照片格 ----------
function photoGridHtml(list) {
  if (!list.length) return emptyState('camera', '這裡還沒有照片', '點上方「匯入照片」，把上課拍的黑板或 PPT 照片加進來。');
  const sorted = [...list].sort((a, b) => ui.sortDesc ? b.captureTime - a.captureTime : a.captureTime - b.captureTime);
  let html = '', lastDate = '';
  for (const p of sorted) {
    const d = fmtDate(p.captureTime);
    if (d !== lastDate) { if (lastDate) html += '</div>'; html += `<div class="datehead">${d}</div><div class="photos">`; lastDate = d; }
    html += `<button class="photo" data-photo="${p.id}" aria-label="照片 ${fmtDateTime(p.captureTime)}">
      <img src="${photoUrl(p, true)}" alt="" loading="lazy">
      ${p.starred ? '<span class="star" aria-label="重點">★</span>' : ''}
      ${ui.batch ? `<input type="checkbox" class="check" data-check="${p.id}" ${ui.selected.has(p.id) ? 'checked' : ''} aria-label="選取照片">` : ''}
      <span class="tag">${fmtDateTime(p.captureTime).slice(5)}</span></button>`;
  }
  return html + '</div>';
}
function bindPhotoGrid() {
  document.querySelectorAll('[data-photo]').forEach(el => el.onclick = e => {
    if (ui.batch) {
      const id = el.dataset.photo;
      ui.selected.has(id) ? ui.selected.delete(id) : ui.selected.add(id);
      render(); return;
    }
    lightbox(el.dataset.photo);
  });
}
function subjectHtml() {
  const isUn = ui.subjectId === 'unclassified';
  const s = isUn ? { name: '未分類照片', emoji: '🗃️', color: '#9aa0b5' } : subjectById(ui.subjectId);
  if (!s) return emptyState('folder', '找不到這個科目', '它可能已被刪除。', '<button class="btn" onclick="location.reload()">回首頁</button>');
  const list = photosOfSubject(ui.subjectId);
  return `
  <div class="row"><button class="btn ghost" id="backBtn">← 科目</button><div class="spacer"></div>
    ${isUn ? '' : '<button class="btn small" id="editSubjectBtn">編輯科目</button>'}
    <button class="btn small" id="sortBtn">${ui.sortDesc ? '新到舊 ↓' : '舊到新 ↑'}</button>
    <button class="btn small" id="batchBtn">${ui.batch ? '完成整理' : '批次整理'}</button></div>
  <div class="page-head" style="margin-top:.6rem"><h1><span class="dot" style="background:${s.color};display:inline-block;vertical-align:middle"></span> ${esc(s.name)}</h1>
  <p>${isUn ? '時間對不上課表的照片會放這裡，不會遺失。' : esc(slotSummary(s.id))} · 共 ${list.length} 張</p></div>
  ${ui.batch ? `<div class="panel row"><strong>已選 ${ui.selected.size} 張</strong>
    <select id="batchMoveTarget" aria-label="移動到科目">
      <option value="">移動到…</option><option value="unclassified">未分類</option>
      ${state.subjects.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join('')}
    </select>
    <button class="btn small" id="batchMoveBtn">移動</button>
    <button class="btn small danger" id="batchDeleteBtn">刪除 App 內副本</button></div>` : ''}
  ${photoGridHtml(list)}`;
}
function bindSubject() {
  $('#backBtn').onclick = () => navigate('home');
  $('#sortBtn').onclick = () => { ui.sortDesc = !ui.sortDesc; render(); };
  $('#batchBtn').onclick = () => { ui.batch = !ui.batch; ui.selected.clear(); render(); };
  const edit = $('#editSubjectBtn');
  if (edit) edit.onclick = () => subjectModal(subjectById(ui.subjectId));
  bindPhotoGrid();
  const moveBtn = $('#batchMoveBtn');
  if (moveBtn) moveBtn.onclick = async () => {
    const target = $('#batchMoveTarget').value;
    if (!target || !ui.selected.size) return toast('先選照片和目標科目');
    for (const p of photos.filter(p => ui.selected.has(p.id))) {
      p.subjectIds = target === 'unclassified' ? [] : [target];
      p.primarySubjectId = target === 'unclassified' ? null : target;
      p.manualOverride = true; await db.photoPut(p);
    }
    toast(`已移動 ${ui.selected.size} 張`); ui.selected.clear(); render();
  };
  const delBtn = $('#batchDeleteBtn');
  if (delBtn) delBtn.onclick = async () => {
    if (!ui.selected.size) return toast('先選照片');
    if (!await confirmModal('刪除照片', `確定刪除選取的 ${ui.selected.size} 張？<br>只刪除 App 內的副本，不影響你相簿裡的原圖。`, '刪除')) return;
    for (const id of ui.selected) await deletePhoto(id);
    ui.selected.clear(); toast('已刪除'); render();
  };
}
async function deletePhoto(id) {
  photos = photos.filter(p => p.id !== id);
  urlCache.delete(id); urlCache.delete(id + ':t');
  await db.photoDelete(id);
}
function starredHtml() {
  const list = photos.filter(p => p.starred);
  return `<div class="page-head"><h1>重點筆記</h1><p>所有標記星號的照片，考前一次複習。共 ${list.length} 張。</p></div>
    ${list.length ? photoGridHtml(list) : emptyState('star', '還沒有重點筆記', '打開任一張照片，按「標記重點」，考前就能在這裡一次複習。')}`;
}

// ---------- 今日簽到 ----------
function todayHtml() {
  const streak = computeStreak(state.checkins);
  const wd = weekdayOf(new Date());
  const todays = state.slots.filter(s => s.weekday === wd).sort((a, b) => a.start.localeCompare(b.start));
  const weekAgo = Date.now() - 7 * 864e5;
  const review = photos.filter(p => p.starred || (p.captureTime >= weekAgo && !p.note))
    .sort((a, b) => b.captureTime - a.captureTime).slice(0, 10);
  return `<div class="page-head"><h1>今日簽到</h1><p>每天開啟整理照片、複習重點，連勝才有意義。</p></div>
  <div class="panel streak-card">
    <span class="streak-ic" aria-hidden="true">${ICONS.flame}</span>
    <div><div class="streak">${streak.currentStreak} <small>天連勝</small></div>
    <div class="muted small">最長 ${streak.longestStreak} 天 · 累計 ${streak.totalDays} 天</div></div>
    <div class="spacer"></div>
    ${streak.checkedToday
      ? `<span class="badge star">${ICONS.check} 今天已簽到</span>`
      : '<button class="btn primary" id="checkinBtn">每日登入簽到</button>'}
  </div>
  <p class="muted small">簽到只存在這台裝置，不需要帳號。開啟 App 時順手匯入今天拍的照片、複習重點，連勝才有意義。</p>
  <button class="btn primary" id="todayImportBtn">＋ 匯入今天的照片</button>
  <h2>今天的課（${WEEKDAY_NAMES[wd - 1]}）</h2>
  ${todays.length ? todays.map(s => `<div class="slotrow"><strong>${s.start}–${s.end}</strong>
    ${s.subjectIds.map(id => `<span class="badge">${esc(subjectById(id)?.name || '')}</span>`).join('')}</div>`).join('')
    : emptyState('calendar', '今天沒有排課', '課表上今天沒有課程，還是可以匯入照片整理。')}
  <h2>複習佇列</h2>
  <p class="muted small">星號重點＋最近 7 天還沒寫備註的照片。</p>
  ${review.length ? review.map(p => `<div class="review-item">
      <img src="${photoUrl(p, true)}" alt="">
      <div class="grow"><strong>${esc(p.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') || '未分類')}</strong>
      <div class="muted small">${fmtDateTime(p.captureTime)}${p.starred ? ' · ★ 重點' : ''}</div></div>
      <button class="btn small" data-review="${p.id}">打開</button></div>`).join('')
    : emptyState('check', '目前沒有待複習的照片', '星號重點和最近 7 天的照片會出現在這裡。')}`;
}
function bindToday() {
  const btn = $('#checkinBtn');
  if (btn) btn.onclick = async () => {
    const key = localDateKey(new Date());
    if (!state.checkins.includes(key)) state.checkins.push(key);
    await saveState(); toast('簽到成功，今天也整理一下照片吧'); render();
  };
  $('#todayImportBtn').onclick = () => $('#photoInput').click();
  document.querySelectorAll('[data-review]').forEach(el => el.onclick = () => lightbox(el.dataset.review));
}

// ---------- 課表 ----------
function timetableHtml() {
  const wd = ui.weekdayTab;
  const daySlots = state.slots.filter(s => s.weekday === wd).sort((a, b) => a.start.localeCompare(b.start));
  const overviewRows = DEFAULT_PERIODS.map(p => {
    const cells = [1, 2, 3, 4, 5, 6].map(day => {
      const slot = state.slots.find(s => s.weekday === day && s.start === p.start);
      const names = slot ? slot.subjectIds.map(id => subjectById(id)?.name).filter(Boolean).join('／') : '';
      return `<td data-cell="${day}-${p.period}" title="點一下編輯">${esc(names)}</td>`;
    }).join('');
    return `<tr><th>第${p.period}節<span class="period-time">${p.start}</span></th>${cells}</tr>`;
  }).join('');
  return `<div class="page-head"><h1>每週課表</h1><p>照片依這張課表的星期與時間自動分類。</p></div>
  <div class="row">
    <button class="btn primary" id="importScheduleBtn">匯入課表（圖片／檔案）</button>
    <button class="btn" id="manualScheduleBtn">手動填課表</button>
    <label class="muted" style="font-size:.92rem">前後緩衝
      <select id="bufferSelect" aria-label="緩衝時間">
        ${[0, 5, 10, 15, 20].map(m => `<option value="${m}" ${state.settings.buffer === m ? 'selected' : ''}>${m} 分鐘</option>`).join('')}
      </select></label>
  </div>
  <p class="muted small">緩衝用來處理壓線拍照：先比對精準時段，沒命中才找緩衝內最近的課。</p>
  <div class="tabs" role="tablist">${WEEKDAY_NAMES.map((n, i) =>
    `<button data-weekday="${i + 1}" class="${wd === i + 1 ? 'active' : ''}" role="tab">${n}</button>`).join('')}</div>
  ${daySlots.length ? daySlots.map(s => `<div class="slotrow">
      <strong class="time">${s.start}–${s.end}</strong>
      ${s.subjectIds.map(id => `<span class="badge">${esc(subjectById(id)?.name || '')}${id === s.primarySubjectId && s.subjectIds.length > 1 ? '（主要）' : ''}</span>`).join('')}
      <div class="spacer"></div>
      <button class="btn small" data-edit-slot="${s.id}">編輯</button>
      <button class="btn small ghost" data-del-slot="${s.id}">刪除</button></div>`).join('')
    : emptyState('calendar', '這天還沒有排課', '可以新增時段，或匯入整張課表自動排程。')}
  <button class="btn" id="addSlotBtn">＋ 新增時段（${WEEKDAY_NAMES[wd - 1]}）</button>
  <h2>週課表總覽（週一至週六）</h2>
  <p class="muted small">點任一格直接編輯；空格點下去會新增。</p>
  <div class="tablewrap"><table class="overview">
    <tr><th>節次</th>${WEEKDAY_NAMES.slice(0, 6).map(n => `<th>${n}</th>`).join('')}</tr>
    ${overviewRows}</table></div>`;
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
  document.querySelectorAll('[data-cell]').forEach(el => el.onclick = () => {
    const [day, period] = el.dataset.cell.split('-').map(Number);
    const p = DEFAULT_PERIODS[period - 1];
    const slot = state.slots.find(s => s.weekday === day && s.start === p.start);
    slotModal(slot || null, day, p);
  });
}

function slotModal(slot, weekday = 1, period = null) {
  if (!state.subjects.length) return toast('先新增或匯入科目，才能排課');
  const cur = slot || { weekday, start: period?.start || '08:00', end: period?.end || '08:50', subjectIds: [], primarySubjectId: null };
  const opts = sel => `<option value="">（無）</option>` + state.subjects.map(s =>
    `<option value="${s.id}" ${s.id === sel ? 'selected' : ''}>${esc(s.name)}</option>`).join('');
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

// ---------- 設定 ----------
function settingsHtml() {
  const q = state.settings.quality;
  return `<div class="page-head"><h1>設定</h1><p>課表、照片保存、提醒與備份都在這裡。</p></div>
  <div class="panel"><h2 style="margin-top:0">課表與科目</h2>
    <div class="row">
      <button class="btn" id="setImportSchedule">匯入課表</button>
      <button class="btn" id="setExportCsv">匯出課表 CSV</button>
      <button class="btn" id="setDemo">載入體驗範例（示範課表＋4 張模擬筆記）</button>
    </div></div>
  <div class="panel"><h2 style="margin-top:0">照片保存方式</h2>
    ${[['original', '保留原圖（預設）', '不壓縮，放大看黑板最清晰；占用空間最大。'],
       ['high', '高畫質省空間', '最長邊縮到 2560px，放大仍清楚，空間約減半。'],
       ['saver', '省空間', '最長邊 1600px，放大可能不夠清晰，適合容量小的手機。']]
      .map(([v, label, desc]) => `<label class="option-row">
        <input type="radio" name="quality" value="${v}" ${q === v ? 'checked' : ''}>
        <span style="display:block"><strong>${label}</strong><span>${desc}</span></span></label>`).join('')}
    <p class="muted small">只影響之後匯入的照片。刪除照片只刪 App 內的副本，不動相簿原圖。</p>
    <div class="kv"><span>本機儲存用量</span><strong id="storageUsage">計算中…</strong></div>
  </div>
  <div class="panel"><h2 style="margin-top:0">每日簽到提醒</h2>
    <div class="row"><label class="muted" style="font-size:.92rem">提醒時間 <input type="time" id="reminderTime" value="${state.settings.reminderTime}"></label>
      <button class="btn" id="notifyPermBtn">開啟瀏覽器通知</button>
      <button class="btn" id="icsBtn">匯出每日提醒（.ics 行事曆）</button></div>
    <p class="muted small">誠實說明：沒有伺服器的網頁／PWA，<strong>無法保證</strong> App 關閉時還能推播通知。
    瀏覽器通知只在 App 開著時有效；想要可靠的每日提醒，請匯出 .ics 加入手機行事曆。
    未來 Android 版會支援真正的本機通知。</p>
  </div>
  <div class="panel"><h2 style="margin-top:0">備份與資料</h2>
    <div class="row">
      <button class="btn" id="exportConfigBtn">匯出設定 JSON（不含照片）</button>
      <button class="btn" id="importConfigBtn">匯入設定 JSON</button>
      <button class="btn" id="clearOcrBtn">清除 OCR 模型快取（省空間）</button>
    </div>
    <p class="muted small">照片與課表只存在這台裝置。清除瀏覽器網站資料會一併刪掉，請定期匯出設定備份。</p>
    <button class="btn danger" id="clearAllBtn">清空全部本機資料</button>
  </div>
  <div class="panel"><h2 style="margin-top:0">隱私</h2>
    <p class="small">本 App 不上傳照片與課表、不使用追蹤碼。唯一連網時機：你主動用圖片匯入課表時，
    第一次需下載 OCR 辨識引擎（之後離線可用，辨識在本機進行）；以及瀏覽器載入本頁本身。</p></div>`;
}
function bindSettings() {
  $('#setImportSchedule').onclick = scheduleImportMenu;
  $('#setDemo').onclick = loadDemo;
  $('#setExportCsv').onclick = () => download('timetable.csv', scheduleToCsv(state.slots, subjectsMap()), 'text/csv');
  document.querySelectorAll('input[name=quality]').forEach(r => r.onchange = async () => {
    state.settings.quality = r.value; await saveState(); toast('照片保存方式已更新');
  });
  db.storageEstimate().then(est => {
    const el = $('#storageUsage'); if (!el) return;
    if (!est || !est.quota) { el.textContent = '此瀏覽器無法估計'; return; }
    const mb = n => (n / 1048576).toFixed(1);
    el.textContent = `已用約 ${mb(est.usage || 0)} MB / 可用約 ${mb(est.quota)} MB`;
  });
  $('#reminderTime').onchange = async e => { state.settings.reminderTime = e.target.value; await saveState(); toast('提醒時間已儲存'); };
  $('#notifyPermBtn').onclick = async () => {
    if (!('Notification' in window)) return toast('此瀏覽器不支援通知，請改用 .ics 行事曆提醒');
    const perm = await Notification.requestPermission();
    toast(perm === 'granted' ? '通知已開啟（App 開著時有效）' : '通知未開啟，可改用 .ics 行事曆提醒');
  };
  $('#icsBtn').onclick = exportReminderIcs;
  $('#exportConfigBtn').onclick = () =>
    download('class-photo-organizer-config.json', JSON.stringify(buildConfigExport(state), null, 2), 'application/json');
  $('#importConfigBtn').onclick = () => $('#configInput').click();
  $('#clearOcrBtn').onclick = async () => {
    const n = await clearOcrCache();
    toast(n ? `已清除 ${n} 份 OCR 快取` : '目前沒有 OCR 快取（或瀏覽器未提供清除介面）');
  };
  $('#clearAllBtn').onclick = async () => {
    if (!await confirmModal('清空全部資料', '科目、課表、照片副本、簽到紀錄都會刪除，<strong>無法復原</strong>。確定嗎？', '全部清空')) return;
    await db.clearAllData();
    photos = []; urlCache.clear();
    state = { subjects: [], slots: [], checkins: [], settings: { buffer: 10, quality: 'original', reminderTime: '20:00', onboarded: true, lastNotified: '' } };
    await saveState(); toast('已清空'); navigate('home');
  };
}
function download(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function exportReminderIcs() {
  const [h, m] = (state.settings.reminderTime || '20:00').split(':');
  const now = new Date();
  const dt = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}T${h}${m}00`;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//class-photo-organizer//ZH', 'BEGIN:VEVENT',
    `UID:${uid()}@class-photo-organizer`, `DTSTART:${dt}`, 'RRULE:FREQ=DAILY',
    'SUMMARY:課照整理：每日簽到＋匯入今天的課堂照片', 'BEGIN:VALARM', 'TRIGGER:PT0M', 'ACTION:DISPLAY',
    'DESCRIPTION:打開課照整理簽到，匯入今天拍的黑板/PPT 照片', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  download('daily-checkin-reminder.ics', ics, 'text/calendar');
  toast('已匯出 .ics，請用手機行事曆開啟加入');
}

// ---------- 新增 / 編輯科目 ----------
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
  if (del) del.onclick = async () => {
    if (!await confirmModal('刪除科目', `刪除「${esc(existing.name)}」？該科照片會變成未分類（雙標籤照片保留另一科），課表時段會移除此科。`, '刪除')) return;
    state.subjects = state.subjects.filter(s => s.id !== existing.id);
    state.slots = state.slots.map(s => ({ ...s, subjectIds: s.subjectIds.filter(id => id !== existing.id) }))
      .filter(s => s.subjectIds.length);
    for (const p of photos.filter(p => p.subjectIds.includes(existing.id))) {
      p.subjectIds = p.subjectIds.filter(id => id !== existing.id);
      if (p.primarySubjectId === existing.id) p.primarySubjectId = p.subjectIds[0] || null;
      await db.photoPut(p);
    }
    await saveState(); close(); toast('科目已刪除'); navigate('home');
  };
  root.querySelector('[data-act=save]').onclick = async () => {
    const name = root.querySelector('#subjName').value.trim();
    if (!name) return toast('請輸入科目名稱');
    const note = root.querySelector('#subjNote').value.trim();
    if (existing) Object.assign(existing, { name, note, emoji, color });
    else state.subjects.push({ id: uid(), name, note, emoji, color });
    await saveState(); close(); toast('科目已儲存'); render();
  };
}

// ---------- 課表匯入 ----------
function ensureSubject(name) {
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
    const subjectIds = e.subjectNames.map(n => ensureSubject(n).id);
    const primary = subjectIds[e.subjectNames.indexOf(e.primaryName)] || subjectIds[0];
    const dup = state.slots.some(s => s.weekday === e.weekday && s.start === e.start && s.end === e.end
      && s.subjectIds.join() === subjectIds.join());
    if (!dup) {
      state.slots.push({ id: uid(), weekday: e.weekday, start: e.start, end: e.end, subjectIds, primarySubjectId: primary });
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

async function handleScheduleImage(file) {
  const { root, close } = openModal(`<h2>正在辨識課表…</h2>
    <p class="muted">在本機辨識中，圖片沒有上傳。手機較慢時請稍等。</p>
    <div class="progress"><i id="ocrBar" style="width:5%"></i></div>
    <p class="small" id="ocrStatus">載入辨識引擎…</p>`);
  const bar = root.querySelector('#ocrBar'), status = root.querySelector('#ocrStatus');
  try {
    const bmp = await createImageBitmap(file).catch(() => null);
    const words = await recognizeImage(file, pct => {
      bar.style.width = `${Math.max(5, pct)}%`; status.textContent = `辨識中 ${pct}%`;
    });
    const { cells, method } = mapWordsToCells(words, bmp?.width, bmp?.height);
    close();
    scheduleConfirmGrid(cells, '確認辨識結果', {
      imageUrl: URL.createObjectURL(file),
      notice: `對應方式：${method}。黃底格子是辨識信心較低或可能混入老師姓名的格子，請逐格核對，只保留科目名稱；同格兩個科目請分開填在兩欄。`,
    });
  } catch (err) {
    close();
    scheduleConfirmGrid(null, '手動填課表', {
      imageUrl: URL.createObjectURL(file),
      notice: `圖片辨識失敗（${esc(err.message || err)}）。已改為手動填寫，節次時間已預填，照著左邊課表圖填科目即可。`,
    });
  }
}

/** 課表確認畫面：週一~週六 × 第1~8節，全部可編輯。cells 為 OCR 預填 Map 或 null。 */
function scheduleConfirmGrid(cells, title, { imageUrl = null, notice = '' } = {}) {
  const head = `<tr><th>節次／時間</th>${WEEKDAY_NAMES.slice(0, 6).map(n => `<th>${n}</th>`).join('')}</tr>`;
  const rows = DEFAULT_PERIODS.map(p => {
    const tds = [1, 2, 3, 4, 5, 6].map(wd => {
      const cell = cells?.get(`${wd}-${p.period}`);
      const uncertain = cell && cell.text && cell.confidence < 70;
      return `<td class="${uncertain ? 'uncertain' : ''}">
        <input data-cell="${wd}-${p.period}-1" value="${esc(cell?.text || '')}" placeholder="科目"
          aria-label="${WEEKDAY_NAMES[wd - 1]}第${p.period}節科目">
        <input data-cell="${wd}-${p.period}-2" value="" placeholder="第二科目（選填）"
          aria-label="${WEEKDAY_NAMES[wd - 1]}第${p.period}節第二科目" style="margin-top:4px">
        <select data-primary="${wd}-${p.period}" aria-label="主要科目" style="width:100%;margin-top:4px">
          <option value="1">主要：第一科</option><option value="2">主要：第二科</option></select>
        ${cell && cell.text ? `<div class="muted" style="font-size:.72rem">信心 ${cell.confidence}%</div>` : ''}
      </td>`;
    }).join('');
    return `<tr><th>第${p.period}節<br>
      <input type="time" data-period-start="${p.period}" value="${p.start}" style="width:104px" aria-label="第${p.period}節開始"><br>
      <input type="time" data-period-end="${p.period}" value="${p.end}" style="width:104px" aria-label="第${p.period}節結束"></th>${tds}</tr>`;
  }).join('');
  const { root, close } = openModal(`<h2>${esc(title)}</h2>
    ${notice ? `<p class="small notice-box">${notice}</p>` : ''}
    <div class="confirm-layout">
      ${imageUrl ? `<div><img class="orig" src="${imageUrl}" alt="你上傳的課表圖片"><p class="muted small">原圖只顯示在這裡核對，不會上傳或存進 App。</p></div>` : '<div></div>'}
      <div class="tablewrap"><table class="confirm">${head}${rows}</table></div>
    </div>
    <div class="field"><label>匯入方式</label>
      <label style="font-weight:400"><input type="radio" name="impMode" value="replace" checked style="width:auto"> 取代現有課表（新學期）</label><br>
      <label style="font-weight:400"><input type="radio" name="impMode" value="merge" style="width:auto"> 合併到現有課表（保留原時段）</label></div>
    <div class="actions"><button class="btn" data-act="cancel">取消</button>
    <button class="btn primary" data-act="ok">確認無誤，匯入課表</button></div>`, { wide: true });
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=ok]').onclick = async () => {
    const entries = [];
    for (const p of DEFAULT_PERIODS) {
      const start = root.querySelector(`[data-period-start="${p.period}"]`).value;
      const end = root.querySelector(`[data-period-end="${p.period}"]`).value;
      for (let wd = 1; wd <= 6; wd++) {
        const s1 = root.querySelector(`[data-cell="${wd}-${p.period}-1"]`).value.trim();
        const s2 = root.querySelector(`[data-cell="${wd}-${p.period}-2"]`).value.trim();
        if (!s1 && !s2) continue;
        const names = [s1, s2].filter(Boolean);
        const primaryIdx = Number(root.querySelector(`[data-primary="${wd}-${p.period}"]`).value) - 1;
        entries.push({ weekday: wd, start, end, subjectNames: names, primaryName: names[primaryIdx] || names[0] });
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
      if (!await confirmModal('匯入設定檔', `檔案含 ${cfg.subjects.length} 個科目、${cfg.slots.length} 個時段。將取代目前科目與課表（照片保留）。確定嗎？`, '匯入')) return;
      state.subjects = cfg.subjects; state.slots = cfg.slots;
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

// ---------- 照片匯入 ----------
async function resizeBlob(blob, maxEdge, quality) {
  const bmp = await createImageBitmap(blob);
  const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  if (scale >= 1 && maxEdge > 400) return blob; // 不需縮小就保留原檔
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
  return new Promise(res => canvas.toBlob(b => res(b || blob), 'image/jpeg', quality));
}
async function importPhotoFiles(files) {
  const list = [...files].filter(f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (!list.length) return toast('沒有可匯入的圖片');
  const { root, close } = openModal(`<h2>匯入照片中…</h2>
    <div class="progress"><i id="impBar" style="width:0%"></i></div><p class="small" id="impStatus"></p>`);
  const counts = new Map(); let unclassified = 0;
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    root.querySelector('#impBar').style.width = `${Math.round(((i + 1) / list.length) * 100)}%`;
    root.querySelector('#impStatus').textContent = `${i + 1} / ${list.length}：${file.name}`;
    let capture = null, source = 'file';
    if (/jpe?g$/i.test(file.type) || /\.jpe?g$/i.test(file.name)) {
      capture = parseExifDateTimeOriginal(await file.arrayBuffer());
      if (capture) source = 'exif';
    }
    if (!capture) capture = new Date(file.lastModified || Date.now());
    const r = classifyPhoto(capture, state.slots, state.settings.buffer);
    let blob = file;
    try {
      if (state.settings.quality === 'high') blob = await resizeBlob(file, 2560, 0.9);
      else if (state.settings.quality === 'saver') blob = await resizeBlob(file, 1600, 0.85);
    } catch { blob = file; }
    let thumbBlob = null;
    try { thumbBlob = await resizeBlob(file, 360, 0.8); } catch { thumbBlob = null; }
    const photo = {
      id: uid(), blob, thumbBlob, name: file.name,
      captureTime: capture.getTime(), source,
      subjectIds: r.subjectIds, primarySubjectId: r.primarySubjectId,
      manualOverride: false, starred: false, note: '',
    };
    try { await db.photoPut(photo); photos.push(photo); }
    catch { toast('儲存空間不足，這張照片存不進去'); continue; }
    if (r.subjectIds.length) for (const id of r.subjectIds) counts.set(id, (counts.get(id) || 0) + 1);
    else unclassified++;
  }
  close();
  const rows = [...counts.entries()].map(([id, n]) =>
    `<div class="kv"><span>${esc(subjectById(id)?.name || '')}</span><strong>${n} 張</strong></div>`).join('');
  const { root: r2, close: c2 } = openModal(`<h2>匯入完成</h2>
    ${rows || '<p class="muted">沒有照片命中課表時段。</p>'}
    <div class="kv"><span>未分類</span><strong>${unclassified} 張</strong></div>
    <p class="muted small">同時段兩科的照片會同時出現在兩科，所以各科張數加總可能大於匯入張數。</p>
    <div class="actions"><button class="btn primary" data-act="ok">好</button></div>`);
  r2.querySelector('[data-act=ok]').onclick = c2;
  render();
}

// ---------- 燈箱 ----------
function lightbox(id) {
  const p = photos.find(x => x.id === id);
  if (!p) return;
  let zoom = 1;
  const names = p.subjectIds.map(x => subjectById(x)?.name).filter(Boolean).join('／') || '未分類';
  const dtLocal = new Date(p.captureTime - new Date(p.captureTime).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const { root, close } = openModal(`<h2>${esc(names)} ${p.starred ? '★' : ''}</h2>
    <div class="lightbox-imgwrap"><img id="lbImg" src="${photoUrl(p)}" alt="課堂照片原圖"></div>
    <div class="row" style="margin:.5rem 0">
      <span class="badge">${fmtDateTime(p.captureTime)}</span>
      <span class="badge">${SOURCE_LABEL[p.source] || p.source}</span>
      ${p.manualOverride ? '<span class="badge">手動歸屬</span>' : ''}
      <div class="spacer"></div>
      <button class="btn small" id="zoomOut">－</button><span id="zoomLabel">100%</span>
      <button class="btn small" id="zoomIn">＋ 放大原圖</button>
    </div>
    <div class="field"><label>考前複習備註</label>
      <textarea id="lbNote" rows="2" placeholder="例如：這頁公式期末會考">${esc(p.note || '')}</textarea></div>
    <div class="lb-fields">
      <div class="field"><label>改歸屬科目</label>
        <select id="lbSubject"><option value="unclassified">未分類</option>
        ${state.subjects.map(s => `<option value="${s.id}" ${p.primarySubjectId === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select></div>
      <div class="field"><label>微調拍攝時間</label>
        <input type="datetime-local" id="lbTime" value="${dtLocal}"></div>
    </div>
    <div class="actions">
      <button class="btn danger" data-act="delete">刪除 App 內副本</button>
      <button class="btn" data-act="star">${p.starred ? '取消星號' : '標記重點'}</button>
      <button class="btn" data-act="cancel">關閉</button>
      <button class="btn primary" data-act="save">儲存</button>
    </div>`, { wide: true });
  const img = root.querySelector('#lbImg');
  const setZoom = z => { zoom = Math.min(4, Math.max(1, z)); img.style.transform = `scale(${zoom})`;
    root.querySelector('#zoomLabel').textContent = `${Math.round(zoom * 100)}%`; };
  root.querySelector('#zoomIn').onclick = () => setZoom(zoom + 0.5);
  root.querySelector('#zoomOut').onclick = () => setZoom(zoom - 0.5);
  img.onclick = () => setZoom(zoom === 1 ? 2 : 1);
  root.querySelector('[data-act=cancel]').onclick = close;
  root.querySelector('[data-act=star]').onclick = async () => {
    p.starred = !p.starred; await db.photoPut(p); close(); toast(p.starred ? '已標記重點' : '已取消星號'); render();
  };
  root.querySelector('[data-act=delete]').onclick = async () => {
    if (!await confirmModal('刪除照片', '只刪除 App 內的副本，不影響相簿原圖。確定嗎？', '刪除')) return;
    await deletePhoto(p.id); close(); toast('已刪除'); render();
  };
  root.querySelector('[data-act=save]').onclick = async () => {
    p.note = root.querySelector('#lbNote').value.trim();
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
      const r = classifyPhoto(new Date(p.captureTime), state.slots, state.settings.buffer);
      p.subjectIds = r.subjectIds; p.primarySubjectId = r.primarySubjectId;
    }
    await db.photoPut(p); close(); toast('已儲存'); render();
  };
}

// ---------- 體驗範例（科目名用真實課程名，不含老師姓名；照片為程式產生的模擬圖） ----------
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
    const r = classifyPhoto(d, state.slots, state.settings.buffer);
    const photo = { id: uid(), blob, thumbBlob: blob, name: `demo-${title}.jpg`,
      captureTime: d.getTime(), source: 'demo', subjectIds: r.subjectIds,
      primarySubjectId: r.primarySubjectId, manualOverride: false, starred: title === '基本電學', note: '' };
    await db.photoPut(photo); photos.push(photo);
  }
  toast('範例已載入：示範課表＋4 張模擬筆記');
  navigate('home');
}

// ---------- 首次開啟 ----------
function onboarding() {
  const { root, close } = openModal(`<h2>歡迎使用課照整理</h2>
    <p>先匯入你的每週課表，之後匯入黑板／PPT 照片時，就會依拍攝時間自動分到對應科目。</p>
    <p class="muted small">照片與課表只存在這台裝置，不上傳、不需帳號。</p>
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

// ---------- 每日提醒（App 開著時的最佳努力通知） ----------
setInterval(() => {
  const now = new Date();
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const todayKey = localDateKey(now);
  if (hhmm === state.settings.reminderTime && state.settings.lastNotified !== todayKey
      && !state.checkins.includes(todayKey)) {
    state.settings.lastNotified = todayKey; saveState();
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification('課照整理：每日簽到', { body: '匯入今天拍的課堂照片，順便複習重點吧！' });
    } else toast('提醒：今天還沒簽到，匯入今天的課堂照片吧');
  }
}, 30000);

// ---------- 初始化 ----------
async function init() {
  const saved = await db.kvGet('state');
  if (saved) state = { ...state, ...saved, settings: { ...state.settings, ...(saved.settings || {}) } };
  photos = await db.photoGetAll();
  if (db.usingMemoryFallback) $('#memoryNotice').hidden = false;
  navigate('home');
  if (!state.settings.onboarded && !state.subjects.length) onboarding();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
$('#importPhotosBtn').onclick = () => $('#photoInput').click();
$('#photoInput').onchange = e => { importPhotoFiles(e.target.files); e.target.value = ''; };
$('#scheduleImageInput').onchange = e => { if (e.target.files[0]) handleScheduleImage(e.target.files[0]); e.target.value = ''; };
$('#scheduleFileInput').onchange = e => { if (e.target.files[0]) handleScheduleFile(e.target.files[0]); e.target.value = ''; };
$('#configInput').onchange = e => { if (e.target.files[0]) handleScheduleFile(e.target.files[0]); e.target.value = ''; };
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
  if (e.dataTransfer?.files?.length) importPhotoFiles(e.dataTransfer.files);
});
init();
