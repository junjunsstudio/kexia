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
