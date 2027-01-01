import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPhoto, shouldReclassify, scheduleToCsv, parseScheduleCsv,
  buildConfigExport, parseConfigImport, computeStreak, reconcileFreezes, parseExifDateTimeOriginal,
  fallbackFingerprint, findDuplicateGroups, pickDuplicateKeeper, mergeDuplicateMetadata,
  isClassTime, filterClassTimeItems,
  normalizeImportRange, semesterStartDate, importRangeStartMs,
  isWithinImportRange, filterByImportRange,
  migrateToSemesters, photosForSemester, assignLegacyPhotos, deleteSemesterData,
  toggleSelected, selectAllInList, isAllSelected, buildExamReview, buildExceptionSlots, slotsForDate, exceptionForDate, normalizeAppearanceStyle, normalizeAppearanceMode, resolveAppearanceMode, THEMES, normalizeTheme,
} from '../js/core.js';

// 2026-12-21 是週一（用本機時間建構，避免時區偏移）
const mon = (h, m) => new Date(2026, 11, 21, h, m, 0);
const slots = [
  { id: 's1', weekday: 1, start: '08:00', end: '08:50', subjectIds: ['math'], primarySubjectId: 'math' },
  { id: 's2', weekday: 1, start: '09:10', end: '10:00', subjectIds: ['labA', 'labB'], primarySubjectId: 'labB' },
  { id: 's3', weekday: 2, start: '08:00', end: '08:50', subjectIds: ['eng'], primarySubjectId: 'eng' },
];

test('精準命中時段', () => {
  const r = classifyPhoto(mon(8, 30), slots, 10);
  assert.equal(r.matchType, 'exact');
  assert.deepEqual(r.subjectIds, ['math']);
});

test('同時段兩科目：雙標籤 + 指定主要科目', () => {
  const r = classifyPhoto(mon(9, 30), slots, 10);
  assert.deepEqual(r.subjectIds, ['labA', 'labB']);
  assert.equal(r.primarySubjectId, 'labB');
});

test('緩衝：下課後 5 分鐘拍照仍歸上一節', () => {
  const r = classifyPhoto(mon(8, 55), slots, 10);
  assert.equal(r.matchType, 'buffer');
  assert.deepEqual(r.subjectIds, ['math']);
});

test('緩衝：取距離最近的課（08:58 距下一節 12 分、距上一節 8 分 → 上一節）', () => {
  const r = classifyPhoto(mon(8, 58), slots, 15);
  assert.deepEqual(r.subjectIds, ['math']);
  const r2 = classifyPhoto(mon(9, 5), slots, 15); // 距下一節 5 分
  assert.deepEqual(r2.subjectIds, ['labA', 'labB']);
});

test('超出緩衝 / 緩衝為 0 → 未分類', () => {
  assert.equal(classifyPhoto(mon(12, 30), slots, 20).matchType, 'none');
  assert.equal(classifyPhoto(mon(8, 55), slots, 0).matchType, 'none');
});

test('星期不符不分類', () => {
  // 2026-12-23 週三 08:30，課表只有週一/週二
  assert.equal(classifyPhoto(new Date(2026, 11, 23, 8, 30), slots, 10).matchType, 'none');
});

test('手動修正保護：重新比對不覆蓋', () => {
  assert.equal(shouldReclassify({ manualOverride: true, subjectIds: [] }), false);
  assert.equal(shouldReclassify({ manualOverride: false, subjectIds: [] }), true);
  assert.equal(shouldReclassify({ manualOverride: false, subjectIds: ['math'] }), false);
});

test('CSV round-trip（含雙科目與主要科目）', () => {
  const subjectsById = {
    math: { id: 'math', name: '數學' }, labA: { id: 'labA', name: '基電實習' },
    labB: { id: 'labB', name: '工配實習' }, eng: { id: 'eng', name: '英語文' },
  };
  const csv = scheduleToCsv(slots, subjectsById);
  const { entries, errors } = parseScheduleCsv(csv);
  assert.deepEqual(errors, []);
  assert.equal(entries.length, 3);
  const dual = entries.find(e => e.start === '09:10');
  assert.deepEqual(dual.subjectNames, ['基電實習', '工配實習']);
  assert.equal(dual.primaryName, '工配實習');
});

test('CSV 中文星期與錯誤行處理', () => {
  const { entries, errors } = parseScheduleCsv(
    'weekday,start,end,subject,subject2,primary\n週三,10:10,11:00,物理,,\n9,10:10,11:00,物理,,\n週四,25:00,26:00,歷史,,\n');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].weekday, 3);
  assert.equal(errors.length, 2);
});

test('設定 JSON round-trip（不含照片）', () => {
  const state = {
    subjects: [{ id: 'math', name: '數學' }], slots,
    settings: { buffer: 10 }, checkins: ['2026-12-19'],
    photos: [{ id: 'p1' }],
  };
  const exported = buildConfigExport(state);
  assert.equal('photos' in exported, false);
  const imported = parseConfigImport(JSON.stringify(exported));
  assert.equal(imported.subjects[0].name, '數學');
  assert.equal(imported.slots.length, 3);
  assert.deepEqual(imported.checkins, ['2026-12-19']);
  assert.throws(() => parseConfigImport('{"x":1}'));
});

test('連勝計算', () => {
  const today = new Date(2026, 11, 19); // 2026-12-19
  assert.deepEqual(computeStreak([], today),
    { checkedToday: false, currentStreak: 0, longestStreak: 0, totalDays: 0 });
  const r = computeStreak(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-10', '2026-12-11'], today);
  assert.equal(r.checkedToday, true);
  assert.equal(r.currentStreak, 3);
  assert.equal(r.longestStreak, 3);
  // 今天未簽、昨天有簽 → 連勝未中斷
  const r2 = computeStreak(['2026-12-17', '2026-12-18'], today);
  assert.equal(r2.checkedToday, false);
  assert.equal(r2.currentStreak, 2);
  // 沒保護漏簽 → 歸零；有保護覆蓋漏簽日 → 不中斷且保護日不計數
  assert.equal(computeStreak(['2026-12-16'], today).currentStreak, 0);
  assert.equal(computeStreak(['2026-12-16', '2026-12-19'], today, ['2026-12-17', '2026-12-18']).currentStreak, 2);
  // 保護結算：漏 2 天用掉 2 個，漏第 3 天沒保護就斷、不再消耗
  const rec = reconcileFreezes({ checkins: ['2026-12-15'], freezeDays: [], freezes: 2, freezeMilestones: 0 }, today);
  assert.deepEqual(rec.usedNow, ['2026-12-16', '2026-12-17']);
  assert.equal(rec.freezes, 0);
  assert.equal(computeStreak(rec.checkins, today, rec.freezeDays).currentStreak, 0);
  // 補卡靠學習進度不在結算裡，結算不因天數補卡
  const rec2 = reconcileFreezes({ checkins: ['2026-12-19'], freezeDays: [], freezes: 1 }, today);
  assert.equal(rec2.freezes, 1);
});

// 建構最小合成 JPEG：SOI + APP1(Exif) + EOI，TIFF 小端，IFD0 指向 ExifIFD，含 DateTimeOriginal
function syntheticJpegWithExif(dateStr) {
  const ascii = [...dateStr].map(c => c.charCodeAt(0)).concat(0); // 20 bytes
  // TIFF 結構（相對 tiffStart 的 offset）：
  // 0: 'II' 42, IFD0 offset=8
  // 8: IFD0: count=1, entry(tag 0x8769, type LONG=4, count 1, value=26), next=0
  // 26: ExifIFD: count=1, entry(tag 0x9003, type ASCII=2, count 20, value offset=44), next=0
  // 44: ascii bytes
  const tiff = new Uint8Array(44 + ascii.length);
  const dv = new DataView(tiff.buffer);
  dv.setUint16(0, 0x4949, false); dv.setUint16(2, 42, true); dv.setUint32(4, 8, true);
  dv.setUint16(8, 1, true);
  dv.setUint16(10, 0x8769, true); dv.setUint16(12, 4, true);
  dv.setUint32(14, 1, true); dv.setUint32(18, 26, true); dv.setUint32(22, 0, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 0x9003, true); dv.setUint16(30, 2, true);
  dv.setUint32(32, ascii.length, true); dv.setUint32(36, 44, true); dv.setUint32(40, 0, true);
  tiff.set(ascii, 44);
  const app1Payload = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00, ...tiff]; // 'Exif\0\0'
  const segLen = app1Payload.length + 2;
  const jpeg = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE1, segLen >> 8, segLen & 0xFF, ...app1Payload, 0xFF, 0xD9]);
  return jpeg.buffer;
}

test('EXIF DateTimeOriginal 解析（合成 JPEG）', () => {
  const d = parseExifDateTimeOriginal(syntheticJpegWithExif('2026:12:21 09:30:15'));
  assert.ok(d instanceof Date);
  assert.equal(d.getFullYear(), 2026);
  assert.equal(d.getMonth(), 11);
  assert.equal(d.getDate(), 21);
  assert.equal(d.getHours(), 9);
  assert.equal(d.getMinutes(), 30);
});

test('EXIF 非 JPEG / 無 EXIF 回 null 不丟例外', () => {
  assert.equal(parseExifDateTimeOriginal(new Uint8Array([1, 2, 3, 4]).buffer), null);
  assert.equal(parseExifDateTimeOriginal(new Uint8Array([0xFF, 0xD8, 0xFF, 0xD9]).buffer), null);
  assert.equal(parseExifDateTimeOriginal(new ArrayBuffer(0)), null);
});

import { resolveAliasName, validateAlias, applyAliasesToEntries } from '../js/core.js';

test('別名解析：鏈式歸入與循環保護', () => {
  const aliases = { '專業課輔A': '電工機械', '文法與修辭': '國語文', '課輔': '專業課輔A' };
  assert.equal(resolveAliasName('專業課輔A', aliases), '電工機械');
  assert.equal(resolveAliasName('課輔', aliases), '電工機械');
  assert.equal(resolveAliasName('數學', aliases), '數學');
  assert.equal(resolveAliasName('A', { A: 'B', B: 'A' }), 'B'); // 循環不無限迴圈
});

test('別名驗證：自己歸自己與循環被擋', () => {
  assert.equal(validateAlias('數學', '數學', {}).ok, false);
  assert.equal(validateAlias('', '數學', {}).ok, false);
  assert.equal(validateAlias('專業課輔A', '電工機械', {}).ok, true);
  assert.equal(validateAlias('電工機械', '專業課輔A', { '專業課輔A': '電工機械' }).ok, false);
  assert.equal(validateAlias('A', 'C', { C: 'B', B: 'A' }).ok, false);
});

test('別名套用到匯入 entries：名稱映射、去重、primary 同步', () => {
  const aliases = { '文法與修辭': '國語文', '專業課輔A': '電工機械', '專業課輔C': '電工機械' };
  const entries = [
    { weekday: 1, start: '09:10', end: '10:00', subjectNames: ['文法與修辭'], primaryName: '文法與修辭' },
    { weekday: 1, start: '16:10', end: '17:00', subjectNames: ['專業課輔A', '專業課輔C'], primaryName: '專業課輔C' },
    { weekday: 2, start: '08:00', end: '08:50', subjectNames: ['電子學'], primaryName: '電子學' },
  ];
  const out = applyAliasesToEntries(entries, aliases);
  assert.deepEqual(out[0].subjectNames, ['國語文']);
  assert.equal(out[0].primaryName, '國語文');
  assert.deepEqual(out[1].subjectNames, ['電工機械']); // 兩科歸入同一目標只留一科
  assert.equal(out[1].primaryName, '電工機械');
  assert.deepEqual(out[2].subjectNames, ['電子學']);
  assert.deepEqual(entries[0].subjectNames, ['文法與修辭']); // 不改原陣列
});

test('分類時別名解析：照片只進目標科目', () => {
  const aliasSlots = [
    { id: 'a1', weekday: 1, start: '16:10', end: '17:00', subjectIds: ['cramA'], primarySubjectId: 'cramA' },
    { id: 'a2', weekday: 1, start: '09:10', end: '10:00', subjectIds: ['cramA', 'motor'], primarySubjectId: 'cramA' },
  ];
  const resolveId = id => (id === 'cramA' ? 'motor' : id);
  const r1 = classifyPhoto(mon(16, 30), aliasSlots, 10, resolveId);
  assert.deepEqual(r1.subjectIds, ['motor']);
  assert.equal(r1.primarySubjectId, 'motor');
  const r2 = classifyPhoto(mon(9, 30), aliasSlots, 10, resolveId);
  assert.deepEqual(r2.subjectIds, ['motor']); // 雙標籤歸入同科不重複
});

test('設定 JSON 含別名，匯入時過濾不合法別名', () => {
  const exported = buildConfigExport({
    subjects: [], slots: [], settings: {}, checkins: [],
    aliases: { '專業課輔B': '電子學' },
  });
  assert.deepEqual(exported.aliases, { '專業課輔B': '電子學' });
  const imported = parseConfigImport(JSON.stringify({
    subjects: [], slots: [],
    aliases: { '專業課輔B': '電子學', '電子學': '專業課輔B', '數學': '數學', '壞': 123 },
  }));
  assert.deepEqual(imported.aliases, { '專業課輔B': '電子學' });
});

// ---------- 重複照片去重 ----------
test('fallback 指紋：同名同大小同時戳相同、任一不同就不同', () => {
  assert.equal(fallbackFingerprint('a.jpg', 100, 5), fallbackFingerprint('a.jpg', 100, 5));
  assert.notEqual(fallbackFingerprint('a.jpg', 100, 5), fallbackFingerprint('a.jpg', 101, 5));
  assert.notEqual(fallbackFingerprint('a.jpg', 100, 5), fallbackFingerprint('b.jpg', 100, 5));
});

test('重複分組：只組同 hash，沒 hash 不參與', () => {
  const photos = [
    { id: '1', hash: 'sha256:aa', importedAt: 1 },
    { id: '2', hash: 'sha256:aa', importedAt: 2 },
    { id: '3', hash: 'sha256:bb', importedAt: 3 },
    { id: '4', importedAt: 4 },
    { id: '5', importedAt: 5 },
  ];
  const groups = findDuplicateGroups(photos);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].keep.id, '1');
  assert.deepEqual(groups[0].remove.map(p => p.id), ['2']);
});

test('保留原則：星號 > 備註 > 手動分類 > 最早匯入', () => {
  const base = { hash: 'h', subjectIds: [] };
  // 星號贏備註與最早
  let r = pickDuplicateKeeper([
    { ...base, id: 'early', importedAt: 1 },
    { ...base, id: 'note', importedAt: 2, note: '重點' },
    { ...base, id: 'star', importedAt: 3, starred: true },
  ]);
  assert.equal(r.keep.id, 'star');
  // 備註贏手動與最早
  r = pickDuplicateKeeper([
    { ...base, id: 'early', importedAt: 1 },
    { ...base, id: 'manual', importedAt: 2, manualOverride: true },
    { ...base, id: 'note', importedAt: 3, note: '重點' },
  ]);
  assert.equal(r.keep.id, 'note');
  // 都沒有 → 最早匯入；舊照片無 importedAt 用 captureTime
  r = pickDuplicateKeeper([
    { ...base, id: 'late', captureTime: 200 },
    { ...base, id: 'early', captureTime: 100 },
  ]);
  assert.equal(r.keep.id, 'early');
});

test('合併副本資訊：星號/備註/手動分類不遺失', () => {
  const keep = { id: 'k', starred: false, note: '', manualOverride: false, subjectIds: ['math'], primarySubjectId: 'math' };
  const removes = [
    { id: 'r1', starred: true, note: '公式會考', manualOverride: false, subjectIds: ['math'], primarySubjectId: 'math' },
    { id: 'r2', starred: false, note: '', manualOverride: true, subjectIds: ['eng'], primarySubjectId: 'eng', mediaId: '42' },
  ];
  const merged = mergeDuplicateMetadata(keep, removes);
  assert.equal(merged.starred, true);
  assert.equal(merged.note, '公式會考');
  assert.equal(merged.manualOverride, true);
  assert.deepEqual(merged.subjectIds, ['eng']);
  assert.equal(merged.primarySubjectId, 'eng');
  assert.equal(merged.mediaId, '42');
});

// ---------- 上課時間篩選 ----------
test('isClassTime：課內與緩衝內算上課時間，課外不算', () => {
  assert.equal(isClassTime(mon(8, 30), slots, 10), true);   // 課內
  assert.equal(isClassTime(mon(8, 55), slots, 10), true);   // 下課後緩衝內
  assert.equal(isClassTime(mon(12, 30), slots, 10), false); // 午休
  assert.equal(isClassTime(mon(8, 55), slots, 0), false);   // 無緩衝
});

test('filterClassTimeItems：只留上課時間、壞時間戳剔除', () => {
  const items = [
    { id: 'in', dateTaken: mon(8, 30).getTime() },
    { id: 'buffer', dateTaken: mon(10, 5).getTime() },
    { id: 'out', dateTaken: mon(20, 0).getTime() },
    { id: 'bad', dateTaken: 0 },
    { id: 'none' },
  ];
  assert.deepEqual(filterClassTimeItems(items, slots, 10).map(i => i.id), ['in', 'buffer']);
});

// ---------- 一鍵匯入日期範圍 ----------
test('本學期推算：9–1 月起始 9/1、2–8 月起始 2/1', () => {
  assert.equal(semesterStartDate(new Date(2026, 11, 19)).getTime(), new Date(2026, 8, 1).getTime()); // 12月→今年9/1
  assert.equal(semesterStartDate(new Date(2027, 0, 15)).getTime(), new Date(2026, 8, 1).getTime());  // 1月→去年9/1
  assert.equal(semesterStartDate(new Date(2027, 1, 1)).getTime(), new Date(2027, 1, 1).getTime());   // 2/1當天
  assert.equal(semesterStartDate(new Date(2027, 7, 31)).getTime(), new Date(2027, 1, 1).getTime());  // 8月→2/1
  assert.equal(semesterStartDate(new Date(2026, 8, 1)).getTime(), new Date(2026, 8, 1).getTime());   // 9/1當天
});

test('快捷換算：最近30/90天含今天、自訂、全部', () => {
  const now = new Date(2026, 11, 19, 15, 30);
  assert.equal(importRangeStartMs({ mode: '30d' }, now), new Date(2026, 10, 20).getTime());
  assert.equal(importRangeStartMs({ mode: '90d' }, now), new Date(2026, 8, 21).getTime());
  assert.equal(importRangeStartMs({ mode: 'custom', customDate: '2026-09-01', endDate: '' }, now),
    new Date(2026, 8, 1).getTime());
  assert.equal(importRangeStartMs({ mode: 'all' }, now), null);
  // 跨年：2027-01-15 最近30天 → 2026-12-17
  assert.equal(importRangeStartMs({ mode: '30d' }, new Date(2027, 0, 15)),
    new Date(2026, 11, 17).getTime());
});

test('日期邊界：起始日當天 00:00 含、之前 1ms 排除', () => {
  const now = new Date(2026, 11, 19);
  const range = { mode: 'custom', customDate: '2026-09-01', endDate: '' };
  const start = new Date(2026, 8, 1).getTime();
  assert.equal(isWithinImportRange(start, range, now), true);
  assert.equal(isWithinImportRange(start - 1, range, now), false);
  assert.equal(isWithinImportRange(new Date(2016, 5, 1).getTime(), range, now), false); // 十年前
  assert.equal(isWithinImportRange(0, range, now), false);
  assert.equal(isWithinImportRange(0, { mode: 'all' }, now), true);
  const withEnd = { mode: 'custom', customDate: '2026-09-01', endDate: '2026-09-30' };
  assert.equal(isWithinImportRange(new Date(2026, 8, 30, 23, 59).getTime(), withEnd, now), true);
  assert.equal(isWithinImportRange(new Date(2026, 9, 1).getTime(), withEnd, now), false);
  const items = [
    { id: 'before', dateTaken: start - 1 },
    { id: 'onDay', dateTaken: start },
    { id: 'after', captureTime: start + 86400000 },
  ];
  const { kept, skipped } = filterByImportRange(items, range, now);
  assert.deepEqual(kept.map(i => i.id), ['onDay', 'after']);
  assert.deepEqual(skipped.map(i => i.id), ['before']);
});

test('範圍設定正規化：不合法退回本學期、合法保留', () => {
  assert.deepEqual(normalizeImportRange(undefined), { mode: 'semester', customDate: '', endDate: '' });
  assert.deepEqual(normalizeImportRange({ mode: 'bogus' }), { mode: 'semester', customDate: '', endDate: '' });
  assert.deepEqual(normalizeImportRange({ mode: 'custom', customDate: '' }),
    { mode: 'semester', customDate: '', endDate: '' });
  assert.deepEqual(normalizeImportRange({ mode: 'all', customDate: '2026-01-01', endDate: '' }),
    { mode: 'all', customDate: '2026-01-01', endDate: '' });
  // 溢位日期（2/31）退回本學期起始
  const now = new Date(2026, 11, 19);
  assert.equal(importRangeStartMs({ mode: 'custom', customDate: '2026-02-31' }, now),
    new Date(2026, 8, 1).getTime());
});

test('設定 JSON 匯出/匯入保留匯入範圍', () => {
  const state = {
    subjects: [], slots: [], checkins: [], aliases: {}, importedMediaIds: [],
    settings: { buffer: 10, importRange: { mode: 'custom', customDate: '2026-09-01', endDate: '' } },
  };
  const back = parseConfigImport(JSON.stringify(buildConfigExport(state)));
  assert.deepEqual(back.settings.importRange, { mode: 'custom', customDate: '2026-09-01', endDate: '' });
  const bad = parseConfigImport(JSON.stringify({
    subjects: [], slots: [], settings: { importRange: { mode: 'nope' } },
  }));
  assert.deepEqual(bad.settings.importRange, { mode: 'semester', customDate: '', endDate: '' });
});

// ---------- 學期工作區 ----------
test('遷移：舊版資料包成「本學期」，科目/課表/匯入紀錄不遺失', () => {
  const legacy = {
    subjects: [{ id: 'math', name: '數學' }],
    slots,
    importedMediaIds: ['11', 22, '11'],
  };
  const { semesters, currentSemesterId } = migrateToSemesters(legacy);
  assert.equal(semesters.length, 1);
  assert.equal(semesters[0].name, '本學期');
  assert.equal(currentSemesterId, semesters[0].id);
  assert.deepEqual(semesters[0].subjects, legacy.subjects);
  assert.equal(semesters[0].slots.length, 3);
  assert.deepEqual(semesters[0].importedMediaIds, ['11', '22']);
  // 空資料也給一個本學期
  assert.equal(migrateToSemesters(null).semesters[0].name, '本學期');
  assert.equal(migrateToSemesters({}).semesters.length, 1);
});

test('學期隔離：A 學期照片不出現 B、課表跟著學期走', () => {
  const { semesters } = migrateToSemesters({
    semesters: [
      { id: 'a', name: '115-1', subjects: [{ id: 'math', name: '數學' }], slots, importedMediaIds: ['1'] },
      { id: 'b', name: '115-2', subjects: [{ id: 'eng', name: '英語文' }], slots: [], importedMediaIds: [] },
    ],
    currentSemesterId: 'b',
  });
  assert.equal(semesters[0].slots.length, 3);
  assert.equal(semesters[1].slots.length, 0);
  assert.equal(semesters[1].subjects[0].name, '英語文');
  const photos = [
    { id: 'p1', semesterId: 'a', subjectIds: ['math'] },
    { id: 'p2', semesterId: 'b', subjectIds: ['eng'] },
    { id: 'p3', semesterId: 'a', subjectIds: [] },
  ];
  assert.deepEqual(photosForSemester(photos, 'a').map(p => p.id), ['p1', 'p3']);
  assert.deepEqual(photosForSemester(photos, 'b').map(p => p.id), ['p2']);
  // 同一張相簿照片（同 mediaId/同 hash）可分別進不同學期，匯入紀錄互不誤擋
  assert.deepEqual(semesters[0].importedMediaIds, ['1']);
  assert.deepEqual(semesters[1].importedMediaIds, []);
});

test('遷移照片：無 semesterId 歸入本學期，星號/備註/手動分類保留', () => {
  const photos = [
    { id: 'old', subjectIds: ['math'], starred: true, note: '重點', manualOverride: true },
    { id: 'kept', semesterId: 'b', subjectIds: [] },
    { id: 'orphan', semesterId: 'gone', subjectIds: [] },
  ];
  const { photos: out, changed } = assignLegacyPhotos(photos, 'a', ['a', 'b']);
  assert.deepEqual(changed.map(p => p.id), ['old', 'orphan']);
  assert.equal(out[0].semesterId, 'a');
  assert.equal(out[0].starred, true);
  assert.equal(out[0].note, '重點');
  assert.equal(out[0].manualOverride, true);
  assert.equal(out[1].semesterId, 'b'); // 已有學期的不動
});

test('刪學期只刪該學期；刪到最後一個重置為空本學期', () => {
  const semesters = [
    { id: 'a', name: '115-1', subjects: [], slots: [], importedMediaIds: [] },
    { id: 'b', name: '115-2', subjects: [], slots: [], importedMediaIds: [] },
  ];
  const photos = [
    { id: 'p1', semesterId: 'a' }, { id: 'p2', semesterId: 'b' }, { id: 'p3', semesterId: 'a' },
  ];
  const r = deleteSemesterData(semesters, photos, 'a', 'a');
  assert.deepEqual(r.removedPhotoIds, ['p1', 'p3']);
  assert.deepEqual(r.photos.map(p => p.id), ['p2']);
  assert.deepEqual(r.semesters.map(x => x.id), ['b']);
  assert.equal(r.currentSemesterId, 'b');
  const r2 = deleteSemesterData(r.semesters, r.photos, 'b', 'b');
  assert.equal(r2.semesters.length, 1);
  assert.equal(r2.semesters[0].name, '本學期');
  assert.deepEqual(r2.photos, []);
});

test('批次選取邏輯：切換、全選本頁、是否全選', () => {
  const list = [{ id: '1' }, { id: '2' }, { id: '3' }];
  let sel = toggleSelected(new Set(), '1');
  assert.deepEqual([...sel], ['1']);
  sel = toggleSelected(sel, '1');
  assert.equal(sel.size, 0);
  sel = selectAllInList(new Set(['x']), list);
  assert.equal(isAllSelected(sel, list), true);
  assert.equal(sel.has('x'), true); // 保留既有選取
  assert.equal(isAllSelected(new Set(['1', '2']), list), false);
  assert.equal(isAllSelected(new Set(), []), false);
});

test('設定 JSON v2 涵蓋學期；舊版 JSON 匯入相容', () => {
  const state = {
    semesters: [
      { id: 'a', name: '115-1', subjects: [{ id: 'math', name: '數學' }], slots, importedMediaIds: ['9'] },
      { id: 'b', name: '115-2', subjects: [], slots: [], importedMediaIds: [] },
    ],
    currentSemesterId: 'a', settings: {}, checkins: [], aliases: {},
  };
  const exported = buildConfigExport(state);
  assert.equal(exported.version, 2);
  assert.equal(exported.semesters.length, 2);
  const back = parseConfigImport(JSON.stringify(exported));
  assert.deepEqual(back.semesters.map(x => x.name), ['115-1', '115-2']);
  assert.equal(back.currentSemesterId, 'a');
  assert.equal(back.subjects[0].name, '數學');
  // 舊版 v1：只有 subjects/slots → 包成一個本學期
  const legacy = parseConfigImport(JSON.stringify({
    app: 'class-photo-organizer', version: 1, // 改名前匯出的設定也要能匯入
    subjects: [{ id: 'eng', name: '英語文' }], slots, settings: {}, checkins: [], aliases: {},
    importedMediaIds: ['5'],
  }));
  assert.equal(legacy.semesters.length, 1);
  assert.equal(legacy.semesters[0].name, '本學期');
  assert.equal(legacy.subjects[0].name, '英語文');
  assert.deepEqual(legacy.importedMediaIds, ['5']);
});

// ---------- 每日簽到提醒 ----------
import { parseReminderTime, nextReminderDate, reminderBodyForWeekday, reminderBodiesByWeekday } from '../js/core.js';

test('提醒時間解析', () => {
  assert.deepEqual(parseReminderTime('20:00'), { hour: 20, minute: 0 });
  assert.deepEqual(parseReminderTime('7:05'), { hour: 7, minute: 5 });
  assert.equal(parseReminderTime('24:00'), null);
  assert.equal(parseReminderTime(''), null);
  assert.equal(parseReminderTime('abc'), null);
});

test('下次提醒：今天還沒到用今天，到了排明天', () => {
  const before = new Date(2026, 11, 21, 19, 59, 0);
  assert.equal(nextReminderDate('20:00', before).getTime(), new Date(2026, 11, 21, 20, 0, 0).getTime());
  const exact = new Date(2026, 11, 21, 20, 0, 0);
  assert.equal(nextReminderDate('20:00', exact).getTime(), new Date(2026, 11, 22, 20, 0, 0).getTime());
  const after = new Date(2026, 11, 21, 23, 30, 0);
  assert.equal(nextReminderDate('07:30', after).getTime(), new Date(2026, 11, 22, 7, 30, 0).getTime());
  // 跨月
  const monthEnd = new Date(2026, 11, 31, 21, 0, 0);
  assert.equal(nextReminderDate('20:00', monthEnd).getTime(), new Date(2027, 0, 1, 20, 0, 0).getTime());
  // 不合法時間退回 20:00
  assert.equal(nextReminderDate('xx', before).getTime(), new Date(2026, 11, 21, 20, 0, 0).getTime());
});

test('提醒內文：依當天科目去重排序，沒課用通用文案', () => {
  const names = { math: '數學', labA: '程控實習', labB: '電子實習', eng: '英語文' };
  assert.equal(reminderBodyForWeekday(slots, names, 1),
    '今天有數學、程控實習、電子實習，匯入今天拍的課堂照片，順便複習重點吧！');
  assert.equal(reminderBodyForWeekday(slots, names, 2),
    '今天有英語文，匯入今天拍的課堂照片，順便複習重點吧！');
  assert.equal(reminderBodyForWeekday(slots, names, 7),
    '匯入今天拍的課堂照片，順便複習重點吧！');
  const week = reminderBodiesByWeekday(slots, names);
  assert.deepEqual(Object.keys(week), ['1', '2', '3', '4', '5', '6', '7']);
});

test('主題配色正規化（舊備份缺 theme 補預設藍）', () => {
  assert.equal(THEMES.length, 5);
  assert.equal(normalizeTheme('teal'), 'teal');
  assert.equal(normalizeTheme(undefined), 'blue');
  assert.equal(normalizeTheme('不存在'), 'blue');
});

test('考前複習：依科目與範圍整理重點、最近與備註', () => {
  const now = new Date(2027, 0, 1, 12).getTime();
  const d = n => now - n * 86400000;
  const items = [
    { id:'a', subjectIds:['math'], captureTime:d(40), starred:true, note:'公式' },
    { id:'b', subjectIds:['math'], captureTime:d(2), starred:false, note:'' },
    { id:'c', subjectIds:['eng'], captureTime:d(1), starred:true, note:'' },
    { id:'e', subjectIds:['math','eng'], captureTime:d(20), starred:false, note:'易錯' },
    { id:'f', subjectIds:[], captureTime:d(0), starred:false, note:'  ' },
  ];
  const r = buildExamReview(items, { subjectId:'math', rangeDays:7, now });
  assert.deepEqual(r.starred.map(x=>x.id), ['a']); // 重點不受範圍限制
  assert.deepEqual(r.recent.map(x=>x.id), ['b']);
  assert.deepEqual(r.notes.map(x=>x.id), ['a']); // 範圍外非重點備註不列
  assert.equal(r.total, 3);
  const all = buildExamReview(items, { subjectId:'all', rangeDays:null, now });
  assert.deepEqual(all.starred.map(x=>x.id), ['c','a']);
  assert.deepEqual(all.recent.map(x=>x.id), ['f','b','e']);
  assert.deepEqual(all.notes.map(x=>x.id), ['e','a']);
});

test('調課例外：補課日照來源星期、停課日無課、一般日照課表', () => {
  const slots = [
    { id:'m1', weekday:1, start:'08:00', end:'08:50', subjectIds:['math'] },
    { id:'t1', weekday:2, start:'08:00', end:'08:50', subjectIds:['eng'] },
  ];
  // 2027-01-02 是週六，補週一的課
  const exSlots = buildExceptionSlots(slots, 1, 6);
  assert.equal(exSlots.length, 1);
  assert.equal(exSlots[0].weekday, 6);
  assert.deepEqual(exSlots[0].subjectIds, ['math']);
  assert.deepEqual(buildExceptionSlots(slots, 'off', 6), []);
  const exceptions = [{ date:'2027-01-02', label:'補週一課', slots: exSlots },
                      { date:'2027-01-04', label:'停課', slots: [] }];
  assert.equal(slotsForDate(slots, exceptions, '2027-01-02')[0].subjectIds[0], 'math');
  assert.deepEqual(slotsForDate(slots, exceptions, '2027-01-04'), []);
  assert.equal(slotsForDate(slots, exceptions, '2027-01-05'), slots);
  assert.equal(exceptionForDate(exceptions, '2027-01-02').label, '補週一課');
  // 例外隨學期保存、舊資料補空陣列
  const mig = migrateToSemesters({ semesters:[{ id:'s1', name:'x', subjects:[], slots, exceptions }] });
  assert.equal(mig.semesters[0].exceptions.length, 2);
  const old = migrateToSemesters({ subjects:[], slots });
  assert.deepEqual(old.semesters[0].exceptions, []);
});

test('外觀正規化：三風格與淺深色', () => {
  assert.equal(normalizeAppearanceStyle('c'),'c');
  assert.equal(normalizeAppearanceStyle('x'),'a');
  assert.equal(normalizeAppearanceMode('dark'),'dark');
  assert.equal(normalizeAppearanceMode(undefined),'auto');
  assert.equal(resolveAppearanceMode('auto',true),'dark');
  assert.equal(resolveAppearanceMode('auto',false),'light');
  assert.equal(resolveAppearanceMode('light',true),'light');
});
