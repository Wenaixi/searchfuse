// release.yml 发布步骤的行为测试。
//
// 直接从 workflow 里抽出 `run: |` 的 shell 原文来执行，而不是断言 YAML 里有
// 某行字符串：这样「tag 与 package.json 不一致必须失败」「registry 故障不能
// 被当成未发布」两条判据才是真的被执行过的。
//
// npm 用 shell 函数代替（函数优先于 PATH，且不依赖 Windows 的 .cmd 包壳），
// 场景由 NPM_STUB_SCENARIO 控制。publish 是否被调用看一个标记文件。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function publishStepScript() {
  const lines = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8').split(/\r?\n/);
  const start = lines.findIndex((line) => line.trimStart().startsWith('- name: Publish to npm'));
  if (start === -1) throw new Error('release.yml: publish step not found');
  const runAt = lines.findIndex((line, i) => i > start && line === '        run: |');
  if (runAt === -1) throw new Error('release.yml: publish step has no run block');
  const body = [];
  for (let i = runAt + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    if (!line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

// npm 桩：view 的行为按场景变化，publish 只留一个标记。
const NPM_STUB = `npm() {
  printf '%s\\n' "$*" >> "$NPM_STUB_LOG"
  case "$1" in
    view)
      case "$NPM_STUB_SCENARIO" in
        published) echo "0.4.1"; return 0 ;;
        e404) echo "npm error code E404" >&2; echo "npm error 404 No match found" >&2; return 1 ;;
        unreachable) echo "npm error code ECONNREFUSED" >&2; return 1 ;;
        *) echo "npm stub: unknown scenario $NPM_STUB_SCENARIO" >&2; return 2 ;;
      esac ;;
    publish)
      : > "$NPM_STUB_PUBLISHED"
      return 0 ;;
    *)
      echo "npm stub: unexpected command $*" >&2; return 2 ;;
  esac
}
`;

const hasBash = spawnSync('bash', ['-c', 'exit 0']).status === 0;
const tempDirs = [];

function runPublishStep({ refType = 'tag', refName = 'v0.4.1', scenario }) {
  const dir = mkdtempSync(join(tmpdir(), 'searchfuse-release-'));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: '@wenaixi/searchfuse', version: '0.4.1' }),
  );
  writeFileSync(join(dir, 'step.sh'), NPM_STUB + publishStepScript());
  const log = join(dir, 'npm.log');
  const published = join(dir, 'published.marker');
  const result = spawnSync('bash', [join(dir, 'step.sh')], {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_REF_TYPE: refType,
      GITHUB_REF_NAME: refName,
      NODE_AUTH_TOKEN: '',
      NPM_STUB_LOG: log,
      NPM_STUB_PUBLISHED: published,
      NPM_STUB_SCENARIO: scenario,
    },
  });
  return {
    ...result,
    calls: existsSync(log) ? readFileSync(log, 'utf8') : '',
    published: existsSync(published),
  };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { recursive: true, force: true });
});

describe.runIf(hasBash)('release.yml publish step', () => {
  it('refuses a tag that does not match the package.json version', () => {
    const result = runPublishStep({ refName: 'v0.4.2', scenario: 'e404' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/does not match package\.json version/);
    expect(result.published).toBe(false);
    expect(result.calls).not.toMatch(/publish/);
  });

  it('refuses to publish when the registry is unreachable', () => {
    const result = runPublishStep({ scenario: 'unreachable' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to publish/);
    expect(result.stderr).toMatch(/ECONNREFUSED/);
    expect(result.published).toBe(false);
    expect(result.calls).not.toMatch(/publish/);
  });

  it('publishes when the registry answers E404 (version does not exist yet)', () => {
    const result = runPublishStep({ scenario: 'e404' });
    expect(result.status).toBe(0);
    expect(result.published).toBe(true);
    expect(result.calls).toMatch(/publish/);
  });

  it('skips publish when the version is already on the registry', () => {
    const result = runPublishStep({ scenario: 'published' });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/already on the registry/);
    expect(result.published).toBe(false);
  });

  it('does not compare tags on a manual dispatch from a branch', () => {
    const result = runPublishStep({ refType: 'branch', refName: 'main', scenario: 'e404' });
    expect(result.status).toBe(0);
    expect(result.published).toBe(true);
  });

  it('refuses a manual dispatch from a branch other than main', () => {
    // workflow_dispatch 可以指向任意分支；从功能分支发布会把未合并代码
    // 按 package.json 的版本推上 npm，且不可撤回。
    const result = runPublishStep({ refType: 'branch', refName: 'feature', scenario: 'e404' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/refusing to publish from feature/);
    expect(result.published).toBe(false);
    expect(result.calls).not.toMatch(/publish/);
  });
});

// release.mjs 会 commit/tag/push，测试里绝不能执行它。这里改为守住两条
// 跨文件约束：本地闸门集不低于 release.yml，且全部在不可逆的版本写入之前。
describe('local release script gates', () => {
  const script = readFileSync(join(root, 'scripts', 'release.mjs'), 'utf8');
  const workflow = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');

  it('runs lint and the badge check, like release.yml', () => {
    for (const gate of ['lint', 'badges:check']) {
      expect(workflow).toContain(`run: pnpm ${gate}`);
      expect(script).toContain(`runLoud('pnpm', ['${gate}'])`);
    }
  });

  it('runs every gate before the irreversible version write', () => {
    const writeAt = script.indexOf('writeFileSync(pkgPath');
    expect(writeAt).toBeGreaterThan(-1);
    for (const gate of ['typecheck', 'test', 'lint', 'badges:check', 'build']) {
      const at = script.indexOf(`runLoud('pnpm', ['${gate}'])`);
      expect(at, `${gate} gate`).toBeGreaterThan(-1);
      expect(at).toBeLessThan(writeAt);
    }
  });

  it('builds generated dist/dsh artifacts before typecheck and tests in CI and release paths', () => {
    for (const file of ['ci.yml', 'release.yml']) {
      const lines = readFileSync(join(root, '.github', 'workflows', file), 'utf8').split(/\r?\n/);
      const buildAt = lines.findIndex((line) => /^\s*- run: pnpm build\s*$/.test(line));
      const typecheckAt = lines.findIndex((line) => /^\s*- run: pnpm typecheck\s*$/.test(line));
      expect(buildAt, `${file} build step`).toBeGreaterThan(-1);
      expect(typecheckAt, `${file} typecheck step`).toBeGreaterThan(-1);
      expect(buildAt, `${file} must build before typecheck on a clean checkout`).toBeLessThan(typecheckAt);
    }
    const buildAt = script.indexOf("runLoud('pnpm', ['build'])");
    const typecheckAt = script.indexOf("runLoud('pnpm', ['typecheck'])");
    expect(buildAt, 'release.mjs build gate').toBeGreaterThan(-1);
    expect(typecheckAt, 'release.mjs typecheck gate').toBeGreaterThan(-1);
    expect(buildAt, 'release.mjs must build before typecheck').toBeLessThan(typecheckAt);
  });

  it('serializes concurrent release runs', () => {
    // 最小 YAML 结构解析：顶层 `concurrency:` 块里必须同时有 group 与
    // cancel-in-progress: false。缺了它，tag push 和手动 dispatch 并发时
    // 两个 run 会同时看到 E404 并各发布一次。
    const lines = workflow.split(/\r?\n/);
    const at = lines.findIndex((line) => /^concurrency:\s*$/.test(line));
    expect(at, 'release.yml has no top-level concurrency').toBeGreaterThan(-1);
    const block = [];
    for (let i = at + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
      if (!line.startsWith(' ')) break;
      block.push(line.trim());
    }
    expect(block).toContain('group: release');
    expect(block).toContain('cancel-in-progress: false');
  });
});
