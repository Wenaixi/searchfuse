// 抓页链到宿主 WebFetchProvider 的适配层契约测试。
//
// 只测适配层自己的职责：形状（id/title/available/fetch）、available() 的
// 离线语义、链结果到 WebFetchResult 的映射、以及链失败时抛出宿主管得住的
// 错误。链本身的回退逻辑在 fetchChain.test.ts 里测过了，这里用桩替身，
// 不碰网络。
import { describe, expect, it, vi } from 'vitest';
import type { FetchChainConfig } from '../fetchChain.ts';
import { runFetchChain } from '../fetchChain.ts';
import type { EngineFetchOutput } from './index.ts';
import { toWebFetchProvider } from './web-fetch-provider.ts';

const PAGE_URL = 'https://example.test/page';

function page(content: string, overrides: Partial<EngineFetchOutput> = {}): EngineFetchOutput {
  return { url: PAGE_URL, statusCode: 200, kind: 'html', content, truncated: false, ...overrides };
}

/** 一次成功的链调用：返回固定页面，并记录收过的 url 与选项。 */
function stubRunChain(output: EngineFetchOutput) {
  const calls: Array<{ url: string; options: unknown }> = [];
  const run = vi.fn(
    async (_config: FetchChainConfig, _env: NodeJS.ProcessEnv, url: string, options: unknown) => {
      calls.push({ url, options });
      return { output, attempts: [{ engine: 'native', ok: true, durationSeconds: 0 }] };
    },
  ) as unknown as typeof runFetchChain;
  return { run, calls };
}

describe('toWebFetchProvider 的形状', () => {
  it('暴露宿主契约要求的 id、available 与 fetch', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, {}, {});
    expect(provider.id).toBe('searchfuse');
    expect(provider.title).toBe('searchfuse');
    expect(typeof provider.available).toBe('function');
    expect(typeof provider.fetch).toBe('function');
  });

  it('带中英双语 description，选择器里能说清它适合什么', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, {}, {});
    const description = provider.description;
    expect(typeof description).toBe('object');
    expect((description as Record<string, string>).en).toBeTruthy();
    expect((description as Record<string, string>).zh).toBeTruthy();
  });
});

describe('available() 的离线语义', () => {
  it('不发起任何抓取，链一次都不被调用', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, {}, {});
    provider.available();
    expect(run).not.toHaveBeenCalled();
  });

  it('没有任何能抓页的引擎时返回 false', () => {
    const { run } = stubRunChain(page('ok'));
    // exa 只声明 search 角色，不参与抓页链。
    const provider = toWebFetchProvider(run, { fetchEngines: ['exa'] }, {});
    expect(provider.available()).toBe(false);
  });

  it('有能抓页的引擎时返回 true', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, { fetchEngines: ['native'] }, {});
    expect(provider.available()).toBe(true);
  });

  it('引擎被 enabled:false 关掉后不再算可用', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(
      run,
      { fetchEngines: ['native'], engines: { native: { enabled: false } } },
      {},
    );
    expect(provider.available()).toBe(false);
  });

  it('配置里的未知引擎名不算可用', () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, { fetchEngines: ['no-such-engine'] }, {});
    expect(provider.available()).toBe(false);
  });
});

describe('fetch() 的结果映射', () => {
  it('把链结果映射成 {url,statusCode,body{kind,content},truncated}', async () => {
    const { run } = stubRunChain(page('<h1>hi</h1>'));
    const provider = toWebFetchProvider(run, {}, {});
    await expect(provider.fetch({ url: PAGE_URL })).resolves.toEqual({
      url: PAGE_URL,
      statusCode: 200,
      body: { kind: 'html', content: '<h1>hi</h1>' },
      truncated: false,
    });
  });

  it('把请求的 signal 与超时预算转交给链', async () => {
    const { run, calls } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, {}, {});
    const controller = new AbortController();
    await provider.fetch({ url: PAGE_URL }, controller.signal);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(PAGE_URL);
    expect(calls[0].options).toMatchObject({
      signal: controller.signal,
      timeoutMs: expect.any(Number),
      deadlineMs: expect.any(Number),
    });
  });

  it('非 2xx 是结果不是错误', async () => {
    const { run } = stubRunChain(page('not found', { statusCode: 404, kind: 'text' }));
    const provider = toWebFetchProvider(run, {}, {});
    await expect(provider.fetch({ url: PAGE_URL })).resolves.toMatchObject({ statusCode: 404 });
  });

  it('truncated 与最终 URL 原样透传', async () => {
    const { run } = stubRunChain(
      page('cut', { url: 'https://example.test/final', truncated: true }),
    );
    const provider = toWebFetchProvider(run, {}, {});
    await expect(provider.fetch({ url: PAGE_URL })).resolves.toMatchObject({
      url: 'https://example.test/final',
      truncated: true,
    });
  });
});

describe('fetch() 的失败语义', () => {
  it('链抛出时抛出错误，而不是静默返回空结果', async () => {
    const failing = vi.fn(async () => {
      throw new Error('每个能抓页的引擎都失败了。\n  - native: boom');
    }) as unknown as typeof runFetchChain;
    const provider = toWebFetchProvider(failing, {}, {});
    await expect(provider.fetch({ url: PAGE_URL })).rejects.toThrow(/boom/);
  });

  it('普通失败带本地诊断 code 与 cause，但 code 不是宿主的归类依据', async () => {
    const cause = new Error('原样保留的内层失败');
    const failing = vi.fn(async () => {
      throw cause;
    }) as unknown as typeof runFetchChain;
    const provider = toWebFetchProvider(failing, {}, {});
    await expect(provider.fetch({ url: PAGE_URL })).rejects.toMatchObject({
      // 普通 Error 上的 code 只给本地日志与测试看：宿主只从 HarnessError
      // 取 info.code，这个字段不会参与它的失败归类。
      name: 'Error',
      code: 'WEB_PROVIDER_ERROR',
      cause,
    });
  });

  it('进入时已取消：不调用链，抛宿主认得的 AbortError', async () => {
    const { run } = stubRunChain(page('ok'));
    const provider = toWebFetchProvider(run, {}, {});
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.fetch({ url: PAGE_URL }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(run).not.toHaveBeenCalled();
  });

  it('链执行期间取消：抛 AbortError，而不是被当成引擎失败', async () => {
    const controller = new AbortController();
    const failing = vi.fn(async () => {
      controller.abort();
      throw new Error('抓取已取消。');
    }) as unknown as typeof runFetchChain;
    const provider = toWebFetchProvider(failing, {}, {});
    await expect(
      provider.fetch({ url: PAGE_URL }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
