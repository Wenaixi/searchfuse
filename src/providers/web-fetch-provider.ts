// 把 searchfuse 的抓页链包装成宿主（DSH `dsh-web`）的 `WebFetchProvider`。
//
// 为什么需要这一层：抓页链（`runFetchChain`）知道「按顺序试哪个引擎、怎么
// 回退」，但对宿主一无所知；宿主只认 `{ id, available, fetch }` 这一个形状，
// 并且不允许 `fetch()` 在「拿到了非 2xx 页面」时抛错。适配层就是这两者之间
// 唯一的翻译，职责窄到只做映射，不含任何重试逻辑。
//
// 三条宿主契约，逐条对应下面的实现：
// 1. `available()` 只做本地检查，绝不发网络请求；
// 2. 非 2xx 是结果不是错误（状态码本身就是被抓取资源的状态）；
// 3. 真正失败（无法安全获取或表述）才抛错，且抛出的错误要能带 `code`，
//    宿主会按 code 归类，而不是去解析 message。
//
// 不 import `@deepseek-ai/dsh-web`：本仓的插件半边是手写 JavaScript、不依赖
// 任何宿主包（见 dsh/index.ts 顶部的说明），类型在这里按结构复述，宿主升级
// 改形状时由测试和类型检查两头兜住。
import type { FetchChainConfig } from '../fetchChain.ts';
import { hasFetchEngine, runFetchChain } from '../fetchChain.ts';
import type { EngineFetchOutput } from './index.ts';

// 插件半边（dsh/index.js 是手写 JavaScript）够不到 TypeScript 源码，只能
// import 构建产物。这里把链一起再导出一次，让产物是自足的一个模块：
// 宿主的适配层与它依赖的链必须来自同一次构建，否则两代产物会各拿一份
// 抓页顺序的默认值。
export { runFetchChain };
export type { FetchChainConfig } from '../fetchChain.ts';

/** 宿主侧的抓取请求，形状取自 `dsh-web/lib/types/types.d.ts` 的 `WebFetchRequest`。 */
export interface WebFetchRequest {
  readonly url: string;
}

/** 宿主侧的抓取结果，对应 `WebFetchResult`。 */
export interface WebFetchResult {
  readonly url: string;
  readonly statusCode: number;
  readonly body: { readonly kind: 'html' | 'text'; readonly content: string };
  readonly truncated: boolean;
}

/** 宿主侧的语言文案：字符串，或按小写语言 id 索引、必须带 en 的对象。 */
type LocalizedText = string | { readonly en: string; readonly [locale: string]: string };

/** 宿主侧的抓取 provider 契约。 */
export interface WebFetchProvider {
  readonly id: string;
  readonly title?: string;
  readonly description?: LocalizedText;
  available(): boolean;
  ready?(llmProvider?: string): Promise<boolean>;
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>;
}

/**
 * 一次页面抓取允许花多久。
 *
 * 宿主 `web_fetch` 工具自己的预算是 30 秒（`dsh-tool-web` 的
 * `fetchTimeoutMs` 默认值），超过之后它会放弃等待。抓页链的总预算必须
 * 比它略小：留出一点余量，好让链在宿主放弃之前自己先把「每个引擎为什么
 * 失败」说完，而不是让调用方只看到一句光秃秃的 abort。
 */
const FETCH_DEADLINE_MS = 25_000;

/** 单个引擎分到的预算。云端抓页本身就慢，给的比总预算小一点即可。 */
const FETCH_ENGINE_TIMEOUT_MS = 20_000;

/**
 * 把抓页链包装成宿主可注册的 fetch provider。`id` 固定为 `searchfuse`，
 * 与 `cordis.patch.yml` 里 `fetchProvider` 指向的值是同一个字符串。
 *
 * @param runChain - 抓页链入口，注入进来是为了让适配层能在测试里被单独驱动。
 * @param config - 引擎配置；`fetchEngines` 决定顺序，`engines` 决定开关与密钥。
 * @param env - 环境变量来源，与 CLI 共用同一份密钥绑定。
 */
export function toWebFetchProvider(
  runChain: typeof runFetchChain,
  config: FetchChainConfig,
  env: NodeJS.ProcessEnv,
): WebFetchProvider {
  return {
    id: 'searchfuse',
    title: 'searchfuse',
    description: {
      en: 'Free by default: a cloud reader first, then the local fetcher as a fallback. Does not support pages behind a sign-in that the engines cannot reach.',
      zh: '默认免费：先云端阅读器，失败再落到本地抓取。引擎够不到的登录墙之后的内容不受支持。',
    },
    // 离线判定：链能不能跑，取决于「至少有一个引擎声明了 fetch、没被关掉、
    // 且本地检查通过」。这里不碰网络，也不读远端状态。
    available: () => hasFetchEngine(config, env),
    async fetch(request, signal) {
      // 宿主放弃了就不要继续试引擎：链已经没意义了，继续只是白占预算。
      if (signal?.aborted) {
        throw new Error('抓取已取消。');
      }
      let output: EngineFetchOutput;
      try {
        const { output: fetched } = await runChain(config, env, request.url, {
          signal,
          timeoutMs: FETCH_ENGINE_TIMEOUT_MS,
          deadlineMs: FETCH_DEADLINE_MS,
        });
        output = fetched;
      } catch (error) {
        // 链把所有引擎的失败原因都汇总在 message 里了，这里原样往上抛，
        // 但要包成一个宿主能归类的错误：普通 Error 没有 code，宿主只知道
        // 「失败了」，运维和用户都看不出该查哪一层。
        throw webProviderError(error, signal);
      }
      // 非 2xx 直接作为结果返回：404 是一个能读到的页面状态，不是失败。
      return {
        url: output.url,
        statusCode: output.statusCode,
        body: { kind: output.kind, content: output.content },
        truncated: output.truncated,
      };
    },
  };
}

/**
 * 把链抛出的错误转成宿主契约里那种「带 code 的错误」。
 *
 * 不 import 宿主的 `WebError` 类：本插件零宿主依赖，且 `WebError` 只多了一个
 * `code` 字段。宿主判断失败类别靠 `code`（`WEB_PROVIDER_ERROR` 是它自己
 * provider 用的同一个值），所以这里复述那个字段就够了。同时保留 `cause`，
 * 宿主与日志都能继续往下追。
 */
function webProviderError(cause: unknown, signal?: AbortSignal): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  const error = new Error(message, { cause }) as Error & { code?: string };
  error.code = signal?.aborted ? 'WEB_ABORTED' : 'WEB_PROVIDER_ERROR';
  return error;
}
