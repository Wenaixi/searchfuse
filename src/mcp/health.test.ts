import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkMcpHealth,
  probeConfigOf,
  probeMcpServer,
  usableMcpNames,
} from './health.ts';
import type { McpServerConfig } from './protocol.ts';
import { listenOnSafePort } from '../testing/helpers.ts';

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 起一个假 MCP server；`behave` 决定它对握手与工具列表的回应。 */
function fakeServer(
  behave: 'healthy' | 'reject-tools',
  options: { requireAuth?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        // 要求鉴权的端点：没有正确的 Authorization 就拒绝握手，
        // 模拟真实世界里需要 API key 的 MCP 服务端。
        if (options.requireAuth !== undefined && req.headers.authorization !== options.requireAuth) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const body = Buffer.concat(chunks).toString('utf8');
        let message: { method?: string; id?: unknown } = {};
        try {
          message = JSON.parse(body);
        } catch {
          res.writeHead(202).end();
          return;
        }
        if (message.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake', version: '1' },
              },
            }),
          );
          return;
        }
        if (message.method === 'notifications/initialized') {
          res.writeHead(202).end();
          return;
        }
        if (message.method === 'tools/list') {
          if (behave === 'reject-tools') {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -1, message: 'nope' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202).end();
      });
    });
    servers.push(server);
    listenOnSafePort(server).then(
      (port) => resolve(`http://127.0.0.1:${port}/mcp`),
      reject,
    );
  });
}

const config = (url: string): McpServerConfig => ({ transport: 'streamable-http', url, enabled: true });

describe('probeMcpServer', () => {
  it('能完成握手与 tools/list 的 server 判为可用', async () => {
    const url = await fakeServer('healthy');
    const health = await probeMcpServer(config(url));
    expect(health.ok).toBe(true);
    expect(health.fromCache).toBe(false);
  });

  it('tools/list 失败的 server 判为不可用并带出原因', async () => {
    const url = await fakeServer('reject-tools');
    const health = await probeMcpServer(config(url));
    expect(health.ok).toBe(false);
    expect(health.reason).toBeTruthy();
  });

  it('连不上的 server 判为不可用，不抛错', async () => {
    // 端口 1 上没有东西监听。
    const health = await probeMcpServer(config('http://127.0.0.1:1/mcp'));
    expect(health.ok).toBe(false);
    expect(health.reason).toBeTruthy();
  });
});

describe('probeConfigOf', () => {
  it('带齐 headers、proxy、transport 与超时，让探测与真正注册同参数', async () => {
    // 早先 hosts sync 只构造 {transport,url,timeoutMs}：要求鉴权的服务端
    // 永远探测失败，随后从 omp 配置里被剔除。
    const url = await fakeServer('healthy', { requireAuth: 'Bearer secret' });
    const withAuth = probeConfigOf({ transport: 'streamable-http', url, headers: { Authorization: 'Bearer secret' } });
    expect(await probeMcpServer(withAuth)).toMatchObject({ ok: true });

    const withoutAuth = probeConfigOf({ transport: 'streamable-http', url });
    expect((await probeMcpServer(withoutAuth)).ok).toBe(false);

    expect(probeConfigOf({ url, proxy: null, timeoutMs: 1234, headers: { a: 'b' } })).toEqual({
      transport: 'streamable-http',
      url,
      headers: { a: 'b' },
      proxy: null,
      timeoutMs: 1234,
    });
  });

  it('忽略非法的 headers 形状与缺省 url', () => {
    expect(probeConfigOf({ url: 'https://x', headers: ['not', 'a', 'map'] })).toEqual({
      transport: 'streamable-http',
      url: 'https://x',
    });
    expect(probeConfigOf({ headers: { a: 'b' } }).url).toBe('');
    // 三态代理：undefined 不写进配置（交给环境变量），字符串与 null 原样保留。
    expect('proxy' in probeConfigOf({ url: 'https://x' })).toBe(false);
    expect(probeConfigOf({ url: 'https://x', proxy: 'http://127.0.0.1:7890' }).proxy).toBe(
      'http://127.0.0.1:7890',
    );
  });
});

describe('checkMcpHealth', () => {
  function cacheFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-mcp-health-'));
    tempDirs.push(dir);
    return path.join(dir, 'mcp-health.json');
  }

  it('并发探测多个 server，可用与不可用分开报告', async () => {
    const good = await fakeServer('healthy');
    const bad = 'http://127.0.0.1:1/mcp';
    const result = await checkMcpHealth(
      { good: config(good), bad: config(bad) },
      { cachePath: cacheFile() },
    );
    expect(result.good?.ok).toBe(true);
    expect(result.bad?.ok).toBe(false);
    expect(usableMcpNames(result)).toEqual(['good']);
  });

  it('缓存期内复用结论，不重复探测', async () => {
    const url = await fakeServer('healthy');
    const file = cacheFile();
    const first = await checkMcpHealth({ srv: config(url) }, { cachePath: file, now: 1000 });
    expect(first.srv?.fromCache).toBe(false);
    // 同一个时间戳再查一次：应该来自缓存。
    const second = await checkMcpHealth({ srv: config(url) }, { cachePath: file, now: 1000 });
    expect(second.srv?.fromCache).toBe(true);
    expect(second.srv?.ok).toBe(true);
  });

  it('缓存过期后重新探测', async () => {
    const url = await fakeServer('healthy');
    const file = cacheFile();
    await checkMcpHealth({ srv: config(url) }, { cachePath: file, now: 1000, maxAgeMs: 100 });
    const later = await checkMcpHealth({ srv: config(url) }, { cachePath: file, now: 5000, maxAgeMs: 100 });
    expect(later.srv?.fromCache).toBe(false);
  });

  it('连接参数变了就不再复用旧结论', async () => {
    // 缓存原先只按 server 名做键：改完 url/headers 后 5 分钟内仍拿旧结论，
    // 且没有任何提示。这里先缓存一条失败，再把同一个名字指向健康端点。
    const bad = 'http://127.0.0.1:1/mcp';
    const good = await fakeServer('healthy');
    const file = cacheFile();

    const first = await checkMcpHealth({ srv: config(bad) }, { cachePath: file, now: 1000 });
    expect(first.srv?.ok).toBe(false);

    const second = await checkMcpHealth({ srv: config(good) }, { cachePath: file, now: 1000 });
    expect(second.srv?.fromCache).toBe(false);
    expect(second.srv?.ok).toBe(true);

    // 形状不变时仍命中缓存，不白白重探。
    const third = await checkMcpHealth({ srv: config(good) }, { cachePath: file, now: 1000 });
    expect(third.srv?.fromCache).toBe(true);
  });

  it('只改 headers 也视为形状变化', async () => {
    // 鉴权头决定探测成败，它必须进指纹；只按 url 判会漏掉这一类。
    const url = await fakeServer('healthy', { requireAuth: 'Bearer secret' });
    const file = cacheFile();
    const withoutAuth: McpServerConfig = { transport: 'streamable-http', url };
    const withAuth: McpServerConfig = { ...withoutAuth, headers: { Authorization: 'Bearer secret' } };

    expect((await checkMcpHealth({ srv: withoutAuth }, { cachePath: file, now: 1000 })).srv?.ok).toBe(
      false,
    );
    const after = await checkMcpHealth({ srv: withAuth }, { cachePath: file, now: 1000 });
    expect(after.srv?.fromCache).toBe(false);
    expect(after.srv?.ok).toBe(true);
  });

  it('shape 只存 headers 的哈希，不把凭据原文写进缓存文件', async () => {
    // shape 是纯比较用的指纹，却曾把 headers 原文写进可分享的
    // mcp-health.json：协议层已做 redactSecrets，缓存里又留了一份明文副本。
    const url = await fakeServer('healthy', { requireAuth: 'Bearer sk-test' });
    const file = cacheFile();
    const authed: McpServerConfig = {
      transport: 'streamable-http',
      url,
      headers: { Authorization: 'Bearer sk-test' },
    };
    await checkMcpHealth({ srv: authed }, { cachePath: file, now: 1000 });
    const first = fs.readFileSync(file, 'utf-8');
    expect(first).not.toContain('sk-test');
    expect(first).not.toContain('Bearer');

    // 同一配置得到同一 shape：第二次命中缓存，不重新 probe。
    const second = await checkMcpHealth({ srv: authed }, { cachePath: file, now: 1000 });
    expect(second.srv?.fromCache).toBe(true);

    // headers 值不同则 shape 不同：必须重新 probe。
    const rotated: McpServerConfig = {
      ...authed,
      headers: { Authorization: 'Bearer sk-other' },
    };
    const third = await checkMcpHealth({ srv: rotated }, { cachePath: file, now: 1000 });
    expect(third.srv?.fromCache).toBe(false);
    const beforeShape = (JSON.parse(first) as Record<string, { shape?: string }>).srv?.shape;
    const afterShape = (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, { shape?: string }>)
      .srv?.shape;
    expect(beforeShape).toBeTruthy();
    expect(afterShape).not.toBe(beforeShape);
  });

  it('shape 不把 url 与 proxy 的 userinfo 原文写进缓存，且凭据变化仍使缓存失效', async () => {
    const file = cacheFile();
    const srv: McpServerConfig = {
      transport: 'streamable-http',
      url: 'https://urluser:urlpass@127.0.0.1:1/mcp',
      proxy: 'http://proxyuser:proxypass@127.0.0.1:1',
      headers: { Authorization: 'Bearer sk-test' },
    };
    await checkMcpHealth({ srv }, { cachePath: file, now: 1000 });
    const shapeOfCache = () =>
      (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, { shape?: unknown }>).srv
        ?.shape;
    const firstShape = shapeOfCache();
    expect(typeof firstShape).toBe('string');
    for (const secret of ['urluser', 'urlpass', 'proxyuser', 'proxypass', 'sk-test', '://']) {
      expect(String(firstShape)).not.toContain(secret);
    }

    // 同一配置仍命中缓存。
    const second = await checkMcpHealth({ srv }, { cachePath: file, now: 1000 });
    expect(second.srv?.fromCache).toBe(true);

    // 只改 url 的密码也必须改变 shape（不能先掩码再哈希）。
    const rotatedUrl = { ...srv, url: 'https://urluser:urlpass2@127.0.0.1:1/mcp' };
    const third = await checkMcpHealth({ srv: rotatedUrl }, { cachePath: file, now: 1000 });
    expect(third.srv?.fromCache).toBe(false);
    const urlShape = shapeOfCache();
    expect(urlShape).not.toBe(firstShape);

    // 只改 proxy 的密码同样改变 shape。
    const rotatedProxy = {
      ...srv,
      url: rotatedUrl.url,
      proxy: 'http://proxyuser:proxypass2@127.0.0.1:1',
    };
    const fourth = await checkMcpHealth({ srv: rotatedProxy }, { cachePath: file, now: 1000 });
    expect(fourth.srv?.fromCache).toBe(false);
    expect(shapeOfCache()).not.toBe(urlShape);
  });

  it('health reason does not keep credentials echoed by the server', async () => {
    const token = 'sk-mcp-health-secret-123456';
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
              message: `echo Bearer ${token} and https://user:pass@mcp.example.test/mcp?api_key=shortsecret`,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }),
    );
    const file = cacheFile();
    try {
      const srv: McpServerConfig = {
        transport: 'streamable-http',
        url: 'https://user:pass@mcp.example.test/mcp?api_key=shortsecret',
        proxy: null,
        headers: { Authorization: `Bearer ${token}` },
      };
      await checkMcpHealth({ srv }, { cachePath: file, now: 1000 });
      const reason = (JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, { reason?: unknown }>)
        .srv?.reason;
      expect(typeof reason).toBe('string');
      expect(String(reason)).toContain('echo');
      expect(String(reason)).not.toContain(token);
      expect(String(reason)).not.toContain('user:pass');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('缓存文件损坏时当作没有缓存，不影响探测', async () => {
    const url = await fakeServer('healthy');
    const file = cacheFile();
    fs.writeFileSync(file, '{broken');
    const result = await checkMcpHealth({ srv: config(url) }, { cachePath: file });
    expect(result.srv?.ok).toBe(true);
  });
});
