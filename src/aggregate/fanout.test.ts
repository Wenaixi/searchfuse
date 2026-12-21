import { describe, expect, it } from 'vitest';
import { fanout } from './fanout.ts';

interface Box {
  summary: string;
  items: Array<{ title: string; url: string; snippet: string }>;
}
const box = (summary: string, urls: string[]): Box => ({
  summary,
  items: urls.map((url, i) => ({ title: `t${i}`, url, snippet: `s${i}` })),
});

function target(name: string, impl: () => Promise<unknown>, options: { delayMs?: number } = {}) {
  return {
    engine: {
      name,
      execute: async () => {
        if (options.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        return { result: await impl() };
      },
    } as never,
    settings: {} as never,
  };
}

const request = { mode: 'search' as const, query: 'q', timeoutMs: 5_000 } as never;

describe('fanout', () => {
  it('runs every target and returns all their lists', async () => {
    const { outputs, failures } = await fanout(
      [
        target('a', async () => box('a', ['https://a.example/1'])),
        target('b', async () => box('b', ['https://b.example/1'])),
      ],
      request,
      5_000,
      new AbortController().signal,
    );
    expect(outputs.map((o) => o.engine)).toEqual(['a', 'b']);
    expect(failures).toEqual([]);
  });

  it('returns what succeeded when one target fails', async () => {
    // Partial success is the contract: one broken engine must not cost the
    // user every other source's answer.
    const { outputs, failures } = await fanout(
      [
        target('a', async () => box('a', ['https://a.example/1'])),
        target('b', async () => {
          throw new Error('tavily: 401 invalid key');
        }),
        target('c', async () => box('c', ['https://c.example/1'])),
      ],
      request,
      5_000,
      new AbortController().signal,
    );
    expect(outputs.map((o) => o.engine)).toEqual(['a', 'c']);
    expect(failures).toEqual(['b: tavily: 401 invalid key']);
  });

  it('redacts credential shapes from the failure text it reports', async () => {
    // failures 会进模型上下文与聚合结果：引擎回显的 Bearer 形态必须被抹掉。
    // 这里没有「已知密钥」可拆，靠的是 redactSecrets 的形状规则。
    const token = 'abcdefghijklmnopqrstuvwxyz';
    const { failures } = await fanout(
      [
        target('a', async () => box('a', ['https://a.example/1'])),
        target('b', async () => {
          throw new Error(`upstream said: Bearer ${token}`);
        }),
      ],
      request,
      5_000,
      new AbortController().signal,
    );
    expect(failures.join()).not.toContain(token);
    expect(failures.join()).toContain('[redacted]');
  });

  it('hands the original rejection reason back, not just the formatted line', async () => {
    // 冷却记录要拿 Error 对象本身：`classifyQuota` 看的是 `"reason":"credits"`
    // 与 `retry_after_seconds`。只给格式化字符串的话，融合路径就没法判额度失败，
    // 于是 `state.json` 永远是空的、被额度耗尽的引擎每跑一次都被重新撞一遍。
    const quotaError = new Error('firecrawl returned 429 "reason":"credits" "retry_after_seconds":60');
    const { outcomes } = await fanout(
      [
        target('a', async () => box('a', ['https://a.example/1'])),
        target('b', async () => {
          throw quotaError;
        }),
      ],
      request,
      5_000,
      new AbortController().signal,
    );
    const failed = outcomes.find((o) => o.engine === 'b');
    expect(failed?.ok).toBe(false);
    // 必须是同一个 Error 实例，而不是重新拼出来的字符串。
    expect(failed?.reason).toBe(quotaError);
    expect(outcomes.find((o) => o.engine === 'a')?.ok).toBe(true);
  });

  it('reports which sources were skipped rather than calling them failures', async () => {
    // A source held out of the run by the caller is not a failure: the caller
    // decides why, and the wording has to be able to say so.
    const { outputs, skipped } = await fanout(
      [target('a', async () => box('a', ['https://a.example/1']))],
      request,
      5_000,
      new AbortController().signal,
      { skipped: ['tavily: 处于冷却期，本次未参与'] },
    );
    expect(outputs).toHaveLength(1);
    expect(skipped).toEqual(['tavily: 处于冷却期，本次未参与']);
  });

  it('stops waiting at the total deadline and records the stragglers', async () => {
    const { outputs, failures } = await fanout(
      [
        target('fast', async () => box('fast', ['https://f.example/1'])),
        target('slow', async () => box('slow', []), { delayMs: 400 }),
      ],
      request,
      50,
      new AbortController().signal,
    );
    expect(outputs.map((o) => o.engine)).toEqual(['fast']);
    expect(failures.join()).toMatch(/slow:.*timed out|slow:.*abort/i);
  });

  it('blames the deadline for a timeout, not the caller', async () => {
    // 这两种情形在用户眼里完全不同：超时是「等太久了」，取消是「我自己停的」。
    // 归因错了会让人以为自己打断了运行。实现里靠 `deadline.aborted` 与
    // `cancelSignal.aborted` 的先后区分，而以前只有后者一份信息可用，
    // 于是预算耗尽也被报成取消。
    //
    // 每场都配一个能立刻成功的引擎：只要有一个成功，失败就进 failures 而不是
    // 让整轮抛错——抛错时消息格式不同，测不到这里要测的措辞。
    const quick = () => target('quick', async () => box('quick', ['https://q.example/1']));
    const stalled = (name: string) =>
      target(name, async () => box(name, []), { delayMs: 400 });

    const timedOut = await fanout([quick(), stalled('stalled')], request, 50, undefined);
    expect(timedOut.failures.join()).toMatch(/stalled: timed out after 50 ms/);
    expect(timedOut.failures.join()).not.toMatch(/cancelled/);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const cancelled = await fanout(
      [quick(), stalled('stalled2')],
      request,
      5_000,
      controller.signal,
    );
    expect(cancelled.failures.join()).toMatch(/stalled2:.*cancelled/);
    expect(cancelled.failures.join()).not.toMatch(/timed out/);
  });

  it('throws only when every source failed, carrying each failure', async () => {
    await expect(
      fanout(
        [
          target('a', async () => {
            throw new Error('boom a');
          }),
          target('b', async () => {
            throw new Error('boom b');
          }),
        ],
        request,
        5_000,
        new AbortController().signal,
      ),
    ).rejects.toThrow(/a: boom a[\s\S]*b: boom b|b: boom b[\s\S]*a: boom a/);
  });

  it('throws when there was nothing to run', async () => {
    await expect(fanout([], request, 5_000, new AbortController().signal)).rejects.toThrow(
      /no engine|no source/i,
    );
  });

  it('lets the run model win over the engine own model, and falls back to it', async () => {
    // 融合路径只传整轮参数；每个引擎 settings 里的 model 不能被丢掉。
    const seen: Array<string | undefined> = [];
    const capture = (name: string) =>
      ({
        engine: {
          name,
          execute: async (req: { model?: string }) => {
            seen.push(req.model);
            return { result: box(name, []) };
          },
        } as never,
        settings: { model: 'engine-model' } as never,
      }) as never;

    await fanout([capture('a')], request, 5_000, new AbortController().signal);
    await fanout(
      [capture('b')],
      { mode: 'search', query: 'q', model: 'run-model', timeoutMs: 5_000 } as never,
      5_000,
      new AbortController().signal,
    );

    expect(seen).toEqual(['engine-model', 'run-model']);
  });

  it('passes the caller’s abort signal through to each engine', async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const capturing = (name: string) =>
      ({
        engine: {
          name,
          execute: async (req: { signal?: AbortSignal }) => {
            seen.push(req.signal);
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { result: box(name, []) };
          },
        } as never,
        settings: {} as never,
      }) as never;
    const run = fanout([capturing('a'), capturing('b')], request, 5_000, controller.signal);
    controller.abort();
    await expect(run).rejects.toThrow(/cancel|abort/i);
    // Each engine got a signal, whether the caller's own or a linked one.
    // Partial delivery is not success: one round covers every target.
    expect(seen).toHaveLength(2);
    for (const signal of seen) {
      expect(signal?.aborted).toBe(true);
    }
  });

  it('keeps per-engine duration, usage and safe error text in outcomes', async () => {
    const usage = { costDollars: 0.007, resultCount: 1 };
    const token = 'abcdefghijklmnopqrstuvwxyz';
    const good = {
      engine: {
        name: 'good',
        execute: async () => ({
          result: box('good', ['https://a.example/1']),
          meta: { usage, durationSeconds: 0.01, conversationId: null },
        }),
      } as never,
      settings: {} as never,
    };
    const bad = target('bad', async () => {
      throw new Error(`boom Bearer ${token}`);
    });
    const result = await fanout([good, bad], request, 5_000, undefined);
    const success = result.outcomes.find((outcome) => outcome.engine === 'good');
    expect(success?.ok).toBe(true);
    expect(typeof success?.durationSeconds).toBe('number');
    expect(success?.usage).toEqual(usage);
    const failed = result.outcomes.find((outcome) => outcome.engine === 'bad');
    expect(failed?.ok).toBe(false);
    expect(typeof failed?.durationSeconds).toBe('number');
    expect(typeof failed?.error).toBe('string');
    expect(failed?.error).not.toContain(token);
    expect(failed?.error).toContain('[redacted]');
    expect(result.failures[0]).toMatch(/^bad: /);

    const quick = target('quick', async () => box('quick', ['https://q.example/1']));
    const slow = target('slow', async () => box('slow', []), { delayMs: 300 });
    const timed = await fanout([quick, slow], request, 30, undefined);
    const stopped = timed.outcomes.find((outcome) => outcome.engine === 'slow');
    expect(stopped?.ok).toBe(false);
    expect(typeof stopped?.durationSeconds).toBe('number');
    expect(stopped?.error).toMatch(/timed out|abort/i);
  });

  it('measures each engine when it settles, not after the slowest one', async () => {
    // 旧实现等 Promise.all 结算后才给每个引擎取 Date.now()：快引擎被记成
    // 慢引擎（或截止时间）的耗时。两个受控延迟把差别放大到可断言。
    const quick = target('quick', async () => box('quick', []), { delayMs: 30 });
    const slow = target('slow', async () => box('slow', []), { delayMs: 400 });
    const result = await fanout([quick, slow], request, 5_000, undefined);
    const quickOutcome = result.outcomes.find((outcome) => outcome.engine === 'quick');
    const slowOutcome = result.outcomes.find((outcome) => outcome.engine === 'slow');
    expect(quickOutcome?.ok).toBe(true);
    expect(slowOutcome?.ok).toBe(true);
    const quickSeconds = quickOutcome?.durationSeconds;
    const slowSeconds = slowOutcome?.durationSeconds;
    expect(typeof quickSeconds).toBe('number');
    expect(typeof slowSeconds).toBe('number');
    expect(quickSeconds!).toBeLessThan(slowSeconds! / 2);
  });
});
