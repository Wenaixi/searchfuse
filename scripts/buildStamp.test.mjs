// 构建戳的输入集合门禁。
//
// 曾经的缺陷：INPUTS 里写着 tsconfig.dsh.json，但 collect() 只收 `.ts`，
// 该文件永远进不了哈希；package.json 的版本又被 vite 注入产物
// （__APP_VERSION__），却完全没被覆盖。这条测试直接钉住输入集合本身。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sourceFiles } from './write-build-stamp.mjs';

describe('build stamp inputs', () => {
  const files = sourceFiles();

  it('hashes explicitly listed non-.ts inputs', () => {
    for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.dsh.json', 'vite.config.ts']) {
      expect(files, `${file} must be part of the build stamp`).toContain(file);
    }
  });

  it('keeps directory recursion to .ts files', () => {
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      if (file.startsWith('src/') || file.startsWith('dsh/')) {
        expect(file.endsWith('.ts'), `${file} should not be collected from a directory`).toBe(true);
      }
    }
  });
});

describe('release script build stamp', () => {
  // package.json 是输入之一：发版脚本改完版本号不重写戳，
  // 下一次 test:unit 必然报 sources changed，真漂移信号被噪声淹没。
  const script = readFileSync(
    join(fileURLToPath(new URL('..', import.meta.url)), 'scripts', 'release.mjs'),
    'utf8',
  );

  it('rewrites the stamp after the version bump and before the commit', () => {
    const versionWrite = script.indexOf('writeFileSync(pkgPath');
    const stampWrite = script.lastIndexOf('write-build-stamp');
    const commit = script.indexOf("run('git', ['commit'");
    expect(versionWrite).toBeGreaterThan(-1);
    expect(stampWrite, 'release.mjs must rewrite the build stamp').toBeGreaterThan(versionWrite);
    expect(commit).toBeGreaterThan(stampWrite);
  });
});
