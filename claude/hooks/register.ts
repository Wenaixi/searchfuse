// Claude Code Mod 的唯一手写代码。
//
// 职责：把宿主的 `WebSearch` 调用接管过来，用 searchfuse 的聚合结果回答；
// 任何一步失败就交回宿主原生实现（`next(e)`），绝不让用户因为插件坏了而
// 失去搜索能力。
//
// 为什么 spawn 子进程而不是自己实现聚合：聚合逻辑只存在于 `src/search.ts`，
// 编译成 `dist/kernel.js`。这里只负责「问一句、拿结果、翻译成宿主形状」。
//
// 宿主的硬约束（全部实测确认，违反会被 `claude plugin validate` 拒绝）：
//
// - `$` 只能在 hook 体内部以 `$.noun.method(...)` 出现，不能当参数传给自由函数
// - 辅助函数必须在文件顶层声明（函数声明或 const 绑定）
// - 不能 import 任何非相对路径、非 `claude-code` 的模块——所以在本地声明
//   用到的形状，而不是从宿主导入类型（那个模块在安装包里不存在）
// - 参数必须显式标注类型，否则 `TS7006`
// - **只允许静态相对 import，明确禁止动态 `import()`**（实测报
//   「a dynamic import(); a hooks module imports its own files with an import
//   declaration」）。所以三宿主共用的服务定位逻辑不是动态加载的产物，而是
//   同目录的一份源码副本，由 `hosts sync` 随这个文件一起复制过去。
//
//   说明符写成 `./serveLink.js` 而不是 `./serveLink.ts`：后者会被
//   `claude plugin validate` 判成 TS5097（「只有开了 allowImportingTsExtensions
//   才能以 .ts 结尾」），而 validate 不读本目录的 tsconfig。实测 `.js` 说明符
//   能正常解析到同目录的 `.ts` 源文件（mod 加载日志里 MARK 打印成功），
//   这也是宿主报错信息本身推荐的形式。
import { SEARCH_TIMEOUT_MS, isAbortLike, locateAndRequest, pollUntilHealthy } from './serveLink.js';

/**
 * 宿主的 tsconfig 不含 ESNext lib，`import.meta.url` 报 TS2339。运行时它
 * 是存在的（hooks 模块以 ES module 加载），所以本地声明形状而不是换写法。
 */
const moduleUrl = (import.meta as unknown as { url: string }).url;

/** kernel 的绝对路径。插件根在 `hooks/` 的上一级，产物在同级 `dist/`。 */
/** kernel 的绝对路径同样来自 settings（见 runtimePathFromSettings）。 */

/** 唤醒服务的上限。与 omp 扩展侧的 WAKE_TIMEOUT_MS 保持一致。 */
const WAKE_TIMEOUT_MS = 15_000;

/**
 * 宿主在 hook 里注入的 `$` 的**最小形状**：只声明这个 hook 真正调用的方法。
 *
 * 宿主不在安装包里提供类型声明（实测：全局安装只有 `sdk-tools.d.ts`，
 * 没有 `.claude-plugin/types/`），所以在本地声明。只写用到的部分，多写一个
 * 就等于替宿主承诺了一件没验证过的事。
 */
interface HostDollar {
  settings: {
    read(args: { key: string; signal?: unknown }): Promise<unknown>;
  };
  process: {
    run(args: {
      argv: string[];
      timeoutMs?: number;
      signal?: unknown;
    }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  };
  fs: {
    read(path: string): Promise<string>;
  };
  http: {
    fetch(
      url: string,
      init?: { method?: string; headers?: Record<string, string>; body?: string },
    ): Promise<{ status: number; ok: boolean; text: string; headers?: Record<string, string> }>;
  };
  tool: {
    /**
     * 注册一个工具。宿主会强制全名为 `mcp__<plugin>__<name>`（实测），
     * 所以传 `web_search` 得到的是 `mcp__searchfuse__web_search`。
     */
    register(spec: {
      name: string;
      description: string;
      inputSchema?: Record<string, unknown>;
      isDeferred?: boolean;
    }): Promise<unknown>;
  };
}

/** 我们的工具在宿主里的全名。 */
const TOOL_NAME = 'mcp__searchfuse__web_search';

/** 被移除的内置工具名。 */
const BUILTIN_SEARCH = 'WebSearch';

/** 事件载荷：`tool.call` 上 `e` 的字段直接摊在顶层（实测确认）。 */
interface ToolCallEvent {
  tool: string;
  query?: string;
  tool_use_id?: string;
}

/** 下一个 handler。`signal` 是事件被放弃时的中止信号。 */
interface HostNext {
  (event: unknown): unknown;
  signal?: unknown;
}

/**
 * 把宿主给的不透明 `signal` 收窄成 `AbortSignal`。
 *
 * 沙箱里 `next.signal` 的类型是 `unknown`（本地没有 AbortSignal 的声明来源），
 * 但它运行时就是宿主的取消信号。共享模块要的是具体类型，所以在这里收窄一次，
 * **只改类型不改语义**：传下去的还是同一个对象。
 */
function abortSignalOf(next: HostNext): AbortSignal | undefined {
  return next.signal as AbortSignal | undefined;
}

/** `on(...)` 的返回值：只有一个 `.catch`。 */
interface Registration {
  catch(handler: ($: HostDollar, e: ToolCallEvent, next: HostNext) => unknown): void;
}

/** 事件载荷：除了 tool.call，其它事件我们只关心 `value` 之类的通用字段。 */
type AnyEvent = Record<string, unknown>;

/**
 * `on(...)` 的最小形状。
 *
 * 宿主的 matcher 是可选的（`on('tool.call', { tool }, hook)` 与
 * `on('session.start', hook)` 都合法），所以这里给出重载形态而不是一个
 * 接受 `undefined` 的宽松签名——后者会让调用点看不出「哪个事件带 matcher」。
 */
interface HostOn {
  (event: string, matcher: Record<string, unknown>, handler: HandlerOf): Registration;
  (event: string, handler: HandlerOf): Registration;
}

/** 一个 hook 的形状。`e` 因事件而异，用宽类型让它能被每个调用点收窄。 */
type HandlerOf = ($: HostDollar, e: AnyEvent, next: HostNext) => Promise<unknown>;

/** 宿主原生 `WebSearchOutput` 的一条命中。 */
interface SearchHit {
  title: string;
  url: string;
  snippet?: string;
}

/** 翻译后的原生结果。字段与 `sdk-tools.d.ts` 的 `WebSearchOutput` 对齐。 */
interface NativeSearchOutput {
  query: string;
  results: Array<{ tool_use_id: string; content: SearchHit[] }>;
  durationSeconds: number;
}

/** `~/.searchfuse/runtime.json` 里我们关心的两字段。 */
interface ServeRuntime {
  port: number;
  token: string;
}

/** 缓存：服务重启换端口时靠「连接失败后重读」兜底，所以缓存可以放心用。 */
let cachedRuntime: ServeRuntime | undefined;
/** 缓存对应的 `runtime.json` 内容摘要，变了就重读。 */
let cachedStamp = '';

/**
 * 读 `~/.searchfuse/runtime.json`，拿到服务的端口与 token。
 *
 * 为什么走 `$.fs.read` 而不是 `$` 的其它通道：宿主的 hooks 沙箱**没有
 * `process`**（实测 `globalThis.process` 是 undefined），所以既不能 spawn
 * 也不能读环境变量里的 home；`$.fs.read` 是唯一能读绝对路径的入口。
 *
 * 缓存策略：文件不大，但每次搜索都读一次纯属浪费。用「文件内容变化就重读」
 * 判断——比 mtime 简单，且 runtime.json 只在服务起停时变。
 */
/**
 * 找到 `runtime.json` 的绝对路径与身份信息。
 *
 * 为什么需要这一步：宿主的 mod 沙箱里 **`~` 不展开**，`$.env.get('HOME')`
 * 也返回 undefined（实测），所以拿不到家目录。唯一可行的办法是让
 * `searchfuse hosts sync` 把绝对路径写进 Claude 的 settings，mod 通过
 * `$.settings.read` 读回来——那条通道是宿主明确支持的。
 *
 * 同时把 fingerprint 与候选端口带回来：runtime.json 会在服务被 kill 时
 * 消失（close 跑不到），那时只能靠这些候选端口逐个探 `/identity` 并把
 * 应答者自称的指纹与本机算好的比对。沙箱里没有 crypto，算不了指纹，
 * 所以由 CLI 侧预先写好。
 *
 * 读不到就返回 undefined：调用方据此回退到 `$.process.run` 直接跑 kernel。
 */
async function hostInfoFromSettings(
  $: HostDollar,
  next: HostNext,
): Promise<{ runtimePath?: string; fingerprint?: string; ports?: number[] } | undefined> {
  try {
    const value = await $.settings.read({ key: 'searchfuseHosts', signal: next.signal });
    const hosts = asRecord(value);
    const claude = asRecord(hosts?.claudeCode);
    if (claude === undefined) return undefined;
    const path = claude.runtimePath;
    const fingerprint = claude.fingerprint;
    const ports = claude.ports;
    return {
      runtimePath: typeof path === 'string' && path !== '' ? path : undefined,
      fingerprint: typeof fingerprint === 'string' && fingerprint !== '' ? fingerprint : undefined,
      ports: Array.isArray(ports) ? ports.filter((p): p is number => typeof p === 'number' && Number.isInteger(p)) : undefined,
    };
  } catch {
    return undefined;
  }
}

async function runtimePathFromSettings($: HostDollar, next: HostNext): Promise<string | undefined> {
  return (await hostInfoFromSettings($, next))?.runtimePath;
}

/**
 * 探一个端口的 `/identity`，返回它自报的指纹。
 *
 * 与同文件候选探测分支、`src/serveEnsure.ts` 的 `identityOnce` 同一判据：
 * 只有指纹对得上，才能确定这个端口属于本机的这一份 `.searchfuse`。
 */
async function identityOfPort($: HostDollar, port: number): Promise<string | undefined> {
  try {
    const response = await $.http.fetch(`http://127.0.0.1:${port}/identity`, {
      headers: { accept: 'application/json' },
    });
    if (!response.ok) return undefined;
    const parsed = JSON.parse(response.text) as { fingerprint?: unknown };
    return typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

async function readServeRuntime(
  $: HostDollar,
  next: HostNext,
): Promise<ServeRuntime | undefined> {
  const info = await hostInfoFromSettings($, next);
  if (info?.runtimePath !== undefined) {
    try {
      const raw = await $.fs.read(info.runtimePath);
      // 缓存命中也要过指纹校验：缓存里存的是「上一次验过指纹的运行时」，
      // 但服务可能在这期间被 kill、端口被别的程序接手。只按 raw 相同就
      // 直接返回，等于给安全校验开了一个绕过口。
      if (raw === cachedStamp && cachedRuntime !== undefined) {
        const cachedFingerprint = await identityOfPort($, cachedRuntime.port);
        if (cachedFingerprint !== undefined && cachedFingerprint === info.fingerprint) {
          return cachedRuntime;
        }
        // 缓存过期：清掉，走下面的重新校验
        cachedRuntime = undefined;
        cachedStamp = '';
      }
      const parsed = JSON.parse(raw) as { port?: unknown; token?: unknown };
      // 与 omp、src/serveEnsure.ts、src/main.ts 逐条一致：整数校验 + 非空
      // token。三处读同一个文件，宽严不一会让它们对「服务在不在」给出相反
      // 答案——`3.5` 与 `NaN` 都是 `typeof === 'number'`。
      if (
        typeof parsed.port === 'number' &&
        Number.isInteger(parsed.port) &&
        // 范围：`http.request` 对 70000 这类端口同步抛 ERR_SOCKET_BAD_PORT，
        // 一个半写崩溃留下的坏文件会让整条定位链抛错。
        parsed.port >= 1 &&
        parsed.port <= 65535 &&
        typeof parsed.token === 'string' &&
        parsed.token !== ''
      ) {
        // **文件分支也要验指纹。** runtime.json 会在服务被 kill 时残留，
        // 端口随后可能被别的程序接手；只看文件存在就把 token 拿去发请求，
        // 那个程序就拿到了 Bearer token。下面候选探测分支本来就有指纹校验，
        // 两条必须一致。指纹拿不到就当作这个文件无效，继续走探测。
        const fingerprint = await identityOfPort($, parsed.port);
        if (fingerprint !== undefined && fingerprint === info.fingerprint) {
          cachedRuntime = { port: parsed.port, token: parsed.token };
          cachedStamp = raw;
          return cachedRuntime;
        }
        // 指纹不匹配：当作这份 runtime.json 已失效
        cachedRuntime = undefined;
        cachedStamp = '';
        return undefined;
      }
    } catch {
      // 文件不在或读不了：往下走候选探测。
      cachedRuntime = undefined;
      cachedStamp = '';
    }
  }

  // runtime.json 不在（服务被 kill 时 close 跑不到，文件会消失）。
  // 按 CLI 预先写进 settings 的候选端口逐个探 /identity，指纹匹配才算。
  // 只探 200 会把恰好占着那个端口的别的程序认成自己的服务，然后把 token
  // 发给它。
  if (info?.fingerprint === undefined || info.ports === undefined || info.ports.length === 0) {
    return undefined;
  }
  // token 文件与 runtime.json 同目录：`runtime.json` → `serve-token`。
  // 沙箱里读不了家目录，但这条路径由 runtimePath 直接推出，不需要 HOME。
  const tokenPath = info.runtimePath === undefined ? undefined : serveTokenPathFrom(info.runtimePath);
  if (tokenPath === undefined) return undefined;
  for (const port of info.ports) {
    try {
      const body = await $.http.fetch(`http://127.0.0.1:${port}/identity`, {
        headers: { accept: 'application/json' },
      });
      if (!body.ok) continue;
      const parsed = JSON.parse(body.text) as { fingerprint?: unknown };
      if (parsed.fingerprint !== info.fingerprint) continue;
      // 指纹对上了：端口是这一份的服务，token 从同目录的 token 文件读。
      const token = (await $.fs.read(tokenPath)).trim();
      if (token !== '') {
        cachedRuntime = { port, token };
        cachedStamp = '';
        return cachedRuntime;
      }
    } catch {
      // 该端口不通或不是 JSON：换下一个。
    }
  }
  return undefined;
}

/**
 * 从 runtime.json 的绝对路径推出 serve-token 的绝对路径。
 *
 * 两者永远同目录（都由 `serve.ts` 的 `runtimePath()` / `serveTokenPath()` 拼出），
 * 所以这里只做一次字符串替换，不必再往 settings 里多写一条路径。
 */
function serveTokenPathFrom(runtimePath: string): string | undefined {
  const index = runtimePath.lastIndexOf('runtime.json');
  if (index === -1) return undefined;
  return `${runtimePath.slice(0, index)}serve-token`;
}

/**
 * 通过 HTTP 调本地服务。失败返回 undefined，调用方据此回退。
 *
 * 为什么是 HTTP 而不是 spawn 子进程：宿主的 hooks 沙箱没有 `process`，
 * 起不了子进程。而服务本身就是同一个聚合器，走 HTTP 拿到的是同一份结果。
 */
async function callServe(
  $: HostDollar,
  next: HostNext,
  endpoint: string,
  params: Record<string, string>,
): Promise<string | undefined> {
  // 第一次读（可能需要，也可能命中缓存）。
  let runtime = await readServeRuntime($, next);
  if (runtime === undefined) return undefined;

  const buildUrl = (r: ServeRuntime): string => {
    const search = new URLSearchParams(params);
    return `http://127.0.0.1:${r.port}${endpoint}?${search.toString()}`;
  };

  const attempt = async (r: ServeRuntime): Promise<{ ok: true; text: string } | { ok: false; retry: boolean }> => {
    try {
      const response = await $.http.fetch(buildUrl(r), {
        headers: { authorization: `Bearer ${r.token}`, accept: 'application/json' },
      });
      if (response.ok) return { ok: true, text: response.text };
      // 401 意味着 token 过期（服务重启换过 token）：重读一次再试。
      return { ok: false, retry: response.status === 401 };
    } catch (error) {
      // 取消不是「连接被拒」：原样上抛，别把它吞成一次重试。
      // 吞掉的话取消会继续走重读 → 第二次 attempt → 再失败 → 回退原生搜索，
      // 用户点了取消却看到搜索照旧执行。
      if (isAbortLike(error, abortSignalOf(next))) throw error;
      // 连接被拒：服务可能换端口了，重读 runtime.json 再试一次。
      return { ok: false, retry: true };
    }
  };

  const first = await attempt(runtime);
  if (first.ok) return first.text;

  if (!first.retry) return undefined;

  // 重读并重试一次。
  cachedStamp = '';
  runtime = await readServeRuntime($, next);
  if (runtime === undefined) return undefined;
  const second = await attempt(runtime);
  return second.ok ? second.text : undefined;
}

/**
 * 取一次搜索结果：**服务优先，子进程兜底，最后拉起服务再试一次**。
 *
 * 三条路：
 * 1. 本地服务在跑 → `$.http.fetch` 打 `/v1/search`（快，省一次进程启动）
 * 2. 服务不在 → `$.process.run(['node', kernel.js])` 直接跑聚合器
 * 3. 两条都失败 → 跑一次 `serve --ensure` 把服务拉起来，再走一次第 1 条
 *
 * 为什么两条都要：服务是可选加速器，不是必需品。只走 HTTP 的话，用户没起
 * 服务就等于没搜索；只走子进程的话，每次搜索都多一次 Node 启动（约 200ms）。
 *
 * 为什么第三级放在这里而不是每条路径内部：这两条路都失败，说明这次搜索本来
 * 就要失败了，此刻多付一次 `serve --ensure` 的成本可以接受；若放在每条路径
 * 内部，每次 tool.call 都会多 spawn 一个进程探一次，代价完全不同。
 *
 * 为什么 `$.process.run` 用裸名 `'node'`：mod 沙箱里没有 `globalThis.process`
 * （实测 undefined），拿不到 `process.execPath`。宿主会按 PATH 解析裸名。
 *
 * 失败返回 undefined，调用方据此回退。
 */
/**
 * 取一次搜索结果：**三级**，因为这里提供了 `runKernel`。
 *
 * 三条路：HTTP → kernel 子进程 → 拉起服务再试 HTTP。顺序、放弃时机与取消
 * 判定都在 `serveLink` 那一份里，与 dsh、omp 共用；本函数只提供传输 adapter。
 *
 * **三级与两级的差别收窄成「有没有 runKernel」这一个事实**：这个沙箱没有
 * `process`，但宿主注入了 `$.process.run`，所以能走子进程；dsh 与 omp 的
 * 服务本身就是入口，不需要绕过它，于是它们的 adapter 上不出现这一环。
 * 也就是说这不是三套策略，而是同一段流程里多一个可选的环节。
 *
 * 为什么 `$.process.run` 用裸名 `'node'`：mod 沙箱里没有 `globalThis.process`
 * （实测 undefined），拿不到 `process.execPath`。宿主会按 PATH 解析裸名。
 *
 * 失败返回 undefined，调用方据此回退。
 */
async function fetchOrSpawn(
  $: HostDollar,
  next: HostNext,
  target: { endpoint: string; params: Record<string, string>; kernelArgs: string[] },
): Promise<string | undefined> {
  // kernel 路径要先拿到：它既是路径二的入口，也是路径三推出 CLI 的依据。
  // 拿不到就直接说明这个宿主没配上，与既有行为一致。
  const kernelPath = await kernelPathFromSettings($, next);
  if (kernelPath === undefined) return undefined;

  const payload = {
    query: target.params.q ?? '',
    timeoutMs: SEARCH_TIMEOUT_MS,
  };
  // 宿主的 signal 是 `unknown`（沙箱拿不到真 AbortSignal 类型），而共享模块
  // 要的是 `AbortSignal | undefined`。运行时它就是宿主的取消信号，这里只是
  // 把类型收窄一次，不改语义。
  const signal = next.signal as AbortSignal | undefined;

  const result = await locateAndRequest(
    {
      // 定位得到即视为「服务在」：`readServeRuntime` 自己已经带指纹校验，
      // 再探一次 /healthz 只是多发一发请求。
      health: async () => (await readServeRuntime($, next)) !== undefined,
      request: async () => await callServe($, next, target.endpoint, target.params),
      wake: async () => await wakeServe($, next, kernelPath),
      // 三级兜底的中间那一级：**有它才叫三级**。
      runKernel: async () => await runKernel($, next, kernelPath, target.kernelArgs),
    },
    payload,
    signal,
  );
  return typeof result === 'string' ? result : undefined;
}

/** 跑一次 kernel 子进程；失败返回 undefined。 */
async function runKernel(
  $: HostDollar,
  next: HostNext,
  kernelPath: string,
  kernelArgs: string[],
): Promise<string | undefined> {
  try {
    const run = await $.process.run({
      argv: ['node', kernelPath, ...kernelArgs],
      timeoutMs: SEARCH_TIMEOUT_MS,
      signal: next.signal,
    });
    if (run.exitCode !== 0) return undefined;
    return run.stdout;
  } catch (error) {
    // 取消不是「子进程失败」。吞成 undefined 会继续走路径三去拉服务，
    // 白等一轮后才回退原生搜索。
    if (isAbortLike(error, abortSignalOf(next))) throw error;
    return undefined;
  }
}

/**
 * 拉起本地服务。
 *
 * **不能用退出码判成功。** 实测：`serve --ensure` 在「已经在跑」时立刻
 * exit 0，而在真正需要起服务时会把服务拉起来并**常驻不退出**。沙箱的
 * `$.process.run` 会一直等到 `timeoutMs` 到点才返回，那时服务已经起来了，
 * 但退出码通常不是 0——按退出码判就会把成功报成失败，白等一整个超时。
 *
 * 所以先探一次：服务已经在跑就直接返回 true，一次子进程都不起。真的需要
 * 拉起时才调 `serve --ensure`，拉起之后**再探一次**，以健康检查为准。
 *
 * CLI 入口从 kernel 的绝对路径推——两个产物永远在同一个 dist 目录，而
 * settings 里只写了 kernelPath 这一个绝对路径，各推一次就会漂移。
 *
 * 沙箱里没有 `process`，所以与已有的子进程兜底用同一套：`$.process.run`
 * 加裸名 `'node'`。
 */
async function wakeServe($: HostDollar, next: HostNext, kernelPath: string): Promise<boolean> {
  // 已经在跑：什么都不做，直接告诉调用方可以重试 HTTP。
  if (await healthOnce($, next)) return true;

  const cliPath = kernelPath.replace(/kernel\.js$/, 'main.js');
  // 路径里没有 kernel.js 说明 settings 里写的不是我们以为的那个文件，
  // 这时不猜，直接放弃。
  if (cliPath === kernelPath) return false;
  // 唤醒窗口的预算就是 WAKE_TIMEOUT_MS，由下面 `$.process.run` 的 timeoutMs
  // 一次用掉，随后的健康检查共用同一个预算而不是再开一份。
  try {
    await $.process.run({
      argv: ['node', cliPath, 'serve', '--ensure'],
      timeoutMs: WAKE_TIMEOUT_MS,
      signal: next.signal,
    });
  } catch (error) {
    // 用户取消就到此为止：不再探健康、不再重试。继续走下去只会让取消
    // 变成一次「服务没起来」的假故障，最终还在宿主侧跑一遍原生搜索。
    if (isAbortLike(error, abortSignalOf(next))) throw error;
    // 超时或失败都可能发生在服务已经起来之后，所以这里不判死，
    // 交给下面的健康检查说最后一句。
  }
  // 就绪判据统一交给共享模块：与 omp、dsh 同一套轮询与取消收口点。
  //
  // **deadline 是 0，这是设计而不是退化。** 上一段 `$.process.run` 的契约是
  // 「一直等到 timeoutMs 到点才返回」，也就是说它返回时 WAKE_TIMEOUT_MS 已经
  // 用光了，轮询没有剩余预算可分。deadline 为 0 时共享模块先探一次再收手，
  // 与原先「起进程之后再探一次」逐字等价。
  //
  // 反过来，把 15 秒再交给轮询会让预算翻倍（15 + 15）；更糟的是沙箱桩会让
  // `run` 瞬时返回，那样就成了没有等待的空转。15 秒这个预算值本身没动，
  // 它仍然守在 `process.run` 的 timeoutMs 上。
  return await pollUntilHealthy(async () => await healthOnce($, next), {
    deadlineMs: 0,
    signal: abortSignalOf(next),
  });
}

/** 探一次本地服务的 `/healthz`。读不到 runtime.json 就是没起。 */
async function healthOnce($: HostDollar, next: HostNext): Promise<boolean> {
  const runtime = await readServeRuntime($, next);
  if (runtime === undefined) return false;
  try {
    const response = await $.http.fetch(`http://127.0.0.1:${runtime.port}/healthz`, {
      method: 'GET',
    });
    return response.ok;
  } catch {
    // 探活是只读探测：取消或连不上都只说明「现在不通」，不值得上抛。
    // 真正需要区分取消的是上游调用，它们已经在自己的 catch 里判过 isAbortLike。
    return false;
  }
}

/** kernel 的绝对路径，也由 `hosts sync` 写进 settings。 */
async function kernelPathFromSettings($: HostDollar, next: HostNext): Promise<string | undefined> {
  try {
    const value = await $.settings.read({ key: 'searchfuseHosts', signal: next.signal });
    const hosts = asRecord(value);
    const claude = asRecord(hosts?.claudeCode);
    const path = claude?.kernelPath;
    return typeof path === 'string' && path !== '' ? path : undefined;
  } catch (error) {
    // 取消不能降级成「没配 kernelPath」：那会直接跳到回退原生搜索。
    if (isAbortLike(error, abortSignalOf(next))) throw error;
    return undefined;
  }
}

/** 从事件里安全取一个字符串字段；不是字符串时返回空串。 */
function stringField(event: AnyEvent, field: string): string {
  const value = event[field];
  return typeof value === 'string' ? value : '';
}

/** 只读的 JSON 访问：把 `unknown` 收窄成一个可安全点读的记录。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** 从一条聚合条目里取一条命中；缺 `url` 的条目直接丢弃（宿主需要它）。 */
function toHit(value: unknown): SearchHit | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const url = typeof record.url === 'string' ? record.url : undefined;
  if (!url) return undefined;
  const title = typeof record.title === 'string' ? record.title : url;
  const snippet =
    typeof record.snippet === 'string'
      ? record.snippet
      : typeof record.summary === 'string'
        ? record.summary
        : undefined;
  return snippet === undefined ? { title, url } : { title, url, snippet };
}

/**
 * 把 `RunSearchResult` 翻译成宿主 `WebSearchOutput` 的形状。
 *
 * `tool_use_id` 必须取自事件本身（`e.tool_use_id`），不能伪造——宿主用它
 * 把结果块与工具调用配对。
 */
function toNativeShape(raw: unknown, query: string, toolUseId: string): NativeSearchOutput | undefined {
  const root = asRecord(raw);
  if (!root) return undefined;

  const results = Array.isArray(root.results) ? root.results : [];
  const firstEntry = asRecord(results[0]);
  if (!firstEntry) return undefined;

  const items = Array.isArray(firstEntry.items) ? firstEntry.items : [];
  const hits: SearchHit[] = [];
  for (const item of items) {
    const hit = toHit(item);
    if (hit) hits.push(hit);
  }
  if (hits.length === 0) return undefined;

  const entrySeconds =
    typeof firstEntry.durationSeconds === 'number' ? firstEntry.durationSeconds : undefined;
  const meta = asRecord(root.meta);
  const metaSeconds = typeof meta?.durationSeconds === 'number' ? meta.durationSeconds : undefined;

  return {
    query,
    results: [{ tool_use_id: toolUseId, content: hits }],
    durationSeconds: entrySeconds ?? metaSeconds ?? 0,
  };
}

/**
 * 读共享配置里的宿主开关。
 *
 * 读不到就当作「开启」：用户装这个插件就是为了接管搜索，一个读配置失败
 * 不该让功能整体失效。要关掉它必须显式写 `false`。
 */
async function isHostEnabled($: HostDollar, next: HostNext): Promise<boolean> {
  try {
    const value = await $.settings.read({ key: 'searchfuseHosts', signal: next.signal });
    const hosts = asRecord(value);
    const claude = asRecord(hosts?.claudeCode);
    return claude?.enabled !== false;
  } catch (error) {
    // 取消必须上抛。若按「读不到就当启用」处理，取消后会继续跑一次搜索。
    if (isAbortLike(error, abortSignalOf(next))) throw error;
    return true;
  }
}

/** `tool.list` 的返回形状：`next(e)` 给的是 `{ value: [{ name, description, ... }] }`（实测）。 */
interface ToolListResult {
  value: Array<{ name: string; [field: string]: unknown }>;
}

export function register(on: HostOn, _options: unknown): void {
  // ── 替换原生搜索：同名覆盖 ──────────────────────────────────────────
  //
  // 工具**仍然叫 `WebSearch`**，模型看到的就是它；我们的 hook 在同一名字上
  // 回答，宿主的原生实现不再运行。这是「替换」，不是「加一个并列工具」——
  // 后者会让模型在两个搜索之间犹豫。
  //
  // `tool.call` 在权限检查之前触发，返回 `{ result }` 即短路整条链路；
  // 失败时 `next(e)` 交回原生，这是唯一的安全网（原生实现仍在，只是没被
  // 走到）。
  on('tool.call', { tool: 'WebSearch' }, async ($, e, next) => {
    if (!(await isHostEnabled($, next))) {
      return next(e);
    }

    const query = stringField(e, 'query');
    const stdout = await fetchOrSpawn($, next, {
      endpoint: '/v1/search',
      params: { q: query, source: 'web' },
      kernelArgs: ['--query', query],
    });
    if (stdout === undefined) {
      // 我们答不上来：交回宿主原生实现。这是替换方案里唯一的回退，
      // 也是它比「移除原生」更稳的原因。
      return next(e);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      return next(e);
    }

    const result = toNativeShape(parsed, stringField(e, 'query'), stringField(e, 'tool_use_id') || 'searchfuse');
    if (!result) {
      return next(e);
    }
    return { result };
  })
    .catch((_$, e, next) => {
      // 注册级兜底同样要区分取消：处理器内部多处刻意把取消上抛
      // （isAbortLike），这里若无条件 next(e)，取消就被转成一次原生搜索
      // 回退——用户点了取消，搜索却照旧跑一遍，与文件里的契约相反。
      if (isAbortLike(e, abortSignalOf(next))) throw e;
      next(e);
    });

  // WebSearch 之外的额外工具已全部移除：searchfuse 现在只做网页搜索，
  // 由上面那条 WebSearch 钩子接管。
}
