// 发布包内容门禁：真的跑一次 `npm pack --dry-run` 并检查清单。
//
// 为什么需要：package.json 的 files 白名单是手写的，写错时现有测试全绿，
// 而 npm 包里可能缺 bin 目标、缺某个 vite entry 的产物、或缺随包文档。
// 只断言「files 里有 dsh 和 cordis.patch.yml」覆盖不到这些。
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function packedFiles() {
  const args = ['pack', '--dry-run', '--json', '--ignore-scripts'];
  // Windows 上的 npm 是 npm.cmd 包壳，Node 不允许无 shell 启动 .cmd。
  // 走 shell 时把整条命令作为一个字符串传，避免 DEP0190（带 args 的 shell 调用）。
  const raw =
    process.platform === 'win32'
      ? execFileSync(['npm', ...args].join(' '), { cwd: root, encoding: 'utf-8', shell: true })
      : execFileSync('npm', args, { cwd: root, encoding: 'utf-8' });
  const [manifest] = JSON.parse(raw);
  return new Set(manifest.files.map((file) => file.path));
}

const files = packedFiles();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8'));

/** 运行期与随包伴生文件：任何一项从白名单溜走，安装后的对应功能就会静默失效。 */
const REQUIRED_RUNTIME_FILES = [
  'dsh/index.js',
  'dsh/client.js',
  'cordis.patch.yml',
  'INSTALL.md',
  'dsh/search-schema.json',
  'dsh/spawnHidden.js',
  'skills/searchfuse/SKILL.md',
  'skills/searchfuse/scripts/run.sh',
  'skills/searchfuse/scripts/run.ps1',
  'omp/extension.ts',
  'claude/SKILL.md',
  'claude/.claude-plugin/plugin.json',
  'claude/hooks/hooks.json',
  'claude/hooks/register.ts',
  'claude/hooks/serveLink.ts',
  'SECURITY.md',
];

describe('packed tarball manifest', () => {
  it('ships every bin target and every vite entry product', () => {
    const binTargets = Object.values(pkg.bin ?? {}).map((path) => path.replace(/^\.\//, ''));
    expect(binTargets.length).toBeGreaterThan(0);
    for (const target of binTargets) {
      expect(files.has(target), `${target} (bin) is missing from the package`).toBe(true);
    }
    const entries = Object.keys(viteConfig.build.lib.entry);
    expect(entries.length).toBeGreaterThan(0);
    for (const name of entries) {
      expect(files.has(`dist/${name}.js`), `dist/${name}.js (vite entry) is missing`).toBe(true);
    }
  });

  it('ships every bundled reference document', () => {
    const dir = join(root, 'skills', 'searchfuse', 'references');
    const docs = readdirSync(dir).filter((name) => name.endsWith('.md'));
    expect(docs.length).toBeGreaterThan(0);
    for (const doc of docs) {
      expect(files.has(`skills/searchfuse/references/${doc}`), doc).toBe(true);
    }
  });

  it('ships both READMEs, and lists them explicitly', () => {
    // npm 目前会自动收 README.*，但那只是隐式规则：白名单里不写，
    // 规则一变中文 README 就从包里消失、页面上的链接 404，而门禁全绿。
    for (const readme of ['README.md', 'README.zh-CN.md']) {
      expect(files.has(readme), `${readme} is missing from the package`).toBe(true);
      expect(pkg.files, `${readme} must be listed in files explicitly`).toContain(readme);
    }
  });

  it('ships the dsh halves, the cordis patch and the install guide', () => {
    for (const path of ['dsh/index.js', 'dsh/client.js', 'cordis.patch.yml', 'INSTALL.md']) {
      expect(files.has(path), `${path} is missing from the package`).toBe(true);
    }
  });

  it('ships every required runtime and companion file', () => {
    for (const path of REQUIRED_RUNTIME_FILES) {
      expect(files.has(path), `${path} is missing from the package`).toBe(true);
    }
  });

  it('keeps build-only tsconfigs out of the package', () => {
    expect(files.has('claude/tsconfig.json')).toBe(false);
    expect(files.has('omp/tsconfig.json')).toBe(false);
  });
});
