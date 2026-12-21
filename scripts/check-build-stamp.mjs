// test:unit 的前置门禁：构建产物必须对应当前源码。
//
// 不对应时退出 1 并提示先 `pnpm build`，而不是让测试对着旧产物给出假绿。
// 与 write-build-stamp.mjs 共用同一个哈希算法，两处不可能漂移。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sourceHash } from './write-build-stamp.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const stampPath = join(root, 'dist', '.build-stamp.json');

if (!existsSync(stampPath)) {
  console.error('build stamp missing: run `pnpm build` before `pnpm test:unit`');
  process.exit(1);
}

let recorded;
try {
  recorded = JSON.parse(readFileSync(stampPath, 'utf-8')).hash;
} catch (error) {
  console.error(
    `build stamp unreadable (${error instanceof Error ? error.message : String(error)}): run \`pnpm build\` again`,
  );
  process.exit(1);
}

const { hash, files } = sourceHash();
if (recorded !== hash) {
  console.error(
    'sources changed since the last build: run `pnpm build` before `pnpm test:unit`',
  );
  process.exit(1);
}
console.log(`build stamp ok (${files} source files, ${hash.slice(0, 12)})`);
