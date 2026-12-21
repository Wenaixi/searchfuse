// MCP 搜索引擎骨架的契约测试。用 vi.stubGlobal('fetch') 打桩，与 exa.test.ts 同款。
// 被测的是：JSON-RPC tools/call 的请求形状、JSON 与 SSE 两种响应解析、
// JSON-RPC error 与传输失败都收敛成一次引擎失败、401 走密钥错误。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiKeyFailureError, isApiKeyFailure } from '../util/apiKeys.ts';
import type { EngineOutput, EngineRequest, SearchEngine } from './index.ts';
import { createMcpEngine, type McpEngineSpec } from './mcp-engine.ts';

afterEach(() => {
  vi.restoreAllMocks();
  // stubGlobal 改的是全局 fetch，restoreAllMocks 不还原它。
  vi.unstubAllGlobals();
});

/** 把全局 fetch 换成返回固定 body 的桩，并记录请求。 */
function mockFetch(
  text: string,
  init: { ok?: boolean; status?: number; statusText?: string } = {},
) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = vi.fn(async (url: string, requestInit: RequestInit) => {
    calls.push({ url, init: requestInit });
    return {
      ok: init.ok ?? true,
      status: init.status ?? 200,
      statusText: init.statusText ?? 'OK',
      json: async () => JSON.parse(text),
      text: async () => text,
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return calls;
}

/** 一个人造的 MCP 引擎：web_search 工具把 content[0].text 当 JSON 结果列表解析。 */
function fakeSpec(overrides: Partial<McpEngineSpec> = {}): McpEngineSpec {
  return {
    name: 'fake-mcp',
    requirement: 'set a fake MCP key in FAKE_MCP_KEY or via config',
    url: 'https://mcp.fake.example/mcp',
    tool: 'web_search',
    envKey: 'FAKE_MCP_KEY',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
    mapResponse: (data, query) => {
      const result = data as { content?: Array<{ text?: string }> } | null;
      const text = result?.content?.[0]?.text;
      if (typeof text !== 'string') {
        return [];
      }
      const parsed = JSON.parse(text) as { results?: Array<{ title?: string; url?: string; snippet?: string }> };
      return (parsed.results ?? []).map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.snippet ?? '',
        source: query,
      }));
    },
    ...overrides,
  };
}

function searchRequest(
  settings: EngineRequest['settings'],
  extra: Partial<EngineRequest> = {},
): EngineRequest {
  return { mode: 'search', query: 'mcp query', timeoutMs: 1000, settings, ...extra };
}

async function run(engine: SearchEngine, request: EngineRequest): Promise<EngineOutput> {
  if (!engine.execute) {
    throw new Error('the engine under test has no execute');
  }
  return engine.execute(request);
}

/** tools/call 的成功结果：item 列表塞在 content[0].text 里。 */
function jsonRpcResult(results: Array<{ title: string; url: string; snippet: string }>) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: JSON.stringify({ results }) }] },
  });
}

describe('createMcpEngine', () => {
  it('returns the standard SearchEngine shape', () => {
    const engine = createMcpEngine(fakeSpec());
    expect(engine.name).toBe('fake-mcp');
    expect(engine.roles).toEqual(['search']);
    expect(engine.requirement).toBe(
      'set a fake MCP key in FAKE_MCP_KEY or via config',
    );
    expect(engine.execute).toBeTypeOf('function');
    expect(engine.buildInvocation).toBeUndefined();
  });

  it('is available from the settings key or the env key', () => {
    const engine = createMcpEngine(fakeSpec());
    expect(engine.isAvailable({ apiKey: 'k' }, {}, 'search')).toBe(true);
    expect(engine.isAvailable({}, { FAKE_MCP_KEY: 'k' }, 'search')).toBe(true);
    expect(engine.isAvailable({}, {}, 'search')).toBe(false);
  });

  it('posts a JSON-RPC tools/call with the Streamable HTTP accept header', async () => {
    const calls = mockFetch(jsonRpcResult([]));
    await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-test' }));

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://mcp.fake.example/mcp');
    expect(calls[0].init.method).toBe('POST');
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.accept).toBe('application/json, text/event-stream');
    expect(headers['content-type']).toBe('application/json');
    expect(headers.authorization).toBe('Bearer mcp-test');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'web_search', arguments: { query: 'mcp query' } },
    });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps a JSON response into standard search items', async () => {
    mockFetch(
      jsonRpcResult([
        { title: 'A', url: 'https://a.example/p', snippet: 'sa' },
        { title: 'B', url: 'https://b.example/p', snippet: 'sb' },
      ]),
    );
    const parsed = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-test' }));
    const result = parsed.result as { summary: string; items: unknown[]; warnings: string[] };

    expect(result.items).toEqual([
      { title: 'A', url: 'https://a.example/p', snippet: 'sa', source: 'mcp query' },
      { title: 'B', url: 'https://b.example/p', snippet: 'sb', source: 'mcp query' },
    ]);
    expect(result.summary).toContain('fake-mcp returned 2 ranked result(s)');
    expect(result.warnings.join(' ')).toMatch(/read items/i);
    expect(parsed.meta.usage).toMatchObject({ resultCount: 2 });
  });

  it('parses an SSE response whose data line carries the JSON-RPC result', async () => {
    // SSE 事件：event/id 行不承载载荷，最后一条 data 行才是 JSON-RPC 响应。
    const sse = [
      'event: message',
      `id: 7`,
      `data: ${jsonRpcResult([{ title: 'A', url: 'https://a.example/p', snippet: 'sa' }])}`,
      '',
      '',
    ].join('\n');
    mockFetch(sse);

    const parsed = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-test' }));
    const result = parsed.result as { items: unknown[] };
    expect(result.items).toEqual([
      { title: 'A', url: 'https://a.example/p', snippet: 'sa', source: 'mcp query' },
    ]);
  });

  it('turns a JSON-RPC error into a single engine failure, never a bare throw', async () => {
    mockFetch(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32601, message: 'Method not found: tools/call' },
      }),
    );

    const caught = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-test' }))
      .then(() => null)
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('fake-mcp');
    expect((caught as Error).message).toContain('Method not found');
  });

  it('turns a connection failure into a single engine failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('fetch failed: ECONNREFUSED');
      }),
    );

    const caught = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-test' }))
      .then(() => null)
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('fake-mcp request failed');
  });

  it('redacts echoed credentials in JSON-RPC errors', async () => {
    mockFetch(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32602,
          message: 'bad key mcp-secret-key-123 at https://user:pass@mcp.example.test/mcp',
        },
      }),
    );

    const caught = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'mcp-secret-key-123' }))
      .then(() => null)
      .catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('tools/call failed');
    expect((caught as Error).message).not.toContain('mcp-secret-key-123');
    expect((caught as Error).message).not.toContain('user:pass');
  });

  it('maps 401 to ApiKeyFailureError and 500 to a plain Error', async () => {
    mockFetch('{}', { ok: false, status: 401, statusText: 'Unauthorized' });
    const authError = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'bad' }))
      .then(() => null)
      .catch((error: unknown) => error);
    expect(authError).toBeInstanceOf(ApiKeyFailureError);
    expect(isApiKeyFailure(authError)).toBe(true);

    mockFetch('boom', { ok: false, status: 500, statusText: 'Internal Server Error' });
    const serverError = await run(createMcpEngine(fakeSpec()), searchRequest({ apiKey: 'good' }))
      .then(() => null)
      .catch((error: unknown) => error);
    expect(serverError).toBeInstanceOf(Error);
    expect(serverError).not.toBeInstanceOf(ApiKeyFailureError);
    expect((serverError as Error).message).toContain('500');
  });

  it('throws before any request when no key is configured, naming the requirement', async () => {
    const calls = mockFetch(jsonRpcResult([]));
    await expect(run(createMcpEngine(fakeSpec()), searchRequest({}))).rejects.toThrow(
      /fake MCP key/,
    );
    expect(calls).toHaveLength(0);
  });
});
