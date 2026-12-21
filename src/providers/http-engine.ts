// 声明式 HTTP 引擎骨架。七家进程内搜索引擎各自重写同一套流程：取第一把 key、
// 发一个请求、把非 2xx 分类成「密钥问题」或「普通故障」、把响应正文脱敏后
// 塞进错误消息、拼一条机械摘要。差异只有六件事，所以它们由 spec 声明，
// 流程收敛在这里一次写完。
//
// 刻意不做的事：
// - 不做多密钥轮询。轮询是编排层（src/search.ts 的 keyRuns）的职责，
//   引擎只负责用第一把 key 跑一次；这里再轮一次会让两层各转半圈。
// - 不自己猜响应形状。`mapResponse` 由 spec 负责，骨架只信任它的返回值。
import { splitApiKeys, ApiKeyFailureError } from '../util/apiKeys.ts';
import { redactSecrets } from '../util/redact.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import { requestText } from '../util/timedRequest.ts';
import { resolveExplicitProxy } from '../util/explicitProxy.ts';
import { resolveEndpoint } from './endpoint.ts';
import type { EngineRequest, EngineOutput, SearchEngine } from './index.ts';

/** 一个标准搜索结果条目，形状与既有 provider 的 items 一致。 */
export interface HttpEngineItem {
  title: string;
  url: string;
  snippet: string;
  source?: string;
  published_at?: string;
}

/** 非 2xx 时的错误类别。quota/auth 会被冷却层当成「换一把 key」的信号。 */
export type HttpEngineFailureKind = 'quota' | 'auth' | 'transient' | 'hard';

/** 成功路径上由 spec 覆盖的部分；缺省字段沿用骨架的机械值。 */
export interface HttpEngineSuccess {
  summary?: string;
  warnings?: string[];
  usage?: unknown;
}

/**
 * 一个 HTTP 搜索引擎的全部差异点。骨架据它生成满足 `SearchEngine` 的对象。
 */
export interface HttpEngineSpec {
  name: string;
  /** 给人类看的「还缺什么」一行。无密钥报错与 isAvailable 说明都引用它。 */
  requirement: string;
  /** 默认 base URL。设置了 settings.baseURL 时以配置为准。 */
  base: string;
  /** 端点路径，例如 '/search'。 */
  path: string;
  method: 'GET' | 'POST';
  /** 环境变量里的密钥名，例如 'EXA_API_KEY'。 */
  envKey?: string;
  /** 把单个 key 变成请求头。 */
  auth: (key: string) => Record<string, string>;
  /** 把请求变成请求体；GET 时返回 query 参数对象。 */
  body: (req: EngineRequest) => unknown;
  /** 把响应 JSON 变成标准 item 数组。 */
  mapResponse: (data: unknown, req: EngineRequest) => HttpEngineItem[];
  /** 按状态码与响应正文判定错误类别。 */
  classify: (status: number, detail: string) => HttpEngineFailureKind;
  /** 可选：该引擎自己的 summary 前缀，默认 'NAME returned'。 */
  summaryPrefix?: string;
  /**
   * 可选：自定义非 2xx 的错误消息。返回 null 表示退回骨架默认文案。
   * 错误类别仍由 classify 决定，因此 quota/auth 依旧包成 ApiKeyFailureError，
   * 冷却层看到的口径不变。
   */
  describeError?: (
    kind: HttpEngineFailureKind,
    status: number,
    statusText: string,
    detail: string,
  ) => string | null;
  /**
   * 可选：覆盖成功路径的摘要、警告与 usage。上游真的写了答案（Tavily
   * 的 `answer`）或跟踪花费（Exa 的 `costDollars`）时，spec 用它把
   * 这些真实值带出来，而不是让骨架一律报「只有排序结果」。
   */
  describeSuccess?: (
    data: unknown,
    items: HttpEngineItem[],
    req: EngineRequest,
  ) => HttpEngineSuccess | null;
}

/** 把 GET 的 body 对象摊平成 query 参数；null 与 undefined 的值直接略过。 */
function queryParams(body: unknown): URLSearchParams {
  const params = new URLSearchParams();
  if (body === null || typeof body !== 'object') {
    return params;
  }
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (value !== undefined && value !== null) {
      params.set(key, String(value));
    }
  }
  return params;
}

/** 按类别把非 2xx 响应转成错误。正文已脱敏，可直接引用。 */
function failureFor(
  spec: HttpEngineSpec,
  status: number,
  statusText: string,
  detail: string,
): Error {
  const quoted = detail ? ` ${detail}` : '';
  const kind = spec.classify(status, detail);
  // 先问 spec 有没有自己的措辞；没有就退回骨架的统一文案。类别仍由
  // classify 决定，所以 quota/auth 是不是 ApiKeyFailureError 不受措辞影响。
  const custom = spec.describeError?.(kind, status, statusText, detail) ?? null;
  if (custom !== null) {
    return kind === 'quota' || kind === 'auth' ? new ApiKeyFailureError(custom) : new Error(custom);
  }
  if (kind === 'quota') {
    // 冷却层靠 ApiKeyFailureError 识别「该换一把 key」，措辞里保留 quota
    // 一词是为了与既有的 isQuotaFailureMessage 口径一致。
    return new ApiKeyFailureError(
      `${spec.name} is out of quota (HTTP ${status}).${quoted} Top up the account, or search with another engine.`,
    );
  }
  if (kind === 'auth') {
    return new ApiKeyFailureError(
      `${spec.name} rejected the API key (HTTP ${status}).${quoted} Fix it: searchfuse config set ${spec.name}.apiKey <key>`,
    );
  }
  // transient 与 hard 都是普通故障：包成密钥错误会让上层误以为换把 key 就能好。
  return new Error(`${spec.name} returned ${status} ${statusText}.${quoted}`);
}

/** 由 spec 生成一个满足既有 `SearchEngine` 接口的引擎。 */
export function createHttpEngine(spec: HttpEngineSpec): SearchEngine {
  const summaryPrefix = spec.summaryPrefix ?? `${spec.name} returned`;

  async function execute(request: EngineRequest): Promise<EngineOutput> {
    if (!request.query) {
      throw new Error('Search mode requires a query.');
    }

    const apiKeys = splitApiKeys(request.settings.apiKey);
    const apiKey = apiKeys[0];
    // 只剩同级密钥也要能脱敏：网关错误正文经常把 Authorization 原样回显。
    const apiKeySecrets = [...new Set([...apiKeys, ...(request.apiKeySecrets ?? [])])];
    if (!apiKey) {
      throw new Error(
        `The ${spec.name} provider needs an API key: ${spec.requirement}.`,
      );
    }

    const secrets = [...apiKeySecrets, request.settings.baseURL];
    const endpoint = resolveEndpoint(request.settings.baseURL, spec.base, spec.path);
    const payload = spec.body(request);
    const authHeaders = spec.auth(apiKey);

    let url = endpoint;
    let init: RequestInit;
    if (spec.method === 'GET') {
      const params = queryParams(payload);
      const parsed = new URL(endpoint);
      for (const [key, value] of params) {
        parsed.searchParams.set(key, value);
      }
      url = parsed.toString();
      init = { method: 'GET', headers: authHeaders };
    } else {
      init = {
        method: 'POST',
        // content-type 在前、auth 在后：auth 若自带同名头，以它为准。
        headers: { 'content-type': 'application/json', ...authHeaders },
        body: JSON.stringify(payload),
      };
    }

    const startedAt = Date.now();
    const { response, text } = await requestText(
      spec.name,
      url,
      init,
      timeoutOrCancel(request.timeoutMs, request.signal),
      request.timeoutMs,
      secrets,
      resolveExplicitProxy(request.settings.proxy),
    );

    if (!response.ok) {
      // 先脱敏再分类：分类结果会被请进错误消息，而正文是外部文本。
      const detail = redactSecrets(text.trim(), secrets);
      throw failureFor(spec, response.status, response.statusText, detail);
    }

    // 上游回 200 却不给 JSON 时，Node 的 JSON.parse 消息会整段引用正文；
    // 上游在正文里回显密钥片段是常事，所以先脱敏再抛。
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `The ${spec.name} provider returned a response that is not valid JSON: ${redactSecrets(message, secrets)}`,
      );
    }
    const items = spec.mapResponse(data, request);

    const success = spec.describeSuccess?.(data, items, request) ?? {};
    const summary =
      success.summary ??
      (items.length > 0
        ? `${summaryPrefix} ${items.length} ranked result(s) for "${request.query}". Read items for the sources.`
        : '');

    return {
      result: {
        summary,
        items,
        uncertainty: items.length === 0 ? ['No results found for this query.'] : [],
        // 声明式引擎只排序和给链接，不写综述；这条警告是七个 provider 里
        // 各自复制过一遍的同一句话，现在只写一次。有的上游真的带答案：
        // 那时由 describeSuccess 决定要不要留着这条警告。
        warnings: success.warnings ?? [
          `${spec.name} returns ranked results without an LLM summary, so the summary is mechanical: read items directly for the evidence.`,
        ],
      },
      meta: {
        conversationId: null,
        durationSeconds: (Date.now() - startedAt) / 1000,
        usage: success.usage ?? { resultCount: items.length },
      },
    };
  }

  return {
    name: spec.name,
    roles: ['search'],
    requirement: spec.requirement,
    // 只有自有属性：env 是普通对象，裸下标会走原型链，于是像 'constructor'
    // 这样的密钥名会取到 Object 的构造函数、被当成真值 key。
    isAvailable: (settings, env) =>
      splitApiKeys(settings.apiKey).length > 0 ||
      (spec.envKey !== undefined &&
        Object.hasOwn(env, spec.envKey) &&
        splitApiKeys(env[spec.envKey]).length > 0),
    execute,
  };
}
