import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyPhoto, shouldReclassify, scheduleToCsv, parseScheduleCsv,
  buildConfigExport, parseConfigImport, computeStreak, parseExifDateTimeOriginal,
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
  // 斷一天 → 歸零
  assert.equal(computeStreak(['2026-12-16'], today).currentStreak, 0);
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
