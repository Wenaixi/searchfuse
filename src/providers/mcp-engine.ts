// MCP 搜索引擎骨架。远端是一个 Streamable HTTP 的 MCP 端点，我们按 JSON-RPC 2.0
// 发一次 `tools/call`，把结果映射成标准 item 数组。
//
// 刻意不做的事：
// - 不实现 MCP 的会话协商（initialize / notifications/initialized）。多数搜索类
//   端点对无状态调用直接回结果；要为每一家手写一轮握手，等于把搜索路径写两遍。
//   端点若强制要求会话，会在 JSON-RPC error 里明确说出来，照原样报给调用方即可。
// - 不解析 SSE 的 `event:` / `id:` 字段。Streamable HTTP 的载荷在 `data:` 行里，
//   其余字段只影响传输层重连，与结果无关。
//
// 当前仓内没有生产调用方：本模块只作为导出库与测试使用，未接入引擎注册表。
// 接入生产前必须复用统一的错误脱敏出口（见下面的 redactSecrets 调用）。
import { splitApiKeys, ApiKeyFailureError, isQuotaFailureMessage } from '../util/apiKeys.ts';
import { redactSecrets } from '../util/redact.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import { requestText } from '../util/timedRequest.ts';
import { resolveExplicitProxy } from '../util/explicitProxy.ts';
import { resolveEndpoint } from './endpoint.ts';
import type { HttpEngineFailureKind, HttpEngineItem } from './http-engine.ts';
import type { EngineRequest, EngineOutput, SearchEngine } from './index.ts';

/** 一个 JSON-RPC 2.0 响应。成功时 result 有值，失败时 error 有值。 */
interface RpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/**
 * 一个 MCP 搜索引擎的全部差异点。
 */
export interface McpEngineSpec {
  name: string;
  requirement: string;
  /** Streamable HTTP 端点，例如 https://mcp.parallel.ai/mcp */
  url: string;
  /** MCP 工具名，例如 web_search */
  tool: string;
  /** 把 key 变成请求头；无 key 时返回 {} */
  headers?: (key: string) => Record<string, string>;
  /** 把 MCP 的 tools/call 结果解析成 item 数组 */
  mapResponse: (data: unknown, query: string) => HttpEngineItem[];
  envKey?: string;
}

/** 依次执行 JSON 与 SSE 两种解析；解析失败返回 null，交给上层报错。 */
function parseRpcBody(text: string): RpcResponse | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  // SSE：一行一条，只有 `data:` 行承载载荷，末尾空行结束事件。
  // 规范允许一条载荷被拆成多个 data 行，所以先拼回一整块再解析。
  if (/^(?::|event:|id:|data:)/m.test(trimmed)) {
    const payload = trimmed
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n')
      .trim();
    if (payload) {
      return parseRpcBody(payload);
    }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RpcResponse;
    }
    return null;
  } catch {
    return null;
  }
}

/** 把 JSON-RPC error 的细节拼成一段可读的正文。 */
function rpcErrorDetail(rpc: RpcResponse): string {
  const error = rpc.error ?? {};
  const parts: string[] = [];
  if (typeof error.message === 'string' && error.message) {
    parts.push(error.message);
  }
  if (typeof error.code === 'number') {
    parts.push(`JSON-RPC ${error.code}`);
  }
  if (error.data !== undefined) {
    parts.push(typeof error.data === 'string' ? error.data : JSON.stringify(error.data));
  }
  return parts.join(': ');
}

/** 非 2xx 时的类别。401/403 是密钥问题，429 与正文里的额度码是配额，5xx 是瞬时故障。 */
function classifyMcp(status: number, detail: string): HttpEngineFailureKind {
  if (status >= 500) {
    return 'transient';
  }
  if (status === 401 || status === 403) {
    return 'auth';
  }
  if (status === 429 || isQuotaFailureMessage(detail)) {
    return 'quota';
  }
  return 'hard';
}

/** 把一次失败统一塑造成带引擎前缀的 Error，避免裸异常穿透到调用方。 */
function mcpFailure(
  spec: McpEngineSpec,
  kind: HttpEngineFailureKind,
  message: string,
): Error {
  const text = `${spec.name} ${message}`;
  return kind === 'auth' || kind === 'quota' ? new ApiKeyFailureError(text) : new Error(text);
}

/**
 * 由 spec 生成一个满足既有 `SearchEngine` 接口的 MCP 引擎。
 */
export function createMcpEngine(spec: McpEngineSpec): SearchEngine {
  async function execute(request: EngineRequest): Promise<EngineOutput> {
    if (!request.query) {
      throw new Error('Search mode requires a query.');
    }

    const apiKeys = splitApiKeys(request.settings.apiKey);
    const apiKey = apiKeys[0];
    const apiKeySecrets = [...new Set([...apiKeys, ...(request.apiKeySecrets ?? [])])];
    if (!apiKey) {
      throw new Error(`The ${spec.name} provider needs an API key: ${spec.requirement}.`);
    }

    const secrets = [...apiKeySecrets, request.settings.baseURL];
    const endpoint = resolveEndpoint(request.settings.baseURL, spec.url, '');
    const authHeaders = spec.headers ? spec.headers(apiKey) : {};
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      // Streamable HTTP 规范要求客户端同时声明接受两种响应形态。
      accept: 'application/json, text/event-stream',
      ...authHeaders,
    };

    const payload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: spec.tool, arguments: { query: request.query } },
    };

    const startedAt = Date.now();
    const { response, text } = await requestText(
      spec.name,
      endpoint,
      { method: 'POST', headers, body: JSON.stringify(payload) },
      timeoutOrCancel(request.timeoutMs, request.signal),
      request.timeoutMs,
      secrets,
      resolveExplicitProxy(request.settings.proxy),
    );

    if (!response.ok) {
      const detail = redactSecrets(text.trim(), secrets);
      const kind = classifyMcp(response.status, detail);
      if (kind === 'quota') {
        throw mcpFailure(
          spec,
          kind,
          `is out of quota (HTTP ${response.status}).${detail ? ` ${detail}` : ''} Top up the account, or search with another engine.`,
        );
      }
      if (kind === 'auth') {
        throw mcpFailure(
          spec,
          kind,
          `rejected the API key (HTTP ${response.status}).${detail ? ` ${detail}` : ''} Fix it: searchfuse config set ${spec.name}.apiKey <key>`,
        );
      }
      throw mcpFailure(
        spec,
        kind,
        `returned ${response.status} ${response.statusText}.${detail ? ` ${detail}` : ''}`,
      );
    }

    const rpc = parseRpcBody(text);
    if (!rpc) {
      throw new Error(`${spec.name} returned a response that is not JSON or an SSE data line.`);
    }
    if (rpc.error) {
      throw new Error(
        `${spec.name} tools/call failed: ${redactSecrets(rpcErrorDetail(rpc), secrets)}`,
      );
    }

    const items = spec.mapResponse(rpc.result ?? null, request.query);
    const summary =
      items.length > 0
        ? `${spec.name} returned ${items.length} ranked result(s) for "${request.query}". Read items for the sources.`
        : '';

    return {
      result: {
        summary,
        items,
        uncertainty: items.length === 0 ? ['No results found for this query.'] : [],
        warnings: [
          `${spec.name} returns ranked results without an LLM summary, so the summary is mechanical: read items directly for the evidence.`,
        ],
      },
      meta: {
        conversationId: null,
        durationSeconds: (Date.now() - startedAt) / 1000,
        usage: { resultCount: items.length },
      },
    };
  }

  return {
    name: spec.name,
    roles: ['search'],
    requirement: spec.requirement,
    isAvailable: (settings, env) =>
      splitApiKeys(settings.apiKey).length > 0 ||
      (spec.envKey !== undefined &&
        Object.hasOwn(env, spec.envKey) &&
        splitApiKeys(env[spec.envKey]).length > 0),
    execute,
  };
}
