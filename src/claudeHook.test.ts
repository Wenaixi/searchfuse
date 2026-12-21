// Claude Code mod 的 hook 从没被测试覆盖过，而它是三个宿主里唯一没有
// 自愈能力的那一侧。这个文件只钉住一件事：服务不在、子进程也失败时，
// hook 会跑一次 `serve --ensure` 再试。
//
// 为什么不能走 `src/serveEnsure.ts`：mod 沙箱里 `globalThis.process` 是
// undefined（实测），拿不到 `process.execPath`，也读不到 HOME。所以它只能
// 用宿主给的 `$.settings.read` / `$.fs.read` / `$.process.run` 三件套。
// 这个测试就把那三件套换成可观察的桩。
import { beforeEach, describe, expect, it } from 'vitest';
import { register } from '../claude/hooks/register.ts';

/** 宿主 `$` 的最小替身：只实现 hook 真正会调的那几个。 */
interface Stub {
  settings: Record<string, unknown>;
  /** 每次 `$.process.run` 的 argv。 */
  runs: string[][];
  /** `$.fs.read` 的返回值，按路径索引。 */
  files: Record<string, string>;
  /** process.run 的退出码策略。 */
  exitCodeFor: (argv: string[]) => number;
}

function makeDollar(stub: Stub): unknown {
  return {
    settings: {
      read: async ({ key }: { key: string }) => stub.settings[key],
    },
    fs: {
      read: async (path: string) => {
        const value = stub.files[path];
        if (value === undefined) throw new Error('ENOENT');
        return value;
      },
    },
    process: {
      run: async ({ argv }: { argv: string[] }) => {
        stub.runs.push(argv);
        return { stdout: '', stderr: '', exitCode: stub.exitCodeFor(argv) };
      },
    },
    http: {
      fetch: async () => {
        throw new Error('unreachable');
      },
    },
  };
}

type WebSearchHandler = ($: unknown, e: unknown, next: unknown) => Promise<unknown>;

/** 注册句柄 `.catch(...)` 挂上的错误回退，宿主在处理器抛错时调用它。 */
type RegistrationCatch = ($: unknown, e: unknown, next: unknown) => unknown;

interface ErrorSink {
  onError?: RegistrationCatch;
}

/** 捕获 `register` 挂到 `tool.call` 上的 WebSearch handler。 */
function captureHandler(sink?: ErrorSink): WebSearchHandler | undefined {
  let captured: WebSearchHandler | undefined;
  // 宿主的 `on(...)` 返回一个可继续 `.catch()` 的注册句柄（用来挂错误回退）。
  // 桩必须复现这一点，否则 register 一进来就会 TypeError。
  const registration = {
    catch: (handler?: RegistrationCatch) => {
      if (sink !== undefined && handler !== undefined) {
        sink.onError = handler;
      }
      return registration;
    },
  };
  const on = (event: string, matcherOrHandler: unknown, maybeHandler?: unknown): unknown => {
    const matcher = typeof matcherOrHandler === 'object' ? matcherOrHandler : undefined;
    const handler = (matcher === undefined ? matcherOrHandler : maybeHandler) as
      | (($: unknown, e: unknown, next: unknown) => Promise<unknown>)
      | undefined;
    if (
      event === 'tool.call' &&
      matcher !== undefined &&
      (matcher as { tool?: string }).tool === 'WebSearch'
    ) {
      captured = handler;
    }
    return registration;
  };
  register(on as never, {});
  return captured;
}

const KERNEL_PATH = 'E:\\x\\dist\\kernel.js';
const RUNTIME_PATH = 'E:\\x\\runtime.json';

describe('Claude hook 的第三级兜底', () => {
  let stub: Stub;

  beforeEach(() => {
    stub = {
      // 开关开着、两条绝对路径都在：这是 `hosts sync` 之后的状态。
      settings: {
        searchfuseHosts: {
          claudeCode: { enabled: true, runtimePath: RUNTIME_PATH, kernelPath: KERNEL_PATH },
        },
      },
      runs: [],
      files: {},
      exitCodeFor: () => 0,
    };
  });

  it('健康检查探测不了时，wakeServe 仍然兜底 spawn 一次 serve --ensure', async () => {
    // 这条不假装能验证「先探」，因为桩环境里 `$.fs.read` / 缓存 / HTTP 三者
    // 的交互没法如实复现宿主的沙箱。它只钉住一件事：探测失败时仍然会
    // 尝试拉起，而不是直接放弃。
    //
    // 「先探再 spawn」那条分支由 src/serveEnsure.test.ts 用真实文件与真实
    // HTTP 覆盖（那里能控制 runtime.json 的写入与端口），比沙箱桩可靠。
    stub.files = { [RUNTIME_PATH]: '{"port": 12345, "token": "abc"}' };
    stub.exitCodeFor = () => 1;
    const dollar = {
      settings: { read: async () => stub.settings.searchfuseHosts },
      fs: { read: async (path: string) => stub.files[path] },
      process: {
        run: async ({ argv }: { argv: string[] }) => {
          stub.runs.push(argv);
          return { stdout: '', stderr: '', exitCode: stub.exitCodeFor(argv) };
        },
      },
      http: {
        fetch: async () => ({ ok: false, status: 500, text: async () => '' }),
      },
    };
    const handler = captureHandler();
    const next = Object.assign(() => {}, { signal: undefined });
    await handler!(dollar, { query: 'anything' }, next);

    // kernel 一次、serve 一次：第三级确实被走到并尝试了拉起。
    expect(stub.runs).toHaveLength(2);
    expect(stub.runs[0][1]).toBe(KERNEL_PATH);
    expect(stub.runs[1]).toContain('serve');
    expect(stub.runs[1]).toContain('--ensure');
  });

  it('服务不在、子进程也失败时，跑 serve --ensure 并从 kernel 推出 CLI 路径', async () => {
    // runtime.json 读不到 → 路径一跳过。
    stub.files = {};
    // 子进程失败 → 路径二失败。第一 argv 是 kernel，第二个应该是 serve。
    stub.exitCodeFor = (argv) => (argv.includes('serve') ? 0 : 1);
    const handler = captureHandler();
    expect(handler).toBeDefined();

    // next 是可调用对象，同时带 signal：hook 会 next.signal 传给子进程。
    const nextCalls: unknown[] = [];
    const next = Object.assign((event: unknown) => { nextCalls.push(event); }, { signal: undefined });
    await handler!(makeDollar(stub), { query: 'anything' }, next);

    // 两次 process.run：一次 kernel 兜底、一次 serve --ensure。
    expect(stub.runs).toHaveLength(2);
    expect(stub.runs[0][1]).toBe(KERNEL_PATH);
    // CLI 入口从 kernel 推出来，不是另写一份。
    expect(stub.runs[1][1]).toBe('E:\\x\\dist\\main.js');
    expect(stub.runs[1]).toContain('serve');
    expect(stub.runs[1]).toContain('--ensure');
  });

  it('kernel 路径不像 kernel.js 时不猜，直接放弃', async () => {
    stub.settings = {
      searchfuseHosts: { claudeCode: { enabled: true, runtimePath: RUNTIME_PATH, kernelPath: 'E:\\x\\other.js' } },
    };
    stub.files = {};
    stub.exitCodeFor = () => 1;
    const handler = captureHandler();
    // next 是可调用对象，同时带 signal：hook 会 next.signal 传给子进程。
    const nextCalls: unknown[] = [];
    const next = Object.assign((event: unknown) => { nextCalls.push(event); }, { signal: undefined });
    await handler!(makeDollar(stub), { query: 'anything' }, next);

    // 只跑了一次 kernel，没有第二次 serve。
    expect(stub.runs).toHaveLength(1);
  });

  it('服务在跑时不走子进程，也不拉起', async () => {
    // 文件分支现在要求指纹匹配（runtime.json 会残留，端口可能被别的程序接手）。
    // 这条测试的前提是「服务确实是自己的」，所以 settings 要带 fingerprint，
    // 并要求桩的 /identity 返回同一个值。
    const FP = 'abc123';
    const dollar = {
      settings: {
        read: async () => ({
          claudeCode: {
            enabled: true,
            runtimePath: RUNTIME_PATH,
            kernelPath: KERNEL_PATH,
            fingerprint: FP,
            ports: [12345],
          },
        }),
      },
      fs: { read: async () => '{"port": 12345, "token": "abc"}' },
      process: {
        run: async ({ argv }: { argv: string[] }) => {
          stub.runs.push(argv);
          return { stdout: '', stderr: '', exitCode: 0 };
        },
      },
      http: {
        // 宿主契约：`$.http.fetch` 返回的 `text` 是**字符串属性**，不是函数。
        // 早先这里写成 `text: async () => ...`，与真实形状不符；
        // 生产代码读 `response.text` 拿到函数，JSON.parse 必然失败，
        // 「找不到指纹」的假象正是这样产生的。
        fetch: async (url: string) => {
          if (String(url).includes('/identity')) {
            return { ok: true, text: JSON.stringify({ fingerprint: FP }) };
          }
          return { ok: true, text: '{"results":[]}' };
        },
      },
    };
    const handler = captureHandler();
    // next 是可调用对象，同时带 signal：hook 会 next.signal 传给子进程。
    const nextCalls: unknown[] = [];
    const next = Object.assign((event: unknown) => { nextCalls.push(event); }, { signal: undefined });
    await handler!(dollar, { query: 'anything' }, next);

    // 一条 process.run 都没有：服务答了就收工。
    expect(stub.runs).toHaveLength(0);
  });

  it('runtime.json 里的端口被别的程序占着时，绝不把 token 发出去', async () => {
    // runtime.json 会在服务被 kill 时残留（close() 跑不到），端口随后可能
    // 被别的程序接手。旧实现只看文件存在就认，从而把文件里的 Bearer token
    // 发给那个程序。现在文件分支必须先过 /identity 指纹校验。
    //
    // 断言方式：用标志位记录「是否发出过带 token 的请求」。
    // 不能用 throw —— 上层 catch 会把它吞掉，测试看不出泄漏。
    const FP = 'our-fingerprint';
    const runs: string[][] = [];
    let tokenLeaked = false;
    const dollar = {
      settings: {
        read: async () => ({
          claudeCode: {
            enabled: true,
            runtimePath: RUNTIME_PATH,
            kernelPath: KERNEL_PATH,
            fingerprint: FP,
            ports: [],
          },
        }),
      },
      fs: { read: async () => '{"port": 12345, "token": "secret-token"}' },
      process: {
        run: async ({ argv }: { argv: string[] }) => {
          runs.push(argv);
          return { stdout: '{"results":[]}', stderr: '', exitCode: 0 };
        },
      },
      http: {
        fetch: async (url: string, init?: { headers?: Record<string, string> }) => {
          // 打到业务端点且带上了我们的 token —— 这就是泄漏
          if (String(url).includes('/v1/search')) {
            const auth = init?.headers?.authorization ?? '';
            if (auth.includes('secret-token')) tokenLeaked = true;
          }
          // 这个「服务」自报的指纹与我们的不同 —— 它不是我们的
          if (String(url).includes('/identity')) {
            return { ok: true, text: JSON.stringify({ fingerprint: 'someone-else' }) };
          }
          return { ok: true, text: '{"results":[]}' };
        },
      },
    };
    const handler = captureHandler();
    const next = Object.assign(() => {}, { signal: undefined });
    await handler!(dollar, { query: 'anything' }, next);

    // 核心断言：token 一次都没发出去
    expect(tokenLeaked).toBe(false);
    // 指纹不匹配 -> 文件分支被拒 -> 走子进程兜底
    expect(runs.length).toBeGreaterThan(0);
  });

  it('用户取消时上抛，不把取消吞成回退原生搜索', async () => {
    // dsh 与 omp 两侧都已修过这条；claude 这套是漏掉的平行实现。
    // 取消（AbortError）若被吞成 undefined，上层会 `return next(e)` 交回宿主
    // 原生 WebSearch——用户点了取消，搜索却照旧跑一遍。
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const dollar = {
      settings: { read: async () => stub.settings.searchfuseHosts },
      fs: { read: async () => '{"port": 12345, "token": "abc"}' },
      process: {
        run: async () => {
          throw abortError;
        },
      },
      http: {
        // 让 callServe 先失败（连接被拒），这样流程会走到子进程路径。
        fetch: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
    };
    const handler = captureHandler();
    const nextCalls: unknown[] = [];
    const next = Object.assign(
      (event: unknown) => { nextCalls.push(event); },
      { signal: undefined },
    );

    await expect(handler!(dollar, { query: 'anything' }, next)).rejects.toThrow('aborted');

    // 核心断言：一次回退都没有。回退就意味着取消被执行成了搜索。
    expect(nextCalls).toHaveLength(0);
  });

  it('注册级 catch 不把取消转成原生搜索回退', async () => {
    // 处理器内部多处刻意把取消上抛；注册句柄的 .catch 若无条件 next(e)，
    // 取消就被翻译成一次原生 WebSearch 回退，用户点了取消搜索却照旧跑。
    const sink: ErrorSink = {};
    const handler = captureHandler(sink);
    expect(sink.onError).toBeDefined();

    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    const dollar = {
      settings: { read: async () => stub.settings.searchfuseHosts },
      fs: { read: async () => '{"port": 12345, "token": "abc"}' },
      process: {
        run: async () => {
          throw abortError;
        },
      },
      http: {
        // 先让 HTTP 路径失败，流程才会走到子进程兜底并抛出取消。
        fetch: async () => {
          throw new Error('connect ECONNREFUSED');
        },
      },
    };
    const nextCalls: unknown[] = [];
    const next = Object.assign(
      (event: unknown) => { nextCalls.push(event); },
      // 宿主已经放弃了这个事件：取消信号为已中止。
      { signal: { aborted: true } },
    );

    let thrown: unknown;
    try {
      await handler!(dollar, { query: 'anything' }, next);
    } catch (error) {
      thrown = error;
    }
    // 具体是哪一个 AbortError 不重要（处理器可能在多个检查点抛出），
    // 重要的是它是取消类的错误。
    expect((thrown as Error).name).toBe('AbortError');

    // 宿主把处理器的异常交给注册级 catch。
    let propagated: unknown;
    try {
      sink.onError!(undefined, thrown, next);
    } catch (error) {
      propagated = error;
    }
    expect(propagated).toBe(thrown);
    expect(nextCalls).toHaveLength(0);
  });

  it('注册级 catch 仍把普通失败交回原生实现', async () => {
    // 反向对照：不是取消时，回退必须保留，否则我们就把「失败」也吞了。
    const sink: ErrorSink = {};
    captureHandler(sink);
    const nextCalls: unknown[] = [];
    const next = Object.assign(
      (event: unknown) => { nextCalls.push(event); },
      { signal: { aborted: false } },
    );
    const failure = new Error('engine exploded');
    sink.onError!(undefined, failure, next);
    expect(nextCalls).toEqual([failure]);
  });
});
