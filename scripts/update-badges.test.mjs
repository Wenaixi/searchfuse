// update-badges 的行为测试：把真实脚本复制进一个临时「仓库」，
// 用真实的 package.json / README 驱动它，断言的是退出码而不是字符串。
//
// 关键的一条是「README 里根本没有 DSH 徽章」：rewriteReadme 只能替换已存在
// 的徽章，旧实现会让 --check 对缺失静默通过。这里删掉徽章后必须退出 1。
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./update-badges.mjs', import.meta.url));

const mdBadge = (label) =>
  `[![DSH](https://img.shields.io/badge/DSH-${label}-7c3aed)](https://github.com/deepseek-ai/deepseek-harness)`;
const htmlBadge = (label) =>
  `<a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-${label}-7c3aed?style=flat-square" alt="DSH"></a>`;

const tempDirs = [];

function makeRepo({ enginesDsh = '>=0.3.0-0 <=0.3.99', readme = mdBadge('0.3.x'), zh = htmlBadge('0.3.x') } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'searchfuse-badges-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(script, join(dir, 'scripts', 'update-badges.mjs'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { dsh: enginesDsh } }));
  writeFileSync(join(dir, 'README.md'), `# t\n\n${readme}\n`);
  writeFileSync(join(dir, 'README.zh-CN.md'), `# t\n\n${zh}\n`);
  return dir;
}

function run(dir, ...args) {
  return spawnSync(process.execPath, [join(dir, 'scripts', 'update-badges.mjs'), ...args], {
    encoding: 'utf8',
  });
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe('update-badges', () => {
  it('passes --check when every README carries the badge derived from engines.dsh', () => {
    const result = run(makeRepo(), '--check');
    expect(result.status).toBe(0);
  });

  it('fails --check when a README has no DSH badge at all', () => {
    const result = run(makeRepo({ zh: '' }), '--check');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/README\.zh-CN\.md 没有 DSH 徽章/);
  });

  it('fails --check when engines.dsh drifts away from the badge text', () => {
    const result = run(makeRepo({ enginesDsh: '>=0.3.0-0 <=0.3.98' }), '--check');
    expect(result.status).toBe(1);
  });

  it('rewrites a stale badge and leaves --check green afterwards', () => {
    const dir = makeRepo({ readme: mdBadge('0.3.0'), zh: htmlBadge('0.2.9') });
    expect(run(dir, '--check').status).toBe(1);
    expect(run(dir).status).toBe(0);
    const check = run(dir, '--check');
    expect(check.status).toBe(0);
    expect(check.stdout).toMatch(/全部一致/);
  });

  it('reduces a <=X.Y.99 sentinel upper bound to X.Y.x instead of the literal version', () => {
    // 0.3.99 只是「0.3 系列最高」的哨兵，徽章不该承诺一个并不存在的 0.3.99。
    const dir = makeRepo({ readme: mdBadge('0.3.99'), zh: htmlBadge('0.3.99') });
    expect(run(dir, '--check').status).toBe(1);
    expect(run(dir).status).toBe(0);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain(mdBadge('0.3.x'));
  });

  it('still passes its own reduction self-check', () => {
    const result = run(makeRepo(), '--self-check');
    expect(result.status).toBe(0);
  });
});
