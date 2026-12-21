// The quota cooldown store. When an engine reports a quota-class failure, we
// remember it and when it may recover, so the next run fails over to another
// engine first instead of spending a call to rediscover the wall. This is a
// softened circuit breaker, not load sharing: healthy engines keep the whole
// job, a spent one is only moved to the back of the line and tried last.
//
// State lives in ~/.searchfuse/state.json, apart from config.json, and is a pure
// cache: a read that fails or a file that is corrupt is treated as no state,
// silently, because nagging the user about a lost cache helps nobody. Writes go
// through a temp file and an atomic rename so a crash mid-write cannot leave a
// half-written file behind.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { canonicalEngineName, cooldownEnabled, type ModsearchConfig } from './config.ts';
import { redactSecrets } from './util/redact.ts';

export interface CooldownEntry {
  /** ISO time the engine may be worth trying again. */
  until: string;
  /** Short human reason, usually the quota message the engine returned. */
  reason: string;
  /** ISO time this cooldown was recorded. */
  observedAt: string;
}

export interface CooldownState {
  engineCooldowns: Record<string, CooldownEntry>;
}

const KEY_COOLDOWN_SUFFIX = /^(.*)::key:(\d+)$/;

export function cooldownStateKey(engine: string, keyIndex?: number): string {
  const canonical = canonicalEngineName(engine);
  return keyIndex === undefined ? canonical : `${canonical}::key:${keyIndex}`;
}

export function parseCooldownStateKey(stateKey: string): {
  engine: string;
  keyIndex?: number;
} {
  const match = KEY_COOLDOWN_SUFFIX.exec(stateKey);
  if (!match) {
    return { engine: canonicalEngineName(stateKey) };
  }
  return {
    engine: canonicalEngineName(match[1]),
    keyIndex: Number.parseInt(match[2], 10),
  };
}

/** Resolved at call time so a faked HOME (tests) redirects the state too. */
export function currentStatePath(): string {
  return path.join(os.homedir(), '.searchfuse', 'state.json');
}

/** A quota error with no reset time cools for this long before a retry. */
export const DEFAULT_COOLDOWN_MS = 45 * 60 * 1000;

/**
 * A monthly-budget quota (a spent plan or PAYGO cap) with no reset time cools
 * for a day, not 45 minutes: retrying inside the hour just re-hits the same wall.
 */
export const MONTHLY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * agy refuses accounts in regions where Antigravity is not offered. That wall
 * does not lift within the hour either, and every retry still starts agy (on
 * Windows its own helpers can flash a console window, #33), so it cools for a
 * day like a spent monthly budget.
 */
const REGION_LOCKED =
  /eligibility check failed|not (?:currently )?available in your (?:location|region|country)/i;

export function emptyCooldownState(): CooldownState {
  return { engineCooldowns: {} };
}

export function loadCooldownState(statePath = currentStatePath()): CooldownState {
  let raw: string;
  try {
    raw = fs.readFileSync(statePath, 'utf-8');
  } catch {
    // Missing or unreadable: no state is a valid state, so stay silent.
    return emptyCooldownState();
  }

  try {
    const parsed = JSON.parse(raw) as { engineCooldowns?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.engineCooldowns !== 'object') {
      return emptyCooldownState();
    }
    const cooldowns = parsed.engineCooldowns as Record<string, unknown>;
    const clean: Record<string, CooldownEntry> = {};
    for (const [stateKey, entry] of Object.entries(cooldowns)) {
      if (
        entry &&
        typeof entry === 'object' &&
        typeof (entry as CooldownEntry).until === 'string'
      ) {
        const e = entry as CooldownEntry;
        // Fold a legacy engine key (e.g. `http`, written before the rename to
        // `local`) onto its canonical name so an old cooldown is not orphaned.
        // On a collision, keep whichever cooldown lasts longer.
        const target = parseCooldownStateKey(stateKey);
        const key = cooldownStateKey(target.engine, target.keyIndex);
        const normalized: CooldownEntry = {
          until: e.until,
          reason: typeof e.reason === 'string' ? e.reason : '',
          observedAt: typeof e.observedAt === 'string' ? e.observedAt : '',
        };
        clean[key] = clean[key] ? laterEntry(clean[key], normalized) : normalized;
      }
    }
    return { engineCooldowns: clean };
  } catch {
    // Corrupt JSON is a lost cache, not an error to raise at the user.
    return emptyCooldownState();
  }
}

/** The entry with the later `until`, so a concurrent writer's fresher cooldown wins. */
function laterEntry(existing: CooldownEntry | undefined, incoming: CooldownEntry): CooldownEntry {
  if (!existing) {
    return incoming;
  }
  const existingUntil = Date.parse(existing.until);
  const incomingUntil = Date.parse(incoming.until);
  // Prefer the incoming record on a tie or an unparseable existing `until`.
  return Number.isFinite(existingUntil) && existingUntil > incomingUntil ? existing : incoming;
}

/**
 * Read-modify-write the state file under an atomic rename.
 *
 * 这是无锁的读-改-写，两个进程同时写时后 rename 的会整体覆盖先写的。我们能
 * 缩小窗口但不能消灭它。做法是写盘前再读一次最新盘面，并把同一个 mutate
 * 重放到它上面（mutate 只是幂等的 set/delete）：
 * - 对方在本次首读之后、这次重读之前落盘 → 它的记录被保住；
 * - 对方在重读之后、rename 之前落盘 → 仍会被覆盖。
 * 状态是纯缓存，丢一条冷却只会多试一次，不值得为此加跨进程锁。
 * 写盘仍是临时文件加 rename，崩溃不会留下半截文件。
 */
function updateStateOnDisk(
  statePath: string,
  mutate: (state: CooldownState) => void,
): CooldownState {
  const merged = loadCooldownState(statePath);
  const before = JSON.stringify(merged);
  mutate(merged);
  if (JSON.stringify(merged) === before) {
    // Nothing changed (e.g. clearing an engine that was not cooling), so skip
    // the write entirely: the success path stays free of disk writes.
    return merged;
  }
  // 写盘前重读：并发写入若已落盘，在这里被接住而不是被 rename 覆盖。
  const latest = loadCooldownState(statePath);
  mutate(latest);
  // Same directory as the config file, which holds key material: created 0700.
  // An existing directory keeps its mode (a deliberate user choice), and the
  // files inside carry their own 0600.
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      // best effort on platforms without chmod
    }
  }
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tmp = path.join(dir, `.state.${unique}.tmp`);
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(latest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch (error) {
    // rename 失败（Windows 上目标被占用时是 EPERM）不能留下临时文件：
    // 每失败一次就残留一个，而同仓其它原子写（config.ts、hosts.ts）都会
    // 清理自己的临时文件。清理本身失败就算了，原始错误更重要。
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 临时文件可能根本没建出来，或已经被移走。
    }
    throw error;
  }
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {
    // best effort on platforms without chmod
  }
  return latest;
}

/** The active cooldown entry for an engine, or undefined if it is not cooling now. */
export function coolingEntry(
  state: CooldownState,
  engine: string,
  now: Date,
  keyIndex?: number,
): CooldownEntry | undefined {
  const active = (stateKey: string): CooldownEntry | undefined => {
    const entry = state.engineCooldowns[stateKey];
    if (!entry) {
      return undefined;
    }
    const until = Date.parse(entry.until);
    return Number.isFinite(until) && until > now.getTime() ? entry : undefined;
  };
  const entry = active(cooldownStateKey(engine, keyIndex));
  if (entry || keyIndex === undefined) {
    return entry;
  }
  // A state file written before per-key cooldown existed applies to every key.
  return active(cooldownStateKey(engine));
}

/** The representative entry when every configured key for an engine is cooling. */
export function coolingEngineEntry(
  state: CooldownState,
  engine: string,
  keyCount: number,
  now: Date,
): CooldownEntry | undefined {
  if (keyCount <= 0) {
    return coolingEntry(state, engine, now);
  }
  let representative: CooldownEntry | undefined;
  for (let keyIndex = 0; keyIndex < keyCount; keyIndex += 1) {
    const entry = coolingEntry(state, engine, now, keyIndex);
    if (!entry) {
      return undefined;
    }
    representative = laterEntry(representative, entry);
  }
  return representative;
}

export function isEngineCooling(
  state: CooldownState,
  engine: string,
  now: Date,
  keyIndex?: number,
): boolean {
  return coolingEntry(state, engine, now, keyIndex) !== undefined;
}

/** Parse an agy-style "Resets in 94h19m9s" clause to milliseconds, or null. */
export function parseResetDuration(message: string): number | null {
  const match = /Resets? in\s+(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/i.exec(message);
  if (!match || (!match[1] && !match[2] && !match[3])) {
    return null;
  }
  const hours = Number.parseInt(match[1] ?? '0', 10);
  const minutes = Number.parseInt(match[2] ?? '0', 10);
  const seconds = Number.parseInt(match[3] ?? '0', 10);
  return (hours * 3600 + minutes * 60 + seconds) * 1000;
}

/**
 * Parse an explicit retry-after value in seconds, or null.
 *
 * Firecrawl 的免注册额度耗尽时报 429，正文是 JSON：
 * `{"reason":"credits","retry_after_seconds":66233}`。这个秒数就是权威的恢复
 * 时间，比任何兜底 TTL 都准。同时也认 HTTP 标准的 `Retry-After` 头写进
 * message 的**秒数形态**。
 *
 * **不认 HTTP-date 形态**（`Retry-After: Wed, 21 Oct 2015 07:28:00 GMT`）。
 * 认不动时会返回 null 退回兜底 TTL，冷却偏短而不是偏长，是可以接受的降级。
 * 真正会写出 date 形态的上游，正文里通常另有 `Resets in ...` 或秒数字段。
 */
export function parseRetryAfterSeconds(message: string): number | null {
  const match = /"retry_after_seconds"\s*:\s*(\d+)/i.exec(message);
  if (match) {
    const seconds = Number.parseInt(match[1] ?? '', 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  }
  // 锚定到词边界，免得 `x-retry-after: 5` 这种复合头名字命中。
  const header = /\bretry-after:\s*(\d+)/i.exec(message);
  if (header) {
    const seconds = Number.parseInt(header[1] ?? '', 10);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  }
  return null;
}

/**
 * Decide whether an engine failure is the quota class worth remembering, and
 * when the engine should recover. A per-second rate limit is transient, not a
 * spent budget, so it returns null and never touches the store. A quota error
 * with a reset clause recovers precisely, one without recovers after the
 * default TTL. A region lock is not a quota but is just as lasting, so it is
 * held for a day.
 *
 * **429 不等于瞬时限流。** firecrawl 的免注册额度用完时也回 429，正文却明写
 * `"reason":"credits"` 与 `retry_after_seconds`——那是花光的预算，不是每秒
 * 一次的抖动。早先只看 `/429/` 就 `return null`，于是每跑一次搜索都白撞一次
 * 这堵墙，而 `retry_after_seconds` 这个权威恢复时间从来没人读。
 */
export function classifyQuota(error: unknown, now: Date): Date | null {
  const message = error instanceof Error ? error.message : String(error);
  if (REGION_LOCKED.test(message)) {
    return new Date(now.getTime() + MONTHLY_COOLDOWN_MS);
  }
  const looksRateLimited = /rate.?limit|too many requests|\b429\b/i.test(message);
  // Tavily's monthly plan cap (432) and PAYGO cap (433) are a spent monthly
  // budget carried in the status code, not a per-second blip.
  //
  // 必须带语境：裸 `\b43[23]\b` 会命中任何独立出现的数字，最典型的是
  // `engine timed out after 432 ms`——一次瞬时超时因此被记 45 分钟（甚至
  // 一天）冷却，把健康引擎挂起。只认紧跟在状态码词汇后面的 432/433。
  const monthlyStatus = /\b(?:http|status|code|error|returned)\D{0,4}43[23]\b/i.test(message);
  // 402 Payment Required 也是花光的预算，而且它是**大多数** provider 表达
  // 「额度用尽」的方式：anysearch/keenable 写 `(HTTP 402)`，firecrawl/exa
  // 写 "out of credits"。早先只有 432/433 走月度 TTL，于是这些月度额度被
  // 记成 45 分钟，每 45 分钟重撞同一堵月墙——而注释明说配额类要挂一整天。
  const paymentRequired = /\bhttp 402\b|\b402 payment required\b/i.test(message);
  // `"reason":"credits"` 这类 JSON 字段写法。它们与上面的 monthlyStatus 一样，
  // 是花光的预算。
  //
  // 两条约束同时要满足，缺一条就会错：
  //
  // 1. **收得下额度码的复合形态。** `credits?\\b` 是不够的：JS 正则里 `_`
  //    属于 `\\w`，所以 `_` 与字母之间**不构成词边界**，`credits_exhausted`
  //    会漏判。连字符形态（`daily-limit`）也漏，因为 `[_-]?` 只允许零个或
  //    一个下划线。这里改成显式的「后跟引号或分隔符」断言。
  // 2. **不能把限流码误当额度。** 裸词 `limit` 与独立成词的 `limit_reached`
  //    都会命中 `rate_limit_reached` / `requests_limit_reached` 这类极常见的
  //    瞬时限流码——那是每秒一次的抖动，记 45 分钟冷却正好与本意相反。
  //    所以 `limit` **必须**带 usage/daily/monthly/plan/billing 这类表示
  //    配额的词作前缀。
  //
  // `credits` 收复数形式（`credits`、`credits_exhausted`），单数 `credit`
  // 只走明确列出的复合词，否则 `credit_score` 这类无关码会被误吃。
  const creditReason =
    /"reason"\s*:\s*"[^"]*(?:credits(?=["_]|$)|credit[_-](?:exhausted|depleted|used|limit|quota)|quota|(?:usage|daily|monthly|plan|billing)[_-]?limit(?:[_-](?:reached|exceeded))?)/i.test(
      message,
    );
  const looksQuota =
    monthlyStatus ||
    paymentRequired ||
    creditReason ||
    /quota|out of credit|insufficient (?:balance|credit)|credits? (?:exhausted|used up)|balance|Resets? in/i.test(
      message,
    );
  if (looksRateLimited && !looksQuota) {
    return null;
  }
  if (!looksQuota) {
    return null;
  }
  // 恢复时间按精度从高到低：显式的 retry_after_seconds → "Resets in 94h19m9s"
  // → 兜底 TTL。用到服务器自己给的秒数，就不会出现「冷却早结束、又撞一次」。
  const resetMs = parseRetryAfterSeconds(message) ?? parseResetDuration(message);
  // 月度额度（432/433 状态码、402 Payment Required、或 JSON 里的额度码）
  // 一律挂一整天；其余配额类 45 分钟。服务器给了精确恢复时间时仍以它为准。
  const monthly =
    monthlyStatus || paymentRequired || creditReason;
  const fallbackMs = monthly ? MONTHLY_COOLDOWN_MS : DEFAULT_COOLDOWN_MS;
  // **必须验证结果日期有效。** 秒数本身有限不代表 `now + 秒数*1000` 还是有限：
  // 上游正文由外部控制，一个 `"retry_after_seconds":99999999999999` 就会算出
  // Invalid Date。而 `Date` 对象永远 truthy，`if (!until)` 拦不住它，于是
  // 调用方 `toISOString()` 抛 RangeError，整次搜索报错而不是正常降级。
  const until = new Date(now.getTime() + (resetMs ?? fallbackMs));
  return Number.isFinite(until.getTime()) ? until : null;
}

/**
 * Record a cooldown when the error is quota class. Mutates the in-memory state
 * and persists it. Returns the new entry, or null when the error is not quota
 * class (and nothing is written).
 */
export function recordQuotaCooldown(
  state: CooldownState,
  engine: string,
  error: unknown,
  now: Date,
  statePath: string,
  onPersistError?: (persistError: unknown) => void,
  keyIndex?: number,
): CooldownEntry | null {
  const until = classifyQuota(error, now);
  if (!until) {
    return null;
  }
  // Redact before truncating: a cut placed inside a secret would hide it from
  // the exact-match scrub, and doctor renders this reason back to humans.
  const reason = redactSecrets(error instanceof Error ? error.message : String(error)).slice(
    0,
    300,
  );
  const entry: CooldownEntry = {
    until: until.toISOString(),
    reason,
    observedAt: now.toISOString(),
  };
  const stateKey = cooldownStateKey(engine, keyIndex);
  // Merge against the latest on-disk state so a concurrent writer's record for
  // another engine is not lost. The same engine keeps whichever cooldown lasts
  // longer, so a shorter later write cannot shorten a live cooldown.
  try {
    const merged = updateStateOnDisk(statePath, (disk) => {
      disk.engineCooldowns[stateKey] = laterEntry(disk.engineCooldowns[stateKey], entry);
    });
    const persisted = merged.engineCooldowns[stateKey];
    state.engineCooldowns[stateKey] = persisted;
    return persisted;
  } catch (persistError) {
    // The store is a pure cache: a read-only dir, a full disk, or a Windows
    // rename lock must never break failover. Keep the cooldown for this run
    // in memory and report the miss instead of throwing.
    state.engineCooldowns[stateKey] = entry;
    onPersistError?.(persistError);
    return entry;
  }
}

/**
 * Clear one engine's cooldown, in memory and on disk. The disk delete always
 * runs against the latest on-disk state: this run's snapshot may predate a
 * cooldown another process recorded meanwhile, and an engine that just
 * answered has earned the clear regardless of who recorded it.
 */
export function clearEngineCooldown(
  state: CooldownState,
  engine: string,
  statePath: string,
  onPersistError?: (persistError: unknown) => void,
  keyIndex?: number,
): boolean {
  const stateKey = cooldownStateKey(engine, keyIndex);
  const legacyKey = cooldownStateKey(engine);
  const keysToDelete = keyIndex === undefined ? [stateKey] : [stateKey, legacyKey];
  const hadInMemory = keysToDelete.some((key) => key in state.engineCooldowns);
  for (const key of keysToDelete) {
    delete state.engineCooldowns[key];
  }
  try {
    // Remove only this engine on disk, preserving any other process's records.
    // updateStateOnDisk skips the write when the engine was not on disk either.
    updateStateOnDisk(statePath, (disk) => {
      for (const key of keysToDelete) {
        delete disk.engineCooldowns[key];
      }
    });
    return hadInMemory;
  } catch (persistError) {
    onPersistError?.(persistError);
    return hadInMemory;
  }
}

/**
 * Wipe all cooldown state by deleting the file. Used by `searchfuse state clear`.
 * Unlike the in-run cache writes, this is an explicit user command, so a delete
 * that fails must surface as an error, not print success over a file still there.
 */
export function clearAllCooldowns(statePath = currentStatePath()): void {
  fs.rmSync(statePath, { force: true });
}

/**
 * One run's view of the cooldown store: a state snapshot and clock for routing
 * to order by, plus record/clear side effects for the run to report outcomes.
 * The router reads `state`/`now`, search.ts calls `record` on a failure and
 * `clear` on a success.
 */
export interface CooldownController {
  readonly state: CooldownState;
  readonly now: Date;
  /** Notices about cooldown persistence failing; the run merges them into warnings. */
  readonly warnings: string[];
  record(engine: string, error: unknown, keyIndex?: number): CooldownEntry | null;
  clear(engine: string, keyIndex?: number): void;
}

/**
 * Build a controller for a run, or undefined when the switch is off. Off means
 * off: no state file is read here and none is written, so routing is byte-for-
 * byte what it was before cooldowns existed. On, the state is read once and the
 * side effects persist against the same path and clock.
 */
export function buildCooldownController(
  config: ModsearchConfig,
  opts: { now?: Date; statePath?: string } = {},
): CooldownController | undefined {
  if (!cooldownEnabled(config)) {
    return undefined;
  }
  const statePath = opts.statePath ?? currentStatePath();
  const now = opts.now ?? new Date();
  const state = loadCooldownState(statePath);
  const warnings: string[] = [];
  const persistNote = (persistError: unknown) => {
    const message = persistError instanceof Error ? persistError.message : String(persistError);
    warnings.push(
      `Cooldown state could not be saved (${message}); failover still works, but the next run will rediscover this quota wall.`,
    );
  };
  return {
    state,
    now,
    warnings,
    record: (engine, error, keyIndex) =>
      recordQuotaCooldown(state, engine, error, now, statePath, persistNote, keyIndex),
    clear: (engine, keyIndex) => {
      clearEngineCooldown(state, engine, statePath, persistNote, keyIndex);
    },
  };
}
