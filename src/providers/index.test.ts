import { describe, expect, it } from 'vitest';
import { allEngines, enginesForRole, findEngine, listEngines, listSearchEngines } from './index.ts';

// 本文件守护引擎能力模型的基线：能力声明与实现必须一致。
// Task 3 落地了 native；Task 4 给 firecrawl/keenable 补了抓页。
// 后续每给一个引擎补抓页能力，名单会自然增长，所以这里守的是「对称性」，
// 而不是把具体引擎名钉死——钉死了每加一个引擎就要改一次断言。
describe('引擎能力模型基线', () => {
  it('声明 fetch 角色的引擎都真的实现了 fetch，反之亦然', () => {
    for (const engine of allEngines()) {
      const declaresFetch = engine.roles.includes('fetch');
      const hasFetch = engine.fetch !== undefined;
      expect(declaresFetch, `${engine.name} 的 roles 与 fetch 实现不一致`).toBe(hasFetch);
    }
  });

  it('声明 fetch 角色的引擎都给出 fetchRequirement', () => {
    for (const engine of enginesForRole('fetch')) {
      expect(engine.fetchRequirement, `${engine.name} 缺少 fetchRequirement`).toBeTypeOf('string');
    }
  });

  it('native 只承担 fetch 角色，不参与搜索', () => {
    const native = allEngines().find((engine) => engine.name === 'native');
    expect(native, 'native 没有注册进 ENGINES 表').toBeDefined();
    expect(native?.roles).toEqual(['fetch']);
    expect(native?.fetch).toBeTypeOf('function');
    expect(native?.execute).toBeUndefined();
    expect(native?.buildInvocation).toBeUndefined();
  });

  it('native 出现在抓页引擎里', () => {
    expect(enginesForRole('fetch').map((engine) => engine.name)).toContain('native');
  });

  it('listSearchEngines 只列能搜索的引擎，面向用户的清单用它', () => {
    // 它必须与角色过滤同源，不能是另一份手写清单。
    expect(listSearchEngines()).toEqual(enginesForRole('search').map((engine) => engine.name));
    expect(listSearchEngines()).toContain('anysearch');
    expect(listSearchEngines()).not.toContain('native');
    // 全表确实多出 native：这条差异是 -e 帮助过去误导用户的来源。
    expect(listEngines()).toContain('native');
    for (const name of listSearchEngines()) {
      expect(findEngine(name)?.roles).toContain('search');
    }
  });
});
