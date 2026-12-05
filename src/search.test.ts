import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModsearchConfig } from './config.ts';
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
    // 冷却、期限。融合是新的默认，不钉住的话同一份断言会在「引擎可用」的
    // Linux 机器上跑到融合路径，然后因为措辞与 attempts 为空而失败——测的
    // 却不是它想测的东西。extra 里显式给了 aggregate 就以 extra 为准。
    aggregate: { mode: 'chain' },
    // searxng 的内嵌实例默认开着（config.ts 里 `searxng?.embedded !== false`），
    // 会真的拉起一个约 22 MiB 的服务器：单次启动 8 秒起、超时 60 秒，还会
    // 抢在钉住的引擎前面被选中。这些用例要的是「构造出来的那条链」，
    // 不是随包实例，所以统一关掉。
    searxng: { embedded: false },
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
    // searxng 显式关掉。它的 embedded 开关默认是 true（见 config.ts 里
    // `searxng?.embedded !== false`），而这条用例本来就在测「裸机上没人
    // 装东西」，不该顺带拉起那个约 22 MiB 的内嵌实例：实测它会把这个用例
    // 从几十毫秒拖到 8 秒，并且它的 health 轮询最长跑 60 秒——测试结束后
    // 仍在后台发请求，串进后面用例的 fetch 计数，让 deadline 那条断言
    // （fetchCalls 应为 0）在跑整个文件时 10 次里失败 7 次。
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline unit test');
    });
    try {
      await expect(
        runSearch({
          query: 'anything',
          config: { searxng: { embedded: false } },
          env: BARE_ENV,
          timeoutMs: 5_000,
        }),
        // The fused path reports a total failure in its own words and does
        // not hand the run back to the chain, because the chain would query
        // the same engines again for the same failure and spend the quota
        // twice. Its message names each source and its reason, same as the
        // chain's did.
      ).rejects.toThrow(/Every engine failed or was skipped/);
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
        searxng: { enabled: false },
        'antigravity-cli': { enabled: false },
      },
    };
    await expect(
      runSearch({ query: 'q', config, env: BARE_ENV, timeoutMs: 20_000, cooldown: controller }),
    ).rejects.toThrow(/Every engine|failed/);
    vi.unstubAllGlobals();
    // 融合路径现在按 keyIndex 0 记录（见 recordFusedCooldowns 的注释），
    // 所以键是 `firecrawl::key:0` 而不是引擎级的 `firecrawl`。后者只作为
    // 旧 state.json 的兼容回退保留。
    const recorded = loadCooldownState(p).engineCooldowns['firecrawl::key:0'];
    expect(recorded).toBeDefined();
    expect(recorded.until).toBeTruthy();
  }, 30_000);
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
