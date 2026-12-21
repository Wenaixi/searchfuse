import type { EngineRequest, SearchEngine } from '../providers/index.ts';
import { redactSecrets } from '../util/redact.ts';
import type { RankedList } from './rrf.ts';

/** 一个要运行的引擎，配置与纳入规则都已经解析好。 */
export interface FanoutTarget {
  engine: SearchEngine;
  settings: EngineRequest['settings'];
}

export interface FanoutOptions {
  /**
   * 调用方故意在这次运行里排除的来源（比如一个正在冷却的引擎）。
   * 它们与真正的失败一起上报，但措辞是「未参与」而不是「失败」，
   * 因为对读者来说这两件事含义不同。
   */
  skipped?: string[];
}

/** 每个引擎本次运行的结局：既给冷却层原始原因，也给结果组装层耗时、用量与安全文本。 */
export interface FanoutOutcome {
  engine: string;
  ok: boolean;
  reason?: unknown;
  /** 失败或被截止时间/取消中止时的最终展示文本（已脱敏、不含引擎名前缀）。 */
  error?: string;
  /** 该引擎本次结算耗时（秒）；成功、失败与 stopped 都有值。 */
  durationSeconds: number;
  /** 成功时 EngineOutput.meta.usage 原样透传（exa 的美元、firecrawl 的额度等）。 */
  usage?: unknown;
}

export interface FanoutResult<T> {
  outputs: RankedList<T>[];
  failures: string[];
  skipped: string[];
  /**
   * 每个引擎的结局，带上原始拒绝原因。
   *
   * `failures` 是给人看的一行行文字，冷却记录却需要 `Error` 对象本身——
   * `classifyQuota` 要看 `"reason":"credits"` 与 `retry_after_seconds` 这类
   * 字段，字符串能看出来，但把原始对象交出去更省事，也避免再从文字里解析。
   *
   * 早先只有 `failures`，于是融合路径根本没机会记冷却：`state.json` 永远是
   * 空的，被额度耗尽的引擎每跑一次都被重新撞一遍。
   */
  outcomes: FanoutOutcome[];
}

/**
 * 在同一个墙钟预算下，把每个目标一次性跑完。
 *
 * 有两件事比并行本身更重要：
 *
 * 1. **一个来源坏掉只由它自己承担。** 每个目标独立结算，它的拒绝被记成
 *    一条失败记录。用的是 `Promise.allSettled` 而不是 `Promise.all`，
 *    所以一个 401 不会抹掉另外三个健康的答案。
 *
 * 2. **预算是总的，不是单引擎的。** 慢的来源不该因为它碰巧还在跑，
 *    就延长用户的等待。共享信号是调用方的中止信号与截止时间链接起来的，
 *    它触发时还没回来的一律记为失败，融合继续用已经到手的部分往下走。
 *
 * 只有一项都没成功时它才抛错：空答案与「确实没有结果」无法区分，
 * 而每个来源的原因才是可操作的那部分信息。
 */
export async function fanout<T extends { url?: string; snippet?: string }>(
  targets: FanoutTarget[],
  request: Omit<EngineRequest, 'settings'>,
  totalDeadlineMs: number,
  /**
   * 调用方自己的取消信号，**不是**预算。
   *
   * 这两件事必须分开传入。以前签名要求一个必填的 AbortSignal，而
   * `runSearch` 手里没有取消信号，只能把自己的超时信号递进来——于是每一次
   * 预算耗尽都被报成「the run was cancelled」，用户会以为是自己打断了运行。
   * 信息不存在就没法猜，所以这里把它改成明确的「取消」，并允许缺省。
   */
  cancelSignal: AbortSignal | undefined,
  options: FanoutOptions = {},
): Promise<FanoutResult<T>> {
  const skipped = options.skipped ?? [];
  if (targets.length === 0) {
    throw new Error('No engine was available to run. Check engine availability and settings.');
  }

  // AbortSignal.timeout 只收 1..4294967295 的整数。配置层已经夹过一次，
  // 但 fanout 是导出的公共函数，调用方仍可能给小数或超大值：在这里再兜一次，
  // 免得 RangeError 被误读成引擎故障。
  const boundedDeadlineMs = Math.min(Math.max(1, Math.floor(totalDeadlineMs)), 4_294_967_295);
  const deadline = AbortSignal.timeout(boundedDeadlineMs);
  const linked =
    cancelSignal === undefined ? deadline : AbortSignal.any([cancelSignal, deadline]);
  // 归因只看这两份精确信息：预算先到是超时，外部先到是取消。
  const cancelledByCaller = () => cancelSignal?.aborted === true && !deadline.aborted;

  // 每个目标让它自己的执行与共享信号赛跑。只等 allSettled 会把整次运行
  // 拖到最慢的引擎结束为止，而这正是总预算必须阻止的：一个无视自身信号的
  // 来源，仍然会拖住其他所有来源的答案。
  const raceStop = new Promise<'stopped'>((resolve) => {
    if (linked.aborted) {
      resolve('stopped');
      return;
    }
    linked.addEventListener('abort', () => resolve('stopped'), { once: true });
  });

  const settled = await Promise.all(
    targets.map(async ({ engine, settings }, index) => {
      const startedAt = Date.now();
      const execution = Promise.resolve(
        // 每引擎的模型优先权：整轮显式指定的 model 最高，其次该引擎自己的
        // settings.model，最后交给引擎的默认值。融合路径早先只传整轮 model，
        // 配置里写的 per-engine model 在 rrf 模式下被静默丢掉。
        engine.execute!({
          ...request,
          model: request.model ?? settings.model,
          settings,
          signal: linked,
        } as EngineRequest),
      )
        .then((output) => ({ status: 'fulfilled' as const, output }))
        .catch((reason: unknown) => ({ status: 'rejected' as const, reason }));
      const outcome = await Promise.race([execution, raceStop]);
      // 耗时必须在这里量。等 Promise.all 全部结算后再取 Date.now()，每个引擎
      // 都被记成最慢那个（或截止时间）的耗时，attempts 与 SourceResult 的
      // durationSeconds 于是集体失真。
      const finishedAt = Date.now();
      return { index, name: engine.name, outcome, startedAt, finishedAt };
    }),
  );

  const outputs: RankedList<T>[] = [];
  const failures: string[] = [];
  const outcomes: FanoutOutcome[] = [];
  for (const { name, outcome, startedAt, finishedAt } of settled) {
    const durationSeconds = (finishedAt - startedAt) / 1000;
    if (outcome === 'stopped') {
      const text = cancelledByCaller()
        ? 'the run was cancelled before this source answered.'
        : `timed out after ${boundedDeadlineMs} ms.`;
      failures.push(`${name}: ${text}`);
      // 超时与取消都不是配额失败，带一个 undefined reason 让上层知道
      // 这个引擎「没答上」但「不该记冷却」。
      outcomes.push({ engine: name, ok: false, error: text, durationSeconds });
      continue;
    }
    if (outcome.status === 'fulfilled') {
      const { result } = outcome.output;
      const items = Array.isArray((result as { items?: unknown })?.items)
        ? ((result as { items: T[] }).items)
        : [];
      outputs.push({ engine: name, items });
      const usage = (outcome.output as { meta?: { usage?: unknown } } | undefined)?.meta?.usage;
      outcomes.push({ engine: name, ok: true, durationSeconds, ...(usage !== undefined ? { usage } : {}) });
      continue;
    }
    const reason = outcome.reason;
    const text = reason instanceof Error ? reason.message : String(reason);
    // 引擎自己已经脱敏过一轮，但这里不知道任何具体密钥；形状规则仍能
    // 兜住回显出来的 Bearer/token 形态，避免凭据随 failures 进模型上下文。
    const safeError = redactSecrets(text);
    failures.push(`${name}: ${safeError}`);
    outcomes.push({ engine: name, ok: false, reason, error: safeError, durationSeconds });
  }

  if (outputs.length === 0) {
    const lines = [...failures, ...skipped];
    const why = cancelledByCaller() ? 'The run was cancelled.' : 'Every engine failed or was skipped, so nothing could be fused.';
    // **把各引擎的原始失败原因挂到 error 上。** 全灭是最需要记冷却的情况
    // （M 只有一个引擎、而它刚把额度用光），调用方据此把冷却记下来，不必
    // 为了记冷却再跑一遍引擎。
    const error = new Error(`${why} ${lines.join(' | ')}`) as Error & { outcomes?: unknown };
    error.outcomes = outcomes;
    throw error;
  }

  return { outputs, failures, skipped, outcomes };
}
