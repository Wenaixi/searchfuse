// Firecrawl（https://docs.firecrawl.dev）。搜索把排名结果映射成与其他
// HTTP 引擎相同的形状，用内置的 fetch 和超时即取消的 AbortController，
// 直接与 Firecrawl v2 REST API 通信。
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
  EngineRequest,
  EngineOutput,
  SearchEngine,
} from './index.ts';

const DEFAULT_LIMIT = 10;
const FIRECRAWL_DEFAULT_BASE = 'https://api.firecrawl.dev';
// Firecrawl 文档规定的超时契约是 1000-300000 ms；两端都要夹取，
// 免得调用方更紧的 --timeout 生成一个会被 Firecrawl 拒绝的请求。
const TIMEOUT_CEILING_MS = 300_000;
const TIMEOUT_FLOOR_MS = 1_000;

function clampTimeout(timeoutMs: number): number {
  return Math.min(Math.max(timeoutMs, TIMEOUT_FLOOR_MS), TIMEOUT_CEILING_MS);
}

/** 单页正文的字符上限，与本地抓取引擎一致，免得超大页面冲爆模型上下文。 */
const MAX_CONTENT_CHARS = 50_000;

interface FirecrawlWebResult {
  title?: string;
  description?: string;
  url?: string;
}

interface FirecrawlSearchResponse {
  success?: boolean;
  data?: { web?: FirecrawlWebResult[] };
  creditsUsed?: number;
}

interface FirecrawlScrapeResponse {
  success?: boolean;
  data?: {
    markdown?: string;
    links?: unknown;
    metadata?: {
      title?: string;
      description?: string;
      statusCode?: number;
      sourceURL?: string;
    };
  };
}

export async function executeFirecrawl(options: EngineRequest): Promise<EngineOutput> {
  return firecrawlSearch(options);
}

/**
 * 向 Firecrawl API 发 POST，并在 `signal` 下读完整个响应体，让超时同时覆盖
 * 响应头和响应体。非 2xx 响应在这里转成可操作的错误。2xx 响应返回解析后的
 * JSON。
 */
async function firecrawlPost<T>(
  url: string,
  apiKey: string | null,
  apiKeySecrets: readonly string[],
  body: unknown,
  signal: AbortSignal,
  timeoutMs: number,
  proxyOverride: string | null | undefined,
): Promise<T> {
  // 无密钥即免密钥模式：按 Firecrawl 的免费免密钥额度（官方公告为每月
  // 1,000 credits，按 IP 折算为每日上限），端点接受不带 Authorization 头的
  // 请求。
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const { response, text } = await requestText(
    'firecrawl',
    url,
    { method: 'POST', headers, body: JSON.stringify(body) },
    signal,
    timeoutMs,
    apiKeySecrets,
    proxyOverride,
  );
  ensureOk(response, text, apiKey, apiKeySecrets);
  // 200 的非 JSON 正文（网关 HTML）里可能回显 Authorization：先脱敏再抛。
  return parseJsonOrThrow<T>('firecrawl', text, apiKeySecrets);
}

/** 把非 2xx 的 API 响应转成可操作的错误，包含配额类别。 */
function ensureOk(
  response: Response,
  text: string,
  apiKey: string | null,
  apiKeySecrets: readonly string[],
): void {
  if (response.ok) {
    return;
  }
  // API 的错误响应体是外部文本，特别喜欢回显 Authorization 头；
  // 在它进入消息之前先做脱敏。
  const detail = redactSecrets(text.trim(), apiKeySecrets);
  const message = `firecrawl returned ${response.status} ${response.statusText}.${detail ? ` ${detail}` : ''}`;
  if (response.status >= 500) {
    throw new Error(message);
  }
  // 402 或含 credit/quota 的消息，就是冷却层读取的配额类别。
  if (response.status === 402 || isQuotaFailureMessage(detail)) {
    throw new ApiKeyFailureError(
      `firecrawl is out of credits: ${detail || `HTTP ${response.status}`}. Add credit or set your own key at https://firecrawl.dev, or use another engine.`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    if (!apiKey) {
      // Firecrawl 会拒绝来自被它判定为 VPN 或代理的 IP 的匿名调用，而处在
      // 企业代理或 Clash 类代理之后的机器永远落在这个判定里。等待在那里
      // 没用，所以告诉用户什么有用。
      if (/VPN or proxy/i.test(detail)) {
        throw new Error(
          `firecrawl does not allow keyless use from a proxy or VPN exit IP. Set a free key: searchfuse config set firecrawl.apiKey <key>, or use keenable or youcom. (${detail})`,
        );
      }
      throw new Error(
        `firecrawl rejected the keyless request (${response.status}). Anonymous access may be unavailable or rate-limited. Set your own key: searchfuse config set firecrawl.apiKey <key>${detail ? ` (${detail})` : ''}`,
      );
    }
    throw new ApiKeyFailureError(
      `firecrawl rejected the API key (${response.status}). Fix it: searchfuse config set firecrawl.apiKey <key>${detail ? ` (${detail})` : ''}`,
    );
  }
  if (apiKey && response.status === 429) {
    throw new ApiKeyFailureError(message);
  }
  throw new Error(message);
}

async function firecrawlSearch(options: EngineRequest): Promise<EngineOutput> {
  if (!options.query) {
    throw new Error('Search mode requires a query.');
  }
  // 未配置密钥时搜索走免密钥：Firecrawl 的 REST API 接受未认证调用，
  // 消耗的是免费免密钥额度。
  const apiKeys = splitApiKeys(options.settings.apiKey);
  const apiKey = apiKeys[0] ?? null;
  const apiKeySecrets = [...new Set([...apiKeys, ...(options.apiKeySecrets ?? [])])];
  const limit = options.maxResults ?? DEFAULT_LIMIT;
  const startedAt = Date.now();

  const data = await firecrawlPost<FirecrawlSearchResponse>(
    resolveEndpoint(options.settings.baseURL, FIRECRAWL_DEFAULT_BASE, '/v2/search'),
    apiKey,
    apiKeySecrets,
    {
      query: options.query,
      limit,
      sources: ['web'],
      timeout: clampTimeout(options.timeoutMs),
    },
    timeoutOrCancel(options.timeoutMs, options.signal),
    options.timeoutMs,
    resolveExplicitProxy(options.settings.proxy),
  );

  const items = asArray<FirecrawlWebResult>(data.data?.web).map((r) => ({
    title: r.title ?? '',
    url: r.url ?? '',
    snippet: r.description ?? '',
    source: r.url ? safeHostname(r.url) : undefined,
  })).filter((item) => item.url !== ''); // 空 url 指向无处，丢掉

  const summary =
    items.length > 0
      ? `Firecrawl returned ${items.length} ranked result(s) for "${options.query}". Read items for the sources.`
      : '';

  return {
    result: {
      summary,
      items,
      uncertainty: items.length === 0 ? ['No results found for this query.'] : [],
      warnings: [
        'Firecrawl search returns ranked results without an LLM summary, so the summary is mechanical: read items directly for the evidence.',
      ],
    },
    meta: {
      conversationId: null,
      durationSeconds: (Date.now() - startedAt) / 1000,
      usage: { resultCount: items.length, creditsUsed: data.creditsUsed ?? null },
    },
  };
}

/**
 * 云端抓页：POST 到 Firecrawl v2 的 `/v2/scrape`，把返回的 markdown 作为正文。
 *
 * 端点与请求体沿用承重依据：`config.ts` 的 baseURL 注释明写引擎会追加
 * `/v2/scrape`，响应形状由本文件既有的 `FirecrawlScrapeResponse` 描述。
 *
 * 非 2xx 的分类在 `ensureOk` 里一次做完（402/credits → ApiKeyFailureError，
 * 401/403 → ApiKeyFailureError，5xx → 普通 Error），抓页与搜索共用同一口径。
 */
async function firecrawlFetch(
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

  // 两个超时要分开：请求体里的 timeout 受 Firecrawl 1000-300000 的契约约束，
  // 而本地中止不该被抬到 1 秒。抓页链给这个引擎的剩余预算可能只有几十毫秒，
  // 把本地信号抬到 1000 会让最后一个抓页引擎越过整条链的截止时间约 1 秒。
  const requestedMs = options.timeoutMs ?? 30_000;
  const bodyTimeoutMs = clampTimeout(requestedMs);
  const localTimeoutMs = Math.max(1, Math.floor(requestedMs));
  const apiKeys = splitApiKeys(options.settings.apiKey);
  const apiKey = apiKeys[0] ?? null;
  const apiKeySecrets = [...new Set(apiKeys)];

  const data = await firecrawlPost<FirecrawlScrapeResponse>(
    resolveEndpoint(options.settings.baseURL, FIRECRAWL_DEFAULT_BASE, '/v2/scrape'),
    apiKey,
    apiKeySecrets,
    {
      url: target.toString(),
      formats: ['markdown'],
      onlyMainContent: true,
      // 现抓现用：maxAge: 0 拒绝读 Firecrawl 的多天缓存，storeInCache: false
      // 阻止被抓住的页面写进它的缓存与索引，skipTlsVerification: false 把上游
      // 默认关闭的证书校验重新打开。
      maxAge: 0,
      storeInCache: false,
      skipTlsVerification: false,
      timeout: bodyTimeoutMs,
    },
    timeoutOrCancel(localTimeoutMs, options.signal),
    localTimeoutMs,
    resolveExplicitProxy(options.settings.proxy),
  );

  const metadata = data.data?.metadata ?? {};
  // 非 2xx 是结果不是错误（宿主契约）：页面本身的状态码原样带出，不抛。
  const statusCode = typeof metadata.statusCode === 'number' ? metadata.statusCode : 200;
  const rawContent = data.data?.markdown ?? '';
  const truncated = rawContent.length > MAX_CONTENT_CHARS;
  const content = truncated ? rawContent.slice(0, MAX_CONTENT_CHARS) : rawContent;

  return {
    // 跟随重定向后的最终地址由 Firecrawl 在 metadata.sourceURL 里给出。
    url: metadata.sourceURL ?? target.toString(),
    statusCode,
    // Firecrawl 抓回来的是 markdown，不是原始 HTML。
    kind: 'text',
    content,
    truncated,
  };
}

export const firecrawlProvider: SearchEngine = {
  name: 'firecrawl',
  roles: ['search', 'fetch'],
  requirement: 'nothing: search works keyless (free, no signup)',
  // 免密钥抓取默认开启，用显式 `keylessFetch: false` 关闭。这项检查刻意
  // 严格：任何格式错误的值都算作关闭，这样损坏的配置会安全地回退到本地
  // 引擎，而不是凭猜测把 URL 发往云端。已配置的密钥永远可以开启它。
  fetchRequirement:
    'nothing: public-page fetch works keyless (free, no signup). Opt out of cloud fetch with firecrawl.keylessFetch false',
  // 搜索没有抓页那种「要不要把 URL 发往云端」的顾虑：一个查询词而已。
  isAvailable: (settings, env, role) =>
    role === 'search' ||
    splitApiKeys(settings.apiKey).length > 0 ||
    splitApiKeys(env.FIRECRAWL_API_KEY).length > 0 ||
    settings.keylessFetch === undefined ||
    settings.keylessFetch === true,
  execute: executeFirecrawl,
  fetch: firecrawlFetch,
};
