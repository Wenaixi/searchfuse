// omp 扩展：用同名 `web_search` 覆盖内置的搜索工具。
//
// 为什么是同名覆盖而不是「禁用内置 + 换个名字」：实测确认扩展注册同名
// 工具会覆盖内置的那个（源码 `sdk.ts` 的 `toolRegistry.set(name, liveTool)`
// + `setToolBuiltIn(name, false)`），模型只看到我们这一个。换名字会让
// 模型在两个搜索工具之间犹豫。
//
// 注意这是 omp 的扩展 API，不是 Claude Code 的 `$` DSL——两者完全不同：
// omp 是 `pi.on(...)` / `pi.registerTool(...)`，参数用 `pi.zod`，
// 事件名带下划线（`session_start`）。
//
// 由 `searchfuse hosts sync` 渲染后写到 ~/.omp/agent/extensions/：
//   __SEARCHFUSE_KERNEL_PATH__  → dist/kernel.js 的绝对路径
// 渲染而不是裸复制，因为复制之后扩展与包的 dist/ 已无相对关系。

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';

/** 渲染时替换成真实的绝对路径。 */
const KERNEL_PATH = '__SEARCHFUSE_KERNEL_PATH__';

/** 唤醒服务允许的最长等待（它通常几百毫秒就起来）。 */
const WAKE_TIMEOUT_MS = 15_000;

/**
 * 三宿主共用的「服务定位与唤醒」模块的形状。
 *
 * 本地声明而不是从 `src/` 导入：这份扩展会被渲染到 `~/.omp/agent/extensions/`
 * 之后运行，与包的 `src/` 已无相对关系；而它要用的模块是构建产物
 * `dist/serve-link.js`（与 kernel.js 同目录），没有 .d.ts。
 *
 * 只声明真正用到的成员。多写一个就等于替产物承诺了一件没验证过的事。
 */
interface ServeLinkModule {
  SEARCH_TIMEOUT_MS: number;
  isAbortLike(error: unknown, signal?: AbortSignal): boolean;
  /**
   * 反复探健康直到成功或超时；取消立刻抛 AbortError。
   *
   * 三宿主原先各写一份轮询，omp 的循环里有取消检查、dsh 的没有——同一取消
   * 在两家分别等 500ms 与最多 20 秒。现在循环只有这一份。
   */
  pollUntilHealthy(
    health: () => Promise<boolean>,
    options: { deadlineMs: number; signal?: AbortSignal; intervalMs?: number },
  ): Promise<boolean>;
  locateAndRequest(
    transport: {
      health(): Promise<boolean>;
      request(payload: unknown, signal?: AbortSignal): Promise<unknown>;
      wake(): Promise<boolean>;
      runKernel?(payload: unknown, signal?: AbortSignal): Promise<unknown>;
    },
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

/**
 * 按需加载共享模块，并缓存。
 *
 * **用 file:// URL 而不是裸绝对路径**：Node 的 `import()` 不接受
 * `D:\x\serve-link.js` 这种写法（会当成说明符解析失败）。omp 跑在 Bun 上，
 * 两种写法都能用，但统一成 URL 才两边都对。
 *
 * **加载失败必须包装成可行动的报错，且不能留下一个永远失败的缓存。**
 * 裸 `import()` 的拒绝会把 `ERR_MODULE_NOT_FOUND` 一路抛到宿主的工具层，那句话
 * 只说「找不到某个文件」，用户看不出修法是「重新构建」。从源码安装的包里没有
 * `dist/`，这正是最常见的失败原因，所以错误里点名它，句式与 dsh 侧一致。
 *
 * 缓存语义取「失败即清空」：补跑一次构建后下一次调用就能成功，不必重启 omp。
 * 代价只是失败期间每次调用多试一次 import，而失败本来就要抛一次错误，
 * 不改变可观察行为。
 */
let serveLinkModule: Promise<ServeLinkModule> | undefined;

function loadServeLink(): Promise<ServeLinkModule> {
  if (serveLinkModule === undefined) {
    // 与 kernel 同目录：服务入口和它都是 dist/ 的产物。
    const path = KERNEL_PATH.replace(/kernel\.js$/, 'serve-link.js');
    serveLinkModule = import(pathToFileURL(path).href).then(
      (loaded) => loaded as ServeLinkModule,
      (error: unknown) => {
        serveLinkModule = undefined;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`searchfuse serve link unavailable (build is missing): ${reason}`);
      },
    );
  }
  return serveLinkModule;
}

/**
 * 找一个真正的 Node 可执行文件来跑 kernel。
 *
 * **不能用 `process.execPath`**：omp 是 Bun 编译的单文件二进制，实测
 * `process.execPath` 指向 `omp.exe` 本身。用它去跑 `kernel.js` 等于
 * 「让 omp 去执行一个 .js」，它把 `--query` 当作自己的参数，直接 exit 2。
 *
 * 优先级：`SEARCHFUSE_NODE` 环境变量（给非常规安装）→ `Bun.which('node')`
 * → 返回 undefined，由调用方报错。
 *
 * **兜底不能再是裸 `'node'`。** 早先最后一行 `return 'node'` 让调用方的
 * `node === undefined` 分支永远不可达：`spawn('node', …)` 在 PATH 上没有
 * node 时只是异步抛一个 ENOENT，而 `:325` 的 error 回调是个空函数，于是
 * 「找不到 node」被彻底吞掉，用户只看到搜索永远不可达。spawn 本身会按
 * PATH 解析可执行名，所以返回 undefined 与返回 'node' 在成功路径上等价，
 * 差别只在于失败时说不说得出来。
 */
function resolveNodeBinary(): string | undefined {
  const fromEnv = process.env.SEARCHFUSE_NODE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim();
  // omp 运行时是 Bun，`Bun.which` 按 PATH 解析可执行文件。
  const bun = (globalThis as { Bun?: { which?: (name: string) => string | null } }).Bun;
  const found = bun?.which?.('node');
  if (typeof found === 'string' && found !== '') return found;
  return undefined;
}

/** kernel 输出的结果条目形状（我们只关心展示要用的那几个字段）。 */
interface KernelHit {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  summary?: unknown;
}

/**
 * 一条结果条目的完整形状。
 *
 * 抓页移除后只剩搜索一种结构（`items`）。`content` / `links` 字段保留在
 * 类型里只是因为它们可能出现在服务响应的历史形状上，不再有渲染路径。
 */
interface KernelEntry {
  summary?: unknown;
  items?: unknown;
  uncertainty?: unknown;
  warnings?: unknown;
  status?: unknown;
}

/** 从任意值里取出一组字符串，非数组或空项一律跳过。 */
function stringList(value: unknown, cap: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
    .slice(0, cap);
}

/** 跑一次 kernel，拿回结构化结果。失败返回 undefined，由调用方回退。 */
/**
 * 跑一次 kernel。`args` 是附加参数（`--query ...` / `--url ...` 等）。
 *
 * 三个工具共用这一条通道：超时、取消、退出码的判定只写一份。
 */
/** `~/.searchfuse/runtime.json` 的形状；读不到就是服务没起。 */
interface ServeRuntime {
  port: number;
  token: string;
}

// ── 服务身份：与 src/serveIdentity.ts、dsh/index.ts 逐字一致的三份拷贝 ──
//
// 为什么 omp 也要有一份：本扩展是模板渲染出的独立文件，只能 import node
// 内置模块与宿主类型，够不到 `src/`。而「同一个 `.searchfuse` 目录一定是
// 同一个服务」这条承诺在三端必须同真同假，否则出现「CLI 找得到、omp 找不到」
// 的错配，症状与「服务没起来」一模一样。
//
// 一致性由 `src/serveIdentity.parity.test.ts` 锁住：它抽取本节函数体求值，
// 与主包逐组比对。改这里要同步改另外两份。

/** 候选端口起点。避开常见服务端口并远离临时端口区。 */
const IDENTITY_PORT_BASE = 42000;
/** 候选端口数量，给同机多实例留余量。 */
const IDENTITY_PORT_SPAN = 8;

/** 目录指纹：sha256(realpath(目录).toLowerCase()) 的前 8 位。 */
function identityFingerprintOf(stateDir: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(stateDir);
  } catch {
    resolved = resolve(stateDir);
  }
  return createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 8);
}

/** 从指纹推出一组确定性候选端口。 */
function identityCandidatePorts(fingerprint: string): number[] {
  const seed = Number.parseInt(fingerprint, 16);
  const base = IDENTITY_PORT_BASE + (seed % 2_000);
  const ports: number[] = [];
  for (let i = 0; i < IDENTITY_PORT_SPAN; i += 1) {
    ports.push(base + i);
  }
  return ports;
}

/** 从一个 home 目录推出服务身份。 */
function identityOfHome(home: string): { fingerprint: string; ports: number[] } {
  const fingerprint = identityFingerprintOf(join(home, '.searchfuse'));
  return { fingerprint, ports: identityCandidatePorts(fingerprint) };
}

/** 探一次服务的 `/identity`，返回它自称的指纹；不通就是 undefined。 */
async function identityOnce(port: number): Promise<string | undefined> {
  try {
    const timeout = AbortSignal.timeout(2000);
    const response = await fetch(`http://127.0.0.1:${port}/identity`, {
      headers: { accept: 'application/json', Connection: 'close' },
      signal: timeout,
    });
    if (!response.ok) return undefined;
    const parsed = (await response.json()) as { fingerprint?: unknown };
    return typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

/** 读 `serve-token`。候选探测找回服务时，token 只能从这里拿。 */
function readServeTokenFile(): string | undefined {
  try {
    const token = readFileSync(join(homedir(), '.searchfuse', 'serve-token'), 'utf-8').trim();
    return token === '' ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * 读服务的运行时信息。
 *
 * omp 扩展是普通 Node 进程（不是 mod 沙箱），所以能直接用 fs 与 homedir。
 */
function readServeRuntime(): ServeRuntime | undefined {
  try {
    const raw = readFileSync(join(homedir(), '.searchfuse', 'runtime.json'), 'utf-8');
    const parsed = JSON.parse(raw) as { port?: unknown; token?: unknown };
    // 整数校验与 src/serveEnsure.ts、src/main.ts 逐条一致。三处读的是同一个
    // 文件；宽严不一就会出现「一个判在跑、一个判没在跑」——`3.5` 与 `NaN`
    // 都是 `typeof === 'number'`，拿它们去 fetch 只会得到模棱两可的错误。
    if (
    typeof parsed.port !== 'number' ||
    !Number.isInteger(parsed.port) ||
    parsed.port < 1 ||
    parsed.port > 65535
  ) {
    // 范围也要校验：`http.request` 对 70000 这类端口同步抛
    // ERR_SOCKET_BAD_PORT，一个半写崩溃留下的坏文件会让整条定位链抛错。
    return undefined;
  }
    if (typeof parsed.token !== 'string' || parsed.token === '') return undefined;
    return { port: parsed.port, token: parsed.token };
  } catch {
    return undefined;
  }
}

/**
 * 按目录推导出的候选端口逐个探测，找出真正属于这份 `.searchfuse` 的服务。
 *
 * `runtime.json` 在服务被 kill 时来不及清理就已消失，那时它是唯一的线索。
 * **必须校验指纹**：只看 `/healthz` 200 会把恰好占着候选端口的别的程序认成
 * 自己的服务，然后把 token 发过去。
 */
async function discoverServeRuntime(): Promise<{ port: number; token: string } | undefined> {
  const identity = identityOfHome(homedir());
  for (const port of identity.ports) {
    if ((await identityOnce(port)) !== identity.fingerprint) continue;
    const fromFile = readServeRuntime();
    if (fromFile !== undefined && fromFile.port === port) return fromFile;
    const fileToken = readServeTokenFile();
    return fileToken === undefined ? undefined : { port, token: fileToken };
  }
  return undefined;
}

/** 找服务：文件优先，文件不在才走候选探测。 */
async function locateServeRuntime(): Promise<{ port: number; token: string } | undefined> {
  const fromFile = readServeRuntime();
  if (fromFile !== undefined) {
    // **文件分支必须验指纹。** runtime.json 会在服务被 kill 时残留（close()
    // 跑不到），端口随后可能被别的程序接手；只看 /healthz 200 就认，就会把
    // 文件里的 Bearer token 发给那个程序。候选探测分支本来就有指纹校验，
    // 两条必须一致。
    const identity = identityOfHome(homedir());
    if ((await identityOnce(fromFile.port)) === identity.fingerprint) return fromFile;
  }
  return discoverServeRuntime();
}

/**
 * 把 kernel 的 argv 翻译成服务的查询参数。
 *
 * omp 只注册了一个 `web_search`，端点固定是 `/v1/search`（由调用处直接拼进
 * URL），所以这里只挑查询串，不返回端点。同理 `--max-results` 不在这里处理：
 * 本扩展的工具定义只接受 `query`，唯一的调用点也只传 `['--query', query]`，
 * 补一条透传管道等于给一个没人用的能力造管道。
 */
function toServeRequest(args: string[]): { params: Record<string, string> } | undefined {
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
  };
  const query = flag('--query');
  if (query === undefined) return undefined;
  return { params: { q: query } };
}

/**
 * 取一次搜索结果：**服务优先，子进程兜底**。
 *
 * omp 侧有完整 Node，两条路都能走；服务在跑时省掉一次进程启动。
 */
/**
 * 一次真正打到服务的搜索请求。成功带回正文；连不上或非业务响应回 undefined。
 *
 * 错误响应也要读回来：`/v1/search` 在 400/500 时 body 是 `{error: "..."}`，
 * 里面写着真正的原因。只看 `response.ok` 就丢掉它，上层只能编一句
 * 「所有引擎都没有返回结果」。
 */
async function tryServeEndpoint(
  payload: { query: string; engine?: string },
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const runtime = await locateServeRuntime();
  if (runtime === undefined) return undefined;
  const params = new URLSearchParams({ q: payload.query });
  if (payload.engine !== undefined) params.set('engine', payload.engine);
  const link = await loadServeLink();
  // 服务端跑一次聚合可能要几十秒，所以给足时间；但必须有一个上限，
  // 否则服务卡住时这次工具调用会永久挂起，连取消都只能靠宿主的信号。
  const timeout = AbortSignal.timeout(link.SEARCH_TIMEOUT_MS);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/search?${params.toString()}`, {
      headers: { authorization: `Bearer ${runtime.token}`, accept: 'application/json' },
      signal: combined,
    });
    const text = await response.text();
    // 非 2xx 也把 body 交回去，让 toToolResult 用 `{error}` 分支说出真实原因。
    if (response.ok || text.trim() !== '') return text;
  } catch (error) {
    // 取消不是故障：吞成 undefined 会让上层一路走到「搜索暂时不可用」，
    // 把用户主动取消伪装成基础设施问题。
    if (link.isAbortLike(error, signal)) throw error;
    // 连接被拒：交给上层。
  }
  return undefined;
}

/**
 * 唤醒服务：跑 `serve --ensure`。
 *
 * **不能用退出码判成功，也不能在超时后 kill 子进程。** `serve --ensure`
 * 在服务不在跑时会把服务拉起来并**常驻不退出**（`src/main.ts:326-333`
 * 只写 stdout，没有 exit），所以等 close 永远等不到；超时到点 kill 掉的
 * 正是刚起来的那个服务——服务白起一次、被判失败、还被干掉。
 *
 * 正确做法：先探一次 `/healthz`，已在跑就直接成功；真要拉起时 spawn 出
 * 子进程就撒手（`detached` + `unref`，不 kill），再轮询健康检查，
 * 让服务自己说了算。
 */
async function wakeServe(signal: AbortSignal | undefined): Promise<boolean> {
  // 已经在跑：一次子进程都不起。
  if (await healthOnce(signal)) return true;

  const node = resolveNodeBinary();
  if (node === undefined) return false;
  // 异步的 spawn 失败（ENOENT 之类）从这里记下来：它比轮询超时更能说明原因。
  let spawnError: unknown;
  // kernel 与服务入口在同一个 dist 目录，所以从 KERNEL_PATH 推出 main.js。
  const cliPath = KERNEL_PATH.replace(/kernel\.js$/, 'main.js');
  try {
    const child = spawn(node, [cliPath, 'serve', '--ensure'], {
      stdio: 'ignore',
      // 它是常驻服务，不该跟着 omp 的会话生命周期走。
      detached: true,
      // 与 dsh/spawnHidden.js 和 src/util/spawnHidden.ts 保持一致：omp 也
      // 跑在无控制台的宿主里，Windows 上不补这一项，每次唤醒都会闪一个
      // 黑窗。
      windowsHide: true,
    });
    child.unref();
    // 只处理起不来（例如 node 不在 PATH 或不可执行）。起来之后就不管它了。
    // 空回调会把「为什么起不来」彻底吞掉，这里至少把原因记下来；唤醒失败
    // 最终会由轮询超时表达，但那是后果，不是原因。
    child.on('error', (error) => {
      spawnError = error;
    });
  } catch {
    return false;
  }

  // 等待策略交给共享模块：到 WAKE_TIMEOUT_MS 为止、每 500ms 探一次，取消
  // 立刻抛出而不是空转到超时。omp 原先自己写的循环已删除——它的取消检查
  // 现在与 dsh 是同一个收口点。
  const link = await loadServeLink();
  try {
    return await link.pollUntilHealthy(
      async () => {
        // spawn 已经报了错（ENOENT 之类）：继续轮询只是白等到超时。
        // 抛出去由下面的 catch 收成 false，既立刻收手又不越过 wake 的契约。
        if (spawnError !== undefined) throw spawnError;
        return await healthOnce(signal);
      },
      { deadlineMs: WAKE_TIMEOUT_MS, signal },
    );
  } catch (error) {
    // 取消是用户意图，照旧上抛（与 tryServeEndpoint 同一条规则）。
    if (link.isAbortLike(error, signal)) throw error;
    // 起不来：唤醒失败，不必空等整个预算。
    return false;
  }
}

/** 探一次本地服务的 `/healthz`。文件与候选探测都找不到就是没起。 */
async function healthOnce(signal: AbortSignal | undefined): Promise<boolean> {
  const runtime = await locateServeRuntime();
  if (runtime === undefined) return false;
  try {
    const timeout = AbortSignal.timeout(2000);
    const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const response = await fetch(`http://127.0.0.1:${runtime.port}/healthz`, {
      headers: { Connection: 'close' },
      signal: combined,
    });
    return response.ok;
  } catch {
    return false;
  }
}


/**
 * 取一次搜索结果：**共用的两级**——HTTP -> 唤醒并重试。
 *
 * 顺序、放弃时机与取消判定都在 `src/serveLink.ts` 那一份里，与 dsh、Claude
 * 共用；这里只提供传输 adapter。没有第三级「搜完就 spawn 一个一次性 kernel」：
 * 那条路绕过服务，让缓存与冷却状态失去意义，也等于给同一个查询维护第二套
 * 代码路径。服务起不来就返回 undefined，由上层给出可用性提示。
 */
async function fetchOrSpawn(args: string[], signal: AbortSignal | undefined): Promise<string | undefined> {
  const link = await loadServeLink();
  const request = toServeRequest(args);
  if (request === undefined) return undefined;
  const payload = {
    query: request.params.q,
    engine: request.params.engine,
    timeoutMs: link.SEARCH_TIMEOUT_MS,
  };

  const result = await link.locateAndRequest(
    {
      // 定位得到即视为「服务在」：定位链本身已含身份指纹校验，再探一次
      // /healthz 只是多发一发请求。定位失败不发业务请求，正是对
      // 「runtime.json 残留、端口被别的程序接手」的防护。
      health: async () => (await locateServeRuntime()) !== undefined,
      request: async () => await tryServeEndpoint(payload, signal),
      // 唤醒失败不抛错，让 serveLink 决定要不要重试：它只回 true/false。
      wake: async () => await wakeServe(signal),
    },
    payload,
    signal,
  );
  return typeof result === 'string' ? result : undefined;
}
/**
 * 把 kernel 的输出翻译成 omp 的工具结果。
 *
 * 形状：`{ content: [{ type: 'text', text }], isError?, details? }`。
 * 文本用 Markdown，模型读起来比裸 JSON 省 token。
 *
 * **只有搜索一种结构**（`items`）。抓页移除后 `mode: 'fetch'` 不可能再出现；
 * 早先这里还有个 `isFetch` 分支，它的第二判据会让意外带 `content` 的搜索
 * 结果静默走进抓页渲染、把 `items` 整段丢掉。
 *
 * `uncertainty` 与 `warnings` 两种模式都要带上：它们是「这个答案有多可信」
 * 的唯一载体。漏掉 warnings 会让「X 不可达、答案来自公网」这类降级
 * 完全不可见，模型于是照着公网结果答 X 上的事。
 */
export function toToolResult(raw: string): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 不是 JSON 说明 kernel 报了自己的一句话（KERNEL_FAILED …）。
    // 那句原文比「解析失败」有用，直接转给模型。
    return { content: [{ type: 'text', text: `搜索失败：${raw.slice(0, 300)}` }], isError: true };
  }

  const root = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  // 服务的错误信封是 `{error: "..."}`，没有 results。先认它，别让它落进
  // 「没有 items」的分支：那条路会编出一句 `所有引擎都没有返回结果`，
  // 而真实的 `missing url` / 引擎抛错就此消失。
  if (typeof root.error === 'string' && root.error !== '' && !Array.isArray(root.results)) {
    return { content: [{ type: 'text', text: `服务返回错误：${root.error}` }], isError: true };
  }
  const results = Array.isArray(root.results) ? root.results : [];
  const entry = (typeof results[0] === 'object' && results[0] !== null ? results[0] : {}) as KernelEntry;

  const lines: string[] = [];
  const summary = typeof entry.summary === 'string' ? entry.summary : undefined;
  if (summary !== undefined && summary !== '') {
    lines.push(summary);
  }

  // 搜索模式：一条命中一行，标题 + 摘要。
  //
  // 早先这里还有个 isFetch 分支（抓页归 omp 一侧渲染）。抓页能力整条产品线
  // 移除后 `mode: 'fetch'` 不可能再出现，注释也写明「只有搜索一种结构」，
  // 但那段代码一直没删。它的第二判据是 `typeof entry.content === 'string'` ——
  // 只要某条搜索结果意外带上 content 字段（历史形状里就有这个字段），
  // 就会走进抓页渲染、把该条的 items 整段丢掉，随后 hasBody 只查 items，
  // 最终还会误报「所有引擎都没有返回结果」：结果明明在，却被报成没搜到。
  // 现在只留一条出口。
  const items = Array.isArray(entry.items) ? entry.items : [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const hit = item as KernelHit;
    const url = typeof hit.url === 'string' ? hit.url : undefined;
    if (url === undefined) continue;
    const title = typeof hit.title === 'string' ? hit.title : url;
    lines.push('', `- [${title}](${url})`);
    const snippet =
      typeof hit.snippet === 'string' ? hit.snippet : typeof hit.summary === 'string' ? hit.summary : undefined;
    if (snippet !== undefined && snippet !== '') {
      lines.push(`  ${snippet.replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  }

  // 两种模式共用的可信度尾注。
  const uncertainty = stringList(entry.uncertainty, 10);
  if (uncertainty.length > 0) {
    lines.push('', `Uncertain: ${uncertainty.join('; ')}`);
  }
  const warnings = stringList(entry.warnings, 10);
  if (warnings.length > 0) {
    lines.push('', `Warnings: ${warnings.join('; ')}`);
  }

  // 判「有没有结果」不能看行数。空结果也会带 warnings（「所有引擎都失败」
  // 这类原因必须交给模型看），于是 lines 非空、isError 却是该为真的。
  // 真正的判据只有一条：这次调用有没有拿到可用的内容。
  //
  // 抓页要看 content **和** links：只有导航没有正文的页面（索引页、登录墙
  // 后面那张目录）仍然是有用的答案。只看 content 会把一整页链接判成失败，
  // 模型据此重试或放弃，而它其实已经拿到了东西。
  const hasBody = Array.isArray(entry.items) && entry.items.length > 0;

  if (!hasBody) {
    const reason = [...uncertainty, ...warnings].join('; ');
    const fallback = '所有引擎都没有返回结果。';
    lines.unshift(reason === '' ? fallback : `${fallback} 原因：${reason}`);
    return { content: [{ type: 'text', text: lines.join('\n') }], isError: true };
  }

  return { content: [{ type: 'text', text: lines.join('\n') }] };
}

/**
 * 从宿主传来的参数里取一个非空字符串。
 *
 * 宿主的参数对象是 `unknown` 形状：`parameters` 里的 zod schema 决定的是
 * 「模型该传什么」，不是「运行时一定是那个类型」。直接拼进 argv 之前必须
 * 收窄，否则 `undefined` 会被当成字符串送下去，kernel 读到的是 `-q undefined`。
 */
function requiredString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

export default function searchfuse(pi: ExtensionAPI): void {
  pi.registerTool({
    // 与内置同名：覆盖它。实测确认这个行为成立。
    name: 'web_search',
    label: 'Web Search',
    description:
      '搜索网页。按顺序尝试多个搜索引擎，先可用者胜出；配置 aggregate.mode: rrf 时才并发融合，返回带标题、链接与摘要的列表。',
    parameters: pi.zod.object({
      query: pi.zod.string().describe('要搜索的内容'),
    }),
    // essential：让它像内置工具一样出现在顶层工具列表，而不是藏在 tool search 后面。
    loadMode: 'essential',
    approval: 'read',
    execute: async (_toolCallId, params, signal) => {
      const query = requiredString(params, 'query');
      if (query === undefined) {
        return { content: [{ type: 'text', text: 'web_search 需要一个非空的 query 参数。' }], isError: true };
      }
      const raw = await fetchOrSpawn(['--query', query], signal);
      if (raw === undefined) {
        return {
          content: [{ type: 'text', text: '搜索暂时不可用（超时或无法启动本地聚合器）。' }],
          isError: true,
        };
      }
      return toToolResult(raw);
    },
  });

}
