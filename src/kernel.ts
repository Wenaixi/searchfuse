// 内核入口：把一次搜索变成一个可被宿主进程调用的子进程。
//
// 为什么需要它：dsh 与 Claude Code 都通过 spawn 一个 Node 子进程来做搜索，
// 而不是各自实现一遍聚合。这个文件就是那个子进程的入口——它只有一层薄
// 包装（解析 argv → 调 `runSearch` → 把结果写成 JSON），聚合逻辑仍在
// `src/search.ts` 里，只有一份。
//
// I/O 契约（三宿主与 CLI 共用）：
//
//   node dist/kernel.js --query <text> [--max-results N]
//                       [--timeout MS] [--deadline MS] [--engine NAME]
//
//   等号形式同样可用：`--query=<text>`、`-q=<text>`。要搜以破折号开头的
//   字面词时必须用它（`-q=--url`），空格形式会把 `--url` 当成选项。
//
//   stdout  单行 JSON = RunSearchResult
//   退出码   0 = 有结果；1 = 无结果/全部引擎失败；2 = 参数错误
//   stderr  诊断文本（不参与解析）
//
// `-q` 与 `--query` 都接受，因为 dsh 已经在传 `-q`，而新调用方习惯用长选项。
// 两者等价，不为迁就任何一方去改已验证的代码。

import { currentConfigPath, loadConfigFile, migrateLegacyDir } from './config.ts';
import { buildCooldownController } from './cooldown.ts';
import { runSearch } from './search.ts';
import { waitForPendingKills } from './subprocess.ts';
import { MAX_TIMER_MS, parsePositiveInt } from './util/cliNumber.ts';
import { writeFully } from './util/writeFully.ts';

/** 退出码。列成常量而不是散在代码里，因为调用方要按它们分支。 */
const EXIT_OK = 0;
const EXIT_NO_RESULT = 1;
const EXIT_BAD_ARGS = 2;

/** 一次已结束的运行，在真正收尾前最多等多久让被遗弃的工作收场。 */
const EXIT_BACKSTOP_MS = 2_000;

/**
 * 收尾兜底计时器挂在 globalThis 上的键。
 *
 * 与 `main.ts` 的 `EXIT_BACKSTOP_KEY` 刻意分开：两个入口可能在同一进程里
 * 被先后加载（测试就是这种形态），共用一个键会让后挂的那个 clear 掉前一个，
 * 先挂的兜底于是悄悄失效。
 */
const EXIT_BACKSTOP_KEY = Symbol.for('searchfuse.kernelExitBackstop');

/**
 * 挂一个 unref 的兜底计时器：结果已经写完、进程却因遗留句柄不肯退出时，
 * 到点强制结束。
 *
 * 先清旧句柄：同一进程里 main() 再来一次时，旧计时器既没人引用也没被
 * clear，它仍会在到点时真的调 process.exit。
 */
function armExitBackstop(code: number): void {
  const store = globalThis as unknown as Record<symbol, NodeJS.Timeout | undefined>;
  const previous = store[EXIT_BACKSTOP_KEY];
  if (previous !== undefined) clearTimeout(previous);
  const timer = setTimeout(() => process.exit(code), EXIT_BACKSTOP_MS);
  timer.unref();
  store[EXIT_BACKSTOP_KEY] = timer;
}

/** 默认单个引擎与整轮的预算，与 CLI 的缺省一致。 */
const DEFAULT_TIMEOUT_MS = 180_000;

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(EXIT_BAD_ARGS);
}

/**
 * 取一个选项的值。同一个值有多个别名时按传入顺序优先。
 *
 * 两种写法等价：`-q x` 与 `-q=x`（长选项同理）。等号形式是搜「以破折号开头
 * 的字面词」的唯一写法：`-q --url` 里的 `--url` 按形状就是选项，无法与
 * 「`-q` 没带值」区分。
 *
 * 手写而不是用 commander：这个入口要极薄，多加一个依赖就多一层要与
 * 宿主版本对齐的东西。参数只有六个，手写更可靠。
 *
 * 别名必须把 CLI（`dist/main.js`）的短选项也列上：两边共用同一套 argv
 * 契约，只认长选项会让 `-e foo`、`-s x` 被**整个跳过**，而不是报错。
 * 那种跳过是最坏的一种沉默——参数看着给了，行为却是「按默认来」，
 * 于是 `-e <拼错的引擎名>` 会回退成一次全引擎融合，花掉谁的额度都不会有人知道。
 */
function takeOption(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    for (const name of names) {
      if (arg === name) {
        const value = args[i + 1];
        // 下一个词如果本身是一个选项，说明这个选项没带值。长选项以 `--`
        // 开头，短选项是单破折号加一个字母（`-q`、`-e` 等），两种都要拦住，
        // 否则 `--engine -q x` 会把 `-q` 当成引擎名。
        if (value === undefined || looksLikeOption(value)) {
          return undefined;
        }
        return value;
      }
      // `--name=value` / `-n=value`：值里可以再含 `=`，只切第一个。
      if (arg.startsWith(`${name}=`)) {
        return arg.slice(name.length + 1);
      }
    }
  }
  return undefined;
}

/**
 * 裸写的选项（`-e`、`--timeout`）后面没有值、或紧跟另一个选项时，返回该选项名。
 *
 * takeOption 对这两种形态都返回 undefined，与「选项根本没出现」无法区分：
 * 调用方于是静默回退默认值。`-e` 的默认值是整条自动链，也就是说
 * `-q x -e --timeout 3000` 会真的跑一轮全引擎搜索并花掉额度，而参数
 * 看着是给过的。取值之前先问这一句，把沉默换成明确的参数错误（退出码 2）。
 *
 * 扫全量而不是只看第一次出现：takeOption 只消费第一次出现，但多写的
 * 那个裸选项同样说明命令行有歧义，不该被悄悄忽略。
 */
function missingValueOption(args: string[], ...names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!names.includes(arg)) {
      continue;
    }
    const value = args[i + 1];
    if (value === undefined || looksLikeOption(value)) {
      return arg;
    }
  }
  return undefined;
}

/**
 * 一个词是不是选项本身（而不是它的值）。
 *
 * 用形状判据而不是已知名单：`-q --url` 在语义上无法区分「`-q` 没带值」
 * 与「搜索词字面就是 `--url`」。CLI 通行做法是要求 `-q=--url`，这里跟随
 * 那种约定：`-q` 后面跟破折号开头的东西就算缺值。等号形式不经过这条判定，
 * 所以 `-q=--url` 能正常把 `--url` 当查询。
 */
function looksLikeOption(word: string): boolean {
  if (word.startsWith('--')) {
    return true;
  }
  // 单个破折号加一个字母。只认这种形状，才不会把 `-1` 这类负数或 `-` 本身
  // 当成选项。
  return /^-[A-Za-z]$/.test(word);
}

/**
 * 这些选项已经没有实现。**必须显式拒绝**，不能静默
 * 忽略：静默忽略是最坏的形态——参数看着给了，行为按默认来，于是调用方
 * 以为「我要的语料库生效了」，实际拿到的是默认 web 搜索，而没有任何人
 * 知道。三宿主的残留参数正是靠这条拒绝被暴露出来的。
 *
 * - `--url` / `-u`：本 CLI 只做搜索，抓页已交给宿主的 web_fetch；
 * - `--source` / `-s`：X 搜索已移除；
 * - `--allow-private-network`：改由配置项 allowPrivateNetwork 设置。
 */
const REMOVED_OPTIONS: Record<string, string> = {
  '--url': 'the CLI does not fetch pages; use the host web_fetch',
  '-u': 'the CLI does not fetch pages; use the host web_fetch',
  '--source': 'X search was removed; searchfuse only does web search',
  '-s': 'X search was removed; searchfuse only does web search',
  '--allow-private-network': 'use the allowPrivateNetwork config setting',
};

/** 现存那些**会吃掉一个值**的选项。用来判断某个 token 处在取值位置。 */
const VALUE_OPTIONS = ['-q', '--query', '-e', '--engine', '--timeout', '--deadline', '--max-results'];

/**
 * 命中已移除的选项就退 2，并说明该能力已不存在。
 *
 * **只判「选项位置」，不判「值位置」**，而「值位置」必须与 takeOption
 * 用同一裁定：前一个 token 是取值选项、且本 token 不像选项时，它才是值。
 * 早先这里只看上一个词，于是 `-q --url` 在这被判成值、在 takeOption 里
 * 却被判成选项（缺值），两处互相矛盾。
 */
function rejectRemovedOptions(args: string[]): void {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    // 与 takeOption 一致：上一个词是取值选项，且这个 token 不像选项，
    // 它才是值。
    const previous = i > 0 ? args[i - 1]! : undefined;
    if (previous !== undefined && VALUE_OPTIONS.includes(previous) && !looksLikeOption(arg)) {
      continue;
    }
    // `--url=x` 的选项部分是 `--url`，同样要拒。
    const option = arg.startsWith('-') && arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    const reason = REMOVED_OPTIONS[option];
    if (reason !== undefined) {
      // 这个 token 在选项位置，但用户可能真想搜它的字面值。必须给出可用写法，
      // 否则「--url 已移除」会让人以为字面搜索也没了。
      fail(
        `${option} is no longer supported: ${reason}. ` +
          `To search for that literal text, use -q=${option}`,
      );
    }
  }
}

/** 解析成整数；给了但不成整数就报错，而不是静默回落默认值。 */
function takeNumber(args: string[], ...names: string[]): number | undefined {
  const raw = takeOption(args, ...names);
  if (raw === undefined) {
    return undefined;
  }
  const value = parsePositiveInt(raw);
  // 只判「有限正数」不够：AbortSignal.timeout 要求整数且不超过计时器上限，
  // 1.5 与 5e9 会在更深处抛 RangeError，最后被调用方当成一次引擎失败。
  if (value === undefined) {
    fail(`${names[0]} takes a positive integer no greater than ${MAX_TIMER_MS}, got "${raw}"`);
  }
  return value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);

  // 已移除的选项先挡掉：它们不是「参数错误」的一种，而是「能力已不存在」。
  // 放在最前面，这样 `--url x -q y` 不会先被当成一次正常搜索。
  rejectRemovedOptions(args);

  // 裸选项缺值必须在取值之前拦下：takeOption 对它返回 undefined，
  // 与「没给这个选项」同形，后续会静默回退默认值（-e 甚至是整轮自动链）。
  // 同一裁定与 takeOption 共用 looksLikeOption，两处不会各说各话。
  for (const names of [
    ['-q', '--query'],
    ['-e', '--engine'],
    ['--timeout'],
    ['--deadline'],
    ['--max-results'],
  ] as const) {
    const missing = missingValueOption(args, ...names);
    if (missing !== undefined) {
      fail(`${missing} requires a value`);
    }
  }

  // 判定放在这里而不是靠 runSearch 内部，是因为「参数缺失」要退 2，
  // 而 runSearch 的失败会退 1——调用方按退出码区分「重试」与「别重试」。
  const query = takeOption(args, '-q', '--query');

  if (query === undefined || query.trim() === '') {
    fail('nothing to do: give --query (or -q) to search');
  }

  // 改名前的旧目录里可能只有它认识配置：CLI 入口会迁移，而 kernel 是三端
  // 真正跑搜索的入口（dsh、claude hook、omp 扩展都走它），不迁移就等于
  // 「命令行能看到旧密钥、搜索却说没有」。迁移是幂等的，重复调用没有额外影响。
  migrateLegacyDir();
  const config = loadConfigFile(currentConfigPath());
  const result = await runSearch({
    query,
    // 短选项与 CLI 对齐：Claude Code 与 omp 侧的调用方按 CLI 手册传 `-e`，
    // 只认长选项会让它们被静默忽略（见 takeOption 的注释）。
    engine: takeOption(args, '-e', '--engine'),
    timeoutMs: takeNumber(args, '--timeout') ?? DEFAULT_TIMEOUT_MS,
    deadlineMs: takeNumber(args, '--deadline'),
    // 从进程启动开始算，这样 Node 启动与配置加载都从调用方的预算里扣。
    deadlineStartedAt: performance.timeOrigin,
    maxResults: takeNumber(args, '--max-results'),
    config,
    // 冷却控制器：没有它，被额度耗尽的引擎每跑一次都会被重新撞一遍。
    // **kernel 是三端真正跑搜索的入口**（dsh、claude hook、omp 扩展全走它），
    // 早先只有 CLI 的 `searchfuse search` 传了它，于是冷却在生产路径上
    // 从来没生效过——state.json 永远是空的。
    cooldown: buildCooldownController(config),
  });

  // 单行 JSON：调用方按行解析，不需要处理多行或尾随内容。
  //
  // 必须等写入回调：stdout 接管道时写入是异步的，紧接着 process.exit 会把
  // 还没交给管道的部分截断，调用方只拿到半截 JSON。main.ts 的同一条收尾
  // 已经这么修过（#38），这里是它的平行实现，而 kernel 才是三端真正跑
  // 搜索的入口。
  await writeFully(process.stdout, `${JSON.stringify(result)}\n`);

  // 「有结果」的定义：至少有一个来源真的作答了。`unavailable` 表示没有
  // 任何东西能服务那个来源；引擎失败但另一个成功仍是成功，那正是聚合
  // 的意义。
  const hasResults = result.results.some((entry) => entry.status !== 'unavailable');

  // 先等所有待决的 SIGKILL 落地，避免忽略 SIGTERM 的引擎变成孤儿进程，
  // 然后让事件循环自己结束进程。当场直接 exit 会在 fetch socket 关闭
  // 途中拆掉它，Windows 上触发 libuv 断言崩溃；更隐蔽的是它会取消还没
  // 发出的 SIGKILL 升级，把一个无视 SIGTERM 的子进程留在后台。
  //
  // 运行在截止时间处遗弃的工作（解析器还没应答的 DNS 查询）仍可能吊住
  // 事件循环，所以再挂一个 unref 的兜底计时器。
  await waitForPendingKills();
  process.exitCode = hasResults ? EXIT_OK : EXIT_NO_RESULT;
  armExitBackstop(hasResults ? EXIT_OK : EXIT_NO_RESULT);
}

main().catch(async (error: unknown) => {
  // 未捕获的失败也要守住契约：stderr 给原因，退出码用「无结果」，
  // 这样调用方不会把它误判成参数错误而放弃重试其他引擎。
  const message = error instanceof Error ? error.message : String(error);
  // 与成功路径同一形态：先写完 stderr，再等 SIGKILL 升级，最后交出退出码。
  await writeFully(process.stderr, `${message}\n`).catch(() => undefined);
  await waitForPendingKills();
  process.exitCode = EXIT_NO_RESULT;
  armExitBackstop(EXIT_NO_RESULT);
});
