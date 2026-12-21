// 把 MCP 服务端绑定到 DSH 的工具注册表。
//
// 与 protocol.ts 分开，是为了让线格式可以在不含任何 Cordis 痕迹的本地
// 假服务端上测试，而绑定逻辑也能在不牵扯线格式细节的情况下推敲。
//
// 有两条承重性质：
//
// 1. 连不上的服务端绝不能阻止插件启动。没有 MCP，搜索照样工作，所以一个
//    死掉的服务端只是少了一项便利，不是启动失败。
// 2. 每次注册都走 ctx.tools.register，它本来就绑在调用方的 fiber 上，
//    所以卸载插件就会移除这些工具，本模块无需自己维护一份清单。但清理
//    句柄仍然会被收集并返回，因为插件要监视配置文件、在服务端设置于运行中
//    变更时替换它的工具：整条 fiber 级的拆除对这种粒度来说太粗了。
import type { McpServerConfig, McpToolSpec } from './protocol.ts';
import { McpConnection as Connection, isServerNameValid, publicToolName } from './protocol.ts';
import { formatErrorWithCause } from '../util/errorCause.ts';
import { maskUrlCredentials, redactSecrets } from '../util/redact.ts';

/**
 * DSH 工具运行时接受的输出形状。
 *
 * `assertSupportedJsonSchema` 只允许 JSON Schema 的一小部分子集，而 MCP
 * 工具的结果是任意的内容数组。把它包进这个记录里才使它可注册；这个形状
 * 照抄宿主自己的 MCP 客户端，好让同一种工具无论由哪一侧注册看起来都一样。
 */
export const MCP_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    content: { type: 'array', items: {} },
  },
  required: ['content'],
  additionalProperties: false,
} as const;

/** 把 MCP 结果的文本块摊平成模型读到的那段文本。 */
export function extractText(content: unknown): string {
  if (!Array.isArray(content)) {
    return typeof content === 'string' ? content : '';
  }
  return content
    .map((block) => {
      if (typeof block === 'string') {
        return block;
      }
      const record = block as { type?: unknown; text?: unknown };
      if (record.type === 'text' && typeof record.text === 'string') {
        return record.text;
      }
      return '';
    })
    .filter((line) => line !== '')
    .join('\n\n');
}

export interface McpRegistration {
  /** 模型看到的工具名。 */
  name: string;
  /** 服务端自己的写法，实际调用时用它。 */
  rawName: string;
  serverKey: string;
}

/** 某个服务端贡献了什么，供诊断界面使用。 */
export interface McpServerReport {
  serverKey: string;
  url: string;
  connected: boolean;
  tools: string[];
  /** 该服务端为何什么都没贡献（当它确实没贡献时）。 */
  error?: string;
  /**
   * 被跳过、但不算失败的条目（例如宿主已有同名工具）。
   *
   * 与 `error` 分开的原因：调用方按 `error !== undefined` 判断「要不要重试」，
   * 而「宿主已占用某个工具名」是稳定的既成事实——重试只会每 30 秒重复一次
   * 同样的跳过。跳过必须可观测，但不能触发重试。
   */
  skipped?: string[];
}

export interface RegisterMcpOptions {
  /** 服务端键到配置的映射。键必须已是已知合法的。 */
  servers: Record<string, McpServerConfig>;
  /** 每个服务端的工具白名单。缺省表示服务端公布的全部工具。 */
  allowTools?: Record<string, string[]>;
  /** 覆盖推导出的工具名，键为 `<serverKey>/<rawName>`。 */
  toolNames?: Record<string, string>;
  /** 已被内置工具占用的名字；冲突会被拒绝。 */
  reservedNames?: readonly string[];
  logger?: (message: string) => void;
}

/** 各服务端的报告，外加调用方必须接线的那两个操作。 */
export interface McpRegistrationResult {
  reports: McpServerReport[];
  /** 关闭本次注册打开的所有会话。幂等。 */
  closeAll: () => Promise<void>;
  /**
   * 移除本次注册添加的所有工具。它与 `closeAll` 分开，是为了让配置变更
   * 能先摘掉工具、再重新注册，而调用方无需伸手进宿主内部结构。
   */
  disposeTools: () => void;
}

/**
 * 把每个已启用服务端的工具注册到 context 上。
 *
 * 每个服务端返回一份报告，这样插件能告诉用户发生了什么，而不必以启动失败
 * 收场。数字与措辞刻意按服务端分开：「context7 需要密钥」和「grep 连不上」
 * 是两种不同的修法。
 */
export async function registerMcpServers(
  ctx: {
    tools: {
      register: (definition: unknown) => unknown
      /** 宿主已有的工具视图：用来在注册前检测同名占用。 */
      get?: (name: string) => unknown
    }
  },
  options: RegisterMcpOptions,
): Promise<McpRegistrationResult> {
  const reserved = new Set(options.reservedNames ?? []);
  const claimed = new Set<string>(reserved);
  const reports: McpServerReport[] = [];
  /** 为已注册的工具保持打开的连接，由调用方关闭。 */
  const keepAlive: Connection[] = [];
  /** 本轮注册的工具对应的撤销函数。 */
  const disposeTools_ = [] as Array<() => void>;
  let closed = false;
  const closeAll = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    await Promise.all(keepAlive.map((c) => c.close().catch(() => undefined)));
  };

  // 握手是纯网络等待，服务端之间互不依赖，所以并发做。
  //
  // 串行握手的总时间是各服务端耗时之和：实测 grep 1.5 秒 + context7 2.3 秒
  // 串行要 4.4 秒，而它们本来可以同时进行，取最慢的那个就够了。插件在 apply
  // 阶段启动这台机器上的工具，用户就在等这一刻。
  //
  // 但注册工具不能并发：`claimed` 用来拒绝两个服务端抢同一个工具名，并发写入
  // 会让两个同名的都通过检查。所以分两段——先并发拿结果，再按原顺序串行注册，
  // 重名检测的语义一字未变。
  type Handshake =
    | { ok: true; serverKey: string; connection: Connection; advertised: McpToolSpec[] }
    | { ok: false; serverKey: string; error: string };

  const handshakes = await Promise.all(
    Object.entries(options.servers).map(async ([serverKey, server]): Promise<Handshake | undefined> => {
      if (server.enabled === false) {
        return undefined;
      }
      if (!isServerNameValid(serverKey)) {
        // 这个键会成为工具名的一部分，所以不可用的键等于不可用的工具。
        // 明说出来，而不是注册一堆半成品的名字。
        return {
          ok: false,
          serverKey,
          error: `server key "${serverKey}" must match [A-Za-z0-9_-]{1,32}`,
        };
      }
      let connection: Connection | undefined;
      try {
        connection = new Connection(server);
        const advertised = await connection.listTools();
        return { ok: true, serverKey, connection, advertised };
      } catch (error) {
        // 连不上只影响它自己：其余服务端照常注册，一次失败不该让工具全消失。
        await connection?.close().catch(() => undefined);
        return {
          ok: false,
          serverKey,
          // 用带 cause 的格式化：裸 fetch 抛的是 "fetch failed"，真正的
          // 原因（ENOTFOUND / ECONNREFUSED / TLS）藏在 cause 里。只取 message
          // 会让「连不上」永远看不出是 DNS 还是代理还是证书。
          error: redactSecrets(
            maskUrlCredentials(formatErrorWithCause(error)),
            Object.values(server.headers ?? {}),
          ),
        };
      }
    }),
  );

  for (const handshake of handshakes) {
    if (handshake === undefined) {
      continue;
    }
    const { serverKey } = handshake;
    const server = options.servers[serverKey] as McpServerConfig;
    const report: McpServerReport = {
      serverKey,
      url: maskUrlCredentials(server.url),
      connected: false,
      tools: [],
    };

    if (!handshake.ok) {
      report.error = handshake.error;
      reports.push(report);
      continue;
    }

    const connection = handshake.connection;
    const allowed = options.allowTools?.[serverKey];
    const eligible = handshake.advertised.filter(
      (tool: McpToolSpec) => allowed === undefined || allowed.includes(tool.name),
    );

    for (const tool of eligible) {
      const overrideKey = `${serverKey}/${tool.name}`;
      const name = options.toolNames?.[overrideKey] ?? publicToolName(serverKey, tool.name);
      if (claimed.has(name)) {
        // 「已占用」是稳定事实，不是可重试的故障：记进 skipped 而非 error，
        // 否则调用方会每 30 秒重试一次同样的跳过。
        (report.skipped ??= []).push(`"${name}" is already taken`);
        continue;
      }
      // 宿主里可能已经有同名工具（例如别的插件也接了同一个 MCP 服务端）。
      // 只看本模块自己的 claimed 集合是不够的：register 在宿主层撞名会抛，
      // 而下面的 try/catch 会把整趟注册判失败，导致**所有** MCP 工具集体失效。
      // 先查一次宿主视图，已存在就只跳过这一个工具，并如实记进报告。
      const alreadyInHost = (() => {
        try {
          return typeof ctx.tools?.get === 'function' ? ctx.tools.get(name) !== undefined : false;
        } catch {
          return false;
        }
      })();
      if (alreadyInHost) {
        (report.skipped ??= []).push(`"${name}" is already registered by the host`);
        continue;
      }
      claimed.add(name);
      const toolConnection = connection;
      // 逐个工具 try/catch：一个工具注册失败不该连累同服务器或其它服务器的
      // 其它工具。真正需要放弃的只有连接本身。
      try {
        const registered = ctx.tools.register({
          name,
          description:
            tool.description ?? `Tool ${tool.name} provided by the MCP server "${serverKey}".`,
          parameters: (tool.inputSchema ?? { type: 'object', properties: {} }) as Record<
            string,
            unknown
          >,
          output: {
            schema: MCP_OUTPUT_SCHEMA,
            render: (_args: unknown, value: unknown) => [
              {
                type: 'text',
                text:
                  extractText((value as { content?: unknown } | undefined)?.content) ||
                  '(no content)',
              },
            ],
          },
          // 扇出的搜索引擎是并发跑的；一个声明自己不安全的 MCP 工具
          // 会排在其他所有调用后面串行执行。
          isConcurrencySafe: () => true,
          async execute(args: unknown, exec: { signal?: AbortSignal }) {
            // 信号往下传，而不是在这里只看一眼就算数：只看一眼只能拦住还没
            // 出发的调用，拦不住已经在飞的请求。传下去之后，用户点停止，
            // fetch 会自己中止，服务端那边也就不会继续算下去。
            const result = await toolConnection.callTool(
              tool.name,
              (args ?? {}) as Record<string, unknown>,
              exec?.signal,
            );
            // 不能透传 MCP 的原始 result：宿主会用 output.schema 校验成功值
            // （MCP_OUTPUT_SCHEMA 只允许 { content }，且 additionalProperties
            // 为 false），带 structuredContent / _meta 的结果会整体被判非法。
            // isError 的结果按宿主契约转成失败，并把服务端给的文本带进消息，
            // 与官方 mcp-client 的做法一致。
            const record = (result ?? {}) as { content?: unknown; isError?: unknown };
            if (record.isError === true) {
              const text = extractText(record.content);
              throw new Error(
                redactSecrets(
                  text || `MCP tool ${tool.name} failed`,
                  Object.values(server.headers ?? {}),
                ),
              );
            }
            return { content: Array.isArray(record.content) ? record.content : [] };
          },
        });
        if (typeof registered === 'function') {
          disposeTools_.push(registered as () => void);
        }
        report.tools.push(name);
      } catch (error) {
        // 保留 claimed 里的名字：同服务器内后续同名工具仍应被视为已占用。
        report.error = `tool name "${name}" could not be registered: ${redactSecrets(
          error instanceof Error ? error.message : String(error),
          Object.values(server.headers ?? {}),
        )}`;
      }
    }
    report.connected = true;
    // 连接会保持打开：刚注册的工具每次使用都会调用它，在这里拆除会话
    // 会让每次工具调用都付出一次重新握手的代价。生命周期由插件的 fiber
    // 负责——调用方的一个 `ctx.effect` 会在卸载时关闭它。
    //
    // 但一条工具都没注册的连接没有使用者（工具全被 allowTools 过滤、或全部
    // 重名被跳过）：它只会占着 socket、内存与服务端会话，直到卸载或下次
    // 配置变更。立即释放它。
    if (report.tools.length > 0) {
      keepAlive.push(connection);
    } else {
      await connection.close().catch(() => undefined);
    }
    reports.push(report);
  }

  const disposeTools = (): void => {
    for (const undo of disposeTools_) {
      try {
        undo();
      } catch {
        // 已经消失的工具不值得当成错误上报。
      }
    }
    disposeTools_.length = 0;
  };
  return { reports, closeAll, disposeTools };
}
