import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('child_process', () => ({
  spawn: vi.fn(() => ({ pid: 1 })),
}));

const { spawn } = await import('child_process');
const { spawnHidden } = await import('./util/spawnHidden.ts');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The core and dsh plugin ship separately, so each owns one child-process
 * wrapper. No caller may reach Node's child_process module directly.
 */
const WRAPPERS = new Set(['src/util/spawnHidden.ts', 'dsh/spawnHidden.js']);

/** Pure data, prose and declarations cannot start a child process. */
const INERT = /\.(json|md|ya?ml|d\.ts)$/;

/** Every shipped source that could execute, with tests excluded. */
function shippedSources(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (INERT.test(entry.name) || /\.test\./.test(entry.name)) {
        continue;
      }
      found.push(full);
    }
  };
  walk(path.join(root, 'src'));
  walk(path.join(root, 'dsh'));
  return found;
}

describe('Windows child processes stay hidden', () => {
  it('writes windowsHide after caller options so it cannot be overridden', () => {
    vi.mocked(spawn).mockClear();
    spawnHidden('cmd', ['a'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    } as never);

    expect(vi.mocked(spawn).mock.calls[0][2]).toMatchObject({ windowsHide: true });
  });

  it('keeps caller options while forcing the hidden window', () => {
    vi.mocked(spawn).mockClear();
    spawnHidden('cmd', ['a', 'b'], {
      cwd: '/tmp',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    expect(vi.mocked(spawn).mock.calls[0][0]).toBe('cmd');
    expect(vi.mocked(spawn).mock.calls[0][1]).toEqual(['a', 'b']);
    expect(vi.mocked(spawn).mock.calls[0][2]).toMatchObject({ cwd: '/tmp', windowsHide: true });
  });

  it('lets nothing but the wrappers reach child_process', () => {
    const reaching = shippedSources()
      .map((file) => path.relative(root, file).split(path.sep).join('/'))
      .filter((relative) => !WRAPPERS.has(relative))
      .filter((relative) =>
        /child_process/.test(fs.readFileSync(path.join(root, relative), 'utf-8')),
      );

    expect(reaching).toEqual([]);
  });

  it('forces windowsHide in the separately shipped dsh wrapper', async () => {
    vi.mocked(spawn).mockClear();
    const dsh = await import('../dsh/spawnHidden.js');
    dsh.spawnHidden('cmd', ['a'], { stdio: 'ignore', windowsHide: false });

    expect(vi.mocked(spawn).mock.calls[0][2]).toMatchObject({ windowsHide: true });
  });
});

/**
 * omp 与 claude 的入口是模板渲染后落地的，构建不产出它们的 .js；dsh/spawnHidden.js
 * 是手写源码。所以下面的断言读源码，而不是要求一个产物。
 */
const readSource = (relative: string): string => fs.readFileSync(path.join(root, relative), 'utf-8');

describe('三处 spawn 实现必须共用同一套契约', () => {
  it('omp 的 spawn 必须带 windowsHide，与 dsh 和 CLI 对齐', () => {
    // GUI 宿主里没有控制台，Windows 上每次拉起子进程都会闪一个黑窗。
    // dsh/spawnHidden.js 与 src/util/spawnHidden.ts 都在 spawn 选项里补了
    // windowsHide，omp 的 wakeServe 曾漏掉这一项。
    const omp = readSource('omp/extension.ts');
    const call = omp.match(/spawn\(node, \[cliPath, 'serve', '--ensure'\], ({[\s\S]*?})\)/s);
    expect(call, 'omp 的 serve spawn 调用没找到').not.toBeNull();
    expect(call?.[1] ?? '').toContain('windowsHide: true');
  });

  it('omp 不把 process.execPath 当 Node 用', () => {
    // omp 跑在 Bun 下，process.execPath 指向 omp 自己。拿它跑 kernel.js
    // 等于让 omp 去执行一个 .js，它会把 --query 当成自己的参数直接 exit 2。
    // 所以 omp 兜底用的是 resolveNodeBinary，而 dsh 才用 process.execPath。
    const omp = readSource('omp/extension.ts');
    const fn = omp.match(/function resolveNodeBinary[\s\S]*?\n}/)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).not.toContain('process.execPath');
    // 兜底不能再是裸 'node'：那让 undefined 分支不可达，「找不到 node」
    // 就永远不会被报出来。
    expect(fn).toContain('return undefined');
  });

  it('omp 的 spawn error 回调必须记下原因，不能是空函数', () => {
    const omp = readSource('omp/extension.ts');
    expect(omp).not.toMatch(/child\.on\('error', \(\) => \{\}\)/s);
  });
});
