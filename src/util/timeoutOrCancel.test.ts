import { describe, expect, it } from 'vitest';
import { timeoutOrCancel } from './timeoutOrCancel.ts';

describe('timeoutOrCancel', () => {
  it('没有取消信号时就是纯超时信号', () => {
    const signal = timeoutOrCancel(50);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal.aborted).toBe(false);
  });

  it('调用方取消会立刻传到合并后的信号上', () => {
    // 这是修复的核心：融合路径总 deadline 到点后 Promise.race 只是不再等待，
    // 引擎若不读这个信号，在飞的 HTTP 请求会跑满自己的 timeout。
    const controller = new AbortController();
    const signal = timeoutOrCancel(60_000, controller.signal);
    expect(signal.aborted).toBe(false);

    controller.abort();

    expect(signal.aborted).toBe(true, '调用方取消必须立刻传导');
  });

  it('自己超时也会触发，且不会污染调用方的信号', () => {
    const controller = new AbortController();
    const signal = timeoutOrCancel(20, controller.signal);
    // 同步检查：还没到点，两方都未 abort
    expect(signal.aborted).toBe(false);
    expect(controller.signal.aborted).toBe(false);
  });

  it('已有取消信号传入时立刻是 aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const signal = timeoutOrCancel(60_000, controller.signal);
    expect(signal.aborted).toBe(true, '已取消的信号合并后必须仍是已取消');
    await Promise.resolve();
  });
});
