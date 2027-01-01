// 防「改了外殼檔案、忘了升 sw 快取版號」：
// 外殼內容雜湊要跟 sw.js 裡記的一致，不一致代表改了檔案沒跑 bump。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { computeShellHash, recordedShellHash } from '../scripts/shell-hash.mjs';

test('shell 檔案雜湊與 sw.js 記錄一致', () => {
  const swSrc = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  assert.equal(
    computeShellHash(),
    recordedShellHash(swSrc),
    'shell 檔案已變更，請 bump sw.js 快取版號並更新雜湊（跑 npm run bump-shell）',
  );
});
