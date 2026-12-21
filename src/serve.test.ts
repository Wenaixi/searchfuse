import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { idleExitDelayMs, runtimePath, startServe, toSearxngShape, type ServeHandle } from './serve.ts';
import { cleanupTempDirs, withTempHome } from './testing/helpers.ts';
/**
 * 用 node:http 打本地服务，而不是全局 `fetch`。
 *
 * `vi.stubGlobal('fetch', ...)` 会把测试进程里的全局 fetch 一起换掉，于是测试
 * 自己发的 HTTP 请求也走桩、根本到不了服务端。要验真实端点就必须绕开它。
 */
function httpGet(
  port: number,
  pathAndQuery: string,
  token: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathAndQuery, method: 'GET', headers: { authorization: `Bearer ${token}` } },
      (res) => {
        let body = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const handles: ServeHandle[] = [];

/**
 * 轮询直到该端口拒绝连接（服务真的关掉了），或超时。
 *
 * 用裸 TCP 连而不是 http 请求：判据只是「监听还在不在」，而 http 客户端的
 * keep-alive 会把一个已经 close 的服务的旧连接当成还活着。
 */
function waitForPortClosed(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.once('connect', () => {
        socket.destroy();
        if (Date.now() >= deadline) {
          resolve(false);
          return;
        }
        setTimeout(attempt, 100);
      });
      socket.once('error', () => {
        socket.destroy();
        resolve(true);
      });
    };
    attempt();
  });
}

/**
 * 服务启动时会无条件写 `~/.searchfuse/runtime.json`（见 startServe 的
 * listening 回调）。不把 HOME 指到临时目录，整个文件里的用例都会往主人
 * 真实的 `.searchfuse` 里写一个 runtime.json——虽然 close() 会按 pid 删回
 * 自己那份、config/serve-token 不受影响，但测试不该碰生产状态目录。
 *
 * 整个文件共用一份临时 home：同一个用例里可能起多个服务，各建一个目录会让
 * 后起的服务与先起的互相看不见身份。
 */
const tempHome = withTempHome();

afterEach(async () => {
  for (const handle of handles.splice(0)) {
    await handle.close();
  }
});

afterAll(() => {
  tempHome.restore();
  cleanupTempDirs();
});

/** 起一个服务，端口 0 让内核分配，避免测试之间抢 7799。 */
async function start(options: Partial<Parameters<typeof startServe>[0]> = {}): Promise<{
  handle: ServeHandle;
  base: string;
}> {
  const handle = await startServe({
    port: 0,
    token: 'test-token',
    idleExitSeconds: 0,
    // 默认不真的去搜网：测试只关心协议形状。
    search: (async () => ({
      mode: 'search',
      query: 'q',
      url: null,
      results: [
        {
          source: 'web',
          requestedSource: 'web',
          engine: 'tavily,exa',
          status: 'ok',
          warnings: [],
          attempts: [],
          durationSeconds: 1,
          items: [{ title: 'T', url: 'https://example.com/1', snippet: 'S' }],
        },
      ],
      meta: { generatedAt: new Date().toISOString(), durationSeconds: 1 },
    })) as never,
    ...options,
  });
  handles.push(handle);
  return { handle, base: `http://127.0.0.1:${handle.port}` };
}

describe('serve', () => {
  it('/healthz 免鉴权，便于就绪探测', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('OK');
  });

  it('其它端点缺 token 时 401', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/search?q=x`);
    expect(res.status).toBe(401);
  });

  it('长度不同的 token 返回 401 而不是让常量时间比较抛异常', async () => {
    // timingSafeEqual 要求两段等长；长度判据必须在它之前。
    const { base } = await start();
    const res = await fetch(`${base}/search?q=x`, {
      headers: { authorization: 'Bearer short' },
    });
    expect(res.status).toBe(401);
  });

  it('/search 带 token 时返回 SearXNG 形状', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/search?q=x`, { headers: { authorization: 'Bearer test-token' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.results).toBeDefined();
    expect(body.answers).toBeDefined();
    // omp 依赖这个字段保真上游原因，缺了会退化成泛化错误。
    expect(body.unresponsive_engines).toBeDefined();
  });

  it('/search 命中时 localHits 增加', async () => {
    const { handle, base } = await start();
    expect(handle.localHits()).toBe(0);
    await fetch(`${base}/search?q=x`, { headers: { authorization: 'Bearer test-token' } });
    expect(handle.localHits()).toBe(1);
  });

  it('/__stats 反映 localHits，且需要鉴权', async () => {
    const { base } = await start();
    const unauth = await fetch(`${base}/__stats`);
    expect(unauth.status).toBe(401);
    const res = await fetch(`${base}/__stats`, { headers: { authorization: 'Bearer test-token' } });
    const body = (await res.json()) as { localHits: number };
    expect(body.localHits).toBe(0);
  });

  it('/config 返回启用的引擎名，供 omp 解析快捷名', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/config`, { headers: { authorization: 'Bearer test-token' } });
    const body = (await res.json()) as { engines: Array<{ name: string }> };
    expect(Array.isArray(body.engines)).toBe(true);
  });

  it.each(['1.5', '5000000000', 'Infinity', '1e3', '5.0', '0x10', '%205'])(
    '非法 timeout（%s）回 400 且不调用 search',
    async (raw) => {
      // AbortSignal.timeout 只收整数且不超过 4294967295：早先只判「有限正数」，
      // 非法值在深处抛 RangeError，最终伪装成一次引擎失败（500）。
      // 后四个是 Number() 会接受、而 kernel/CLI 的 parsePositiveInt 拒绝的形态：
      // 同一个参数在两个入口必须同一判据。'%205' 解码后是 ' 5'。
      const search = vi.fn();
      const { base } = await start({ search: search as never });
      const res = await fetch(`${base}/v1/search?q=x&timeout=${raw}`, {
        headers: { authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(400);
      expect(search).not.toHaveBeenCalled();
    },
  );

  it.each(['/search?q=', '/search'])(
    '空 q 在 %s 上是 400，而不是跑完整条引擎链再回 500',
    async (endpoint) => {
      const search = vi.fn();
      const { base } = await start({ search: search as never });
      const res = await fetch(`${base}${endpoint}`, {
        headers: { authorization: 'Bearer test-token' },
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error?: string };
      expect(body.error).toBe('missing q');
      // 参数错误绝不能被交给引擎链：那会把每个引擎的失败伪装成服务端故障。
      expect(search).not.toHaveBeenCalled();
    },
  );

  it('非法 timeout 在 /search 上同样回 400', async () => {
    const search = vi.fn();
    const { base } = await start({ search: search as never });
    const res = await fetch(`${base}/search?q=x&timeout=1.5`, {
      headers: { authorization: 'Bearer test-token' },
    });
    expect(res.status).toBe(400);
    expect(search).not.toHaveBeenCalled();
  });

  it('未知路径 404', async () => {
    const { base } = await start();
    const res = await fetch(`${base}/nope`, { headers: { authorization: 'Bearer test-token' } });
    expect(res.status).toBe(404);
  });

  it('半开连接不会把 close 永久卡住', async () => {
    // 只发半截请求头、不发结尾空行：Node 认为这条连接上有一个在途请求，
    // server.close 只停止接受新连接，不会主动断它。旧实现只等 close 回调，
    // 于是空闲退出与 Ctrl+C 都被这一条连接卡死。
    const { handle } = await start();
    const accepted = new Promise<net.Socket>((resolve) => handle.server.once('connection', resolve));
    const socket = net.connect(handle.port, '127.0.0.1');
    // 服务端强断连接时客户端 socket 会收到 ECONNRESET；没有监听器会当成
    // 未处理的 error 事件把测试进程打掉。
    socket.on('error', () => undefined);
    const serverSide = await accepted;
    // 等到服务端真的收到这半截请求再关，否则「连接还是空闲的」，
    // closeIdleConnections 自然会关掉它，这条用例就测不到半开状态。
    const gotPartialRequest = new Promise<void>((resolve) => serverSide.once('data', () => resolve()));
    socket.write('GET / HTTP/1.1\r\nHost: x\r\n');
    await gotPartialRequest;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('close 被半开连接卡住了')), 4_000);
      });
      await Promise.race([handle.close(), timeout]);
    } finally {
      clearTimeout(timer);
      socket.destroy();
    }
  }, 10_000);

  it.each(['/v1/search?q=x', '/search?q=x'])(
    '客户端断开时中止 %s 的在途搜索',
    async (endpoint) => {
      // 客户端断开后若不通知搜索层，它会跑满整轮预算：常驻 serve 里每个
      // 被放弃的请求都白占引擎额度与并发。
      let captured: AbortSignal | undefined;
      const { handle } = await start({
        search: ((options: { signal?: AbortSignal }) => {
          captured = options.signal;
          // 永不落定：这条用例只观察取消信号；落定后往已销毁的响应上写
          // 反而会制造与本次修复无关的错误。
          return new Promise(() => {});
        }) as never,
      });
      const req = http.request({
        host: '127.0.0.1',
        port: handle.port,
        path: endpoint,
        headers: { authorization: 'Bearer test-token' },
      });
      // destroy 必然让客户端收到 ECONNRESET，这是预期。
      req.on('error', () => undefined);
      req.end();
      await vi.waitFor(() => expect(captured).toBeDefined());
      expect(captured!.aborted).toBe(false);
      req.destroy();
      await vi.waitFor(() => expect(captured!.aborted).toBe(true));
    },
  );
});

// 让位关闭（main.ts 的收敛分支）必须把被自己覆盖的 runtime.json 还回去：
// 先起的实例还在服务，文件却消失，文件优先的客户端就暂时找不到它。
describe('让位关闭时的 runtime.json 还原', () => {
  it('把被覆盖的更早实例登记还回去，close 不再删它', async () => {
    const file = runtimePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const earlier = {
      port: 12345,
      pid: 999999,
      fingerprint: 'earlier-fingerprint',
      startedAt: '2026-01-01T00:00:00.000Z',
      version: '0.0.1',
      token: 'earlier-token',
    };
    fs.writeFileSync(file, JSON.stringify(earlier));
    try {
      const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 0 });
      // 后起实例启动时覆盖了先起实例的登记。
      const ours = JSON.parse(fs.readFileSync(file, 'utf-8'));
      expect(ours.port).toBe(handle.port);
      expect(ours.pid).toBe(process.pid);
      // 让位：先还原，再关闭（与 main.ts 的顺序一致）。
      handle.restoreRuntimeFile();
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(earlier);
      await handle.close();
      // close 按 pid 判归属：这份属于更早的实例，不能再删。
      expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(earlier);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it('原来没有 runtime.json 时，让位还原把它删掉', async () => {
    const file = runtimePath();
    fs.rmSync(file, { force: true });
    const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 0 });
    expect(fs.existsSync(file)).toBe(true);
    handle.restoreRuntimeFile();
    expect(fs.existsSync(file)).toBe(false);
    await handle.close();
    expect(fs.existsSync(file)).toBe(false);
  });
});

// 配置读坏时在途计数必须归零。
//
// 两个端点都是「先 inFlight += 1 再读配置」，而 loadConfigFile 对坏 JSON
// 会抛、外层只负责回 400：没有路径把计数减回去，scheduleIdleExit 在
// inFlight>0 时也不再排计时器，空闲退出就被永久关死了。
describe('坏配置请求不会关死空闲退出', () => {
  it.each(['/v1/search?q=probe', '/search?q=probe'])(
    '一次 400 之后端口仍按空闲退出：%s',
    async (endpoint) => {
      const configFile = path.join(tempHome.home, '.searchfuse', 'config.json');
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, '{ half written');
      try {
        const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 1 });
        handles.push(handle);
        const res = await httpGet(handle.port, endpoint, 'test-token');
        expect(res.status).toBe(400);
        // 空闲计时 = idleExitSeconds*1000 + 2 秒确认窗 = 3 秒；4 秒内必须关。
        // 未修时 inFlight 永久为 1，端口不会关闭，这里超时变红。
        expect(await waitForPortClosed(handle.port, 4_000)).toBe(true);
      } finally {
        fs.rmSync(configFile, { force: true });
      }
    },
    15_000,
  );
});

// 空 q 的 400 早退曾经把空闲计时器清掉却不重排。
//
// /v1/search 先登记在途并调用 scheduleIdleExit（它无条件 clearTimeout），
// 再校验 q；空 q 分支只把计数减回去、没有重新排计时器，于是这一次参数错误
// 就把空闲退出永久关死了。/search 把 q 校验放在登记之前，没有这个问题。
describe('参数错误的 400 不会关死空闲退出', () => {
  it('一次 /v1/search 空 q 的 400 之后端口仍按空闲退出', async () => {
    const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 1 });
    handles.push(handle);
    const res = await httpGet(handle.port, '/v1/search?q=', 'test-token');
    expect(res.status).toBe(400);
    // 空闲计时 = idleExitSeconds*1000 + 2 秒确认窗 = 3 秒；4 秒内必须关。
    // 未修时计时器永远不重排，端口不会关闭，这里超时变红。
    expect(await waitForPortClosed(handle.port, 4_000)).toBe(true);
  }, 15_000);
});

describe('空闲退出的计时器上限', () => {
  it('超过计时器上限的秒数被夹到上限，不会溢出成 1ms 立刻退出', async () => {
    // setTimeout 的上限是 2^31-1 毫秒；3_000_000 秒（约 34.7 天）远超它。
    // 未夹取时 Node 把延迟截成 1ms，服务监听后几乎立刻关掉。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 3_000_000 });
      handles.push(handle);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await httpGet(handle.port, '/healthz', 'test-token')).status).toBe(200);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  it('配置里是字符串时服务不会启动即退出', async () => {
    // 手改的 JSON 可以是 "idleExitSeconds": "abc"。它乘出来是 NaN，
    // 未处理时同样按 1ms 排计时器。
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const handle = await startServe({
        port: 0,
        token: 'test-token',
        idleExitSeconds: 'abc' as unknown as number,
      });
      handles.push(handle);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await httpGet(handle.port, '/healthz', 'test-token')).status).toBe(200);
    } finally {
      warn.mockRestore();
    }
  }, 15_000);

  it('延迟判据：非法与关闭值不排计时器，超大值夹到上限', () => {
    expect(idleExitDelayMs('abc')).toBeUndefined();
    expect(idleExitDelayMs(Number.NaN)).toBeUndefined();
    expect(idleExitDelayMs(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(idleExitDelayMs(0)).toBeUndefined();
    expect(idleExitDelayMs(-1)).toBeUndefined();
    expect(idleExitDelayMs(1)).toBe(3000);
    expect(idleExitDelayMs(3_000_000)).toBe(2_147_483_647);
  });
});

// 这一组守的是「端点有没有把冷却控制器传进 runSearch」。
//
// 为什么必须从 HTTP 端点打进去，而不是直接调 runSearch：0.1.1 的缺口恰恰
// 在端点这一层——`startServe` 传了 config 却没传 cooldown，三端（含 omp）
// 跑在生产上，state.json 永远是空的。直接调 runSearch 并手动塞一个控制器，
// 无论端点接线与否都会绿，那是假守护（「只验参数传了，不验参数进了真实链路」）。
describe('端点把冷却控制器接进真实链路', () => {
  // 复用文件级临时 home：整份测试文件的所有服务都落在同一个隔离目录里，
  // 谁都不会碰主人真实的 ~/.searchfuse。这里只清状态文件，不重建 home。
  const stateDir = path.join(tempHome.home, '.searchfuse');

  afterEach(async () => {
    vi.unstubAllGlobals();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });

  it('/search 命中额度墙时把冷却写进该 home 的 state.json', async () => {
    // 只留 firecrawl 一个融合引擎，并让它的额度检查必然失败。
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'config.json'),
      JSON.stringify({
        aggregate: { mode: 'rrf' },
        engines: {
          firecrawl: {},
          exa: { enabled: false },
          keenable: { enabled: false },
          anysearch: { enabled: false },
          youcom: { enabled: false },
          'antigravity-cli': { enabled: false },
        },
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({}),
        text: async () => '{"error":"You have run out of credits","reason":"credits"}',
      })),
    );

    // 刻意不传 search：让端点走它自己的 runSearch，那条接线才在射程内。
    const handle = await startServe({
      port: 0,
      token: 'test-token',
      idleExitSeconds: 0,
    });
    handles.push(handle);

    // **必须用 node:http 发请求，不能用自己的 `fetch`。** 上面的 stubGlobal
    // 把全局 fetch 换成了假响应，测试里再调 fetch 拿到的就是那个 402 桩，
    // 请求根本不会到达服务端——整条守护会变成「断言自己造的假象」。
    const res = await httpGet(handle.port, '/search?q=probe', 'test-token');
    expect(res.status).toBeGreaterThanOrEqual(400);

    const stateFile = path.join(stateDir, 'state.json');
    expect(fs.existsSync(stateFile), '端点没有把冷却落盘，接线断了').toBe(true);
    const recorded = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as {
      engineCooldowns?: Record<string, unknown>;
    };
    // 无密钥引擎记在引擎级键上（没有 key 可轮换）。
    expect(recorded.engineCooldowns?.firecrawl).toBeDefined();
  }, 30_000);

  // `/v1/search` 才是 omp 真正走的路径（见 omp/extension.ts 的 toServeRequest），
  // `/search` 只是 SearXNG 兼容壳。两条各自有一份 cooldown 接线，一条绿不代表
  // 另一条接上了——这正是 0.1.1 那个缺口的形态。
  it('/v1/search 也把冷却写进 state.json', async () => {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(stateDir, 'config.json'),
      JSON.stringify({
        aggregate: { mode: 'rrf' },
        engines: {
          exa: { enabled: false },
          keenable: { enabled: false },
          anysearch: { enabled: false },
          youcom: { enabled: false },
          'antigravity-cli': { enabled: false },
        },
      }),
    );

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        json: async () => ({}),
        text: async () => '{"error":"You have run out of credits","reason":"credits"}',
      })),
    );

    const handle = await startServe({ port: 0, token: 'test-token', idleExitSeconds: 0 });
    handles.push(handle);

    const res = await httpGet(handle.port, '/v1/search?q=probe', 'test-token');
    expect(res.status).toBeGreaterThanOrEqual(400);

    const stateFile = path.join(stateDir, 'state.json');
    expect(fs.existsSync(stateFile), '/v1/search 没有把冷却落盘，接线断了').toBe(true);
    const recorded = JSON.parse(fs.readFileSync(stateFile, 'utf-8')) as {
      engineCooldowns?: Record<string, unknown>;
    };
    // 无密钥引擎记在引擎级键上（没有 key 可轮换）。
    expect(recorded.engineCooldowns?.firecrawl).toBeDefined();
  }, 30_000);

});

describe('toSearxngShape', () => {
  it('把聚合结果映射成 SearXNG 字段，缺 url 的条目丢弃', () => {
    const shaped = toSearxngShape(
      {
        results: [
          {
            engine: 'tavily,exa',
            summary: 'Fused 2 results',
            items: [
              { title: 'A', url: 'https://a.example', snippet: 'sa' },
              { title: 'no url' },
              { url: 'https://b.example', summary: 'sb' },
            ],
            attempts: [{ engine: 'exa', error: 'quota' }],
          },
        ],
      },
      'q',
    );
    expect(shaped.results).toHaveLength(2);
    expect(shaped.results[0]!.url).toBe('https://a.example');
    expect(shaped.results[0]!.engine).toBe('tavily,exa');
    expect(shaped.results[1]!.content).toBe('sb');
    expect(shaped.answers).toEqual(['Fused 2 results']);
    // 失败的引擎必须带出来。
    expect(shaped.unresponsive_engines).toEqual([['exa', 'quota']]);
  });

  it('空结果时 unresponsive_engines 仍带出原因', () => {
    const shaped = toSearxngShape(
      { results: [{ items: [], attempts: [{ engine: 'tavily', error: 'boom' }] }] },
      'q',
    );
    expect(shaped.results).toEqual([]);
    expect(shaped.unresponsive_engines).toEqual([['tavily', 'boom']]);
  });

  it('融合模式下 attempts 为空，失败原因从 uncertainty 补出来', () => {
    // `buildFusedResult` 返回的就是这个形状：attempts 恒为 []，
    // 失败与跳过全在 uncertainty 里（形如 "tavily: 超时" 的整行文字）。
    // 只读 attempts 的话这份列表永远为空，omp 拿不到任何上游原因。
    const shaped = toSearxngShape(
      {
        results: [
          {
            engine: 'tavily,exa',
            status: 'degraded',
            items: [],
            attempts: [],
            uncertainty: [
              'exa: timed out after 8000ms',
              'firecrawl: 处于冷却期，本次未参与（配额恢复后自动回归）',
              'no eligible engine left',
            ],
          },
        ],
      },
      'q',
    );
    // 每条都要保留：能拆出引擎名的拆成二元组，拆不出的整行兜底。
    expect(shaped.unresponsive_engines).toEqual([
      ['exa', 'timed out after 8000ms'],
      ['firecrawl', '处于冷却期，本次未参与（配额恢复后自动回归）'],
      ['searchfuse', 'no eligible engine left'],
    ]);
  });

  it('attempts 有内容时以它为准，不重复读 uncertainty', () => {
    // 两种模式的失败信息不该叠加：链式已经给了精确的 [engine, error]，
    // 再拿 uncertainty 拼一遍会让同一个失败出现两次。
    const shaped = toSearxngShape(
      {
        results: [
          {
            items: [],
            attempts: [{ engine: 'tavily', error: 'boom' }],
            uncertainty: ['tavily: boom'],
          },
        ],
      },
      'q',
    );
    expect(shaped.unresponsive_engines).toEqual([['tavily', 'boom']]);
  });
});
