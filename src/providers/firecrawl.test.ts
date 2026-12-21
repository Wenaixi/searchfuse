import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSearch } from '../search.ts';
import { BARE_ENV } from '../testing/helpers.ts';
import { isApiKeyFailure } from '../util/apiKeys.ts';
import { executeFirecrawl } from './firecrawl.ts';
import { resolveEngine } from './index.ts';

// Mock DNS so the fake-ip case (a public-looking host that resolves to a
// reserved IP) is testable offline. Literal-IP targets never reach it.
const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));

beforeEach(() => {
  lookupMock.mockReset();
  // Default: an incidental lookup resolves to a public IP. Only the tests that
  // opt in resolve to a reserved one.
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  // stubGlobal 改的是全局 fetch，restoreAllMocks 不还原它；
  // 不显式解除会让后续测试继承一个坏的 fetch。
  vi.unstubAllGlobals();
});

/** Mock the global fetch with a JSON response, capturing each request. */
function mockFetchJson(body: unknown, init: { ok?: boolean; status?: number; text?: string } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, requestInit: RequestInit) => {
    calls.push({ url, init: requestInit });
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      statusText: 'OK',
      json: async () => body,
      text: async () => init.text ?? JSON.stringify(body),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

describe('firecrawl provider registration', () => {
  it('resolves by name and serves search', () => {
    const engine = resolveEngine('firecrawl');
    expect(engine.name).toBe('firecrawl');
    expect(engine.roles).toEqual(['search', 'fetch']);
    expect(engine.execute).toBeTypeOf('function');
    expect(engine.buildInvocation).toBeUndefined();
    expect(engine.isAvailable({}, {}, 'search')).toBe(true);
  });
});

describe('firecrawl search path', () => {
  it('searches keyless, sending no authorization header without a key', async () => {
    const calls = mockFetchJson({ success: true, data: { web: [] } });
    await executeFirecrawl({ mode: 'search', query: 'anything', timeoutMs: 1000, settings: {} });
    expect(calls).toHaveLength(1);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
  });

  it('sends the Bearer key when one is configured', async () => {
    const calls = mockFetchJson({ success: true, data: { web: [] } });
    await executeFirecrawl({
      mode: 'search',
      query: 'anything',
      timeoutMs: 1000,
      settings: { apiKey: 'fc-test' },
    });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer fc-test');
  });

  it('posts to the v2 search endpoint with a Bearer key and the search body', async () => {
    const calls = mockFetchJson({ success: true, data: { web: [] }, creditsUsed: 2 });
    await executeFirecrawl({
      mode: 'search',
      query: 'v2 contract',
      maxResults: 10,
      timeoutMs: 30000,
      settings: { apiKey: 'fc-test' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.firecrawl.dev/v2/search');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer fc-test');
    const sent = JSON.parse(calls[0].init.body as string);
    expect(sent.query).toBe('v2 contract');
    expect(sent.limit).toBe(10);
    expect(sent.sources).toEqual(['web']);
    expect(sent.timeout).toBeGreaterThan(0);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('posts both roles to a configured baseURL, trailing slash folded', async () => {
    const searchCalls = mockFetchJson({ success: true, data: { web: [] } });
    await executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 30000,
      settings: { baseURL: 'https://gw.example.com/fc/' },
    });
    expect(searchCalls[0].url).toBe('https://gw.example.com/fc/v2/search');
  });

  it('maps web results into the search contract with description as snippet', async () => {
    mockFetchJson({
      success: true,
      data: {
        web: [
          { title: 'A', description: 'desc a', url: 'https://a.example.com/p' },
          { title: 'B', description: 'desc b', url: 'not a url' },
        ],
      },
      creditsUsed: 2,
    });
    const parsed = await executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 30000,
      settings: { apiKey: 'fc-test' },
    });
    const result = parsed.result as {
      summary: string;
      items: Array<Record<string, unknown>>;
      uncertainty: string[];
      warnings: string[];
    };
    expect(result.items).toEqual([
      { title: 'A', url: 'https://a.example.com/p', snippet: 'desc a', source: 'a.example.com' },
      { title: 'B', url: 'not a url', snippet: 'desc b', source: undefined },
    ]);
    expect(result.warnings.join(' ')).toMatch(/read items|without.*summary|no.*synthes/i);
    expect(result.uncertainty).toEqual([]);
  });

  it('reports an empty search result set as uncertainty', async () => {
    mockFetchJson({ success: true, data: { web: [] } });
    const parsed = await executeFirecrawl({
      mode: 'search',
      query: 'nothing',
      timeoutMs: 30000,
      settings: { apiKey: 'fc-test' },
    });
    const result = parsed.result as { items: unknown[]; uncertainty: string[] };
    expect(result.items).toEqual([]);
    expect(result.uncertainty.join(' ')).toMatch(/No results/i);
  });

  it('aborts the underlying request on timeout and reports it', async () => {
    let sawAbort = false;
    const fn = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            sawAbort = true;
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', fn);
    await expect(
      executeFirecrawl({
        mode: 'search',
        query: 'q',
        timeoutMs: 20,
        settings: { apiKey: 'fc-test' },
      }),
    ).rejects.toThrow(/firecrawl timed out after 20 ms/);
    expect(sawAbort).toBe(true);
  });

  it('keeps the timeout armed while the response body streams', async () => {
    // Headers arrive at once, then the body never finishes: only an abort that
    // is still armed after the headers can end the read.
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
      json: () => new Promise(() => {}),
    }));

    await expect(
      executeFirecrawl({
        mode: 'search',
        query: 'q',
        timeoutMs: 20,
        settings: { apiKey: 'fc-test' },
      }),
    ).rejects.toThrow(/firecrawl timed out after 20 ms/);
  });
});

describe('firecrawl error classification', () => {
  it('uses only the first configured key and redacts every configured key from errors', async () => {
    const first = 'alpha-plain-secret';
    const second = 'bravo-plain-secret';
    const calls = mockFetchJson(
      { error: 'unauthorized' },
      {
        ok: false,
        status: 401,
        text: `${first} was rejected, then ${second} was echoed`,
      },
    );
    let error: Error | undefined;
    try {
      await executeFirecrawl({
        mode: 'search',
        query: 'q',
        timeoutMs: 30_000,
        settings: { apiKey: `${first}, ${second}` },
      });
    } catch (caught) {
      error = caught as Error;
    }

    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${first}`);
    expect(error?.message).not.toContain(first);
    expect(error?.message).not.toContain(second);
  });

  it('recognizes a 402 or credits-exhausted response as a quota error', async () => {
    mockFetchJson(
      { error: 'Payment Required: insufficient credits' },
      { ok: false, status: 402, text: 'insufficient credits' },
    );
    await expect(
      executeFirecrawl({
        mode: 'search',
        query: 'q',
        timeoutMs: 30000,
        settings: { apiKey: 'fc-test' },
      }),
    ).rejects.toThrow(/credit|quota|payment/i);
  });

  it('treats 401 as a key problem with a config-set fix', async () => {
    mockFetchJson({ error: 'unauthorized' }, { ok: false, status: 401, text: 'unauthorized' });
    await expect(
      executeFirecrawl({
        mode: 'search',
        query: 'q',
        timeoutMs: 30000,
        settings: { apiKey: 'bad' },
      }),
    ).rejects.toThrow(/config set firecrawl\.apiKey/);
  });

  it('redacts a key echoed by a 200 non-JSON body before throwing', async () => {
    const key = 'abcd1234';
    // V8 只引用正文前 10 个字符：密钥放在开头，旧实现才真的会泄出它。
    mockFetchJson({}, { text: `${key}<html>authorization header</html>` });
    const error = await executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 30_000,
      settings: { apiKey: key },
    }).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/not valid JSON/);
    expect((error as Error).message).not.toContain(key);
  });

  it('explains a keyless 401 without claiming an API key was rejected', async () => {
    mockFetchJson({ error: 'unauthorized' }, { ok: false, status: 401, text: 'unauthorized' });
    const request = executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 30000,
      settings: {},
    });
    await expect(request).rejects.toThrow(/keyless request/);
    await expect(request).rejects.not.toThrow(/rejected the API key/);
  });

  it('says plainly when Firecrawl refuses keyless access from a proxy or VPN exit', async () => {
    const body =
      '{"success":false,"error":"Unfortunately, your IP address looks like a VPN or proxy, so Firecrawl can\'t be used without an API key from here."}';
    mockFetchJson({}, { ok: false, status: 403, text: body });
    const request = executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 30000,
      settings: {},
    });
    await expect(request).rejects.toThrow(
      /firecrawl does not allow keyless use from a proxy or VPN exit IP\. Set a free key: searchfuse config set firecrawl\.apiKey <key>, or use keenable or youcom\./,
    );
  });
});

describe('timeout clamping', () => {
  it('clamps the requested timeout to the documented 1000-300000 ms contract', async () => {
    const calls = mockFetchJson({ success: true, data: { web: [] } });
    await executeFirecrawl({
      mode: 'search',
      query: 'q',
      timeoutMs: 200,
      settings: { apiKey: 'fc-test' },
    });
    const sent = JSON.parse(calls[0].init.body as string);
    expect(sent.timeout).toBe(1000);
  });

  it('does not raise the local cancel budget to the request-body floor when fetching', async () => {
    // 请求体 timeout 受 Firecrawl 契约约束（最低 1000），但本地中止必须按真实
    // 剩余预算走，否则抓页链的最后一个引擎会越过整条链的截止时间。
    const engine = resolveEngine('firecrawl');
    const startedAt = Date.now();
    let abortedAt = 0;
    let sent: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sent = JSON.parse(init.body as string);
        await new Promise<never>((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => {
              abortedAt = Date.now();
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            },
            { once: true },
          );
        });
      }),
    );

    const error = await engine
      .fetch!('https://example.com/article', { settings: {}, timeoutMs: 50 })
      .catch((caught: unknown) => caught);

    expect((error as Error).message).toMatch(/timed out/);
    expect(sent?.timeout).toBe(1000);
    // 旧实现把本地信号也抬到 1000ms。
    expect(abortedAt - startedAt).toBeLessThan(800);
  });
});

describe('firecrawl 抓页', () => {
  const page = 'https://example.com/article';
  const engine = resolveEngine('firecrawl');

  /** 抓一页的常用参数；允许覆盖任意字段。 */
  function options(overrides: Record<string, unknown> = {}) {
    return { settings: {}, timeoutMs: 30_000, ...overrides };
  }

  it('声明 fetch 角色并暴露 fetch 实现', () => {
    expect(engine.roles).toEqual(['search', 'fetch']);
    expect(engine.fetch).toBeTypeOf('function');
    expect(engine.fetchRequirement).toMatch(/keyless|key/i);
  });

  it('200 时把云端 markdown 映射成 text 结果', async () => {
    const calls = mockFetchJson({
      success: true,
      data: {
        markdown: '# 标题\n\n正文内容',
        metadata: { statusCode: 200, sourceURL: 'https://example.com/final' },
      },
    });

    const out = await engine.fetch!(page, options());

    expect(calls[0].url).toBe('https://api.firecrawl.dev/v2/scrape');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body as string).url).toBe(page);
    expect(out.statusCode).toBe(200);
    // Firecrawl 抓回来的是 markdown，不是原始 HTML。
    expect(out.kind).toBe('text');
    expect(out.content).toContain('正文内容');
    expect(out.url).toBe('https://example.com/final');
    expect(out.truncated).toBe(false);
  });

  it('402 配额耗尽抛 ApiKeyFailureError，让多密钥轮询换 key', async () => {
    mockFetchJson({}, { ok: false, status: 402, text: 'insufficient credits' });

    const error = await engine.fetch!(page, options()).catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/credits|quota|payment/i);
  });

  it('429 限流在带 key 时同样抛 ApiKeyFailureError', async () => {
    mockFetchJson({}, { ok: false, status: 429, text: 'rate limited' });

    const error = await engine
      .fetch!(page, options({ settings: { apiKey: 'fc-test' } }))
      .catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(true);
  });

  it('5xx 是普通错误，不伪装成密钥问题', async () => {
    mockFetchJson({}, { ok: false, status: 503, text: 'upstream down' });

    const error = await engine.fetch!(page, options()).catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/firecrawl returned 503/);
  });

  it('私有网段且未放行时不发请求，直接抛错', async () => {
    const calls = mockFetchJson({ success: true, data: { markdown: 'never sent' } });

    const error = await engine
      .fetch!('http://127.0.0.1:8080/internal', options({ allowPrivateNetwork: false }))
      .catch((caught: unknown) => caught);

    // 云端爬虫够不到内网，发出去既无意义又泄露内网地址。
    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/private|私有|reserved/i);
  });

  it('allowPrivateNetwork 打开也绝不放行：私有网段永不发给云端', async () => {
    const calls = mockFetchJson({ success: true, data: { markdown: 'never sent' } });

    const error = await engine
      .fetch!('http://127.0.0.1:8080/internal', options({ allowPrivateNetwork: true }))
      .catch((caught: unknown) => caught);

    // 这个开关只影响本地抓取器；内网地址发给云端只有泄露，没有收益。
    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/private|私有|reserved/i);
  });

  it('尾点元数据主机名不会发给云端', async () => {
    const calls = mockFetchJson({ success: true, data: { markdown: 'never sent' } });

    const error = await engine
      .fetch!('http://metadata.google.internal./', options({ allowPrivateNetwork: true }))
      .catch((caught: unknown) => caught);

    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/受限|元数据|metadata|私有|blocked|拒绝/i);
  });

  it('域名解析到私有段时不发请求：只在内网解析的主机名也不交给云端', async () => {
    const calls = mockFetchJson({ success: true, data: { markdown: 'never sent' } });
    lookupMock.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);

    const error = await engine
      .fetch!('https://wiki.corp.example/article', options())
      .catch((caught: unknown) => caught);

    expect(calls).toHaveLength(0);
    expect((error as Error).message).toMatch(/私有|private|reserved/i);
  });

  it('响应 options.signal 的取消', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) => {
        // 真实 fetch 对已中止的信号立即拒绝；桩必须复现这一点：DNS 预检
        // 在请求之前还有一次 await，abort 可能恰好落在那段里。
        if (init.signal?.aborted) {
          return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
        }
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        });
      },
    );

    const controller = new AbortController();
    const pending = engine.fetch!(page, options({ signal: controller.signal }));
    controller.abort();

    const error = await pending.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect((error as Error).message).toMatch(/firecrawl cancelled\./);
    expect((error as Error).message).not.toMatch(/timed out/);
  });
});
