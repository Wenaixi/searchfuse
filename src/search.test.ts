import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineSettings, ModsearchConfig } from './config.ts';
import {
  buildCooldownController,
  cooldownStateKey,
  emptyCooldownState,
  loadCooldownState,
  recordQuotaCooldown,
} from './cooldown.ts';
import { type EngineAttempt, noEngineMessage, runSearch } from './search.ts';
import { agyQuotaEnvelope, agySearchEnvelope } from './fixtures/index.ts';
import { findEngine, type SearchEngine } from './providers/index.ts';
import {
  BARE_ENV,
  cleanupTempDirs,
  fakeEngine,
  SPAWNS_FAKE_CLI,
  startLocalPage,
  tempDir,
  withSignedInGrok,
} from './testing/helpers.ts';

// Suites and cases that spawn a fake engine CLI cannot run on Windows, where a
// non-.exe fake is not a runnable image under modsearch's no-shell spawn. They
// are gated here and skipped there; see SPAWNS_FAKE_CLI in testing/helpers.ts.
const describeSpawn = describe.runIf(SPAWNS_FAKE_CLI);
const itSpawn = it.runIf(SPAWNS_FAKE_CLI);

/**
 * A config whose agy engine is the given fake binary (full path, so PATH is
 * irrelevant). The engine is pinned to agy: the fake is the engine under test,
 * and without the pin the default chain leads with keyless firecrawl, whose
 * network attempt would make these unit tests flaky and online.
 */
function agyConfig(
  fake: { stdout?: string; code?: number; delaySeconds?: number },
  extra: ModsearchConfig = {},
): ModsearchConfig {
  const bin = fakeEngine({ name: 'agy', ...fake });
  return {
    engine: 'antigravity-cli',
    // 用这个构造器的测试都在测链式回退的语义：attempts 的顺序、严格强制、
    // 冷却、期限。默认值已经是串行，但这里仍显式钉住，避免将来默认值再变时
    // 同一份断言跑到另一种路径、因为措辞与 attempts 为空而失败——测的却不是
    // 它想测的东西。extra 里显式给了 aggregate 就以 extra 为准。
    aggregate: { mode: 'chain' },
    ...extra,
    engines: { ...extra.engines, 'antigravity-cli': { bin } },
  };
}

describe('zero-config machine', () => {
  beforeEach(() => {
    vi.stubEnv('http_proxy', '');
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('HTTP_PROXY', '');
    vi.stubEnv('HTTPS_PROXY', '');
    vi.stubEnv('no_proxy', '');
    vi.stubEnv('NO_PROXY', '');
  });

  afterEach(() => {
    cleanupTempDirs();
    vi.unstubAllEnvs();
  });

  it('searches through keyless firecrawl on a bare machine, failing honestly offline', async () => {
    // Nothing installed, no keys, no config file: keyless firecrawl is the
    // floor, so search is attempted rather than refused. Stub fetch so the
    // unit test stays offline; the stubbed network failure must come back as
    // an engine failure, not a crash.
    //
    // 空闲配置必须显式传入：不传就会读本机真实的 ~/.searchfuse/config.json，
    // 那台机器上可能有密钥，于是「裸机」变成了「有钥匙的机器」，这条用例
    // 会真的联网搜出结果。空对象才是「没有配置文件」这个前提的准确写法。
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline unit test');
    });
    try {
      await expect(
        runSearch({
          query: 'anything',
          config: {},
          env: BARE_ENV,
          timeoutMs: 5_000,
        }),
        // 未写 mode 时默认串行，所以这里走的是链式路径：它一次试一个引擎，
        // 全部失败后抛出自己的措辞，并逐条列出每个引擎的失败原因。
      ).rejects.toThrow(/Every engine for the web source failed/);
    } finally {
      vi.unstubAllGlobals();
    }

    const message = noEngineMessage('search');
    expect(message).toContain('antigravity-cli:');
    expect(message).toContain('tavily:');
  });

  itSpawn(
    'always returns an array of results, one per source',
    async () => {
      const config = agyConfig({ stdout: agySearchEnvelope('web-sum') });
      const result = await runSearch({
        query: 'node lts',
        config,
        env: BARE_ENV,
        timeoutMs: 20_000,
      });
      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toMatchObject({
        source: 'web',
        engine: 'antigravity-cli',
        summary: 'web-sum',
      });
      expect(result.mode).toBe('search');
    },
    30_000,
  );
});

describe('per-engine API key rotation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([401, 403, 429])(
    'tries comma-separated keys in order after a key-related HTTP %i failure',
    async (status) => {
      const sentKeys: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          sentKeys.push((init.headers as Record<string, string>)['x-api-key']);
          if (sentKeys.length === 1) {
            return {
              ok: false,
              status,
              statusText: 'Key failure',
              text: async () => 'invalid API key',
            } as Response;
          }
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({ results: [] }),
            text: async () => '{}',
          } as Response;
        }),
      );

      const result = await runSearch({
        query: 'q',
        engine: 'exa',
        config: { engines: { exa: { apiKey: ' first-key, ,second-key ' } } },
        env: BARE_ENV,
        timeoutMs: 20_000,
      });

      expect(sentKeys).toEqual(['first-key', 'second-key']);
      expect(result.results[0].attempts).toMatchObject([
        { engine: 'exa', keyIndex: 0, ok: false },
        { engine: 'exa', keyIndex: 1, ok: true },
      ]);
      expect(result.results[0].warnings.join(' ')).toContain('Rotated to exa API key 2');
      expect(result.results[0].warnings.join(' ')).not.toContain('Fell back to exa');
    },
  );

  it('does not try another key after a network failure', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network unavailable');
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      runSearch({
        query: 'q',
        engine: 'exa',
        // 显式钉住链式：这一组测的是回退路径的措辞与 attempts 结构，而融合
        // 是新的默认。不钉住的话，同一份断言在「引擎可用」的机器上会跑到
        // 融合路径，然后因为措辞不同而失败——测的却不是它想测的东西。
        config: { aggregate: { mode: 'chain' }, engines: { exa: { apiKey: 'first-key,second-key' } } },
        env: BARE_ENV,
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Every engine for the web source failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not try another key after a 5xx response, even when its body mentions quota', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => 'quota service temporarily unavailable',
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      runSearch({
        query: 'q',
        engine: 'exa',
        // 显式钉住链式：这一组测的是回退路径的措辞与 attempts 结构，而融合
        // 是新的默认。不钉住的话，同一份断言在「引擎可用」的机器上会跑到
        // 融合路径，然后因为措辞不同而失败——测的却不是它想测的东西。
        config: { aggregate: { mode: 'chain' }, engines: { exa: { apiKey: 'first-key,second-key' } } },
        env: BARE_ENV,
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Every engine for the web source failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not treat unrelated 4xx wording as a quota failure', async () => {
    const fetchMock = vi.fn(async () => {
      return {
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => 'requested result count is out of range',
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      runSearch({
        query: 'q',
        engine: 'exa',
        // 显式钉住链式：这一组测的是回退路径的措辞与 attempts 结构，而融合
        // 是新的默认。不钉住的话，同一份断言在「引擎可用」的机器上会跑到
        // 融合路径，然后因为措辞不同而失败——测的却不是它想测的东西。
        config: { aggregate: { mode: 'chain' }, engines: { exa: { apiKey: 'first-key,second-key' } } },
        env: BARE_ENV,
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Every engine for the web source failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('records quota cooldown only for the key that failed', async () => {
    const p = path.join(tempDir('modsearch-key-state-'), 'state.json');
    const now = new Date('2026-08-06T00:00:00.000Z');
    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return {
            ok: false,
            status: 402,
            statusText: 'Payment Required',
            text: async () => 'insufficient balance for first-key and second-key',
          } as Response;
        }
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ results: [] }),
          text: async () => '{}',
        } as Response;
      }),
    );
    const controller = buildCooldownController({}, { now, statePath: p });

    await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'first-key,second-key' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: controller,
    });

    const state = loadCooldownState(p);
    expect(state.engineCooldowns[cooldownStateKey('exa', 0)]).toBeDefined();
    expect(state.engineCooldowns[cooldownStateKey('exa', 1)]).toBeUndefined();
    expect(state.engineCooldowns.exa).toBeUndefined();
    const persisted = fs.readFileSync(p, 'utf-8');
    expect(persisted).not.toContain('first-key');
    expect(persisted).not.toContain('second-key');
  });

  it('tries healthy keys before a cooling key in the same engine', async () => {
    const p = path.join(tempDir('modsearch-key-order-'), 'state.json');
    const now = new Date('2026-08-06T00:00:00.000Z');
    recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('out of credits'),
      now,
      p,
      undefined,
      0,
    );
    const sentKeys: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sentKeys.push((init.headers as Record<string, string>)['x-api-key']);
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ results: [] }),
          text: async () => '{}',
        } as Response;
      }),
    );

    const result = await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'first-key,second-key' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: buildCooldownController({}, { now, statePath: p }),
    });

    expect(sentKeys).toEqual(['second-key']);
    expect(result.results[0].attempts).toMatchObject([{ keyIndex: 1, ok: true }]);
    expect(loadCooldownState(p).engineCooldowns[cooldownStateKey('exa', 0)]).toBeDefined();
  });
});

describeSpawn('a forced --engine is strict', () => {
  afterEach(() => cleanupTempDirs());

  it('errors instead of silently spending another engine when the forced one fails', async () => {
    // agy is forced and fails. A Tavily key is present, so the old behavior
    // would have quietly run Tavily (a real network call) and billed it. Strict
    // forcing must error here and never touch another engine.
    const config = agyConfig({ code: 1 }, { engines: { tavily: { apiKey: 'k' } } });
    await expect(
      runSearch({
        query: 'q',
        engine: 'antigravity-cli',
        config,
        env: BARE_ENV,
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Every engine for the web source failed/);
  }, 30_000);
});

describeSpawn('a run deadline bounds the whole chain', () => {
  beforeEach(() => {
    // 这个块里的用例靠 stubGlobal('fetch') 计数。文件里前面那些测试
    // （尤其是融合路径上跑满 8 秒、把引擎 promise 留在后台的那条）如果
    // 留下任何仍在飞的请求，计数就会串到这个块里——实测跑整个文件时
    // 10 次里失败 7 次，单独跑这个块则 8/8 通过。进入每个用例前先把
    // 全局 stub 清干净，把它变成自包含的。
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    cleanupTempDirs();
  });

  /** Run and hand back the SourceRunError a single failing source throws. */
  async function failedRun(options: Parameters<typeof runSearch>[0]) {
    return (await runSearch(options).catch((caught: unknown) => caught)) as Error & {
      attempts: EngineAttempt[];
    };
  }

  it('cuts a hung engine at the deadline and skips the engines after it', async () => {
    // agy would answer after 10s, inside its 20s per-engine budget. The 1.5s
    // run deadline must end it instead, and firecrawl must not start at all.
    const fetchCalls: unknown[] = [];
    vi.stubGlobal('fetch', async (...args: unknown[]) => {
      fetchCalls.push(args);
      throw new Error('firecrawl should not run once the deadline is spent');
    });
    const config = agyConfig({ stdout: agySearchEnvelope('late'), delaySeconds: 10 });
    const startedAt = Date.now();
    const error = await failedRun({
      query: 'anything',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      deadlineMs: 1_500,
    });

    // Without the deadline agy answers at 10s. The bound is loose on purpose.
    expect(Date.now() - startedAt).toBeLessThan(8_000);
    expect(error.message).toMatch(/Every engine for the web source failed/);
    expect(error.message).toMatch(/run deadline of 1500 ms/);
    expect(fetchCalls).toHaveLength(0);
    expect(error.attempts[0]).toMatchObject({ engine: 'antigravity-cli', ok: false });
    expect(error.attempts[1]).toMatchObject({
      engine: 'firecrawl',
      ok: false,
      durationSeconds: null,
      error: expect.stringMatching(/run deadline of 1500 ms/),
    });
  }, 20_000);

  it('gives the next engine only the time the deadline has left', async () => {
    // agy fails at once. firecrawl hangs until aborted: with a 20s per-engine
    // budget it would hold the run for 20s, so the deadline has to cap it.
    vi.stubGlobal('fetch', (_url: unknown, init: { signal: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const config = agyConfig({ code: 1 });
    const error = await failedRun({
      query: 'anything',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      // Wide enough that a slow spawn of the failing agy still leaves firecrawl
      // a turn, short enough that 20s would plainly show the cap missing.
      deadlineMs: 6_000,
    });

    const firecrawl = error.attempts.find((attempt) => attempt.engine === 'firecrawl');
    const capped = Number(/timed out after (\d+) ms/.exec(firecrawl?.error ?? '')?.[1]);
    expect(capped).toBeGreaterThan(0);
    expect(capped).toBeLessThanOrEqual(6_000);
  }, 20_000);

  it('leaves the fallback room when a subprocess engine ignores its own timeout', async () => {
    // agy sleeps far past its 500ms timeout. Under a deadline the kill comes a
    // short grace after that timeout, not at the deadline, so firecrawl still
    // gets its turn inside the 10s run.
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: { web: [{ title: 'T', url: 'https://t.example', description: 'd' }] },
          }),
          { status: 200 },
        ),
    );
    const config = agyConfig({ stdout: agySearchEnvelope('late'), delaySeconds: 30 });
    const result = await runSearch({
      query: 'anything',
      config,
      env: BARE_ENV,
      timeoutMs: 500,
      deadlineMs: 10_000,
    });

    expect(result.results[0].engine).toBe('firecrawl');
    expect(result.results[0].attempts[0]).toMatchObject({ engine: 'antigravity-cli', ok: false });
  }, 20_000);

  it('counts the deadline from the moment the caller started it', async () => {
    // The CLI starts the clock at process start, so time spent before the run
    // (Node startup, config loading) comes out of the same budget.
    const config = agyConfig({ stdout: agySearchEnvelope('fast') });
    const error = await failedRun({
      query: 'anything',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      deadlineMs: 1_000,
      deadlineStartedAt: Date.now() - 2_000,
    });

    expect(error.attempts.length).toBeGreaterThan(0);
    expect(error.attempts.every((attempt) => attempt.durationSeconds === null)).toBe(true);
  }, 20_000);
});

describe('a run deadline holds over an in-process engine that overruns', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hands engines a whole-millisecond budget from a fractional clock', async () => {
    // performance.timeOrigin carries fractions, and AbortSignal.timeout throws
    // ERR_OUT_OF_RANGE on a fractional delay, so the budget must be whole.
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const seen: number[] = [];
    vi.spyOn(firecrawl, 'execute').mockImplementation(async (request) => {
      seen.push(request.timeoutMs);
      return {
        result: { summary: 's', items: [], uncertainty: [] },
        meta: { conversationId: null, durationSeconds: 0, usage: null },
      };
    });
    await runSearch({
      query: 'anything',
      engine: 'firecrawl',
      config: {},
      env: BARE_ENV,
      timeoutMs: 20_000,
      deadlineMs: 5_000,
      deadlineStartedAt: Date.now() + 0.375,
    });
    expect(seen).toHaveLength(1);
    expect(Number.isInteger(seen[0])).toBe(true);
  });

  it('stops waiting on the engine when the deadline falls', async () => {
    // A firecrawl that ignores its own timeout and never settles. The run must
    // still end at its deadline instead of waiting forever.
    const firecrawl = findEngine('firecrawl');
    if (!firecrawl?.execute) {
      throw new Error('firecrawl is expected to be an in-process engine');
    }
    vi.spyOn(firecrawl as Required<SearchEngine>, 'execute').mockImplementation(
      () => new Promise(() => {}),
    );
    const startedAt = Date.now();
    await expect(
      runSearch({
        query: 'anything',
        engine: 'firecrawl',
        config: {},
        env: BARE_ENV,
        timeoutMs: 20_000,
        deadlineMs: 300,
      }),
    ).rejects.toThrow(/firecrawl/);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });
});

describe('caller cancellation reaches the engines', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hands the chain engine request the caller signal', async () => {
    // serve 的 HTTP 端点把「客户端断开」做成 AbortSignal；链式路径必须把它
    // 放进 EngineRequest，否则引擎只能等自己的 timeout。
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    vi.spyOn(firecrawl, 'execute').mockImplementation(async (request) => {
      seen.push(request.signal);
      return {
        result: { summary: 's', items: [], uncertainty: [] },
        meta: { conversationId: null, durationSeconds: 0, usage: null },
      };
    });
    await runSearch({
      query: 'anything',
      engine: 'firecrawl',
      config: {},
      env: BARE_ENV,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(controller.signal);
  });

  it('links the caller signal into the fused fanout', async () => {
    // 融合路径的取消由 fanout 负责链接；runSearch 必须把调用方信号交给它，
    // 否则客户端断开后六路引擎仍各自跑满预算。
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    vi.spyOn(firecrawl, 'execute').mockImplementation(async (request) => {
      seen.push(request.signal);
      return {
        result: {
          summary: 's',
          items: [{ title: 't', url: 'https://e.example', snippet: 's' }],
          uncertainty: [],
        },
        meta: { conversationId: null, durationSeconds: 0, usage: null },
      };
    });
    await runSearch({
      query: 'anything',
      config: { aggregate: { mode: 'rrf' } },
      env: BARE_ENV,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    expect(seen.length).toBeGreaterThan(0);
    controller.abort();
    expect(seen.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it('reports an aborted chain as a cancellation, not as every engine failing', async () => {
    // 引擎在 signal 中止后抛错。旧代码把它记进 attempts 与 failures，接着
    // 试下一个引擎，最后报「Every engine ... failed」；取消必须原样报成
    // 取消，而不是伪装成引擎全挂。
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const tavily = findEngine('tavily') as Required<SearchEngine>;
    const controller = new AbortController();
    const tried: string[] = [];
    vi.spyOn(firecrawl, 'execute').mockImplementation(async () => {
      tried.push('firecrawl');
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    vi.spyOn(tavily, 'execute').mockImplementation(async () => {
      tried.push('tavily');
      return {
        result: { summary: 's', items: [], uncertainty: [] },
        meta: { conversationId: null, durationSeconds: 0, usage: null },
      };
    });
    await expect(
      runSearch({
        query: 'anything',
        config: {
          aggregate: { mode: 'chain', engineOrder: ['firecrawl', 'tavily'] },
          engines: { firecrawl: { apiKey: 'a' }, tavily: { apiKey: 'b' } },
        },
        env: BARE_ENV,
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // 下一个引擎一次都不许被启动。
    expect(tried).toEqual(['firecrawl']);
  });
});

describeSpawn('quota cooldown records, clears, and can be switched off', () => {
  afterEach(() => cleanupTempDirs());
  const now = new Date('2026-08-06T00:00:00.000Z');
  const statePath = () => path.join(tempDir('modsearch-state-'), 'state.json');

  it('records a cooling engine when it fails with a quota error', async () => {
    const p = statePath();
    const config = agyConfig({ stdout: agyQuotaEnvelope() });
    const controller = buildCooldownController({}, { now, statePath: p });
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline unit test');
    });
    await expect(
      runSearch({ query: 'q', config, env: BARE_ENV, timeoutMs: 20_000, cooldown: controller }),
    ).rejects.toThrow(/Every engine for the web source failed/);
    vi.unstubAllGlobals();
    // agy hit its quota, so it is remembered for the next run.
    const recorded = loadCooldownState(p).engineCooldowns['antigravity-cli'];
    expect(recorded).toBeDefined();
    expect(recorded.until).toBe(
      new Date(now.getTime() + (94 * 3600 + 19 * 60 + 9) * 1000).toISOString(),
    );
  }, 30_000);

  it('still tries a cooling engine, clears it on success, and warns', async () => {
    const p = statePath();
    // Seed: agy is already cooling from a prior run, so it is demoted this run.
    recordQuotaCooldown(
      emptyCooldownState(),
      'antigravity-cli',
      new Error('out of credits'),
      now,
      p,
    );
    const config = agyConfig({ stdout: agySearchEnvelope('back') });
    const controller = buildCooldownController({}, { now, statePath: p });
    // agy is demoted behind keyless firecrawl this run; stub fetch so
    // firecrawl fails offline and the demoted agy still gets its turn.
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline unit test');
    });
    let result: Awaited<ReturnType<typeof runSearch>>;
    try {
      result = await runSearch({
        query: 'q',
        config,
        env: BARE_ENV,
        timeoutMs: 20_000,
        cooldown: controller,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    // It was the only engine, so demoted-not-removed means it is still tried and
    // answers. A successful answer clears its cooldown.
    expect(result.results[0].engine).toBe('antigravity-cli');
    expect(result.results[0].summary).toBe('back');
    expect(loadCooldownState(p).engineCooldowns['antigravity-cli']).toBeUndefined();
    expect((result.results[0].warnings as string[]).join(' ')).toMatch(/cooling until/);
  }, 30_000);

  it('reads and writes nothing when the switch is off', async () => {
    const p = statePath();
    const config = agyConfig({ stdout: agyQuotaEnvelope() }, { cooldown: 'off' });
    const controller = buildCooldownController(config, { now, statePath: p });
    expect(controller).toBeUndefined();
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline unit test');
    });
    await expect(
      runSearch({ query: 'q', config, env: BARE_ENV, timeoutMs: 20_000, cooldown: controller }),
    ).rejects.toThrow(/Every engine/);
    vi.unstubAllGlobals();
    // Off means the state file is never created.
    expect(fs.existsSync(p)).toBe(false);
  }, 30_000);
});

// 融合模式记冷却的守护。
//
// 为什么用进程内的 firecrawl 而不是假 CLI：假引擎是 POSIX shell 脚本，
// Windows 起不来（`SPAWNS_FAKE_CLI` 那组整段跳过），而冷却缺口最该被钉住的
// 正是「三端真实路径」——这台机器就是 Windows。firecrawl 走 HTTP，进程内
// 打桩即可，两个平台都跑。
//
// 曾经还有一条走假 CLI 的 agy 版本，它靠「其他免注册引擎恰好能答」这个
// 环境假设维持绿：本地有代理时成立，CI 的干净网络必红，三次发布都在那里
// 失败。已删——它想验的两件事都有更硬的覆盖：agy 的 `Resets in 94h19m9s`
// 精确解析在 `cooldown.test.ts` 的单元用例里，融合记冷却与全灭记冷却都在
// 下面这条里。
describe('fused mode records cooldown (cross-platform)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    cleanupTempDirs();
  });

  it('writes a cooldown row when a fused engine hits a quota wall', async () => {
    const p = path.join(tempDir('modsearch-state-'), 'state.json');
    const now = new Date('2026-08-06T00:00:00.000Z');
    const controller = buildCooldownController({}, { now, statePath: p });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({}),
        text: async () => '{"error":"You have run out of credits","reason":"credits"}',
      })),
    );
    // 只留 firecrawl 一个融合引擎：它必然失败，其余引擎被关掉以免联网。
    const config: ModsearchConfig = {
      aggregate: { mode: 'rrf' },
      engines: {
        firecrawl: {},
        exa: { enabled: false },
        keenable: { enabled: false },
        anysearch: { enabled: false },
        youcom: { enabled: false },
        'antigravity-cli': { enabled: false },
      },
    };
    await expect(
      runSearch({ query: 'q', config, env: BARE_ENV, timeoutMs: 20_000, cooldown: controller }),
    ).rejects.toThrow(/Every engine|failed/);
    vi.unstubAllGlobals();
    // 无密钥引擎（这里是免注册的 firecrawl）记在**引擎级**键上：它没有
    // key 可轮换，链式路径同样写引擎级键，读取方（coolingEngineEntry 的
    // keyCount === 0 分支）也只看那一份。固定写 `::key:0` 会让冷却永远
    // 不被读取，配额耗尽后每轮都重撞同一堵墙。
    const recorded = loadCooldownState(p).engineCooldowns.firecrawl;
    expect(recorded).toBeDefined();
    expect(recorded.until).toBeTruthy();
    expect(loadCooldownState(p).engineCooldowns['firecrawl::key:0']).toBeUndefined();
  }, 30_000);
});

// 融合路径的冷却键必须落在「实际被使用的那把 key」上，且无密钥引擎要落在
// 引擎级键上。两条都用一个函数（recordFusedCooldowns）实现，所以用进程内的
// firecrawl 测，Windows 与 POSIX 都跑。
describe('fused mode keys its cooldown records (cross-platform)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanupTempDirs();
  });

  const now = new Date('2026-08-06T00:00:00.000Z');

  /** 只留 firecrawl 参与融合，其余引擎全部关掉以免联网。 */
  function onlyFirecrawl(engineSettings: EngineSettings): ModsearchConfig {
    return {
      aggregate: { mode: 'rrf' },
      engines: {
        firecrawl: engineSettings,
        exa: { enabled: false },
        keenable: { enabled: false },
        anysearch: { enabled: false },
        youcom: { enabled: false },
        'antigravity-cli': { enabled: false },
      },
    };
  }

  it('records a fused failure on the key that actually ran, not key 0', async () => {
    const p = path.join(tempDir('modsearch-fused-key-'), 'state.json');
    // key0 已冷却：重排会把 key1 放到首位，失败必须记在 key1 上。
    recordQuotaCooldown(
      emptyCooldownState(),
      'firecrawl',
      new Error('out of credits'),
      now,
      p,
      undefined,
      0,
    );
    const seeded = loadCooldownState(p).engineCooldowns[cooldownStateKey('firecrawl', 0)];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({}),
        text: async () => '{"reason":"credits"}',
      })),
    );

    await expect(
      runSearch({
        query: 'q',
        config: onlyFirecrawl({ apiKey: 'key-0,key-1' }),
        env: BARE_ENV,
        timeoutMs: 20_000,
        cooldown: buildCooldownController({}, { now, statePath: p }),
      }),
    ).rejects.toThrow(/Every engine/);

    const state = loadCooldownState(p);
    expect(state.engineCooldowns[cooldownStateKey('firecrawl', 1)]).toBeDefined();
    // key0 的冷却原样保留，既没被 key1 的失败覆盖，也没被清掉。
    expect(state.engineCooldowns[cooldownStateKey('firecrawl', 0)]).toEqual(seeded);
  }, 30_000);

  it('clears the fused key that succeeded, leaving key 0 cooling', async () => {
    const p = path.join(tempDir('modsearch-fused-clear-'), 'state.json');
    recordQuotaCooldown(
      emptyCooldownState(),
      'firecrawl',
      new Error('out of credits'),
      now,
      p,
      undefined,
      0,
    );
    const seeded = loadCooldownState(p).engineCooldowns[cooldownStateKey('firecrawl', 0)];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ results: [] }),
        text: async () => '{}',
      })),
    );

    await runSearch({
      query: 'q',
      config: onlyFirecrawl({ apiKey: 'key-0,key-1' }),
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: buildCooldownController({}, { now, statePath: p }),
    });

    const state = loadCooldownState(p);
    // 成功的是重排后的 key1：只清 key1，不能连坐 key0。
    expect(state.engineCooldowns[cooldownStateKey('firecrawl', 1)]).toBeUndefined();
    expect(state.engineCooldowns[cooldownStateKey('firecrawl', 0)]).toEqual(seeded);
  }, 30_000);

  it('records a keyless fused engine at engine level so the next fused run skips it', async () => {
    const p = path.join(tempDir('modsearch-fused-keyless-'), 'state.json');
    const firecrawlCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        if (String(url).includes('firecrawl')) {
          firecrawlCalls.push(String(url));
          return {
            ok: false,
            status: 402,
            statusText: 'Payment Required',
            json: async () => ({}),
            text: async () => '{"reason":"credits"}',
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({ results: [] }),
          text: async () => '{}',
        };
      }),
    );
    const config: ModsearchConfig = {
      aggregate: { mode: 'rrf' },
      engines: {
        firecrawl: {},
        // 第二个健康引擎让第二轮仍是一次融合（否则只剩冷却引擎时会退回链式，
        // 看不见 skipped）。
        exa: { apiKey: 'exa-key' },
        keenable: { enabled: false },
        anysearch: { enabled: false },
        youcom: { enabled: false },
        'antigravity-cli': { enabled: false },
      },
    };
    const controller = buildCooldownController({}, { now, statePath: p });

    const first = await runSearch({
      query: 'q',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: controller,
    });
    expect(first.results[0].uncertainty).toEqual([]);
    expect((first.results[0].warnings as string[]).join(' ')).not.toMatch(/firecrawl.*冷却/);
    const saved = loadCooldownState(p);
    expect(saved.engineCooldowns.firecrawl).toBeDefined();
    expect(saved.engineCooldowns['firecrawl::key:0']).toBeUndefined();

    const second = await runSearch({
      query: 'q',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: controller,
    });
    // 冷却真的可见：第二轮把它当「未参与」跳过，而不是再撞一次墙。
    expect(second.results[0].uncertainty).toEqual([]);
    expect((second.results[0].warnings as string[]).join(' ')).toMatch(/firecrawl.*冷却/);
    expect(second.results[0].status).toBe('ok');
    const secondAttempts = second.results[0].attempts as EngineAttempt[];
    expect(secondAttempts).toHaveLength(1);
    expect(secondAttempts[0]).toMatchObject({ engine: 'exa', ok: true });
    expect(secondAttempts[0].keyIndex).toBeUndefined();
    expect(firecrawlCalls).toHaveLength(1);
  }, 30_000);
});

describe('fused mode honours the run parameters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** 只留 firecrawl 参与融合，其余引擎全部关掉以免联网。 */
  const onlyFirecrawl: ModsearchConfig = {
    aggregate: { mode: 'rrf' },
    engines: {
      firecrawl: {},
      exa: { enabled: false },
      keenable: { enabled: false },
      anysearch: { enabled: false },
      youcom: { enabled: false },
      'antigravity-cli': { enabled: false },
    },
  };

  it('caps the fused fanout at the run deadline instead of the aggregate default', async () => {
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    // 一个无视信号、永不结算的引擎：只有 fanout 的总预算能结束等待。
    vi.spyOn(firecrawl, 'execute').mockImplementation(() => new Promise(() => {}));
    const startedAt = Date.now();
    await expect(
      runSearch({
        query: 'q',
        config: onlyFirecrawl,
        env: BARE_ENV,
        timeoutMs: 20_000,
        // 配置里的融合预算是 8 秒，这次运行只肯等 150 毫秒。
        deadlineMs: 150,
      }),
    ).rejects.toThrow(/Every engine/);
    // 旧行为会跑满 8 秒；松上限只为不把慢机器判成失败。
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  }, 20_000);

  it('hands model, extra prompt and workdir to every fused engine', async () => {
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const seen: Array<{ model?: string; extraPrompt?: string; workdir?: string }> = [];
    vi.spyOn(firecrawl, 'execute').mockImplementation(async (request) => {
      seen.push({
        model: request.model,
        extraPrompt: request.extraPrompt,
        workdir: request.workdir,
      });
      return {
        result: { summary: 's', items: [], uncertainty: [] },
        meta: { conversationId: null, durationSeconds: 0, usage: null },
      };
    });

    await runSearch({
      query: 'q',
      model: 'run-model',
      prompt: 'be strict',
      workdir: '/tmp/work',
      config: onlyFirecrawl,
      env: BARE_ENV,
      timeoutMs: 20_000,
    });

    expect(seen).toEqual([
      { model: 'run-model', extraPrompt: 'be strict', workdir: '/tmp/work' },
    ]);
  }, 20_000);

  it('floors a fractional aggregate deadline instead of throwing RangeError', async () => {
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    vi.spyOn(firecrawl, 'execute').mockImplementation(() => new Promise(() => {}));
    const startedAt = Date.now();
    await expect(
      runSearch({
        query: 'q',
        config: { ...onlyFirecrawl, aggregate: { mode: 'rrf', deadlineMs: 50.5 } },
        env: BARE_ENV,
        timeoutMs: 20_000,
      }),
    ).rejects.toThrow(/Every engine/);
    // 旧实现把 50.5 原样交给 AbortSignal.timeout，立刻抛 RangeError。
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  }, 20_000);

  it('truncates the fused union to maxResults', async () => {
    // rrf 把并集交回来：两个引擎各给 2 条，不截断就是 4 条，
    // --max-results 2 形同虚设，还直接撑大模型上下文。
    const firecrawl = findEngine('firecrawl') as Required<SearchEngine>;
    const keenable = findEngine('keenable') as Required<SearchEngine>;
    const answers = (prefix: string) => async () => ({
      result: {
        summary: '',
        items: [1, 2].map((n) => ({
          title: `${prefix}${n}`,
          url: `https://${prefix}.example/${n}`,
          snippet: '',
        })),
        uncertainty: [],
      },
      meta: { conversationId: null, durationSeconds: 0, usage: null },
    });
    vi.spyOn(firecrawl, 'execute').mockImplementation(answers('fc'));
    vi.spyOn(keenable, 'execute').mockImplementation(answers('kn'));

    const result = await runSearch({
      query: 'q',
      maxResults: 2,
      config: {
        aggregate: { mode: 'rrf' },
        engines: {
          firecrawl: {},
          keenable: {},
          exa: { enabled: false },
          anysearch: { enabled: false },
          youcom: { enabled: false },
          'antigravity-cli': { enabled: false },
        },
      },
      env: BARE_ENV,
      timeoutMs: 20_000,
    });

    expect(result.results[0].items).toHaveLength(2);
  }, 20_000);
});

describe('engine spend surfaces on the attempt', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanupTempDirs();
  });

  /** Stub the global fetch with one JSON response, for the in-process engines. */
  function stubFetchJson(body: unknown) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => body,
        text: async () => JSON.stringify(body),
      })),
    );
  }

  const firstAttempt = (result: Awaited<ReturnType<typeof runSearch>>) =>
    (result.results[0].attempts as EngineAttempt[])[0];

  it('carries exa dollar cost onto the attempt, and no credits', async () => {
    stubFetchJson({
      results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
      costDollars: { total: 0.007 },
    });
    const result = await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'k' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    const attempt = firstAttempt(result);
    expect(attempt).toMatchObject({ engine: 'exa', ok: true, cost: 0.007 });
    expect(attempt.keyIndex).toBeUndefined();
    expect(attempt.credits).toBeUndefined();
  });

  it('normalizes a missing model to an empty string instead of dropping the key', async () => {
    // output-schema 承诺「没有模型时是空字符串」。exa 没有 defaultModel，
    // 之前直接把 undefined 放进返回对象，JSON 序列化后这个键整个消失，
    // 按契约判 model === '' 的消费者拿到的是 undefined。
    stubFetchJson({
      results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
      costDollars: { total: 0.001 },
    });
    const result = await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'k' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    expect(result.results[0].model).toBe('');
    // 真正的差别在序列化之后：undefined 会被 JSON 丢掉，'' 不会。
    expect(JSON.parse(JSON.stringify(result.results[0]))).toHaveProperty('model', '');
  });

  it('carries firecrawl credits onto the attempt, and no cost', async () => {
    stubFetchJson({
      success: true,
      data: { web: [{ title: 'A', url: 'https://a.example.com/p', description: 'd' }] },
      creditsUsed: 3,
    });
    const result = await runSearch({
      query: 'q',
      engine: 'firecrawl',
      config: { engines: { firecrawl: { apiKey: 'k' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    const attempt = firstAttempt(result);
    expect(attempt).toMatchObject({ engine: 'firecrawl', ok: true, credits: 3 });
    expect(attempt.cost).toBeUndefined();
  });
});

describeSpawn('routing facts cannot be faked by an engine', () => {
  afterEach(() => cleanupTempDirs());

  it('overwrites source, engine, and model even when the engine has no model', async () => {
    // A conditional spread left `model` writable whenever the engine's default
    // model was empty, so a result could claim to come from somewhere else.
    const config = agyConfig({
      stdout:
        '{"status":"SUCCESS","structured_output":{"summary":"s","items":[],"uncertainty":[],"source":"x","engine":"spoofed","model":"spoof-model","durationSeconds":999}}',
    });
    const result = await runSearch({
      query: 'plain query',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    expect(result.results[0].source).toBe('web');
    expect(result.results[0].engine).toBe('antigravity-cli');
    expect(result.results[0].model).toBe('gemini-3.8-flash-low');
    expect(result.results[0].durationSeconds).toBeLessThan(100);
  }, 30_000);
});

// 进程内等价用例：Windows 上假 CLI 不可执行，但链式契约不能因此失去覆盖。
describe('chain contracts hold over in-process engines (cross-platform)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanupTempDirs();
  });

  it('a forced --engine never silently falls back to another engine', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        calls.push(String(url));
        if (String(url).includes('exa')) {
          return new Response('upstream exploded', {
            status: 500,
            headers: { 'content-type': 'text/plain' },
          });
        }
        return new Response(JSON.stringify({ success: true, data: { web: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const error = await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'exa-key' }, firecrawl: {} } },
      env: BARE_ENV,
      timeoutMs: 20_000,
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('exa');
    expect(String((error as Error).message)).toMatch(/exa/);
  });

  it('a whole-run deadline skips engines after it is used up and caps the next engine budget', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown, init: RequestInit) => {
        calls.push(String(url));
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () =>
              // 稍晚一点才拒绝：让剩余预算确定归零，后一个引擎被确定性跳过。
              setTimeout(
                () => reject(new DOMException('The operation was aborted.', 'AbortError')),
                25,
              ),
            { once: true },
          );
        });
      }),
    );
    const startedAt = Date.now();
    const error = await runSearch({
      query: 'q',
      config: {
        aggregate: { mode: 'chain', engineOrder: ['exa', 'firecrawl'] },
        engines: {
          exa: { apiKey: 'exa-key' },
          firecrawl: {},
          keenable: { enabled: false },
          anysearch: { enabled: false },
          youcom: { enabled: false },
          'antigravity-cli': { enabled: false },
          tavily: { enabled: false },
        },
      },
      env: BARE_ENV,
      timeoutMs: 20_000,
      deadlineMs: 120,
    }).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('exa');
    const attempts = (error as { attempts?: EngineAttempt[] }).attempts ?? [];
    const exa = attempts.find((attempt) => attempt.engine === 'exa');
    const firecrawl = attempts.find((attempt) => attempt.engine === 'firecrawl');
    expect(exa).toMatchObject({ ok: false });
    expect(exa?.error).toMatch(/timed out/i);
    expect(firecrawl).toMatchObject({ ok: false, durationSeconds: null });
    expect(firecrawl?.error).toMatch(/deadline of 120 ms was used up/i);
  });

  it('chain quota cooldown records, clears on success, and can be switched off (cross-platform)', async () => {
    const p = path.join(tempDir('modsearch-chain-cooldown-'), 'state.json');
    const now = new Date('2026-08-06T00:00:00.000Z');
    const controller = buildCooldownController({}, { now, statePath: p });
    const config: ModsearchConfig = { engines: { exa: { apiKey: 'exa-key' } } };
    const quotaResponse = () =>
      new Response(JSON.stringify({ error: 'out of credits', reason: 'credits' }), {
        status: 402,
        headers: { 'content-type': 'application/json' },
      });
    vi.stubGlobal('fetch', vi.fn(async () => quotaResponse()));
    await expect(
      runSearch({
        query: 'q',
        engine: 'exa',
        config,
        env: BARE_ENV,
        timeoutMs: 20_000,
        cooldown: controller,
      }),
    ).rejects.toThrow(/Every engine|exa/i);
    expect(
      Object.keys(loadCooldownState(p).engineCooldowns).some((key) => key.startsWith('exa')),
    ).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    const ok = await runSearch({
      query: 'q',
      engine: 'exa',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: controller,
    });
    expect(ok.results[0].status).toBe('ok');
    expect(
      Object.keys(loadCooldownState(p).engineCooldowns).some((key) => key.startsWith('exa')),
    ).toBe(false);

    const offPath = path.join(tempDir('modsearch-chain-cooldown-off-'), 'state.json');
    vi.stubGlobal('fetch', vi.fn(async () => quotaResponse()));
    await expect(
      runSearch({
        query: 'q',
        engine: 'exa',
        config: { ...config, cooldown: 'off' },
        env: BARE_ENV,
        timeoutMs: 20_000,
        cooldown: undefined,
      }),
    ).rejects.toThrow();
    expect(fs.existsSync(offPath)).toBe(false);
  });

  it('routing facts cannot be spoofed by an in-process engine', async () => {
    const exa = findEngine('exa') as Required<SearchEngine>;
    vi.spyOn(exa, 'execute').mockResolvedValue({
      result: {
        summary: 's',
        items: [],
        uncertainty: [],
        source: 'x',
        engine: 'spoofed',
        model: 'spoof-model',
        durationSeconds: 999,
      },
      meta: { conversationId: null, durationSeconds: 0, usage: null },
    } as never);
    const result = await runSearch({
      query: 'q',
      engine: 'exa',
      config: { engines: { exa: { apiKey: 'exa-key' } } },
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    expect(result.results[0].source).toBe('web');
    expect(result.results[0].engine).toBe('exa');
    expect(result.results[0].model).not.toBe('spoof-model');
    expect(result.results[0].durationSeconds).toBeLessThan(100);
  });
});

describe('fused attempts, spend and routing warnings (cross-platform)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    cleanupTempDirs();
  });

  const now = new Date('2026-08-06T00:00:00.000Z');

  function fusedFetch() {
    return vi.fn(async (url: unknown) => {
      if (String(url).includes('firecrawl')) {
        return new Response(JSON.stringify({ error: 'out of credits', reason: 'credits' }), {
          status: 402,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
          costDollars: { total: 0.007 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
  }

  function disabledOthers(): ModsearchConfig['engines'] {
    return {
      keenable: { enabled: false },
      anysearch: { enabled: false },
      youcom: { enabled: false },
      'antigravity-cli': { enabled: false },
      tavily: { enabled: false },
    };
  }

  it('reports fused attempts, spend and routing warnings consistently', async () => {
    const p = path.join(tempDir('modsearch-fused-contract-'), 'state.json');
    const controller = buildCooldownController({}, { now, statePath: p });
    vi.stubGlobal('fetch', fusedFetch());
    const config: ModsearchConfig = {
      engine: 'exa-typo',
      aggregate: { mode: 'rrf' },
      engines: { ...disabledOthers(), exa: { apiKey: 'exa-key' }, firecrawl: {} },
    };
    const result = await runSearch({
      query: 'q',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: controller,
    });
    const entry = result.results[0];
    expect(entry.status).toBe('degraded');
    expect(entry.engine).toBe('exa');
    const attempts = entry.attempts as EngineAttempt[];
    expect(attempts).toHaveLength(2);
    const ok = attempts.find((attempt) => attempt.engine === 'exa');
    expect(ok).toMatchObject({ engine: 'exa', ok: true, cost: 0.007 });
    expect(ok?.credits).toBeUndefined();
    expect(typeof ok?.durationSeconds).toBe('number');
    expect(ok?.keyIndex).toBeUndefined();
    const failed = attempts.find((attempt) => attempt.engine === 'firecrawl');
    expect(failed).toMatchObject({ engine: 'firecrawl', ok: false });
    expect(failed?.error).toMatch(/credits|out of credits/i);
    expect(failed?.cost).toBeUndefined();
    expect(failed?.credits).toBeUndefined();
    expect(typeof failed?.durationSeconds).toBe('number');
    expect(JSON.stringify(entry)).toContain('0.007');
    const warnings = (entry.warnings as string[]).join(' ');
    expect(warnings).toMatch(/firecrawl/);
    expect(warnings).toMatch(/cooling until/);
    expect(warnings).toMatch(/Unknown engine "exa-typo"/);
    expect(entry.uncertainty).toEqual([]);
  }, 30_000);

  it('tags fused multi-key attempts with the original key index they actually used', async () => {
    const p = path.join(tempDir('modsearch-fused-contract-keys-'), 'state.json');
    recordQuotaCooldown(
      emptyCooldownState(),
      'firecrawl',
      new Error('out of credits'),
      now,
      p,
      undefined,
      0,
    );
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown, init?: RequestInit) => {
        calls.push(String(url));
        if (String(url).includes('firecrawl')) {
          return new Response(JSON.stringify({ reason: 'credits' }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
            costDollars: { total: 0.003 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const config: ModsearchConfig = {
      aggregate: { mode: 'rrf' },
      engines: {
        ...disabledOthers(),
        exa: { apiKey: 'exa-key' },
        firecrawl: { apiKey: 'key-0,key-1' },
      },
    };
    const result = await runSearch({
      query: 'q',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
      cooldown: buildCooldownController({}, { now, statePath: p }),
    });
    const entry = result.results[0];
    expect(entry.uncertainty).toEqual([]);
    const attempts = entry.attempts as EngineAttempt[];
    const failed = attempts.find((attempt) => attempt.engine === 'firecrawl');
    const ok = attempts.find((attempt) => attempt.engine === 'exa');
    expect(failed).toMatchObject({ engine: 'firecrawl', ok: false, keyIndex: 1 });
    expect(failed?.error).toMatch(/credits/i);
    expect(ok).toMatchObject({ engine: 'exa', ok: true, cost: 0.003 });
    expect(ok?.keyIndex).toBeUndefined();
    // 实际参与尝试的只有 exa 与 firecrawl 各一次。
    expect(calls).toHaveLength(2);
  }, 30_000);

  it('rrf failure text from anysearch never carries the API key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: unknown) => {
        if (String(url).includes('anysearch')) {
          return new Response('abcd1234<html>x-api-key header</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'A', url: 'https://a.example.com/p', highlights: ['h'] }],
            costDollars: { total: 0.007 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const config: ModsearchConfig = {
      aggregate: { mode: 'rrf' },
      engines: {
        ...disabledOthers(),
        exa: { apiKey: 'exa-key' },
        firecrawl: { enabled: false },
        anysearch: { apiKey: 'abcd1234' },
      },
    };
    const result = await runSearch({
      query: 'evidence query',
      config,
      env: BARE_ENV,
      timeoutMs: 20_000,
    });
    const text = JSON.stringify(result.results[0]);
    expect(text).toContain('not valid JSON');
    expect(text).not.toContain('abcd1234');
  }, 30_000);
});
