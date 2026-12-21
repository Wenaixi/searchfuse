import {
  aggregateDeadlineMs,
  aggregateMode,
  engineSettings,
  exposeOf,
  loadConfigFile,
  type ModsearchConfig,
} from './config.ts';
import {
  cooldownStateKey,
  coolingEngineEntry,
  coolingEntry,
  type CooldownController,
} from './cooldown.ts';
import { fanout, type FanoutOutcome, type FanoutTarget } from './aggregate/fanout.ts';
import { rrfFuse } from './aggregate/rrf.ts';
import {
  allEngines,
  enginesForRole,
  type EngineOutput,
  type EngineRequest,
  type RunMode,
  type SearchEngine,
  type Source,
} from './providers/index.ts';
import { planRun, type SourcePlan } from './router.ts';
import { runCommand } from './subprocess.ts';
import { isApiKeyFailure, splitApiKeys } from './util/apiKeys.ts';
import { keyRunsFor } from './util/keyRotation.ts';
import { redactSecrets } from './util/redact.ts';

export interface RunSearchOptions {
  query?: string;
  /** 本次运行指定使用的引擎，例如 `tavily`。 */
  engine?: string;
  model?: string;
  prompt?: string;
  /** 单个引擎的预算：每次尝试最多可以跑这么久。 */
  timeoutMs?: number;
  /**
   * 整次运行的墙钟预算，从运行开始算起。每次尝试拿到的是 `timeoutMs`
   * 与剩余时间中较小的那个；轮到它时预算已经用完的引擎直接跳过。
   * 缺省表示没有全轮上限，所以 N 个引擎的链最多可能花掉 N 倍的 `timeoutMs`。
   */
  deadlineMs?: number;
  /**
   * 截止时间从哪个纪元毫秒开始计算。默认从本次运行的起点算。
   * CLI 传的是进程启动时刻，这样 Node 启动与配置加载都从调用方手里
   * 那份预算里扣。
   */
  deadlineStartedAt?: number;
  maxResults?: number;
  workdir?: string;
  /** 注入的配置，测试用。否则从 ~/.searchfuse/config.json 加载。 */
  config?: ModsearchConfig;
  env?: NodeJS.ProcessEnv;
  /**
   * 本次运行的配额冷却：让链避开已经耗尽的引擎，并在运行推进的过程中
   * 记录或清除它们的状态。缺省表示冷却关闭（要么开关是关的，要么调用方
   * 根本不使用它），路由行为与冷却机制出现之前完全一致。
   */
  cooldown?: CooldownController;
  /**
   * 调用方的取消信号（HTTP 客户端断开、宿主中止）。
   *
   * 引擎侧早就把「自己的超时」与「调用方取消」分开对待（`timeoutOrCancel`、
   * fanout 的 linked signal），缺的只是这条链：没有它，常驻 serve 进程里
   * 一个已经断开的请求仍会跑满整轮预算，白占引擎额度与并发。
   */
  signal?: AbortSignal;
}

/** 这一条目对请求的来源服务得如何。 */
export type SourceStatus = 'ok' | 'degraded' | 'unavailable';

/** 对某个引擎的一次尝试，按实际尝试的先后顺序排列。 */
export interface EngineAttempt {
  engine: string;
  /** 配置里的密钥下标，从 0 开始。只有引擎配了多个密钥时才会出现。 */
  keyIndex?: number;
  /** 引擎返回了结果时为 true，失败或被跳过时为 false。 */
  ok: boolean;
  /** 只有 `ok` 为 false 时才出现：失败消息。 */
  error?: string;
  /** 这次尝试花了多久；什么都没跑时是 null。 */
  durationSeconds: number | null;
  /** 这次尝试报告的美元花费，只有引擎跟踪花费时才有（exa）。其余情况不出现。 */
  cost?: number;
  /** 这次尝试消耗的额度，只有引擎跟踪额度时才有（firecrawl）。其余情况不出现。 */
  credits?: number;
}

/** 引擎在 usage 里报告的花费：exa 的美元，firecrawl 的额度。 */
function engineSpend(usage: unknown): { cost?: number; credits?: number } {
  if (!usage || typeof usage !== 'object') {
    return {};
  }
  const record = usage as Record<string, unknown>;
  const spend: { cost?: number; credits?: number } = {};
  if (typeof record.costDollars === 'number') {
    spend.cost = record.costDollars;
  }
  if (typeof record.creditsUsed === 'number') {
    spend.credits = record.creditsUsed;
  }
  return spend;
}

/** 一个来源的答案。引擎的结果字段会被摊平，与这些字段并排放。 */
export interface SourceResult {
  /** 这条答案实际来自的语料库。可能与 requestedSource 不同。 */
  source: Source;
  /** 请求的语料库。除非本次运行降级，否则等于 `source`。 */
  requestedSource: Source;
  /** 是哪个引擎作答的；来源不可达时为 null。 */
  engine: string | null;
  model?: string;
  /**
   * `ok`：按请求作答，所有参与的引擎都成功。`degraded`：**融合里有引擎
   * 失败，结果来自仍然答话的那些**——不是「二手证据」，只是不完整。
   * X 搜索与抓页移除后已经不可能有「另一个语料库」，所以这两种状态不再
   * 有「一手/二手」的差别。`unavailable`：没有任何东西能服务这个来源。
   */
  status: SourceStatus;
  /**
   * 这个来源的路由与运行期警告：某引擎失败并被替换、配置里的一处笔误、
   * 引擎自身的局限（例如「不做合成」）。
   * 这些说的是答案**怎么来的**，不是答案里的事实。
   */
  warnings: string[];
  /** 这个来源试过的每个引擎，按顺序，附带每次尝试的结果。 */
  attempts: EngineAttempt[];
  durationSeconds: number | null;
  [resultField: string]: unknown;
}

export interface RunSearchResult {
  mode: RunMode;
  query: string | null;
  /** 永远是数组，每个来源一条，保证结构始终不变。 */
  results: SourceResult[];
  meta: {
    generatedAt: string;
    durationSeconds: number;
  };
}

const DEFAULT_TIMEOUT_MS = 180_000;
// 先给引擎自己的超时一个开火的机会；SIGTERM 只是兜底。
const KILL_GRACE_MS = 30_000;
// 在有运行截止时间的情况下宽限期很短，所以一个无视自身超时的引擎
// 不能把回退引擎本该拿到的时间也耗掉。
const DEADLINE_KILL_GRACE_MS = 5_000;

// 整次 deadline 用墙钟 Date.now() 计算，而引擎超时计时器走独立的单调计时器；
// 计时器可能比墙钟跨过 deadline.at 早不到 1ms 触发。保留 10ms 启动余量，
// 避免预算已经耗尽的下一引擎拿到 1ms 预算被重新启动（Linux CI 实测竞态）。
const DEADLINE_START_SLOP_MS = 10;

/**
 * 某个来源的引擎全都没能作答。它携带每个引擎的尝试记录，好让多来源运行时
 * 能把这些记录呈现在该来源的 `attempts` 里，而不是把它们丢给抛错。
 * 它的消息与旧版朴素 Error 完全一致，所以单来源那条路径（也就是能走到 CLI
 * 的那条）打印出来的内容与以前一模一样。
 */
class SourceRunError extends Error {
  constructor(
    message: string,
    readonly attempts: EngineAttempt[],
  ) {
    super(message);
    this.name = 'SourceRunError';
  }
}

/** 把一个耗尽了全部引擎的来源，转成显式的 unavailable 条目。 */
function failedSourceEntry(plan: SourcePlan, error: unknown): SourceResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    source: plan.source,
    requestedSource: plan.source,
    engine: null,
    status: 'unavailable',
    summary: '',
    items: [],
    uncertainty: [],
    warnings: [message],
    attempts: error instanceof SourceRunError ? error.attempts : [],
    durationSeconds: null,
  };
}

export async function runSearch(options: RunSearchOptions): Promise<RunSearchResult> {
  const startedAt = Date.now();
  const query = options.query?.trim() || undefined;
  const mode: RunMode = 'search';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const config = options.config ?? loadConfigFile();

  const plans = planRun({
    mode,
    query,
    config,
    requestedEngine: options.engine,
    env,
    cooldown: options.cooldown
      ? { state: options.cooldown.state, now: options.cooldown.now }
      : undefined,
  });

  const deadline =
    options.deadlineMs === undefined
      ? undefined
      : {
          at: (options.deadlineStartedAt ?? startedAt) + options.deadlineMs,
          ms: options.deadlineMs,
        };
  const context = { mode, query, timeoutMs, deadline, config, env, options };

  // 融合模式并发跑所有合格引擎，再把它们的列表融合起来。
  // 链式模式是原有行为，保持逐字节不变。
  // 抓取永不融合：它返回一个页面，把两个引擎对它的渲染合并起来是另一个产品。
  //
  // 融合会替换 web 条目，而链式那边绝不能再去跑它：一次
  // `--source web,x` 运行否则会把公共索引查两遍，为同一个答案
  // 花掉双倍配额。所以只要融合作答了，web 计划就从链式里摘掉，
  // 只有在融合没答上来时才放回去。
  let fusedWeb: SourceResult | undefined;
  let chainPlans = plans;
  if (mode === 'search' && aggregateMode(config) === 'rrf') {
    const webPlanNotes = plans.find((plan) => plan.source === 'web')?.notes ?? [];
    fusedWeb = await runFused(config, env, query, timeoutMs, options, deadline, webPlanNotes);
    if (fusedWeb !== undefined) {
      chainPlans = plans.filter((plan) => plan.source !== 'web');
    }
    // 没有任何引擎够格参与融合（都退出了，或者都在冷却），于是
    // 运行落回链式，而不是给出空答案。
  }

  // 并发跑每个来源的计划，再按请求顺序重新组装，这样一次
  // web,x 运行花的时间约等于最慢来源的耗时，而不是它们的总和。
  // Promise.all 无论谁先完成都保持下标顺序。
  const results = await Promise.all(
    chainPlans.map((plan) =>
      runOneSource(plan, context).catch((error): SourceResult => {
        // 单来源运行保持它原有的精确行为：失败照原样传播、CLI 退出。
        // 多于一个来源时，一个来源失败不能把其他来源一起拖垮，所以它变成
        // 一条显式的 unavailable 条目，与路由层自己的 unavailable 语义一致。
        if (chainPlans.length === 1) {
          throw error;
        }
        return failedSourceEntry(plan, error);
      }),
    ),
  );

  return {
    mode,
    query: query ?? null,
    // 融合答案占据最前面的 web 槽位；其余每个来源
    // 保留链式为它产出的东西。没有融合时，这份列表就完全
    // 是链式自己那份。
    results: fusedWeb === undefined ? results : [fusedWeb, ...results],
    meta: {
      generatedAt: new Date().toISOString(),
      durationSeconds: (Date.now() - startedAt) / 1000,
    },
  };
}

/**
 * 融合路径：把所有合格搜索引擎一次性跑完，再按倒数排名把它们的列表融合起来。
 *
 * 资格判定放在这里而不是路由层，因为三条排除规则含义各不相同，
 * 而路由层只认得其中一条：
 *
 * - `enabled: false` —— 用户把这个引擎关掉了。
 * - `expose.aggregate: false` —— 这个引擎只保留为独立工具。
 * - 冷却中 —— 它的配额已经用尽，现在调用只会失败。这种情况上报为
 *   「跳过」而不是「失败」：没有任何东西坏掉。
 *
 * 显式 `--engine` 把这次运行钉死在那一个引擎上，而按定义它不可能是一次融合，
 * 所以这里返回 undefined，交给链式那条路去服务它。
 * 只要没有任何引擎合格就返回 undefined，让调用方落回链式，
 * 而不是用一个空结果作答。
 */
async function runFused(
  config: ModsearchConfig,
  env: NodeJS.ProcessEnv,
  query: string | undefined,
  timeoutMs: number,
  options: RunSearchOptions,
  deadline: RunDeadline | undefined,
  planNotes: string[] = [],
): Promise<SourceResult | undefined> {
  // `--engine` 硬指定时这一整套融合不参与：调用方要的是某个具体引擎，
  // 不是一次聚合。链式路径会处理那次点名。
  if (query === undefined || options.engine !== undefined) {
    return undefined;
  }

  const controller = options.cooldown;
  const targets: FanoutTarget[] = [];
  const skipped: string[] = [];
  // 每个引擎本次实际会用到的那把 key 的原始下标（无密钥引擎为 undefined）。
  // 冷却记录必须落在真正被使用的那把 key 上，见下面重排处与
  // recordFusedCooldowns 的注释。
  const usedKeyIndices = new Map<string, number | undefined>();
  // 多密钥引擎只有在配置了不止一把 key 时，attempt 才带 keyIndex。
  const keyCounts = new Map<string, number>();

  for (const engine of allEngines()) {
    if (!engine.roles.includes('search') || engine.execute === undefined) {
      continue;
    }
    const settings = engineSettings(engine.name, config, env);
    if (settings.enabled === false) {
      continue;
    }
    if (!exposeOf(settings).aggregate) {
      continue;
    }
    if (!engine.isAvailable(settings, env, 'search')) {
      continue;
    }
    const keyCount = splitApiKeys(settings.apiKey).length;
    // 这里必须用 `coolingEngineEntry`，不能改用 `coolingEntry`：后者接受的
    // 是密钥下标，拿「第 2 个密钥」去问一个只有两个密钥的引擎，查的是一个
    // 通常并不存在的状态键，于是处于冷却的引擎会照样混进融合运行。
    // 而这个函数问的是路由层问的那个问题：这个引擎的任意一个密钥在冷却吗？
    if (controller && coolingEngineEntry(controller.state, engine.name, keyCount, controller.now)) {
      skipped.push(`${engine.name}: 处于冷却期，本次未参与（配额恢复后自动回归）`);
      continue;
    }
    // **多密钥引擎要把健康的 key 排到首位。** 融合路径把 settings 原样交给
    // provider，而所有 HTTP provider 只读 `splitApiKeys(apiKey)[0]`——密钥
    // 轮换只发生在链式路径。于是链式把 key0 记成冷却后，下一次融合运行仍会
    // 拿 key0 去打同一堵墙。这里只重排顺序、不改 provider。
    //
    // 重排的同时记下**实际使用的原始下标**：之后的失败/成功都要记在它头上。
    // 早先无论怎么重排都固定按 0 记/清，于是 key0 冷却、key1 健康时，key1 的
    // 失败记到 key0 上、成功又把 key0 的冷却清掉，key1 永不冷却，多密钥轮换
    // 在融合模式下等于失效。
    //
    // 无密钥引擎（keyCount === 0）记 undefined：链式路径的 keyRunsFor 也是
    // 这么给的，冷却键于是落在引擎级（`<engine>`），而读取方
    // `coolingEngineEntry` 在 keyCount === 0 时只查引擎级键。固定写
    // `::key:0` 会让这份冷却永远没人看得见，免密钥配额耗尽后每轮都重撞。
    //
    // 单密钥引擎不受影响（keyCount<=1 时没必要动），下标就是 0。
    let effective = settings;
    let usedKeyIndex: number | undefined = keyCount === 0 ? undefined : 0;
    if (controller && keyCount > 1) {
      const keys = splitApiKeys(settings.apiKey);
      const healthy = keys.findIndex(
        (_, index) => !coolingEntry(controller.state, engine.name, controller.now, index),
      );
      if (healthy > 0) {
        const reordered = [keys[healthy]!, ...keys.filter((_, index) => index !== healthy)];
        effective = { ...settings, apiKey: reordered.join(',') };
        usedKeyIndex = healthy;
      }
    }
    usedKeyIndices.set(engine.name, usedKeyIndex);
    keyCounts.set(engine.name, keyCount);
    targets.push({ engine, settings: effective });
  }

  if (targets.length === 0) {
    return undefined;
  }

  const startedAt = Date.now();
  // 这份 request 是**所有融合目标共享**的那一层；每个引擎自己的 settings
  // 由 `targets` 携带（fanout 会 `{...request, settings}` 合起来，所以
  // `settings.apiKey` 本来就送得到，不需要在这里再补）。
  const request = {
    mode: 'search' as const,
    query,
    // 这三个是整轮运行的参数，与链式路径 callEngine 收到的是同一份。
    // 早先融合只传 mode/query/maxResults/timeoutMs/settings，于是 rrf 模式下
    // `--model` / `--prompt` / `--workdir` 被静默忽略（antigravity 真实消费
    // 它们）。每引擎 settings.model 的优先权在 fanout 里合并，见那里。
    model: options.model,
    maxResults: options.maxResults,
    extraPrompt: options.prompt,
    workdir: options.workdir,
    timeoutMs,
    // 调用方取消要一路传到引擎：fanout 会把它与自己的截止时间链接起来
    // 覆盖这个字段，这里写进去是为了让 request 的形状与链式路径一致。
    signal: options.signal,
    settings: {},
  };
  // 本次运行自己的截止时间也要算进融合预算：`--deadline` 是对整轮运行的
  // 承诺，融合不能拿配置里的总预算把它盖过去。剩余量取整毫秒，因为
  // `AbortSignal.timeout` 拒绝小数延迟（CLI 的起点是 performance.timeOrigin，
  // 带小数）。预算已经用完时落回链式：链式会把每个引擎记成「skipped」，
  // 比在这里发一批必然超时的请求更有用。
  const remainingDeadlineMs =
    deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline.at - Date.now());
  const budgetMs = Math.min(aggregateDeadlineMs(config), Math.floor(remainingDeadlineMs));
  if (budgetMs <= 0) {
    return undefined;
  }
  // 不再有融合结果缓存：曾有一份短期磁盘缓存，把重复查询变成一次磁盘读取，
  // 省下免密钥引擎的额度。它的代价是「同一个问题问两次，第二次可能拿到旧的
  // 答案，而你无从知道」——这在检索场景里是危险的，因为用户要的往往正是
  // 最新的那条。额度问题交给引擎自己的限流与冷却处理，答案新鲜度优先。
  let fanoutResult: Awaited<ReturnType<typeof fanout>>;
  try {
    // 第四个参数是「调用方取消」：它来自 RunSearchOptions.signal（serve 的
    // HTTP 端点在这里传客户端断开的信号）。缺省时 fanout 只用自己的预算
    // 判超时。不要拿 AbortSignal.timeout(budgetMs) 冒充它：那会把每一次
    // 超时都报成「the run was cancelled」。
    fanoutResult = await fanout<{
      title: string;
      url: string;
      snippet: string;
    }>(targets, request, budgetMs, options.signal, { skipped });
  } catch (error) {
    // **全部引擎都失败时也要记冷却。** 这是最需要记的情况：防火墙后面只有
    // 一个引擎、而它刚把额度用光，下一次运行还会再撞一次。`fanout` 抛出的
    // error 上带着每个引擎的原始原因（`outcomes`），用它把该记的记下来，
    // 再把原错误抛给调用方。
    recordFusedCooldowns(controller, usedKeyIndices, error);
    throw error;
  }
  const { outputs, failures, outcomes } = fanoutResult;
  const fused = rrfFuse(outputs);
  // rrf 返回的是所有引擎的并集：maxResults 只被透传给每个引擎，并集本身没有
  // 任何截断，--max-results 8 在 6 个引擎参与时最多能回 48 条。链式路径和 CLI
  // 帮助都承诺「最多 maxResults 条」，融合必须一致，否则模型上下文被悄悄撑大。
  const limited =
    options.maxResults === undefined ? fused : fused.slice(0, options.maxResults);
  const enginesUsed = outputs.map((o) => o.engine);
  // 按 fanout 结算顺序（即参与引擎顺序）恢复真实 attempts：只记录实际发起的
  // 请求；冷却跳过的引擎没有请求，不产生 attempt，只进 warnings。
  const attempts: EngineAttempt[] = outcomes.map((outcome: FanoutOutcome) => {
    const keyCount = keyCounts.get(outcome.engine) ?? 0;
    const keyIndex = keyCount > 1 ? usedKeyIndices.get(outcome.engine) : undefined;
    const keyField = keyIndex === undefined ? {} : { keyIndex };
    if (outcome.ok) {
      return {
        engine: outcome.engine,
        ...keyField,
        ok: true,
        durationSeconds: outcome.durationSeconds,
        ...engineSpend(outcome.usage),
      };
    }
    const error =
      outcome.error ??
      redactSecrets(
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason ?? 'unknown failure'),
      );
    return {
      engine: outcome.engine,
      ...keyField,
      ok: false,
      error,
      durationSeconds: outcome.durationSeconds,
    };
  });

  // **融合路径也要记冷却。** 早先这里只读 `controller.state` 判断「跳过谁」，
  // 从不写：`record`/`clear` 只挂在链式路径上。于是默认的融合模式下
  // `state.json` 永远是空的，被额度耗尽的引擎每次运行都被重新撞一遍墙。
  const cooldownNotes = recordFusedCooldowns(controller, usedKeyIndices, undefined, outcomes) ?? [];

  return buildFusedResult({
    items: limited as unknown as Array<Record<string, unknown>>,
    engines: enginesUsed,
    failures,
    skipped,
    cooldownNotes,
    attempts,
    planNotes,
    durationSeconds: (Date.now() - startedAt) / 1000,
    query,
  });
}

/**
 * 把融合运行里每个引擎的结局落到冷却记录上，返回一行行给人看的提示。
 *
 * 超时与取消（`ok: false` 但没有 `reason`）不该记——它们是瞬时的，与配额
 * 无关；`classifyQuota` 自己也会再判一遍（限流不算配额）。
 *
 * 全灭时 `fanout` 抛错，调用方从带出来的 `outcomes` 里再取一次；这就是
 * `fallbackError` 参数的用途。
 */
function recordFusedCooldowns(
  controller: CooldownController | undefined,
  usedKeyIndices: Map<string, number | undefined>,
  fallbackError?: unknown,
  outcomes?: Array<{ engine: string; ok: boolean; reason?: unknown }>,
): string[] | undefined {
  if (!controller) return undefined;
  const source = outcomes ?? outcomesFromError(fallbackError);
  const notes: string[] = [];
  for (const outcome of source) {
    // 元素级守卫：`outcomes` 是 fans 出来的数据，形状由内部契约保证，但
    // `canonicalEngineName(undefined)` 会抛 TypeError。一行守卫比修复更省。
    if (typeof outcome?.engine !== 'string') continue;
    // 该引擎本次实际使用的原始 key 下标。runFused 重排过密钥顺序，
    // 下标 0 只是重排后的第一位，不代表配置里的第一把 key；
    // 无密钥引擎显式是 undefined，冷却键落在引擎级。
    const keyIndex = usedKeyIndices.get(outcome.engine);
    if (outcome.ok) {
      // **只在快照里确实有冷却记录时才 clear。** clearEngineCooldown 无条件
      // 调 updateStateOnDisk，后者先 readFileSync + JSON.parse（写被短路，
      // 读不会）。融合模式下每个成功引擎都触发一次，六个引擎就是每请求
      // 六次读盘，而绝大多数时候是空操作。
      //
      // 键要过 cooldownStateKey（内含 canonicalEngineName），否则别名的引擎
      // 名（`antigravity-cli` vs `agy`）查不到自己那条。按下标查，与下面的
      // 记录对称；引擎级那条留给旧 state.json 的兼容回退。
      const stateKey = cooldownStateKey(outcome.engine, keyIndex);
      if (controller.state.engineCooldowns[stateKey] !== undefined) {
        controller.clear(outcome.engine, keyIndex);
      }
      continue;
    }
    if (outcome.reason === undefined) continue;
    try {
      // **必须带实际使用的下标。** 融合路径每个引擎只跑一次、用的是重排后
      // 的首个 key（见 runFused 里 `effective.apiKey` 那段），失败的那把
      // 就是 `keyIndex`。早先这里固定传 0：key0 冷却、key1 健康时，key1 的
      // 失败记到 key0、成功又清掉 key0，key1 永不冷却。无密钥引擎传
      // undefined，写出引擎级键，和链式路径的 keyRunsFor 行为一致。
      const entry = controller.record(outcome.engine, outcome.reason, keyIndex);
      if (entry) {
        notes.push(
          `The ${outcome.engine} engine hit a lasting limit (quota or region) and is now cooling until ${entry.until}.`,
        );
      }
    } catch (recordError) {
      // 记冷却失败绝不能掩盖原错误：这个函数既在成功路径上返回 notes，也在
      // 全灭的 catch 分支里被调用——那里抛出去会把调用方看到的「引擎为什么
      // 失败」换成一句 `Invalid time value`。
      const message = recordError instanceof Error ? recordError.message : String(recordError);
      notes.push(`Cooldown state for ${outcome.engine} could not be recorded (${message}).`);
    }
  }
  return notes;
}

/**
 * 从 `fanout` 抛出的错误上取回各引擎的结局。
 *
 * `fanout` 把 `outcomes` 挂在 error 上（见它的全灭分支），这样失败路径不必
 * 为了记冷却重跑一遍引擎。取不到就当没有——记冷却失败不该掩盖原错误。
 */
function outcomesFromError(
  error: unknown,
): Array<{ engine: string; ok: boolean; reason?: unknown }> {
  if (typeof error !== 'object' || error === null) return [];
  const outcomes = (error as { outcomes?: unknown }).outcomes;
  return Array.isArray(outcomes)
    ? (outcomes as Array<{ engine: string; ok: boolean; reason?: unknown }>)
    : [];
}
/**
 * 组装一次融合运行作答所用的条目。
 */
function buildFusedResult(input: {
  items: Array<Record<string, unknown>>;
  engines: string[];
  failures: string[];
  skipped: string[];
  /** 冷却提示：某个引擎被记下持续限制，与一次性的失败原因分开报。 */
  cooldownNotes?: string[];
  /** 实际发出的每次引擎请求（融合路径由 fanout outcomes 映射）。 */
  attempts: EngineAttempt[];
  /** 路由计划的提示（例如配置里的引擎名拼错）。 */
  planNotes?: string[];
  durationSeconds: number;
  query?: string;
}): SourceResult {
  const {
    items,
    engines,
    failures,
    skipped,
    cooldownNotes,
    attempts,
    planNotes,
    durationSeconds,
    query,
  } = input;
  const multiSource = items.filter((item) => {
    const found = item.foundIn;
    return Array.isArray(found) && found.length > 1;
  }).length;
  const summary =
    items.length > 0
      ? `Fused ${items.length} result(s) from ${engines.length} engine(s) (${engines.join(', ')})${query === undefined ? '' : ` for "${query}"`}.${
          multiSource > 0 ? ` ${multiSource} result(s) were returned by more than one engine.` : ''
        } Read items for the sources; each item's foundIn names the engines that returned it.`
      : '';

  return {
    source: 'web',
    requestedSource: 'web',
    engine: engines.join(','),
    status: failures.length > 0 ? 'degraded' : 'ok',
    summary,
    items,
    // 融合不合并各引擎自身的事实存疑；路由类信息（配置提示、失败、冷却跳过、
    // 冷却记录）全部归 warnings，与 chain 路径和输出契约保持一致。
    uncertainty: [],
    warnings: [
      ...(planNotes ?? []),
      ...failures,
      ...skipped,
      ...(cooldownNotes ?? []),
      ...(items.length === 0 ? ['No results were returned by any of the eligible engines.'] : []),
    ],
    attempts,
    durationSeconds,
  };
}

/**
 * 调用方已取消时抛出 AbortError，而不是把中止记成引擎失败。
 *
 * 引擎收到已中止的信号都会快速失败，但那是一次假失败：旧代码把每个引擎的
 * AbortError 记进 attempts 与 failures，试完所有引擎后报「Every engine ...
 * failed」，用户会以为引擎全挂了，而不是自己按了停止。与 fetchChain 的取消
 * 语义对齐：链已经没有意义，不再试下一个引擎。
 */
function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const error = new Error('搜索已取消。');
    error.name = 'AbortError';
    throw error;
  }
}

async function runOneSource(
  plan: SourcePlan,
  context: {
    mode: RunMode;
    query?: string;
    timeoutMs: number;
    deadline?: RunDeadline;
    config: ModsearchConfig;
    env: NodeJS.ProcessEnv;
    options: RunSearchOptions;
  },
): Promise<SourceResult> {
  const { mode, query, timeoutMs, deadline, config, env, options } = context;
  // 入口先判一次：已经取消的运行不该再启动任何引擎。
  throwIfCancelled(options.signal);

  // 这个来源被请求了，但没有任何东西能服务它。返回一条显式的
  // 空条目，而不是把这个槽位丢掉，这样调用方能看到它确实被请求过，
  // 并且是有意地空着回来的。
  if (plan.unavailable) {
    return {
      source: plan.source,
      requestedSource: plan.source,
      engine: null,
      status: 'unavailable',
      summary: '',
      items: [],
      // 路由层的备注（比如 X 降级的告诫）说的是路由，不是事实，
      // 所以它们归入 warnings。什么都没跑，所以没有 attempts。
      uncertainty: [],
      warnings: plan.notes,
      attempts: [],
      durationSeconds: null,
    };
  }

  const candidates = [plan.engine, ...plan.fallbacks].filter(Boolean) as SearchEngine[];

  if (candidates.length === 0) {
    const base = noEngineMessage(mode);
    // --engine 拼错了才是真正的问题：不要把它埋进泛泛的安装建议里。
    throw new SourceRunError(plan.notes.length > 0 ? `${plan.notes.join(' ')}\n${base}` : base, []);
  }

  const controller = options.cooldown;
  const failures: string[] = [];
  const attempts: EngineAttempt[] = [];
  // 关于本次运行中撞上配额墙的引擎的说明，挂在最终作答的那个来源上，
  // 让读者看到谁现在在冷却、冷却到什么时候。
  const cooldownNotes: string[] = [];
  for (const engine of candidates) {
    const failuresBeforeEngine = failures.length;
    const settings = engineSettings(engine.name, config, env);
    const model = options.model || settings.model || engine.defaultModel;
    const apiKeys = splitApiKeys(settings.apiKey);
    // 没有冷却控制器时，任何 key 都不算冷却。
    const keyRuns = keyRunsFor(apiKeys, (keyIndex) =>
      controller
        ? coolingEntry(controller.state, engine.name, controller.now, keyIndex) !== undefined
        : false,
    );

    let output: EngineOutput | undefined;
    let successfulStartedAt = 0;
    let successfulKeyIndex: number | undefined;
    for (let runIndex = 0; runIndex < keyRuns.length; runIndex += 1) {
      const keyRun = keyRuns[runIndex];
      const budget = attemptBudget(timeoutMs, deadline);
      if (!budget) {
        // 运行时间用完了：把这个引擎记成跳过，而不是启动它，
        // 这样记录里显示的是截止时间，而不是一段无声的空白。
        const message = `skipped: the run deadline of ${deadline?.ms} ms was used up before it could start.`;
        failures.push(`${engine.name}: ${message}`);
        attempts.push({ engine: engine.name, ok: false, error: message, durationSeconds: null });
        break;
      }
      const startedAt = Date.now();
      try {
        output = await callEngine(
          engine,
          {
            mode,
            query,
            model,
            maxResults: options.maxResults,
            extraPrompt: options.prompt,
            workdir: options.workdir,
            timeoutMs: budget.engineTimeoutMs,
            settings: { ...settings, apiKey: keyRun.apiKey },
            apiKeySecrets: apiKeys,
            // 调用方取消：引擎把它与自己的 timeout 合并（timeoutOrCancel），
            // 于是断开的请求能在下一次检查点停下来，而不是跑满预算。
            signal: options.signal,
          },
          budget.killAfterMs,
        );
        successfulStartedAt = startedAt;
        successfulKeyIndex = keyRun.keyIndex;
        break;
      } catch (error) {
        // 调用方取消：不记一次伪失败 attempt，也不继续下一个引擎。
        throwIfCancelled(options.signal);
        // 引擎会自行脱敏自己的错误，但 attempts 与 warnings 会进入
        // 输出与模型上下文，所以这份记录也再脱敏一遍兜底。
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error),
          apiKeys,
        );
        const keyLabel = apiKeys.length > 1 ? ` (API key ${Number(keyRun.keyIndex) + 1})` : '';
        failures.push(`${engine.name}${keyLabel}: ${message}`);
        attempts.push({
          engine: engine.name,
          ...(apiKeys.length > 1 ? { keyIndex: keyRun.keyIndex } : {}),
          ok: false,
          error: message,
          durationSeconds: (Date.now() - startedAt) / 1000,
        });
        // 会记住那些持续性的失败（配额、区域锁定），好让后续运行
        // 优先跳过它们。暂时性的失败（限流、超时）什么也不记。
        if (controller) {
          const entry = controller.record(engine.name, error, keyRun.keyIndex);
          if (entry) {
            const keyNote = keyRun.keyIndex === undefined ? '' : ` API key ${keyRun.keyIndex + 1}`;
            cooldownNotes.push(
              `The ${engine.name} engine${keyNote} hit a lasting limit (quota or region) and is now cooling until ${entry.until}.`,
            );
          }
        }
        const hasNextKey = runIndex + 1 < keyRuns.length;
        if (hasNextKey && isApiKeyFailure(error)) {
          continue;
        }
        break;
      }
    }

    if (!output) {
      continue;
    }

    const durationSeconds = (Date.now() - successfulStartedAt) / 1000;
    // 把引擎自己的花费（exa 的美元、firecrawl 的额度）显示在
    // 有尝试记录时，附上它。否则编排层会把它丢掉。
    attempts.push({
      engine: engine.name,
      ...(apiKeys.length > 1 ? { keyIndex: successfulKeyIndex } : {}),
      ok: true,
      durationSeconds,
      ...engineSpend(output.meta.usage),
    });
    // 这个引擎作答了，所以清掉它之前携带的任何冷却状态。
    controller?.clear(engine.name, successfulKeyIndex);

    // 路由与运行期警告，与引擎自身的认识论不确定性分开。
    // 配置笔误与降级告诫随计划一起走。
    const warnings = [...plan.notes, ...cooldownNotes, ...(controller?.warnings ?? [])];
    if (failures.length > 0) {
      const rotatedWithinEngine =
        failuresBeforeEngine === 0 &&
        failures.length > failuresBeforeEngine &&
        successfulKeyIndex !== undefined;
      warnings.push(
        rotatedWithinEngine && successfulKeyIndex !== undefined
          ? `Rotated to ${engine.name} API key ${successfulKeyIndex + 1} after: ${failures.join(' | ')}`
          : `Fell back to ${engine.name} after: ${failures.join(' | ')}`,
      );
    }

    const requestedSource = plan.source;

    const body =
      output.result && typeof output.result === 'object'
        ? ({ ...output.result } as Record<string, unknown>)
        : ({ result: output.result } as Record<string, unknown>);

    // 本地引擎会把自己的运行期通告作为 `warnings` 交回。把它们合并
    // 排在路由类之后。其他引擎不产出 warnings 键。
    const engineWarnings = Array.isArray(body.warnings)
      ? (body.warnings as unknown[]).filter((line): line is string => typeof line === 'string')
      : [];

    // 路由事实与 warnings/attempts 通道由 modsearch 打标，
    // 绝不能由引擎来打：把引擎用这些名字返回的任何键剥掉，
    // 让它没法改写「谁作答的」，也没法伪造一条路由警告。
    delete body.source;
    delete body.requestedSource;
    delete body.engine;
    delete body.model;
    delete body.status;
    delete body.durationSeconds;
    delete body.warnings;
    delete body.attempts;

    return {
      ...body,
      source: requestedSource,
      requestedSource,
      engine: engine.name,
      // 契约是「没有模型时是空字符串」：直接放 undefined 会被 JSON 丢掉键。
      model: model ?? '',
      status: 'ok' as SourceStatus,
      warnings: [...warnings, ...engineWarnings],
      attempts,
      durationSeconds,
    };
  }

  throw new SourceRunError(
    `Every engine for the ${plan.source} source failed.\n${failures.map((line) => `  - ${line}`).join('\n')}`,
    attempts,
  );
}

/** 全轮截止时间：它在什么时候落下，以及它来自哪份预算。 */
interface RunDeadline {
  at: number;
  ms: number;
}

/**
 * 一次尝试允许花的时间：引擎自身的超时，以及运行不再等待一个无视该超时
 * 的引擎的那个时刻（到点就杀掉子进程）。两者都受运行截止时间剩余量的
 * 限制。截止时间已经用完时返回 null。
 */
function attemptBudget(
  timeoutMs: number,
  deadline: RunDeadline | undefined,
): { engineTimeoutMs: number; killAfterMs: number } | null {
  if (!deadline) {
    return { engineTimeoutMs: timeoutMs, killAfterMs: timeoutMs + KILL_GRACE_MS };
  }
  // 取整毫秒：起始时钟可能带小数，而这个值会被交给
  // AbortSignal.timeout，它不接受小数延迟。
  const remaining = Math.floor(deadline.at - Date.now());
  if (remaining <= DEADLINE_START_SLOP_MS) {
    return null;
  }
  return {
    engineTimeoutMs: Math.min(timeoutMs, remaining),
    killAfterMs: Math.min(timeoutMs + DEADLINE_KILL_GRACE_MS, remaining),
  };
}

async function callEngine(
  engine: SearchEngine,
  request: EngineRequest,
  killAfterMs: number,
): Promise<EngineOutput> {
  if (engine.execute) {
    return withinTime(engine.name, engine.execute(request), killAfterMs);
  }
  if (engine.buildInvocation && engine.parseOutput) {
    const invocation = engine.buildInvocation(request);
    const commandResult = await runCommand(
      engine.name,
      invocation,
      killAfterMs,
      engine.describeFailure,
      // 调用方取消要能真的掐断子进程：否则断开的请求会带着 agy 跑满预算。
      request.signal,
    );
    return engine.parseOutput(commandResult.stdout);
  }
  throw new Error(`Engine ${engine.name} implements neither execute nor buildInvocation.`);
}

/**
 * 停止等待一个超出自身超时的进程内引擎。引擎都会按时取消自己的请求，
 * 所以这里只会在引擎出 bug 时触发，并且能防止这个 bug 把整次运行
 * 拖过它的截止时间。
 */
async function withinTime<T>(engineName: string, work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const overrun = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${engineName} engine timed out after ${ms} ms.`)),
      ms,
    );
  });
  try {
    return await Promise.race([work, overrun]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 这台机器上没有任何东西能干这件事。说清怎么才能修好，每个引擎一行，
 * 而不是只点名某一个依赖，仿佛它是必需的。
 */
export function noEngineMessage(role: 'search'): string {
  const options = enginesForRole(role)
    .map((engine) => `  - ${engine.name}: ${engine.requirement}`)
    .join('\n');
  return `No engine on this machine can search the web. Any one of these enables it:\n${options}`;
}
