import * as fs from 'fs';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCooldownController,
  classifyQuota,
  clearAllCooldowns,
  clearEngineCooldown,
  coolingEntry,
  cooldownStateKey,
  DEFAULT_COOLDOWN_MS,
  emptyCooldownState,
  isEngineCooling,
  loadCooldownState,
  MONTHLY_COOLDOWN_MS,
  parseResetDuration,
  parseRetryAfterSeconds,
  recordQuotaCooldown,
} from './cooldown.ts';
import { agyQuotaEnvelope } from './fixtures/index.ts';
import { parseAntigravityOutput } from './providers/antigravity.ts';
import { cleanupTempDirs, expectPosixMode, tempDir } from './testing/helpers.ts';

afterEach(() => cleanupTempDirs());

const statePath = () => path.join(tempDir('modsearch-state-'), 'state.json');
const at = (iso: string) => new Date(iso);

describe('cooldown state file', () => {
  it('leaves no temp file behind when the atomic rename fails', () => {
    // 目标位置是目录：rename 一个文件到它上面必然失败（Windows 上是 EPERM）。
    // 没有清理时，每次失败写盘都会在状态目录里残留一个 .state.*.tmp。
    const dir = tempDir('modsearch-state-');
    const statePath = path.join(dir, 'state.json');
    fs.mkdirSync(statePath);
    const reported: unknown[] = [];
    const entry = recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('402 Payment Required: quota exhausted'),
      at('2026-01-01T00:00:00Z'),
      statePath,
      (error) => reported.push(error),
    );
    // 写盘失败不该打断搜索：内存里的冷却仍在，错误经回调上报。
    expect(entry?.reason).toContain('quota');
    expect(reported).toHaveLength(1);
    expect(
      fs.readdirSync(dir).filter((name) => name.startsWith('.state.') && name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('reads a missing file as empty state, never throwing', () => {
    expect(loadCooldownState(statePath())).toEqual(emptyCooldownState());
  });

  it('treats a corrupt state file as empty, silently', () => {
    const p = statePath();
    fs.writeFileSync(p, '{not json at all');
    expect(loadCooldownState(p)).toEqual({ engineCooldowns: {} });
  });

  it('drops malformed entries but keeps well-formed ones', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          tavily: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
          broken: { reason: 'no until' },
          alsoBroken: 42,
        },
      }),
    );
    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns)).toEqual(['tavily']);
  });

  it('folds a legacy engine key (agy) onto its canonical name (antigravity-cli) on read', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          agy: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'x',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
          tavily: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'y',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );
    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns).sort()).toEqual(['antigravity-cli', 'tavily']);
  });

  it('applies a legacy engine-level cooldown to every configured key without dropping it', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          exa: {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent before per-key cooldowns existed',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );

    const state = loadCooldownState(p);
    const now = at('2026-08-06T00:00:00.000Z');
    expect(Object.keys(state.engineCooldowns)).toEqual(['exa']);
    expect(coolingEntry(state, 'exa', now, 0)).toBeDefined();
    expect(coolingEntry(state, 'exa', now, 1)).toBeDefined();
  });

  it('normalizes the engine portion of a per-key cooldown without losing its key index', () => {
    const p = statePath();
    fs.writeFileSync(
      p,
      JSON.stringify({
        engineCooldowns: {
          'agy::key:1': {
            until: '2999-01-01T00:00:00.000Z',
            reason: 'spent',
            observedAt: '2026-01-01T00:00:00.000Z',
          },
        },
      }),
    );

    const state = loadCooldownState(p);
    expect(Object.keys(state.engineCooldowns)).toEqual(['antigravity-cli::key:1']);
  });

  it('writes 0600 and round-trips through a record', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(
      state,
      'exa',
      new Error('out of credits'),
      at('2026-08-06T00:00:00.000Z'),
      p,
    );
    expectPosixMode(p, 0o600);
    const reloaded = loadCooldownState(p);
    expect(reloaded.engineCooldowns.exa.reason).toContain('out of credits');
  });
});

describe('parseResetDuration', () => {
  it('parses the agy full h/m/s form', () => {
    expect(parseResetDuration('Resets in 94h19m9s')).toBe((94 * 3600 + 19 * 60 + 9) * 1000);
  });

  it('parses partial forms', () => {
    expect(parseResetDuration('Resets in 45m')).toBe(45 * 60 * 1000);
    expect(parseResetDuration('resets in 2h')).toBe(2 * 3600 * 1000);
  });

  it('returns null when there is no reset clause', () => {
    expect(parseResetDuration('out of credits')).toBeNull();
  });
});

describe('classifyQuota', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('parses a precise reset from the real agy quota envelope', () => {
    let thrown: unknown;
    try {
      parseAntigravityOutput(agyQuotaEnvelope());
    } catch (error) {
      thrown = error;
    }
    const until = classifyQuota(thrown, now);
    expect(until).not.toBeNull();
    expect((until as Date).getTime() - now.getTime()).toBe((94 * 3600 + 19 * 60 + 9) * 1000);
  });

  it('falls back to a 45-minute TTL for a quota error with no reset time', () => {
    const until = classifyQuota(new Error('exa is out of credits: insufficient balance'), now);
    expect((until as Date).getTime() - now.getTime()).toBe(DEFAULT_COOLDOWN_MS);
  });

  it.each([432, 433])('holds a Tavily monthly-cap %i for 24 hours, not 45 minutes', (status) => {
    const until = classifyQuota(new Error(`tavily is out of monthly quota (HTTP ${status}).`), now);
    expect((until as Date).getTime() - now.getTime()).toBe(MONTHLY_COOLDOWN_MS);
  });

  it('does not read a bare 432 inside a timeout message as a monthly cap', () => {
    // 432 ms 是超时耗时，不是 Tavily 的状态码：这是瞬时故障，不该冷却。
    expect(classifyQuota(new Error('engine timed out after 432 ms.'), now)).toBeNull();
  });

  it('still reads a status-context 432 as a monthly cap', () => {
    const until = classifyQuota(new Error('tavily returned 432'), now);
    expect((until as Date).getTime() - now.getTime()).toBe(MONTHLY_COOLDOWN_MS);
  });

  it('holds an agy region lock for 24 hours (#33)', () => {
    const until = classifyQuota(
      new Error(
        'antigravity-cli engine failed with code 1. stderr: error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.',
      ),
      now,
    );
    expect((until as Date).getTime() - now.getTime()).toBe(MONTHLY_COOLDOWN_MS);
  });

  it('does not persist a per-second rate limit', () => {
    expect(
      classifyQuota(new Error('tavily returned 429 Too Many Requests: rate limit'), now),
    ).toBeNull();
  });

  // 上面那条的 JSON 版本。上游把瞬时限流的原因写成 `"reason":"rate_limit"`，
  // 若把裸词 `limit` 当成额度字眼，每一次抖动都会被记成 45 分钟冷却——正好
  // 与本函数该做的事相反。这条钉住「limit 必须带 quota/usage/daily 前缀」。
  it('does not persist a 429 whose JSON reason is rate_limit', () => {
    const message =
      'firecrawl returned 429 . {"success":false,"error":"Too many requests",' +
      '"reason":"rate_limit","retry_after_seconds":30}';
    expect(classifyQuota(new Error(message), now)).toBeNull();
  });

  // 上面那条的更硬版本：`rate_limit_reached` / `requests_limit_reached` 这类
  // 带后缀的瞬时限流码。早先正则把独立成词的 `limit_reached` 也收进额度类，
  // 于是一秒钟的抖动被记成 45 分钟——正是这段逻辑声明要避免的反向错误。
  it.each(['rate_limit_reached', 'requests_limit_reached', 'too_many_requests'])(
    'does not persist a 429 whose JSON reason is %s',
    (reason) => {
      const message = `saas returned 429 . {"error":"throttled","reason":"${reason}"}`;
      expect(classifyQuota(new Error(message), now)).toBeNull();
    },
  );

  // 另一面：额度码的复合形态必须收下。`credits?\\b` 在 `_` 与字母之间不构成
  // 词边界，所以 `credits_exhausted` 会漏判；连字符形态 `daily-limit` 也漏。
  // 漏判的后果是每跑一次都重新撞一次墙，与这个功能的初衷相反。
  it.each([
    'credits',
    'credits_exhausted',
    'credits_depleted',
    'quota_exceeded',
    'daily_limit',
    'daily-limit',
    'usage_limit',
    'plan_limit_reached',
  ])('persists a 429 whose JSON reason is %s', (reason) => {
    const message = `saas returned 429 . {"error":"no budget","reason":"${reason}"}`;
    expect(classifyQuota(new Error(message), now)).not.toBeNull();
  });

  // 与额度无关的复合词不能被误吃：`credit_score` 里那个 `credit` 不是钱。
  it('does not treat credit_score as a quota reason', () => {
    const message = 'saas returned 429 . {"error":"bad request","reason":"credit_score"}';
    expect(classifyQuota(new Error(message), now)).toBeNull();
  });

  // 外部可控的秒数可以让结果变成 Invalid Date。Date 对象永远 truthy，
  // `if (!until)` 拦不住，调用方 toISOString() 会抛 RangeError。
  it('returns null instead of an Invalid Date for an absurd retry_after', () => {
    const message = 'saas returned 429 . {"reason":"credits","retry_after_seconds":99999999999999}';
    expect(classifyQuota(new Error(message), now)).toBeNull();
  });

  // 429 不等于瞬时限流。firecrawl 的免注册额度用完时也回 429，正文却明写
  // `"reason":"credits"` 与 `retry_after_seconds`——那是花光的预算。早先只看
  // `/429/` 就返回 null，于是每跑一次搜索都白撞一次这堵墙。
  it('records a 429 that carries a credits reason and retry_after_seconds', () => {
    const message =
      'firecrawl returned 429 . {"success":false,"error":"You\'ve hit the keyless free tier rate limit.",' +
      '"reason":"credits","retry_after_seconds":63459}';
    const until = classifyQuota(new Error(message), now);
    expect(until).not.toBeNull();
    // 用服务器自己给的秒数，而不是兜底 TTL——兜底会让冷却早结束又撞一次。
    expect((until as Date).getTime() - now.getTime()).toBe(63_459 * 1000);
  });

  it('reads an explicit retry_after_seconds in preference to the reset clause', () => {
    expect(parseRetryAfterSeconds('"retry_after_seconds":63459')).toBe(63_459 * 1000);
    expect(parseRetryAfterSeconds('Retry-After: 120')).toBe(120 * 1000);
    expect(parseRetryAfterSeconds('quota exhausted')).toBeNull();
  });

  it('ignores errors that are not about quota', () => {
    expect(classifyQuota(new Error('firecrawl rejected the API key (401)'), now)).toBeNull();
    expect(classifyQuota(new Error('request timed out after 1000 ms'), now)).toBeNull();
  });
});

describe('cooling window', () => {
  it('is cooling while until is in the future and not once it passes', () => {
    const p = statePath();
    const state = emptyCooldownState();
    const now = at('2026-08-06T00:00:00.000Z');
    recordQuotaCooldown(state, 'tavily', new Error('out of credits'), now, p);

    // 45 minutes out: still cooling just before, recovered just after.
    expect(isEngineCooling(state, 'tavily', at('2026-08-06T00:30:00.000Z'))).toBe(true);
    expect(isEngineCooling(state, 'tavily', at('2026-08-06T01:00:00.001Z'))).toBe(false);
    expect(isEngineCooling(state, 'exa', now)).toBe(false);
    expect(coolingEntry(state, 'tavily', now)?.reason).toContain('out of credits');
  });
});

describe('recording and clearing', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('records only quota errors, returning the entry, and skips others', () => {
    const p = statePath();
    const state = emptyCooldownState();
    expect(recordQuotaCooldown(state, 'exa', new Error('timed out'), now, p)).toBeNull();
    expect(fs.existsSync(p)).toBe(false);

    const entry = recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    expect(entry).not.toBeNull();
    expect(entry?.observedAt).toBe(now.toISOString());
    expect(fs.existsSync(p)).toBe(true);
  });

  it('clears one engine and reports whether anything changed', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    expect(clearEngineCooldown(state, 'exa', p)).toBe(true);
    expect(state.engineCooldowns.exa).toBeUndefined();
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
    expect(clearEngineCooldown(state, 'exa', p)).toBe(false);
  });

  it('records and clears quota cooldowns independently by key index', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p, undefined, 0);
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p, undefined, 1);

    const first = cooldownStateKey('exa', 0);
    const second = cooldownStateKey('exa', 1);
    expect(Object.keys(state.engineCooldowns).sort()).toEqual([first, second]);
    expect(coolingEntry(state, 'exa', now, 0)).toBeDefined();
    expect(coolingEntry(state, 'exa', now, 1)).toBeDefined();

    expect(clearEngineCooldown(state, 'exa', p, undefined, 0)).toBe(true);
    expect(loadCooldownState(p).engineCooldowns[first]).toBeUndefined();
    expect(loadCooldownState(p).engineCooldowns[second]).toBeDefined();
  });

  it('wipes the whole state file', () => {
    const p = statePath();
    const state = emptyCooldownState();
    recordQuotaCooldown(state, 'exa', new Error('out of credits'), now, p);
    clearAllCooldowns(p);
    expect(fs.existsSync(p)).toBe(false);
    expect(loadCooldownState(p)).toEqual(emptyCooldownState());
  });
});

describe('concurrent writes merge instead of clobbering', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('keeps both engines when two processes record different ones', () => {
    const p = statePath();
    // Two independent in-memory snapshots, as two processes would each hold.
    const procA = emptyCooldownState();
    const procB = emptyCooldownState();
    recordQuotaCooldown(procA, 'exa', new Error('out of credits'), now, p);
    // procB's snapshot is still empty when it writes. The old whole-file write
    // put just {tavily} on disk, dropping exa. The merge keeps both.
    recordQuotaCooldown(procB, 'tavily', new Error('out of credits'), now, p);
    const disk = loadCooldownState(p);
    expect(Object.keys(disk.engineCooldowns).sort()).toEqual(['exa', 'tavily']);
  });

  it('keeps the later until when the same engine is recorded twice', () => {
    const p = statePath();
    recordQuotaCooldown(emptyCooldownState(), 'exa', new Error('out of credits'), now, p);
    const short = loadCooldownState(p).engineCooldowns.exa.until;
    // A fresh snapshot records a far-future reset for the same engine.
    recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('quota. Resets in 94h19m9s'),
      now,
      p,
    );
    const long = loadCooldownState(p).engineCooldowns.exa.until;
    expect(Date.parse(long)).toBeGreaterThan(Date.parse(short));
    // A later shorter record must not shorten the live cooldown.
    recordQuotaCooldown(emptyCooldownState(), 'exa', new Error('out of credits'), now, p);
    expect(loadCooldownState(p).engineCooldowns.exa.until).toBe(long);
  });

  it("clearing one engine leaves another process's record intact", () => {
    const p = statePath();
    const procA = emptyCooldownState();
    const procB = emptyCooldownState();
    recordQuotaCooldown(procA, 'exa', new Error('out of credits'), now, p);
    recordQuotaCooldown(procB, 'tavily', new Error('out of credits'), now, p);
    // procA only knows about exa, so clearing it must not wipe tavily off disk.
    expect(clearEngineCooldown(procA, 'exa', p)).toBe(true);
    expect(Object.keys(loadCooldownState(p).engineCooldowns)).toEqual(['tavily']);
  });
});

describe('buildCooldownController switch', () => {
  const now = at('2026-08-06T00:00:00.000Z');

  it('returns nothing and touches no file when the switch is off', () => {
    const p = statePath();
    const controller = buildCooldownController({ cooldown: 'off' }, { now, statePath: p });
    expect(controller).toBeUndefined();
    expect(fs.existsSync(p)).toBe(false);
  });

  it('builds a working controller when the switch is on (the default)', () => {
    const p = statePath();
    const controller = buildCooldownController({}, { now, statePath: p });
    expect(controller).toBeDefined();
    const entry = controller?.record('exa', new Error('out of credits'));
    expect(entry).not.toBeNull();
    expect(loadCooldownState(p).engineCooldowns.exa).toBeDefined();
    controller?.clear('exa');
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
  });
});

describe('the cache never breaks the run, and clear always reaches the disk', () => {
  it('clears an on-disk cooldown this snapshot never saw (stale-snapshot clear)', () => {
    const p = statePath();
    // Run A starts while the disk is empty.
    const stale = loadCooldownState(p);
    // Run B records exa meanwhile.
    recordQuotaCooldown(
      emptyCooldownState(),
      'exa',
      new Error('out of credits'),
      at('2026-08-07T00:00:00Z'),
      p,
    );
    expect(loadCooldownState(p).engineCooldowns.exa).toBeDefined();
    // A's exa call succeeded, so A clears it, despite never having seen it:
    // the engine that just answered has earned the clear.
    clearEngineCooldown(stale, 'exa', p);
    expect(loadCooldownState(p).engineCooldowns.exa).toBeUndefined();
  });

  it('keeps the cooldown in memory and reports, instead of throwing, when the state cannot be written', () => {
    const dir = tempDir('modsearch-badstate-');
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'a plain file');
    // The parent of the state path is a file, so every mkdir/write fails.
    const p = path.join(blocker, 'nested', 'state.json');
    const state = emptyCooldownState();
    const persistErrors: unknown[] = [];
    const entry = recordQuotaCooldown(
      state,
      'exa',
      new Error('out of credits'),
      at('2026-08-07T00:00:00Z'),
      p,
      (persistError) => persistErrors.push(persistError),
    );
    expect(entry).not.toBeNull();
    expect(state.engineCooldowns.exa).toBeDefined();
    expect(persistErrors).toHaveLength(1);
  });

  // POSIX-only: Windows access control is ACL-based, so chmod 0o500 does not
  // make the directory unwritable there and the write goes through.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'clear survives an unwritable state dir: memory cleared, miss reported, no throw',
    () => {
      const dir = tempDir('modsearch-rostate-');
      const p = path.join(dir, 'state.json');
      recordQuotaCooldown(
        emptyCooldownState(),
        'exa',
        new Error('out of credits'),
        at('2026-08-07T00:00:00Z'),
        p,
      );
      const state = loadCooldownState(p);
      fs.chmodSync(dir, 0o500);
      try {
        const persistErrors: unknown[] = [];
        expect(() =>
          clearEngineCooldown(state, 'exa', p, (persistError) => persistErrors.push(persistError)),
        ).not.toThrow();
        expect(state.engineCooldowns.exa).toBeUndefined();
        expect(persistErrors).toHaveLength(1);
      } finally {
        fs.chmodSync(dir, 0o700);
      }
    },
  );

  it('state clear surfaces a delete that failed instead of pretending success', () => {
    const dir = tempDir('modsearch-cleardir-');
    const p = path.join(dir, 'state-dir');
    fs.mkdirSync(path.join(p, 'child'), { recursive: true });
    // The path is a non-empty directory: rmSync without recursive must throw,
    // and clearAllCooldowns must let it out so the CLI can exit non-zero.
    expect(() => clearAllCooldowns(p)).toThrow();
  });

  it('skips the write when nothing changed, so a quiet clear touches no file', () => {
    const p = statePath();
    clearEngineCooldown(emptyCooldownState(), 'exa', p);
    expect(fs.existsSync(p)).toBe(false);
  });
});
