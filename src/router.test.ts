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
  it('leads search with keyless firecrawl, then agy, then tavily when keyed', () => {
    const withKey = config({ engines: { tavily: { apiKey: 'k' } } });
    expect(names(planRole('search', withKey, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      // 随包 SearXNG 默认开启，因此排在无密钥引擎之后参与融合。
      'searxng',
      'tavily',
    ]);
  });

  it('adds exa to the search chain after tavily when an exa key exists', () => {
    const withKeys = config({ engines: { tavily: { apiKey: 't' }, exa: { apiKey: 'e' } } });
    expect(names(planRole('search', withKeys, undefined, WITH_AGY).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'searxng',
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
      'searxng',
      'tavily',
      'exa',
    ]);
  });

  it('searches through the keyless engines on a bare machine', () => {
    // Zero config, nothing installed: search still works, because every engine
    // here accepts unauthenticated calls — three free-tier web indexes plus
    // three public API indexes (Hacker News, Stack Overflow, arXiv), each
    // backing up the one before.
    expect(names(planRole('search', config(), undefined, BARE).chain)).toEqual([
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'searxng',
    ]);
  });

  it('leaves a disabled ready engine out of the automatic chain', () => {
    const disabled = config({ engines: { firecrawl: { enabled: false } } });
    expect(names(planRole('search', disabled, undefined, WITH_AGY).chain)).toEqual([
      'keenable',
      'anysearch',
      'youcom',
      'searxng',
    ]);
  });

  it('follows the user order for search, keeping unlisted engines behind it', () => {
    // 拖动排序改变的是「先试谁」，而不是「谁参与」：把 tavily 拖到最前，
    // 只应移动它一个，其余引擎仍按原顺序留在链里。这台机器上没有 tavily
    // 密钥，所以用 searxng 演示同一件事。
    const ordered = config({ aggregate: { engineOrder: ['searxng'] } });
    expect(names(planRole('search', ordered, undefined, WITH_AGY).chain)).toEqual([
      'searxng',
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
    ]);
  });

  it('orders only the engines the user named, then falls back to the base order', () => {
    const ordered = config({ aggregate: { engineOrder: ['youcom', 'searxng'] } });
    expect(names(planRole('search', ordered, undefined, WITH_AGY).chain)).toEqual([
      'youcom',
      'searxng',
      'firecrawl',
      'keenable',
      'anysearch',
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
      'searxng',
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
        // 随包 SearXNG 默认开启，这条用例要的是「空链」，所以一并关掉。
        searxng: { enabled: false },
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
      'searxng',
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
      'searxng',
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
      'searxng',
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
      // searxng 不在冷却表里（随包实例没有配额可耗尽），因此与 anysearch
      // 一起留在非冷却组，排在所有冷却引擎之前。
      'searxng',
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
      'searxng',
      'tavily',
      'exa',
    ]);
    expect(notes).toEqual([]);
  });
});
