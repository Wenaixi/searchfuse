import { describe, expect, it } from 'vitest';
import { aggregateDeadlineMs, aggregateMode, exposeOf } from './config.ts';

describe('aggregate mode resolution', () => {
  it('未配置 aggregate.mode 时默认串行', () => {
    // 旧配置（写于 mode 这个设置存在之前）走默认路径，默认就是串行。
    expect(aggregateMode({})).toBe('chain');
    expect(aggregateMode({ aggregate: {} })).toBe('chain');
  });

  it('显式 rrf 仍然生效', () => {
    // 融合能力完整保留：只要用户亲手写了 rrf，就必须真的按融合跑。
    expect(aggregateMode({ aggregate: { mode: 'rrf' } })).toBe('rrf');
  });

  it('honours an explicit chain request', () => {
    expect(aggregateMode({ aggregate: { mode: 'chain' } })).toBe('chain');
  });

  it('ignores an unrecognized mode rather than disabling everything', () => {
    // 手写错一个值不能静默变成另一种模式；看不懂的值的安全解读就是默认值。
    expect(aggregateMode({ aggregate: { mode: 'nonsense' as never } })).toBe('chain');
  });

  it('defaults the budget to 8 seconds', () => {
    expect(aggregateDeadlineMs({})).toBe(8_000);
    expect(aggregateDeadlineMs({ aggregate: {} })).toBe(8_000);
  });

  it('honours a configured budget and refuses nonsense values', () => {
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 3_000 } })).toBe(3_000);
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 0 } })).toBe(8_000);
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: -5 } })).toBe(8_000);
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 'soon' as never } })).toBe(8_000);
  });

  it('floors and clamps the budget to what a timer accepts', () => {
    // AbortSignal.timeout 只收 1..4294967295 的整数；原值返回会让
    // 8000.5 / 5e9 在 fanout 里抛与「配置写错」无关的 RangeError。
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 8_000.5 } })).toBe(8_000);
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 5e9 } })).toBe(4_294_967_295);
    expect(aggregateDeadlineMs({ aggregate: { deadlineMs: 0.5 } })).toBe(1);
  });
});

describe('exposeOf', () => {
  it('fuses by default and does not grow a tool unasked', () => {
    // A new engine must not add a tool to the model's tool list by existing.
    expect(exposeOf({})).toEqual({ aggregate: true, tool: false });
    expect(exposeOf({ enabled: true })).toEqual({ aggregate: true, tool: false });
  });

  it('reads an engine kept as a standalone tool only', () => {
    expect(exposeOf({ expose: { aggregate: false, tool: true } })).toEqual({
      aggregate: false,
      tool: true,
    });
  });

  it('reads an engine that does both', () => {
    // Both at once is the point of the matrix: the engine contributes to the
    // fused answer and can still be called by name.
    expect(exposeOf({ expose: { aggregate: true, tool: true } })).toEqual({
      aggregate: true,
      tool: true,
    });
  });

  it('ignores a malformed expose block instead of dropping the engine', () => {
    // A hand-edited config can put a string here. Treating that as "expose
    // nothing" would silently remove an engine from search.
    expect(exposeOf({ expose: 'yes' as never })).toEqual({ aggregate: true, tool: false });
    expect(exposeOf({ expose: [] as never })).toEqual({ aggregate: true, tool: false });
  });

  it('treats a non-boolean aggregate flag as the default', () => {
    expect(exposeOf({ expose: { aggregate: 'no' as never } })).toEqual({
      aggregate: true,
      tool: false,
    });
  });

  it('reads string booleans the way the rest of the config layer does', () => {
    // 同一配置层的 enabled / keylessFetch 以及 `config set expose.*` 都经过
    // coerceBoolean。若这里只认严格布尔，手写的 "aggregate": "false" 会被
    // 当成开启，行为与字面相反。
    expect(exposeOf({ expose: { aggregate: 'false' as never } })).toEqual({
      aggregate: false,
      tool: false,
    });
    expect(exposeOf({ expose: { tool: 'true' as never } })).toEqual({
      aggregate: true,
      tool: true,
    });
    // 大小写与空白不影响判定。
    expect(exposeOf({ expose: { aggregate: ' FALSE ' as never } })).toEqual({
      aggregate: false,
      tool: false,
    });
  });
});
