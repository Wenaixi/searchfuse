import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isApiKeyFailure } from '../util/apiKeys.ts';
import { resolveEngine } from './index.ts';
import { executeKeenableSearch } from './keenable.ts';

// 域名预检要查 DNS：与 firecrawl.test.ts 同一桩法。默认解析到公网地址，
// 只有显式声明的用例解析到私有段。
const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Mock the global fetch with a JSON response, capturing the request. */
function mockFetchJson(body: unknown, init: { status?: number; text?: string } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const status = init.status ?? 200;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, requestInit: RequestInit) => {
      calls.push({ url, init: requestInit });
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: status === 200 ? 'OK' : 'Error',
        text: async () => init.text ?? JSON.stringify(body),
      } as unknown as Response;
    }),
  );
  return calls;
}

function search(settings: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  return executeKeenableSearch({
    mode: 'search',
    query: 'node 24 lts',
    timeoutMs: 1000,
    settings,
    ...extra,
  });
}

describe('keenable provider', () => {
  it('is a search engine that needs no setup', () => {
    const engine = resolveEngine('keenable');
    expect(engine.name).toBe('keenable');
    expect(engine.roles).toEqual(['search', 'fetch']);
    expect(engine.isAvailable({}, {}, 'search')).toBe(true);
    expect(engine.execute).toBeTypeOf('function');
  });


  it('calls the keyless endpoint with the app identifier when no key is set', async () => {
    const calls = mockFetchJson({ results: [] });
    await search({}, { maxResults: 5 });
    expect(calls[0].url).toBe('https://api.keenable.ai/v1/search/public');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-keenable-title']).toBe('searchfuse');
    expect(headers['x-api-key']).toBeUndefined();
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      query: 'node 24 lts',
      max_results: 5,
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('calls the keyed endpoint with only the first configured key', async () => {
    const calls = mockFetchJson({ results: [] });
    await search({ apiKey: 'keen_one, keen_two' });
    expect(calls[0].url).toBe('https://api.keenable.ai/v1/search');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('keen_one');
    expect(headers['x-keenable-title']).toBeUndefined();
  });

  it('posts to a configured baseURL', async () => {
    const calls = mockFetchJson({ results: [] });
    await search({ baseURL: 'https://gateway.example/keen/' });
    expect(calls[0].url).toBe('https://gateway.example/keen/v1/search/public');
  });

  it('defaults to 10 results and caps at the API ceiling of 50', async () => {
    const calls = mockFetchJson({ results: [] });
    await search();
    await search({}, { maxResults: 200 });
    expect(JSON.parse(calls[0].init.body as string).max_results).toBe(10);
    expect(JSON.parse(calls[1].init.body as string).max_results).toBe(50);
  });

  it('maps results into the search contract with a mechanical summary', async () => {
    mockFetchJson({
      query: 'node 24 lts',
      mode: 'pro',
      results: [
        {
          title: 'Node.js 24 LTS',
          url: 'https://releaserun.com/versions/nodejs/24',
          description: '',
          snippet: 'Node.js 24 entered LTS in October 2025.',
          published_at: '2025-05-06T00:00:00Z',
          acquired_at: '2026-07-15T01:02:21Z',
        },
        {
          title: 'Release notes',
          url: 'https://docs.example/notes',
          description: 'Short summary',
        },
      ],
    });
    const output = await search();
    const result = output.result as {
      summary: string;
      items: Array<Record<string, unknown>>;
      uncertainty: string[];
      warnings: string[];
    };
    expect(result.items).toEqual([
      {
        title: 'Node.js 24 LTS',
        url: 'https://releaserun.com/versions/nodejs/24',
        snippet: 'Node.js 24 entered LTS in October 2025.',
        source: 'releaserun.com',
        published_at: '2025-05-06T00:00:00Z',
      },
      {
        title: 'Release notes',
        url: 'https://docs.example/notes',
        snippet: 'Short summary',
        source: 'docs.example',
      },
    ]);
    expect(result.summary).toMatch(/Keenable returned 2 ranked result/);
    expect(result.uncertainty).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/mechanical/);
    expect(output.meta.usage).toEqual({ resultCount: 2, mode: 'pro' });
  });

  it('reports an empty result set as uncertainty', async () => {
    mockFetchJson({ results: [] });
    const result = (await search()).result as { summary: string; uncertainty: string[] };
    expect(result.summary).toBe('');
    expect(result.uncertainty).toEqual(['No results found for this query.']);
  });

  it('explains a spent keyless pool without blaming a key', async () => {
    mockFetchJson({}, { status: 429, text: '{"error":"Too Many Requests"}' });
    const error = await search().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/keyless pool.*config set keenable\.apiKey/s);
  });

  it('treats 401 with a key as a key problem with a config-set fix', async () => {
    mockFetchJson({}, { status: 401, text: '{"error":"Invalid API key"}' });
    const error = await search({ apiKey: 'keen_bad' }).catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/rejected the API key \(401\).*config set keenable/);
  });

  it('reads 402 as the spent monthly allowance', async () => {
    mockFetchJson({}, { status: 402, text: '{"error":"No credits available"}' });
    const error = await search({ apiKey: 'keen_ok' }).catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/out of credits \(HTTP 402\)/);
  });

  it('redacts every configured key from an echoed error body', async () => {
    mockFetchJson({}, { status: 403, text: 'key keen_one and keen_two are revoked' });
    const error = await search({ apiKey: 'keen_one,keen_two' }).catch((caught: unknown) => caught);
    const message = (error as Error).message;
    expect(message).not.toContain('keen_one');
    expect(message).not.toContain('keen_two');
  });

  it('redacts a key echoed by a 200 non-JSON body before throwing', async () => {
    const key = 'abcd1234';
    // V8 只引用正文前 10 个字符：密钥放在开头，旧实现才真的会泄出它。
    mockFetchJson({}, { text: `${key}<html>x-api-key header</html>` });
    const error = await search({ apiKey: key }).catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/not valid JSON/);
    expect((error as Error).message).not.toContain(key);
  });

  it('keeps a server error retryable rather than a key failure', async () => {
    mockFetchJson({}, { status: 500, text: '{"error":"Internal server error"}' });
    const error = await search({ apiKey: 'keen_ok' }).catch((caught: unknown) => caught);
    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/keenable returned 500/);
  });
});

describe('keenable 抓页', () => {
  const page = 'https://example.com/article';
  const engine = resolveEngine('keenable');

  /** 抓一页的常用参数；允许覆盖任意字段。 */
  function options(overrides: Record<string, unknown> = {}) {
    return { settings: {}, timeoutMs: 30_000, ...overrides };
  }

  /** 造型化抓页响应：一条结果，content 是 markdown。 */
  function fetchBody(entry: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return { results: [entry], ...extra };
  }

  it('声明 fetch 角色并暴露 fetch 实现', () => {
    expect(engine.roles).toEqual(['search', 'fetch']);
    expect(engine.fetch).toBeTypeOf('function');
    expect(engine.fetchRequirement).toMatch(/keyless|key/i);
  });

  it('无 key 时走 /v1/fetch/public，带上应用标识头', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: '正文', truncated: false }));

    await engine.fetch!(page, options());

    expect(calls[0].url).toBe('https://api.keenable.ai/v1/fetch/public');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-keenable-title']).toBe('searchfuse');
    expect(headers['x-api-key']).toBeUndefined();
    expect(JSON.parse(calls[0].init.body as string).urls).toEqual([page]);
  });

  it('有 key 时走 /v1/fetch，只发第一把 key', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: '正文', truncated: false }));

    await engine.fetch!(page, options({ settings: { apiKey: 'keen_one, keen_two' } }));

    expect(calls[0].url).toBe('https://api.keenable.ai/v1/fetch');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('keen_one');
    expect(headers['x-keenable-title']).toBeUndefined();
  });

  it('抓页的 200 非 JSON 正文也先脱敏再抛', async () => {
    const key = 'wxyz9876';
    mockFetchJson({}, { text: `${key}<html>x-api-key header</html>` });
    const error = await engine
      .fetch!(page, options({ settings: { apiKey: key } }))
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/not valid JSON/);
    expect((error as Error).message).not.toContain(key);
  });

  it('200 时把 markdown 正文映射成 text 结果，保留最终 URL 与截断标记', async () => {
    mockFetchJson(
      fetchBody(
        { url: 'https://example.com/final', content: '# 标题\n\n正文内容', truncated: true },
        { total_chars: 90 },
      ),
    );

    const out = await engine.fetch!(page, options());

    expect(out.statusCode).toBe(200);
    // Keenable 返回 markdown，不是原始 HTML。
    expect(out.kind).toBe('text');
    expect(out.content).toContain('正文内容');
    expect(out.url).toBe('https://example.com/final');
    expect(out.truncated).toBe(true);
  });

  it('逐页失败不是整次失败：结果条目里的 error 映射成非 2xx 结果', async () => {
    mockFetchJson(fetchBody({ url: page, error: { status: 404, code: 'page_not_found' } }));

    const out = await engine.fetch!(page, options());

    // 宿主语义：非 2xx 是结果不是错误。
    expect(out.statusCode).toBe(404);
    expect(out.content).toBe('');
    expect(out.url).toBe(page);
  });

  it('402 配额不足抛 ApiKeyFailureError，让多密钥轮询换 key', async () => {
    mockFetchJson({}, { status: 402, text: '{"error":"insufficient_credits"}' });

    const error = await engine
      .fetch!(page, options({ settings: { apiKey: 'keen_ok' } }))
      .catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(true);
    expect((error as Error).message).toMatch(/credits|quota|payment/i);
  });

  it('429 限流在带 key 时同样抛 ApiKeyFailureError', async () => {
    mockFetchJson({}, { status: 429, text: '{"error":"fetch_rate_limited"}' });

    const error = await engine
      .fetch!(page, options({ settings: { apiKey: 'keen_ok' } }))
      .catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(true);
  });

  it('5xx 是普通错误，不伪装成密钥问题', async () => {
    mockFetchJson({}, { status: 500, text: '{"error":"fetcher_unavailable"}' });

    const error = await engine.fetch!(page, options()).catch((caught: unknown) => caught);

    expect(isApiKeyFailure(error)).toBe(false);
    expect((error as Error).message).toMatch(/keenable returned 500/);
  });

  it('私有网段且未放行时不发请求，直接抛错', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: 'never sent', truncated: false }));

    const error = await engine
      .fetch!('http://10.0.0.5/internal', options({ allowPrivateNetwork: false }))
      .catch((caught: unknown) => caught);

    // Keenable 自己也会拒私有地址，但我们连发都不发，免得泄露内网地址。
    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/private|私有|reserved/i);
  });

  it('allowPrivateNetwork 打开也绝不放行：私有网段永不发给云端', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: 'never sent', truncated: false }));

    const error = await engine
      .fetch!('http://10.0.0.5/internal', options({ allowPrivateNetwork: true }))
      .catch((caught: unknown) => caught);

    // 这个开关只影响本地抓取器；内网地址发给云端只有泄露，没有收益。
    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/private|私有|reserved/i);
  });

  it('尾点元数据主机名不会发给云端', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: 'never sent', truncated: false }));

    const error = await engine
      .fetch!('http://metadata.google.internal./', options({ allowPrivateNetwork: true }))
      .catch((caught: unknown) => caught);

    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/受限|元数据|metadata|私有|blocked|拒绝/i);
  });

  it('域名解析到私有段时不发请求：只在内网解析的主机名也不交给云端', async () => {
    const calls = mockFetchJson(fetchBody({ url: page, content: 'never sent', truncated: false }));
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
    expect((error as Error).message).toMatch(/keenable cancelled\./);
    expect((error as Error).message).not.toMatch(/timed out/);
  });
});
