import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPdfFile, pdfTitleFromName, itemType, isPdfItem, planPdfImportClassification,
  normalizeAnnotations, mergeAnnotations, ANNOTATION_LIMITS, mergeDuplicateMetadata,
} from '../js/core.js';
import {
  BACKUP_FORMAT, BACKUP_FORMAT_VERSION, photoExtension,
  buildZipBlob, parseZip, buildBackupData, validateBackupData,
  planMergeRestore, planOverwriteRestore,
} from '../js/backup.js';

const enc = new TextEncoder();
let seq = 0;
const newId = () => `new-${++seq}`;

// ---------- core：PDF 判斷與標題 ----------
test('isPdfFile：副檔名或 MIME 任一成立', () => {
  assert.equal(isPdfFile('筆記.pdf', ''), true);
  assert.equal(isPdfFile('筆記.PDF', 'application/octet-stream'), true);
  assert.equal(isPdfFile('筆記', 'application/pdf'), true);
  assert.equal(isPdfFile('', 'application/pdf; charset=binary'), true);
  assert.equal(isPdfFile('IMG_1.jpg', 'image/jpeg'), false);
  assert.equal(isPdfFile('pdf筆記.jpg', ''), false);
  assert.equal(isPdfFile('', ''), false);
  assert.equal(isPdfFile(null, undefined), false);
});

test('pdfTitleFromName：去副檔名、底線/連字號轉空格、空則未命名筆記', () => {
  assert.equal(pdfTitleFromName('電子學_第3章-重點.pdf'), '電子學 第3章 重點');
  assert.equal(pdfTitleFromName('circuit--notes__v2.PDF'), 'circuit notes v2');
  assert.equal(pdfTitleFromName('  數學 筆記 .pdf'), '數學 筆記');
  assert.equal(pdfTitleFromName('v1.2_筆記.pdf'), 'v1.2 筆記'); // 中間的點保留
  assert.equal(pdfTitleFromName('C:\\Users\\x\\物理_講義.pdf'), '物理 講義'); // 去路徑
  assert.equal(pdfTitleFromName('.pdf'), '未命名筆記');
  assert.equal(pdfTitleFromName('---.pdf'), '未命名筆記');
  assert.equal(pdfTitleFromName(''), '未命名筆記');
  assert.equal(pdfTitleFromName(null), '未命名筆記');
});

test('itemType / isPdfItem：舊照片無 type 視為 photo', () => {
  assert.equal(itemType({ type: 'pdf', name: 'a.pdf' }), 'pdf');
  assert.equal(itemType({ type: 'photo', name: 'a.jpg' }), 'photo');
  assert.equal(itemType({ name: 'IMG_1.jpg', mime: 'image/jpeg' }), 'photo'); // 舊照片
  assert.equal(itemType({ name: 'a.pdf' }), 'pdf');                            // 無 type 時推斷
  assert.equal(itemType({ mime: 'application/pdf' }), 'pdf');
  assert.equal(itemType(null), 'photo');
  assert.equal(isPdfItem({ type: 'pdf' }), true);
  assert.equal(isPdfItem({ name: 'IMG_1.jpg' }), false);
});

test('planPdfImportClassification：手動選科目優先，否則依檔案時間分類', () => {
  const slots = [
    { id: 's1', weekday: 1, start: '08:00', end: '08:50', subjectIds: ['math'], primarySubjectId: 'math' },
  ];
  const mon0830 = new Date(2026, 11, 21, 8, 30).getTime(); // 2026-12-21 週一
  // 手動選了科目 → 用手動的，即使檔案時間落在別的課
  assert.deepEqual(
    planPdfImportClassification({ subjectIds: ['eng', 'eng'], primarySubjectId: 'eng', fileTime: mon0830, slots }),
    { subjectIds: ['eng'], primarySubjectId: 'eng', manualOverride: true, matchType: 'manual', slotIds: [] });
  // 手動 primary 不在清單內 → 取第一個
  assert.equal(planPdfImportClassification({ subjectIds: ['eng'], primarySubjectId: 'math' }).primarySubjectId, 'eng');
  // 沒手動選 → 依檔案時間比對課表
  const byTime = planPdfImportClassification({ fileTime: mon0830, slots, bufferMinutes: 10 });
  assert.equal(byTime.matchType, 'exact');
  assert.deepEqual(byTime.subjectIds, ['math']);
  assert.equal(byTime.manualOverride, false);
  // 課外時間 / 無時間 → 未分類
  assert.equal(planPdfImportClassification({ fileTime: new Date(2026, 11, 21, 20, 0).getTime(), slots }).matchType, 'none');
  assert.deepEqual(planPdfImportClassification({ slots }),
    { subjectIds: [], primarySubjectId: null, manualOverride: false, matchType: 'none', slotIds: [] });
});

// ---------- backup：格式 v2 ----------
function sampleState() {
  return {
    semesters: [{
      id: 'sem-1', name: '115-1',
      subjects: [{ id: 'sub-a', name: '電子學', color: '#4f46e5', emoji: '⚡', note: '' }],
      slots: [], importedMediaIds: [],
    }],
    currentSemesterId: 'sem-1', aliases: {}, checkins: [], settings: {},
  };
}
function sampleItems() {
  return [
    { id: 'p1', blob: new Blob(['fake-jpeg'], { type: 'image/jpeg' }), thumbBlob: null,
      semesterId: 'sem-1', subjectIds: ['sub-a'], primarySubjectId: 'sub-a',
      captureTime: 1766000000000, source: 'exif', starred: false, note: '',
      manualOverride: false, hash: 'sha256:aaa', name: 'IMG_1.jpg', importedAt: 1 },
    { id: 'pdf1', type: 'pdf', title: '電子學 第3章', pageCount: 12,
      annotations: { '0': [{ tool: 'pen', color: '#ff0000', width: 0.004, points: [[0.1, 0.2], [0.3, 0.4]] }] },
      blob: new Blob(['%PDF-fake'], { type: 'application/pdf' }), thumbBlob: new Blob(['t']),
      mime: 'application/pdf', semesterId: 'sem-1', subjectIds: ['sub-a'], primarySubjectId: 'sub-a',
      captureTime: 1766003600000, source: 'file', starred: true, note: '考前看',
      manualOverride: true, hash: 'sha256:pdf1', name: '電子學_第3章.pdf', importedAt: 2 },
  ];
}

test('photoExtension 支援 pdf', () => {
  assert.equal(photoExtension('筆記.pdf', ''), 'pdf');
  assert.equal(photoExtension('筆記', 'application/pdf'), 'pdf');
  assert.equal(photoExtension('筆記.jpg', 'application/pdf'), 'pdf'); // MIME 優先
  assert.equal(photoExtension('IMG_1.jpg', 'image/jpeg'), 'jpg');
});

test('備份 v2 roundtrip：PDF metadata 保留、manifest 計數拆分', async () => {
  const items = sampleItems();
  const { manifest, data } = buildBackupData({ state: sampleState(), photos: items, appVersion: '1.5' });
  assert.equal(BACKUP_FORMAT_VERSION, 2);
  assert.equal(manifest.formatVersion, 2);
  assert.equal(data.version, 2);
  assert.equal(manifest.photoCount, 2);      // 總項目數（舊 UI 語意不變）
  assert.equal(manifest.pdfCount, 1);
  assert.equal(manifest.photoOnlyCount, 1);
  const pdfMeta = data.photos.find(m => m.id === 'pdf1');
  assert.equal(pdfMeta.type, 'pdf');
  assert.equal(pdfMeta.title, '電子學 第3章');
  assert.equal(pdfMeta.pageCount, 12);
  assert.equal(pdfMeta.entry, 'photos/pdf1.pdf');
  assert.equal(pdfMeta.mime, 'application/pdf');
  assert.deepEqual(pdfMeta.annotations,
    { '0': [{ tool: 'pen', color: '#ff0000', width: 0.004, points: [[0.1, 0.2], [0.3, 0.4]] }] });
  assert.notEqual(pdfMeta.annotations, items[1].annotations); // 深拷貝不共用
  items[1].annotations['0'][0].points.push([0.9, 0.9]);       // 改原物件不影響備份
  assert.equal(pdfMeta.annotations['0'][0].points.length, 2);
  assert.equal('blob' in pdfMeta, false);
  assert.equal('thumbBlob' in pdfMeta, false);
  const photoMeta = data.photos.find(m => m.id === 'p1');
  assert.equal(photoMeta.type, 'photo');
  assert.equal(photoMeta.title, null);
  assert.equal(photoMeta.pageCount, null);
  assert.deepEqual(photoMeta.annotations, {});

  // 經 ZIP + JSON 序列化再還原，metadata 不遺失
  const zip = await buildZipBlob([
    { name: 'manifest.json', bytes: enc.encode(JSON.stringify(manifest)) },
    { name: 'data.json', bytes: enc.encode(JSON.stringify(data)) },
    ...data.photos.map(m => ({ name: m.entry, blob: items.find(p => p.id === m.id).blob })),
  ]);
  const parsed = await parseZip(zip);
  assert.equal(await parsed.readText('photos/pdf1.pdf'), '%PDF-fake');
  const backup = validateBackupData(JSON.parse(await parsed.readText('data.json')));
  const restored = backup.photos.find(m => m.id === 'pdf1');
  assert.equal(restored.type, 'pdf');
  assert.equal(restored.title, '電子學 第3章');
  assert.equal(restored.pageCount, 12);
  assert.equal(restored.mime, 'application/pdf');
  assert.deepEqual(restored.annotations,
    { '0': [{ tool: 'pen', color: '#ff0000', width: 0.004, points: [[0.1, 0.2], [0.3, 0.4]] }] });

  // 覆蓋與合併規劃都完整保留 type/title/pageCount
  const overwrite = planOverwriteRestore(backup);
  const owPdf = overwrite.photoPlan.find(x => x.meta.id === 'pdf1').photo;
  assert.deepEqual(
    { type: owPdf.type, title: owPdf.title, pageCount: owPdf.pageCount, mime: owPdf.mime },
    { type: 'pdf', title: '電子學 第3章', pageCount: 12, mime: 'application/pdf' });
  assert.deepEqual(owPdf.annotations, restored.annotations); // 覆蓋完整保留註記
  assert.notEqual(owPdf.annotations, overwrite.photoPlan.find(x => x.meta.id === 'pdf1').meta.annotations);
  const merge = planMergeRestore(
    { semesters: [], aliases: {}, checkins: [] }, backup, [], newId);
  const mgPdf = merge.photoPlan.find(x => x.meta.id === 'pdf1');
  assert.equal(mgPdf.action, 'add');
  assert.equal(mgPdf.photo.type, 'pdf');
  assert.equal(mgPdf.photo.title, '電子學 第3章');
  assert.equal(mgPdf.photo.pageCount, 12);
});

test('PDF 缺 title/pageCount：標題由檔名推導、頁數 null、entry 仍為 pdf', () => {
  const items = [{
    id: 'pdf2', type: 'pdf', blob: new Blob(['%PDF'], { type: '' }), // blob 無 MIME 也要認 type
    semesterId: 'sem-1', subjectIds: [], primarySubjectId: null,
    captureTime: 1, source: 'file', hash: 'sha256:pdf2', name: '物理_講義-第二章.pdf',
  }];
  const { manifest, data } = buildBackupData({ state: sampleState(), photos: items, appVersion: '1.5' });
  assert.equal(manifest.pdfCount, 1);
  assert.equal(data.photos[0].title, '物理 講義 第二章');
  assert.equal(data.photos[0].pageCount, null);
  assert.equal(data.photos[0].entry, 'photos/pdf2.pdf');
  assert.equal(data.photos[0].mime, 'application/pdf');
});

test('舊版 v1 備份還原相容：項目補 type photo，規劃不遺失', () => {
  // 手造 v1 data（項目無 type/title/pageCount）
  const v1 = {
    format: BACKUP_FORMAT, version: 1, appVersion: '1.3', exportedAt: '2026-12-19T12:00:00.000Z',
    semesters: sampleState().semesters, currentSemesterId: 'sem-1',
    aliases: {}, checkins: [], settings: {},
    photos: [{
      id: 'old1', entry: 'photos/old1.jpg', mime: 'image/jpeg', size: 9, semesterId: 'sem-1',
      subjectIds: ['sub-a'], primarySubjectId: 'sub-a', captureTime: 1766000000000, source: 'exif',
      starred: true, note: '重點', manualOverride: true, hash: 'sha256:old', name: 'IMG_old.jpg',
      importedAt: 1, lastModified: null, mediaId: null,
    }],
  };
  const backup = validateBackupData(JSON.parse(JSON.stringify(v1)));
  assert.equal(backup.version, 1);
  assert.equal(backup.photos[0].type, 'photo');
  assert.equal(backup.photos[0].title, null);
  assert.equal(backup.photos[0].pageCount, null);
  assert.deepEqual(backup.photos[0].annotations, {}); // 舊備份無 annotations 補 {}
  assert.equal(backup.photos[0].starred, true);
  const overwrite = planOverwriteRestore(backup);
  assert.equal(overwrite.photoPlan[0].photo.type, 'photo');
  const merge = planMergeRestore({ semesters: [], aliases: {}, checkins: [] }, backup, [], newId);
  assert.equal(merge.photoPlan[0].action, 'add');
  assert.equal(merge.photoPlan[0].photo.type, 'photo');
  // validate 不改原 raw 物件
  assert.equal('type' in v1.photos[0], false);
});

test('合併去重含 PDF：同 hash 跳過並補齊本機缺的標題/頁數', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: sampleItems(), appVersion: '1.5' });
  const backup = validateBackupData(JSON.parse(JSON.stringify(data)));
  const current = { semesters: sampleState().semesters, aliases: {}, checkins: [] };
  // 本機已有同內容 PDF（缺 title/pageCount、未星號）
  const existing = [{
    id: 'local-pdf', type: 'pdf', semesterId: 'sem-1', hash: 'sha256:pdf1',
    starred: false, note: '', manualOverride: false, subjectIds: ['sub-a'],
  }];
  const plan = planMergeRestore(current, backup, existing, newId);
  assert.equal(plan.stats.skippedDuplicates, 1); // PDF 去重
  assert.equal(plan.stats.addedPhotos, 1);       // 只新增照片 p1
  const skip = plan.photoPlan.find(x => x.action === 'skip');
  assert.equal(skip.existingId, 'local-pdf');
  assert.equal(skip.merged.starred, true);
  assert.equal(skip.merged.type, 'pdf');
  assert.equal(skip.merged.title, '電子學 第3章');
  assert.equal(skip.merged.pageCount, 12);
});

test('合併去重：備份內重複的 PDF 也只加一份', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: sampleItems(), appVersion: '1.5' });
  const pdfMeta = data.photos.find(m => m.id === 'pdf1');
  data.photos.push({ ...pdfMeta, id: 'pdf1-copy', entry: 'photos/pdf1-copy.pdf' });
  const backup = validateBackupData(data);
  const plan = planMergeRestore({ semesters: [], aliases: {}, checkins: [] }, backup, [], newId);
  assert.equal(plan.stats.addedPhotos, 2);
  assert.equal(plan.stats.skippedDuplicates, 1);
});

test('版本判斷：比目前格式新的備份被拒絕（舊版邏輯同理擋 v2）', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: sampleItems(), appVersion: '1.5' });
  assert.throws(() => validateBackupData({ ...data, version: BACKUP_FORMAT_VERSION + 1 }), /比目前 App 新/);
  assert.throws(() => validateBackupData({ ...data, version: 99 }), /比目前 App 新/);
  assert.throws(() => validateBackupData({ ...data, version: 0 }), /版本不正確/);
  assert.throws(() => validateBackupData({ ...data, version: undefined }), /版本不正確/);
  // v1 與 v2 都接受
  assert.equal(validateBackupData({ ...data, version: 1 }).version, 1);
  assert.equal(validateBackupData({ ...data, version: 2 }).version, 2);
});

// ---------- PDF 註記正規化 / 聯集 ----------
const strokeA = { tool: 'pen', color: '#FF0000', width: 0.004, points: [[0.1, 0.2], [0.3, 0.4]] };
const strokeB = { tool: 'highlighter', color: '#ffff00', width: 0.02, points: [[0.5, 0.5]] };
const strokeC = { tool: 'pen', color: '#0000ff', width: 0.004, points: [[0.7, 0.8]] };

test('normalizeAnnotations：合法保留、顏色小寫、深拷貝', () => {
  const raw = { '2': [strokeB], '0': [strokeA] };
  const out = normalizeAnnotations(raw);
  assert.deepEqual(Object.keys(out), ['0', '2']); // 頁碼排序
  assert.equal(out['0'][0].color, '#ff0000');
  assert.deepEqual(out['0'][0].points, [[0.1, 0.2], [0.3, 0.4]]);
  assert.notEqual(out['0'], raw['0']);
  assert.notEqual(out['0'][0], strokeA);
  assert.notEqual(out['0'][0].points, strokeA.points);
  assert.deepEqual(normalizeAnnotations(undefined), {});
  assert.deepEqual(normalizeAnnotations(null), {});
  assert.deepEqual(normalizeAnnotations([]), {});
  assert.deepEqual(normalizeAnnotations('x'), {});
});

test('normalizeAnnotations：非法 page key / stroke 丟棄、座標與筆寬夾值', () => {
  const out = normalizeAnnotations({
    '-1': [strokeA], '1.5': [strokeA], abc: [strokeA], '__proto__': [strokeA],
    '10000': [strokeA],            // 超過 maxPageIndex
    '3': 'not-array',
    '4': [],                       // 空頁省略
    '01': [strokeC],               // 正規化為 "1"
    '1': [strokeA],                // 與 "01" 同頁合併（先出現的 key 在前）
    '5': [
      { tool: 'marker', color: '#ff0000', width: 0.004, points: [[0, 0]] },   // 工具不合法
      { tool: 'pen', color: 'red', width: 0.004, points: [[0, 0]] },          // 顏色不合法
      { tool: 'pen', color: '#ff0000', width: 0, points: [[0, 0]] },          // 筆寬不合法
      { tool: 'pen', color: '#ff0000', width: '0.004', points: [[0, 0]] },    // 型別不合法
      { tool: 'pen', color: '#ff0000', width: 0.004, points: [] },            // 無點
      { tool: 'pen', color: '#ff0000', width: 0.004, points: [['x', 0], [null, 1]] }, // 點全壞
      { tool: 'eraser', width: 5, points: [[-0.5, 1.5], [0.5, 0.5, 99]] },    // 橡皮擦缺色補黑、夾值、去多餘座標
      { ...strokeB, extra: 'junk' },                                          // 額外欄位丟棄
    ],
  });
  assert.deepEqual(Object.keys(out), ['1', '5']);
  assert.equal(out['1'].length, 2);
  assert.deepEqual(out['5'], [
    { tool: 'eraser', color: '#000000', width: ANNOTATION_LIMITS.maxWidth, points: [[0, 1], [0.5, 0.5]] },
    { tool: 'highlighter', color: '#ffff00', width: 0.02, points: [[0.5, 0.5]] },
  ]);
  assert.equal({}.polluted, undefined); // __proto__ key 未污染
});

test('normalizeAnnotations：數量上限截斷（防惡意備份）', () => {
  const manyStrokes = Array.from({ length: ANNOTATION_LIMITS.maxStrokesPerPage + 5 },
    (_, i) => ({ tool: 'pen', color: '#000000', width: 0.004, points: [[i / 10000, 0]] }));
  const out = normalizeAnnotations({ '0': manyStrokes });
  assert.equal(out['0'].length, ANNOTATION_LIMITS.maxStrokesPerPage);
  const manyPoints = [{ tool: 'pen', color: '#000000', width: 0.004,
    points: Array.from({ length: ANNOTATION_LIMITS.maxPointsPerStroke + 100 }, () => [0.5, 0.5]) }];
  assert.equal(normalizeAnnotations({ '0': manyPoints })['0'][0].points.length,
    ANNOTATION_LIMITS.maxPointsPerStroke);
  const manyPages = {};
  for (let i = 0; i < ANNOTATION_LIMITS.maxPages + 5; i++) manyPages[String(i)] = [strokeC];
  assert.equal(Object.keys(normalizeAnnotations(manyPages)).length, ANNOTATION_LIMITS.maxPages);
});

test('mergeAnnotations：同頁聯集、相同筆畫去重、順序與深拷貝', () => {
  const a = { '0': [strokeA], '1': [strokeB] };
  const b = { '0': [{ ...strokeA, color: '#ff0000' }, strokeC], '2': [strokeB] }; // A 僅大小寫不同→視為相同
  const merged = mergeAnnotations(a, b);
  assert.deepEqual(Object.keys(merged), ['0', '1', '2']);
  assert.equal(merged['0'].length, 2);                    // A 去重 + C 新增
  assert.equal(merged['0'][1].color, '#0000ff');          // b 的新筆畫接後
  assert.equal(merged['1'].length, 1);
  assert.equal(merged['2'].length, 1);
  assert.deepEqual(mergeAnnotations(null, a), normalizeAnnotations(a));
  assert.deepEqual(mergeAnnotations(a, undefined), normalizeAnnotations(a));
  assert.notEqual(merged['0'][0], strokeA);
  // 重複檔 metadata 合併也帶註記聯集
  const dup = mergeDuplicateMetadata(
    { starred: false, note: '', subjectIds: [], annotations: a },
    [{ starred: true, note: '', subjectIds: [], annotations: b }]);
  assert.deepEqual(dup.annotations, merged);
});

test('備份含惡意/壞註記：validate 時正規化，不整份拒絕', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: sampleItems(), appVersion: '1.5' });
  const pdfMeta = data.photos.find(m => m.id === 'pdf1');
  pdfMeta.annotations = {
    '0': [{ tool: 'pen', color: '#FF0000', width: 99, points: [[-1, 2]] }, { tool: 'x' }],
    evil: [strokeA],
  };
  const backup = validateBackupData(JSON.parse(JSON.stringify(data)));
  assert.deepEqual(backup.photos.find(m => m.id === 'pdf1').annotations,
    { '0': [{ tool: 'pen', color: '#ff0000', width: ANNOTATION_LIMITS.maxWidth, points: [[0, 1]] }] });
  // v2 舊備份（註記功能前）缺 annotations → 補 {}
  delete pdfMeta.annotations;
  const old = validateBackupData(JSON.parse(JSON.stringify(data)));
  assert.deepEqual(old.photos.find(m => m.id === 'pdf1').annotations, {});
});

test('合併還原重複 PDF：annotations 取聯集，兩邊筆畫不遺失', () => {
  const items = sampleItems();
  items[1].annotations = { '0': [strokeA, strokeC], '2': [strokeB] }; // 備份側
  const { data } = buildBackupData({ state: sampleState(), photos: items, appVersion: '1.5' });
  const backup = validateBackupData(JSON.parse(JSON.stringify(data)));
  const current = { semesters: sampleState().semesters, aliases: {}, checkins: [] };
  const existing = [{
    id: 'local-pdf', type: 'pdf', semesterId: 'sem-1', hash: 'sha256:pdf1',
    starred: false, note: '', manualOverride: false, subjectIds: ['sub-a'],
    annotations: { '0': [strokeA], '1': [strokeC] }, // 本機側（A 與備份重複）
  }];
  const plan = planMergeRestore(current, backup, existing, newId);
  const skip = plan.photoPlan.find(x => x.action === 'skip');
  assert.equal(skip.existingId, 'local-pdf');
  assert.deepEqual(Object.keys(skip.merged.annotations), ['0', '1', '2']);
  assert.equal(skip.merged.annotations['0'].length, 2); // A 去重、C 併入
  assert.equal(skip.merged.annotations['1'].length, 1); // 本機獨有保留
  assert.equal(skip.merged.annotations['2'].length, 1); // 備份獨有併入
  // 合併新增（非重複）也完整保留註記且與 meta 不共用物件
  const mergeNew = planMergeRestore({ semesters: [], aliases: {}, checkins: [] }, backup, [], newId);
  const added = mergeNew.photoPlan.find(x => x.meta.id === 'pdf1');
  assert.deepEqual(added.photo.annotations, normalizeAnnotations(items[1].annotations));
  assert.notEqual(added.photo.annotations, added.meta.annotations);
});
