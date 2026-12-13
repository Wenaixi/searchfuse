// Exa 搜索（https://docs.exa.ai）。声明式 HTTP 引擎：端点、请求体、响应映射、
// 错误分类与文案由 spec 声明，通用流程在 providers/http-engine.ts 里只写一次。
// Exa 返回带高亮摘要的排序链接，不写成文答案，所以摘要只做机械拼接并附警告。
import { asArray } from '../util/asArray.ts';
import { safeHostname } from '../util/host.ts';
import { isQuotaFailureMessage } from '../util/apiKeys.ts';
import type { EngineRequest, EngineOutput } from './index.ts';
import { createHttpEngine, type HttpEngineFailureKind, type HttpEngineSpec } from './http-engine.ts';

const DEFAULT_NUM_RESULTS = 10;
const EXA_DEFAULT_BASE = 'https://api.exa.ai';

interface ExaResult {
  title?: string;
  url?: string;
  publishedDate?: string;
  author?: string;
  highlights?: string[];
}

interface ExaResponse {
  results?: ExaResult[];
  /** 本次调用的美元总花费，仅用于诊断。 */
  costDollars?: { total?: number };
}

/**
 * 非 2xx 时的类别。402 是 Exa 表达「余额耗尽」的方式，必须显式归配额，
 * 不能指望正文措辞：正文可能只是一句泛泛的 payment required。
 */
function classifyExa(status: number, detail: string): HttpEngineFailureKind {
  if (status >= 500) {
    return 'transient';
  }
  if (status === 402 || isQuotaFailureMessage(detail)) {
    return 'quota';
  }
  if (status === 401 || status === 403 || status === 429) {
    return 'auth';
  }
  return 'hard';
}

/** 保留 Exa 原有的错误措辞；测试与文档都引用了它们。 */
function describeExaError(
  kind: HttpEngineFailureKind,
  status: number,
  _statusText: string,
  detail: string,
): string {
  if (kind === 'quota') {
    return `exa is out of credits: ${detail || `HTTP ${status}`}. Add credit at https://exa.ai, or search with another engine.`;
  }
  if (kind === 'auth') {
    return `exa rejected the API key (${status}). Fix it: searchfuse config set exa.apiKey <key>${detail ? ` (${detail})` : ''}`;
  }
  const quoted = detail ? ` ${detail}` : '';
  return `exa returned ${status} ${_statusText}.${quoted}`;
}

const exaSpec: HttpEngineSpec = {
  name: 'exa',
  requirement:
    'set an Exa key in EXA_API_KEY or via `searchfuse config set exa.apiKey <key>` ($10/month recurring free credit, ~1,400 searches, no card)',
  base: EXA_DEFAULT_BASE,
  path: '/search',
  method: 'POST',
  envKey: 'EXA_API_KEY',
  auth: (key) => ({ 'x-api-key': key }),
  body: (req) => ({
    query: req.query,
    numResults: req.maxResults ?? DEFAULT_NUM_RESULTS,
    contents: { highlights: true },
  }),
  mapResponse: (data) => {
    const response = data as ExaResponse;
    return asArray<ExaResult>(response.results)
      .map((r) => {
        const item: {
          title: string;
          url: string;
          snippet: string;
          source: string | undefined;
          published_at?: string;
        } = {
          title: r.title ?? '',
          url: r.url ?? '',
          snippet: r.highlights?.[0] ?? '',
          source: r.url ? safeHostname(r.url) : undefined,
        };
        // 只有 Exa 真的返回了日期才带上。
        if (r.publishedDate) {
          item.published_at = r.publishedDate;
        }
        return item;
      })
      .filter((item) => item.url !== '');
  },
  classify: classifyExa,
  describeError: describeExaError,
  summaryPrefix: 'Exa returned',
  describeSuccess: (data, items) => {
    const response = data as ExaResponse;
    // 花费是诊断字段：search.ts 只把数字形态的 costDollars 带到 attempt.cost。
    return { usage: { resultCount: items.length, costDollars: response.costDollars?.total ?? null } };
  },
};

export const exaProvider = createHttpEngine(exaSpec);

/**
 * 既有测试与调用方直接抓着这个函数名。它现在只是 provider 的 execute，
 * 保留导出是为了不让调用面断裂，而不是另起一实现。
 */
export function executeExaSearch(request: EngineRequest): Promise<EngineOutput> {
  if (!exaProvider.execute) {
    throw new Error('exa provider has no execute');
  }
  return exaProvider.execute(request);
}
