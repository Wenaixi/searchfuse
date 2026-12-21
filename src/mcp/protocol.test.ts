import * as http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listenOnSafePort } from '../testing/helpers.ts';
import { MAX_RESPONSE_BYTES } from '../util/boundedBody.ts';
import {
  McpConnection,
  McpProtocolError,
  parseSseMessages,
  publicToolName,
  type McpServerConfig,
} from './protocol.ts';

/**
 * 代理 dispatcher 的构造与关闭次数。
 *
 * 用 `vi.hoisted` 是因为 `vi.mock` 的工厂会被提升到 import 之前，普通
 * 顶层变量那时还不存在。
 */
const proxyAgentCounts = vi.hoisted(() => ({ constructed: 0, closed: 0 }));
/** 走 undici 自己 fetch 的次数。代理分支必须用它，直连分支必须不用它。 */
const undiciFetchCalls = vi.hoisted(() => ({ count: 0 }));

// 只替换 EnvHttpProxyAgent 与 fetch：前者是「每条连接一个代理池」这条
// 生命周期契约的观测点，后者是「dispatcher 必须交给 undici 的 fetch」的
// 观测点。其余导出原样保留，别的用例不受影响。
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  class CountingAgent extends actual.EnvHttpProxyAgent {
    constructor(options?: ConstructorParameters<typeof actual.EnvHttpProxyAgent>[0]) {
      super(options);
      proxyAgentCounts.constructed += 1;
    }
    // 基类的无回调 close() 内部会再调 this.close(cb)：直接在实例上包一层
    // 会无限递归，所以必须走正规重载，无回调时自己包 Promise 并交给
    // 带回调的基类实现。
    override close(): Promise<void>;
    override close(callback: () => void): void;
    override close(callback?: () => void): Promise<void> | void {
      proxyAgentCounts.closed += 1;
      if (callback === undefined) {
        return new Promise<void>((resolve) => {
          super.close(() => resolve());
        });
      }
      return super.close(callback);
    }
  }
  return {
    ...actual,
    EnvHttpProxyAgent: CountingAgent,
    // 转发到全局 fetch：既有用例都用 vi.stubGlobal('fetch') 打桩，代理分支
    // 换成 undici 的 fetch 之后，两条分支必须仍打中同一个桩。
    fetch: (...args: Parameters<typeof actual.fetch>) => {
      undiciFetchCalls.count += 1;
      return (globalThis.fetch as unknown as typeof actual.fetch)(...args);
    },
  };
});

interface Server {
  port: number;
  url: string;
  close: () => Promise<void>;
  requests: Array<{ method?: string; headers: http.IncomingHttpHeaders; body: string }>;
}

async function listen(server: http.Server, requests: Server['requests']): Promise<Server> {
  const port = await listenOnSafePort(server);
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

/**
 * A stand-in MCP server. `respond` decides the HTTP answer for each parsed
 * JSON-RPC body, so a test can model SSE vs JSON, session ids, and 404s.
 * Returning `undefined` means "never answer": the request hangs on the wire,
 * which is how a test exercises cancellation and timeouts.
 */
async function mcpServer(
  respond: (message: { method?: string; id?: unknown }, round: number) =>
    | {
        status?: number;
        headers?: Record<string, string>;
        body: string;
        contentType?: string;
      }
    | undefined,
): Promise<Server> {
  let round = 0;
  const requests: Server['requests'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let message: { method?: string; id?: unknown } = {};
      try {
        message = JSON.parse(body);
      } catch {
        /* notification with no body carrier */
      }
      requests.push({ method: req.method, headers: req.headers, body });
      round += 1;
      const answer = respond(message, round);
      if (answer === undefined) {
        // 故意不回：请求挂在网线上，直到客户端自己中止。
        return;
      }
      res.writeHead(answer.status ?? 200, {
        'content-type': answer.contentType ?? 'application/json',
        ...answer.headers,
      });
      res.end(answer.body);
    });
  });
  return listen(server, requests);
}

const sse = (payload: unknown, id = 1) =>
  `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: payload })}\n\n`;

/**
 * 一个「贪吃」的响应：正文是按需生成的流，总量远超 16 MiB 上限。
 *
 * 它记录两个判据：
 * - pulled：实际被拉出的字节数。有界读取在略超上限处就停；退回
 *   response.text() 会把全部数据拉完，数值直接等于总量。
 * - cancelled：超限时流是否被 cancel。不 cancel 的话剩余数据
 *   还会继续往宿主内存里灌。
 */
function guzzlingResponse(
  init: ResponseInit,
  options: { totalBytes?: number; chunkBytes?: number } = {},
) {
  const total = options.totalBytes ?? 24 * 1024 * 1024;
  const chunk = options.chunkBytes ?? 1024 * 1024;
  let pulled = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunk, total - pulled);
      pulled += size;
      controller.enqueue(new Uint8Array(size));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(stream, init),
    get pulled() {
      return pulled;
    },
    get cancelled() {
      return cancelled;
    },
  };
}

const jsonRpcReply = (id: unknown, result: unknown) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const CHUNK_BYTES = 1024 * 1024;
const boundedEnough = (pulled: number) =>
  pulled <= MAX_RESPONSE_BYTES + 2 * CHUNK_BYTES;

const config = (url: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  transport: 'streamable-http',
  url,
  enabled: true,
  ...extra,
});

afterEach(() => {
  /* each test closes its own server */
});

describe('McpConnection timeoutMs', () => {
  const internal = (connection: McpConnection) =>
    connection as unknown as { toolTimeoutMs: number; handshakeTimeoutMs: number };

  it.each([
    ['a string', '5000'],
    ['a negative number', -5],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['zero', 0],
    ['above the timer limit', 2_147_483_648],
  ])('falls back to the documented defaults for %s', (_label, timeoutMs) => {
    // 这些值传给 AbortSignal.timeout 会抛 TypeError/RangeError，于是 server
    // 每次连接都失败、也不会回退到文档写的默认值。构造时就必须把它们吃掉。
    const connection = new McpConnection(
      config('http://127.0.0.1:1/mcp', { timeoutMs: timeoutMs as never }),
    );
    expect(internal(connection).toolTimeoutMs).toBe(30_000);
    expect(internal(connection).handshakeTimeoutMs).toBe(10_000);
  });

  it('keeps a valid timeout', () => {
    const connection = new McpConnection(config('http://127.0.0.1:1/mcp', { timeoutMs: 60_000 }));
    expect(internal(connection).toolTimeoutMs).toBe(60_000);
    expect(internal(connection).handshakeTimeoutMs).toBe(60_000);
  });
});

describe('parseSseMessages', () => {
  it('reads the data lines of a real streamable-http response', () => {
    // Shape taken from a live grep.app / Context7 handshake.
    const body = `event: message\r\ndata: {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18","serverInfo":{"name":"Context7"}}}\r\n\r\n`;
    const messages = parseSseMessages(body);
    expect(messages).toHaveLength(1);
    expect((messages[0] as { result: { protocolVersion: string } }).result.protocolVersion).toBe(
      '2025-06-18',
    );
  });

  it('ignores comment lines and keep-alives', () => {
    const body = ': keep-alive\n\nevent: message\ndata: {"jsonrpc":"2.0","id":2,"result":{}}\n\n';
    const messages = parseSseMessages(body);
    expect(messages).toHaveLength(1);
  });

  it('joins multi-line data payloads', () => {
    const body = `event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":3,"result":{"ok":true}}\n\n`;
    const messages = parseSseMessages(body);
    expect(messages).toHaveLength(1);
    expect((messages[0] as { result: { ok: boolean } }).result.ok).toBe(true);
  });

  it('skips a payload that is not JSON rather than aborting the stream', () => {
    const body = `data: not json\n\ndata: {"jsonrpc":"2.0","id":4,"result":{"ok":true}}\n\n`;
    const messages = parseSseMessages(body);
    expect(messages).toHaveLength(1);
  });
});

describe('publicToolName', () => {
  it('uses the host contract: mcp__server__tool', () => {
    expect(publicToolName('grep', 'searchGitHub')).toBe('mcp__grep__searchGitHub');
  });

  it('folds characters the host does not accept', () => {
    expect(publicToolName('ctx7', 'search.docs/v2')).toBe('mcp__ctx7__search_docs_v2');
  });

  it('shortens an over-long name with a stable hash suffix', () => {
    const long = publicToolName('server', 'x'.repeat(80));
    expect(long.length).toBeLessThanOrEqual(64);
    // Deterministic: the same input yields the same name on every run.
    expect(publicToolName('server', 'x'.repeat(80))).toBe(long);
  });

  it('keeps tools from different servers distinct', () => {
    // The prefix is what separates them, and it is also what the host relies
    // on. Two spellings of the SAME tool folding together is expected — a
    // server does not expose `b.c` and `b/c` as separate tools.
    expect(publicToolName('serverA', 'search')).not.toBe(publicToolName('serverB', 'search'));
  });

  it('keeps names derived from long raw names distinct', () => {
    // Once the length budget forces a hash, the hash is what prevents two
    // long names sharing a prefix from collapsing into one tool.
    const a = publicToolName('server', `${'x'.repeat(60)}a`);
    const b = publicToolName('server', `${'x'.repeat(60)}b`);
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(64);
  });
});

describe('McpConnection', () => {
  it('performs the full handshake: initialize, notification, then tools/list', async () => {
    // The order is not negotiable: most servers reject tools/* before
    // notifications/initialized arrives.
    const seenMethods: string[] = [];
    const server = await mcpServer((message) => {
      seenMethods.push(message.method ?? '');
      if (message.method === 'initialize') {
        return {
          body: sse({
            protocolVersion: '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'fake', version: '1' },
          }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') {
        return { status: 202, body: '' };
      }
      if (message.method === 'tools/list') {
        return {
          body: sse({ tools: [{ name: 'searchGitHub', inputSchema: { type: 'object' } }] }, 2),
          contentType: 'text/event-stream',
        };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      const tools = await connection.listTools();
      expect(tools.map((t) => t.name)).toEqual(['searchGitHub']);
      expect(seenMethods).toEqual(['initialize', 'notifications/initialized', 'tools/list']);
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('sends Accept for both content types and the negotiated protocol version', async () => {
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      return { status: 202, body: '' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await connection.listTools();
      const init = server.requests[0];
      expect(init?.headers.accept).toContain('application/json');
      expect(init?.headers.accept).toContain('text/event-stream');
      // The version header is only meaningful after negotiation. Assert the
      // request really went out first: an `if (later)` would silently pass
      // when tools/list never left the client.
      const later = server.requests.find((r) => JSON.parse(r.body || '{}').method === 'tools/list');
      expect(later).toBeDefined();
      expect(later?.headers['mcp-protocol-version']).toBe('2025-06-18');
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('reads the negotiated protocol version from an SSE initialize response', async () => {
    // initialize 的响应允许是 SSE。只解析 JSON 时协商出的版本被丢掉，
    // mcp-protocol-version 头停在默认值，严格的服务端会拒绝 tools/list。
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-03-26', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/list') {
        return { body: sse({ tools: [] }, 2), contentType: 'text/event-stream' };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await connection.listTools();
      const later = server.requests.find(
        (r) => JSON.parse(r.body || '{}').method === 'tools/list',
      );
      expect(later).toBeDefined();
      expect(later?.headers['mcp-protocol-version']).toBe('2025-03-26');
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('echoes Mcp-Session-Id on every request after the server assigns one', async () => {
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
          headers: { 'mcp-session-id': 'session-abc' },
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/list') return { body: sse({ tools: [] }, 2), contentType: 'text/event-stream' };
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await connection.listTools();
      const listed = server.requests.filter((r) => JSON.parse(r.body || '{}').method === 'tools/list');
      expect(listed[0]?.headers['mcp-session-id']).toBe('session-abc');
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('re-initializes and retries once when the server answers 404', async () => {
    // Session expiry arrives as a plain 404 with no body. Retrying the call
    // without a fresh handshake would fail the same way forever.
    let listCalls = 0;
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/list') {
        listCalls += 1;
        if (listCalls === 1) return { status: 404, body: 'session expired' };
        return {
          body: sse({ tools: [{ name: 'after-retry', inputSchema: { type: 'object' } }] }, 2),
          contentType: 'text/event-stream',
        };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      const tools = await connection.listTools();
      expect(tools.map((t) => t.name)).toEqual(['after-retry']);
      expect(listCalls).toBe(2);
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('shares one handshake between concurrent reconnects after 404', async () => {
    // 两个并发调用同时遇到 404 时，旧代码各握一次手：后写者覆盖 sessionId，
    // 前者的连接就废了。把第二次握手的 initialize 挂住，给第二个 404 一个
    // 进入窗口，再放行。
    let initializeCalls = 0;
    let toolCalls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const message = JSON.parse(String(init?.body ?? '{}')) as {
          id?: unknown;
          method?: string;
        };
        const reply = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (message.method === 'initialize') {
          initializeCalls += 1;
          if (initializeCalls === 2) {
            await gate;
          }
          return reply({ protocolVersion: '2025-06-18', capabilities: {} });
        }
        if (message.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (message.method === 'tools/call') {
          toolCalls += 1;
          if (toolCalls <= 2) {
            return new Response('session expired', { status: 404 });
          }
          return reply({ content: [] });
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      // proxy: null 强制直连，走的正是全局 fetch（上面那个桩）。
      const connection = new McpConnection(config('http://127.0.0.1:1/mcp', { proxy: null }), {
        timeoutMs: 5_000,
      });
      await connection.handshake();
      const first = connection.callTool('one', {});
      const second = connection.callTool('two', {});
      await vi.waitFor(() => expect(toolCalls).toBe(2));
      release();
      await Promise.all([first, second]);
      // 初始 1 次 + 并发重连共享的 1 次。没有去重时是 3 次。
      expect(initializeCalls).toBe(2);
      await connection.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('consumes the 404 body before reconnecting', async () => {
    // 未消费的正文会让 undici 无法把连接放回池里。这里直接盯 Response 对象：
    // bodyUsed 只有在我们读过它之后才为 true。
    let listCalls = 0;
    let expired: Response | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const message = JSON.parse(String(init?.body ?? '{}')) as {
          id?: unknown;
          method?: string;
        };
        const reply = (result: unknown) =>
          new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        if (message.method === 'initialize') {
          return reply({ protocolVersion: '2025-06-18', capabilities: {} });
        }
        if (message.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (message.method === 'tools/list') {
          listCalls += 1;
          if (listCalls === 1) {
            expired = new Response('session expired', { status: 404 });
            return expired;
          }
          return reply({ tools: [{ name: 'after-retry', inputSchema: { type: 'object' } }] });
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      // proxy: null 强制直连，走的正是全局 fetch（上面那个桩）。
      const connection = new McpConnection(config('http://127.0.0.1:1/mcp', { proxy: null }), {
        timeoutMs: 5_000,
      });
      const tools = await connection.listTools();
      expect(tools.map((t) => t.name)).toEqual(['after-retry']);
      expect(listCalls).toBe(2);
      expect(expired?.bodyUsed, '404 的正文没被读掉，连接回不到池里').toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('surfaces the JSON-RPC error message instead of a generic failure', async () => {
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return { body: sse({ protocolVersion: '2025-06-18', capabilities: {} }), contentType: 'text/event-stream' };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/call') {
        return {
          body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Invalid arguments for tool searchGitHub' } })}\n\n`,
          contentType: 'text/event-stream',
        };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await expect(connection.callTool('searchGitHub', { query: 'x' })).rejects.toThrow(
        /Invalid arguments for tool searchGitHub/,
      );
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('throws instead of returning a notification as the tool result', async () => {
    // SSE 流最后一条是通知时，旧兜底 messages.at(-1) 把它当结果返回，
    // callTool 得到 undefined，registry 再把 (result ?? {}) 变成一次空成功。
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/call') {
        return {
          body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })}\n\n`,
          contentType: 'text/event-stream',
        };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await expect(connection.callTool('searchGitHub', { query: 'x' })).rejects.toThrow(
        /no response for request 3/,
      );
      await connection.close();
    } finally {
      await server.close();
    }
  });

  it('masks credentials echoed in JSON-RPC error messages', async () => {
    const token = 'mcp-secret-token-123456';
    let round = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        round += 1;
        if (round === 1) {
          return jsonRpcReply(1, { protocolVersion: '2025-06-18' });
        }
        if (round === 2) {
          return new Response('', { status: 202 });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            error: {
              code: -32602,
              message: `bad auth Bearer ${token} at https://user:pass@mcp.example.test/mcp?api_key=shortsecret`,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    try {
      const connection = new McpConnection(
        config('https://user:pass@mcp.example.test/mcp?api_key=shortsecret', {
          headers: { authorization: `Bearer ${token}` },
          proxy: null,
        }),
        { timeoutMs: 5_000 },
      );
      const error = await connection.listTools().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(McpProtocolError);
      expect((error as Error).message).toContain('bad auth');
      expect((error as Error).message).not.toContain(token);
      expect((error as Error).message).not.toContain('user:pass');
      await connection.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('aborts an in-flight tool call when the caller signal fires', async () => {
    // 这个服务端对 tools/call 永远不回答：请求已经发出去了，就挂在那里。
    // 于是唯一的结束方式要么是超时，要么是调用方中止——正好用来区分两者。
    let toolCalls = 0;
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/call') {
        toolCalls += 1;
        // 永不回答。真正的服务端在这里拖延，客户端只能靠信号自救。
        return undefined;
      }
      return { status: 400, body: '{}' };
    });
    const controller = new AbortController();
    try {
      // 超时给到 5 秒，而取消在 50 毫秒后发生。如果实现只会等超时，这次调用
      // 要 5 秒才结束——所以耗时就是判据，不只是「抛错」。
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      const started = Date.now();
      const call = connection.callTool('slowTool', { query: 'x' }, controller.signal);
      // 中止要等 `tools/call` 真的到达服务端之后再发。写成固定的 50ms 是在赌
      // 「握手 + 发请求一定能在 50ms 内完成」：机器一忙，握手还没走完就被中止，
      // 请求从未发出，`toolCalls` 就是 0，而实现完全正确。
      const abortWhenInFlight = (async () => {
        while (toolCalls === 0) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (Date.now() - started > 3_000) {
            throw new Error('the tool call never reached the server within 3s');
          }
        }
        controller.abort();
      })();
      await expect(call).rejects.toThrow(/abort|cancel/i);
      await abortWhenInFlight;
      expect(Date.now() - started).toBeLessThan(2_000);
      // 请求确实发出去了：这不是「进门就被拦下」，而是飞行途中被掐断的。
      expect(toolCalls).toBe(1);
      await connection.close().catch(() => undefined);
    } finally {
      await server.close();
    }
  });

  it('cancels a hanging initialize handshake when the caller signal fires', async () => {
    const server = await mcpServer((message) =>
      message.method === 'initialize' ? undefined : { status: 202, body: '' },
    );
    const connection = new McpConnection(
      config(server.url, { timeoutMs: 600 }),
      { timeoutMs: 600 },
    );
    const controller = new AbortController();
    const started = Date.now();
    const pending = connection.callTool('t', {}, controller.signal);
    setTimeout(() => controller.abort(), 60);
    try {
      const error = await pending.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(Date.now() - started).toBeLessThan(400);
      expect((error as Error).name).not.toBe('TimeoutError');
      expect(
        (error as Error).name === 'AbortError' || /abort|cancel/i.test((error as Error).message),
      ).toBe(true);
    } finally {
      await connection.close().catch(() => undefined);
      await server.close();
    }
  });

  it('cancels a duplicate initialize during a 404 reconnect when the caller signal fires', async () => {
    let initializeCalls = 0;
    let abortedAt = 0;
    const controller = new AbortController();
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        initializeCalls += 1;
        if (initializeCalls === 1) {
          return {
            body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
            contentType: 'text/event-stream',
          };
        }
        if (abortedAt === 0) {
          setTimeout(() => {
            abortedAt = Date.now();
            controller.abort();
          }, 60);
        }
        return undefined;
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      if (message.method === 'tools/call') return { status: 404, body: '' };
      return { status: 400, body: '{}' };
    });
    const connection = new McpConnection(
      config(server.url, { timeoutMs: 600 }),
      { timeoutMs: 600 },
    );
    const pending = connection.callTool('t', {}, controller.signal);
    try {
      const error = await pending.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(initializeCalls).toBe(2);
      expect((error as Error).name).not.toBe('TimeoutError');
      expect(Date.now() - abortedAt).toBeLessThan(300);
      expect(
        (error as Error).name === 'AbortError' || /abort|cancel/i.test((error as Error).message),
      ).toBe(true);
    } finally {
      await connection.close().catch(() => undefined);
      await server.close();
    }
  });

  it('cancels a hanging notifications/initialized when the caller signal fires', async () => {
    const server = await mcpServer((message) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') return undefined;
      return { status: 202, body: '' };
    });
    const connection = new McpConnection(
      config(server.url, { timeoutMs: 600 }),
      { timeoutMs: 600 },
    );
    const controller = new AbortController();
    const started = Date.now();
    // listTools 没有外部信号参数；这里测的是 callTool 把信号透传到握手通知。
    const callPending = connection.callTool('t', {}, controller.signal);
    setTimeout(() => controller.abort(), 60);
    try {
      const error = await callPending.then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect(Date.now() - started).toBeLessThan(400);
      expect((error as Error).name).not.toBe('TimeoutError');
    } finally {
      await connection.close().catch(() => undefined);
      await server.close();
    }
  });

  it('still times out a handshake when no caller signal fires', async () => {
    const server = await mcpServer((message) =>
      message.method === 'initialize' ? undefined : { status: 202, body: '' },
    );
    const connection = new McpConnection(
      config(server.url, { timeoutMs: 250 }),
      { timeoutMs: 250 },
    );
    try {
      const error = await connection.listTools().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect((error as Error)?.name).toBe('TimeoutError');
    } finally {
      await connection.close().catch(() => undefined);
      await server.close();
    }
  });

  it('terminates the session with DELETE on close, treating 405 as success', async () => {
    const server = await mcpServer((message, round) => {
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
          headers: { 'mcp-session-id': 'sid' },
        };
      }
      if (message.method === 'notifications/initialized') return { status: 202, body: '' };
      return { status: 405, body: '' };
    });
    const original = server.requests;
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await connection.listTools().catch(() => undefined);
      // close() 不抛即成功：405 意味着服务端把会话生命周期留给自己管，不是错误。
      await connection.close();
      // 真正的行为是「发了一条 DELETE」，不是某个常量没变。按 HTTP 方法筛，
      // 因为 DELETE 没有 JSON-RPC 正文。
      const deletes = original.filter((request) => request.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(original.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it('reports the URL it could not reach, not just a fetch failure', async () => {
    const connection = new McpConnection(config('http://127.0.0.1:1/mcp'), { timeoutMs: 500 });
    await expect(connection.listTools()).rejects.toThrow(/mcp|initialize|fetch|connect/i);
      await connection.close().catch(() => undefined);
  });

  it('reuses one proxy dispatcher across requests and closes it exactly once', async () => {
    // 每次请求新建 EnvHttpProxyAgent 且从不 close，会让它的连接池活到进程
    // 结束。代理配置属于整条连接，所以生命周期也必须与连接对齐。
    proxyAgentCounts.constructed = 0;
    proxyAgentCounts.closed = 0;
    const fetchStub = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: '2025-06-18', tools: [] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );
    vi.stubGlobal('fetch', fetchStub);
    try {
      const connection = new McpConnection(
        config('https://mcp.example.test/mcp', { proxy: 'http://127.0.0.1:7890' }),
        { timeoutMs: 5_000 },
      );
      // 两轮 = 多次请求（initialize、通知、tools/list …），仍只该建一个。
      await connection.listTools();
      await connection.listTools();
      expect(proxyAgentCounts.constructed).toBe(1);

      await connection.close();
      expect(proxyAgentCounts.closed).toBe(1);
      // close 幂等：第二次不该再关一次。
      await connection.close();
      expect(proxyAgentCounts.closed).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('stays closed: a call after close() fails without rebuilding the proxy dispatcher', async () => {
    // close() 必须是终态。旧实现只清 sessionId/initialized 并关掉当前
    // dispatcher：关闭后的一次调用会重新握手，`dispatcher ??=` 又建一个
    // 没人关闭的代理池（热重载窗口里的在飞调用正是这种形态）。
    proxyAgentCounts.constructed = 0;
    proxyAgentCounts.closed = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonRpcReply(1, { protocolVersion: '2025-06-18', tools: [] })),
    );
    try {
      const connection = new McpConnection(
        config('https://mcp.example.test/mcp', { proxy: 'http://127.0.0.1:7890' }),
        { timeoutMs: 5_000 },
      );
      await connection.listTools();
      expect(proxyAgentCounts.constructed).toBe(1);

      await connection.close();
      expect(proxyAgentCounts.closed).toBe(1);

      await expect(connection.callTool('anything', {})).rejects.toThrow(/closed/);
      // 没有重建：计数不增长，也就不会留下无人关闭的 dispatcher。
      expect(proxyAgentCounts.constructed).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('treats direct and none as a direct connection, not as an invalid proxy URL', async () => {
    // 旧实现把字符串原样喂给 EnvHttpProxyAgent：'direct' 不是 URL，构造时
    // 抛 Invalid URL，整个 MCP server 从工具表里消失。
    proxyAgentCounts.constructed = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonRpcReply(1, { protocolVersion: '2025-06-18', tools: [] })),
    );
    try {
      for (const proxy of ['direct', 'none']) {
        const connection = new McpConnection(
          config('https://mcp.example.test/mcp', { proxy }),
          { timeoutMs: 5_000 },
        );
        await expect(connection.listTools()).resolves.toEqual([]);
        await connection.close();
      }
      expect(proxyAgentCounts.constructed).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('resolves system through the environment variables', async () => {
    // 'system' 的语义是「跟随 http_proxy」，不是字面 URL。
    vi.stubEnv('http_proxy', 'http://127.0.0.1:7890');
    vi.stubEnv('https_proxy', '');
    vi.stubEnv('no_proxy', '');
    proxyAgentCounts.constructed = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonRpcReply(1, { protocolVersion: '2025-06-18', tools: [] })),
    );
    try {
      const connection = new McpConnection(
        config('https://mcp.example.test/mcp', { proxy: 'system' }),
        { timeoutMs: 5_000 },
      );
      await connection.listTools();
      expect(proxyAgentCounts.constructed).toBe(1);
      await connection.close();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('rejects an unparsable proxy with the explicit message instead of Invalid URL', async () => {
    const connection = new McpConnection(
      config('https://mcp.example.test/mcp', { proxy: 'not-a-url' }),
      { timeoutMs: 500 },
    );
    await expect(connection.listTools()).rejects.toThrow(/Invalid engines\.<name>\.proxy/);
    await connection.close().catch(() => undefined);
  });

  it('masks URL credentials and header secrets in handshake errors', async () => {
    // 错误会进 registry 报告、插件日志与 mcp-health.json：URL 里的
    // user:pass 与请求头里的 Bearer token 都不该原样出现。
    const token = 'mcp-secret-token-123456';
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `bad gateway for https://user:pass@mcp.example.test/mcp; auth Bearer ${token}`,
            { status: 500, headers: { 'content-type': 'text/plain' } },
          ),
      ),
    );
    try {
      const connection = new McpConnection(
        config('https://user:pass@mcp.example.test/mcp', {
          headers: { authorization: `Bearer ${token}` },
        }),
        { timeoutMs: 5_000 },
      );
      let message = '';
      try {
        await connection.listTools();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('refused initialize');
      expect(message).not.toContain('pass');
      expect(message).not.toContain(token);
      await connection.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('masks URL credentials and header secrets in request errors', async () => {
    const token = 'mcp-secret-token-123456';
    let round = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        round += 1;
        if (round === 1) {
          // initialize 成功，才能走到 tools/list 的那条错误出口。
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: '2025-06-18' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (round === 2) {
          return new Response('', { status: 202 });
        }
        return new Response(
          `server saw https://user:pass@mcp.example.test/mcp and Bearer ${token}`,
          { status: 500, headers: { 'content-type': 'text/plain' } },
        );
      }),
    );
    try {
      const connection = new McpConnection(
        config('https://user:pass@mcp.example.test/mcp', {
          headers: { authorization: `Bearer ${token}` },
        }),
        { timeoutMs: 5_000 },
      );
      let message = '';
      try {
        await connection.listTools();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('answered 500');
      expect(message).not.toContain('pass');
      expect(message).not.toContain(token);
      await connection.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('hands a proxy dispatcher to undici fetch, never to the global fetch', async () => {
    // Node 22 内置的是 undici 6，npm 装的是 undici 8：全局 fetch 收到 8 的
    // dispatcher 会抛 `invalid onRequestStart method`。所以有 dispatcher 的
    // 调用必须走 undici 自己的 fetch；没有 dispatcher 时仍走全局那个。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: { protocolVersion: '2025-06-18', tools: [] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    );
    try {
      undiciFetchCalls.count = 0;
      const proxied = new McpConnection(
        config('https://mcp.example.test/mcp', { proxy: 'http://127.0.0.1:7890' }),
        { timeoutMs: 5_000 },
      );
      await proxied.listTools();
      // 握手 + 通知 + tools/list 全部经过 undici 的 fetch。
      expect(undiciFetchCalls.count).toBeGreaterThan(0);
      await proxied.close();

      undiciFetchCalls.count = 0;
      const direct = new McpConnection(config('https://mcp.example.test/mcp'), {
        timeoutMs: 5_000,
      });
      await direct.listTools();
      // 直连没有 dispatcher，仍用全局 fetch（provider 测试都打这个桩）。
      expect(undiciFetchCalls.count).toBe(0);
      await direct.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rolls the handshake state back when the initialized notification is refused', async () => {
    // 通知失败后若仍留着 initialized=true，第二次 handshake 会直接早退，
    // 服务端却从没收到 initialized，后续 tools/call 全在错状态下继续。
    const methods: string[] = [];
    const server = await mcpServer((message) => {
      methods.push(message.method ?? '');
      if (message.method === 'initialize') {
        return {
          body: sse({ protocolVersion: '2025-06-18', capabilities: {} }),
          contentType: 'text/event-stream',
        };
      }
      if (message.method === 'notifications/initialized') {
        return { status: 500, body: 'not allowed' };
      }
      return { status: 400, body: '{}' };
    });
    try {
      const connection = new McpConnection(config(server.url), { timeoutMs: 5_000 });
      await expect(connection.listTools()).rejects.toThrow(
        /refused notifications\/initialized with 500/,
      );
      // 状态已回滚：第二次尝试会重新握手，而不是复用那个半成品状态。
      await expect(connection.listTools()).rejects.toThrow();
      expect(methods.filter((method) => method === 'initialize')).toHaveLength(2);
      await connection.close().catch(() => undefined);
    } finally {
      await server.close();
    }
  });

  it('consumes the body of a 202 response so its connection can be reused', async () => {
    // 未消费的 Response 让 undici 无法复用连接。两条 202 出口都要覆盖：
    // 通知的响应，与 request() 的 202 分支。
    let call = 0;
    const accepted: Response[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (call === 2 || call === 3) {
          // 第二次是 initialized 通知，第三次是 tools/list 的 202。
          const response = new Response('accepted', { status: 202 });
          accepted.push(response);
          return response;
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    try {
      const connection = new McpConnection(config('https://mcp.example.test/mcp'), {
        timeoutMs: 5_000,
      });
      await expect(connection.listTools()).resolves.toEqual([]);
      expect(accepted).toHaveLength(2);
      expect(accepted.map((response) => response.bodyUsed)).toEqual([true, true]);
      await connection.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds the body of a 202 response instead of draining it', async () => {
    // 202 的正文虽然被丢弃，也不能无界地读：恶意服务端可以在 202 里
    // 持续吐数据，response.text() 会把它全部拉进宿主内存。
    const huge = guzzlingResponse({ status: 202 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const message = JSON.parse(String(init?.body ?? '{}')) as { method?: string; id?: unknown };
        if (message.method === 'initialize') {
          return jsonRpcReply(message.id, { protocolVersion: '2025-06-18' });
        }
        if (message.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (message.method === 'tools/list') {
          return huge.response;
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      const connection = new McpConnection(config('https://mcp.example.test/mcp', { proxy: null }), {
        timeoutMs: 5_000,
      });
      await expect(connection.listTools()).resolves.toEqual([]);
      expect(huge.cancelled, '超限后没有 cancel 流，剩余数据会继续进内存').toBe(true);
      expect(huge.pulled, '202 的正文被整段拉完了').toBeLessThanOrEqual(
        MAX_RESPONSE_BYTES + 2 * CHUNK_BYTES,
      );
      await connection.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds the body of a 404 response before reconnecting', async () => {
    // 404 的正文同样只是「读掉即弃」，没有理由整段读进内存。
    const huge = guzzlingResponse({ status: 404 });
    let listCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const message = JSON.parse(String(init?.body ?? '{}')) as { method?: string; id?: unknown };
        if (message.method === 'initialize') {
          return jsonRpcReply(message.id, { protocolVersion: '2025-06-18' });
        }
        if (message.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (message.method === 'tools/list') {
          listCalls += 1;
          if (listCalls === 1) {
            return huge.response;
          }
          return jsonRpcReply(message.id, { tools: [{ name: 'after-retry' }] });
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      const connection = new McpConnection(config('https://mcp.example.test/mcp', { proxy: null }), {
        timeoutMs: 5_000,
      });
      const tools = await connection.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['after-retry']);
      expect(huge.cancelled, '超限后没有 cancel 流，剩余数据会继续进内存').toBe(true);
      expect(huge.pulled, '404 的正文被整段拉完了').toBeLessThanOrEqual(
        MAX_RESPONSE_BYTES + 2 * CHUNK_BYTES,
      );
      await connection.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('bounds the body of a refused notification', async () => {
    // notify 的正文只用于错误信息（还会被截到 300 字），更不该整段读。
    const huge = guzzlingResponse({ status: 500 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const message = JSON.parse(String(init?.body ?? '{}')) as { method?: string; id?: unknown };
        if (message.method === 'initialize') {
          return jsonRpcReply(message.id, { protocolVersion: '2025-06-18' });
        }
        if (message.method === 'notifications/initialized') {
          return huge.response;
        }
        return new Response('{}', { status: 400 });
      }),
    );
    try {
      const connection = new McpConnection(config('https://mcp.example.test/mcp', { proxy: null }), {
        timeoutMs: 5_000,
      });
      await expect(connection.listTools()).rejects.toThrow(
        /refused notifications\/initialized with 500/,
      );
      expect(huge.cancelled, '超限后没有 cancel 流，剩余数据会继续进内存').toBe(true);
      expect(huge.pulled, '通知的响应正文被整段拉完了').toBeLessThanOrEqual(
        MAX_RESPONSE_BYTES + 2 * CHUNK_BYTES,
      );
      await connection.close().catch(() => undefined);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
