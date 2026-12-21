// 声明式 HTTP 引擎骨架的契约测试。这里只用一个人造的 fake spec：
// 被测的是骨架自己的流程（取 key、发请求、分类错误、脱敏、拼 summary），
// 不是某家 API 的响应形状——那些留给各引擎自己的测试。
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineSettings } from '../config.ts';
import { ApiKeyFailureError } from '../util/apiKeys.ts';
import type { EngineOutput, EngineRequest, SearchEngine } from './index.ts';
import { createHttpEngine, type HttpEngineSpec } from './http-engine.ts';

afterEach(() => {
  vi.restoreAllMocks();
  // stubGlobal 改的是全局 fetch，restoreAllMocks 也不会还原它；不显式解除
  // 会让后面跑到的测试继承一个假响应，症状是它们读到错的 body。
  vi.unstubAllGlobals();
});

/** 与 exa.test.ts 同款打桩：把全局 fetch 换成返回固定 JSON 的桩，并记录请求。 */
function mockFetchJson(
  body: unknown,
  init: { ok?: boolean; status?: number; text?: string } = {},
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, requestInit: RequestInit) => {
    calls.push({ url, init: requestInit });
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      statusText: 'OK',
      // 真实 Response 一定有 headers；有上限的正文读取会先看 content-length。
      headers: new Headers(),
      json: async () => body,
      text: async () => init.text ?? JSON.stringify(body),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

/** 一个人造的声明式引擎，骨架必须能把它跑成标准 SearchEngine。 */
function fakeSpec(overrides: Partial<HttpEngineSpec> = {}): HttpEngineSpec {
  return {
    name: 'fake',
    requirement: 'set a fake key',
    base: 'https://fake.example',
    path: '/search',
    method: 'POST',
    envKey: 'FAKE_API_KEY',
    auth: (key) => ({ 'x-api-key': key }),
    body: (req) => ({ query: req.query, limit: req.maxResults }),
    mapResponse: (data) => {
      const results = (data as { results?: Array<Record<string, string>> }).results;
      if (!Array.isArray(results)) {
        return [];
      }
      return results.map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.snippet ?? '',
      }));
    },
    classify: (status) =>
      status === 402 ? 'quota' : status === 401 ? 'auth' : status >= 500 ? 'transient' : 'hard',
    ...overrides,
  };
}

function searchRequest(
  settings: EngineSettings,
  extra: Partial<EngineRequest> = {},
): EngineRequest {
  return { mode: 'search', query: 'q', timeoutMs: 1000, settings, ...extra };
}

async function run(engine: SearchEngine, request: EngineRequest): Promise<EngineOutput> {
  if (!engine.execute) {
    throw new Error('the engine under test has no execute');
  }
  return engine.execute(request);
}

describe('createHttpEngine', () => {
  it('returns an object with the standard SearchEngine shape', () => {
    const engine = createHttpEngine(fakeSpec());
    expect(engine.name).toBe('fake');
    expect(engine.roles).toEqual(['search']);
    expect(engine.requirement).toBe('set a fake key');
    expect(engine.isAvailable).toBeTypeOf('function');
    expect(engine.execute).toBeTypeOf('function');
    // 进程内引擎不走子进程入口。
    expect(engine.buildInvocation).toBeUndefined();
  });

  it('is available from the settings key or the env key, but not without one', () => {
    const engine = createHttpEngine(fakeSpec());
    expect(engine.isAvailable({ apiKey: 'alpha' }, {}, 'search')).toBe(true);
    expect(engine.isAvailable({}, { FAKE_API_KEY: 'bravo' }, 'search')).toBe(true);
    expect(engine.isAvailable({}, {}, 'search')).toBe(false);
    // 空白与逗号都按「没有 key」处理，与 splitApiKeys 的口径一致。
    expect(engine.isAvailable({ apiKey: ' , ' }, { FAKE_API_KEY: '' }, 'search')).toBe(false);
  });

  it('posts to the resolved endpoint with the auth header and the JSON body', async () => {
    const calls = mockFetchJson({ results: [] });
    await run(createHttpEngine(fakeSpec()), {
      ...searchRequest({ apiKey: 'fake-test', baseURL: 'https://gw.example/fake/' }),
      maxResults: 5,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://gw.example/fake/search');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('fake-test');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ query: 'q', limit: 5 });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends the body as query parameters for a GET engine', async () => {
    const calls = mockFetchJson({ results: [] });
    await run(createHttpEngine(fakeSpec({ method: 'GET' })), searchRequest({ apiKey: 'fake-test' }));

    const url = new URL(calls[0].url);
    expect(url.origin + url.pathname).toBe('https://fake.example/search');
    expect(url.searchParams.get('query')).toBe('q');
    expect(url.searchParams.get('limit')).toBeNull();
    expect(calls[0].init.method).toBe('GET');
    expect(calls[0].init.body).toBeUndefined();
  });

  it('maps a 200 response into standard search items', async () => {
    mockFetchJson({
      results: [
        { title: 'A', url: 'https://a.example/page', snippet: 'sa' },
        { title: 'B', url: 'https://b.example/page', snippet: 'sb' },
      ],
    });
    const parsed = await run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: 'fake-test' }));
    const result = parsed.result as {
      summary: string;
      items: Array<Record<string, unknown>>;
      uncertainty: string[];
      warnings: string[];
    };

    expect(result.items).toEqual([
      { title: 'A', url: 'https://a.example/page', snippet: 'sa' },
      { title: 'B', url: 'https://b.example/page', snippet: 'sb' },
    ]);
    // 默认前缀是「NAME returned」，与现有七个 provider 的机械摘要同形。
    expect(result.summary).toContain('fake returned 2 ranked result(s)');
    expect(result.summary).toContain('"q"');
    expect(result.uncertainty).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/read items/i);
    expect(parsed.meta).toMatchObject({
      conversationId: null,
      usage: { resultCount: 2 },
    });
    expect(parsed.meta.durationSeconds).toBeTypeOf('number');
  });

  it('reports an empty result set as uncertainty', async () => {
    mockFetchJson({ results: [] });
    const parsed = await run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: 'fake-test' }));
    const result = parsed.result as { items: unknown[]; uncertainty: string[] };
    expect(result.items).toEqual([]);
    expect(result.uncertainty).toEqual(['No results found for this query.']);
  });

  it('honours a custom summaryPrefix', async () => {
    mockFetchJson({ results: [{ title: 'A', url: 'https://a.example/', snippet: 's' }] });
    const parsed = await run(
      createHttpEngine(fakeSpec({ summaryPrefix: 'FakeSearch ranked' })),
      searchRequest({ apiKey: 'fake-test' }),
    );
    const result = parsed.result as { summary: string };
    expect(result.summary).toContain('FakeSearch ranked 1 ranked result(s)');
  });

  it('uses only the first configured key, leaving rotation to the orchestrator', async () => {
    const calls = mockFetchJson({ results: [] });
    await run(
      createHttpEngine(fakeSpec()),
      searchRequest({ apiKey: 'alpha-key, bravo-key' }),
    );
    expect((calls[0].init.headers as Record<string, string>)['x-api-key']).toBe('alpha-key');
  });

  it('throws ApiKeyFailureError when the key is rejected with 401', async () => {
    mockFetchJson({ error: 'invalid api key' }, { ok: false, status: 401, text: 'invalid api key' });
    await expect(
      run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: 'bad-key' })),
    ).rejects.toBeInstanceOf(ApiKeyFailureError);
  });

  it('throws ApiKeyFailureError when the account is out of quota with 402', async () => {
    mockFetchJson(
      { error: 'payment required' },
      { ok: false, status: 402, text: 'payment required: credits exhausted' },
    );
    const caught = await run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: 'good-key' }))
      .then(() => null)
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(ApiKeyFailureError);
    expect((caught as Error).message).toMatch(/quota|402/i);
  });

  it('throws a plain Error when the upstream fails with 500', async () => {
    mockFetchJson({ error: 'boom' }, { ok: false, status: 500, text: 'internal error' });
    const caught = await run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: 'good-key' }))
      .then(() => null)
      .catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    // 服务器故障不是密钥问题：不能包成 ApiKeyFailureError，否则冷却层会
    // 把一次 5xx 记成一把该被轮换的 key。
    expect(caught).not.toBeInstanceOf(ApiKeyFailureError);
    expect((caught as Error).message).toContain('500');
  });

  it('throws before any request when no key is configured, naming the requirement', async () => {
    const calls = mockFetchJson({ results: [] });
    await expect(
      run(createHttpEngine(fakeSpec()), searchRequest({})),
    ).rejects.toThrow(/set a fake key/);
    expect(calls).toHaveLength(0);
  });

  it('redacts every configured key from response text quoted into the error', async () => {
    const first = 'alpha-plain-secret';
    const second = 'bravo-plain-secret';
    mockFetchJson({ error: 'invalid key' }, {
      ok: false,
      status: 401,
      text: `${first} was rejected, then ${second} was echoed`,
    });

    let error: Error | undefined;
    try {
      await run(
        createHttpEngine(fakeSpec()),
        searchRequest({ apiKey: `${first}, ${second}` }),
      );
    } catch (caught) {
      error = caught as Error;
    }

    expect(error).toBeInstanceOf(ApiKeyFailureError);
    expect(error?.message).not.toContain(first);
    expect(error?.message).not.toContain(second);
    expect(error?.message).toContain('[redacted]');
  });

  it('redacts secrets echoed by a 200 response that is not JSON', async () => {
    // Node 的 JSON.parse 错误会整段引用正文；上游在 200 里回显密钥片段时，
    // 那份引用会一路进入 attempts、模型上下文和 500 响应。
    const key = 'alpha-plain-secret';
    mockFetchJson({}, { text: `upstream saw ${key} and returned garbage` });

    let error: Error | undefined;
    try {
      await run(createHttpEngine(fakeSpec()), searchRequest({ apiKey: key }));
    } catch (caught) {
      error = caught as Error;
    }

    expect(error).toBeInstanceOf(Error);
    // 断言我们自己的前缀，而不是 /not valid JSON/：Node 原生解析错误也含
    // 那几个词，只匹配它的话，裸 JSON.parse 也能让这条绿着。
    expect(error?.message).toMatch(/^The fake provider returned a response that is not valid JSON:/);
    expect(error?.message).not.toContain(key);
  });
});
