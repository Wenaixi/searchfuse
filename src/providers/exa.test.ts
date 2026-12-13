import { afterEach, describe, expect, it, vi } from 'vitest';
import { isApiKeyFailure } from '../util/apiKeys.ts';
import { executeExaSearch } from './exa.ts';
import { resolveEngine } from './index.ts';

afterEach(() => {
  vi.restoreAllMocks();
  // stubGlobal 改的是全局 fetch，restoreAllMocks 不会还原它；不显式解除
  // 会让后面跑到的测试继承一个「永不返回 body」的 fetch，症状是它们
  // 卡在超时或读到 undefined 的 init。
  vi.unstubAllGlobals();
});

/** Mock the global fetch with a JSON response, capturing the request. */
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

describe('exa provider', () => {
  it('resolves by name and exposes execute instead of buildInvocation', () => {
    const engine = resolveEngine('exa');
    expect(engine.name).toBe('exa');
    expect(engine.roles).toEqual(['search']);
    expect(engine.execute).toBeTypeOf('function');
    expect(engine.buildInvocation).toBeUndefined();
  });


  it('requires an API key', async () => {
    await expect(
      executeExaSearch({ mode: 'search', query: 'anything', timeoutMs: 1000, settings: {} }),
    ).rejects.toThrow(/EXA_API_KEY|config set exa\.apiKey/);
  });

  it('posts to the REST endpoint with an x-api-key header and the search body', async () => {
    const calls = mockFetchJson({ results: [] });
    await executeExaSearch({
      mode: 'search',
      query: 'v3 contract',
      maxResults: 5,
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test' },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.exa.ai/search');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('exa-test');
    expect(headers.authorization).toBeUndefined();
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      query: 'v3 contract',
      numResults: 5,
      contents: { highlights: true },
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('posts to a configured baseURL, trailing slash folded', async () => {
    const calls = mockFetchJson({ results: [] });
    await executeExaSearch({
      mode: 'search',
      query: 'q',
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test', baseURL: 'https://gw.example.com/exa/' },
    });
    expect(calls[0].url).toBe('https://gw.example.com/exa/search');
  });

  it('maps exa results into the search contract with a mechanical summary', async () => {
    mockFetchJson({
      results: [
        {
          title: 'A',
          url: 'https://a.example.com/page',
          publishedDate: '2026-01-02',
          author: 'someone',
          highlights: ['highlight a', 'second'],
        },
        // no highlights, no date: snippet falls back to empty, no published_at key
        { title: 'B', url: 'not a url' },
      ],
      costDollars: { total: 0.007 },
    });

    const parsed = await executeExaSearch({
      mode: 'search',
      query: 'contract',
      maxResults: 2,
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test' },
    });

    const result = parsed.result as {
      summary: string;
      items: Array<Record<string, unknown>>;
      uncertainty: string[];
      warnings: string[];
    };
    expect(result.items).toEqual([
      {
        title: 'A',
        url: 'https://a.example.com/page',
        snippet: 'highlight a',
        source: 'a.example.com',
        published_at: '2026-01-02',
      },
      { title: 'B', url: 'not a url', snippet: '', source: undefined },
    ]);
    // Exa does not synthesize: the summary is mechanical and a warning says so.
    expect(result.summary).toMatch(/contract/);
    expect(result.warnings.join(' ')).toMatch(/read items|without.*summary|no.*synthes/i);
    expect(result.uncertainty).toEqual([]);
    // No fabricated relevance score.
    expect(JSON.stringify(result)).not.toContain('relevance');
    // The cost is diagnostic, surfaced in meta.
    expect(parsed.meta.usage).toMatchObject({ resultCount: 2 });
  });

  it('reports an empty result set as uncertainty', async () => {
    mockFetchJson({ results: [] });
    const parsed = await executeExaSearch({
      mode: 'search',
      query: 'nothing here',
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test' },
    });
    const result = parsed.result as { items: unknown[]; uncertainty: string[] };
    expect(result.items).toEqual([]);
    expect(result.uncertainty.join(' ')).toMatch(/No results/i);
  });

  it('defaults numResults to 10 when --max-results is not given', async () => {
    const calls = mockFetchJson({ results: [] });
    await executeExaSearch({
      mode: 'search',
      query: 'q',
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test' },
    });
    expect(JSON.parse(calls[0].init.body as string).numResults).toBe(10);
  });

  it('treats 401/403 as a key problem with a config-set fix, not a quota error', async () => {
    mockFetchJson(
      { error: 'invalid api key' },
      { ok: false, status: 401, text: 'invalid api key' },
    );
    await expect(
      executeExaSearch({
        mode: 'search',
        query: 'q',
        timeoutMs: 1000,
        settings: { apiKey: 'bad' },
      }),
    ).rejects.toThrow(/config set exa\.apiKey/);
  });

  it('uses only the first configured key and redacts every configured key from errors', async () => {
    const first = 'alpha-plain-secret';
    const second = 'bravo-plain-secret';
    const calls = mockFetchJson(
      { error: 'invalid key' },
      {
        ok: false,
        status: 401,
        text: `${first} was rejected, then ${second} was echoed`,
      },
    );
    let error: Error | undefined;
    try {
      await executeExaSearch({
        mode: 'search',
        query: 'q',
        timeoutMs: 1000,
        settings: { apiKey: `${first}, ${second}` },
      });
    } catch (caught) {
      error = caught as Error;
    }

    expect((calls[0].init.headers as Record<string, string>)['x-api-key']).toBe(first);
    expect(error?.message).not.toContain(first);
    expect(error?.message).not.toContain(second);
  });

  it('recognizes a balance-exhausted response as a quota error', async () => {
    mockFetchJson(
      { error: 'insufficient balance' },
      { ok: false, status: 402, text: 'insufficient balance, please add credits' },
    );
    await expect(
      executeExaSearch({
        mode: 'search',
        query: 'q',
        timeoutMs: 1000,
        settings: { apiKey: 'exa-test' },
      }),
    ).rejects.toThrow(/credit|balance|quota/i);
  });

  it('classifies a bare 402 as a key failure even when the body names no quota word', async () => {
    // 正文刻意不含 balance/credit/quota，配额类别只能由 402 这个状态码决定。
    // 把 classify 里的 402 分支改成 'hard'，这条会立刻变红；只断言文案的
    // 旧用例做不到这一点，文案里总能找到「credit」而继续通过。
    mockFetchJson({ detail: 'payment required' }, { ok: false, status: 402, text: 'payment required' });
    const caught = await executeExaSearch({
      mode: 'search',
      query: 'q',
      timeoutMs: 1000,
      settings: { apiKey: 'exa-test' },
    })
      .then(() => null)
      .catch((error: unknown) => error);
    expect(isApiKeyFailure(caught)).toBe(true);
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
      executeExaSearch({
        mode: 'search',
        query: 'q',
        timeoutMs: 20,
        settings: { apiKey: 'exa-test' },
      }),
    ).rejects.toThrow(/exa timed out after 20 ms/);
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
      executeExaSearch({
        mode: 'search',
        query: 'q',
        timeoutMs: 20,
        settings: { apiKey: 'exa-test' },
      }),
    ).rejects.toThrow(/exa timed out after 20 ms/);
  });
});
