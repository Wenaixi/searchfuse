// Version stamping for the skill launchers and dsh install docs.
// `scripts/release.mjs` calls stampLaunchers() at release time so every pinned
// package version moves with package.json. The drift test
// (scripts/stamp.test.mjs) reads the same files back and asserts they match.
// Keeping the read and the write in one module is what keeps the two in step.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function readPackage(root) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));
}

/** The version this repo currently ships, from package.json. */
export function readPackageVersion(root = repoRoot) {
  return readPackage(root).version;
}

/** The full scoped package name, from package.json. */
export function readPackageName(root = repoRoot) {
  return readPackage(root).name;
}

/** The skill directory name, derived from the scoped package name. */
export function skillName(root = repoRoot) {
  return readPackage(root).name.split('/').pop();
}

/**
 * The files that carry the pinned version, each with a pattern that matches
 * one version occurrence and captures just the value in group 1, plus a
 * formatter that rebuilds that text for a given version. One pattern serves
 * both stamping (replace the text) and reading (capture the value).
 */
export function stampTargets(base, pkgName) {
  const skillFile = join(base, 'SKILL.md');
  const root = join(base, '..', '..');
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    {
      name: 'run.sh',
      file: join(base, 'scripts', 'run.sh'),
      pattern: /^PINNED="([^"]*)"$/m,
      format: (version) => `PINNED="${version}"`,
    },
    {
      name: 'run.ps1',
      file: join(base, 'scripts', 'run.ps1'),
      pattern: /^\$Pinned = '([^']*)'$/m,
      format: (version) => `$Pinned = '${version}'`,
    },
    {
      name: 'runtime.md',
      file: join(base, 'references', 'runtime.md'),
      pattern: /^- Pinned CLI version: (.+)$/m,
      format: (version) => `- Pinned CLI version: ${version}`,
    },
    {
      name: 'SKILL.md pinned prose',
      file: skillFile,
      pattern: /the pinned version is (\d+\.\d+\.\d+)/,
      format: (version) => `the pinned version is ${version}`,
    },
    {
      name: 'SKILL.md PATH rule',
      file: skillFile,
      pattern: /major version is \d+ and is at least (\d+\.\d+\.\d+)/,
      format: (version) => `major version is ${version.split('.')[0]} and is at least ${version}`,
    },
    {
      name: 'SKILL.md npx pin',
      file: skillFile,
      pattern: new RegExp(`npx --yes --package ${escaped}@(\\d+\\.\\d+\\.\\d+)`),
      format: (version) => `npx --yes --package ${pkgName}@${version}`,
    },
    {
      name: 'SKILL.md bunx pin',
      file: skillFile,
      pattern: new RegExp(`bunx --bun ${escaped}@(\\d+\\.\\d+\\.\\d+)`),
      format: (version) => `bunx --bun ${pkgName}@${version}`,
    },
    {
      // Claude Code 的 mod 清单。它单独写一份版本号，宿主用它显示已装的
      // 版本；漏戳会让插件在宿主里永远显示旧版本，与 `searchfuse --version`
      // 对不上。
      name: 'plugin.json',
      file: join(root, 'claude', '.claude-plugin', 'plugin.json'),
      pattern: /^ {2}"version": "(\d+\.\d+\.\d+)",$/m,
      format: (version) => `  "version": "${version}",`,
    },
  ];
}

/** The INSTALL, README, and harness guide commands that pin a named dsh version. */
export function dshInstallTargets(root, pkgName) {
  const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escaped = escapeRe(pkgName);
  // 每个目标显式声明 profile 占位符怎么写：INSTALL.md 用 shell 变量 `"$PROFILE"`，
  // README 用给读者看的 `<profile>`。pattern 不区分它，format 原样写回。
  const target = (name, file, placeholder) => ({
    name,
    file: join(root, file),
    pattern: new RegExp(`--profile\\s+\\S+\\s+add\\s+${escaped}@(\\d+\\.\\d+\\.\\d+)`),
    format: (version) => `--profile ${placeholder} add ${pkgName}@${version}`,
  });
  const installConfigTarget = {
    name: 'INSTALL.md dsh config',
    file: join(root, 'INSTALL.md'),
    pattern: new RegExp(`npx -y ${escaped}@(\\d+\\.\\d+\\.\\d+)\` in place of the launcher`),
    format: (version) => `npx -y ${pkgName}@${version}\` in place of the launcher`,
  };
  // INSTALL.md 里还有一处 `npx -y <pkg>@<ver> config set ...`（教学 dsh 用户
  // 改引擎开关）。它不属于上面两种形态，漏掉就会在同一份文档里留下两个版本号。
  const configSetTarget = {
    name: 'INSTALL.md config set',
    file: join(root, 'INSTALL.md'),
    pattern: new RegExp(`npx -y ${escaped}@(\\d+\\.\\d+\\.\\d+) config set`),
    format: (version) => `npx -y ${pkgName}@${version} config set`,
  };
  // README 的命令同时带 `<profile>` 占位符和版本号：占位符保证通用，版本号保证
  // 复制粘贴出去装到的就是本仓库发布的这一版。两处各自戳。
  return [
    target('INSTALL.md dsh install', 'INSTALL.md', '"$PROFILE"'),
    installConfigTarget,
    configSetTarget,
    target('README.md dsh install', 'README.md', '<profile>'),
    target('README.zh-CN.md dsh install', 'README.zh-CN.md', '<profile>'),
  ];
}

function allStampTargets(root, pkg) {
  const base = join(root, 'skills', pkg.name.split('/').pop());
  return [...stampTargets(base, pkg.name), ...dshInstallTargets(root, pkg.name)];
}

/** Rewrite every launcher/reference version line to the package version. */
export function stampLaunchers(root = repoRoot) {
  const pkg = readPackage(root);
  const version = pkg.version;
  const stamped = [];
  for (const target of allStampTargets(root, pkg)) {
    const before = readFileSync(target.file, 'utf-8');
    if (!target.pattern.test(before)) {
      throw new Error(`No version line to stamp in ${target.file}`);
    }
    const after = before.replace(target.pattern, target.format(version));
    if (after !== before) {
      writeFileSync(target.file, after);
    }
    stamped.push(target.name);
  }
  return { version, stamped };
}

/** The version currently written in each launcher/reference file. */
export function readStampedVersions(root = repoRoot) {
  const pkg = readPackage(root);
  return allStampTargets(root, pkg).map((target) => {
    const match = readFileSync(target.file, 'utf-8').match(target.pattern);
    return { name: target.name, file: target.file, version: match ? match[1] : null };
  });
}
