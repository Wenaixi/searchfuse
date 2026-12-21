// native 抓取引擎的行为契约测试。用本地桩 HTTP 服务而不是打桩全局 fetch：
// 字节截断、charset 解码、跨域重定向这些语义都发生在「真实读响应流」这一层，
// 打桩会把整层跳过，测出来的是假绿。桩服务一律绑 127.0.0.1，Windows 上也能跑。
import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listenOnSafePort } from '../testing/helpers.ts';
import { nativeFetchProvider } from './native-fetch.ts';

// DNS 打桩只服务于「主机名解析到私有地址」那一类用例：本机网段预检是唯一
// 会在真实发请求之前看解析结果的地方，测试它必须能控制解析结果。
// 其余用例都用字面 IP（预检遇到 IP 字面量直接返回），不受影响。
const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock('dns/promises', () => ({ lookup: lookupMock }));
// 域名路径修复后由 undici 的 fetch + 钉定 Agent 发出；把它的传输转发给
// 本文件既有的 globalThis.fetch 桩，字面 IP 路径仍直接用全局 fetch。
vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return {
    ...actual,
    fetch: (...args: unknown[]) =>
      (globalThis.fetch as (...input: unknown[]) => Promise<Response>)(...args),
  };
});

/** 一个测试期内的桩服务，close 幂等。 */
interface StubServer {
  base: string;
  close: () => Promise<void>;
}

const openServers: StubServer[] = [];

async function startStub(handler: http.RequestListener): Promise<StubServer> {
  const server = http.createServer(handler);
  // 不用裸 listen(0)：系统临时端口可能落在 undici 的 badPorts 上，
  // 那样 fetch 会以 `bad port` 失败，且随端口随机、无法归因。
  const port = await listenOnSafePort(server);
  openServers.push({
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections?.();
        server.close(() => done());
      }),
  });
  return openServers.at(-1)!;
}

beforeEach(() => {
  lookupMock.mockReset();
  // 默认解析到公网地址：只有明确 opt-in 的用例才让解析结果落在私有段。
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  while (openServers.length > 0) {
    await openServers.pop()!.close();
  }
});

/** 抓一页的常用调用：默认放开本地网段，因为桩服务就在 127.0.0.1。 */
function fetchPage(
  url: string,
  overrides: { allowPrivateNetwork?: boolean; signal?: AbortSignal } = {},
) {
  return nativeFetchProvider.fetch!(url, {
    settings: {},
    timeoutMs: 5_000,
    allowPrivateNetwork: overrides.allowPrivateNetwork ?? true,
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  });
}

describe('nativeFetchProvider 注册形状', () => {
  it('声明 fetch 角色且不参与搜索', () => {
    expect(nativeFetchProvider.name).toBe('native');
    expect(nativeFetchProvider.roles).toEqual(['fetch']);
    expect(nativeFetchProvider.fetch).toBeTypeOf('function');
    expect(nativeFetchProvider.execute).toBeUndefined();
    expect(nativeFetchProvider.buildInvocation).toBeUndefined();
    expect(nativeFetchProvider.requirement).toMatch(/built in/i);
    expect(nativeFetchProvider.fetchRequirement).toMatch(/built in/i);
  });

  it('可用性只做本地检查，任何机器都可用', () => {
    expect(nativeFetchProvider.isAvailable({}, { PATH: '/nonexistent' }, 'fetch')).toBe(true);
  });
});

describe('native 抓取的行为', () => {
  it('200 + text/html 返回 kind html 与原始正文', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>标题</h1><p>正文内容</p></body></html>');
    });

    const result = await fetchPage(`${stub.base}/page.html`);

    expect(result.statusCode).toBe(200);
    expect(result.kind).toBe('html');
    // 复刻宿主语义：返回原始正文，不做可见文本抽取。
    expect(result.content).toContain('<h1>标题</h1>');
    expect(result.content).toContain('正文内容');
    expect(result.url).toBe(`${stub.base}/page.html`);
    expect(result.truncated).toBe(false);
  });

  it('200 + text/plain 返回 kind text', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('纯文本一行');
    });

    const result = await fetchPage(`${stub.base}/a.txt`);

    expect(result.statusCode).toBe(200);
    expect(result.kind).toBe('text');
    expect(result.content).toBe('纯文本一行');
  });

  it('404 是结果不是错误：statusCode 原样返回且不抛错', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>not found</body></html>');
    });

    const result = await fetchPage(`${stub.base}/missing`);

    expect(result.statusCode).toBe(404);
    expect(result.kind).toBe('html');
    expect(result.content).toContain('not found');
  });

  it('Content-Length 声明超过字节上限时立即拒绝', async () => {
    const stub = await startStub((_req, res) => {
      // 必须显式写 content-length：不写的话 Node 会改走 chunked，
      // 测到的就变成「流式截断」那条路径，这条用例就白写了。
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': '6000000',
      });
      res.end('A'.repeat(6_000_000));
    });

    await expect(fetchPage(`${stub.base}/declared.txt`)).rejects.toThrow(/超过上限/);
  });

  it('3 MB 的响应体在上限内：旧上限会拒绝，新上限照常读取', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': '3000000',
      });
      res.end('A'.repeat(3_000_000));
    });

    const result = await fetchPage(`${stub.base}/three-mb.txt`);

    // 旧上限 2 MB 会在声明检查处直接拒绝；新上限 5 MB 必须读进来。
    // 3 MB 字符超过 100k 字符上限，所以正文还会被字符截断，这是预期内的。
    expect(result.statusCode).toBe(200);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(100_000);
  });

  it('60k 字符的正文完整返回，不被旧的 50k 字符上限截断', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('字'.repeat(60_000));
    });

    const result = await fetchPage(`${stub.base}/sixty-k.txt`);

    expect(result.statusCode).toBe(200);
    expect(result.truncated).toBe(false);
    expect(result.content.length).toBe(60_000);
  });

  it('流式读超过字节上限时截断并置 truncated，而不是拒绝', async () => {
    const stub = await startStub((_req, res) => {
      // 分块写、不声明 content-length，走 chunked，强制命中流式截断路径。
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.write('A'.repeat(3_000_000));
      res.write('B'.repeat(3_000_000));
      res.end('C'.repeat(100_000));
    });

    const result = await fetchPage(`${stub.base}/chunked.txt`);

    expect(result.statusCode).toBe(200);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(100_000);
  });

  it('被字节上限截断的半截多字节字符不抛错', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      // 恰好写满字节上限，末位是 '中'（0xE4 0xB8 0xAD）的首字节：截断留下半个字符。
      res.write(Buffer.concat([Buffer.alloc(4_999_999, 0x41), Buffer.from([0xe4])]));
      res.end('tail');
    });

    const result = await fetchPage(`${stub.base}/cut-mid-char.txt`);

    // 半截序列在解码时被替换而不是让整页失败（严格解码器则先把不完整序列
    // 留在 stream 缓冲里，同样不抛错）。
    expect(result.statusCode).toBe(200);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(100_000);
  });

  it('跨域重定向不自动跟随，抛错并指向目标 URL', async () => {
    const target = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('target page');
    });
    const stub = await startStub((_req, res) => {
      res.writeHead(302, { location: `${target.base}/elsewhere` });
      res.end();
    });

    await expect(fetchPage(`${stub.base}/go`)).rejects.toThrow(target.base);
    await expect(fetchPage(`${stub.base}/go`)).rejects.toThrow(/直接请求/);
  });

  it('同源重定向会被跟随，返回最终 URL', async () => {
    const stub = await startStub((req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('final body');
    });

    const result = await fetchPage(`${stub.base}/start`);

    expect(result.url).toBe(`${stub.base}/final`);
    expect(result.content).toBe('final body');
  });

  it('跟随完整的 5 跳同源重定向，旧的 4 跳上限会报错', async () => {
    const stub = await startStub((req, res) => {
      const hop = Number((req.url ?? '/hop0').replace('/hop', ''));
      if (hop < 5) {
        res.writeHead(302, { location: `/hop${hop + 1}` });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('arrived');
    });

    const result = await fetchPage(`${stub.base}/hop0`);

    expect(result.url).toBe(`${stub.base}/hop5`);
    expect(result.content).toBe('arrived');
  });

  it('allowPrivateNetwork 关闭时拒绝私有网段', async () => {
    await expect(
      fetchPage('http://127.0.0.1:1/', { allowPrivateNetwork: false }),
    ).rejects.toThrow(/私有/);
  });

  it('重定向后的第二跳解析到私有地址时被拦，不发请求', async () => {
    // 为什么不用真实桩服务器：同源重定向的目标主机名必须和入口一致，而入口
    // 一旦是字面私网 IP，在 allowPrivateNetwork 关闭时第一跳就被拦了，测不到
    // 「第二跳」这一步。所以这里用公网主机名做入口、用 DNS 桩让同源的第二跳
    // 解析到私有地址——这正是同源限制下仍能证明「跳到私有会被拦」的构造。
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      calls.push(href);
      if (href.endsWith('/start')) {
        return new Response(null, { status: 302, headers: { location: '/next' } });
      }
      return new Response('internal body', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      });
    });
    // 首跳公网、第二跳私有。若删掉每跳的 DNS 预检，第二跳会拿到 200，
    // 这条用例就会从「拒绝」变成「成功」，从而变红。
    lookupMock.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    lookupMock.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);

    await expect(
      fetchPage('http://example.com/start', { allowPrivateNetwork: false }),
    ).rejects.toThrow(/私有/);
    // 第二跳在发请求之前就被拦下，所以只发出过一次请求。
    expect(calls).toHaveLength(1);
  });

  it('尾点 localhost + 预检失败不会 fail-open', async () => {
    lookupMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));
    const stub = vi.fn(
      async () =>
        new Response('PRIVATE-HIT', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    );
    vi.stubGlobal('fetch', stub);

    await expect(
      fetchPage('http://localhost.:9/secret', { allowPrivateNetwork: false }),
    ).rejects.toThrow(/受限|私有|拒绝|解析/);
    expect(stub).not.toHaveBeenCalled();
  });

  it('预检记录为空或解析失败时拒绝普通域名', async () => {
    const stub = vi.fn(
      async () =>
        new Response('PRIVATE-HIT', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        }),
    );
    vi.stubGlobal('fetch', stub);

    lookupMock.mockRejectedValueOnce(new Error('getaddrinfo ENOTFOUND'));
    await expect(
      fetchPage('http://rebind.example.test/secret', { allowPrivateNetwork: false }),
    ).rejects.toThrow(/无法解析|rebind\.example\.test/);
    lookupMock.mockResolvedValueOnce([]);
    await expect(
      fetchPage('http://empty.example.test/secret', { allowPrivateNetwork: false }),
    ).rejects.toThrow(/无法解析|empty\.example\.test/);
    expect(stub).not.toHaveBeenCalled();
  });
});

describe('native 抓取的边界与取消', () => {
  it('拒绝非 http/https 的 URL', async () => {
    await expect(fetchPage('file:///etc/passwd')).rejects.toThrow(/http/);
  });

  it('拒绝超过 2048 字符的 URL', async () => {
    const longUrl = `http://example.test/${'a'.repeat(2_100)}`;
    await expect(fetchPage(longUrl)).rejects.toThrow(/过长/);
  });

  it('无法识别的 content-type 直接报错，不猜', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end('%PDF-1.4');
    });

    await expect(fetchPage(`${stub.base}/doc.pdf`)).rejects.toThrow(/content-type/);
  });

  it('完整正文含非法 UTF-8 字节时替换解码，而不是抛错', async () => {
    const stub = await startStub((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(Buffer.from([0x61, 0xff, 0x62]));
    });

    const result = await fetchPage(`${stub.base}/bad-utf8.txt`);

    // 宿主默认用非 fatal 的 TextDecoder：坏字节变成 U+FFFD，而不是让整页失败。
    expect(result.content).toBe('a�b');
  });

  it('畸形 charset 声明里含 UTF-8 标签时仍用严格解码，坏字节报错', async () => {
    const stub = await startStub((_req, res) => {
      // 宿主判据：声明本身构造不出 decoder，但其中一段是 UTF-8 别名时，
      // 退回 fatal 的 utf-8，坏字节必须报错而不是静默替换。
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8, bogus' });
      res.end(Buffer.from([0xff]));
    });

    await expect(fetchPage(`${stub.base}/strict-utf8.txt`)).rejects.toThrow(/解码/);
  });

  it('响应 options.signal 的取消', async () => {
    const controller = new AbortController();
    const stub = await startStub((_req, res) => {
      // 先回响应头并吐一点正文，再挂住不结束：让取消发生在读流阶段。
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.write('partial');
    });

    const pending = fetchPage(`${stub.base}/slow`, { signal: controller.signal });
    // 等请求真的到达服务端再取消，否则测到的只是入口处的预检。
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();

    await expect(pending).rejects.toThrow(/取消/);
  });

  it('不支持的 content-type 抛错前取消响应体', async () => {
    // 真实服务器上 cancel 不可观测，这里用假 Response 记录调用：
    // 不取消的话，未消费的响应流会一直占着连接（宿主同样先 cancel 再抛）。
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async () =>
      ({
        status: 200,
        headers: new Headers({ 'content-type': 'application/pdf' }),
        body: { cancel },
      }) as unknown as Response,
    );

    await expect(fetchPage('http://example.com/doc.pdf')).rejects.toThrow(/content-type/);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('读流失败时也取消 reader', async () => {
    const read = vi.fn().mockRejectedValue(new Error('socket hang up'));
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('fetch', async () =>
      ({
        status: 200,
        headers: new Headers({ 'content-type': 'text/plain' }),
        body: { getReader: () => ({ read, cancel }) },
      }) as unknown as Response,
    );

    await expect(fetchPage('http://example.com/boom.txt')).rejects.toThrow(/抓取失败/);
    expect(read).toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
