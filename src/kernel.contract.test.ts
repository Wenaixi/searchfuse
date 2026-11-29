// kernel 的入口契约。
//
// kernel 是四种形态（CLI / dsh / Claude Code / omp）共用的子进程入口。
// 抓页与 X 搜索移除后，这份契约的**重心从「接受什么」变成「必须拒绝
// 什么」**：一个已被删掉的能力，如果参数还能被静默吃掉，调用方就会以为
// 它生效了，而行为早已按默认走。所以下面每一条既测「现存参数可用」，
// 也测「已删参数被明确拒绝」。
//
// 判定方式：跑真实的 `dist/kernel.js` 子进程，只看**退出码**与措辞。
// 0 = 有结果，1 = 引擎失败（说明参数已通过），2 = 参数错误。
// 刻意用一个必然被引擎拒绝的私网地址，这样断言不依赖外网、不花额度。

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kernel = path.join(root, 'dist', 'kernel.js');

/** 跑一次 kernel，返回退出码、合并后的输出与墙钟耗时。 */
function runKernel(args: string[]): { code: number | null; output: string; ms: number } {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [kernel, ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: { ...process.env, MODSEARCH_NESTED: '' },
  });
  return {
    code: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    ms: Date.now() - startedAt,
  };
}

describe('kernel 的入口契约', () => {
  // Windows 上起一次真实 Node 子进程要 1-3 秒，默认 5 秒超时会在冷启动时
  // 假红。这里的断言都只看退出码，等得起。
  const SPAWN_TIMEOUT = 30_000;

  it('构建产物存在，否则整组断言都失去意义', () => {
    expect(fs.existsSync(kernel)).toBe(true);
  });

  it('两个参数全缺时退 2，并只点名 --query', () => {
    const { code, output } = runKernel([]);
    expect(code).toBe(2);
    // `--url` 已随抓页移除，提示里不该再出现它，否则调用方会以为还有那条路。
    expect(output).toMatch(/--query|-q/);
    expect(output).not.toMatch(/--url/);
  }, SPAWN_TIMEOUT);

  // 下面四条是本次收窄的**正向守护**：已删的能力必须被明确拒绝，而不是
  // 被静默吃掉。缺了它们，有人把 `--url` 悄悄加回来时全套测试仍是绿的。
  it('--url 被明确拒绝，退 2 并说明抓页已移除', () => {
    const { code, output } = runKernel(['--url', 'http://127.0.0.1:9/nope', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/--url is no longer supported/);
    expect(output).toMatch(/page fetch was removed/);
  }, 30_000);

  it('-u 同样被拒绝，与 --url 判据一致', () => {
    const { code, output } = runKernel(['-u', 'http://127.0.0.1:9/nope', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/-u is no longer supported/);
  }, 30_000);

  it('--source 与 -s 被明确拒绝，不再静默忽略', () => {
    // 这条替换掉早先那条「两种写法结论相同」的假绿：两侧都被忽略时，
    // `short.code === long.code` 恒成立，等于什么都没守护。
    for (const flag of ['--source', '-s']) {
      const { code, output } = runKernel(['-q', 'x', flag, 'web', '--timeout', '3000']);
      expect(code).toBe(2);
      expect(output).toMatch(/is no longer supported/);
      expect(output).toMatch(/X search was removed/);
    }
  }, 30_000);

  it('--url 与 -q 同时给时也被拒绝，不会退化成一次正常搜索', () => {
    // 早先这条期望退 1（走抓页再被私网拦下）。现在正确行为是退 2：
    // 参数阶段就该拒绝，绝不能拿 `-q` 悄悄去搜并退出 0。
    const { code, output } = runKernel([
      '--url',
      'http://127.0.0.1:9/nope',
      '-q',
      'anything',
      '--timeout',
      '3000',
    ]);
    expect(code).toBe(2);
    expect(output).toMatch(/--url is no longer supported/);
  }, 30_000);

  it('只给 -q 就放行，不被入口拦下', () => {
    // 不走真实搜索：那会花掉引擎额度、还受缓存影响。这里只用一只
    // 不存在的引擎，让入口先放行、再由引擎层立刻报错。
    //
    // 早先只断言「不是 2」，但坏行为是**退 0 并真的去搜**，它满足「不是 2」。
    // 现在同时钉住「不是 0」与措辞，否则这条测试对 `-e` 被忽略那个缺陷
    // 毫无守护力。
    const { code, output } = runKernel(['-q', 'x', '-e', '__no-such-engine__']);
    expect(code).toBe(1);
    expect(output).toMatch(/Unknown engine/);
  }, 30_000);

  it('短选项 -e 会被解析，无效引擎当场报错而不是静默去搜', () => {
    // 这一条守的是 takeOption 的别名表：早先 kernel 只把 `--engine` 传进去，
    // `-e` 被整个跳过 —— `engine` 变成 undefined，于是回退成一次全引擎融合，
    // 退出码 0、真的花掉几十秒额度。断言必须同时钉住「该报错」的措辞、
    // 「不该退 0」，以及「没有真的去搜」。
    //
    // 光有措辞断言不够：构造一个「stderr 里塞一句 Unknown engine、然后照样
    // 回退去搜」的实现，前面两条断言都会满足。区分「报了错就停」与「报了错
    // 还在搜」的可靠判据是墙钟耗时 —— 前者只走解析，1-2 秒；真去搜要 6 秒以上。
    const { code, output, ms } = runKernel(['-q', 'x', '-e', '__no-such-engine__']);
    expect(code).not.toBe(0);
    expect(output).toMatch(/Unknown engine/);
    expect(output).toMatch(/__no-such-engine__/);
    expect(ms).toBeLessThan(6000);
  }, 30_000);

  it('选项缺值时不当成「值是一个选项」，也不静默去搜', () => {
    // `--engine -q x` 里的 `-q` 是选项、不是引擎名。早先的判断只拦 `--`
    // 开头的词，`-q` 会被当成引擎名 → 报错；而更早的版本干脆整个跳过。
    // 这里钉住「缺值要被识别出来」，不是把下一个选项吞成值。
    const { output } = runKernel(['-q', 'x', '-e', '--timeout', '3000']);
    // 要么明确报缺值，要么报未知引擎 —— 但绝不能把 `--timeout` 当引擎名。
    expect(output).not.toMatch(/engine: *--timeout/);
    expect(output).not.toMatch(/--timeout: *Unknown engine/);
  }, 30_000);

  it('非正的数值参数仍然退 2', () => {
    const { code } = runKernel(['-q', 'x', '--timeout', '0']);
    expect(code).toBe(2);
  }, SPAWN_TIMEOUT);
});
