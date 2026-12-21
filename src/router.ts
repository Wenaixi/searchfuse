import {
  chosenEngine,
  engineSettings,
  exposeOf,
  orderEngines,
  type ModsearchConfig,
  type Role,
} from './config.ts';
import { coolingEngineEntry, type CooldownState } from './cooldown.ts';
import {
  findEngine,
  listEngines,
  resolveEngine,
  ROLE_PREFERENCE,
  type RunMode,
  type SearchEngine,
  type Source,
} from './providers/index.ts';
import { splitApiKeys } from './util/apiKeys.ts';
import { shownEngineName } from './util/redact.ts';

/** One run's cooldown snapshot: which engines are cooling, judged against `now`. */
export interface CooldownView {
  state: CooldownState;
  now: Date;
}

// Every decision about which sources run and which engine serves each one
// lives here. Nothing else in the codebase picks an engine.

export interface SourcePlan {
  source: Source;
  /** The engine to try first. Absent on an `unavailable` plan, which runs nothing. */
  engine?: SearchEngine;
  /** Engines to try after this one fails, in order. */
  fallbacks: SearchEngine[];
  /** Problems worth telling the user about, e.g. a config typo. */
  notes: string[];
  /**
   * No engine can serve this source. Instead of dropping the slot, emit an
   * explicit empty entry (status "unavailable") so a machine consumer sees the
   * source was asked for and could not be reached.
   */
  /**
   * 「来源被请求了，但没有任何东西能服务它」。
   *
   * **当前不可达**：`Source` 收窄成只剩 `'web'` 之后，`planRun` 只构造
   * 单条 web 计划、从不设这个字段。保留它是因为恢复第二个来源时这条路径
   * 是正确的（空条目 + warnings），届时直接用得上。
   */
  unavailable?: boolean;
}

export interface PlanInput {
  mode: RunMode;
  query?: string;
  config: ModsearchConfig;
  /** Explicit --engine, overrides the role's configured engine. */
  requestedEngine?: string;
  env?: NodeJS.ProcessEnv;
  /** Cooldown snapshot to order the chain by. Absent means cooldown is off. */
  cooldown?: CooldownView;
}

/**
 * Pick the engine chain for a search run.
 *
 * Only searching takes a configured engine. The per-engine `enabled` switch
 * can keep any engine out of automatic routing.
 *
 * An explicit --engine is a hard force: the chain holds exactly that engine,
 * with no preference list appended. If it cannot do the job it fails loudly
 * rather than quietly spending another engine's quota. The `engine` in the
 * config file stays a soft preference (still backed by the role defaults),
 * because a config choice is not a demand.
 */
export function planRole(
  role: Role,
  config: ModsearchConfig,
  requestedEngine: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cooldown?: CooldownView,
): { chain: SearchEngine[]; notes: string[] } {
  const notes: string[] = [];
  const settingsFor = (name: string) => engineSettings(name, config, env);
  const enabled = (engine: SearchEngine) => settingsFor(engine.name).enabled !== false;
  // expose.aggregate: false 表示「这个引擎只保留为独立工具」。融合路径早已
  // 这样过滤（search.ts 的 runFused），自动链式路径也必须一致：否则同一份
  // 设置在不同聚合模式下含义不同，而文档承诺的是 web_search 跳过它。
  // 只作用于自动候选链：显式 config.engine 偏好与 -e 都是点名使用，不受此限。
  // 抓页角色与这个开关无关，故只在 search 角色上判定。
  const aggregates = (engine: SearchEngine) =>
    role !== 'search' || exposeOf(settingsFor(engine.name)).aggregate;
  const usable = (engine: SearchEngine) => engine.isAvailable(settingsFor(engine.name), env, role);

  const chain: SearchEngine[] = [];
  const add = (engine: SearchEngine | undefined) => {
    if (engine && !chain.includes(engine)) {
      chain.push(engine);
    }
  };

  const explicit = requestedEngine?.trim();
  if (explicit) {
    // Strict: force exactly this engine, no fallbacks. A silent switch to
    // another engine here is what burned other providers' quotas.
    //
    // 所以这里**抛错**，不是往 notes 里塞一行。往 notes 里塞会返回空链，
    // 而上层拿到空链会退回自动链——那正是「悄悄烧掉别家额度」，
    // 与「`-e` 是硬指定、没有回退」这条契约相反。实测：
    // `-e __no-such-engine__` 曾经退出码 0 并返回 6 台引擎的
    // 真实结果，因为调用方看不出空链意味着「用户的要求做不到」。
    const engine = findEngine(explicit);
    if (!engine) {
      throw new Error(
        `Unknown engine "${shownEngineName(explicit)}" (--engine). Drop -e to let searchfuse pick one that works, or name a known engine: ${listEngines().join(', ')}.`,
      );
    }
    if (!engine.roles.includes(role)) {
      throw new Error(
        `The ${engine.name} engine cannot ${role} (--engine forces it with no fallback). Drop -e to let searchfuse pick an engine that can. ${engine.name} handles: ${engine.roles.join(', ')}.`,
      );
    }
    add(engine);
    return { chain, notes };
  }

  // No explicit --engine: the config choice is a preference, backed by the
  // role defaults.
  const configured = chosenEngine(config);
  if (configured) {
    const engine = findEngine(configured);
    if (!engine) {
      notes.push(
        `Unknown engine "${shownEngineName(configured)}" (engine in the config file), so searchfuse chose one that works.`,
      );
    } else if (engine.roles.includes(role)) {
      if (enabled(engine)) {
        add(engine);
      } else {
        notes.push(
          `The configured ${engine.name} preference is disabled by engines.${engine.name}.enabled, so searchfuse skipped it.`,
        );
      }
    }
    // A configured engine is always a search engine now, so a role mismatch
    // cannot happen.
  }

  for (const name of ROLE_PREFERENCE[role]) {
    const engine = resolveEngine(name);
    if (enabled(engine) && aggregates(engine) && usable(engine)) {
      add(engine);
    }
  }

  // 用户排定的尝试顺序，作用在「基础顺序」之上：它决定先试谁。
  //
  // 位置在冷却重排之前是有意的。冷却是一种临时状态（配额用尽，一段时间后
  // 自动回归），而用户顺序是长期偏好；先让用户表达偏好，再让冷却在偏好
  // 内部做临时调整，两者各司其职。反过来（先按冷却排再让用户顺序覆盖）会
  // 让一个冷却中的引擎因为被拖到前面而抢回第一顺位，那正是冷却想避免的。
  //
  // 只对 search 生效：fetch 链的末尾是本地取页器这个「地板」，把它拖到
  // 任何位置都会改变「外部引擎抓不到时本地兜底」的语义；social 只有一个
  // 引擎，顺序无从谈起。
  if (role === 'search') {
    const ordered = orderEngines(
      chain.map((engine) => engine.name),
      config.aggregate?.engineOrder,
    );
    const byName = new Map(chain.map((engine) => [engine.name, engine]));
    chain.length = 0;
    for (const name of ordered) {
      const engine = byName.get(name);
      if (engine !== undefined) chain.push(engine);
    }
  }

  // Cooldown only reshuffles this base order, it never changes it: a cooling
  // engine is moved to the back so a healthy one is tried first, but it stays
  // in the chain so it is still reached when everything else fails.
  if (cooldown) {
    return { chain: reorderByCooldown(chain, cooldown, notes, settingsFor), notes };
  }

  return { chain, notes };
}

/**
 * Stable-partition the chain into healthy engines then cooling ones, preserving
 * the base order within each group. Each demoted engine leaves a note so the
 * result can say who is cooling and until when.
 */
function reorderByCooldown(
  chain: SearchEngine[],
  cooldown: CooldownView,
  notes: string[],
  settingsFor: (name: string) => { apiKey?: string },
): SearchEngine[] {
  const active: SearchEngine[] = [];
  const cooling: SearchEngine[] = [];
  for (const engine of chain) {
    const keyCount = splitApiKeys(settingsFor(engine.name).apiKey).length;
    const entry = coolingEngineEntry(cooldown.state, engine.name, keyCount, cooldown.now);
    if (entry) {
      cooling.push(engine);
      const reason = entry.reason.split('\n')[0].slice(0, 140);
      notes.push(
        `The ${engine.name} engine is cooling until ${entry.until}, so it moves to the back of the fallback chain.${reason ? ` Reason: ${reason}` : ''}`,
      );
    } else {
      active.push(engine);
    }
  }
  return [...active, ...cooling];
}

/** Full plan: the engine chain for one search run. */
export function planRun(input: PlanInput): SourcePlan[] {
  const env = input.env ?? process.env;
  const { chain, notes } = planRole(
    'search',
    input.config,
    input.requestedEngine,
    env,
    input.cooldown,
  );
  return [{ source: 'web', engine: chain[0], fallbacks: chain.slice(1), notes }];
}
