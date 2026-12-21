// 手写的 MCP 客户端，只实现 Streamable HTTP 传输。
//
// 范围刻意收窄：只做工具，不做 stdio、不做 OAuth、不做 resources 与 prompts、
// 不做流续传。这正是 `mcp.grep.app` 与 `mcp.context7.com` 需要的，而两者
// 都允许匿名访问。
//
// 这个客户端做了、而一个朴素 POST 会漏掉的协议工作：
//
// - `initialize` 必须是第一个请求，之后必须先发 `notifications/initialized`
//   才能调任何 `tools/*`。多数服务端会拒绝顺序不对的调用。
// - 响应可能是 `application/json`，也可能是 SSE 流；两种都正常，两种都得能读。
// - 服务端可能会分配 `Mcp-Session-Id`，之后每个请求都必须回显它。它过期时
//   服务端返回无 body 的 404，唯一的补救是重新握手。
// - 协商完成后必须发送 `MCP-Protocol-Version`。
import { createHash } from 'node:crypto';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import { MAX_RESPONSE_BYTES, readBodyBounded } from '../util/boundedBody.ts';
import { resolveExplicitProxy } from '../util/explicitProxy.ts';
import { resolveProxyForUrl } from '../util/proxy.ts';
import { maskUrlCredentials, redactSecrets } from '../util/redact.ts';

export interface McpServerConfig {
  transport: 'streamable-http';
  url: string;
  enabled?: boolean;
  /** 附加的请求头，例如 Context7 的 API 密钥。 */
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * 这个 server 的代理。语义与引擎的 `proxy` 完全一致：
   * - `undefined`：跟随机器上的 http_proxy / https_proxy / no_proxy
   * - `null`：直连（卡片里写 `direct`）
   * - URL：只用这个代理
   *
   * 为什么要单独一项：MCP 端点常年在外网，而用户的搜索代理和 MCP 代理
   * 未必是同一个；引擎侧已经支持按项配置，MCP 侧没理由被迫吃全局。
   */
  proxy?: string | null;
}

export interface McpToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const HANDSHAKE_PROTOCOL_VERSION = DEFAULT_PROTOCOL_VERSION;

/** 宿主自己的工具名契约，这里等价复制，好让同一个名字在两边含义一致。 */
const MAX_PUBLIC_NAME_LENGTH = 64;
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g;
/** `AbortSignal.timeout` 与 Node 计时器接受的毫秒上限。 */
const MAX_TIMER_MS = 2_147_483_647;
const HASH_LENGTH = 12;
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export function isServerNameValid(name: string): boolean {
  return SERVER_NAME_PATTERN.test(name);
}

/**
 * `mcp__<server>__<tool>`，折叠到宿主接受的字符集，超长时用稳定的哈希缩短。
 */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`;
  const normalized = joined.replace(INVALID_NAME_CHARS, '_');
  // 折叠字符并不是触发哈希的原因：一个不得不折叠但长度仍够的名字完全可读。
  // 只有超长才会强制成带哈希后缀的缩短形式，而哈希正是用来让两个折叠后
  // 前缀相同的工具保持区分的东西。
  if (normalized.length <= MAX_PUBLIC_NAME_LENGTH) {
    return normalized;
  }
  const hash = createHash('sha256')
    .update(`${serverName}\0${rawName}`)
    .digest('hex')
    .slice(0, HASH_LENGTH);
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`;
}

/**
 * 从 SSE 响应体里读出 JSON-RPC 消息。
 *
 * 注释行（`:`）是保活，空行分隔事件，而 `data:` 载荷可能拆成好几行。
 * 解析不了 JSON 的内容直接跳过，而不是当作致命错误：服务端有权发出
 * 本客户端不认识的事件类型，一帧跑偏不能把后面真正的答案弄丢。
 */
export function parseSseMessages(body: string): JsonRpcMessage[] {
  const messages: JsonRpcMessage[] = [];
  for (const event of body.split(/\r?\n\r?\n/)) {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    if (dataLines.length === 0) {
      continue;
    }
    try {
      messages.push(JSON.parse(dataLines.join('\n')) as JsonRpcMessage);
    } catch {
      // 这个客户端读不懂的一帧，不是调用方能够处理的那种错误。
    }
  }
  return messages;
}

export class McpProtocolError extends Error {
  readonly code?: number;

  constructor(
    message: string,
    code?: number,
    secrets: ReadonlyArray<string | undefined | null> = [],
  ) {
    // 所有协议错误的统一出口：上游回显的 URL 凭据（userinfo 与查询串）
    // 与本连接请求头里的已知密钥都在这里抹掉，涵盖 request / JSON-RPC error /
    // notify / handshake 以及未来的抛错点。
    super(redactSecrets(maskUrlCredentials(message), secrets));
    this.name = 'McpProtocolError';
    this.code = code;
  }
}

/**
 * 一条服务端连接。
 *
 * 不在多次运行之间共享：MCP 服务端可能是无状态的，而对一个本就并发扇出
 * 请求的搜索引擎来说，占着一只 socket 不关也换不来任何好处。
 */
export class McpConnection {
  private sessionId: string | undefined;
  private protocolVersion = HANDSHAKE_PROTOCOL_VERSION;
  private initialized = false;
  /** 正在进行中的握手：并发调用共享它，避免各握一次、互相覆盖 sessionId。 */
  private handshakeInFlight?: Promise<void>;
  /**
   * 这条连接专用的代理 dispatcher。
   *
   * 代理配置属于整条连接而不是单个请求：每个请求新建一个 Agent 且从不
   * close，keep-alive 的连接池会一直活到进程结束。生命周期与连接对齐，
   * 由 close() 收尾；对照写法是 util/timedRequest.ts（那里是一次请求一个
   * dispatcher，所以它在 finally 里关）。
   */
  private dispatcher?: EnvHttpProxyAgent;
  /**
   * close() 之后这条连接就是终态。
   *
   * 没有这个标记时，关闭后的下一次调用会重新握手，`dispatcher ??=` 也会
   * 重建一个代理连接池，而它再也没人关闭了（热重载窗口里的一次在飞调用
   * 就能留下这样一个池）。关闭必须是不可逆的。
   */
  private closed = false;
  private readonly config: McpServerConfig;
  /** 一次工具调用允许的时间。用户配的 `timeoutMs` 管的是这个。 */
  private readonly toolTimeoutMs: number;
  /**
   * 握手允许的时间。
   *
   * 与工具调用分开，因为它们是两种完全不同性质的等待：握手只是几次 HTTP
   * 往返，实测一两秒就够；而一次 `tools/call` 可能真的在服务端算很久。用同一
   * 个 30 秒的上限管两件事，代价是一个死掉的服务端会把插件启动拖住 30 秒——
   * 而它其实在第一秒就已经没救了。
   *
   * 用户显式配的 `timeoutMs` 仍然压过这里的默认值：有人跑在慢链路上，10 秒
   * 也许不够。
   */
  private readonly handshakeTimeoutMs: number;

  constructor(config: McpServerConfig, options: { timeoutMs?: number } = {}) {
    this.config = config;
    // 配置是不可信输入：字符串、负数、小数、NaN 都会让 AbortSignal.timeout
    // 抛 TypeError/RangeError，于是这个 server 每次连接都失败，也不会回退
    // 到文档写的默认值。只接受 Node 计时器能表达的正整数毫秒，其余当作没配。
    const raw = config.timeoutMs;
    const timeout =
      typeof raw === 'number' && Number.isInteger(raw) && raw > 0 && raw <= MAX_TIMER_MS
        ? raw
        : undefined;
    this.toolTimeoutMs = options.timeoutMs ?? timeout ?? 30_000;
    this.handshakeTimeoutMs = timeout ?? Math.min(this.toolTimeoutMs, 10_000);
  }

  get serverUrl(): string {
    return this.config.url;
  }

  /**
   * 所有出站请求的唯一入口：按 `config.proxy` 决定走不走代理。
   *
   * 为什么必须集中一处：这个文件里有四个 fetch 调用点（请求、通知、
   * 握手、删会话）。漏掉任何一个都会让「配了代理却仍直连」以最难查的
   * 形式出现——大部分调用正常，只有某一种操作失败。
   *
   * 三路语义与引擎侧一致（见 `util/explicitProxy.ts`）：
   * - `undefined`：按机器上的 proxy 环境变量解析
   * - `null`：直连，且绝不查环境变量
   * - URL：只用这一个代理
   *
   * 与引擎侧唯一的差别是未配置时的默认值：引擎默认直连，MCP 跟随
   * http_proxy / https_proxy / no_proxy。MCP 端点常年在外网、用户未必知道
   * 该给哪个 server 单独配代理，跟随环境变量是这里一贯的行为；显式写了
   * `direct` / `none` / `system` 时则走与引擎同一套解析。
   */
  private async proxyFetch(url: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
    const explicit = this.config.proxy;
    // 关键字必须经同一套解析再分派：`EnvHttpProxyAgent` 只接受 URL，
    // 把 'direct' / 'none' / 'system' 原样喂进去会抛 Invalid URL，
    // 整个 MCP server 于是从工具表里消失。null 本来就是直连，无需解析。
    const normalized =
      explicit === undefined || explicit === null ? explicit : resolveExplicitProxy(explicit);
    const proxyUrl =
      normalized === undefined ? resolveProxyForUrl(new URL(url), process.env) : normalized;

    if (proxyUrl === null) {
      // 显式直连或环境里没有代理：不要挂 dispatcher，否则会把
      // 一台本该直连的机器绕进代理。
      return fetch(url, init);
    }

    // 给代理一个空的 noProxy：上面已经解析过，这里必须无条件使用它。
    //
    // 注意不要在这里 close：`await fetch(...)` 只等到响应头，body 还要读，
    // 而 close 会拆掉承载 body 的连接池，于是调用方拿到一个已经开始死的
    // 响应——症状是 "fetch failed" 而不是代理错误，极难查。dispatcher 归
    // 这条连接所有，在 close() 里统一关。
    //
    // **必须用 undici 自己导出的 fetch，不能用全局那个。** dispatcher 是
    // npm undici 8 的 Dispatcher，而 Node 22 内置的 undici 是 6.x：内置
    // fetch 收到外来的 handler 会直接抛 `invalid onRequestStart method`
    // （见 util/timedRequest.ts 的实测记录）。package.json 的 engines.node
    // 是 >=22.19，所以那个运行时就落在支持域内，不能只在本机 Node 26 上碰运气。
    // 直连分支没有 dispatcher，继续用全局 fetch：provider 测试都是
    // `vi.stubGlobal('fetch')` 打的桩。
    this.dispatcher ??= new EnvHttpProxyAgent({ httpProxy: proxyUrl, httpsProxy: proxyUrl, noProxy: '' });
    return undiciFetch(url, {
      ...init,
      dispatcher: this.dispatcher,
    } as unknown as Parameters<typeof undiciFetch>[1]) as unknown as Promise<Response>;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.config.headers,
      ...extra,
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }
    if (this.initialized) {
      headers['mcp-protocol-version'] = this.protocolVersion;
    }
    return headers;
  }

  /** 当前连接配置里的请求头值：协议错误统一按这些已知秘密脱敏。 */
  private errorSecrets(): ReadonlyArray<string | undefined | null> {
    return Object.values(this.config.headers ?? {});
  }

  /**
   * 本次调用的取消信号：本次调用的超时，加上调用方传进来的那个。
   *
   * 两者用 AbortSignal.any 合并，谁先到都算取消。于是超时保护照旧，而用户
   * 中途点停止也能真的把在飞的请求掐断，而不是让它跑完再自己超时。
   */
  private signalFor(external: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.initialized ? this.toolTimeoutMs : this.handshakeTimeoutMs);
    return external === undefined ? timeout : AbortSignal.any([timeout, external]);
  }

  /**
   * 握手阶段的取消信号：自身握手超时 + 调用方外部信号。
   *
   * 不能用 signalFor：handshake 在 notify 之前已把 initialized 置为 true，
   * signalFor 会因此改用 toolTimeoutMs，破坏握手超时语义。
   */
  private handshakeSignal(external: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(this.handshakeTimeoutMs);
    return external === undefined ? timeout : AbortSignal.any([timeout, external]);
  }

  /**
   * 一次 JSON-RPC 请求。返回与之匹配的响应消息。
   *
   * 404 是协议表达「会话已没了」的方式，所以它会触发一次重新握手加一次重试。
   * 其他情况一律不重试：401 或格式不对的响应意味着服务端拒绝了这次调用，
   * 重复一遍只会再失败一次。
   */
  private async request(
    body: Record<string, unknown>,
    id: number,
    allowReconnect = true,
    external?: AbortSignal,
  ): Promise<JsonRpcMessage> {
    if (this.closed) {
      throw new McpProtocolError(
        `MCP connection to ${maskUrlCredentials(this.config.url)} is closed.`,
        undefined,
        this.errorSecrets(),
      );
    }
    const response = await this.proxyFetch(this.config.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: this.signalFor(external),
    });

    if (response.status === 202) {
      // 202 也可能带正文。不消费它，undici 就无法把这条连接放回池里，
      // 下一次请求只能新建连接；正文本身也没有用处，读掉即弃。
      // 仍要过有界读取：状态码不是「正文很小」的保证，恶意服务端可以在
      // 202 里持续吐数据。正文本就丢弃，超限时读到上限即止即可。
      await readBodyBounded(response, MAX_RESPONSE_BYTES, 'MCP').catch(() => '');
      return {};
    }
    if (response.status === 404 && allowReconnect) {
      // 会话可能已经过期。重来一次；第二次再 404 就是真的了。
      // 与 202 分支同理：不读掉正文，这条连接就回不到 undici 的连接池。
      // 正文本身没有用途（404 的原因由下一轮握手的结果说明），读掉即弃；
      // 同样必须有界，避免一个「404 但无限吐数据」的端点吃光宿主内存。
      await readBodyBounded(response, MAX_RESPONSE_BYTES, 'MCP').catch(() => '');
      this.sessionId = undefined;
      this.initialized = false;
      await this.handshake(external);
      if (Object.hasOwn(body, 'id')) {
        // 重试同样带上调用方的信号，否则取消能力在这一次重试里就断了。
        return this.request(body, id, false, external);
      }
      return {};
    }

    const text = await readBodyBounded(response, MAX_RESPONSE_BYTES, 'MCP');
    if (!response.ok) {
      // URL 可能带 userinfo、正文可能回显请求头里的密钥：两者都会进
      // registry 报告、插件日志与 mcp-health.json，所以先脱敏再拼。
      const safeUrl = maskUrlCredentials(this.config.url);
      const safeText = redactSecrets(text.slice(0, 300), Object.values(this.config.headers ?? {}));
      throw new McpProtocolError(
        `MCP server ${safeUrl} answered ${response.status}.${text ? ` ${safeText}` : ''}`,
        undefined,
        this.errorSecrets(),
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    const messages = contentType.includes('event-stream')
      ? parseSseMessages(text)
      : (() => {
          try {
            return [JSON.parse(text) as JsonRpcMessage];
          } catch {
            return [];
          }
        })();

    // 先按 id 匹配，字符串等价：服务端可以把数字 id 回成 "3"。
    // 兜底只接受真正的响应（无 method，且有 result 或 error）：SSE 流最后
    // 一条可能是通知，把它当结果会让 callTool 拿到 undefined，registry 再
    // 把 (result ?? {}) 变成一次空成功，失败原因彻底丢失。
    const byId = messages.find((message) => String(message.id) === String(id));
    const last = messages[messages.length - 1];
    const lastIsResponse =
      last !== undefined &&
      last.method === undefined &&
      (last.result !== undefined || last.error !== undefined);
    const matched = byId ?? (lastIsResponse ? last : undefined);
    if (matched === undefined) {
      throw new McpProtocolError(
        `MCP server ${maskUrlCredentials(this.config.url)} returned no response for request ${id}.`,
        undefined,
        this.errorSecrets(),
      );
    }
    if (matched.error !== undefined) {
      throw new McpProtocolError(
        matched.error.message ?? 'MCP server returned an error with no message',
        matched.error.code,
        this.errorSecrets(),
      );
    }
    return matched;
  }

  private async notify(method: string, external?: AbortSignal): Promise<void> {
    const response = await this.proxyFetch(this.config.url, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ jsonrpc: '2.0', method }),
      signal: this.handshakeSignal(external),
    });
    // 通知也有响应：必须先读掉正文（否则连接无法复用），再看状态码。
    // 早先两件事都没做，于是服务端对通知的拒绝被完全吞掉，连接也一直占着。
    // 正文只用于错误信息，所以同样有界读取：超限时截到上限、错误照常报出。
    const text = await readBodyBounded(response, MAX_RESPONSE_BYTES, 'MCP').catch(() => '');
    if (!response.ok) {
      const safeUrl = maskUrlCredentials(this.config.url);
      const safeText = redactSecrets(text.slice(0, 300), Object.values(this.config.headers ?? {}));
      throw new McpProtocolError(
        `MCP server ${safeUrl} refused ${method} with ${response.status}.${text ? ` ${safeText}` : ''}`,
        undefined,
        this.errorSecrets(),
      );
    }
  }

  /**
   * 先 initialize，再 notifications/initialized。单次运行内幂等，并发安全。
   *
   * 两个调用同时遇到 404 时会并发进入这里：没有共享的进行中 Promise 的话，
   * 它们各握一次手，后写者覆盖 sessionId，前者手里的连接就废了。共享握手
   * 的取消由首个发起者的信号决定；失败后 in-flight 被清空，调用方可重试。
   */
  async handshake(external?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new McpProtocolError(
        `MCP connection to ${maskUrlCredentials(this.config.url)} is closed.`,
        undefined,
        this.errorSecrets(),
      );
    }
    if (this.initialized) {
      return;
    }
    if (this.handshakeInFlight !== undefined) {
      return this.handshakeInFlight;
    }
    const inFlight = this.doHandshake(external);
    this.handshakeInFlight = inFlight;
    try {
      await inFlight;
    } finally {
      // 只清自己：close() 或另一轮握手可能已经换掉了这个槽位。
      // 失败也必须清空，否则一次失败会让这条连接永远无法重试。
      if (this.handshakeInFlight === inFlight) {
        this.handshakeInFlight = undefined;
      }
    }
  }

  private async doHandshake(external?: AbortSignal): Promise<void> {
    const initId = 1;
    const response = await this.proxyFetch(this.config.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...this.config.headers,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: {
          protocolVersion: HANDSHAKE_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'searchfuse', version: '1.0.0' },
        },
      }),
      signal: this.handshakeSignal(external),
    });

    // 会话 id 藏在这个响应的响应头里，要在解析 body 之前就取出来。
    const assigned = response.headers.get('mcp-session-id');
    if (assigned) {
      this.sessionId = assigned;
    }

    const text = await readBodyBounded(response, MAX_RESPONSE_BYTES, 'MCP');
    if (!response.ok) {
      // 同 request()：URL 与正文都可能带凭据，先脱敏再拼消息。
      const safeUrl = maskUrlCredentials(this.config.url);
      const safeText = redactSecrets(text.slice(0, 300), Object.values(this.config.headers ?? {}));
      throw new McpProtocolError(
        `MCP server ${safeUrl} refused initialize with ${response.status}.${text ? ` ${safeText}` : ''}`,
        undefined,
        this.errorSecrets(),
      );
    }
    // initialize 的响应允许是 JSON 或 SSE：两种都必须读出协商版本。
    // 只解析 JSON 时，SSE 服务端协商出的旧版本不会写进 protocolVersion，
    // 后续 mcp-protocol-version 头与实际不符，严格的服务端会拒绝 tools/list。
    const contentType = response.headers.get('content-type') ?? '';
    const messages = contentType.includes('event-stream')
      ? parseSseMessages(text)
      : text === ''
        ? []
        : (() => {
            try {
              return [JSON.parse(text) as JsonRpcMessage];
            } catch {
              return [];
            }
          })();
    // 优先 id 等于 initId 的那条（字符串等价），否则任何带
    // result.protocolVersion 的消息都算数。
    const versionMessage =
      messages.find(
        (message) => String(message.id) === String(initId) && message.result !== undefined,
      ) ??
      messages.find(
        (message) =>
          (message.result as { protocolVersion?: unknown } | undefined)?.protocolVersion !==
          undefined,
      );
    const version = (versionMessage?.result as { protocolVersion?: unknown } | undefined)
      ?.protocolVersion;
    if (typeof version === 'string' && version !== '') {
      this.protocolVersion = version;
    }

    // 赋值必须放在通知之前：协议版本头跟着那条通知走，晚赋值会让通知里
    // 少一个头。但通知失败时必须回滚——留着 initialized=true 会让下一次
    // handshake 直接早退，而服务端根本没收到 initialized，后续 tools/call
    // 全在一个服务端不认可的状态上继续。
    this.initialized = true;
    try {
      await this.notify('notifications/initialized', external);
    } catch (error) {
      this.initialized = false;
      throw error;
    }
  }

  async listTools(): Promise<McpToolSpec[]> {
    await this.handshake();
    const collected: McpToolSpec[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const response = await this.request(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: cursor === undefined ? {} : { cursor },
        },
        2,
      );
      const result = response.result as
        | { tools?: McpToolSpec[]; nextCursor?: string }
        | undefined;
      for (const tool of result?.tools ?? []) {
        collected.push(tool);
      }
      cursor = result?.nextCursor;
      if (cursor === undefined || cursor === '') {
        break;
      }
    }
    return collected;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new McpProtocolError(
        `MCP call ${name} was cancelled before it started.`,
        undefined,
        this.errorSecrets(),
      );
    }
    await this.handshake(signal);
    const response = await this.request(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name, arguments: args },
      },
      3,
      true,
      signal,
    );
    return response.result;
  }

  /** 显式拆除。405 意味着服务端把会话留给自己管。 */
  async close(): Promise<void> {
    this.closed = true;
    if (this.sessionId) {
      try {
        await this.proxyFetch(this.config.url, {
          method: 'DELETE',
          headers: { 'mcp-session-id': this.sessionId, ...this.config.headers },
          signal: AbortSignal.timeout(5_000),
        });
      } catch {
        // 连接本来就要被丢弃了；一次失败的告别不是用户能看见的问题。
      }
    }
    this.sessionId = undefined;
    this.initialized = false;
    // DELETE 也可能现建了一个 dispatcher，所以放在它之后统一收尾。
    await this.dispatcher?.close().catch(() => undefined);
    this.dispatcher = undefined;
  }
}
