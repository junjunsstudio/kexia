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

test('cleanCellText：有候選就預填最佳猜測標黃，不留空', () => {
  // 字典外中文原文預填（標黃供核對），不再留空
  assert.equal(cleanCellText('林對BEE', 45).uncertain, true);
  assert.ok(cleanCellText('林對BEE', 45).subjects.length >= 1);
  // 「語文」模糊猜國語文
  assert.deepEqual(cleanCellText('h語文', 2).subjects, ['國語文']);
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

import { solveHomography, applyHomography, warpPerspective } from '../js/ocr.js';

test('cleanCellText：最佳猜測預填標黃，不輕易留空', () => {
  // 字典模糊候選即使信心低也預填
  const fuzzy = cleanCellText('數孳', 20);
  assert.deepEqual(fuzzy.subjects, ['數學']);
  assert.equal(fuzzy.uncertain, true);
  // 字典外中文保留原文預填
  const unknown = cleanCellText('學校特色課程', 30);
  assert.deepEqual(unknown.subjects, ['學校特色課程']);
  assert.equal(unknown.uncertain, true);
  // 純亂碼/彙總表文字才留空
  assert.deepEqual(cleanCellText('E7F123', 10).subjects, []);
  assert.deepEqual(cleanCellText('科目名稱', 90).subjects, []);
});

test('homography：四角映射精確、內點合理', () => {
  const src = [[0, 0], [100, 0], [100, 100], [0, 100]];
  const dst = [[10, 5], [90, 15], [85, 95], [5, 85]];
  const h = solveHomography(src, dst);
  assert.ok(h);
  src.forEach(([x, y], i) => {
    const [u, v] = applyHomography(h, x, y);
    assert.ok(Math.abs(u - dst[i][0]) < 1e-6 && Math.abs(v - dst[i][1]) < 1e-6);
  });
  const [cu, cv] = applyHomography(h, 50, 50);
  assert.ok(cu > 40 && cu < 55 && cv > 42 && cv < 58);
  assert.equal(solveHomography([[0,0],[0,0],[0,0],[0,0]], dst), null);
});

test('warpPerspective：斜四邊形拉正，內容落在正確位置', () => {
  // 來源 100x100 白底，左上象限黑；取斜四邊形拉成 50x50
  const W = 100, H = 100;
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  for (let y = 0; y < 50; y++) for (let x = 0; x < 50; x++) {
    const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0;
  }
  const corners = [[10, 5], [90, 15], [85, 95], [5, 85]];
  const out = warpPerspective({ data, width: W, height: H }, corners, 50, 50);
  const px = (x, y) => out.data[(y * 50 + x) * 4];
  assert.ok(px(5, 5) < 80, '左上應為黑');
  assert.ok(px(44, 44) > 180, '右下應為白');
  assert.ok(px(44, 5) > 180, '右上應為白');
});

import { autoDetectTable } from '../js/ocr.js';

test('autoDetectTable：合成課表圖自動找到範圍且驗證格線', () => {
  // 900x1100 白底，內嵌課表：時間欄 + 6 欄 x 8 節（午休列）
  const W = 900, H = 1100;
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  const setPx = (x, y) => { const i = (y * W + x) * 4; data[i] = data[i + 1] = data[i + 2] = 0; };
  const cols = [240, 335, 430, 525, 620, 715, 810];
  const lines = [240, 306, 372, 438, 504, 548, 614, 680, 746, 812];
  for (const x of [60, 150, ...cols]) for (let y = 100; y < 900; y++) setPx(x, y);
  for (const y of [...lines, 110, 150, 195, 880]) for (let x = 55; x < 815; x++) setPx(x, y);
  const r = autoDetectTable({ data, width: W, height: H });
  assert.equal(r.validated, true);
  assert.ok(r.corners[0][0] < 240 && r.corners[1][0] > 810, '範圍應涵蓋週一~週六欄');
  assert.ok(r.corners[0][1] < 240 && r.corners[2][1] > 812, '範圍應涵蓋第1~8節');
});
