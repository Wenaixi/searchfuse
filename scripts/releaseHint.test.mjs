// scripts/release.mjs 收尾提示的单元测试。
//
// 起因：脚本推送后只说「CI takes it from here」，但 searchfuse 是 fork，
// tag push 不触发工作流，发版人会一直等一条不会启动的流水线。提示逻辑被
// 抽成纯函数，这里分别钉住 fork 与非 fork 两种输出。
import { describe, expect, it } from 'vitest';
import { forkFromRemotes, releaseHint, repoSlug } from './releaseHint.mjs';

describe('repoSlug', () => {
  it('reads https, ssh and scp-style remotes', () => {
    expect(repoSlug('https://github.com/Wenaixi/searchfuse.git')).toBe('Wenaixi/searchfuse');
    expect(repoSlug('git@github.com:Wenaixi/searchfuse.git')).toBe('Wenaixi/searchfuse');
    expect(repoSlug('ssh://git@github.com/Wenaixi/searchfuse')).toBe('Wenaixi/searchfuse');
    expect(repoSlug('https://github.com/Wenaixi/searchfuse/')).toBe('Wenaixi/searchfuse');
  });

  it('returns null when the value is not a remote URL', () => {
    expect(repoSlug('')).toBeNull();
    expect(repoSlug(null)).toBeNull();
    expect(repoSlug('searchfuse')).toBeNull();
  });
});

describe('forkFromRemotes', () => {
  it('treats a clone whose upstream differs from origin as a fork', () => {
    expect(
      forkFromRemotes(
        'https://github.com/Wenaixi/searchfuse.git',
        'https://github.com/liustack/modsearch.git',
      ),
    ).toEqual({ repo: 'Wenaixi/searchfuse', isFork: true });
  });

  it('treats a clone without an upstream remote as a plain repository', () => {
    expect(forkFromRemotes('https://github.com/Wenaixi/searchfuse.git', null)).toEqual({
      repo: 'Wenaixi/searchfuse',
      isFork: false,
    });
  });

  it('does not treat an upstream that is the same repository as a fork', () => {
    expect(
      forkFromRemotes(
        'git@github.com:Wenaixi/searchfuse.git',
        'https://github.com/Wenaixi/searchfuse.git',
      ).isFork,
    ).toBe(false);
  });
});

describe('releaseHint', () => {
  it('tells a fork to dispatch the workflow by hand', () => {
    const text = releaseHint({ repo: 'Wenaixi/searchfuse', isFork: true }).join('\n');
    expect(text).toMatch(/fork/);
    expect(text).toContain('gh workflow run release.yml --repo Wenaixi/searchfuse --ref main');
    // 手动触发之后仍然要能看运行状态。
    expect(text).toContain('gh run watch');
    expect(text).not.toContain('CI takes it from here');
  });

  it('keeps the plain CI message for a non-fork clone, plus a manual fallback', () => {
    const text = releaseHint({ repo: 'Wenaixi/searchfuse', isFork: false }).join('\n');
    expect(text).toContain('CI takes it from here');
    // fork 判定依赖本地 upstream 远端；判不出来时也要给得出手动命令。
    expect(text).toContain('gh workflow run release.yml --repo Wenaixi/searchfuse --ref main');
    expect(text).toContain('gh run watch');
  });

  it('still prints the manual command when only origin is configured', () => {
    // 全新 clone 通常只有 origin，upstream 为 null，forkFromRemotes 判不出
    // fork；而 tag push 在这个仓库实测不触发工作流，不能让发版人干等。
    const { repo, isFork } = forkFromRemotes('https://github.com/Wenaixi/searchfuse.git', null);
    const text = releaseHint({ repo, isFork }).join('\n');
    expect(isFork).toBe(false);
    expect(text).toContain('gh workflow run release.yml --repo Wenaixi/searchfuse --ref main');
  });

  it('omits --repo when the origin slug is unknown', () => {
    // gh 在仓库目录内运行时会自己推断仓库，缺 slug 不该让命令不可用。
    const text = releaseHint({ repo: null, isFork: true }).join('\n');
    expect(text).toContain('gh workflow run release.yml --ref main');
    expect(text).not.toContain('--repo');
  });
});
