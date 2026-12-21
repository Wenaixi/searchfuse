// 读-改-写的交错只能靠替换 fs 模块精确制造：ESM 的 Node 内置命名空间不可写，
// vi.spyOn(fs, 'readFileSync') 会直接报「Cannot redefine property」。
//
// 场景：A 读到旧盘面 → B 写盘 → A 把自己的快照 rename 回去，B 的记录就没了。
// updateStateOnDisk 的修法是写盘前再读一次并重放本次变更。这里的钩子把
// 「B 的写入」精确插在第二次读之前，于是只有带重读的实现才能保住它。
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** 每次 readFileSync 之前触发；默认什么都不做。 */
const hooks = vi.hoisted(() => ({
  beforeRead: undefined as ((file: string, count: number) => void) | undefined,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  let reads = 0;
  return {
    ...actual,
    readFileSync: ((file: unknown, ...rest: unknown[]) => {
      reads += 1;
      hooks.beforeRead?.(String(file), reads);
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof actual.readFileSync,
  };
});

import * as fs from 'fs';
import {
  emptyCooldownState,
  loadCooldownState,
  recordQuotaCooldown,
} from './cooldown.ts';
import { cleanupTempDirs, tempDir } from './testing/helpers.ts';

afterEach(() => {
  hooks.beforeRead = undefined;
  cleanupTempDirs();
});

describe('冷却状态的并发写入', () => {
  it('keeps a record another process writes between our read and our write', () => {
    const statePath = path.join(tempDir('modsearch-race-'), 'state.json');
    const other = {
      until: '2027-01-01T00:00:00.000Z',
      reason: 'spent',
      observedAt: '2026-08-06T00:01:00.000Z',
    };
    // 只在本次 record 期间计数：之后的读取（断言用的 load）不该触发注入。
    let armed = false;
    let readsWhileArmed = 0;
    hooks.beforeRead = (file) => {
      if (!armed) return;
      readsWhileArmed += 1;
      // 第二次读 = 修复版在写盘前的重读：此刻让「另一个进程」落盘。
      if (readsWhileArmed === 2 && file === statePath) {
        fs.writeFileSync(statePath, JSON.stringify({ engineCooldowns: { tavily: other } }));
      }
    };
    armed = true;
    try {
      recordQuotaCooldown(
        emptyCooldownState(),
        'exa',
        new Error('out of credits'),
        new Date('2026-08-06T00:02:00Z'),
        statePath,
      );
    } finally {
      armed = false;
    }
    const disk = loadCooldownState(statePath).engineCooldowns;
    // 并发写入的那条必须还在，本次记录也不能丢。
    expect(disk.tavily?.until).toBe(other.until);
    expect(disk.exa).toBeDefined();
  });
});
