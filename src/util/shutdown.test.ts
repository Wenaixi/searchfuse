import * as fs from 'node:fs';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { runtimePath, startServe, type ServeHandle } from '../serve.ts';
import { cleanupTempDirs, withTempHome } from '../testing/helpers.ts';
import { createShutdown } from './shutdown.ts';

// 整个文件共用一份临时 home：runtime.json 会写在它下面，绝不碰主人真实目录。
const tempHome = withTempHome();
const handles: ServeHandle[] = [];

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
});

afterAll(() => {
  tempHome.restore();
  cleanupTempDirs();
});

describe('createShutdown', () => {
  it('exit 在 close 完成之后才被调用，release 夹在两者之间', async () => {
    const events: string[] = [];
    const shutdown = createShutdown({
      close: async () => {
        events.push('close:start');
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push('close:done');
      },
      release: () => events.push('release'),
      exit: (code) => events.push(`exit:${code}`),
    });
    await shutdown();
    // 未修时（先 exit 或 close 不等待）这里会缺 close:done 或顺序颠倒。
    expect(events).toEqual(['close:start', 'close:done', 'release', 'exit:0']);
  });

  it('重复收到信号只执行一次', async () => {
    const close = vi.fn(async () => {});
    const release = vi.fn();
    const exit = vi.fn();
    const shutdown = createShutdown({ close, release, exit });
    await Promise.all([shutdown(), shutdown()]);
    await shutdown();
    expect(close).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('真实服务关闭后 runtime.json 被删除，exit 最后调用', async () => {
    const file = runtimePath();
    fs.rmSync(file, { force: true });
    const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 0 });
    handles.push(handle);
    expect(fs.existsSync(file)).toBe(true);
    const exit = vi.fn();
    const shutdown = createShutdown({
      close: () => handle.close(),
      release: vi.fn(),
      exit,
    });
    await shutdown();
    // 未接 close 时文件仍在，这里变红。
    expect(fs.existsSync(file)).toBe(false);
    expect(exit).toHaveBeenCalledWith(0);
  });
});
