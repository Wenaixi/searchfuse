import { describe, expect, it } from 'vitest';
import { allEngines, enginesForRole } from './index.ts';

// 本文件守护引擎能力模型的基线：Task 2 只加能力位，不给任何引擎实现 fetch。
// 真要给某个引擎实现抓页时，必须同步更新这里的断言（而不是删掉它们）。
describe('引擎能力模型基线', () => {
  it('目前没有任何引擎声明 fetch 能力', () => {
    expect(enginesForRole('fetch')).toEqual([]);
  });

  it('每个引擎目前只承担 search 角色', () => {
    for (const engine of allEngines()) {
      expect(engine.roles).toEqual(['search']);
    }
  });

  it('每个引擎目前都没有 fetch 实现', () => {
    for (const engine of allEngines()) {
      expect(engine.fetch).toBeUndefined();
    }
  });
});
