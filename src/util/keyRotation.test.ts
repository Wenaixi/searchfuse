import { describe, expect, it } from 'vitest';
import { keyRunsFor } from './keyRotation.ts';

describe('keyRunsFor', () => {
  it('未配置 key 时只返回一条无 key 的运行，且不受冷却判定影响', () => {
    expect(keyRunsFor([], () => false)).toEqual([{ apiKey: undefined, keyIndex: undefined }]);
    // 即便判定函数恒为 true，无 key 的运行也不能被过滤掉。
    expect(keyRunsFor([], () => true)).toEqual([{ apiKey: undefined, keyIndex: undefined }]);
  });

  it('单把 key 时返回一条对应运行', () => {
    expect(keyRunsFor(['k0'], () => false)).toEqual([{ apiKey: 'k0', keyIndex: 0 }]);
    expect(keyRunsFor(['k0'], () => true)).toEqual([{ apiKey: 'k0', keyIndex: 0 }]);
  });

  it('三把 key 全部未冷却时保持原始顺序', () => {
    expect(keyRunsFor(['k0', 'k1', 'k2'], () => false)).toEqual([
      { apiKey: 'k0', keyIndex: 0 },
      { apiKey: 'k1', keyIndex: 1 },
      { apiKey: 'k2', keyIndex: 2 },
    ]);
  });

  it('三把 key 中间那把冷却时排到最后，两组内部顺序不变', () => {
    expect(keyRunsFor(['k0', 'k1', 'k2'], (i) => i === 1)).toEqual([
      { apiKey: 'k0', keyIndex: 0 },
      { apiKey: 'k2', keyIndex: 2 },
      { apiKey: 'k1', keyIndex: 1 },
    ]);
  });

  it('全部冷却时仍保持原始顺序', () => {
    expect(keyRunsFor(['k0', 'k1', 'k2'], () => true)).toEqual([
      { apiKey: 'k0', keyIndex: 0 },
      { apiKey: 'k1', keyIndex: 1 },
      { apiKey: 'k2', keyIndex: 2 },
    ]);
  });
});
