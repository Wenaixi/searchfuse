import * as http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { listenOnSafePort } from '../testing/helpers.ts';
import { extractText, MCP_OUTPUT_SCHEMA, registerMcpServers } from './registry.ts';

async function listen(
  server: http.Server,
): Promise<{ url: string; close: () => Promise<void> }> {
  const port = await listenOnSafePort(server);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

const sse = (payload: unknown, id = 1) =>
  `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: payload })}\n\n`;

/** A server that advertises `tools` and answers calls with their name. */
async function toolsServer(
  tools: Array<Record<string, unknown>>,
  callResult: (name: string) => Record<string, unknown> = (name) => ({
    content: [{ type: 'text', text: `called ${name}` }],
  }),
) {
  // 会话关闭请求（Connection.close 发出的 DELETE）的计数：零工具服务器
  // 必须立即释放会话，这条计数是唯一能看见它的观测点。
  let deletes = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'DELETE') {
      deletes += 1;
      res.writeHead(200);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let message: { method?: string; id?: unknown; params?: { name?: string } } = {};
      try {
        message = JSON.parse(body);
      } catch {
        /* notification */
      }
      if (message.method === 'initialize') {
        // 带会话头：真实 streamable HTTP 服务端在 initialize 响应里下发
        // mcp-session-id，Connection.close 靠它发 DELETE。没有它，「零工具
        // 服务器有没有释放会话」就完全不可观测。
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'fake-session' });
        res.end(sse({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } }));
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse({ tools }, 2));
        return;
      }
      if (message.method === 'tools/call') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(sse(callResult(message.params?.name ?? ''), 3));
        return;
      }
      res.writeHead(400);
      res.end();
    });
  });
  const listening = await listen(server);
  return { ...listening, deletes: () => deletes };
}

interface FakeCtx {
  registered: Array<{ name: string; description: string; parameters: unknown; output: unknown }>;
  tools: {
    register: (definition: unknown) => unknown
    /** 可选：模拟宿主里已有同名工具（真实 ToolsService 上存在此方法）。 */
    get?: (name: string) => unknown
  };
}

function fakeCtx(): FakeCtx {
  const registered: FakeCtx['registered'] = [];
  return {
    registered,
    tools: {
      register: (definition: unknown) => {
        registered.push(definition as FakeCtx['registered'][number]);
        return () => undefined;
      },
    },
  };
}

describe('extractText', () => {
  it('joins text blocks and drops the rest', () => {
    expect(
      extractText([
        { type: 'text', text: 'first' },
        { type: 'image', data: 'zzz' },
        { type: 'text', text: 'second' },
      ]),
    ).toBe('first\n\nsecond');
  });

  it('survives a malformed result', () => {
    expect(extractText(undefined)).toBe('');
    expect(extractText('plain')).toBe('plain');
    expect(extractText([{}])).toBe('');
  });
});

describe('MCP_OUTPUT_SCHEMA', () => {
  it('is the minimal shape the DSH tool runtime accepts', () => {
    // assertSupportedJsonSchema only allows a small subset; a raw MCP
    // content array is not among them, so the wrapper is what makes the tool
    // registrable at all.
    expect(MCP_OUTPUT_SCHEMA.type).toBe('object');
    expect(MCP_OUTPUT_SCHEMA.required).toEqual(['content']);
    expect(MCP_OUTPUT_SCHEMA.additionalProperties).toBe(false);
  });
});

describe('registerMcpServers', () => {
  it('registers one tool per advertised tool, named with the host contract', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer([
      { name: 'searchGitHub', description: 'search code', inputSchema: { type: 'object' } },
    ]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { grep: { transport: 'streamable-http', url: server.url } },
      });
      expect(result.reports[0]?.connected).toBe(true);
      expect(result.reports[0]?.tools).toEqual(['mcp__grep__searchGitHub']);
      expect(ctx.registered).toHaveLength(1);
      expect(ctx.registered[0]?.name).toBe('mcp__grep__searchGitHub');
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('skips a disabled server entirely', async () => {
    const ctx = fakeCtx();
    const result = await registerMcpServers(ctx, {
      servers: { grep: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', enabled: false } },
    });
    expect(result.reports).toEqual([]);
    expect(ctx.registered).toEqual([]);
    await result.closeAll();
  });

  it('honours a per-server tool allow-list', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer([
      { name: 'a', inputSchema: { type: 'object' } },
      { name: 'b', inputSchema: { type: 'object' } },
    ]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
        allowTools: { srv: ['a'] },
      });
      expect(ctx.registered.map((r) => r.name)).toEqual(['mcp__srv__a']);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('closes the session of a server whose tools were all filtered out', async () => {
    // 零工具服务器没有使用者：如果它仍被推进 keepAlive，这条 HTTP 会话
    // 就会常驻到插件卸载或下次配置变更，白占 socket、内存与服务端会话。
    const ctx = fakeCtx();
    const server = await toolsServer([{ name: 'grep', inputSchema: { type: 'object' } }]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
        allowTools: { srv: [] },
      });
      expect(ctx.registered).toEqual([]);
      expect(result.reports[0]?.tools).toEqual([]);
      // 注册结束时会话已经被终止（Connection.close 发 DELETE）。
      expect(server.deletes()).toBe(1);
      // 它不在 keepAlive 里，closeAll 不会再发一次。
      await result.closeAll();
      expect(server.deletes()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('reports a dead server without failing the whole registration', async () => {
    // A missing convenience must not take down search, so a broken server is
    // a report line, not a thrown error.
    const ctx = fakeCtx();
    const result = await registerMcpServers(ctx, {
      servers: {
        dead: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', timeoutMs: 300 },
      },
    });
    expect(result.reports[0]?.connected).toBe(false);
    expect(result.reports[0]?.error).toBeTruthy();
    expect(ctx.registered).toEqual([]);
    await result.closeAll();
  });

  it('keeps one healthy server working when another is dead', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer([{ name: 'ok', inputSchema: { type: 'object' } }]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: {
          live: { transport: 'streamable-http', url: server.url },
          dead: { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp', timeoutMs: 300 },
        },
      });
      expect(result.reports.find((r) => r.serverKey === 'live')?.connected).toBe(true);
      expect(result.reports.find((r) => r.serverKey === 'dead')?.connected).toBe(false);
      expect(ctx.registered.map((r) => r.name)).toEqual(['mcp__live__ok']);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('refuses a server key that cannot be part of a tool name', async () => {
    const ctx = fakeCtx();
    const result = await registerMcpServers(ctx, {
      servers: { 'my.server': { transport: 'streamable-http', url: 'http://127.0.0.1:1/mcp' } },
    });
    expect(result.reports[0]?.error).toMatch(/key/i);
    expect(ctx.registered).toEqual([]);
    await result.closeAll();
  });

  it('refuses a tool name the host already took', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer([{ name: 'x', inputSchema: { type: 'object' } }]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
        reservedNames: ['mcp__srv__x'],
      });
      expect(ctx.registered).toEqual([]);
      expect(result.reports[0]?.skipped?.join(" ")).toMatch(/already taken/);
      // 「跳过」不是失败：不能触发每 30 秒一次的重试循环。
      expect(result.reports[0]?.error).toBeUndefined();
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  // 真实宿主里可能已经有同名工具（例如另一个插件接了同一个 MCP 服务端）。
  // 只看本模块的 claimed 集合不够：register 在宿主层撞名会抛，而外层 try/catch
  // 会把整趟注册判失败，让所有 MCP 工具集体失效。
  it('skips a tool the host reports as present, keeping the sibling tools', async () => {
    const ctx = fakeCtx();
    const hostOwned = 'mcp__srv__taken';
    // 模拟宿主视图里已经有这个工具名
    ctx.tools.get = (name: string) => (name === hostOwned ? { name } : undefined);
    const server = await toolsServer([
      { name: 'taken', inputSchema: { type: 'object' } },
      { name: 'free', inputSchema: { type: 'object' } },
    ]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
      });
      // 冲突的那个被跳过，同服务器的另一个仍然注册成功。
      expect(ctx.registered.map((r) => r.name)).toEqual(['mcp__srv__free']);
      expect(result.reports[0]?.skipped?.join(" ")).toMatch(/already registered by the host/);
      expect(result.reports[0]?.error).toBeUndefined();
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  // 逐工具 try/catch 的意义：宿主 register 抛错时只丢这一个工具，
  // 而不是让 registerMcpServers 整体 reject、所有服务器一起失效。
  it('keeps sibling tools when the host register throws for one name', async () => {
    const ctx = fakeCtx();
    const boom = 'mcp__srv__boom';
    ctx.tools.register = (definition: unknown) => {
      const name = (definition as { name: string }).name;
      if (name === boom) throw new Error('host refused this name');
      ctx.registered.push(definition as FakeCtx['registered'][number]);
      return () => undefined;
    };
    const server = await toolsServer([
      { name: 'boom', inputSchema: { type: 'object' } },
      { name: 'ok', inputSchema: { type: 'object' } },
    ]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
      });
      expect(ctx.registered.map((r) => r.name)).toEqual(['mcp__srv__ok']);
      expect(result.reports[0]?.error).toMatch(/could not be registered/);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('marks tools concurrency safe so they do not serialize behind search', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer([{ name: 'q', inputSchema: { type: 'object' } }]);
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
      });
      const def = ctx.registered[0] as unknown as {
        isConcurrencySafe?: () => boolean;
        timeoutMs?: number;
      };
      expect(def.isConcurrencySafe?.()).toBe(true);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  // 宿主按 output.schema 校验成功返回值，而 MCP_OUTPUT_SCHEMA 只允许
  // { content }。原始 result 里可能带 isError / structuredContent / _meta，
  // 透传会让整次调用被判非法。osError 必须转成失败而不是一个「成功」的值。
  it('turns an isError result into a rejection carrying the server text', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer(
      [{ name: 'boom', inputSchema: { type: 'object' } }],
      () => ({ content: [{ type: 'text', text: 'upstream said no' }], isError: true }),
    );
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
      });
      const tool = ctx.registered[0] as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<unknown>;
      };
      await expect(tool.execute({}, {})).rejects.toThrow(/upstream said no/);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('normalizes a successful result to the declared schema shape', async () => {
    const ctx = fakeCtx();
    const server = await toolsServer(
      [{ name: 'ok', inputSchema: { type: 'object' } }],
      () => ({
        content: [{ type: 'text', text: 'found it' }],
        structuredContent: { leaked: true },
        _meta: { trace: 'abc' },
      }),
    );
    try {
      const result = await registerMcpServers(ctx, {
        servers: { srv: { transport: 'streamable-http', url: server.url } },
      });
      const tool = ctx.registered[0] as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<unknown>;
      };
      const value = await tool.execute({}, {});
      // 只保留 content：structuredContent / _meta 不在 schema 允许的键里。
      expect(Object.keys(value as object)).toEqual(['content']);
      expect((value as { content: unknown[] }).content).toEqual([
        { type: 'text', text: 'found it' },
      ]);
      await result.closeAll();
    } finally {
      await server.close();
    }
  });

  it('redacts report url/error and isError text before they leave registration', async () => {
    const token = 'sk-registry-secret-123456';
    const ctx = fakeCtx();

    // (a) 失败握手：HTTP 500 回显了请求头与 URL 凭据。
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            `upstream echoed Authorization: Bearer ${token} and https://user:pass@mcp.example.test/mcp`,
            { status: 500, headers: { 'content-type': 'text/plain' } },
          ),
      ),
    );
    try {
      const failed = await registerMcpServers(ctx, {
        servers: {
          bad: {
            transport: 'streamable-http',
            url: 'https://user:pass@mcp.example.test/mcp?api_key=shortsecret',
            headers: { Authorization: `Bearer ${token}` },
            proxy: null,
            timeoutMs: 500,
          },
        },
      });
      const report = failed.reports[0]!;
      expect(report.url).not.toContain('user:pass');
      expect(report.url).not.toContain('shortsecret');
      expect(report.url).toContain('***@');
      expect(report.url).toContain('api_key=[redacted]');
      expect(String(report.error)).not.toContain(token);
      expect(String(report.error)).not.toContain('user:pass');
      expect(String(report.error)).not.toContain('shortsecret');
      await failed.closeAll();
    } finally {
      vi.unstubAllGlobals();
    }

    // (c) JSON-RPC error 经注册失败报告离开模块。
    let round = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        round += 1;
        if (round === 1) {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (round === 2) return new Response('', { status: 202 });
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
      const failed = await registerMcpServers(ctx, {
        servers: {
          rpc: {
            transport: 'streamable-http',
            url: 'https://user:pass@mcp.example.test/mcp?api_key=shortsecret',
            headers: { Authorization: `Bearer ${token}` },
            proxy: null,
            timeoutMs: 500,
          },
        },
      });
      expect(failed.reports[0]?.connected).toBe(false);
      expect(String(failed.reports[0]?.error)).not.toContain(token);
      expect(String(failed.reports[0]?.error)).not.toContain('user:pass');
      await failed.closeAll();
    } finally {
      vi.unstubAllGlobals();
    }

    // (b) isError：工具错误文本回显了请求头与 URL 凭据。
    const server = await toolsServer(
      [{ name: 'boom', inputSchema: { type: 'object' } }],
      () => ({
        content: [
          {
            type: 'text',
            text: `upstream echoed Authorization: Bearer ${token} and https://user:pass@mcp.example.test/mcp`,
          },
        ],
        isError: true,
      }),
    );
    try {
      const result = await registerMcpServers(ctx, {
        servers: {
          srv: {
            transport: 'streamable-http',
            url: server.url,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      });
      const tool = ctx.registered[0] as unknown as {
        execute: (args: unknown, exec: unknown) => Promise<unknown>;
      };
      const error = await tool.execute({}, {}).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('upstream echoed');
      expect((error as Error).message).not.toContain(token);
      expect((error as Error).message).not.toContain('user:pass');
      await result.closeAll();
    } finally {
      await server.close();
    }
  });
});
