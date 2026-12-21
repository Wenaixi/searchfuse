// 抓页链：按引擎偏好顺序逐个尝试抓取一个 URL，第一个成功即停。
//
// 语义与 src/search.ts 的串行链保持一致，四条规则照抄：
// 1. 只在「声明了 fetch 角色、且配置允许、且当前可用」的引擎之间排序；
// 2. 单个引擎内按 keyRunsFor 的顺序换密钥，配额/鉴权失败才换下一把；
// 3. 其它失败直接换下一个引擎；
// 4. 全部失败时逐行列明每个引擎的原因，而不是一句「全部失败」。
//
// 与搜索链的两处差异是有意为之：
// - 抓页没有冷却状态机（配额冷却只对搜索路由有意义），所以 keyRunsFor 的
//   冷却判定恒为 false；
// - 抓页的总预算是「一次页面抓取」而不是「一轮多来源搜索」，默认 30 秒。
import { engineSettings, type ModsearchConfig } from './config.ts';
import {
  type EngineFetchOutput,
  findEngine,
  ROLE_PREFERENCE,
  type SearchEngine,
} from './providers/index.ts';
import { isApiKeyFailure, splitApiKeys } from './util/apiKeys.ts';
import { keyRunsFor } from './util/keyRotation.ts';
import { redactSecrets } from './util/redact.ts';

/**
 * 抓页链的配置形状。`fetchEngines` 目前只在运行时读取：它属于「引擎顺序」
 * 这类软偏好，配置层还没有为它建 schema。等 schema 补上之前，调用方从
 * 配置文件里透传即可，不写就用 ROLE_PREFERENCE.fetch。
 */
export interface FetchChainConfig extends ModsearchConfig {
  /** 抓页引擎的尝试顺序，不写则用 ROLE_PREFERENCE.fetch。 */
  fetchEngines?: string[];
}

/** 对某个引擎（可能还有某把密钥）的一次抓取尝试。 */
export interface FetchAttempt {
  engine: string;
  /** 引擎返回了页面时为 true，失败或被跳过时为 false。 */
  ok: boolean;
  /** 只有 ok 为 false 时才出现：脱敏后的失败或跳过原因。 */
  error?: string;
  /** 这次尝试花了多久；被跳过时为 0。 */
  durationSeconds: number;
}

export interface FetchChainResult {
  output: EngineFetchOutput;
  /** 按实际先后排列的每次尝试，包括换 key 与换引擎的全部记录。 */
  attempts: FetchAttempt[];
}

/** 单次抓取的预算，与 firecrawl 云端抓页的默认超时对齐。 */
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * 抓页引擎的尝试顺序。
 *
 * 配置文件是手写的：`fetchEngines` 完全可能是字符串、数字或含非字符串项的
 * 数组。直接对它调 `.map` / `.some` 会在 `hasFetchEngine` 里抛 TypeError，
 * 而那个函数正是宿主 `WebFetchProvider.available()` 的入口——一次坏配置会
 * 让整个 provider 解析失败。非数组一律回落到角色默认，数组里的非字符串项
 * 逐个忽略，与本文件其它顺序读取的宽容度一致。
 */
function orderOf(config: FetchChainConfig): string[] {
  if (!Array.isArray(config.fetchEngines)) {
    return ROLE_PREFERENCE.fetch;
  }
  return config.fetchEngines.filter((name) => typeof name === 'string');
}

export async function runFetchChain(
  config: FetchChainConfig,
  env: NodeJS.ProcessEnv,
  url: string,
  options: { signal?: AbortSignal; timeoutMs?: number; deadlineMs?: number },
): Promise<FetchChainResult> {
  const startedAt = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadlineAt = options.deadlineMs === undefined ? undefined : startedAt + options.deadlineMs;

  if (options.signal?.aborted) {
    throw new Error('抓取已取消。');
  }

  const order = orderOf(config);
  const candidates = order
    .map((name) => findEngine(name))
    .filter((engine): engine is SearchEngine => engine !== undefined)
    .filter((engine) => engineCanFetch(engine, config, env));

  if (candidates.length === 0) {
    // 没有任何引擎能抓页时必须说清缺什么，而不是让调用方看到一个空链。
    const requirements = order.map((name) => {
      const engine = findEngine(name);
      return engine
        ? `  - ${engine.name}: ${engine.requirement}`
        : `  - ${name}: 未注册的引擎名。`;
    });
    throw new Error(
      `没有任何引擎能抓取这个页面。下列任意一个启用即可：\n${requirements.join('\n')}`,
    );
  }

  const failures: string[] = [];
  const attempts: FetchAttempt[] = [];

  for (const engine of candidates) {
    const settings = engineSettings(engine.name, config, env);
    const apiKeys = splitApiKeys(settings.apiKey);
    // 抓页链不参与配额冷却，所以没有任何 key 处于冷却。
    const keyRuns = keyRunsFor(apiKeys, () => false);

    for (const keyRun of keyRuns) {
      const budget = attemptBudget(timeoutMs, deadlineAt);
      if (budget === null) {
        // 走到这里说明 deadlineMs 一定给了值（attemptBudget 只在有截止时间时返回 null）。
        const message = `skipped: the run deadline of ${options.deadlineMs} ms was used up before it could start.`;
        failures.push(`${engine.name}: ${message}`);
        attempts.push({ engine: engine.name, ok: false, error: message, durationSeconds: 0 });
        break;
      }

      const attemptStartedAt = Date.now();
      try {
        const output = await engine.fetch?.(url, {
          signal: options.signal,
          timeoutMs: budget,
          allowPrivateNetwork: config.allowPrivateNetwork === true,
          settings: { ...settings, apiKey: keyRun.apiKey },
        });
        if (!output) {
          // 声明了 fetch 角色却没实现 fetch 是引擎的 bug，按失败处理而不是猜。
          throw new Error(`${engine.name} 声明了抓页能力却没有实现 fetch。`);
        }
        attempts.push({
          engine: engine.name,
          ok: true,
          durationSeconds: (Date.now() - attemptStartedAt) / 1000,
        });
        return { output, attempts };
      } catch (error) {
        // 调用方取消时不要继续试别的引擎：链已经没有意义了。
        if (options.signal?.aborted) {
          throw new Error('抓取已取消。');
        }
        // 引擎会自行脱敏，但 attempts 与最终错误会进入输出，所以再脱敏一遍兜底。
        const message = redactSecrets(
          error instanceof Error ? error.message : String(error),
          apiKeys,
        );
        const keyLabel = apiKeys.length > 1 ? ` (API key ${Number(keyRun.keyIndex) + 1})` : '';
        failures.push(`${engine.name}${keyLabel}: ${message}`);
        attempts.push({
          engine: engine.name,
          ok: false,
          error: message,
          durationSeconds: (Date.now() - attemptStartedAt) / 1000,
        });
        // 只有配额/鉴权类失败才值得换下一把 key；其余错误换 key也没用。
        if (isApiKeyFailure(error)) {
          continue;
        }
        break;
      }
    }
  }

  throw new Error(
    `每个能抓页的引擎都失败了。\n${failures.map((line) => `  - ${line}`).join('\n')}`,
  );
}

/**
 * 当前配置下是否至少有一个引擎能抓页。只做本地检查（安装状态、密钥、开关），
 * 不发任何网络请求——宿主的 `WebFetchProvider.available()` 要求如此。
 *
 * 与 `runFetchChain` 共用 `engineCanFetch` 这一个判据，是因为「界面说可用、
 * 执行时却没有引擎」是这类插件最常见的静默失效：两处各写一套判定就会分叉。
 */
export function hasFetchEngine(config: FetchChainConfig, env: NodeJS.ProcessEnv): boolean {
  const order = orderOf(config);
  return order.some((name) => {
    const engine = findEngine(name);
    return engine !== undefined && engineCanFetch(engine, config, env);
  });
}

/** 引擎是否参与抓页链：声明了 fetch 角色、没被 enabled 关掉、且当前可用。 */
function engineCanFetch(
  engine: SearchEngine,
  config: FetchChainConfig,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!engine.roles.includes('fetch') || typeof engine.fetch !== 'function') {
    return false;
  }
  const settings = engineSettings(engine.name, config, env);
  if (settings.enabled === false) {
    return false;
  }
  // 可用性只做本地检查（宿主契约），所以这里不会发网络请求。
  return engine.isAvailable(settings, env, 'fetch');
}

/**
 * 这次尝试允许花的时间：引擎超时与总截止时间剩余量中较小的那个，
 * 取整毫秒（AbortSignal.timeout 不接受小数）。截止时间已用完时返回 null。
 */
function attemptBudget(timeoutMs: number, deadlineAt: number | undefined): number | null {
  if (deadlineAt === undefined) {
    return timeoutMs;
  }
  const remaining = Math.floor(deadlineAt - Date.now());
  if (remaining <= 0) {
    return null;
  }
  return Math.min(timeoutMs, remaining);
}
