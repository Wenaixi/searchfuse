// omp 扩展加载共享模块失败时的报错形态。
//
// 为什么这条必须先有：`omp/extension.ts` 的 `loadServeLink` 是唯一的动态加载点。
// 早先它直接 `import(...)`，拒绝会一路穿透到宿主的工具层，用户看到的是一句
// `ERR_MODULE_NOT_FOUND`——只说找不到某个文件，说不出「重新构建」这个修法。
// 从源码安装的包里没有 `dist/`，这正是最常见的失败原因。
//
// 这里不渲染扩展、也不造假 dist：`KERNEL_PATH` 未渲染时就是那个
// `__SEARCHFUSE_KERNEL_PATH__` 占位符，它推出的是真实不存在的文件路径，
// 与「dist 缺产物」是同一种失败。测试直接驱动生产的工具 execute（不抄副本），
// 所以实现回退成裸 import 时它会变红。
import { describe, expect, it } from 'vitest';

/** 注册扩展并取回它注册的那个工具的 execute。 */
async function loadExecute(): Promise<Function> {
  const { default: searchfuse } = await import('../omp/extension.ts');
  const schema = { describe: () => schema };
  let execute: Function | undefined;
  (searchfuse as (pi: unknown) => void)({
    zod: { object: () => schema, string: () => ({ describe: () => schema }) },
    registerTool: (tool: { execute: Function }) => {
      execute = tool.execute;
    },
  });
  expect(execute, '扩展没有注册工具').toBeTypeOf('function');
  return execute as Function;
}

/** 跑一次搜索并把抛出的错误抓回来（断言错误形态，不是断言成功）。 */
async function errorOf(execute: Function, query: string): Promise<unknown> {
  return await execute('call', { query }, undefined).catch((caught: unknown) => caught);
}

describe('omp 的共享模块加载失败', () => {
  it('抛出点名构建产物缺失的错误，而不是裸的模块加载错误', async () => {
    const execute = await loadExecute();
    // 加载失败先于任何网络/进程动作发生，所以不必桩化 fetch 与 spawn。
    const error = await errorOf(execute, 'anything');
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('searchfuse serve link unavailable (build is missing)');
    // 原始原因要保留：光说「缺失」而不指出是哪个路径，仍然不够可行动。
    expect((error as Error).message).toMatch(/__SEARCHFUSE_KERNEL_PATH__|serve-link/);
  });

  it('失败不留下永久拒绝的缓存：下一次调用重新尝试加载，并给出同样的可行动报错', async () => {
    // 语义选择是「失败即清空缓存」（见 omp/extension.ts 的 loadServeLink 注释）：
    // 补跑一次构建后下一次调用就能成功，不必重启 omp。而若缓存了一个永远拒绝
    // 的 Promise，之后每次调用都只是重复同一个旧错误，修复了产物也恢复不了。
    const execute = await loadExecute();
    const first = await errorOf(execute, 'a');
    const second = await errorOf(execute, 'b');
    for (const error of [first, second]) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('build is missing');
    }
    // 两次是各自重新加载失败，而不是同一份缓存 Promise 的同一个错误对象。
    expect(first).not.toBe(second);
  });
});
