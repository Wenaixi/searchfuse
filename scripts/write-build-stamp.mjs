// 记录「dist/ 与 dsh/*.js 是哪份源码构建出来的」。
//
// 为什么需要：test:unit 里的 dshClient / dshPlugin / kernel.contract 三套主力
// 测试读的是构建产物。CI 先 build 再 test 所以没问题；本地改了源码不重建，
// 测试就对着旧产物判定，全绿也说明不了任何事。
//
// 判据是内容哈希而不是时间戳：同一毫秒的两次写入、checkout 后被恢复的
// mtime，都会让「新旧」判断失真；内容哈希只认真实变化。

import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 进哈希的输入：构建产物全部由这些文件决定。 */
const INPUTS = [
  'src',
  'dsh',
  'vite.config.ts',
  'tsconfig.dsh.json',
  'package.json',
  'pnpm-lock.yaml',
];

/**
 * 收集输入文件（相对 root 的路径，统一用 `/` 分隔）。
 * 顶层显式列出的文件一律入哈希、不看扩展名：tsconfig.dsh.json 曾因只收
 * `.ts` 而被静默丢弃，package.json 的版本又会被 vite 注入产物
 * （__APP_VERSION__），两者都必须算作构建输入。
 * 目录递归仍只收 `.ts`，避免把 dsh/ 下的编译产物（.js/.d.ts/.json）算进去。
 */
function collect(entry, files, insideDirectory = false) {
  const full = join(root, entry);
  const stat = statSync(full);
  if (stat.isDirectory()) {
    for (const name of readdirSync(full).sort()) {
      collect(join(entry, name), files, true);
    }
    return;
  }
  if (insideDirectory && !entry.endsWith('.ts')) return;
  files.push(entry.split('\\').join('/'));
}

/** 当前源码树的输入文件清单（相对 root，排序后）。测试用它钉住输入集合。 */
export function sourceFiles() {
  const files = [];
  for (const entry of INPUTS) {
    collect(entry, files);
  }
  return files.sort();
}

/** 当前源码树的哈希；写戳与校验共用同一个算法。 */
export function sourceHash() {
  const files = sourceFiles();
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(join(root, file)));
    hash.update('\0');
  }
  return { hash: hash.digest('hex'), files: files.length };
}

// 被 check-build-stamp.mjs import 时不执行写入。
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { hash, files } = sourceHash();
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    join(dist, '.build-stamp.json'),
    `${JSON.stringify({ hash, files }, null, 2)}\n`,
    'utf-8',
  );
  console.log(`build stamp written (${files} source files, ${hash.slice(0, 12)})`);
}
