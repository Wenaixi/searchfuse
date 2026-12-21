// minimumReleaseAgeExclude 与 pnpm-lock.yaml 的一致性门禁。
//
// 这个豁免列表按「包名@精确版本」匹配。条目里的版本一旦与锁文件实际解析出的
// 版本不同，pnpm 的 minimumReleaseAge 会重新拦下该依赖，而列表看起来仍然
// 「已经豁免了它」——静默失效，升级依赖时最容易漏掉。所以每一条豁免都必须
// 在锁文件里找得到同名同版本的解析结果。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');

/** 取 pnpm-workspace.yaml 中 minimumReleaseAgeExclude 段的条目。 */
function excludedSpecs(yaml) {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^minimumReleaseAgeExclude:\s*$/.test(line));
  if (start === -1) return [];
  const specs = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '') continue;
    if (!/^\s/.test(line)) break; // 下一个顶层键
    const match = line.match(/^\s+-\s+['"]?([^'"\s]+)['"]?\s*$/);
    if (match) specs.push(match[1]);
  }
  return specs;
}

/** 锁文件里出现的全部解析键（两空格缩进的 `name@version` 或带 peer 后缀的形态）。 */
function resolvedKeys(lockfile) {
  return [...lockfile.matchAll(/^ {2}'?([^':\n]+)'?:$/gm)].map((match) => match[1]);
}

/** 包名可能带 @scope/，版本从最后一个 @ 之后开始。 */
function splitSpec(spec) {
  const at = spec.lastIndexOf('@');
  return { name: spec.slice(0, at), version: spec.slice(at + 1) };
}

describe('pnpm-workspace.yaml 的 minimumReleaseAgeExclude', () => {
  const specs = excludedSpecs(read('pnpm-workspace.yaml'));
  const resolved = resolvedKeys(read('pnpm-lock.yaml'));

  it('lists at least one entry', () => {
    expect(specs.length).toBeGreaterThan(0);
  });

  it.each(specs)('%s 在 pnpm-lock.yaml 里有同名同版本的解析结果', (spec) => {
    const { name, version } = splitSpec(spec);
    const found = resolved.some((key) => key === `${name}@${version}` || key.startsWith(`${name}@${version}(`));
    expect(found, `${spec} 匹配不到锁文件里的任何解析版本，豁免已失效`).toBe(true);
  });
});
