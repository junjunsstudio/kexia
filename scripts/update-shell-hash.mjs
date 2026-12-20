// 外殼檔案改過之後跑這個：更新 sw.js 裡的雜湊，順便把快取版號 +1。
// 用法：npm run bump-shell
import { readFileSync, writeFileSync } from 'node:fs';
import { ROOT, computeShellHash, recordedShellHash } from './shell-hash.mjs';

const swPath = ROOT + 'sw.js';
const swSrc = readFileSync(swPath, 'utf8');
const hash = computeShellHash();

if (recordedShellHash(swSrc) === hash) {
  console.log('外殼沒變，雜湊不用更新。');
  process.exit(0);
}

let out = swSrc.replace(
  /const CACHE = 'class-photo-organizer-shell-v(\d+)';/,
  (_, n) => `const CACHE = 'class-photo-organizer-shell-v${Number(n) + 1}';`,
);
if (out === swSrc) throw new Error('找不到 CACHE 版號，沒辦法自動 +1');

const line = `// shell-hash: ${hash}`;
out = /\/\/ shell-hash: [0-9a-f]{64}/.test(out)
  ? out.replace(/\/\/ shell-hash: [0-9a-f]{64}/, line)
  : out.replace(/(const CACHE = '[^']+';)/, `$1\n${line}`);

writeFileSync(swPath, out);
console.log('已更新 shell-hash，快取版號 +1：');
console.log(out.match(/const CACHE = '([^']+)'/)[1]);
