// 本地 HTTP 服务：把 searchfuse 的聚合能力暴露成 omp 能吃的形状。
//
// 为什么需要它：omp 的搜索后端是封闭枚举（`SearchProviderId`），不能注册
// 自定义 provider，但它原生支持 `searxng` provider，且 `searxng.endpoint`
// 接受任意 URL。所以这里提供一个 SearXNG 兼容的壳，omp 用一行配置接进来。
//
// dsh 与 Claude Code 不走这里——它们直接 spawn `dist/kernel.js`。这个服务
// 只为 omp 存在，所以它只需要满足 omp 的那部分契约。

import * as fs from 'node:fs';
import * as http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import { currentConfigPath, engineSettings, loadConfigFile } from './config.ts';
import { buildCooldownController } from './cooldown.ts';
import { runSearch } from './search.ts';
import { identityOf } from './serveIdentity.ts';
import { parsePositiveInt } from './util/cliNumber.ts';

/**
 * `Promise.withResolvers` 在 Node 20+ 的运行时存在，但本仓库的 tsconfig
 * 用的是 ES2022 lib，类型里没有它。为一个语法糖把全局 lib 升到 ES2024
 * 会牵动整个项目的类型基线，不值得；所以在本地补一条声明，只影响这个文件。
 */
declare global {
  interface PromiseConstructor {
    withResolvers<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (reason?: unknown) => void };
  }
}

/** SearXNG 兼容单条结果，字段名与 omp 的解析器对齐。 */
interface SearxngResult {
  title: string;
  url: string;
  content: string;
  engine: string;
}

/** SearXNG 兼容响应。`unresponsive_engines` 是 `[engine, reason]` 元组数组。 */
interface SearxngResponse {
  query: string;
  number_of_results: number;
  results: SearxngResult[];
  answers: string[];
  unresponsive_engines: Array<[string, string]>;
}

/** token 文件位置。与配置分离：配置会被复制备份，秘密不该跟着走。 */
export function serveTokenPath(): string {
  return path.join(os.homedir(), '.searchfuse', 'serve-token');
}

/** 运行时文件：谁在跑、端口、指纹、token。客户端优先读它；它不在时按候选探测。 */
export function runtimePath(): string {
  return path.join(os.homedir(), '.searchfuse', 'runtime.json');
}

function readNonEmptyToken(file: string): string | undefined {
  try {
    const token = fs.readFileSync(file, 'utf-8').trim();
    return token === '' ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * 读 token；没有就生成一个并原子发布（0600）。
 *
 * 读→判空→生成→覆写不是并发安全的：两个并发的 serve 会各自返回不同的
 * token，最终文件只留下后写者的，先返回的那个随后请求全是 401。这里改为
 * 同目录临时文件完整写好（0600）后 linkSync 原子独占发布：成功者返回自己
 * 的 token，EEXIST 的竞争者重读正式文件并返回落盘真值。空/空白旧文件先
 * 移走再发布，避免把新 token 写进旧 inode（旧权限可能更宽）；极小窗口内若
 * 误移了别人刚发布的非空文件，原样链回正式名字，不吞掉竞争者的 token。
 *
 * ponytail: 双源 HTTP 叠加（运行中删 token + 新实例让位还原旧 runtime）
 * 不在本函数范围，仍待隔离验收；这里只保证签发与落盘一致。
 */
export function ensureServeToken(): string {
  const file = serveTokenPath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 权限是加固，尽力而为。
  }

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const existing = readNonEmptyToken(file);
    if (existing !== undefined) {
      try {
        // Windows 上 chmod 静默无效；POSIX 上再确认一次。
        fs.chmodSync(file, 0o600);
      } catch {
        // 忽略：权限是加固，不是正确性前提。
      }
      return existing;
    }

    // 正式文件不存在、为空或只有空白：移走空壳，交给下面的 linkSync 独占发布。
    const moved = `${file}.empty-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    try {
      fs.renameSync(file, moved);
      const displaced = readNonEmptyToken(moved);
      if (displaced !== undefined) {
        // 判定为空之后、改名之前，别的进程刚好发布了非空 token：把它原样
        // 链回正式名字并重读，绝不丢掉已经返回给别人的那个值。
        try {
          fs.linkSync(moved, file);
        } catch {
          // 正式名字已被重建：下面重读落盘真值即可。
        }
        try {
          fs.unlinkSync(moved);
        } catch {
          // 清理失败不影响正式文件。
        }
        continue;
      }
      try {
        fs.unlinkSync(moved);
      } catch {
        // 空壳清理失败不影响正式文件。
      }
    } catch (error) {
      // 不存在（通常情况）或被别人先移走：直接进入独占发布。其它错误留给
      // linkSync 以真实 errno 暴露，或在下一轮重读时看到别人的结果。
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        // 文件存在但移不走（例如只读）：linkSync 会得到 EEXIST 并重试。
      }
    }

    const token = randomToken();
    const tmp = path.join(
      dir,
      `.serve-token.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`,
    );
    try {
      fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        // 同 tmp 权限加固。
      }
      try {
        fs.linkSync(tmp, file);
        try {
          fs.chmodSync(file, 0o600);
        } catch {
          // 忽略。
        }
        return token;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'EEXIST' || code === 'ENOENT') {
          // 竞争者先发布了（或空壳刚被清走/目录变动）：重读权威值后再试。
          continue;
        }
        throw error;
      }
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // tmp 链接已发布或已失败：清理临时名即可。
      }
    }
  }
  const final = readNonEmptyToken(file);
  if (final !== undefined) return final;
  throw new Error(`Could not atomically publish a serve token at ${file} after repeated contention.`);
}

/** 32 字节随机 token 的十六进制形式。 */
function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 把一次聚合结果翻译成 SearXNG 的形状。
 *
 * 三条规则：
 * - `title` / `url` / `content` 直对，缺 `url` 的条目丢弃（omp 需要它）
 * - `engine` 填作答的引擎名，不是 `searxng`——它本来就是别的东西
 * - **`unresponsive_engines` 必须带上**：omp 靠它在结果为空时保真上游原因，
 *   缺了它只会退化成一句泛化错误
 */
export function toSearxngShape(raw: unknown, query: string): SearxngResponse {
  const root = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const results = Array.isArray(root.results) ? root.results : [];
  const entry = typeof results[0] === 'object' && results[0] !== null ? (results[0] as Record<string, unknown>) : {};

  const items = Array.isArray(entry.items) ? entry.items : [];
  const mapped: SearxngResult[] = [];
  for (const item of items) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url : undefined;
    if (!url) continue;
    const title = typeof record.title === 'string' ? record.title : url;
    const content =
      typeof record.snippet === 'string'
        ? record.snippet
        : typeof record.summary === 'string'
          ? record.summary
          : '';
    mapped.push({ title, url, content, engine: typeof entry.engine === 'string' ? entry.engine : 'searchfuse' });
  }

  // 失败的引擎：omp 只在结果为空时读它，但我们总是填，让诊断信息不丢。
  //
  // 两个来源都要读，因为两种运行模式的失败信息放在不同字段里：
  // - 链式：失败写在 `attempts` 的 `error` 上
  // - 融合：`buildFusedResult` 返回 `attempts: []`，失败全在 `uncertainty`
  //   （形如 "tavily: 超时" 的一行行文字），`status` 同时变成 degraded
  //
  // 只读 `attempts` 的话，融合模式下这份失败列表永远是空的——omp 拿不到任何
  // 上游原因，只剩一句泛化错误，那正是这个字段存在的理由。
  const failures: Array<[string, string]> = [];
  const attempts = Array.isArray(entry.attempts) ? entry.attempts : [];
  for (const attempt of attempts) {
    if (typeof attempt !== 'object' || attempt === null) continue;
    const record = attempt as Record<string, unknown>;
    if (typeof record.error !== 'string') continue;
    failures.push([typeof record.engine === 'string' ? record.engine : 'unknown', record.error]);
  }
  // 融合模式的补充：uncertainty 里每一条是「引擎: 原因」这样的整行文字，
  // 拆成 omp 要的 [engine, reason] 二元组。拆不出引擎名的整行保留成一条，
  // 宁可多一条也不要丢掉原因。
  if (failures.length === 0) {
    const uncertainty = Array.isArray(entry.uncertainty) ? entry.uncertainty : [];
    for (const line of uncertainty) {
      if (typeof line !== 'string' || line === '') continue;
      const colon = line.indexOf(':');
      if (colon > 0 && colon < 40) {
        failures.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
      } else {
        failures.push(['searchfuse', line]);
      }
    }
  }

  const answer = typeof entry.summary === 'string' && entry.summary !== '' ? [entry.summary] : [];

  return {
    query,
    number_of_results: mapped.length,
    results: mapped,
    answers: answer,
    unresponsive_engines: failures,
  };
}

/** `config.engines` 里启用中的引擎名，供 `/config` 的壳使用。 */
function enabledEngines(): Array<{ name: string; shortcut?: string }> {
  const config = loadConfigFile(currentConfigPath());
  // 判据必须与 `engineSettings()` 同源，而不是自己再判一遍 `enabled`。
  //
  // 直接遍历原始条目只判 `enabled !== false` 会绕开 OFF_UNLESS_ENABLED：
  // 那类引擎在文件里通常没有 enabled 条目，于是这里把它们列成「启用中」，
  // 而自动路由那一侧永远跳过它们。同一规则两个出口不一致，用户就会看到
  // 一个永远不会被使用的引擎出现在清单里。
  // 文件里写下的引擎条目，按名字逐个问 engineSettings 要那一份合并后的设置。
  const engines = Object.keys(config.engines ?? {});
  return engines
    .filter((name) => engineSettings(name, config).enabled !== false)
    .map((name) => ({ name }));
}

/** 常量的响应头。`no-store`：这是搜索，不该被任何中间层缓存。 */
/**
 * 查询串里的正整数，与 `kernel.ts` 的 `takeNumber` 同一判据。
 *
 * 三态：缺省（没有这个参数或空串）返回 `undefined`；合法返回数字；非法返回
 * `null`，由路由回 400。
 *
 * 判据就是 `util/cliNumber.ts` 的 `parsePositiveInt`，与 CLI 入口共用一份：
 * 早先这里是 `Number(raw)`，它会接受 `1e3`、`5.0`、`0x10`、' 5'，于是同一个
 * 参数在 HTTP 与 CLI 两个入口的合法性不同。只判「有限正数」也挡不住
 * `Infinity` 与 `1e999`（两者都 truthy），而 `setTimeout(fn, Infinity)` 会被
 * Node 截成 1ms，于是「不设上限」的请求立即超时；1.5 与超过 4294967295 的
 * 值则会让 `AbortSignal.timeout` 在更深处抛 RangeError，伪装成引擎失败。
 */
function positiveInt(raw: string | null): number | undefined | null {
  if (raw === null || raw === '') return undefined;
  return parsePositiveInt(raw) ?? null;
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

/**
 * Node 计时器的最大延迟（2^31-1 毫秒）。超过它的 `setTimeout` 会溢出成 1ms，
 * 于是「快一个月后退出」变成「监听之后立刻退出」。
 */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * 空闲退出要等多少毫秒；`undefined` 表示不启用空闲退出。
 *
 * 三态判据：
 * - 正数：`秒数 * 1000 + 2 秒确认窗`，并按计时器上限夹取；
 * - 0 或负数：调用方显式关闭，不退出；
 * - 非数字 / NaN / Infinity（只可能来自手改的配置文件）：退回「不退出」
 *   这个安全默认。若按溢出后的 1ms 排计时器，服务会在启动后立刻关掉，
 *   比不退出糟得多。
 */
export function idleExitDelayMs(idleExitSeconds: unknown): number | undefined {
  if (
    typeof idleExitSeconds !== 'number' ||
    !Number.isFinite(idleExitSeconds) ||
    idleExitSeconds <= 0
  ) {
    return undefined;
  }
  // 再等 2 秒确认真的没有新请求进来，避免与刚到的请求撞车。
  return Math.min(idleExitSeconds * 1000 + 2000, MAX_TIMER_MS);
}

/** 从请求里取 bearer token，大小写不敏感。 */
function bearerOf(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1];
}

export interface ServeOptions {
  port: number;
  token: string;
  /** 空闲多少秒后退出。0 表示不退出。 */
  idleExitSeconds: number;
  /** 测试用：注入的搜索函数，默认走 runSearch。 */
  search?: typeof runSearch;
  /**
   * 状态目录指纹。`/healthz` 把它交出去，客户端据此确认应答者是「同一个
   * `.searchfuse`」的服务。缺省时按当前 home 推导，测试可显式覆盖。
   */
  fingerprint?: string;
  /**
   * 候选端口。给定时服务按顺序找第一个能绑的，全部被占才报错。
   *
   * 为什么需要：原先 `serve.port` 默认 0（内核随机挑），于是并发起的多个
   * 实例各绑各的端口、全部成功、全部常驻，谁最后写 runtime.json 谁赢。
   * 确定性候选把这个雪崩变成「第一个抢到，其余发现它已健康就退出」。
   */
  candidatePorts?: number[];
}

export interface ServeHandle {
  server: http.Server;
  port: number;
  /** `/search` 成功应答的次数。S5 的验收依赖它。 */
  localHits(): number;
  /**
   * 把本实例启动时覆盖掉的 runtime.json 原样写回（原来不存在则删除）。
   *
   * 只在「起完发现已有更早的实例、要主动让位」时由调用方在 close 之前调用：
   * close 会按 pid 删文件，而让位意味着这个文件本来就该属于更早的那个实例。
   * 期间若有别的实例写过新内容，它比这份旧快照更可信，所以只在自己那份
   * 仍是当前文件时才动手。
   */
  restoreRuntimeFile(): void;
  close(): Promise<void>;
}

/**
/**
 * 起服务。按候选端口顺序找第一个能绑的，全部被占才报错。
 *
 * 为什么是确定性候选而不是让内核随机分配：端口随机时 runtime.json 会成为
 * 唯一线索，而它会在服务被 kill 时消失（close 跑不到）。候选来自目录指纹，
 * 同一份 `.searchfuse` 永远得到同一组，客户端不必依赖文件也能找到服务。
 *
 * 为什么不漂移到任意空闲端口：8 个候选都被占说明同机上真有 8 个实例，
 * 那时报错比再挑一个用户不知道的端口更有用——后者会让诊断无处下手。
 */
export function startServe(options: ServeOptions): Promise<ServeHandle> {
  const search = options.search ?? runSearch;
  const fingerprint = options.fingerprint ?? identityOf(os.homedir()).fingerprint;
  // `__APP_VERSION__` 是 vite 构建时注入的常量，在直接跑 TS 源码的场景
  // （测试、`tsx`）里不存在。**必须只守卫一次、两处共用**：早先 `/identity`
  // 用 typeof 守卫而 runtime.json 写入处裸用，于是裸跑时服务能起、`/identity`
  // 能答，但 runtime.json 写入抛 ReferenceError 被 catch 吞掉——文件永远写
  // 不出，serveEnsure 卡在「runtime.json not written」那个分支。
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
  let hits = 0;
  let inFlight = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  /** 空闲退出的非法/超大配置只提醒一次，别让每个请求都刷屏。 */
  let idleDelayWarned = false;
  /** 实际绑定的端口。listen 回调里才有值，`/healthz` 要把它报出去。 */
  let boundPortForHealth = options.port;
  /**
   * 本实例启动前 runtime.json 的内容（不存在时为 undefined）。
   *
   * 保存它是为了 `restoreRuntimeFile`：后起的实例会覆盖先起实例写的文件，
   * 让位关闭时若不还回去，仍在运行的先起实例就失去了自己的登记。
   */
  let previousRuntime: string | undefined;

  const server = http.createServer((req, res) => {
    // 整个路由体必须包在 try/catch 里。
    //
    // 这个服务是三端（CLI / dsh / Claude Code / omp）共用的。任何一处同步
    // 抛出都会让**整个进程**退出，三端的搜索随即全部中断，而 Node 对
    // request 监听器里抛出的同步错误没有内建兜底（只会在 uncaughtException
    // 之后退 1）。触发面不止一处：畸形请求目标（`GET //[` 会让 new URL
    // 抛 ERR_INVALID_URL，且这一行在 token 校验之前）、损坏的配置文件
    // 被后续代码解引用，都会走到这里。
    //
    // 回 400 而不是静默断连：调用方需要知道是**请求**有问题，不是服务死了。
    try {
      route(req, res);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: `bad request: ${message}` }));
      }
    }
  });

  /** 实际路由。拆出来是为了让监听器只负责兜底，不被 130 行正文撑开。 */
  function route(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${options.port}`);

    // `/healthz` 免鉴权：就绪探测要能区分「起来了」与「起来了但要授权」。
    //
    // **body 必须保持纯文本 `OK`**：现存的四个消费者（main.ts 的 --ensure、
    // dsh 的唤醒轮询、claude hook 的探测、serveEnsure.ts）都只看状态码，
    // 但把 body 换成 JSON 是无谓的破坏性变更。身份校验走下面单独的
    // `/identity` 端点。
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('OK');
      return;
    }

    // `/identity` 免鉴权：只回身份，不泄露 token 与配置。
    //
    // 客户端按目录推导出候选端口后逐个探测，靠这里的 fingerprint 确认应答者
    // 确实是同一份 `.searchfuse` 的服务，而不是恰好占着那个端口的别的程序。
    if (url.pathname === '/identity') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ port: boundPortForHealth, pid: process.pid, fingerprint, version }));
      return;
    }

    // 常量时间比较：token 是随机长串，普通 !== 会按首个不同字节提前返回。
    // timingSafeEqual 要求两段等长，所以长度不同先判 401；空 token 永不通过
    // （没配 token 的服务不该等同于「谁都能进」）。
    const provided = Buffer.from(bearerOf(req.headers.authorization) ?? '');
    const expected = Buffer.from(typeof options.token === 'string' ? options.token : '');
    if (
      expected.length === 0 ||
      provided.length !== expected.length ||
      !timingSafeEqual(provided, expected)
    ) {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    if (url.pathname === '/__stats') {
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ localHits: hits }));
      return;
    }

    if (url.pathname === '/config') {
      // omp 只在设置了 `searxng.engines` 时请求它，用来解析引擎快捷名。
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify({ engines: enabledEngines() }));
      return;
    }

    // ── 三宿主共用的完整端点 ─────────────────────────────────────
    //
    // `/search` 是给 omp 的 SearXNG 壳；下面是给 dsh / Claude Code /
    // omp 扩展的**原生形状**：它们要的是 RunSearchResult（含 attempts、
    // durationSeconds、summary），而不是被压扁成 SearXNG 的样子。
    if (url.pathname === '/v1/search') {
      // **先读配置，再登记在途。** loadConfigFile 对坏 JSON / 不可读的文件
      // 会抛，外层 try/catch 只负责回 400；如果这时 inFlight 已经 +1，
      // 没有任何路径会把它减回去，scheduleIdleExit 在 inFlight>0 时也不再
      // 排计时器，空闲退出就被永久关死了。
      const config = loadConfigFile(currentConfigPath());
      // 数值参数先解析：非法时在登记在途之前回 400，避免再走一遍
      // inFlight 的加减。
      const maxResults = positiveInt(url.searchParams.get('max'));
      const timeoutMs = positiveInt(url.searchParams.get('timeout'));
      const deadlineMs = positiveInt(url.searchParams.get('deadline'));
      if (maxResults === null || timeoutMs === null || deadlineMs === null) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'max, timeout and deadline must be positive integers' }));
        return;
      }
      inFlight += 1;
      scheduleIdleExit();
      const query = url.searchParams.get('q') ?? '';
      if (query === '') {
        inFlight -= 1;
        // 上面那次 scheduleIdleExit 是在 inFlight=1 时调的，它清掉了旧计时器
        // 又因为仍有在途请求而不重排。这里减回 0 之后必须重排一次，否则这
        // 一次参数错误会把空闲退出永久关死（/search 把 q 校验放在登记之前，
        // 所以没有这个问题）。
        scheduleIdleExit();
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'missing q' }));
        return;
      }
      // 客户端断开后停止搜索。HTTP 客户端拿不到结果就会断开连接，若不把
      // 这件事告诉搜索层，它会照旧跑满整轮预算：常驻 serve 里每个被放弃的
      // 请求都白占引擎额度与并发。引擎侧已经支持取消，缺的只是这一条链。
      // 正常应答也会触发 close，所以只有应答尚未写完时才算取消。
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      const options = {
        query,
        // 引擎钉住：dsh 的 per-engine 工具（exa_search 等）靠 `--engine`
        // 把一次搜索固定在某个引擎上。早先这条 HTTP 路径不读它，于是服务
        // 常驻时（文档推荐的形态）`exa_search` 实际跑的是全引擎融合——
        // 工具名说 Exa，行为是全融合，还烧掉所有引擎的额度。
        engine: url.searchParams.get('engine') ?? undefined,
        maxResults,
        // 与 `kernel.ts` 的 `takeNumber` 同一判据：只接受整数、大于 0、
        // 不超过计时器上限。
        timeoutMs,
        deadlineMs,
        config,
        // 冷却控制器：服务是三端（含 omp）跑搜索的路径之一，不传它
        // 被额度耗尽的引擎就永远不会被跳过（见 kernel.ts 同一处注释）。
        cooldown: buildCooldownController(config),
        signal: controller.signal,
      };
      void search(options as Parameters<typeof search>[0])
        .then((result) => {
          if (result.results.some((entry) => entry.status !== 'unavailable')) hits += 1;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify(result));
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(500, JSON_HEADERS);
          res.end(JSON.stringify({ error: message }));
        })
        .finally(() => {
          inFlight -= 1;
          scheduleIdleExit();
        });
      return;
    }

    if (url.pathname === '/search') {
      const query = url.searchParams.get('q') ?? '';
      // 空 q 是参数错误，不是一次搜索：早先把它直接交给 search，每个引擎
      // 各抛一句「Search mode requires a query」，最终以 500 收场，把参数
      // 错误伪装成引擎失败。检查放在读配置与登记在途之前。
      if (query === '') {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'missing q' }));
        return;
      }
      // 与 /v1/search 共用同一个数值判据。
      const timeoutMs = positiveInt(url.searchParams.get('timeout'));
      const deadlineMs = positiveInt(url.searchParams.get('deadline'));
      if (timeoutMs === null || deadlineMs === null) {
        res.writeHead(400, JSON_HEADERS);
        res.end(JSON.stringify({ error: 'timeout and deadline must be positive integers' }));
        return;
      }
      // 同 /v1/search：配置读取会抛，必须在登记在途之前完成。
      const config = loadConfigFile(currentConfigPath());
      // 同 /v1/search：客户端断开就中止搜索，正常应答触发的 close 不算。
      const controller = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });
      inFlight += 1;
      scheduleIdleExit();
      void search({
        query,
        timeoutMs,
        deadlineMs,
        config,
        cooldown: buildCooldownController(config),
        signal: controller.signal,
      })
        .then((result) => {
          const payload = toSearxngShape(result, query);
          if (payload.results.length > 0) hits += 1;
          res.writeHead(200, JSON_HEADERS);
          res.end(JSON.stringify(payload));
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          res.writeHead(500, JSON_HEADERS);
          res.end(JSON.stringify({ error: message, results: [], answers: [], unresponsive_engines: [] }));
        })
        .finally(() => {
          inFlight -= 1;
          scheduleIdleExit();
        });
      return;
    }

    res.writeHead(404, JSON_HEADERS);
    res.end(JSON.stringify({ error: 'not found' }));
  }

  /** 空闲退出：**只统计空闲**，在途请求期间绝不退出。 */
  function scheduleIdleExit(): void {
    const delay = idleExitDelayMs(options.idleExitSeconds);
    if (delay === undefined) {
      // 0 与负数是显式关闭。其余非法值（字符串、NaN、Infinity）来自手改的
      // 配置文件：退回「不退出」，而不是按溢出后的 1ms 立刻关掉服务。
      const explicitlyOff =
        options.idleExitSeconds === 0 ||
        (typeof options.idleExitSeconds === 'number' && options.idleExitSeconds < 0);
      if (!explicitlyOff && !idleDelayWarned) {
        idleDelayWarned = true;
        console.warn(
          `[searchfuse] ignoring serve.idleExitSeconds=${String(options.idleExitSeconds)}: it must be a positive number; idle exit stays off.`,
        );
      }
      return;
    }
    clearTimeout(idleTimer);
    if (inFlight > 0) return;
    const uncapped = options.idleExitSeconds * 1000 + 2000;
    if (delay !== uncapped && !idleDelayWarned) {
      idleDelayWarned = true;
      console.warn(
        `[searchfuse] serve.idleExitSeconds is too large for a timer; capping the idle exit at ${MAX_TIMER_MS} ms.`,
      );
    }
    idleTimer = setTimeout(() => {
      if (inFlight > 0) return;
      void close();
    }, delay);
    idleTimer.unref();
  }

  /**
   * 把本实例启动时覆盖的 runtime.json 原样还回去（原来不存在则删除自己写的那份）。
   *
   * 只在文件仍是本进程写的那份时动手：期间别的实例写过的话，它的内容更新，
   * 不该被这份旧快照盖掉。让位路径必须在 close 之前调用它，否则 close 会按
   * pid 删掉文件，仍在运行的先起实例就失去了自己的登记。
   */
  function restoreRuntimeFile(): void {
    try {
      const target = runtimePath();
      const current = JSON.parse(fs.readFileSync(target, 'utf-8')) as { pid?: unknown };
      if (typeof current.pid !== 'number' || current.pid !== process.pid) {
        return;
      }
      if (previousRuntime === undefined) {
        fs.rmSync(target, { force: true });
        return;
      }
      const tmp = `${target}.${process.pid}.restore.tmp`;
      fs.writeFileSync(tmp, previousRuntime, { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch {
      // 还原是尽力而为：runtime.json 只是诊断线索，失败不影响退出。
    }
  }

  async function close(): Promise<void> {
    clearTimeout(idleTimer);
    // **只删属于自己的那份 runtime.json。**
    //
    // 早先这里无条件 `rmSync`。问题在于：先起的服务 A 关闭时，会把后起的
    // 服务 B 写下的文件一并删掉，B 于是瞬间变瞎（服务在听、文件没了）。
    // 改成先读回 pid，确认是自己写的再删。
    try {
      const raw = fs.readFileSync(runtimePath(), 'utf-8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === 'number' && parsed.pid === process.pid) {
        fs.rmSync(runtimePath(), { force: true });
      }
    } catch {
      // 文件不在或读不了：没有可删的，或者那是别人的。两种情况都不动手。
    }
    const closed = Promise.withResolvers<void>();
    // 兜底强关：`server.close` 只停止接受新连接，既不会主动断空闲的
    // keep-alive 连接，也不会断「请求只发了一半」的半开连接（Node 认为那条
    // 连接上有在途请求）。没有这道兜底，空闲退出会被一条半开连接永久卡住，
    // Ctrl+C 也要等完整一轮搜索。
    const force = setTimeout(() => server.closeAllConnections(), 5_000);
    // unref：这个计时器不该自己撑住进程；close() 的 promise 才是在等的那个。
    force.unref();
    server.close(() => {
      clearTimeout(force);
      closed.resolve();
    });
    // 空闲连接（已完成请求的 keep-alive）立即释放。
    server.closeIdleConnections();
    if (inFlight === 0) {
      // 没有在途搜索：半开连接也没有需要保住的在途工作，直接全部断开。
      server.closeAllConnections();
    }
    // inFlight > 0：最多等 force 那 5 秒。到点强制断开后 close 回调即触发；
    // 进程随后的退出会终止引擎请求，不需要给搜索另加 AbortController。
    await closed.promise;
  }

  const ready = Promise.withResolvers<ServeHandle>();

  /**
   * 依次尝试候选端口的监听器。
   *
   * 候选来自目录指纹，同一份 `.searchfuse` 永远得到同一组，所以「谁先来谁
   * 占住前面的」。全部被占才报错——那时说明同机上真有 8 个实例，比让内核
   * 随机分配一个用户不知道的端口要好：后两者会让 runtime.json 成为唯一线索。
   */
  const portQueue = options.candidatePorts !== undefined && options.candidatePorts.length > 0
    ? [...options.candidatePorts]
    : [options.port];
  /** 已经尝试过的端口，用来在报错时把「试过哪些」完整说出来。 */
  const triedPorts: number[] = [];

  const tryListenNext = (): void => {
    const port = portQueue.shift();
    if (port === undefined) {
      ready.reject(
        new Error(
          `No candidate port was usable (tried ${triedPorts.join(', ')}). ` +
            'Stop another searchfuse instance, or set serve.port to a free number. ' +
            `To find the holder: \`netstat -ano | findstr :${triedPorts[0] ?? 0}\` (Windows) or \`lsof -i :${triedPorts[0] ?? 0}\` (POSIX).`,
        ),
      );
      return;
    }
    triedPorts.push(port);
    server.listen(port, '127.0.0.1');
  };

  server.on('error', (error: NodeJS.ErrnoException) => {
    // 端口相关的错误都换下一个候选，不只是 EADDRINUSE：
    // EACCES（端口被系统保留或权限不足）同样不该让整次启动失败——候选
    // 有 8 个，换一个通常就能绑上。
    //
    // 其它错误（例如 ENOMEM）是环境问题，换端口也无济于事，直接报出来。
    const portLevel = error.code === 'EADDRINUSE' || error.code === 'EACCES';
    if (portLevel && portQueue.length > 0) {
      tryListenNext();
      return;
    }
    if (portLevel) {
      // 候选模式下 options.port 是 0（或用户配置值），真正失败的是最后一次
      // 尝试的候选端口。直接拼 options.port 会把用户引去查 `netstat :0`，
      // 而同文件的全耗尽分支早已用 triedPorts 说话。
      const lastPort = triedPorts[triedPorts.length - 1] ?? options.port;
      ready.reject(
        new Error(
          `Port ${lastPort} could not be bound (${error.code}); tried ${triedPorts.join(', ') || lastPort}. Find the holder with ` +
            `\`netstat -ano | findstr :${lastPort}\` (Windows) or \`lsof -i :${lastPort}\` (POSIX), ` +
            'then either stop it or set serve.port to a free port.',
        ),
      );
      return;
    }
    ready.reject(error);
  });

  // 用 `once`：候选重试时如果前一个端口的 listening 已经触发过，
  // 再触发一次会重复写 runtime.json（后写的覆盖先写的，而 pid 相同，
  // 关掉时只删一次，看似无害，但绑定端口会以最后一次为准，与 ready
  // 已经 resolve 的那次不一致）。
  server.once('listening', () => {
    // 端口 0 时内核会分配一个真实端口，必须从 address() 取回，
    // 否则调用方拿着 0 去连接会 EADDRNOTAVAIL。
    const address = server.address();
    const boundPort = typeof address === 'object' && address !== null ? address.port : options.port;
    boundPortForHealth = boundPort;

    // 就绪后写运行时文件，退出时删除（见 close）。
    //
    // **必须带指纹**：客户端按目录推导候选端口时，靠它确认应答者是同一份
    // 状态目录的服务，而不是恰好占着那个端口的别的程序。
    try {
      const target = runtimePath();
      // 先记下被覆盖的内容，供让位关闭时 restoreRuntimeFile 还原。
      try {
        previousRuntime = fs.readFileSync(target, 'utf-8');
      } catch {
        previousRuntime = undefined;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      // 与 config / serve-token 一致：先写同目录临时文件再 rename，避免写到
      // 一半被 kill 留下一截 JSON（那会被四处读取函数当成「文件不在」，虽然
      // 良性，但会让并发启动的判定抖动）。
      //
      // 权限：`runtime.json` 里带一份 token 副本，所以它和 `serve-token` 一样
      // 需要 0600。**Windows 上 chmod 静默无效**（本仓库在 serve-token 那里
      // 已经如实记录过这一点），实际保护靠目录 ACL；POSIX 上这条是硬的。
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        `${JSON.stringify({ port: boundPort, pid: process.pid, fingerprint, startedAt: new Date().toISOString(), version, token: options.token }, null, 2)}\n`,
        { mode: 0o600 },
      );
      fs.renameSync(tmp, target);
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // Windows 上无效，POSIX 上再确认一次。
      }
    } catch {
      // 运行时文件是诊断用的，写不了不影响服务本身。
    }
    scheduleIdleExit();
    ready.resolve({ server, port: boundPort, localHits: () => hits, restoreRuntimeFile, close });
  });

  tryListenNext();
  return ready.promise;
}

declare const __APP_VERSION__: string;
