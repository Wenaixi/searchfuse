#!/usr/bin/env node
// 从 package.json 的 engines.dsh 提取「支持的版本区间」并盖到 README 徽章上。
//
// 为什么需要它：徽章一旦手写就必然漂移。本轮就出现过同一仓库两个 README
// 一个写 `0.2.x`、一个还钉着 `v0.2.1--rc.2` 的情况——而那时 engines.dsh
// 早就是 `>=0.2.2-rc.1 <0.3.0-0` 了。徽章是给人看的承诺，必须和声明同源。
//
// 用法：
//   node scripts/update-badges.mjs           # 改写 README
//   node scripts/update-badges.mjs --check   # 只检查，不一致时退出码 1
//
// 提取规则：把 `>=A <B` 的上限 B 归约成主次版本 `X.Y.x`。
// 例如 `<0.3.0-0` -> `0.2.x`（表示「0.2 系列」）。
// 没有上限时如实显示 `>=A`，而不是假装有上限。
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url)) + '/..';

/**
 * 从 engines.dsh 推导徽章文本。
 *
 * 三种形态，按优先级：
 *   1. 闭区间上限 `<=X`：X 一般是「支持的最高版本」，原样显示。但 `<=X.Y.99`
 *      是「本系列最高到 99」的哨兵写法，归约成 `X.Y.x`，与开区间上限同一口径
 *      （同一份 engines.dsh 在六个仓的徽章上必须是同一种读法）。
 *   2. 开区间上限 `<X.Y.Z`：归约成该系列。注意这里**不能减一**：
 *      `<0.3.0` 在 includePrerelease 判定下放行的是整条 0.3.0 预发布线
 *      （0.3.0-alpha.1、0.3.0-rc.1 都通过），所以徽章是 `0.3.x`。
 *      曾经的 `<0.3.0-0` 才是「0.2 系列」，那条写法已被判定为会把
 *      0.3.0-alpha.1 误判成不兼容，不再使用。
 *   3. 无上限：如实写明从哪个版本起，`>=0.2.2-rc.1` -> `0.2.2-rc.1+`。
 */
export function badgeText(enginesDsh) {
  if (typeof enginesDsh !== 'string' || enginesDsh.trim() === '') return null;
  // 1. 闭区间：`<=X.Y.99` 是哨兵（本系列最高到 99），归约成 `X.Y.x`；
  //    其余闭区间（如 `<=0.2.3-alpha.4`）原样显示，它就是最能说明问题的版本号。
  const inclusive = enginesDsh.match(/<=\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  if (inclusive) {
    const version = inclusive[1];
    const sentinel = version.match(/^(\d+)\.(\d+)\.99$/);
    if (sentinel) return `${Number(sentinel[1])}.${Number(sentinel[2])}.x`;
    return version;
  }
  // 2. 取排他上限的系列：`<0.3.0` -> `0.3.x`。
  //    `<0.3.0-0` 是旧写法，它的语义是「0.2 系列」，单独识别以保持历史可读性。
  const zeroPre = enginesDsh.match(/<\s*(\d+)\.(\d+)\.\d+-0\b/);
  if (zeroPre) {
    const major = Number(zeroPre[1]);
    const minor = Number(zeroPre[2]);
    return `${major}.${minor > 0 ? minor - 1 : 0}.x`;
  }
  // 排他上界 `X.Y.Z` 归约成 `X.Y.x`：它放行的是整条 X.Y 预发布线，
  // 只有上界本身是某个具体 patch 时域才更窄，此时仍按系列显示并在
  // `--self-check` 里钉住这批边界。
  const upper = enginesDsh.match(/<\s*(\d+)\.(\d+)\./);
  if (upper) {
    return `${Number(upper[1])}.${Number(upper[2])}.x`;
  }
  // 3. 没有上限：如实写明从哪个版本起
  const lower = enginesDsh.match(/>=?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/);
  return lower ? `${lower[1]}+` : null;
}

/** shields.io 的 badge 路径段要求把 `-` 写成 `--`，`_` 写成 `__`。 */
function escapeBadge(text) {
  return text.replace(/-/g, '--').replace(/_/g, '__');
}

const BADGE_RE = /\[!\[DSH\]\(https:\/\/img\.shields\.io\/badge\/DSH-[^)]*\)\]\(https:\/\/github\.com\/deepseek-ai\/deepseek-harness\)/g;
// 有的 README（searchfuse）整排徽章写成 HTML，同一条目两种形态都要能管到。
const BADGE_HTML_RE = /<a href="https:\/\/github\.com\/deepseek-ai\/deepseek-harness"><img src="https:\/\/img\.shields\.io\/badge\/DSH-[^"]*"[^>]*><\/a>/g;

export function rewriteReadme(text, label) {
  const escaped = escapeBadge(label);
  const badge = `[![DSH](https://img.shields.io/badge/DSH-${escaped}-7c3aed)](https://github.com/deepseek-ai/deepseek-harness)`;
  const badgeHtml = `<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-${escaped}-7c3aed?style=flat-square" alt="DSH"></a>`;
  return text.replace(BADGE_RE, badge).replace(BADGE_HTML_RE, badgeHtml);
}

/**
 * 数一份 README 里有多少条 DSH 徽章（Markdown 与 HTML 两种形态合计）。
 *
 * rewriteReadme 只能替换「已经存在的」徽章；一个徽章都没有时它原样返回，
 * 于是 --check 会把缺失当成一致。这里单独计数，让缺失也计入 drift。
 */
export function countBadges(text) {
  return (text.match(BADGE_RE) ?? []).length + (text.match(BADGE_HTML_RE) ?? []).length;
}

function main() {
  const check = process.argv.includes('--check');
  const selfCheck = process.argv.includes('--self-check');
  if (selfCheck) {
    // 归约规则被三条写法共用，写错会直接让 README 徽章变成错误承诺。
    // 这里逐条钉住，新增写法时先在这里加断言再改实现。
    const cases = [
      ['>=0.2.2-rc.1 <0.3.0', '0.3.x'],
      ['>=0.2.2-rc.1 <0.3.0-0', '0.2.x'],
      ['>=0.2.2-rc.1 <=0.2.3-alpha.4', '0.2.3-alpha.4'],
      // `<=X.Y.99` 是哨兵上界：徽章显示 X.Y.x，而不是一个并不存在的 X.Y.99。
      ['>=0.3.0-0 <=0.3.99', '0.3.x'],
      ['>=0.2.2-rc.1', '0.2.2-rc.1+'],
      ['>=1.0.0 <1.1.0', '1.1.x'],
    ];
    let failed = 0;
    for (const [range, expected] of cases) {
      const actual = badgeText(range);
      if (actual !== expected) {
        failed += 1;
        console.error(`[badges] ${range} -> "${actual}"，应为 "${expected}"`);
      }
    }
    console.log(failed === 0 ? '[badges] self-check 通过' : `[badges] self-check ${failed} 条失败`);
    process.exit(failed === 0 ? 0 : 1);
  }
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const label = badgeText(pkg.engines?.dsh);
  if (label === null) {
    console.error('[badges] package.json 没有可解析的 engines.dsh，跳过');
    process.exit(check ? 1 : 0);
  }
  console.log(`[badges] engines.dsh = ${pkg.engines.dsh} -> 徽章显示 "${label}"`);

  const readmes = ['README.md', 'README.zh.md', 'README.zh-CN.md', 'README.en.md']
    .filter((f) => existsSync(join(root, f)));

  let drift = 0;
  for (const file of readmes) {
    const path = join(root, file);
    const before = readFileSync(path, 'utf8');
    const found = countBadges(before);
    if (found === 0) {
      // 没有徽章可替换：rewriteReadme 会原样返回，不单独计数就会被当成一致。
      drift += 1;
      console.error(`[badges] ${file} 没有 DSH 徽章（应在徽章块里有一条显示 "${label}" 的徽章）`);
      continue;
    }
    const after = rewriteReadme(before, label);
    if (before === after) {
      console.log(`[badges] ${file} 已是最新`);
      continue;
    }
    drift += 1;
    if (check) {
      console.error(`[badges] ${file} 徽章与 engines.dsh 不一致（应为 "${label}"）`);
    } else {
      writeFileSync(path, after);
      console.log(`[badges] ${file} 已更新`);
    }
  }

  if (check && drift > 0) {
    console.error(`[badges] ${drift} 个 README 需要更新，跑 node scripts/update-badges.mjs`);
    process.exit(1);
  }
  console.log(check ? '[badges] 全部一致' : '[badges] 完成');
}

// 只有被当脚本直接跑时才执行；被 import 时只暴露纯函数供测试使用。
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
