import { afterAll, describe, expect, it } from 'vitest';
import { BARE_ENV as BARE, cleanupTempDirs, envWithBinaries } from './testing/helpers.ts';
import type { ModsearchConfig } from './config.ts';
import { planRole, planRun } from './router.ts';

const WITH_AGY = envWithBinaries('agy');

afterAll(cleanupTempDirs);

const names = (engines: Array<{ name: string }>) => engines.map((engine) => engine.name);

function config(overrides: ModsearchConfig = {}): ModsearchConfig {
  return overrides;
}

describe('engine chains per role', () => {
  it('leads the default chain with keyless firecrawl and appends tavily when keyed', () => {
    const withKey = config({ engines: { tavily: { apiKey: 'k' } } });
    const chain = names(planRole('search', withKey, undefined, WITH_AGY).chain);
    expect(chain).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'tavily',
    ]);
    // agy 的二进制就在 PATH 上，但它默认关闭（OFF_UNLESS_ENABLED），自动链里
    // 不该有它。它的顺序只在 -e 点名时被测（见「honors the engine chosen…」）。
    expect(chain).not.toContain('antigravity-cli');
  });

  it('adds exa to the search chain after tavily when an exa key exists', () => {
    const withKeys = config({ engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' } } });
    expect(names(planRole('search', withKeys, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'tavily',
      'exa',
    ]);
  });  it('keeps firecrawl at the front of the search chain when keyed', () => {    const keyed = config({
      engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' }, firecrawl: { apiKey: 'f' } },
    });
    expect(names(planRole('search', keyed, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'tavily',
      'exa',
    ]);
  });

  it('searches through the keyless engines on a bare machine', () => {
    // Zero config, nothing installed: search still works, because the four
    // engines in the default chain all accept unauthenticated calls --
    // firecrawl (keyless free tier), keenable and anysearch (free web indexes
    // with anonymous quotas), youcom (shared-IP quota) -- each backing up the
    // one before.
    expect(names(planRole('search', config(), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
    ]);
  });

  it('leaves a disabled ready engine out of the automatic chain', () => {
    const disabled = config({ engines: { firecrawl: { enabled: false } } });
    expect(names(planRole('search', disabled, undefined, WITH_AGY).chain)).toEqual([
      'keenable',
      'anysearch',
      'youcom',
    ]);
  });

  it('leaves a tool-only engine (expose.aggregate false) out of the automatic chain', () => {
    // 默认聚合模式是 chain，而文档承诺 web_search 会跳过 expose.aggregate:
    // false 的引擎。融合路径一直在做这个过滤，链式路径曾经漏掉它。
    const toolOnly = config({
      engines: { firecrawl: { expose: { aggregate: false, tool: true } } },
    });
    expect(names(planRole('search', toolOnly, undefined, WITH_AGY).chain)).toEqual([
      'keenable',
      'anysearch',
      'youcom',
    ]);
  });

  it('still uses a tool-only engine when it is named explicitly', () => {
    // 点名使用是另一回事：config.engine 是明确的偏好，-e 是硬指定，
    // 两者都不该被 expose.aggregate 拦住。
    const pinned = config({
      engine: 'tavily',
      engines: { tavily: { apiKey: 't', expose: { aggregate: false } } },
    });
    expect(names(planRole('search', pinned, undefined, WITH_AGY).chain)[0]).toBe('tavily');
    const forced = config({ engines: { tavily: { apiKey: 't', expose: { aggregate: false } } } });
    expect(names(planRole('search', forced, 'tavily', WITH_AGY).chain)).toEqual(['tavily']);
  });

  it('follows the user order for search, keeping unlisted engines behind it', () => {
    // 拖动排序改变的是「先试谁」，而不是「谁参与」：把 tavily 拖到最前，
    // 只应移动它一个，其余引擎仍按原顺序留在链里。这台机器上没有 tavily
    // 密钥，所以用 youcom 演示同一件事。
    const ordered = config({ aggregate: { engineOrder: ['youcom'] } });
    expect(names(planRole('search', ordered, undefined, WITH_AGY).chain)).toEqual([
      'youcom',
      'firecrawl',
      'keenable',
      'anysearch',
    ]);
  });

  it('orders only the engines the user named, then falls back to the base order', () => {
    const ordered = config({ aggregate: { engineOrder: ['youcom', 'anysearch'] } });
    expect(names(planRole('search', ordered, undefined, WITH_AGY).chain)).toEqual([
      'youcom',
      'anysearch',
      'firecrawl',
      'keenable',
    ]);
  });

  it('ignores engine names in the order that are not in the chain', () => {
    // 拼错一个名字不该把整份顺序打乱，只该让那条规则落空。
    const ordered = config({ aggregate: { engineOrder: ['exa', 'nosuch'] } });
    expect(names(planRole('search', ordered, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
    ]);
  });

  it('does not treat comma-only API key settings as configured keys', () => {
    // Every engine that has no key to check is switched off here, so an empty
    // chain means the comma-only keys were correctly read as no keys at all.
    const commaOnly = config({
      engines: {
        firecrawl: { enabled: false },
        keenable: { enabled: false },
        anysearch: { enabled: false },
        youcom: { enabled: false },
        tavily: { apiKey: ', ,' },
        exa: { apiKey: ',,' },
      },
    });
    expect(planRole('search', commaOnly, undefined, BARE).chain).toEqual([]);
  });

  it('forces exactly the --engine given, with no other engine', () => {
    // -e 是硬指定：不静默换到别家引擎的额度上。无效的引擎名直接抛错——
    // 原来这里期望「空链 + note，由 search.ts 变成响亮的错误」，但 search.ts
    // 从没做那一步，空链在上层被当成「没有候选」退回自动链，实测
    // `-e nonsense` 会返回 6 台引擎的真实结果。所以判据落在抛错上。
    expect(() => planRole('search', config(), 'nonsense', BARE)).toThrow(/Unknown engine/);
    // 引擎名是用户输入：普通拼写错误原样显示，密钥形状的值必须脱敏。
    const secret = 'sk-live-SECRET12345678';
    expect(() => planRole('search', config(), secret, BARE)).toThrow(/Unknown engine/);
    let forced = '';
    try {
      planRole('search', config(), secret, BARE);
    } catch (error) {
      forced = (error as Error).message;
    }
    expect(forced).not.toContain(secret);
    // 配置文件里钉住的同一类值走另一条出口，同样不能回显。
    // chosenEngine 会先规范化成小写，所以按小写比较才真的覆盖这条出口。
    const fromFile = planRole('search', config({ engine: secret }), undefined, BARE);
    const note = fromFile.notes.join('\n');
    expect(note).toContain('Unknown engine');
    expect(note.toLowerCase()).not.toContain(secret.toLowerCase());
    // A search force does not fall through to the other search engine.
    expect(names(planRole('search', config({}), 'tavily', WITH_AGY).chain)).toEqual(['tavily']);
    // No note when nothing is forced.
    expect(planRole('search', config(), undefined, BARE).notes).toEqual([]);
  });

  it('honors the engine chosen in the config file', () => {
    const pinned = config({ engine: 'tavily', engines: { tavily: { apiKey: 'k' } } });
    expect(names(planRole('search', pinned, undefined, WITH_AGY).chain)[0]).toBe('tavily');
    // --engine still wins over the file, and wins alone
    expect(names(planRole('search', pinned, 'antigravity-cli', WITH_AGY).chain)).toEqual([
      'antigravity-cli',
    ]);
  });

  it('ignores a disabled configured preference and explains why', () => {
    const pinned = config({
      engine: 'tavily',
      engines: { tavily: { apiKey: 'k', enabled: false } },
    });
    const planned = planRole('search', pinned, undefined, WITH_AGY);
    expect(names(planned.chain)).not.toContain('tavily');
    expect(planned.notes.join(' ')).toMatch(/tavily.*disabled/i);
    // 警告文案会直接展示给用户与模型，产品名必须是 searchfuse。
    expect(planned.notes.join(' ')).toMatch(/searchfuse skipped it/);
    expect(planned.notes.join(' ')).not.toMatch(/modsearch/);
  });
});


describe('cooldown reorders the chain without changing the base order', () => {
  const now = new Date('2026-08-06T00:00:00.000Z');
  const keyed = config({
    engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' }, firecrawl: { apiKey: 'f' } },
  });

  /** A cooldown view where each named engine is cooling until the given time. */
  function cooling(engines: Record<string, string>) {
    const engineCooldowns = Object.fromEntries(
      Object.entries(engines).map(([engine, until]) => [
        engine,
        { until, reason: `${engine} spent`, observedAt: '2026-01-01T00:00:00.000Z' },
      ]),
    );
    return { state: { engineCooldowns }, now };
  }

  const FUTURE = '2999-01-01T00:00:00.000Z';
  const PAST = '2000-01-01T00:00:00.000Z';

  it('moves a cooling engine to the back and notes it, keeping the rest in order', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      undefined,
      WITH_AGY,
      cooling({ tavily: FUTURE }),
    );
    expect(names(chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'exa',
      'tavily',
    ]);
    expect(notes.join(' ')).toMatch(/tavily engine is cooling until 2999/);
  });

  it('keeps an engine in place while one key is healthy and demotes it when every key cools', () => {
    const multiKey = config({
      engines: {
        tavily: { apiKey: 'first,second' },
        exa: { apiKey: 'exa-key' },
        firecrawl: { apiKey: 'fc-key' },
      },
    });
    const partlyCooling = cooling({ 'tavily::key:0': FUTURE });
    expect(names(planRole('search', multiKey, undefined, WITH_AGY, partlyCooling).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'tavily',
      'exa',
    ]);

    const fullyCooling = cooling({ 'tavily::key:0': FUTURE, 'tavily::key:1': FUTURE });
    const { chain, notes } = planRole('search', multiKey, undefined, WITH_AGY, fullyCooling);
    expect(names(chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'exa',
      'tavily',
    ]);
    expect(notes.join(' ')).toMatch(/tavily engine is cooling/);
  });

  it('keeps every cooling engine in the chain and preserves the base order', () => {
    const cd = cooling({
      tavily: FUTURE,
      exa: FUTURE,
      firecrawl: FUTURE,
      keenable: FUTURE,
      youcom: FUTURE,
    });
    const { chain } = planRole('search', keyed, undefined, WITH_AGY, cd);
    // All cooling means the base order is unchanged, and nothing is dropped.
    // anysearch 不在冷却表里（它是免 key 匿名档，无配额可耗尽），所以它
    // 留在链首，其余冷却引擎按基础顺序跟在后面。
    expect(names(chain)).toEqual([
      'anysearch',
      'firecrawl',
      'keenable',
      'youcom',
      'tavily',
      'exa',
    ]);
  });

  it('ignores cooldown entirely under a forced --engine', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      'tavily',
      WITH_AGY,
      cooling({ tavily: FUTURE }),
    );
    expect(names(chain)).toEqual(['tavily']);
    expect(notes).toEqual([]);
  });

  it('does not demote an engine whose cooldown has already expired', () => {
    const { chain, notes } = planRole(
      'search',
      keyed,
      undefined,
      WITH_AGY,
      cooling({ tavily: PAST }),
    );
    expect(names(chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'tavily',
      'exa',
    ]);
    expect(notes).toEqual([]);
  });
});
