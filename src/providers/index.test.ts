import { describe, expect, it } from 'vitest';
import { allEngines, enginesForRole } from './index.ts';

// 本文件守护引擎能力模型的基线。Task 2 只加能力位；Task 3 落地了第一个
// 抓页引擎 native。后续每给一个引擎补抓页能力，都要在这里同步更新名单，
// 而不是放宽成「随便什么都行」——那等于把门禁删了。
describe('引擎能力模型基线', () => {
  it('目前只有 native 声明 fetch 能力', () => {
    expect(enginesForRole('fetch').map((engine) => engine.name)).toEqual(['native']);
  });

  it('除 native 外的引擎只承担 search 角色', () => {
    for (const engine of allEngines()) {
      if (engine.name === 'native') {
        expect(engine.roles).toEqual(['fetch']);
        continue;
      }
      expect(engine.roles).toEqual(['search']);
    }
  });

  it('只有 native 提供 fetch 实现', () => {
    for (const engine of allEngines()) {
      if (engine.name === 'native') {
        expect(engine.fetch).toBeTypeOf('function');
        continue;
      }
      expect(engine.fetch).toBeUndefined();
    }
  });

  it('native 不参与搜索，也不在搜索偏好链里', () => {
    const native = allEngines().find((engine) => engine.name === 'native');
    expect(native?.roles).toEqual(['fetch']);
    expect(native?.execute).toBeUndefined();
  });
});
