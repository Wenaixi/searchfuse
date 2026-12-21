// 仓库元数据门禁：CI 权限、徽章步骤、打包排除规则与对外文案。
//
// 这些是配置与文案，没有运行时行为可测；断言的是它们必须满足的事实，
// 旧值会直接变红。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');

describe('ci.yml', () => {
  const ci = read('.github/workflows/ci.yml');

  it('declares read-only token permissions at the top level', () => {
    expect(ci).toMatch(/^permissions:\n  contents: read$/m);
  });

  it('runs the badge gate in the lint job', () => {
    expect(ci).toMatch(/- run: pnpm badges:check/);
  });

  it('has a weekly schedule so the matrix runs without a manual dispatch', () => {
    // fork 上 push 不触发流水线，没有 schedule 时整张矩阵只能靠人记得 dispatch。
    expect(ci).toMatch(/schedule:\n\s+- cron: '0 3 \* \* 1'/);
  });

  it('runs the unit suite after the explicit build instead of rebuilding', () => {
    // test 脚本本身是 build + vitest；这里已显式 build，再跑 pnpm test 会重复构建。
    expect(ci).toMatch(/^\s*- run: pnpm test:unit$/m);
    expect(ci).not.toMatch(/^\s*- run: pnpm test$/m);
    expect(ci.indexOf('- run: pnpm build')).toBeLessThan(ci.indexOf('- run: pnpm test:unit'));
  });
});

describe('release.yml', () => {
  const release = read('.github/workflows/release.yml');

  it('runs lint and the badge gate, after typecheck, before publishing', () => {
    expect(release).toMatch(/^\s*- run: pnpm lint$/m);
    expect(release).toMatch(/^\s*- run: pnpm badges:check$/m);
    expect(release.indexOf('- run: pnpm typecheck')).toBeLessThan(
      release.indexOf('- run: pnpm lint'),
    );
  });

  it('runs the unit suite after the explicit build instead of rebuilding', () => {
    expect(release).toMatch(/^\s*- run: pnpm test:unit$/m);
    expect(release).not.toMatch(/^\s*- run: pnpm test$/m);
    expect(release.indexOf('- run: pnpm build')).toBeLessThan(
      release.indexOf('- run: pnpm test:unit'),
    );
  });
});

describe('CONTRIBUTING.md', () => {
  const doc = read('CONTRIBUTING.md');

  it('points only at tracked documentation that exists', () => {
    // CLAUDE.md 被 .gitignore 排除，新克隆的贡献者根本看不到它。
    expect(doc).not.toMatch(/CLAUDE\.md/);
    const referenced = [...doc.matchAll(/`((?:docs\/[^`]+|README)\.md)`/g)].map(
      (match) => match[1],
    );
    expect(referenced.length).toBeGreaterThan(0);
    for (const path of referenced) {
      expect(existsSync(join(root, path)), `missing referenced doc ${path}`).toBe(true);
    }
  });
});

describe('package.json', () => {
  const pkg = JSON.parse(read('package.json'));

  it('excludes both host tsconfigs from the published files', () => {
    expect(pkg.files).toContain('!claude/tsconfig.json');
    expect(pkg.files).toContain('!omp/tsconfig.json');
  });

  it('describes the default as a chain, not concurrent fusion', () => {
    expect(pkg.description).toMatch(/按顺序/);
    expect(pkg.description).not.toMatch(/并发/);
  });
});

describe('Claude mod manifests', () => {
  it('plugin.json describes the keyless Firecrawl default and no removed engine', () => {
    const plugin = JSON.parse(read('claude/.claude-plugin/plugin.json'));
    expect(plugin.description).toMatch(/Firecrawl/);
    expect(plugin.description).not.toMatch(/searxng/i);
    expect(plugin.description).not.toMatch(/anysearch 默认/);
  });

  it('SKILL.md describes the chain default instead of concurrent fusion', () => {
    const skill = read('claude/SKILL.md');
    const description = skill.match(/^description: (.*)$/m)?.[1] ?? '';
    expect(description).toMatch(/默认按顺序尝试多个引擎/);
    expect(description).not.toMatch(/并发/);
  });
});
