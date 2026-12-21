import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDirs, listenOnSafePort, withTempHome } from './testing/helpers.ts';

/** 与 src/main.ts 的 EXIT_BACKSTOP_KEY 同一个符号，用来测试收尾时清计时器。 */
const EXIT_BACKSTOP_KEY = Symbol.for('searchfuse.exitBackstop');

const originalArgv = process.argv;
const originalElectronDescriptor = Object.getOwnPropertyDescriptor(process.versions, 'electron');
const originalElectronRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
const originalNested = process.env.MODSEARCH_NESTED;
let restoreHome: (() => void) | undefined;

afterEach(() => {
  // `main.ts` 在收尾时挂一个 2 秒的 unref 退出兜底计时器。它会在测试结束后
  // 才触发 `process.exit`，那时 spy 已恢复，Vitest 报「unexpected
  // process.exit」。每轮收尾都把它清掉。
  const store = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  const backstop = store[EXIT_BACKSTOP_KEY];
  if (backstop !== undefined) {
    clearTimeout(backstop);
    store[EXIT_BACKSTOP_KEY] = undefined;
  }
  process.argv = originalArgv;
  if (originalElectronRunAsNode === undefined) {
    delete process.env.ELECTRON_RUN_AS_NODE;
  } else {
    process.env.ELECTRON_RUN_AS_NODE = originalElectronRunAsNode;
  }
  if (originalNested === undefined) {
    delete process.env.MODSEARCH_NESTED;
  } else {
    process.env.MODSEARCH_NESTED = originalNested;
  }
  if (originalElectronDescriptor) {
    Object.defineProperty(process.versions, 'electron', originalElectronDescriptor);
  } else {
    Reflect.deleteProperty(process.versions, 'electron');
  }
  restoreHome?.();
  restoreHome = undefined;
  cleanupTempDirs();
  vi.restoreAllMocks();
  vi.resetModules();
});

// 这个文件里凡是 `import('./main.ts')` 的用例都要放宽超时：那次导入要把
// commander、全部 provider 与 MCP 客户端一起拉起来，低配机器上单是模块加载
// 就能超过 vitest 默认的 5 秒。并行跑全量时 CPU 被别的文件抢走，超时最先在
// 这里发生，而报出来的是 STACK_TRACE_ERROR，看不出根因。
const SLOW_IMPORT = { timeout: 30_000 } as const;

describe('CLI entry point', () => {
  it('uses Node argv layout when Electron runs as Node', SLOW_IMPORT, async () => {
    ({ restore: restoreHome } = withTempHome());
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.argv = [
      process.execPath,
      '/package/dist/main.js',
      'doctor',
      '--json',
    ];
    Object.defineProperty(process.versions, 'electron', {
      value: '43.4.0',
      configurable: true,
    });
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`unexpected process.exit(${code})`);
    });

    await import('./main.ts');

    expect(stdout).toHaveBeenCalledOnce();
    expect(JSON.parse(String(stdout.mock.calls[0][0]))).toMatchObject({
      node: { ok: true },
      roles: expect.any(Array),
    });
  });

  it('refuses to run when spawned from inside an engine', SLOW_IMPORT, async () => {
    process.env.MODSEARCH_NESTED = '1';
    process.argv = [process.execPath, '/package/dist/main.js', 'doctor', '--json'];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit(${code})`);
    });

    await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(1\)/);
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'searchfuse refused to run: it was started from inside an engine that searchfuse itself spawned (recursion guard).',
    );
  });
});

/** A stream write stub that reports the chunk as flushed, as a real stream would. */
function acceptWrite(...args: unknown[]): boolean {
  const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
  callback?.();
  return true;
}

describe('serve port bounds agree between config set and serve', () => {
  /** 让 home 指向临时目录，并写一份配置。 */
  function tempConfig(contents: unknown): string {
    ({ restore: restoreHome } = withTempHome());
    const file = path.join(process.env.HOME!, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(contents));
    return file;
  }

  it('rejects 70000 from config set and from serve, and leaves the file alone', SLOW_IMPORT, async () => {
    const file = tempConfig({ serve: { port: 1234 } });
    const before = fs.readFileSync(file, 'utf-8');

    // config set：写盘前拒绝，文件一个字节都不变。
    process.argv = [process.execPath, '/package/dist/main.js', 'config', 'set', 'serve.port', '70000'];
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
      stderr += String(chunk);
      return true;
    }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
    await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(1\)/);
    expect(stderr).toMatch(/invalid port/i);
    expect(fs.readFileSync(file, 'utf-8')).toBe(before);
  });

  it('rejects 70000 from serve itself', SLOW_IMPORT, async () => {
    tempConfig({});
    process.argv = [process.execPath, '/package/dist/main.js', 'serve', '--port', '70000'];
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
    // 同一个值在启动侧也拒绝：不会出现「配置保存成功、服务永远起不来」。
    await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(2\)/);
  });
});

describe('config set without a value redacts the key', () => {
  it('does not echo a pasted secret in the needs-a-value error', SLOW_IMPORT, async () => {
    ({ restore: restoreHome } = withTempHome());
    process.argv = [
      process.execPath,
      '/package/dist/main.js',
      'config',
      'set',
      'sk-live-SECRET1234567890',
    ];
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
      stderr += String(chunk);
      return true;
    }) as never);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
    await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(1\)/);
    expect(stderr).toContain('needs a value');
    expect(stderr).not.toContain('sk-live');
  });
});

describe('hosts sync honours the omp switch without clobbering modelRoles.web', () => {
  function runHostsSync() {
    process.argv = [process.execPath, '/package/dist/main.js', 'hosts', 'sync', '--skip-mcp-probe'];
    let stdout = '';
    let stderr = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += String(chunk);
      return true;
    }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
      stderr += String(chunk);
      return true;
    }) as never);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);
    const loading = import('./main.ts');
    return { stdout: () => stdout, stderr: () => stderr, exit, loading };
  }

  function writeSearchfuseConfig(contents: unknown): string {
    const dir = path.join(process.env.HOME!, '.searchfuse');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify(contents));
    return file;
  }

  it('enabled keeps modelRoles.web and clears legacy HTTP wiring', async () => {
    ({ restore: restoreHome } = withTempHome());
    writeSearchfuseConfig({ hosts: { omp: { enabled: true } } });
    const ompDir = path.join(process.env.HOME!, '.omp', 'agent');
    fs.mkdirSync(ompDir, { recursive: true });
    const ompFile = path.join(ompDir, 'config.yml');
    fs.writeFileSync(
      ompFile,
      [
        'searxng:',
        '  endpoint: http://127.0.0.1:7799',
        '  token: old-token',
        'modelRoles:',
        '  web: web/custom',
        'other: keep/other',
      ].join('\n'),
    );
    const run = runHostsSync();
    await run.loading;
    expect(run.exit).not.toHaveBeenCalled();
    expect(run.stdout()).toContain('omp: enabled');
    const out = fs.readFileSync(ompFile, 'utf-8');
    expect(out).toContain('web: web/custom');
    expect(out).toContain('other: keep/other');
    expect(out).not.toContain('endpoint:');
    expect(out).not.toContain('old-token');
  });

  it('enabled leaves an absent omp config absent in an empty home', async () => {
    ({ restore: restoreHome } = withTempHome());
    writeSearchfuseConfig({ hosts: { omp: { enabled: true } } });
    const run = runHostsSync();
    await run.loading;
    expect(run.exit).not.toHaveBeenCalled();
    expect(run.stdout()).toContain('omp: enabled');
    expect(fs.existsSync(path.join(process.env.HOME!, '.omp', 'agent', 'config.yml'))).toBe(false);
  });

  it('disabled still writes web/public and removes the extension', async () => {
    ({ restore: restoreHome } = withTempHome());
    writeSearchfuseConfig({ hosts: { omp: { enabled: false } } });
    const ompDir = path.join(process.env.HOME!, '.omp', 'agent');
    const extDir = path.join(ompDir, 'extensions');
    fs.mkdirSync(extDir, { recursive: true });
    const ompFile = path.join(ompDir, 'config.yml');
    fs.writeFileSync(ompFile, 'modelRoles:\n  web: web/custom\n');
    const extension = path.join(extDir, 'searchfuse.ts');
    fs.writeFileSync(extension, '// installed extension\n');
    const run = runHostsSync();
    await run.loading;
    expect(run.exit).not.toHaveBeenCalled();
    expect(run.stdout()).toContain('omp: disabled');
    expect(run.stdout()).toContain('omp extension: removed');
    expect(fs.readFileSync(ompFile, 'utf-8')).toContain('web: web/public');
    expect(fs.existsSync(extension)).toBe(false);
  });

  it('fails loudly when the extension path is a directory that cannot be unlinked', async () => {
    ({ restore: restoreHome } = withTempHome());
    writeSearchfuseConfig({ hosts: { omp: { enabled: false } } });
    const ompDir = path.join(process.env.HOME!, '.omp', 'agent');
    const extensionDir = path.join(ompDir, 'extensions', 'searchfuse.ts');
    fs.mkdirSync(extensionDir, { recursive: true });
    fs.writeFileSync(path.join(extensionDir, 'child.txt'), 'still here');
    const run = runHostsSync();
    await expect(run.loading).rejects.toThrow(/process\.exit\(1\)/);
    expect(run.exit).toHaveBeenCalledWith(1);
    expect(run.stderr()).toContain('Error:');
    expect(run.stdout()).not.toContain('none to remove');
    expect(fs.existsSync(path.join(extensionDir, 'child.txt'))).toBe(true);
  });
});

describe('serve --ensure waits on a lock holder without trusting a healthz-only impostor', () => {
  it('does not print Already running or exit 0 for a stale runtime pointing at an impostor', async () => {
    ({ restore: restoreHome } = withTempHome());
    const dir = path.join(process.env.HOME!, '.searchfuse');
    fs.mkdirSync(dir, { recursive: true });
    const imposter = http.createServer((req, res) => {
      // 冒充者只答 /healthz 200，/identity 不是我们。
      res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'text/plain' });
      res.end('OK');
    });
    const port = await listenOnSafePort(imposter);
    try {
      fs.writeFileSync(
        path.join(dir, 'runtime.json'),
        JSON.stringify({ port, token: 'stolen' }),
        'utf-8',
      );
      // 活着的持锁者：等锁分支会走满 20 秒等待后非 0 退出。
      fs.writeFileSync(path.join(dir, 'serve.ensure.lock'), `${process.pid}\n`, 'utf-8');
      process.argv = [process.execPath, '/package/dist/main.js', 'serve', '--ensure'];
      let stdout = '';
      let stderr = '';
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
        stdout += String(chunk);
        return true;
      }) as never);
      vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
        stderr += String(chunk);
        return true;
      }) as never);
      const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
        throw new Error(`process.exit(${code ?? 0})`);
      }) as never);

      const startedAt = Date.now();
      await expect(import('./main.ts')).rejects.toThrow(/process\.exit\(1\)/);
      expect(stdout).not.toContain('Already running');
      expect(exit).toHaveBeenCalledWith(1);
      expect(stderr).toMatch(/gave up waiting|starting the service/);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(19_000);
    } finally {
      await new Promise<void>((resolve) => imposter.close(() => resolve()));
    }
  }, 60_000);
});

describe('hosts sync reads boolean strings like every other switch', () => {
  it.each([
    ['false', 'disable'],
    ['true', 'enable'],
    [undefined, 'enable'],
  ])('hosts.omp.enabled=%s shows %s in --dry-run', async (value, expected) => {
    // 手写的 "false" 曾被 `!== false` 当成开启，而同一层其它布尔都做了
    // 归一。缺省仍是开启。
    ({ restore: restoreHome } = withTempHome());
    const file = path.join(process.env.HOME!, '.searchfuse', 'config.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(value === undefined ? {} : { hosts: { omp: { enabled: value } } }),
    );
    process.argv = [process.execPath, '/package/dist/main.js', 'hosts', 'sync', '--dry-run'];
    let stdout = '';
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => {
      stdout += String(chunk);
      return true;
    }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    await import('./main.ts');

    expect(stdout).toContain(`omp: ${expected} (`);
    expect(exit).not.toHaveBeenCalled();
  }, 30_000);
});

describe('search flags', () => {
  async function runCli(args: string[], pendingKills: Promise<void> = Promise.resolve()) {
    const runSearch = vi.fn(async () => ({ mode: 'search', results: [], meta: {} }));
    vi.doMock('./search.ts', () => ({ runSearch }));
    const waitForPendingKills = vi.fn(() => pendingKills);
    vi.doMock('./subprocess.ts', () => ({ waitForPendingKills }));
    ({ restore: restoreHome } = withTempHome());
    process.argv = [process.execPath, '/package/dist/main.js', ...args];
    vi.spyOn(process.stdout, 'write').mockImplementation(acceptWrite);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(acceptWrite);
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    // The entry awaits the whole action at top level, pending kills included,
    // so the import is not awaited here: a test may be holding those kills.
    const loading = import('./main.ts');
    await vi.waitFor(
      () => {
        expect(runSearch.mock.calls.length + stderr.mock.calls.length).toBeGreaterThan(0);
      },
      { timeout: 25_000 },
    );
    return { runSearch, stderr, exit, waitForPendingKills, loading };
  }

  afterEach(() => {
    vi.doUnmock('./search.ts');
    vi.doUnmock('./subprocess.ts');
    vi.useRealTimers();
    process.exitCode = undefined;
  });

  it('passes --deadline through as the run-wide budget', SLOW_IMPORT, async () => {
    const { runSearch } = await runCli([
      '-q',
      'anything',
      '--timeout',
      '40000',
      '--deadline',
      '55000',
    ]);
    // The clock starts at process start: a slow Node boot spends the same
    // budget the caller is holding.
    expect(runSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        timeoutMs: 40_000,
        deadlineMs: 55_000,
        deadlineStartedAt: performance.timeOrigin,
      }),
    );
  });

  it('lets the event loop drain after pending engine kills land', SLOW_IMPORT, async () => {
    // Exiting on the spot tore down fetch sockets mid-close, which aborts Node
    // on Windows (libuv async.c assertion, exit 0xC0000409) after a good
    // result was already written (#38). So the CLI sets its exit code and lets
    // the loop end the process. It waits for a pending SIGKILL first, or the
    // exit would orphan an engine that ignored SIGTERM.
    // main.ts 在顶层设了一个 2 秒的退出 backstop（`setTimeout(...).unref()`）。
    // 这条测试要证的是「正常路径下不该调 exit」，只有 backstop 才该调它。
    //
    // 顺序很关键：先让 import 在**真实时钟**下跑完，再装假时钟。反过来做的话
    // 假时钟会把 runCli 里那个 `vi.waitFor` 一起冻住（它靠真实时间的轮询），
    // 机器一忙就卡到超时。导入跑完时 backstop 还没到 2 秒，所以不会被触发。
    let releaseKills = () => {};
    const pendingKills = new Promise<void>((resolve) => {
      releaseKills = resolve;
    });
    const { exit, waitForPendingKills, loading } = await runCli(['-q', 'anything'], pendingKills);
    await vi.waitFor(() => expect(waitForPendingKills).toHaveBeenCalled());
    vi.useFakeTimers();
    releaseKills();
    await loading;
    expect(process.exitCode).toBe(0);
    expect(exit).not.toHaveBeenCalled();
    // Abandoned work (a DNS lookup nobody answers) may still hold the loop,
    // so a backstop ends the process anyway.
    vi.runOnlyPendingTimers();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('leaves the run uncapped without --deadline', SLOW_IMPORT, async () => {
    const { runSearch } = await runCli(['-q', 'anything']);
    expect(runSearch).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs: undefined }));
  });

  it('rejects a --deadline that is not a positive integer', SLOW_IMPORT, async () => {
    const { runSearch, stderr, loading } = await runCli(['-q', 'anything', '--deadline', '0']);
    await loading;
    expect(process.exitCode).toBe(2);
    expect(runSearch).not.toHaveBeenCalled();
    expect(String(stderr.mock.calls.map((call) => call[0]).join(''))).toContain(
      'Invalid --deadline',
    );
  });

  it.each([
    ['--timeout', '1.5'],
    ['--timeout', '40000abc'],
    ['--timeout', '5000000000'],
    ['--timeout', '0'],
    ['--deadline', '1e999'],
    ['--deadline', '0.5'],
    ['--max-results', '1.5'],
    ['--max-results', '40000abc'],
    ['--max-results', '4294967296'],
  ])(
    'rejects invalid numeric option %s %s before searching',
    SLOW_IMPORT,
    async (flag, value) => {
      const { runSearch, stderr, loading, exit } = await runCli([
        '-q',
        'anything',
        flag,
        value,
      ]);
      await loading;
      expect(runSearch).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(2);
      expect(exit).not.toHaveBeenCalled();
      const text = String(stderr.mock.calls.map((call) => String(call[0])).join(''));
      expect(text).toContain(`Invalid ${flag}`);
      expect(text).toMatch(/positive integer/i);
      expect(text).toContain('4294967295');
      expect(text).not.toContain('native engine cannot search');
    },
  );
});
