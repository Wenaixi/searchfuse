// DNS 重绑定回归：预检通过后，连接必须钉在已校验地址，不能再解析到本机。
// 独立成文件是为了不继承 native-fetch.test.ts 的 undici 测试转发桩。
import * as http from 'node:http';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenOnSafePort } from '../testing/helpers.ts';
import { nativeFetchProvider } from './native-fetch.ts';

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));
const require = createRequire(import.meta.url);
const dnsCallback = require('node:dns') as typeof import('node:dns');

describe('native 抓取：DNS 预检与连接钉定', () => {
  let server: http.Server | undefined;
  let hits = 0;
  const originalLookup = dnsCallback.lookup;
  const savedProxyEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    lookupMock.mockReset();
    hits = 0;
    for (const key of Object.keys(process.env)) {
      if (/^(http_proxy|https_proxy|all_proxy|no_proxy|node_use_env_proxy)$/i.test(key)) {
        savedProxyEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
  });

  afterEach(async () => {
    dnsCallback.lookup = originalLookup;
    for (const [key, value] of savedProxyEnv) {
      if (value !== undefined) process.env[key] = value;
    }
    savedProxyEnv.clear();
    vi.unstubAllGlobals();
    if (server) {
      await new Promise<void>((done) => {
        server!.closeAllConnections?.();
        server!.close(() => done());
      });
      server = undefined;
    }
  });

  it('DNS 预检通过后连接钉到已校验地址，不再命中本机重绑定桩', async () => {
    server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('PRIVATE-HIT');
    });
    const port = await listenOnSafePort(server);
    const host = 'rebind.example.test';
    // 预检：公网文档段 TEST-NET-2（不可路由），不会被误判成私有。
    lookupMock.mockResolvedValue([{ address: '198.51.100.10', family: 4 }]);
    // 模拟旧实现连接期再次解析：同一主机名被重绑定到回环地址。
    dnsCallback.lookup = ((hostname: string, options: unknown, callback?: unknown) => {
      let opts = options;
      let cb = callback;
      if (typeof options === 'function') {
        cb = options;
        opts = {};
      }
      if (hostname !== host) {
        return (originalLookup as (...args: unknown[]) => unknown).call(
          dnsCallback,
          hostname,
          opts,
          cb,
        );
      }
      const address = '127.0.0.1';
      const all = Boolean((opts as { all?: boolean } | undefined)?.all);
      if (all) return process.nextTick(cb as (...args: unknown[]) => void, null, [{ address, family: 4 }]);
      return process.nextTick(cb as (...args: unknown[]) => void, null, address, 4);
    }) as typeof dnsCallback.lookup;

    const outcome = await nativeFetchProvider
      .fetch!(`http://${host}:${port}/private`, {
        settings: {},
        timeoutMs: 400,
        allowPrivateNetwork: false,
      })
      .then(
        (out) => ({ ok: true as const, out }),
        (error: unknown) => ({ ok: false as const, error }),
      );

    // 故意不按固定耗时判定：只要没有命中本机桩即可；钉到不可路由地址会超时或连接失败。
    expect(outcome.ok, '预检公网、连接期被重绑到 127.0.0.1 时绝不能拿到本机响应').toBe(false);
    expect(hits).toBe(0);
    if (!outcome.ok) {
      expect(String((outcome.error as Error).message)).not.toContain('PRIVATE-HIT');
    }
  });
});
