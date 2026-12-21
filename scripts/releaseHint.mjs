/**
 * 发版推送后的收尾提示。
 *
 * fork 仓库的 tag push 不触发 GitHub Actions（searchfuse 是从
 * liustack/modsearch 派生的 fork，实测如此）。只说「CI takes it from here」
 * 会让发版人一直等一条不会启动的流水线，所以 fork 必须给出手动命令。
 * 脚本本身不自动 dispatch：发布是对外副作用，交给人确认后再执行。
 */

/**
 * 从 remote URL 取 owner/name，兼容 https、ssh 与 git@host:owner/name 三种形状。
 * 取不到（不是远端地址）时返回 null，提示会退化成不带 --repo 的命令。
 *
 * @param {string | null | undefined} url
 * @returns {string | null}
 */
export function repoSlug(url) {
  const cleaned = String(url ?? '')
    .trim()
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  if (parts.length < 2) return null;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

/**
 * 由 origin / upstream 两个 remote URL 判定发版环境。
 *
 * 一个克隆配了与 origin 不同的 upstream，就说明它是在 fork 上发版：
 * GitHub 对 fork 的 tag push 不派发工作流。upstream 缺失或与 origin 相同
 * 时按普通仓库处理。
 *
 * @param {string | null | undefined} originUrl
 * @param {string | null | undefined} upstreamUrl
 * @returns {{ repo: string | null, isFork: boolean }}
 */
export function forkFromRemotes(originUrl, upstreamUrl) {
  const repo = repoSlug(originUrl);
  const upstream = repoSlug(upstreamUrl);
  return { repo, isFork: upstream !== null && upstream !== repo };
}

/**
 * 逐行构造收尾提示。
 *
 * @param {{ repo: string | null, isFork: boolean, workflow?: string }} options
 *   repo 是 origin 的 owner/name；isFork 表示这个克隆配了一个与 origin 不同的
 *   upstream，即它是在 fork 上发版。
 * @returns {string[]} 调用方逐行 console.log 的文本。
 */
export function releaseHint({ repo, isFork, workflow = 'release.yml' }) {
  const target = repo ? ` --repo ${repo}` : '';
  const lines = [];
  if (isFork) {
    lines.push('Pushed. This repository is a fork: tag pushes do not trigger workflows.');
    lines.push('Start the release workflow manually:');
    lines.push(`  gh workflow run ${workflow}${target} --ref main`);
    lines.push('It publishes to npm with provenance and creates the GitHub release.');
  } else {
    lines.push('Pushed. CI takes it from here.');
    lines.push(`The release workflow (.github/workflows/${workflow}) publishes to npm`);
    lines.push('with provenance and creates the GitHub release.');
    // 兜底：fork 判定依赖本地配了 upstream 远端，而全新 clone 通常只有
    // origin。多打一行命令的成本很低，干等一条永不启动的流水线才是真代价。
    lines.push(`If nothing starts, run it by hand: gh workflow run ${workflow}${target} --ref main`);
  }
  lines.push('Watch it: gh run watch, or the repository Actions tab.');
  return lines;
}
