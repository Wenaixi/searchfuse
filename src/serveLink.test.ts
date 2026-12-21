// 服务定位与唤醒的合一逻辑，只用注入的假传输驱动：不碰真网络、不起真子进程。
//
// 这三段逻辑原先是三宿主各自手写的一份（dsh / omp / claude），语义已经漂移：
// 前两家是两级兜底，claude 因为有 `$.process.run` 而是三级。收成一个 module 后，
// 差别只剩「有没有提供 runKernel」这一个 adapter 事实，不再是一套策略。
import { describe, expect, it } from 'vitest';
import {
  SEARCH_TIMEOUT_MS,
  isAbortLike,
  locateAndRequest,
  pollUntilHealthy,
} from './serveLink.ts';
import type { ServeRequest, ServeTransport } from './serveLink.ts';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const baseReq: ServeRequest = { query: '常驻服务定位', timeoutMs: 20_000 };

/** 记录调用顺序的假传输；每个动作都可以按用例改写行为。 */
function fakeTransport(overrides: Partial<ServeTransport>): { transport: ServeTransport; calls: string[] } {
  const calls: string[] = [];
  const transport: ServeTransport = {
    health: async () => {
      calls.push('health');
      return false;
    },
    request: async () => {
      calls.push('request');
      return undefined;
    },
    wake: async () => {
      calls.push('wake');
      return false;
    },
    ...overrides,
  };
  return { transport, calls };
}

describe('locateAndRequest：定位顺序', () => {
  it('健康时直接走 http，不唤醒', async () => {
    const { transport, calls } = fakeTransport({
      health: async () => {
        calls.push('health');
        return true;
      },
      request: async () => {
        calls.push('request');
        return 'ok';
      },
    });

    expect(await locateAndRequest(transport, baseReq)).toBe('ok');
    expect(calls).toEqual(['health', 'request']);
  });

  it('健康失败 → 唤醒 → 再试 http', async () => {
    const { transport, calls } = fakeTransport({
      request: async () => {
        calls.push('request');
        return 'from-http-after-wake';
      },
      wake: async () => {
        calls.push('wake');
        return true;
      },
    });

    expect(await locateAndRequest(transport, baseReq)).toBe('from-http-after-wake');
    // 健康不通时不盲发业务请求：定位失败就不请求，否则 runtime.json 残留时
    // 会把 token 发给恰好占着那个端口的别的程序。
    expect(calls).toEqual(['health', 'wake', 'request']);
  });

  it('提供了 runKernel 时走三级兜底；未提供时走两级', async () => {
    // 三级：健康不通 → kernel 成功，于是根本不唤醒。
    const kernelCalls: string[] = [];
    const withKernel = fakeTransport({
      runKernel: async () => {
        kernelCalls.push('kernel');
        return 'from-kernel';
      },
    });
    expect(await locateAndRequest(withKernel.transport, baseReq)).toBe('from-kernel');
    expect([...withKernel.calls, ...kernelCalls]).toEqual(['health', 'kernel']);

    // 两级：没有 kernel 可走，唤醒之后再试 http。
    const withoutKernel = fakeTransport({
      request: async () => {
        withoutKernel.calls.push('request');
        return 'from-http-after-wake';
      },
      wake: async () => {
        withoutKernel.calls.push('wake');
        return true;
      },
    });
    expect(await locateAndRequest(withoutKernel.transport, baseReq)).toBe('from-http-after-wake');
    expect(withoutKernel.calls).toEqual(['health', 'wake', 'request']);
  });

  it('kernel 也失败时才唤醒，唤醒后的 http 仍能答上', async () => {
    const { transport, calls } = fakeTransport({
      request: async () => {
        calls.push('request');
        return 'after-kernel-wake';
      },
      wake: async () => {
        calls.push('wake');
        return true;
      },
      runKernel: async () => {
        calls.push('kernel');
        return undefined;
      },
    });

    expect(await locateAndRequest(transport, baseReq)).toBe('after-kernel-wake');
    expect(calls).toEqual(['health', 'kernel', 'wake', 'request']);
  });

  it('全部失败时返回 undefined，不虚构结果', async () => {
    const { transport } = fakeTransport({});
    expect(await locateAndRequest(transport, baseReq)).toBeUndefined();
  });
});

describe('locateAndRequest：取消', () => {
  it('取消是用户意图，不是故障：signal 已中止时立刻抛，且不触发 wake', async () => {
    const controller = new AbortController();
    controller.abort();
    const { transport, calls } = fakeTransport({});

    await expect(locateAndRequest(transport, baseReq, controller.signal)).rejects.toThrow(/取消|cancel/i);
    // 一次探测与一次唤醒都不该发生：那会把用户取消变成一次基础设施排查。
    expect(calls).toEqual([]);
  });

  it('等待之后必须复检：探测期间被取消就不能再唤醒', async () => {
    // 这条是可失败检验的落点。把复检从「每次等待之后」移到「只在开头」，
    // 它就检测不到探测期间的取消，于是照样去唤醒 —— 用例立刻变红。
    const controller = new AbortController();
    const { transport, calls } = fakeTransport({
      health: async () => {
        calls.push('health');
        controller.abort();
        return false;
      },
      wake: async () => {
        calls.push('wake');
        return false;
      },
    });

    await expect(locateAndRequest(transport, baseReq, controller.signal)).rejects.toThrow(/取消|cancel/i);
    expect(calls).toEqual(['health']);
  });

  it('唤醒期间的取消同样在返回后立刻上抛，不再重试 http', async () => {
    const controller = new AbortController();
    const { transport, calls } = fakeTransport({
      request: async () => {
        calls.push('request');
        return '不该走到这里';
      },
      wake: async () => {
        calls.push('wake');
        controller.abort();
        return true;
      },
    });

    await expect(locateAndRequest(transport, baseReq, controller.signal)).rejects.toThrow(/取消|cancel/i);
    // 唤醒之后那一次 request 不该发生：取消已经把整轮结束了。
    expect(calls).toEqual(['health', 'wake']);
  });
});

describe('pollUntilHealthy：轮询与取消', () => {
  /** 数一次探测次数，并允许用例在每次探测后插手（例如中途取消）。 */
  function countingHealth(
    answer: (index: number) => boolean,
    after?: (index: number) => void,
  ): { health: () => Promise<boolean>; count: () => number } {
    let calls = 0;
    return {
      count: () => calls,
      health: async () => {
        const index = calls++;
        after?.(index);
        return answer(index);
      },
    };
  }

  it('立刻健康：只探测一次就返回 true，不额外等待', async () => {
    const probe = countingHealth(() => true);
    // 记录实现排出的计时器，而不是量墙上时钟：45ms 的上界在高负载下
    // 即使实现正确也会被事件循环抢占而假红。立刻健康时应当一个计时器都不排。
    const scheduled: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const forward = realSetTimeout as unknown as (...args: unknown[]) => unknown;
    globalThis.setTimeout = ((callback: () => void, ms?: number, ...args: unknown[]) => {
      scheduled.push(ms ?? 0);
      return forward(callback, ms, ...args);
    }) as typeof globalThis.setTimeout;
    try {
      expect(await pollUntilHealthy(probe.health, { deadlineMs: 300, intervalMs: 50 })).toBe(true);
      expect(probe.count()).toBe(1);
      // 若实现先睡再探，这里会看到 50ms 的计时器。
      expect(scheduled).toEqual([]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('deadlineMs 为 0 时恰好探测一次，不返回零探测的 false', async () => {
    // claude 侧把等待交给宿主的 process.run({timeoutMs})，返回时预算已用光，
    // 所以它传 deadlineMs: 0 —— 语义是「先探这最后一次再收手」。
    //
    // 这条契约不能只靠注释：若将来有人把循环改成「先判 deadline 再探」，
    // claude 会静默退化成零探测，健康检查永远不被执行、服务明明活着也判失败。
    const healthy = countingHealth(() => true);
    expect(await pollUntilHealthy(healthy.health, { deadlineMs: 0 })).toBe(true);
    expect(healthy.count()).toBe(1);

    const unhealthy = countingHealth(() => false);
    expect(await pollUntilHealthy(unhealthy.health, { deadlineMs: 0 })).toBe(false);
    expect(unhealthy.count()).toBe(1);
  });

  it('始终不健康：到 deadlineMs 返回 false，而不是等到天荒地老', async () => {
    const probe = countingHealth(() => false);
    const startedAt = Date.now();
    expect(await pollUntilHealthy(probe.health, { deadlineMs: 300, intervalMs: 50 })).toBe(false);
    expect(probe.count()).toBeGreaterThan(1);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(280);
    // 时间预算必须被尊重：不能因为探测很快就把轮询拖长。
    expect(Date.now() - startedAt).toBeLessThan(1200);
  });

  it('进入时 signal 已中止：立刻抛 AbortError，一次探测都不做', async () => {
    const controller = new AbortController();
    controller.abort();
    const probe = countingHealth(() => true);

    const outcome = pollUntilHealthy(probe.health, { deadlineMs: 300, signal: controller.signal });
    await expect(outcome).rejects.toMatchObject({ name: 'AbortError' });
    expect(probe.count()).toBe(0);
  });

  it('轮询中途取消：抛 AbortError 且探测次数立刻停止增长', async () => {
    // 这条是整轮修复的落点：omp 曾经在取消后空转到 15 秒、dsh 空转到 20 秒。
    //
    // 取消特意安排在**等待期间**发生（而不是探测内部），因为那才是空窗的形状：
    // 实现若只在入口与探测后看 signal、却不在每次等待之后复检，取消就只能在
    // 下一次探测时才被发现——dsh 那 20 秒正是这么来的。这里间隔取 150ms、
    // 取消在第 30ms 触发，留下足够宽的判据，不依赖调度精度。
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const probe = countingHealth(() => false);

    await expect(
      pollUntilHealthy(probe.health, { deadlineMs: 400, intervalMs: 150, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const atThrow = probe.count();
    // 只有进入时那一次探测：等待期间的取消拦住了后续每一轮。
    expect(atThrow).toBe(1);
    // 再等几个周期间隔，确认轮询真的停了，而不是「抛之前刚好数完一次」。
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(probe.count()).toBe(atThrow);
  });

  it('rejects with AbortError when the signal aborts inside health and health resolves true', async () => {
    const controller = new AbortController();
    const probe = countingHealth(() => {
      controller.abort();
      return true;
    });
    await expect(
      pollUntilHealthy(probe.health, {
        deadlineMs: 1000,
        intervalMs: 50,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // 已经发生的那次探测无法撤回，但返回前必须复检取消。
    expect(probe.count()).toBe(1);
  });
});

describe('isAbortLike', () => {
  it('isAbortLike 对 AbortError 与 signal.aborted 都判真', () => {
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    expect(isAbortLike(abortError)).toBe(true);

    const controller = new AbortController();
    controller.abort();
    expect(isAbortLike(new Error('connect ECONNREFUSED'), controller.signal)).toBe(true);
  });

  it('宿主没 abort 时，超时不算取消（那是真故障）', () => {
    const timeoutError = new Error('t');
    timeoutError.name = 'TimeoutError';
    const controller = new AbortController();
    expect(isAbortLike(timeoutError, controller.signal)).toBe(false);
  });
});

describe('SEARCH_TIMEOUT_MS', () => {
  it('是三家共用的单一来源：240 秒', () => {
    expect(SEARCH_TIMEOUT_MS).toBe(240_000);
  });
});

describe('claude 侧的源码副本', () => {
  it('与 src/serveLink.ts 逐字一致，否则副本会悄悄腐化', () => {
    // claude 的 mod 沙箱禁止动态 import（实测报「a dynamic import(); a hooks
    // module imports its own files with an import declaration」），所以它拿到
    // 的是同目录的一份源码副本。副本必须与单一来源逐字相同——这里就是那条
    // 看守。改了 src/serveLink.ts 而忘了同步副本，这一条立刻红。
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const source = fs.readFileSync(path.join(root, 'src', 'serveLink.ts'), 'utf-8');
    const copy = fs.readFileSync(path.join(root, 'claude', 'hooks', 'serveLink.ts'), 'utf-8');
    expect(copy).toBe(source);
  });
});
