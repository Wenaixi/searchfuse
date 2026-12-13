// 社区贡献的引擎（感谢 @mani2001，PR #1），已按引擎契约改造：
// 结果符合 schema 形状、不编造相关度评分、uncertainty 用数组表达。只支持搜索模式。
//
// 这里直接用内置 fetch 与 Tavily REST API 通信。官方 @tavily/core SDK 为了
// 包住一个 POST 请求，拖进了约 30 个生产依赖（一条带已知安全公告的 axios
// 依赖链），所以已弃用。参考
// https://docs.tavily.com/documentation/api-reference/endpoint/search
//
// 声明式 HTTP 引擎：端点、请求体、响应映射、错误分类与文案由 spec 声明，
// 通用流程在 providers/http-engine.ts 里只写一次。
import { asArray } from '../util/asArray.ts';
import { safeHostname } from '../util/host.ts';
import { isQuotaFailureMessage } from '../util/apiKeys.ts';
import type { EngineRequest, EngineOutput, SearchEngine } from './index.ts';
import { createHttpEngine, type HttpEngineFailureKind, type HttpEngineSpec } from './http-engine.ts';

const DEFAULT_MAX_RESULTS = 8;
const TAVILY_DEFAULT_BASE = 'https://api.tavily.com';

interface TavilyResult {
  title?: string;
  url?: string;
  content?: string;
}

interface TavilyResponse {
  answer?: string;
  results?: TavilyResult[];
}

/**
 * 非 2xx 时的类别。Tavily 用 432（订阅额度触顶）与 433（按量付费触顶）
 * 表达月度预算耗尽，冷却层靠这两个状态码把引擎挂一整天。
 */
function classifyTavily(status: number, detail: string): HttpEngineFailureKind {
  if (status >= 500) {
    return 'transient';
  }
  // 服务端故障不能作为「所选密钥有问题」的证据，哪怕上游错误页恰好提到配额；
  // 所以 5xx 的判断在额度判断之前。
  if (status === 432 || status === 433) {
    return 'quota';
  }
  if (status === 401 || status === 403 || status === 429 || isQuotaFailureMessage(detail)) {
    return 'auth';
  }
  return 'hard';
}

/** 保留 Tavily 原有的错误措辞：既有测试断言引用 `tavily returned 401`。 */
function describeTavilyError(
  kind: HttpEngineFailureKind,
  status: number,
  statusText: string,
  detail: string,
): string {
  if (kind === 'quota') {
    // 把状态码写进消息，冷却层才能把它读作月度配额类。
    return `tavily is out of monthly quota (HTTP ${status}).${detail ? ` ${detail}` : ''} Add credit at https://app.tavily.com, or search with another engine.`;
  }
  return `tavily returned ${status} ${statusText}.${detail ? ` ${detail}` : ''}`;
}

const tavilySpec: HttpEngineSpec = {
  name: 'tavily',
  requirement:
    'set a Tavily key in TAVILY_API_KEY or via `searchfuse config set tavily.apiKey <key>` (free tier: 1,000 credits/month, no card)',
  base: TAVILY_DEFAULT_BASE,
  path: '/search',
  method: 'POST',
  envKey: 'TAVILY_API_KEY',
  auth: (key) => ({ authorization: `Bearer ${key}` }),
  body: (req) => ({
    query: req.query,
    search_depth: 'basic',
    include_answer: true,
    max_results: req.maxResults ?? DEFAULT_MAX_RESULTS,
  }),
  mapResponse: (data) => {
    const response = data as TavilyResponse;
    return asArray<TavilyResult>(response.results)
      .map((r) => ({
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: r.content ?? '',
        source: r.url ? safeHostname(r.url) : undefined,
      }))
      .filter((item) => item.url !== '');
  },
  classify: classifyTavily,
  describeError: describeTavilyError,
  describeSuccess: (data, items) => {
    const response = data as TavilyResponse;
    // Tavily 的 include_answer 让它真的带一句成文答案：有就照用，没有才退化为
    // 机械拼接。它从不合成综述这件事由空警告数组表达，与既有行为一致。
    return {
      summary:
        response.answer ??
        items
          .map((item) => item.snippet)
          .filter(Boolean)
          .join(' '),
      warnings: [],
      usage: { resultCount: items.length },
    };
  },
};

export const tavilyProvider: SearchEngine = {
  ...createHttpEngine(tavilySpec),
  defaultModel: 'tavily-basic',
};

/**
 * 既有测试与调用方直接抓着这个函数名。它现在只是 provider 的 execute，
 * 保留导出是为了不让调用面断裂，而不是另起一实现。
 */
export function executeTavilySearch(request: EngineRequest): Promise<EngineOutput> {
  if (!tavilyProvider.execute) {
    throw new Error('tavily provider has no execute');
  }
  return tavilyProvider.execute(request);
}
