// 形态与 exa.ts 相同。没有密钥时调用该端点的免密钥 `/public` 孪生接口，
// Keenable 对它按 IP 限制每小时 1,000 次请求，并且要求带上
// `X-Keenable-Title` 头，声明调用方应用名。有密钥则改走认证路径：
// 没有小时上限，每个组织每月 100,000 次免费请求。
// 返回结果是带摘要的排序页面，不含成文答案，所以摘要只是机械拼接。
import { ApiKeyFailureError, isQuotaFailureMessage, splitApiKeys } from '../util/apiKeys.ts';
import { asArray } from '../util/asArray.ts';
import { safeHostname } from '../util/host.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import { redactSecrets } from '../util/redact.ts';
import { parseJsonOrThrow } from '../util/parseJson.ts';
import { requestText } from '../util/timedRequest.ts';
import { resolveExplicitProxy } from '../util/explicitProxy.ts';
import {
  assertCloudResolvedTarget,
  assertCloudTarget,
  CLOUD_TARGET_POLICY,
} from './cloud-fetch-guard.ts';
import { resolveEndpoint } from './endpoint.ts';
import type {
  EngineFetchOptions,
  EngineFetchOutput,
  EngineOutput,
  EngineRequest,
  SearchEngine,
} from './index.ts';

const DEFAULT_MAX_RESULTS = 10;
/** Keenable 只接受 1-50 范围内的 max_results。 */
const MAX_RESULTS_CEILING = 50;
const KEENABLE_DEFAULT_BASE = 'https://api.keenable.ai';
/** 免密钥调用必填：Keenable 用它归属匿名流量。 */
const APP_TITLE = 'searchfuse';

interface KeenableResult {
  title?: string;
  url?: string;
  description?: string;
  snippet?: string;
  published_at?: string;
}

interface KeenableResponse {
  mode?: string;
  results?: KeenableResult[];
}

export async function executeKeenableSearch(options: EngineRequest): Promise<EngineOutput> {
  if (!options.query) {
    throw new Error('Search mode requires a query.');
  }

  const apiKeys = splitApiKeys(options.settings.apiKey);
  const apiKey = apiKeys[0] ?? null;
  const apiKeySecrets = [...new Set([...apiKeys, ...(options.apiKeySecrets ?? [])])];
  const maxResults = Math.min(options.maxResults ?? DEFAULT_MAX_RESULTS, MAX_RESULTS_CEILING);
  const startedAt = Date.now();

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  } else {
    headers['x-keenable-title'] = APP_TITLE;
  }
  const { response, text } = await requestText(
    'keenable',
    resolveEndpoint(
      options.settings.baseURL,
      KEENABLE_DEFAULT_BASE,
      apiKey ? '/v1/search' : '/v1/search/public',
    ),
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: options.query, max_results: maxResults }),
    },
    timeoutOrCancel(options.timeoutMs, options.signal),
    options.timeoutMs,
    [...apiKeySecrets, options.settings.baseURL],
    resolveExplicitProxy(options.settings.proxy),
  );

  if (!response.ok) {
    // 网关的错误响应体是外部文本；在它进入错误消息之前先做脱敏。
    const detail = redactSecrets(text.trim(), [...apiKeySecrets, options.settings.baseURL]);
    const message = `keenable returned ${response.status} ${response.statusText}.${detail ? ` ${detail}` : ''}`;
    if (response.status >= 500) {
      throw new Error(message);
    }
    if (!apiKey) {
      // 免密钥池由该 IP 上的所有人共用，所以这里的 429 与用户自己的配置无关。
      throw new Error(
        response.status === 429
          ? `keenable's keyless pool for this IP is used up for the hour (1,000 requests). Set a free key for your own quota: searchfuse config set keenable.apiKey <key> (100,000 requests/month, https://app.keenable.ai)`
          : message,
      );
    }
    // 402 表示月度配额度已耗尽：这属于让冷却层挂起一整天的配额类，而不是反复去撞。
    if (response.status === 402 || isQuotaFailureMessage(detail)) {
      throw new ApiKeyFailureError(
        `keenable is out of credits (HTTP ${response.status}).${detail ? ` ${detail}` : ''} Buy credits at https://app.keenable.ai/console, wait for the monthly reset, or search with another engine.`,
      );
    }
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      throw new ApiKeyFailureError(
        response.status === 429
          ? message
          : `keenable rejected the API key (${response.status}). Fix it: searchfuse config set keenable.apiKey <key>${detail ? ` (${detail})` : ''}`,
      );
    }
    throw new Error(message);
  }

  // 200 却不是 JSON 时 Node 的解析错误会引用正文，正文里可能回显密钥：
  // 先脱敏再抛，与 http-engine 同一口径。
  const data = parseJsonOrThrow<KeenableResponse>('keenable', text, [
    ...apiKeySecrets,
    options.settings.baseURL,
  ]);

  const items = asArray<KeenableResult>(data.results).map((r) => {
    const item: {
      title: string;
      url: string;
      snippet: string;
      source: string | undefined;
      published_at?: string;
    } = {
      title: r.title ?? '',
      url: r.url ?? '',
      // snippet 是页面摘录；description 经常为空。
      snippet: r.snippet || r.description || '',
      source: r.url ? safeHostname(r.url) : undefined,
    };
    if (r.published_at) {
      item.published_at = r.published_at;
    }
    return item;
  }).filter((item) => item.url !== ''); // 空 url 指向无处，丢掉

  const summary =
    items.length > 0
      ? `Keenable returned ${items.length} ranked result(s) for "${options.query}". Read items for the sources.`
      : '';

  return {
    result: {
      summary,
      items,
      uncertainty: items.length === 0 ? ['No results found for this query.'] : [],
      warnings: [
        'Keenable returns ranked results without an LLM summary, so the summary is mechanical: read items directly for the evidence.',
      ],
    },
    meta: {
      conversationId: null,
      durationSeconds: (Date.now() - startedAt) / 1000,
      usage: { resultCount: items.length, mode: data.mode ?? null },
    },
  };
}

/** 抓页响应里的单页条目：要么是一页正文，要么是这一页的失败原因。 */
interface KeenableFetchEntry {
  url?: string;
  content?: string;
  truncated?: boolean;
  total_chars?: number;
  error?: { status?: number; code?: string; message?: string };
}

interface KeenableFetchResponse {
  results?: KeenableFetchEntry[];
}

/**
 * 云端抓页：POST 到 Keenable 的 `/v1/fetch`（有 key）或 `/v1/fetch/public`
 * （无 key，须带 `X-Keenable-Title`）。
 *
 * 依据是官方 API 文档（https://docs.keenable.ai/api-reference/fetch-post）：
 * 请求体为 `{ urls: [url] }`，响应 `results` 按入参顺序一项一页，`content`
 * 是该页的 markdown，`truncated` 表示是否被 `content.max_chars` 截断。
 *
 * 分页失败与整次失败要分开处理：整次失败（400/401/402/403/429/5xx）才抛错，
 * 单页失败（`results[i].error`）是结果，按宿主语义原样把状态码带出去。
 */
async function keenableFetch(
  url: string,
  options: EngineFetchOptions,
): Promise<EngineFetchOutput> {
  // 云端爬虫够不到内网，发出去既无意义又泄露内网地址；带凭据的 URL 等于把
  // 密码送给第三方。协议、凭据、私有网段三判都在这一次调用里做完。
  // 目标策略是硬编码的 CLOUD_TARGET_POLICY：allowPrivateNetwork 只服务本地
  // 抓取器，打开它也不会让内网地址流向云端。
  const target = assertCloudTarget(url, CLOUD_TARGET_POLICY);
  await assertCloudResolvedTarget(target);
  // 只在内网解析的域名（wiki.corp.example）光看 URL 认不出，发出去同样泄露
  // 内网拓扑：先本地解析一遍，解析到私有段就拒绝，不把主机名交给第三方。

  const timeoutMs = options.timeoutMs ?? 30_000;
  const apiKeys = splitApiKeys(options.settings.apiKey);
  const apiKey = apiKeys[0] ?? null;
  const apiKeySecrets = [...new Set(apiKeys)];

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  } else {
    // 免密钥抓页必填：Keenable 用它归属匿名流量。
    headers['x-keenable-title'] = APP_TITLE;
  }
  const { response, text } = await requestText(
    'keenable',
    resolveEndpoint(
      options.settings.baseURL,
      KEENABLE_DEFAULT_BASE,
      apiKey ? '/v1/fetch' : '/v1/fetch/public',
    ),
    { method: 'POST', headers, body: JSON.stringify({ urls: [target.toString()] }) },
    timeoutOrCancel(timeoutMs, options.signal),
    timeoutMs,
    [...apiKeySecrets, options.settings.baseURL],
    resolveExplicitProxy(options.settings.proxy),
  );

  if (!response.ok) {
    const detail = redactSecrets(text.trim(), [...apiKeySecrets, options.settings.baseURL]);
    const message = `keenable returned ${response.status} ${response.statusText}.${detail ? ` ${detail}` : ''}`;
    if (response.status >= 500) {
      throw new Error(message);
    }
    if (response.status === 402 || isQuotaFailureMessage(detail)) {
      throw new ApiKeyFailureError(
        `keenable is out of credits (HTTP ${response.status}).${detail ? ` ${detail}` : ''} Buy credits at https://app.keenable.ai/console, wait for the monthly reset, or fetch with another engine.`,
      );
    }
    if (response.status === 401 || response.status === 403 || response.status === 429) {
      throw new ApiKeyFailureError(
        response.status === 429
          ? message
          : `keenable rejected the API key (${response.status}). Fix it: searchfuse config set keenable.apiKey <key>${detail ? ` (${detail})` : ''}`,
      );
    }
    throw new Error(message);
  }

  const data = parseJsonOrThrow<KeenableFetchResponse>('keenable', text, [
    ...apiKeySecrets,
    options.settings.baseURL,
  ]);
  const entry = asArray<KeenableFetchEntry>(data.results)[0];
  if (!entry) {
    throw new Error('keenable returned no page for the requested URL.');
  }

  // 单页失败是结果不是错误：把该页的状态码原样带出，正文为空。
  if (entry.error) {
    return {
      url: entry.url ?? target.toString(),
      statusCode: typeof entry.error.status === 'number' ? entry.error.status : 502,
      kind: 'text',
      content: '',
      truncated: false,
    };
  }

  const content = entry.content ?? '';
  return {
    url: entry.url ?? target.toString(),
    statusCode: 200,
    // Keenable 返回 markdown，不是原始 HTML。
    kind: 'text',
    content,
    truncated: entry.truncated === true,
  };
}

export const keenableProvider: SearchEngine = {
  name: 'keenable',
  roles: ['search', 'fetch'],
  requirement:
    'nothing: search works keyless (1,000 requests/hour per IP, no signup). A free key lifts the hourly cap (100,000 requests/month)',
  fetchRequirement:
    'nothing: page fetch works keyless (per-IP rate limit, no signup). A free key lifts the cap and reads sites that refuse anonymous fetches',
  // 免密钥搜索什么都不需要，所以它永远可用。密钥只会改变
  // 这次调用打到哪个端点。
  isAvailable: () => true,
  execute: executeKeenableSearch,
  fetch: keenableFetch,
};
