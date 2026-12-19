import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapWordsToCells } from '../js/ocr.js';

// 合成 OCR words：模擬 1206x1280 課表圖，星期標題在上方、時間在左側、科目在格內
const word = (text, cx, cy, confidence = 90) => ({
  text, confidence, bbox: { x0: cx - 30, y0: cy - 12, x1: cx + 30, y1: cy + 12 },
});
const colX = [420, 560, 700, 840, 980, 1120]; // 週一..週六中心
const rowY = [300, 410, 520, 630, 790, 900, 1010, 1120]; // 第1..8節中心

test('OCR 格子對應：星期+時間錨點', () => {
  const words = [
    ...['星期一','星期二','星期三','星期四','星期五','星期六'].map((t, i) => word(t, colX[i], 180)),
    ...rowY.flatMap(y => [word('08:00', 250, y - 22), word('08:50', 250, y + 22)]),
    word('基本電學', colX[0], rowY[0]),
    word('數學', colX[1], rowY[0], 55),
    word('程式語言', colX[3], rowY[4]),
  ];
  const { cells, method } = mapWordsToCells(words, 1206, 1280);
  assert.match(method, /錨點/);
  assert.equal(cells.get('1-1').text, '基本電學');
  assert.equal(cells.get('2-1').text, '數學');
  assert.equal(cells.get('2-1').confidence, 55); // 低信心 → 確認畫面會標黃
  assert.equal(cells.get('4-5').text, '程式語言');
});

test('OCR 格子對應：無錨點時退回比例格線不崩潰', () => {
  const { cells } = mapWordsToCells([word('物理', 700, 400)], 1206, 1280);
  assert.ok(cells.size >= 0);
  assert.equal(mapWordsToCells([], 1206, 1280).cells.size, 0);
});

import { extractSubjects, cleanCellText, detectGrid } from '../js/ocr.js';

test('科目字典：精確抽取並丟棄老師姓名與亂碼', () => {
  assert.deepEqual(extractSubjects('電子學洪漢霖').subjects, ['電子學']);
  assert.deepEqual(extractSubjects('電工機械陳伯爵').subjects, ['電工機械']);
  assert.deepEqual(extractSubjects('基礎英文閱讀與寫作—鄭凱仁').subjects, ['基礎英文閱讀與寫作']);
  assert.deepEqual(extractSubjects('國語文簡淑娟').subjects, ['國語文']);
});

test('科目字典：雙科目格抽出兩科', () => {
  assert.deepEqual(extractSubjects('程控實習陳伯爵電子實習林振毅').subjects, ['程控實習', '電子實習']);
  assert.deepEqual(extractSubjects('基電實習工配實習').subjects, ['基電實習', '工配實習']);
});

test('科目字典：模糊比對容忍辨識錯誤並標示非精確', () => {
  const a = extractSubjects('數位必輯實習賴學良');
  assert.deepEqual(a.subjects, ['數位邏輯實習']);
  assert.equal(a.exact, false);
  assert.deepEqual(extractSubjects('財會社團').subjects, ['週會社團']);
  assert.deepEqual(extractSubjects('基礎芮文閱讀與寫作').subjects, ['基礎英文閱讀與寫作']);
});

test('科目字典：亂碼不硬湊科目', () => {
  assert.deepEqual(extractSubjects('林對BEE').subjects, []);
  assert.deepEqual(extractSubjects('E2E°EEX醫生').subjects, []);
  assert.deepEqual(extractSubjects('起至116年01月20日止').subjects, []);
  assert.deepEqual(extractSubjects('科目名稱').subjects, []);
});

test('cleanCellText：低信心亂碼留空，高信心未知科目保留原文', () => {
  assert.deepEqual(cleanCellText('林對BEE', 45).subjects, []);
  assert.deepEqual(cleanCellText('振毅關記了E7F', 20).subjects, []);
  assert.deepEqual(cleanCellText('h語文', 2).subjects, []);
  const kept = cleanCellText('學校特色課程', 92);
  assert.deepEqual(kept.subjects, ['學校特色課程']);
  assert.equal(kept.uncertain, true);
  const good = cleanCellText('數學許嘉紘', 88);
  assert.deepEqual(good.subjects, ['數學']);
  assert.equal(good.uncertain, false);
});

test('detectGrid：合成課表格線（6 欄 × 8 節 + 午休列）', () => {
  const W = 900, H = 1300;
  const gray = new Uint8Array(W * H).fill(255);
  const cols = [240, 335, 430, 525, 620, 715, 810];
  const lines = [240, 306, 372, 438, 504, 548, 614, 680, 746, 812];
  for (const x of cols) for (let y = 100; y < 900; y++) gray[y * W + x] = 0;
  for (const y of [...lines, 110, 150, 195]) for (let x = 30; x < 815; x++) gray[y * W + x] = 0;
  const grid = detectGrid(gray, W, H);
  assert.ok(grid, '應偵測到格線');
  assert.equal(grid.cols.length, 7);
  assert.equal(grid.rows.length, 8);
  assert.ok(Math.abs(grid.cols[0] - 240) <= 2);
  assert.ok(Math.abs(grid.rows[0][0] - 240) <= 2);
  assert.ok(Math.abs(grid.rows[4][0] - 548) <= 2, '第5節應在午休列之後');
  assert.equal(detectGrid(new Uint8Array(W * H).fill(255), W, H), null);
});
