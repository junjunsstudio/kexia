import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  crc32, buildZipBlob, parseZip,
  encryptBackupBlob, decryptBackupBlob, isEncryptedBackup,
  buildBackupData, validateBackupData, planMergeRestore, planOverwriteRestore,
} from '../js/backup.js';

const enc = new TextEncoder();
let seq = 0;
const newId = () => `new-${++seq}`;

test('crc32 已知值', () => {
  assert.equal(crc32(enc.encode('123456789')), 0xCBF43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('ZIP roundtrip：中文檔名、空檔、二進位', async () => {
  const bin = new Uint8Array([0, 1, 2, 255, 254, 0x50, 0x4b]);
  const zip = await buildZipBlob([
    { name: 'manifest.json', bytes: enc.encode('{"a":1}') },
    { name: 'photos/課照-1.jpg', blob: new Blob([bin]) },
    { name: 'photos/empty.jpg', bytes: new Uint8Array(0) },
  ]);
  const parsed = await parseZip(zip);
  assert.equal(parsed.entries.size, 3);
  assert.equal(await parsed.readText('manifest.json'), '{"a":1}');
  assert.deepEqual(await parsed.read('photos/課照-1.jpg'), bin);
  assert.equal((await parsed.read('photos/empty.jpg')).length, 0);
  await assert.rejects(() => parsed.read('不存在.jpg'), /缺少/);
});

test('ZIP 損壞偵測：截斷、內容竄改 CRC 不符、非 ZIP', async () => {
  const zip = await buildZipBlob([{ name: 'a.txt', bytes: enc.encode('hello world') }]);
  const bytes = new Uint8Array(await zip.arrayBuffer());
  await assert.rejects(() => parseZip(new Blob([bytes.slice(0, 10)])), /太小|結尾/);
  const tampered = bytes.slice();
  tampered[35] ^= 0xFF; // 資料區（30 header + 5 檔名）
  const parsed = await parseZip(new Blob([tampered]));
  await assert.rejects(() => parsed.read('a.txt'), /CRC/);
  await assert.rejects(() => parseZip(new Blob([enc.encode('not a zip at all........')])), /結尾/);
});

test('加密備份 roundtrip 與錯誤密碼', async () => {
  const zip = await buildZipBlob([{ name: 'a.txt', bytes: enc.encode('secret-data') }]);
  const encrypted = await encryptBackupBlob(zip, '正確密碼123');
  assert.equal(await isEncryptedBackup(encrypted), true);
  assert.equal(await isEncryptedBackup(zip), false);
  const decrypted = await decryptBackupBlob(encrypted, '正確密碼123');
  const parsed = await parseZip(decrypted);
  assert.equal(await parsed.readText('a.txt'), 'secret-data');
  await assert.rejects(() => decryptBackupBlob(encrypted, '錯誤密碼'), /密碼不正確/);
});

// 合成資料（無真實照片/課表）
function sampleState() {
  return {
    semesters: [{
      id: 'sem-1', name: '115-1',
      subjects: [
        { id: 'sub-a', name: '電子學', color: '#4f46e5', emoji: '⚡', note: '' },
        { id: 'sub-b', name: '數學', color: '#0891b2', emoji: '🧮', note: '' },
      ],
      slots: [{ id: 'slot-1', weekday: 1, start: '08:00', end: '08:50', subjectIds: ['sub-a'], primarySubjectId: 'sub-a' }],
      importedMediaIds: ['111'],
    }],
    currentSemesterId: 'sem-1',
    aliases: { '專業課輔B': '電子學' },
    checkins: ['2026-12-18', '2026-12-19'],
    settings: { buffer: 10, quality: 'original', importRange: { mode: 'semester', customDate: '' } },
  };
}
function samplePhotos() {
  return [
    { id: 'p1', blob: new Blob(['fake-jpeg-1'], { type: 'image/jpeg' }), thumbBlob: new Blob(['t']),
      semesterId: 'sem-1', subjectIds: ['sub-a'], primarySubjectId: 'sub-a',
      captureTime: 1766000000000, source: 'exif', starred: true, note: '重點',
      manualOverride: true, hash: 'sha256:aaa', name: 'IMG_1.jpg', importedAt: 1, mediaId: '111' },
    { id: 'p2', blob: new Blob(['fake-jpeg-2'], { type: 'image/jpeg' }), thumbBlob: null,
      semesterId: 'sem-1', subjectIds: ['sub-a', 'sub-b'], primarySubjectId: 'sub-b',
      captureTime: 1766003600000, source: 'file', starred: false, note: '',
      manualOverride: false, hash: 'sha256:bbb', name: 'IMG_2.jpg', importedAt: 2, mediaId: null },
  ];
}

test('備份資料組裝與驗證（縮圖不入備份、metadata 完整）', () => {
  const { manifest, data } = buildBackupData({
    state: sampleState(), photos: samplePhotos(), appVersion: '1.3',
    exportedAt: new Date('2026-12-19T12:00:00'),
  });
  assert.equal(manifest.photoCount, 2);
  assert.equal(manifest.semesterCount, 1);
  assert.deepEqual(manifest.semesterNames, ['115-1']);
  assert.equal(data.photos[0].entry, 'photos/p1.jpg');
  assert.equal(data.photos[0].starred, true);
  assert.equal('blob' in data.photos[0], false);
  assert.equal('thumbBlob' in data.photos[0], false);
  const validated = validateBackupData(JSON.parse(JSON.stringify(data)));
  assert.equal(validated.photos.length, 2);
  assert.equal(validated.photos[1].subjectIds.length, 2); // 雙標籤保留
  assert.throws(() => validateBackupData({ format: 'other' }), /不是課匣/);
  // 改名前匯出的備份（舊 format）照樣能還原
  const legacy = validateBackupData({ ...JSON.parse(JSON.stringify(data)), format: 'class-photo-organizer-backup' });
  assert.equal(legacy.photos.length, 2);
  assert.throws(() => validateBackupData({ ...data, version: 99 }), /比目前 App 新/);
});

test('完整流程：備份 ZIP → 解析 → 覆蓋還原資料一致', async () => {
  const state = sampleState(), photos = samplePhotos();
  const { manifest, data } = buildBackupData({ state, photos, appVersion: '1.3' });
  const zip = await buildZipBlob([
    { name: 'manifest.json', bytes: enc.encode(JSON.stringify(manifest)) },
    { name: 'data.json', bytes: enc.encode(JSON.stringify(data)) },
    ...data.photos.map(m => ({ name: m.entry, blob: photos.find(p => p.id === m.id).blob })),
  ]);
  const parsed = await parseZip(zip);
  const restoredManifest = JSON.parse(await parsed.readText('manifest.json'));
  assert.equal(restoredManifest.photoCount, 2);
  const backup = validateBackupData(JSON.parse(await parsed.readText('data.json')));
  const plan = planOverwriteRestore(backup);
  assert.equal(plan.semesters[0].subjects.length, 2);
  assert.equal(plan.settings.onboarded, true);
  assert.equal(plan.photoPlan.length, 2);
  for (const item of plan.photoPlan) {
    const bytes = await parsed.read(item.meta.entry);
    const original = photos.find(p => p.id === item.meta.id);
    assert.equal(new TextDecoder().decode(bytes), await original.blob.text());
    assert.equal(item.photo.starred, original.starred);
    assert.equal(item.photo.note, original.note);
    assert.equal(item.photo.manualOverride, original.manualOverride);
  }
});

test('合併還原：同名學期合併、hash 去重、星號備註聯集、新學期新增', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: samplePhotos(), appVersion: '1.3' });
  // 備份再多一個不同名學期與一張照片
  data.semesters.push({
    id: 'sem-2', name: '115-2',
    subjects: [{ id: 'sub-c', name: '物理', color: '#059669', emoji: '🔬', note: '' }],
    slots: [], importedMediaIds: [],
  });
  data.photos.push({
    id: 'p3', entry: 'photos/p3.jpg', mime: 'image/jpeg', size: 3, semesterId: 'sem-2',
    subjectIds: ['sub-c'], primarySubjectId: 'sub-c', captureTime: 1, source: 'exif',
    starred: false, note: '', manualOverride: false, hash: 'sha256:ccc', name: 'IMG_3.jpg',
  });
  const backup = validateBackupData(data);
  // 本機：已有 115-1 與 p1 同內容照片（未星號、無備註、未手動分類）
  const current = {
    semesters: [{
      id: 'local-1', name: '115-1',
      subjects: [{ id: 'local-a', name: '電子學', color: '#000', emoji: '⚡', note: '' }],
      slots: [], importedMediaIds: ['999'],
    }],
    aliases: {}, checkins: ['2026-12-19', '2026-12-20'],
  };
  const existing = [{
    id: 'local-p1', semesterId: 'local-1', hash: 'sha256:aaa',
    starred: false, note: '本機備註', manualOverride: false, subjectIds: [],
  }];
  const plan = planMergeRestore(current, backup, existing, newId);
  assert.deepEqual(plan.addedSemesters, ['115-2']);
  assert.equal(plan.semesters.length, 2);
  const merged = plan.semesters.find(s => s.name === '115-1');
  assert.equal(merged.subjects.length, 2);              // 電子學合併、數學新增
  assert.equal(merged.slots.length, 1);                 // 課表時段併入
  assert.deepEqual(merged.importedMediaIds.sort(), ['111', '999']);
  assert.equal(plan.stats.skippedDuplicates, 1);        // p1 去重
  assert.equal(plan.stats.addedPhotos, 2);              // p2 + p3
  const skip = plan.photoPlan.find(x => x.action === 'skip');
  assert.equal(skip.existingId, 'local-p1');
  assert.equal(skip.merged.starred, true);              // 星號聯集
  assert.match(skip.merged.note, /本機備註/);
  assert.match(skip.merged.note, /重點/);               // 備註聯集
  assert.equal(skip.merged.manualOverride, true);       // 採用備份手動分類
  const p3 = plan.photoPlan.find(x => x.meta.id === 'p3');
  assert.equal(p3.photo.semesterId, 'sem-2');
  assert.deepEqual(plan.checkins, ['2026-12-18', '2026-12-19', '2026-12-20']);
  assert.equal(plan.aliases['專業課輔B'], '電子學');
});

test('合併還原：同照片不同學期不誤擋、備份內重複也去重', () => {
  const { data } = buildBackupData({ state: sampleState(), photos: samplePhotos(), appVersion: '1.3' });
  data.photos.push({ ...data.photos[0], id: 'p1-copy', entry: 'photos/p1-copy.jpg' });
  const backup = validateBackupData(data);
  const current = { semesters: [], aliases: {}, checkins: [] };
  const plan = planMergeRestore(current, backup, [], newId);
  assert.equal(plan.stats.addedPhotos, 2);
  assert.equal(plan.stats.skippedDuplicates, 1);
});
