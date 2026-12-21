// 抓页链的契约测试。全部用桩引擎，不碰真实网络：注册表用 vi.mock 换掉，
// 这样既能构造「只有 search 角色」的桩，也能精确断言哪个引擎的 fetch 被调过。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfigFile, setConfigValue } from './config.ts';
import { hasFetchEngine, runFetchChain } from './fetchChain.ts';
import { assertFetchTarget } from './fetchTarget.ts';
import type { EngineFetchOutput, SearchEngine } from './providers/index.ts';
import { cleanupTempDirs, tempConfigPath } from './testing/helpers.ts';
import { ApiKeyFailureError } from './util/apiKeys.ts';

/**
 * 与桩注册表共享的可变状态。vi.mock 的工厂会被提升到 import 之前，
 * 所以它必须来自 vi.hoisted，不能在工厂里引用普通顶层变量。
 */
const stub = vi.hoisted(() => ({
  engines: new Map<string, unknown>(),
  /** 每次真正发生的抓取调用，按顺序记录引擎名。 */
  calls: [] as string[],
}));

vi.mock('./providers/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/index.ts')>();
  return {
    ...actual,
    // 只换查找：ROLE_PREFERENCE 等其余导出保持真实，链路顺序才是真的。
    findEngine: (name: string): SearchEngine | undefined =>
      stub.engines.get(name.trim().toLowerCase()) as SearchEngine | undefined,
  };
});

const PAGE_URL = 'https://example.test/page';

function page(content: string, url = PAGE_URL): EngineFetchOutput {
  return { url, statusCode: 200, kind: 'html', content, truncated: false };
}

/** 注册一个抓页桩引擎；overrides 里给的 fetch 就是这次要观察的行为。 */
function registerStub(name: string, overrides: Partial<SearchEngine> = {}): SearchEngine {
  const engine: SearchEngine = {
    name,
    roles: ['fetch'],
    requirement: `stub ${name}`,
    isAvailable: () => true,
    fetch: async () => {
      stub.calls.push(name);
      return page('ok');
    },
    ...overrides,
  };
  stub.engines.set(name, engine);
  return engine;
}

/** 失败桩：记录调用后按给定消息抛错。 */
function failingStub(name: string, message: string, error: Error = new Error(message)) {
  return registerStub(name, {
    fetch: async () => {
      stub.calls.push(name);
      throw error;
    },
  });
}

beforeEach(() => {
  stub.engines.clear();
  stub.calls.length = 0;
});

describe('runFetchChain 的链式回退', () => {
  it('第一个引擎成功即停，不再试第二个', async () => {
    failingStub('keenable', '不该被调用');
    registerStub('firecrawl', {
      fetch: async () => {
        stub.calls.push('firecrawl');
        return page('来自 firecrawl');
      },
    });

    const result = await runFetchChain({}, {}, PAGE_URL, {});

    expect(stub.calls).toEqual(['firecrawl']);
    expect(result.output.content).toBe('来自 firecrawl');
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({ engine: 'firecrawl', ok: true });
  });

  it('第一个失败、第二个成功：attempts 两条且结果来自第二个', async () => {
    failingStub('firecrawl', '云端返回 503');
    registerStub('keenable', {
      fetch: async () => {
        stub.calls.push('keenable');
        return page('来自 keenable', 'https://example.test/final');
      },
    });

    const result = await runFetchChain({}, {}, PAGE_URL, {});

    expect(stub.calls).toEqual(['firecrawl', 'keenable']);
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({
      engine: 'firecrawl',
      ok: false,
      error: '云端返回 503',
    });
    expect(result.attempts[1]).toMatchObject({ engine: 'keenable', ok: true });
    expect(result.output.url).toBe('https://example.test/final');
    expect(result.output.content).toBe('来自 keenable');
  });

  it('全部失败时抛聚合错误，并逐行列明每个引擎的原因', async () => {
    failingStub('firecrawl', 'firecrawl 挂了');
    failingStub('keenable', 'keenable 挂了');
    failingStub('native', 'native 挂了');

    const message = await runFetchChain({}, {}, PAGE_URL, {}).then(
      () => '不该成功',
      (error: Error) => error.message,
    );

    expect(message).toContain('firecrawl 挂了');
    expect(message).toContain('keenable 挂了');
    expect(message).toContain('native 挂了');
    // 逐行的形状：每个失败占一行，而不是挤成一句「全部失败」。
    expect(message.split('\n').length).toBeGreaterThanOrEqual(3);
  });
});

describe('runFetchChain 的多密钥轮询', () => {
  it('配额错误换下一把 key，其它引擎不参与', async () => {
    const usedKeys: string[] = [];
    registerStub('firecrawl', {
      fetch: async (_url, options) => {
        usedKeys.push(String(options.settings.apiKey));
        stub.calls.push('firecrawl');
        if (options.settings.apiKey === 'k1') {
          throw new ApiKeyFailureError('quota exhausted');
        }
        return page('第二把 key 成功');
      },
    });

    const result = await runFetchChain(
      { engines: { firecrawl: { apiKey: 'k1,k2' } } },
      {},
      PAGE_URL,
      {},
    );

    expect(usedKeys).toEqual(['k1', 'k2']);
    expect(stub.calls).toEqual(['firecrawl', 'firecrawl']);
    // 第一次失败的尝试也留在记录里，第二次成功的那条在最后。
    expect(result.attempts).toHaveLength(2);
    expect(result.attempts[0]).toMatchObject({ engine: 'firecrawl', ok: false });
    expect(result.attempts[1]).toMatchObject({ engine: 'firecrawl', ok: true });
    expect(result.output.content).toBe('第二把 key 成功');
  });
});

describe('runFetchChain 的引擎筛选', () => {
  it('只选声明了 fetch 角色的可用引擎，只有 search 的桩从不被调用', async () => {
    registerStub('searchonly', {
      roles: ['search'],
      fetch: async () => {
        stub.calls.push('searchonly');
        return page('不该到这里');
      },
    });
    registerStub('native', {
      fetch: async () => {
        stub.calls.push('native');
        return page('来自 native');
      },
    });

    const result = await runFetchChain(
      { fetchEngines: ['searchonly', 'native'] },
      {},
      PAGE_URL,
      {},
    );

    expect(stub.calls).toEqual(['native']);
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({ engine: 'native', ok: true });
  });

  it('预算耗尽时记为跳过并写进 attempts，不启动引擎', async () => {
    registerStub('native');

    await expect(
      runFetchChain({ fetchEngines: ['native'] }, {}, PAGE_URL, { deadlineMs: 0 }),
    ).rejects.toThrow(/deadline/);

    expect(stub.calls).toEqual([]);
  });

  it('调用方已取消时直接抛出，不试任何引擎', async () => {
    registerStub('native');
    const controller = new AbortController();
    controller.abort();

    await expect(
      runFetchChain({ fetchEngines: ['native'] }, {}, PAGE_URL, { signal: controller.signal }),
    ).rejects.toThrow(/取消/);

    expect(stub.calls).toEqual([]);
  });

  it('非数组 fetchEngines 回落到默认顺序，hasFetchEngine 返回布尔而不抛', () => {
    // 配置文件是手写的：'firecrawl' 这样的字符串曾让 .some/.map 直接抛
    // TypeError，而 hasFetchEngine 正是宿主 available() 的入口。
    registerStub('firecrawl');
    const malformed = { fetchEngines: 'firecrawl' } as unknown as { fetchEngines: string[] };
    expect(() => hasFetchEngine(malformed, {})).not.toThrow();
    expect(hasFetchEngine(malformed, {})).toBe(true);
    // 数组里混入非字符串项时逐个忽略，不整体失效。
    const mixed = { fetchEngines: [42, 'firecrawl'] } as unknown as { fetchEngines: string[] };
    expect(hasFetchEngine(mixed, {})).toBe(true);
  });
});

describe('allowPrivateNetwork 的端到端行为', () => {
  afterEach(() => cleanupTempDirs());

  // 这条测试要走真实的配置写入与读取，而不是手搓一个对象喂进去：
  // 「设置能存进去」和「设置真的改变了抓页行为」是两件事，前者绿了后者
  // 照样可能静默失效（这正是这个开关曾经的病）。
  //
  // 桩引擎的 fetch 内部调用真实的 assertFetchTarget：断言于是落在
  // 「runFetchChain 实际传给引擎的开关」上，而不是测试自己按 seen 重建的
  // policy。如果桩自己决定放不放行，链把开关传错时测试也不会红。
  function guardedStub(seen: Array<boolean | undefined>): void {
    registerStub('native', {
      fetch: async (url, options) => {
        seen.push(options.allowPrivateNetwork);
        assertFetchTarget(url, { allowPrivateNetwork: options.allowPrivateNetwork === true });
        return page('内网页面');
      },
    });
  }

  it('setConfigValue 写入 true 后，传给引擎的开关为 true，内网目标被抓取', async () => {
    const seen: Array<boolean | undefined> = [];
    guardedStub(seen);

    const p = tempConfigPath();
    setConfigValue('allowPrivateNetwork', 'true', p);

    const result = await runFetchChain(loadConfigFile(p), {}, 'http://192.168.1.1/', {});

    expect(seen).toEqual([true]);
    expect(result.output.content).toBe('内网页面');
  });

  it('默认（未设置）时传给引擎的开关为 false，内网目标让整条链失败', async () => {
    const seen: Array<boolean | undefined> = [];
    guardedStub(seen);

    const p = tempConfigPath();
    await expect(
      runFetchChain(loadConfigFile(p), {}, 'http://192.168.1.1/', {}),
    ).rejects.toThrow(/allowPrivateNetwork/);

    expect(seen).toEqual([false]);
  });

  it('显式设为 false 与默认一致，也拒内网目标', async () => {
    const seen: Array<boolean | undefined> = [];
    guardedStub(seen);

    const p = tempConfigPath();
    setConfigValue('allowPrivateNetwork', 'false', p);

    await expect(
      runFetchChain(loadConfigFile(p), {}, 'http://192.168.1.1/', {}),
    ).rejects.toThrow(/allowPrivateNetwork/);

    expect(seen).toEqual([false]);
  });
});
