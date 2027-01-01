// 算 sw.js 預快取外殼檔案的內容雜湊。
// 雜湊不含 sw.js 本身：雜湊值寫回 sw.js 時不會自己改變自己。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

// 從 sw.js 讀 SHELL / OPTIONAL_SHELL 清單，改清單不用同步改這裡。
export function shellFiles(swSrc) {
  const files = [];
  for (const name of ['SHELL', 'OPTIONAL_SHELL']) {
    const m = swSrc.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
    if (!m) throw new Error(`sw.js 裡找不到 ${name} 清單`);
    for (const q of m[1].matchAll(/'([^']+)'/g)) {
      // '.' 就是 index.html，不要重複算。
      if (q[1] !== '.' && !files.includes(q[1])) files.push(q[1]);
    }
  }
  return files;
}

export function computeShellHash(root = ROOT) {
  const swSrc = readFileSync(root + 'sw.js', 'utf8');
  const hash = createHash('sha256');
  for (const file of shellFiles(swSrc)) {
    hash.update(file + '\0');
    hash.update(readFileSync(root + file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function recordedShellHash(swSrc) {
  return swSrc.match(/\/\/ shell-hash: ([0-9a-f]{64})/)?.[1] ?? null;
}
