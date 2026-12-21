#!/usr/bin/env node
// One command per release, because doing it by hand is how a version once
// shipped to npm with no changelog entry and no tag behind it.
//
//   pnpm release 3.2.4        explicit version
//   pnpm release patch        bump from the current one
//
// This script only prepares and pushes the release: validate, bump, commit,
// tag, push. It does NOT publish. Pushing the tag triggers CI
// (.github/workflows/release.yml), which publishes to npm with provenance and
// creates the GitHub release -- except on a fork, where GitHub does not dispatch
// workflows for tag pushes and the workflow must be started by hand (the closing
// hint prints the command). Two publishers racing (a local `pnpm publish` plus
// the tag-triggered workflow) is exactly the double-publish this avoids.
//
// The order matters: everything that can refuse to release runs before the
// tag and push, the only irreversible steps here.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { changelogSection } from './changelog.mjs';
import { forkFromRemotes, releaseHint } from './releaseHint.mjs';
import { stampLaunchers } from './stamp.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, args, options = {}) =>
  execFileSync(cmd, args, { cwd: root, encoding: 'utf-8', stdio: 'pipe', ...options }).trim();
const runLoud = (cmd, args) =>
  execFileSync(cmd, args, {
    cwd: root,
    stdio: 'inherit',
    // Windows 上的 pnpm 是 .cmd 包壳，Node 20+ 禁止无 shell 启动 .cmd
    // （CVE-2024-27980 的修复），不打 shell 会 ENOENT。这里的参数固定是
    // typecheck / test / lint / badges:check / build 这几个单词，shell 不会
    // 改写它们。run() 用于 git，参数里有带空格的提交信息，绝不能走 shell。
    shell: process.platform === 'win32',
  });

function fail(message) {
  console.error(`\nRelease stopped: ${message}\n`);
  process.exit(1);
}

const pkgPath = join(root, 'package.json');
const pkgRaw = readFileSync(pkgPath, 'utf-8');
const pkg = JSON.parse(pkgRaw);

const requested = process.argv[2];
if (!requested) {
  fail('give a version (3.2.4) or a bump (patch, minor, major).');
}

const next = (() => {
  const [major, minor, patch] = pkg.version.split('.').map(Number);
  if (requested === 'major') return `${major + 1}.0.0`;
  if (requested === 'minor') return `${major}.${minor + 1}.0`;
  if (requested === 'patch') return `${major}.${minor}.${patch + 1}`;
  if (!/^\d+\.\d+\.\d+$/.test(requested)) fail(`"${requested}" is not a version or a bump.`);
  return requested;
})();

// --- refuse early, while nothing has happened yet ---

if (run('git', ['status', '--porcelain'])) {
  fail('the working tree has uncommitted changes. Commit them first.');
}
const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
if (branch !== 'main') {
  fail(`on branch ${branch}, not main.`);
}
if (run('git', ['tag', '--list', `v${next}`])) {
  fail(`tag v${next} already exists.`);
}

// The check that would have caught a real mistake: a version published with
// nothing written about it.
const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf-8');
const notes = changelogSection(changelog, next);
if (notes === null) {
  fail(`CHANGELOG.md has no "## ${next}" section. Write what changed before releasing it.`);
}
if (notes.length < 20) {
  fail(`the CHANGELOG entry for ${next} is empty. Say what changed.`);
}

console.log(`Releasing ${pkg.name} ${pkg.version} -> ${next}\n`);
// dist/ 与 dsh/*.js 是 gitignore 的构建产物，测试源码会导入 ../dist 的类型并
// 直接读生成文件；干净检出上必须先 build，再跑 typecheck 与 test。
runLoud('pnpm', ['build']);
runLoud('pnpm', ['typecheck']);
runLoud('pnpm', ['test']);
// release.yml 是发布前真正执行的流水线，它还会跑 lint 与 badges:check。
// 本地脚本少这两道闸门，漂移就只能在 tag 推上去之后才暴露。
runLoud('pnpm', ['lint']);
runLoud('pnpm', ['badges:check']);

// --- from here on it is real ---

writeFileSync(pkgPath, pkgRaw.replace(`"version": "${pkg.version}"`, `"version": "${next}"`));
// Stamp the new version into the skill launchers, runtime reference, and dsh
// install docs so every pinned version moves with package.json.
stampLaunchers(root);
// package.json 是构建戳的输入之一，上面刚改过版本号：不重写戳，
// 下一次 test:unit 的 check-build-stamp 必然报 sources changed，
// 把真正的漂移信号淹没在发版噪声里。
runLoud('node', ['scripts/write-build-stamp.mjs']);
run('git', ['commit', '-am', `chore(release): v${next}`]);
run('git', ['tag', '-a', `v${next}`, '-m', `v${next}`]);
run('git', ['push', '--follow-tags']);

// fork 的 tag push 不触发流水线：origin 之外还配着不同的 upstream 就按 fork 判定
// （本仓 origin 是 Wenaixi/searchfuse、upstream 是 liustack/modsearch）。只打印
// 手动命令，不自动 dispatch：发布有对外副作用，交给人确认后再执行。
const remotes = run('git', ['remote']).split(/\r?\n/);
const remoteUrl = (name) =>
  remotes.includes(name) ? run('git', ['remote', 'get-url', name]) : null;
for (const line of releaseHint(forkFromRemotes(remoteUrl('origin'), remoteUrl('upstream')))) {
  console.log(line);
}
