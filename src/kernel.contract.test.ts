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

import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { IS_WINDOWS, listenOnSafePort, SPAWNS_FAKE_CLI } from './testing/helpers.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const kernel = path.join(root, 'dist', 'kernel.js');

/** 跑一次 kernel，返回退出码、合并后的输出与墙钟耗时。 */
function runKernel(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { code: number | null; output: string; ms: number } {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [kernel, ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: { ...env, MODSEARCH_NESTED: '' },
  });
  return {
    code: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    ms: Date.now() - startedAt,
  };
}

/** 轮询直到进程消失（ESRCH），或超时。 */
async function processGone(pid: number, timeoutMs: number): Promise<boolean> {
  const alive = (): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      // EPERM 表示进程还在，只是不归我们管。
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!alive()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !alive();
}

/**
 * 一个本地「Tavily」端点，回答一大批带长摘要的结果。
 *
 * kernel 要真的跑一次搜索才可能有大输出，而联网、花额度都不该出现在测试
 * 里。tavily 是进程内 HTTP 引擎，把 baseURL 指向这里即可；不需要平台相关的
 * 假引擎可执行文件。
 */
async function startBulkTavily(
  count: number,
): Promise<{ base: string; close: () => Promise<void> }> {
  const results = Array.from({ length: count }, (_, index) => ({
    title: `Result ${index}`,
    url: `https://example.com/${index}`,
    content: `${index}:${'x'.repeat(2048)}`,
  }));
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ answer: 'bulk', results }));
    });
  });
  const port = await listenOnSafePort(server);
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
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
  it('--url 被明确拒绝，退 2 并说明 CLI 不抓页', () => {
    const { code, output } = runKernel(['--url', 'http://127.0.0.1:9/nope', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/--url is no longer supported/);
    expect(output).toMatch(/does not fetch pages/);
    expect(output).toMatch(/web_fetch/);
  }, 30_000);

  it('-u 同样被拒绝，与 --url 判据一致', () => {
    const { code, output } = runKernel(['-u', 'http://127.0.0.1:9/nope', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/-u is no longer supported/);
  }, 30_000);

  it('--allow-private-network 被拒绝，并指向配置项', () => {
    // 该选项随抓页收窄移出 CLI，但能力本身回来了，现在是配置项
    // allowPrivateNetwork。报错必须指向它，不能再说「防护已移除」。
    const { code, output } = runKernel(['-q', 'x', '--allow-private-network', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/--allow-private-network is no longer supported/);
    expect(output).toMatch(/allowPrivateNetwork config setting/);
  }, 30_000);

  it('等号形式把以破折号开头的词当作查询值', () => {
    // `-q=--url` 是文档承诺的转义写法：--url 在这里是查询内容，不是
    // 已移除的选项。用不存在的引擎让入口先放行、再由引擎层报错，
    // 避免真实搜索。
    const { code, output } = runKernel(['-q=--url', '-e', '__no-such-engine__']);
    expect(code).toBe(1);
    expect(output).toMatch(/Unknown engine/);
    expect(output).not.toMatch(/--url is no longer supported/);
  }, 30_000);

  it('-q --url 的裁定与 takeOption 一致：按选项拒绝，并提示 -q=--url', () => {
    // 早先 rejectRemovedOptions 只看上一个词就把 --url 当值跳过，而
    // takeOption 因它形似选项判成缺值，最后报「没给查询」——同一 argv
    // 两处裁定相反，文档承诺的转义写法也不可用。现在两处同判：它是选项。
    const { code, output } = runKernel(['-q', '--url', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/--url is no longer supported/);
    expect(output).toMatch(/-q=--url/);
    expect(output).not.toMatch(/nothing to do/);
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

  it('选项缺值时退 2 并报 requires a value，不静默去搜', () => {
    // `-e --timeout 3000` 里的 `--timeout` 是选项、不是引擎名。
    // 早先 takeOption 对「选项在但下一词是选项」返回 undefined，与「选项不存在」
    // 同形：main 回退自动链并真的搜了一轮，而旧断言只有两条否定正则，全都命中不了。
    // 现在必须退 2、点名缺值的选项、没有结果 JSON，且墙钟耗时只够解析
    // （真去搜要 6 秒以上）。
    const { code, output, ms } = runKernel(['-q', 'x', '-e', '--timeout', '3000']);
    expect(code).toBe(2);
    expect(output).toMatch(/requires a value/);
    expect(output).toMatch(/-e/);
    expect(output).not.toMatch(/"results"/);
    expect(ms).toBeLessThan(6000);
  }, 30_000);

  it('非正的数值参数仍然退 2', () => {
    const { code } = runKernel(['-q', 'x', '--timeout', '0']);
    expect(code).toBe(2);
  }, SPAWN_TIMEOUT);

  it('小数与超过计时器上限的数值参数退 2，而不是在深处抛 RangeError', () => {
    // AbortSignal.timeout 只收整数且不超过 4294967295。只判「有限正数」时，
    // 1.5 与 5e9 会被放行，然后在 AbortSignal.timeout 里抛 RangeError，
    // 最终被调用方当成一次引擎失败（退出码 1）而不是参数错误。
    for (const bad of ['1.5', '5000000000']) {
      const { code, output } = runKernel(['-q', 'x', '--timeout', bad]);
      expect(code, `--timeout ${bad} 应当是参数错误`).toBe(2);
      expect(output).toMatch(/positive integer/);
    }
  }, SPAWN_TIMEOUT);

  it('从改名前的旧目录读配置：只放 .modsearch/config.json 也能真的搜到', async () => {
    // CLI 入口会迁移旧目录，但 kernel 才是三端真正跑搜索的入口（dsh、claude
    // hook、omp 扩展都走它）。不迁移时新目录还没有文件，搜索看到一份空配置，
    // 用户已经存好的引擎与密钥在搜索路径上凭空消失。
    //
    // 必须用异步 spawn：本地桩服务器就在本进程里，spawnSync 会把事件循环堵住，
    // 服务端永远答不上来（实测 30 秒超时）。
    const bulk = await startBulkTavily(1);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-kernel-legacy-'));
    try {
      fs.mkdirSync(path.join(home, '.modsearch'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.modsearch', 'config.json'),
        JSON.stringify({
          engine: 'tavily',
          engines: { tavily: { baseURL: bulk.base, apiKey: 'kernel-test-key' } },
        }),
      );
      const child = spawn(process.execPath, [kernel, '-q', 'legacy'], {
        env: {
          ...process.env,
          MODSEARCH_NESTED: '',
          HOME: home,
          USERPROFILE: home,
          // 机器上导出的密钥/端点会压过配置文件，把请求送到真实服务。
          TAVILY_API_KEY: '',
          TAVILY_BASE_URL: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(code, `kernel 没有读到旧目录的配置：${stdout}${stderr}`).toBe(0);
      expect(stdout).toContain('Result 0');
      // 迁移真的发生了：新路径被建出来（幂等迁移的正常结果）。
      expect(fs.existsSync(path.join(home, '.searchfuse', 'config.json'))).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      await bulk.close();
    }
  }, 60_000);

  // POSIX-only：Node 文档明确「管道在 Windows 上写入是同步的」，process.exit
  // 之前数据已经交付，截断复现不出来（实测：未修版本在这条用例下也是绿的）。
  // 在 POSIX 上写入是异步的，这条才真正区分「等写入回调」与「写完就退」。
  it.runIf(!IS_WINDOWS)('大结果在调用方先暂停再慢读 stdout 时仍完整写出，不被退出截断', async () => {
    // stdout 接管道时写入是异步的：写满管道缓冲后，如果 kernel 直接
    // process.exit，调用方只会拿到半截 JSON。这里先把 stdout 暂停 1.5 秒，
    // 再以 20ms/块的速度慢读，逼出那个后果。
    const bulk = await startBulkTavily(300);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-kernel-home-'));
    try {
      fs.mkdirSync(path.join(home, '.searchfuse'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.searchfuse', 'config.json'),
        JSON.stringify({
          engine: 'tavily',
          engines: { tavily: { baseURL: bulk.base, apiKey: 'kernel-test-key' } },
        }),
      );
      const child = spawn(
        process.execPath,
        [kernel, '-q', 'bulk', '-e', 'tavily', '--max-results', '500', '--timeout', '20000'],
        {
          env: {
            ...process.env,
            MODSEARCH_NESTED: '',
            HOME: home,
            USERPROFILE: home,
            // 机器上导出的密钥/端点会压过配置文件，把请求送到真实服务。
            TAVILY_API_KEY: '',
            TAVILY_BASE_URL: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stderr = '';
      child.stderr!.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.stdout!.pause();
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      // 有修复时它此刻仍在等 write 回调；没有修复时早已退出。
      expect(child.exitCode, `kernel 提前退出了；stderr=${stderr}`).toBeNull();

      let stdout = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        child.stdout!.pause();
        setTimeout(() => child.stdout!.resume(), 20);
      });
      child.stdout!.resume();
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

      expect(code).toBe(0);
      expect(stdout.length).toBeGreaterThan(200_000);
      // 核心断言：完整、可解析、条目一个不少。
      const parsed = JSON.parse(stdout) as { results: Array<{ items?: unknown[] }> };
      expect(parsed.results[0]?.items).toHaveLength(300);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      await bulk.close();
    }
  }, 60_000);

  // Unix-only：Windows 上 child.kill('SIGTERM') 就是 TerminateProcess，
  // 没有「可忽略的信号」可升级，POSIX shell 脚本也不是可执行映像
  // （见 testing/helpers.ts 的 SPAWNS_FAKE_CLI）。
  it.runIf(SPAWNS_FAKE_CLI)(
    'kernel 结束前已把无视 SIGTERM 的引擎 SIGKILL 掉，不留孤儿',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modsearch-kernel-sigkill-'));
      try {
        const home = path.join(dir, 'home');
        const pidFile = path.join(dir, 'pid');
        const bin = path.join(dir, 'stubborn');
        // 先装好忽略 SIGTERM 的 trap 再写 PID：只有 SIGKILL 能结束它。
        fs.writeFileSync(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > "${pidFile}"\nsleep 10\n`, {
          mode: 0o755,
        });
        fs.mkdirSync(path.join(home, '.searchfuse'), { recursive: true });
        fs.writeFileSync(
          path.join(home, '.searchfuse', 'config.json'),
          JSON.stringify({
            engine: 'antigravity-cli',
            engines: { 'antigravity-cli': { enabled: true, bin } },
          }),
        );

        const { code } = runKernel(
          ['-q', 'x', '-e', 'antigravity-cli', '--timeout', '3000'],
          { ...process.env, HOME: home, USERPROFILE: home },
        );
        // 引擎超时被记成失败，没有任何来源作答：退出码 1。
        expect(code).toBe(1);

        const pid = Number.parseInt(fs.readFileSync(pidFile, 'utf-8').trim(), 10);
        expect(Number.isFinite(pid)).toBe(true);
        // kernel 已经返回。若它没等 SIGKILL 升级，脚本（无视 SIGTERM）还活着；
        // 有 waitForPendingKills 时它先被 SIGKILL，kernel 才退出。
        expect(await processGone(pid, 3_000)).toBe(true);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});
