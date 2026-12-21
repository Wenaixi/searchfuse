// DeepSeek Harness (dsh) 插件：把 harness 的 web 能力接到本包自带的 modsearch
// CLI 上。dsh 本身已经有一个 web seam（`ctx.web`），它基于可插拔的 provider
// 提供原生 `web_search` 工具，所以搜索以 provider 的身份接入，而不是再立一个
// 竞争性的工具：模型继续用稳定的 `web_search` schema，UI 继续显示引用卡片，
// 后端则换成 modsearch 的免密钥引擎链。多个引擎各自注册为独立工具（可按
// 名调用），与 modlens 的 `read_image` 同理：注册出去的工具 schema 每次
// 请求都会送到模型面前，不存在「触发与否靠运气」的问题。引擎从本包内的
// ../dist/main.js 拉起：不走 PATH 查找，不用 npx，插件与它的引擎版本
// 锁定在一起。
//
// 2026-11-29：X 搜索已移除，`x_search` 不再注册。抓页已于 0.4.0 恢复，
// 现由下方的 registerFetchProvider 注册为宿主的 web_fetch provider；搜索侧
// 只剩 `web_search` 与各引擎的独立工具。
//
// 通过 cordis.patch.yml 的条目加载（见 package.json 的 `dsh.bundle` manifest）：
// 一条条目挂载本插件，另一条把 `web` seam 的 `searchProvider` 指向它。引擎、
// 密钥和路由仍然保存在 ~/.searchfuse/config.json，与所有 harness 共用。
import {
  chmodSync,
  existsSync,
  statSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnHidden } from './spawnHidden.js';

// 完整 CLI 入口。doctor 需要子命令解析与 config 读取，所以用 dist/main.js。
// 注意搜索内核是另一个入口（dist/kernel.js，只认 --query / --engine），两者
// 不能混用：把 kernel.js 拿去执行 `serve --ensure` 会报「不认识的命令」。
const DOCTOR_CLI_PATH = fileURLToPath(new URL('../dist/main.js', import.meta.url));
/** 拉起服务的上限。比 omp 与 Claude 侧的唤醒上限宽一些：这条路径带轮询。 */
const SERVE_ENSURE_TIMEOUT_MS = 20_000;
// 由仓库里的一个测试与 src/schema.ts 保持同步；插件文件无法导入 TS 源码，
// 且要保持完全零依赖（只用 node 内置模块）。
const SEARCH_OUTPUT_SCHEMA = JSON.parse(
  readFileSync(new URL('./search-schema.json', import.meta.url), 'utf8'),
);

// CLI 的 --timeout 是按引擎计算的，而一个引擎失败后会把一份全新的预算交给
// 下一个引擎，所以每条路径还会传 --deadline：整轮运行的墙钟时间上限。单个
// 引擎分到的时间远低于 deadline，好让故障转移的引擎仍有轮次可用；而 deadline
// 又低于 harness 的预算，于是整轮运行最终总是落在结果上，或落在 CLI 那句有
// 描述性的错误上，绝不会变成宿主那边一句光秃秃的 abort。
//
// 自有工具：每引擎最多 120 秒，整轮 180 秒，外加一个越过 deadline 的协作式
// 兜底。
const OWN_TOOL_ENGINE_TIMEOUT_MS = 120_000;
const OWN_TOOL_DEADLINE_MS = 180_000;
const OWN_TOOL_BACKSTOP_MS = OWN_TOOL_DEADLINE_MS + 20_000;
// HTTP 请求的墙钟上限。服务端自己有整轮 deadline（默认 180 秒），这里比它
// 多留一点余量，免得客户端先放弃、把一个仍在正常工作的轮次掐断。
// 该值现在是三宿主共用的单一来源，见 `serveLinkModule()`。
// provider 路径运行在 tool-web 的预算之下（随包发布的搜索路由默认 60 秒）：
// DSH 下最终 deadline 会被截到 55 秒，好给一次快速回退留余地；CLI 路径不受
// 影响，配置文件里的值完整生效（见 src/config.ts 的 aggregateDeadlineMs）。
/**
 * 插件多久重新检查一次配置文件的 mtime。文件很小，stat 也很便宜；几秒钟
 * 足够短，用户刚保存完一个服务器，下一轮就期望看到它的工具。
 *
 * MCP 工具与独立引擎工具共用这一个节奏：两处盯的是同一个文件，各起一套
 * 定时器只会让两者在改动后出现短暂的看法不一致。
 */
const CONFIG_POLL_MS = 5_000;

/**
 * 有 MCP 服务端没连上时，隔多久再试一次。
 *
 * 启动时的网络抖动很常见：一个包丢了、一个服务端恰好在重启。立刻重试只会
 * 撞上同一个故障，而永远不重试则意味着那个服务端的工具一直缺席，直到用户
 * 手动改配置。30 秒足够让一次抖动过去，也短到用户不会觉得它坏了。
 */
const MCP_RETRY_DELAY_MS = 30_000;

const PROVIDER_TIMEOUT_MS = 40_000;
const PROVIDER_DEADLINE_MS = 55_000;
/**
 * 宿主 `web_search` 的默认协作式预算（bundle 里 tool-web 的
 * `searchTimeoutMs`）。插件读不到宿主解析后的预算，只能按官方默认值保守对齐。
 */
const HOST_SEARCH_BUDGET_MS = 60_000;
/** 预留给宿主收尾与结果渲染的余量。 */
const HOST_BUDGET_MARGIN_MS = 5_000;

/**
 * 宽松的对象类型别名。
 *
 * 这个文件原本是手写 JavaScript，大量用法是「先建一个空对象，再逐键往里
 * 填」——比如 `const mcp = {}` 之后 `mcp[name] = {...}`。转成 TypeScript 后
 * `{}` 会被推断成「没有属性的空类型」，于是每个属性赋值都报错。
 *
 * 这里不逐个写精确接口，因为那是把整个文件重写一遍：这些对象大多是把配置
 * 文件的内容原样搬运、透传给宿主，形状由外部的 JSON 决定，写死在类型里
 * 只会让下一个人改配置字段时还要同步改类型。`Bag` 表达的就是这个事实：
 * 键是字符串，值是未知的，使用处自己收窄。
 */
type Bag = Record<string, any>;

/**
 * 「拉起服务时确定失败」的携带形态。
 *
 * 轮询只知道「健康 / 不健康」，而 spawn 报错与子进程非 0 退出是**带原因**的
 * 结构性失败，不该陪跑到 deadline 才报一句泛泛的超时。用专用的错误类型让
 * `startServe` 的 catch 能把原因还原成原来的 `reason`，而不是上抛成一次崩。
 */
class StartServeFailure extends Error {}

/**
 * 三宿主共享模块 `dist/serve-link.js` 的形状。
 *
 * 产物没有 .d.ts（构建不生成声明），所以只能本地声明。只写这个文件真正用到的
 * 成员：多声明一个就等于替产物承诺了一件没验证过的事，而漏声明会在使用处
 * 退化成 `any`——那正是 `Bag` 在这里不该继续用的原因。
 *
 * `endpoint` 之类的字段没有：端点由 `tryServeEndpoint` 自己拼进 URL。
 */
interface ServeLinkModule {
  SEARCH_TIMEOUT_MS: number;
  isAbortLike(error: unknown, signal?: AbortSignal): boolean;
  /**
   * 反复探健康直到成功或超时；取消立刻抛 AbortError。
   *
   * 三宿主原先各写一份轮询，dsh 那份没有取消检查——用户取消后要等满 20 秒
   * 才由 locateAndRequest 那次复检上抛。现在循环只有这一份。
   */
  pollUntilHealthy(
    health: () => Promise<boolean>,
    options: { deadlineMs: number; signal?: AbortSignal; intervalMs?: number },
  ): Promise<boolean>;
  locateAndRequest(
    transport: {
      health(): Promise<boolean>;
      request(payload: unknown, signal?: AbortSignal): Promise<unknown>;
      wake(): Promise<boolean>;
      runKernel?(payload: unknown, signal?: AbortSignal): Promise<unknown>;
    },
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

/**
 * 把 catch 抓到的未知值收窄成「有 message 的错误」。
 *
 * 严格模式下 catch 的绑定推断不出 `.message`（它被推成一个空对象类型），
 * 而抛出来的东西什么形状都可能是：Error、字符串、带 code 的 Node 错误。
 * 直接读 `.message` 在类型层面被拒绝，在运行层面则对字符串抛异常得出一片空白。
 */
function caughtMessage(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(error);
}

/** 读取 catch 变量上的 `code`（Node 的 ENOENT 之类），没有就返回空串。 */
function caughtCode(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return '';
}

/**
 * 沿 cause 链收集错误文本。
 *
 * 模块加载失败时，外层错误往往只是一句笼统的包装（例如测试框架说
 * 「mock 出错」），真正的原因在 `cause` 里。只取最外层 message 会把
 * 「为什么加载不了」弄丢，用户和日志都无从下手。
 */
function errorChainMessage(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const text = current instanceof Error ? current.message : String(current);
    if (text !== '' && !parts.includes(text)) parts.push(text);
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
  }
  return parts.join(' <- ') || 'unknown reason';
}

export const name = 'modsearch';
/**
 * 只声明 `tools`，不声明 `web`。
 *
 * cordis 的 inject 不是「我可能会用到」的清单，而是「缺一个就整段不跑」的
 * 硬闸：fiber 启动时逐个查服务，任一缺失就把 epoch 设成 INACTIVE，apply
 * 一次都不执行（cordis/lib/index.js 的 _refresh 与 _setEpoch）。实测在只
 * 提供 tools 的宿主上，写成 ['tools','web'] 时 applyCount=0、fiber
 * state=0（PENDING）；改成 ['tools'] 后 applyCount=1、state=2（ACTIVE）。
 *
 * 而 `web` 对这个插件是可选的：没有它，搜索 provider 注册不了，工具照样
 * 工作。所以它不能出现在 inject 里，只能由 registerSearchProvider 自己
 * 用鸭子类型判一遍，缺了就记一条日志再继续。
 */
export const inject = ['tools'];

/**
 * 一个宿主的接入状态。
 *
 * 与 `hosts.<name>.enabled` 是两件事：开关是「想不想接」，这里是「实际接上
 * 了没」。两者不同步正是最需要被看见的那类故障。
 */
interface HostStatus {
  /** 扩展/技能文件是否已经落地。 */
  installed: boolean;
  /** 落地了但内容与随包发布的源不一致的条目。 */
  stale: string[];
  /** 缺了哪些应有的文件（可能装了一半）。 */
  missing: string[];
}

/** 包根目录。本文件在 dsh/ 下，所以上一层就是包根。 */
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Claude Code mod 需要落地的文件，相对 `claude/` 源目录。 */
const CLAUDE_MOD_FILES = [
  'SKILL.md',
  join('.claude-plugin', 'plugin.json'),
  join('hooks', 'hooks.json'),
  join('hooks', 'register.ts'),
  // register.ts 用静态相对 import 引用它。mod 沙箱禁止动态 import，所以三宿主
  // 共用的服务定位逻辑只能作为同目录源码副本一起落地。少了这一项，卡片会报
  // 「已安装」而 claude 侧的 import 加载失败——钩子静默失效，用户只看到
  // 「装好了但搜索没变化」。
  join('hooks', 'serveLink.ts'),
] as const;
// 刻意不含 `tsconfig.json`：它是构建期配置、运行期不读，而发布包的 files
// 白名单排除了它——列进清单会让从 npm 装的卡片永久显示「不完整」。

/** 读一个文件，读不到返回 undefined。 */
function slurp(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
}

/**
 * Claude Code mod 的接入状态。
 *
 * 目录里可能有用户自己加的东西，所以这里只按「应有文件清单」逐项比对，
 * 不做整目录扫描：多出来的文件与我们无关，缺了或旧了才是我们要报的。
 *
 * 关闭时**不删目录**，所以这里读到的可能是「装好了但开关关着」——那是一份
 * 完全合法的状态，由 `hosts.claudeCode.enabled` 表达，不是这里的事。
 */
function claudeHostStatus(): HostStatus {
  const target = join(homedir(), '.claude', 'skills', 'searchfuse-mod');
  const source = join(PACKAGE_ROOT, 'claude');
  const missing: string[] = [];
  const stale: string[] = [];
  let present = 0;
  for (const relative of CLAUDE_MOD_FILES) {
    const current = slurp(join(target, relative));
    if (current === undefined) {
      missing.push(relative);
      continue;
    }
    present += 1;
    const expected = slurp(join(source, relative));
    if (expected !== undefined && current !== expected) {
      stale.push(relative);
    }
  }
  return { installed: present > 0, stale, missing };
}

/**
 * omp 扩展的接入状态。
 *
 * 「装了但旧了」是最容易骗人的一种：文件明明在，行为却还是旧的 ——
 * 与 pnpm 把 `file:` 依赖复制成快照是同一类陷阱。所以内容比对单独报一栏。
 *
 * **比对前必须先把模板渲染一遍**，理由与 `src/hosts.ts` 的 `ompStatus`
 * 完全相同：安装时占位符会被换成真实路径，拿模板原文比会让每一次正确的
 * 安装都显示成陈旧。
 */
function ompHostStatus(): HostStatus {
  const file = join(homedir(), '.omp', 'agent', 'extensions', 'searchfuse.ts');
  const source = join(PACKAGE_ROOT, 'omp', 'extension.ts');
  const current = slurp(file);
  const missing = current === undefined ? ['searchfuse.ts'] : [];
  const stale: string[] = [];
  if (current !== undefined) {
    const template = slurp(source);
    if (template !== undefined) {
      const kernelPath = join(PACKAGE_ROOT, 'dist', 'kernel.js');
      const escaped = JSON.stringify(kernelPath).slice(1, -1);
      const expected = template.replaceAll('__SEARCHFUSE_KERNEL_PATH__', escaped);
      if (current !== expected) stale.push('searchfuse.ts');
    }
  }
  return { installed: current !== undefined, stale, missing };
}

/** 各家宿主的接入状态，供卡片显示。 */
function hostStatuses(config: Bag): Bag {
  return {
    claudeCode: claudeHostStatus(),
    omp: ompHostStatus(),
    // dsh 宿主本身不需要落地文件：它就是当前这个进程，接没接上由「这个
    // 插件有没有被加载」自己说明，不必再查一遍磁盘。
    enabled: {
      claudeCode: coerceBoolean(config.hosts?.claudeCode?.enabled) ?? true,
      omp: coerceBoolean(config.hosts?.omp?.enabled) ?? true,
    },
  };
}

export function apply(ctx: any, config: Bag = {}): void {
  // `hosts.dsh.enabled` 住在共享配置文件里，与 apply 收到的宿主配置是两层
  // （三宿主 spec §6.1）：关掉它只关 provider，不早退整个 apply，因为设置
  // 路由与工具仍是 Web 用户要用的。配置变化后由下面的监视器重新评估。
  const hostProvidersEnabled = (): boolean => {
    try {
      // 与 hosts sync 同一判据：手写的 "false" 字符串也算关闭，而不是被
      // `!== false` 当成开启。
      return coerceBoolean(readModsearchConfig().hosts?.dsh?.enabled) ?? true;
    } catch {
      // 读不到就当开启：装这个插件就是为了接管搜索，读配置失败不该整体失效。
      return true;
    }
  };
  const providerDisposers: Array<() => void> = [];
  const syncHostProviders = (): void => {
    if (hostProvidersEnabled()) {
      if (providerDisposers.length > 0) return;
      if (config.searchProvider !== false) {
        const dispose = registerSearchProvider(ctx, config);
        if (dispose) providerDisposers.push(dispose);
      }
      if (config.fetchProvider !== false) {
        const dispose = registerFetchProvider(ctx, config);
        if (dispose) providerDisposers.push(dispose);
      }
      return;
    }
    for (const dispose of providerDisposers.splice(0).reverse()) dispose();
  };
  syncHostProviders();
  const managesProviders = config.searchProvider !== false || config.fetchProvider !== false;
  // 两条热重载入口。它们登记在下面唯一的那套监视器上：插件自己拥有
  // ~/.searchfuse/config.json，宿主的 profile 重载信号永远不会为它触发，所以
  // 只能自己定时看一看。
  const reloaders: Array<() => void | Promise<void>> = [];
  // MCP 服务器，在 ~/.searchfuse/config.json 的 `mcp` 下配置。协议实现作为
  // 独立的构建模块发布，因为本文件是手写的 JavaScript，无法导入 TypeScript
  // 源码。
  //
  // 所有带状态的东西都活在这个闭包里，绝不放模块作用域：在没有文件变更时，
  // 宿主会原地重载插件而不重新求值模块，于是模块级的 session 会活得比它自己
  // 的 fiber 更久，还会被下一代实例共享。
  if (config.mcp !== false) {
    reloaders.push(registerMcpTools(ctx));
  }
  // 独立引擎工具，注册在 MCP 之前：用户自己命名的引擎工具属于用户。
  if (config.engineTools !== false) {
    reloaders.push(registerEngineTools(ctx));
  }
  if (reloaders.length > 0 || managesProviders) {
    // 唯一的监视器。文件一改，两边都看一眼；各自的签名比对决定谁真的需要重建
    // 自己的工具，所以改 `mcp` 不会惊动引擎工具，反之亦然。宿主开关没有签名，
    // 每次变化都重新评估（开→注册，关→注销）。
    watchModsearchConfigFile(ctx, () => {
      syncHostProviders();
      for (const reload of reloaders) {
        try {
          const pending = reload();
          if (pending !== undefined && typeof pending.then === 'function') {
            pending.catch((error) => {
              console.error(`[searchfuse] config reload failed: ${caughtMessage(error)}`);
            });
          }
        } catch (error) {
          console.error(`[searchfuse] config reload failed: ${caughtMessage(error)}`);
        }
      }
    });
  }
  // 设置卡片。dsh web 用户没有终端，所以 `modsearch config set` 在那里够不着，
  // 引擎密钥也就没有入口。浏览器那一半（dsh/client.js）贡献的卡片连的是下面
  // 这条设置路由，而不是某个 settings schema，因为这些值住在
  // ~/.searchfuse/config.json，与 CLI 和其他所有 harness 共用。
  //
  // webServer 只在 web profile 下存在，而这个 cordis 没有「可选注入」的写法，
  // 所以两半都搭在带作用域的 ctx.inject 调用上：闭包只在服务存在的地方运行，
  // 服务不存在的地方它根本不运行。headless profile 则原样保留插件的工具和
  // 搜索 provider。
  // readinessCache 是全文件唯一的模块级可变状态，而宿主会原地重载插件
  // 而不重新求值模块：没有回收时，上一代实例的探测结果会活过它自己的
  // fiber，被下一代直接复用（键是 CLI 路径，通常不变）。
  //
  // 这里用 ctx.effect 而不是把缓存搬进闭包：它被 registerConfigRoute 的
  // 两处读写（GET 的 doctor 分支、POST 保存后的清空）共用，而那条路由
  // 住在作用域 ctx 里。归零比搬家改动小，且语义正确——卸载即失效。
  if (typeof ctx.effect === 'function') {
    // 本实例的就绪探测取消器。disposer 用闭包捕获的这一份，绝不读模块级槽位：
    // 宿主原地重载时旧实例的 disposer 可能在新实例 apply 之后才执行，读槽位
    // 会误杀新实例正在跑的探测。
    const readinessAbort = new AbortController();
    readinessAbortSlot = readinessAbort;
    ctx.effect(() => () => {
      // 代次号：探测是 async 的，卸载不会取消在飞的那一次；它回来时必须
      // 发现自己已过期，不能把上一代的结果写回模块级缓存（宿主原地重载
      // 插件但不重新求值模块，缓存会活过自己的 fiber，下一代在 TTL 内
      // 直接复用上一代的结果）。
      //
      // abort：代次号只丢弃结果，不终止子进程。把 signal 交给 run 的 spawn
      // 才能真正杀掉 doctor 子进程，不让它在卸载后活到自然结束。
      readinessAbort.abort();
      if (readinessAbortSlot === readinessAbort) readinessAbortSlot = null;
      readinessEpoch += 1;
      readinessCache = null;
    }, 'modsearch: readiness cache');
  }
  if (config.settingsCard !== false && typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope: any) => {
      try {
        registerConfigRoute(scope);
      } catch (error) {
        console.error(`[searchfuse] settings card route skipped: ${error}`);
      }
    });
    // 0.3 线 SettingsForms 没有 register：卡片走 plugins.bundle.config，
    // 配置值留在上面那条路由背后的配置文件里。
  }
}

/**
 * web seam 的搜索能力，由 modsearch 引擎链支撑（默认 Firecrawl 免密钥、无需
 * 注册，agy 靠登录，Tavily 和 Exa 靠密钥，带冷却感知的故障转移）。`available()`
 * 必须保持廉价且离线，而 CLI 加上它的路由始终随包发布，所以这里返回 true，
 * 把真实的判定留给执行阶段：一次没有可用引擎的运行会带着逐引擎的尝试清单失败，
 * 这比在这里悄悄返回 false 要好。
 */
/**
 * 一次 `web_search` 调用的墙钟预算。
 *
 * 插件配置优先，因为不同部署可能给这个值定不同的大小。其次读配置文件的
 * `aggregate.deadlineMs`——这样用户在文件里设一个数，命令行和面向模型的工具
 * 就都用它，而不是出现两个互相打架的数。内置默认值是三者中最宽的：在 web
 * seam 之下，调用方是一个正在等模型回答的人，比终端能容忍更长的等待。
 *
 * 最终值还会夹在宿主 `web_search` 的默认预算之下（60 秒减去 5 秒余量）。
 * 这个函数只服务 DSH provider 路径；CLI 路径读的是 src/config.ts 的
 * `aggregateDeadlineMs`，保留配置文件里的完整值。
 */
function providerBudgets(config: Bag): Bag {
  const fromPlugin = {
    timeoutMs:
      typeof config?.providerTimeoutMs === 'number' && config.providerTimeoutMs > 0
        ? config.providerTimeoutMs
        : undefined,
    deadlineMs:
      typeof config?.providerDeadlineMs === 'number' && config.providerDeadlineMs > 0
        ? config.providerDeadlineMs
        : undefined,
  };
  let fromFile: number | undefined;
  try {
    const parsed = readModsearchConfig();
    const configured = isPlainObject(parsed.aggregate) ? parsed.aggregate.deadlineMs : undefined;
    if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
      fromFile = configured;
    }
  } catch {
    // 配置文件读不出来，并不构成让一次搜索失败的理由；下面的默认值照样能用。
  }
  const rawDeadlineMs = fromPlugin.deadlineMs ?? fromFile ?? PROVIDER_DEADLINE_MS;
  // AbortSignal.timeout 与 kernel 的 --deadline 都只收 1..4294967295 的整数。
  // 配置文件是手写的，8000.5 或 5e9 会一路变成抛 RangeError 的信号值，或被
  // kernel 当成参数错误拒绝。与 src/config.ts 的 aggregateDeadlineMs 同口径。
  // 最后再夹到宿主 web_search 的默认预算之下：插件读不到宿主解析后的值，
  // 只能保守对齐；CLI 路径不走这里，文件里的值完整保留。
  const deadlineMs = Math.min(
    Math.min(Math.max(1, Math.floor(rawDeadlineMs)), 4_294_967_295),
    HOST_SEARCH_BUDGET_MS - HOST_BUDGET_MARGIN_MS,
  );
  // 单引擎预算必须给最慢的引擎在整轮预算里留出余地，所以它跟着 deadline 走，
  // 而不是变成第二个需要手动同步的数字；插件显式给的值也不能超过整轮预算。
  const timeoutMs = Math.min(fromPlugin.timeoutMs ?? PROVIDER_TIMEOUT_MS, deadlineMs);
  return { timeoutMs, deadlineMs };
}

/** 一次搜索 provider 的定义；注册在哪个作用域上都用它。 */
function searchProviderDefinition(config: Bag): Bag {
  const { timeoutMs, deadlineMs } = providerBudgets(config);
  return {
    id: 'modsearch',
    available: () => true,
    async search(request: Bag, signal?: AbortSignal): Promise<Bag> {
      const args = [
        '-q=' + request.query,
        '--timeout',
        String(timeoutMs),
        '--deadline',
        String(deadlineMs),
      ];
      if (typeof request.maxResults === 'number') {
        args.push('--max-results', String(request.maxResults));
      }
      const entry = await runCli(args, signal);
      const lines = [entry.summary];
      const uncertainty = Array.isArray(entry.uncertainty) ? entry.uncertainty : [];
      if (uncertainty.length > 0) {
        lines.push(`Uncertain: ${uncertainty.join('; ')}`);
      }
      return {
        content: lines.filter(Boolean).join('\n'),
        sources: toSources(entry.items),
        // CLI 本身已经执行了 --max-results；seam 这边无论如何都会再封一次顶。
        truncated: false,
      };
    },
  };
}

function registerSearchProvider(ctx: any, config: Bag): (() => void) | undefined {
  // 在某个作用域上注册：作用域自带 web 服务与 effect。
  const registerOn = (scope: any): (() => void) | undefined => {
    if (typeof scope?.web?.registerSearchProvider !== 'function') {
      console.error('[searchfuse] web seam has no registerSearchProvider; search provider skipped');
      return;
    }
    // 宿主把注册挂在 WebRuntime 服务自己的 ctx 上，返回的 disposer 是插件
    // 唯一的注销通道。丢掉它，Plugins 页不重启地关掉再打开本 bundle 时，
    // 第二次 apply 会撞上同 id 已注册，`dsh-web` 直接抛 `a web provider
    // with id "modsearch" is already registered`。
    return scope.effect(
      () => scope.web.registerSearchProvider(searchProviderDefinition(config)),
      'modsearch: search provider',
    );
  };
  // 老宿主没有 scoped inject：退回一次性读取（行为与从前一致）。
  if (typeof ctx.inject !== 'function') {
    const web = typeof ctx.get === 'function' ? ctx.get('web') : ctx.web;
    return registerOn({ web, effect: ctx.effect });
  }
  // 用 ctx.inject 而不是一次性 ctx.get('web')：注册挂在 web 服务的子作用域上，
  // 服务重建时旧注册随旧作用域撤销、回调在新作用域重跑。子作用域也保证
  // headless 宿主（无 web）不会阻塞主 fiber。
  let dispose: (() => void) | undefined;
  // inject 每次调用都新建一个子 fiber。只撤 provider 注册是不够的：子 fiber
  // 和它的闭包会一直留着，hosts.dsh.enabled 反复关开就累积一串，web 重建时
  // 每个旧回调都会对同一个 id 再注册一次。Fiber.dispose 是幂等的，可以单独撤销。
  const fiber = ctx.inject(['web'], (scope: any) => {
    dispose = registerOn(scope);
  });
  return () => {
    dispose?.();
    dispose = undefined;
    void fiber?.dispose?.();
  };
}

/**
 * 把抓页链注册成宿主的 web_fetch provider，默认替代宿主原生的 `http`。
 *
 * 与 `registerSearchProvider` 同一范式：用 `ctx.get('web')` 拿接缝（cordis
 * 4.2 的 Proxy 会为没 inject 的服务属性抛错），用 `ctx.effect` 持有 disposer
 * （宿主对同 id 重复注册直接抛错，Plugins 页不重启地关开本 bundle 会撞名）。
 *
 * 适配器是 TypeScript，只有构建产物 dist/web-fetch-provider.js 能被这个手写
 * 插件文件够到，所以走动态 import，并在注册时立刻预热一次。
 *
 * 注册之后 `available()` 恒为 true：provider 已经注册，调用必然会被尝试。
 * 不要指望「不可用就回退 http」——cordis.patch.yml 钉死了 `fetchProvider:
 * searchfuse`，而宿主对「已配置但 available() 为 false」的 provider 直接抛
 * `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`，不会退回其它 provider。所以适配器
 * 没就绪时，正确的做法是在 `fetch()` 里抛出带真实原因的失败，而不是谎报
 * 不可用、让宿主把整条 web_fetch 判死。
 *
 * 加载失败只让抓页的每次调用失败并说明原因，不连带影响搜索与工具。
 */
function registerFetchProvider(ctx: any, config: Bag): (() => void) | undefined {
  let mod: Bag | undefined;
  /** 最近一次加载/构造失败的原因，拼进 fetch 的错误消息里。 */
  let loadError: string | undefined;
  /**
   * 共享的加载 Promise。
   *
   * 注册时预热一次，每次 fetch 再 await 它：并发调用只会触发一次 import，
   * 后到者等的是同一个 Promise，而不是各自再 import 一遍。
   */
  let loading: Promise<void> | undefined;
  const load = (): Promise<void> => {
    if (mod !== undefined) return Promise.resolve();
    loading ??= (async () => {
      try {
        // 这是构建产物，随包发布而不在本仓库的编译范围里；它没有 .d.ts，
        // 所以显式忽略缺失的声明。
        // @ts-expect-error -- 生成的 JS 模块没有类型声明
        mod = await import('../dist/web-fetch-provider.js');
      } catch (error) {
        loadError = errorChainMessage(error);
        console.error(`[searchfuse] fetch provider unavailable: ${loadError}`);
        // 失败即清空缓存：留着这个已兑现的 Promise，后续每次 fetch 都会复用
        // 同一个「没加载出模块」的结果，于是补跑构建后也必须重启宿主才恢复。
        // serveLink() 在 1140 行附近是同一条策略，两处语义保持一致。
        loading = undefined;
      }
    })();
    return loading;
  };
  // 适配器按当前配置现造：配置文件是 CLI、卡片与插件共用的唯一真相，改了
  // 引擎顺序不必重启插件。`fetch()` 走这一个工厂，于是加载失败、构造失败
  // 与执行判定共用同一份失败原因。
  const providerFor = (): Bag | undefined => {
    if (mod === undefined) return undefined;
    try {
      return mod.toWebFetchProvider(mod.runFetchChain, readModsearchConfig() as never, process.env);
    } catch (error) {
      loadError = caughtMessage(error);
      console.error(`[searchfuse] fetch provider build failed: ${loadError}`);
      return undefined;
    }
  };
  // 在某个作用域上注册：作用域自带 web 服务与 effect。
  const registerOn = (scope: any): (() => void) | undefined => {
    if (typeof scope?.web?.registerFetchProvider !== 'function') {
      console.error('[searchfuse] web seam has no registerFetchProvider; fetch provider skipped');
      return;
    }
    const dispose = scope.effect(
      () => scope.web.registerFetchProvider({
        id: 'searchfuse',
        title: 'searchfuse',
        description: {
          en: 'Free by default: a cloud reader first, then the local fetcher as a fallback. Does not support pages behind a sign-in that the engines cannot reach.',
          zh: '默认免费：先云端阅读器，失败再落到本地抓取。引擎够不到的登录墙之后的内容不受支持。',
        },
        // 注册成功即如实回答可用：宿主对已配置但不可用的 provider 直接报错，
        // 不会回退；真正的失败原因由 fetch() 在调用时给出。
        available: () => true,
        async fetch(request: Bag, signal?: AbortSignal): Promise<Bag> {
          await load();
          const provider = providerFor();
          if (provider === undefined) {
            throw new Error(`searchfuse 的抓页适配器未能加载：${loadError ?? 'unknown reason'}`);
          }
          return provider.fetch(request, signal);
        },
      }),
      'searchfuse: fetch provider',
    );
    // 预热：第一条 web_fetch 到来时通常已经就绪。
    void load();
    return dispose;
  };
  // 老宿主没有 scoped inject：退回一次性读取（行为与从前一致）。
  if (typeof ctx.inject !== 'function') {
    const web = typeof ctx.get === 'function' ? ctx.get('web') : ctx.web;
    return registerOn({ web, effect: ctx.effect });
  }
  // 与 registerSearchProvider 同理：注册挂在 web 服务的子作用域上，服务重建
  // 时旧注册随旧作用域撤销、回调在新作用域重跑，headless 宿主不因此阻塞。
  let dispose: (() => void) | undefined;
  // 子 fiber 也必须随 disposer 一起撤销，否则开关反复切换会累积回调。
  const fiber = ctx.inject(['web'], (scope: any) => {
    dispose = registerOn(scope);
  });
  return () => {
    dispose?.();
    dispose = undefined;
    void fiber?.dispose?.();
  };
}

/** 给插件自有工具用的 CLI 预算参数。 */
function ownToolBudget() {
  return [
    '--timeout',
    String(OWN_TOOL_ENGINE_TIMEOUT_MS),
    '--deadline',
    String(OWN_TOOL_DEADLINE_MS),
  ];
}

/**
 * 跑一次 CLI，从它的 envelope 里取出那一条 source 记录。当运行失败、或该
 * source 返回 unavailable 时抛出异常并带上逐引擎的尝试轨迹，这样 harness 的
 * 错误信息里说的就是实际试过什么。
 */
/**
 * 被拉起的 CLI 所需的环境。Electron 会把桌面可执行文件暴露为 process.execPath，
 * 它的子进程必须进入 Node 模式，否则 CLI 的路径和参数会被交回给应用本身。
 */
function childEnv() {
  return process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env;
}

/**
 * 探一次 `/healthz`。返回是否 200。
 *
 * 探针必须带 `Connection: close`：服务走 keep-alive，不主动断开就会一直
 * 等到超时，把一个健康实例误判成不通。
 */
function healthOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/healthz',
        method: 'GET',
        timeout: 2000,
        headers: { Connection: 'close' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

/**
 * 服务身份推导。**必须与 `src/serveIdentity.ts` 逐字一致。**
 *
 * 为什么在这里抄一份而不 import：本文件属于 dsh 的独立构建（rootDir="dsh"），
 * 产物要能脱离 `src/` 单独分发。三份拷贝（src / dsh / claude）任何一份漂移，
 * 都会造成「服务绑一个端口、客户端去探另一个」的错配，且症状与「服务没起来」
 * 一模一样。`src/serveIdentity.parity.test.ts` 锁住三者一致——那是唯一的
 * 防漂移手段。
 */
const IDENTITY_PORT_BASE = 42000;
const IDENTITY_PORT_SPAN = 8;

/**
 * 用 realpathSync 而不是 resolve：Windows 上 `C:\Users\Administrator` 与
 * `C:\Users\ADMINI~1`（8.3 短名）是同一个目录，junction 与它的目标也是。
 * 用 resolve 会给出两组指纹，同一份状态被认成两个身份。目录不存在时退回
 * resolve——那种情况下没有「另一个写法」可言。
 */
function identityFingerprintOf(stateDir: string): string {
  let resolved: string;
  try {
    resolved = realpathSync(stateDir);
  } catch {
    resolved = resolve(stateDir);
  }
  return createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 8);
}

function identityCandidatePorts(fingerprint: string): number[] {
  const seed = Number.parseInt(fingerprint, 16);
  const base = IDENTITY_PORT_BASE + (seed % 2_000);
  const ports: number[] = [];
  for (let i = 0; i < IDENTITY_PORT_SPAN; i += 1) {
    ports.push(base + i);
  }
  return ports;
}

function identityOfHome(home: string): { fingerprint: string; ports: number[] } {
  const fingerprint = identityFingerprintOf(join(home, '.searchfuse'));
  return { fingerprint, ports: identityCandidatePorts(fingerprint) };
}

/** 读 `/identity`，拿到服务自称的指纹。 */
function identityOnce(port: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path: '/identity', method: 'GET', timeout: 2000, headers: { Connection: 'close' } },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(undefined);
          return;
        }
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            resolve(isPlainObject(parsed) && typeof parsed.fingerprint === 'string' ? parsed.fingerprint : undefined);
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    req.on('error', () => resolve(undefined));
    req.on('timeout', () => {
      req.destroy();
      resolve(undefined);
    });
    req.end();
  });
}

/**
 * 按候选端口找回属于这份 `.searchfuse` 的服务。
 *
 * runtime.json 会在服务被 kill 时消失（close 跑不到），所以它不能是唯一凭证。
 * 必须校验指纹：只看 `/healthz` 200 会把恰好占着候选端口的别的程序认成自己的。
 *
 * 指纹一旦匹配就**停止探测**：那一份 `.searchfuse` 的服务就在这个端口，
 * 后面的候选不可能再是它。token 读不到时直接返回 undefined（调用方回退
 * 子进程），而不是继续白探剩下七个端口。
 */
async function discoverServeRuntime(): Promise<{ port: number; token: string } | undefined> {
  const identity = identityOfHome(homedir());
  for (const port of identity.ports) {
    if ((await identityOnce(port)) !== identity.fingerprint) continue;
    // 与 src/serveEnsure.ts 的 discoverServe 同一顺序：文件里记的端口若与
    // 探测到的一致，直接用它的 token（省一次读）；否则读 token 文件。
    const fromFile = readServeRuntime();
    if (fromFile !== undefined && fromFile.port === port) return fromFile;
    const fileToken = readServeTokenFile();
    return fileToken === undefined ? undefined : { port, token: fileToken };
  }
  return undefined;
}

/** 读 token 文件。服务端与客户端共用同一份。 */
function readServeTokenFile(): string | undefined {
  try {
    const token = readFileSync(join(homedir(), '.searchfuse', 'serve-token'), 'utf-8').trim();
    return token === '' ? undefined : token;
  } catch {
    return undefined;
  }
}

/**
 * 拉起本地服务：跑 `serve --ensure`。
 *
 * 就绪的判据是 `/healthz` 通过，不是子进程退出码。实测：`serve --ensure`
 * 只在「已经在跑」时以 0 退出；真正需要起服务时它会把服务拉起来并**常驻**，
 * 永远等不到 close。等退出码会一路等到超时，然后杀掉刚起来的那个服务。
 * 所以 spawn 之后就把子进程交出去（detached + unref），改为轮询健康检查。
 *
 * CLI 路径从 `PACKAGE_ROOT` 推，不假设与源码树同构——插件在 pnpm 的快照里
 * 运行时，`../dist/main.js` 指向的是快照内的副本，那正是要用的那份。
 *
 * `SEARCHFUSE_SERVE_CLI` 可以让测试注入一个假 CLI：路由的 handler 没有
 * 参数可传，而真 CLI 会留下一个常驻服务，测试不能那么干。
 *
 * `MODSEARCH_DSH_CLI` 是给用户/测试覆盖「CLI 该从哪找」的老通道，优先级
 * 高于默认路径。删掉 `cliPath()` 时差点把它一起砍掉——那是既有能力，
 * 不是死代码（`src/dshPlugin.test.ts` 靠它注入一个缺失路径来验重装提示）。
 */
async function startServe(
  cliPath: string = process.env.SEARCHFUSE_SERVE_CLI ??
    process.env.MODSEARCH_DSH_CLI ??
    join(PACKAGE_ROOT, 'dist', 'main.js'),
  signal?: AbortSignal,
): Promise<{ started: boolean; port?: number; reason?: string }> {
  // 服务已经在跑：不 spawn，直接确认。
  //
  // 判据必须是 locateServeRuntime（文件 + 指纹校验 + 候选发现），不能只看
  // runtime.json 加 /healthz：文件可能指向另一个 HOME 的实例、或残留文件配
  // 一个恰好占着端口的别的 HTTP 程序，那会让卡片谎报运行中、点「拉起」得到
  // 假成功和错误端口；文件指向死端口而服务活在候选端口时，这里又会白等一轮。
  // 健康探测仍要做：文件写着端口但服务已死时必须重新拉起。
  const located = await locateServeRuntime();
  if (located !== undefined && (await healthOnce(located.port))) {
    return { started: false, port: located.port };
  }

  // 只有 npm 包才带 dist/：从 GitHub 源码安装（DSH 的添加对话框接受仓库 URL）
  // 没有构建产物，此时 Node 打印的那句光秃秃的 "Cannot find module" 没指出
  // 任何出路。在这里提前给一句能照着做的指示，比让 spawn 失败更有用。
  if (!existsSync(cliPath)) {
    return {
      started: false,
      reason:
        `searchfuse's CLI build is missing (${cliPath}). This happens when the plugin was ` +
        'installed from its GitHub repository, which ships source only. Remove the ' +
        'plugin and add it again by package name: @wenaixi/searchfuse',
    };
  }

  let spawnError: unknown;
  let exitedEarly: number | undefined;

  try {
    // 用 process.execPath + childEnv()，与本文件 doctor 那条路径同一套契约。
    // 裸 'node' 把「用哪个运行时」交给 PATH：Electron 桌面宿主跑 Node 代码
    // 靠的是 ELECTRON_RUN_AS_NODE + 自己的可执行文件，PATH 上有没有 node
    // 并不被保证。childEnv() 负责在 Electron 下补那个变量。
    //
    // spawnHidden 只补 windowsHide，不碰 env，所以 env 必须显式传。
    const child = spawnHidden(process.execPath, [cliPath, 'serve', '--ensure'], {
      stdio: 'ignore',
      // 让服务脱离父进程的会话：dsh 宿主退出时不该把服务带走。
      detached: true,
      env: childEnv(),
    });
    child.unref();
    child.on('error', (error) => {
      spawnError = error;
    });
    child.on('close', (code) => {
      exitedEarly = code === null ? undefined : code;
    });
  } catch (error) {
    // spawn 本身同步抛出的情况。
    return { started: false, reason: caughtMessage(error) };
  }

  // 等待策略交给共享模块：到 SERVE_ENSURE_TIMEOUT_MS 为止、每 500ms 探一次，
  // 取消立刻抛出而不是空等到超时。
  //
  // 这一处是本次修复的核心：dsh 原先的循环里**没有 aborted 检查**，取消后要
  // 等满 20 秒才由 `locateAndRequest` 那次复检上抛；omp 同样的取消 500ms 内
  // 就退场。现在两家共用同一个收口点。
  //
  // 两个「立刻收手」的判据（spawn 报错、子进程非 0 退出）保留在这里，但改成
  // 抛出：轮询只认「健康 / 不健康」，这些是带原因的结构性失败，不该陪跑到
  // deadline。下面的 catch 把它们还原成原来的返回值。
  const link = await serveLink();
  // 探测成功的那个端口要带出来：轮询只回答「通不通」，而调用方要的是端口。
  // 事后再读一次 runtime 文件会引入一个竞态——服务换端口时拿到的是另一个值。
  let healthyPort: number | undefined;
  try {
    const healthy = await link.pollUntilHealthy(
      async () => {
        if (spawnError !== undefined) throw new StartServeFailure(caughtMessage(spawnError));
        // 非 0 退出是明确的启动失败；退出 0 不作终局，让健康检查说了算。
        if (exitedEarly !== undefined && exitedEarly !== 0) {
          throw new StartServeFailure(`serve --ensure exited ${exitedEarly}`);
        }
        // 与早退段同一判据：文件 + 指纹 + 候选发现，再探健康。只读文件会把
        // 「文件指向别处、服务其实在候选端口」判成没起来，白等到超时。
        const probe = await locateServeRuntime();
        if (probe === undefined || !(await healthOnce(probe.port))) return false;
        healthyPort = probe.port;
        return true;
      },
      { deadlineMs: SERVE_ENSURE_TIMEOUT_MS, signal },
    );
    if (!healthy) {
      return { started: false, reason: `serve did not become healthy within ${SERVE_ENSURE_TIMEOUT_MS} ms` };
    }
    return healthyPort === undefined
      ? { started: false, reason: 'serve became healthy but no runtime file was found' }
      : { started: true, port: healthyPort };
  } catch (error) {
    // 取消是用户意图：照旧上抛，由 fetchOrSpawn 的取消链承接。
    if (link.isAbortLike(error, signal)) throw error;
    if (error instanceof StartServeFailure) return { started: false, reason: error.message };
    throw error;
  }
}

/**
 * 本地服务在不在。
 *
 * 只报状态，不报诊断原文：卡片要的是一个答案。
 */
async function serveStatus(): Promise<{ running: boolean; port?: number }> {
  // 与 startServe 同一判据：文件可能撒谎（别的实例、残留文件），必须经
  // 指纹校验与候选发现，再探健康。
  const located = await locateServeRuntime();
  if (located === undefined) return { running: false };
  return (await healthOnce(located.port))
    ? { running: true, port: located.port }
    : { running: false };
}

/**
 * 读本地服务的运行时信息：`~/.searchfuse/runtime.json`。
 *
 * 返回 undefined 表示服务没起（文件不在、读不了、或不是我们要的形状）。
 * 调用方据此回退到子进程。
 *
 * 端口必须是整数：`typeof === 'number'` 会放过 `3.5` 与 `NaN`，拿它们去连
 * 只会得到一个模棱两可的连接错误。判据与 `src/serveEnsure.ts` 的同名逻辑
 * 必须一致——两处得出两种答案的话，卡片与运行时就会互相撒谎。
 */
function readServeRuntime(): { port: number; token: string } | undefined {
  const file = join(homedir(), '.searchfuse', 'runtime.json');
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (
    typeof parsed.port !== 'number' ||
    !Number.isInteger(parsed.port) ||
    parsed.port < 1 ||
    parsed.port > 65535
  ) {
    // 范围也要校验：`http.request` 对 70000 这类端口同步抛
    // ERR_SOCKET_BAD_PORT，一个半写崩溃留下的坏文件会让整条定位链抛错。
    return undefined;
  }
  if (typeof parsed.token !== 'string' || parsed.token === '') return undefined;
  return { port: parsed.port, token: parsed.token };
}

/**
 * 服务的两级定位：文件优先，候选探测兜底。
 *
 * 顺序有讲究：**文件里写的端口优先且不先探健康**。
 *
 * 早先这里是「先 healthOnce 再返回」。那样有个隐蔽的退化：服务活着但
 * `/healthz` 恰好不通（或桩服务只实现业务端点时），会被判成「服务不存在」，
 * 于是回退去 spawn kernel——本来该得到的错误正文（服务端逐引擎的尝试轨迹）
 * 就此消失，用户看到的是「不可达」而不是真实原因。
 *
 * 所以判据是：文件存在且形状合法就认它，把「它到底通不通」交给真正的
 * 请求去答。只有**文件不在**时才需要候选探测——那才是「服务被 kill、
 * close 跑不到、文件消失」的场景。
 */
async function locateServeRuntime(): Promise<{ port: number; token: string } | undefined> {
  const fromFile = readServeRuntime();
  if (fromFile !== undefined) {
    // **文件分支必须验指纹。** runtime.json 会在服务被 kill 时残留（close()
    // 跑不到），端口随后可能被别的程序接手；只看 /healthz 200 就认，就会把
    // 文件里的 Bearer token 发给那个程序。`src/serveEnsure.ts` 的文件分支
    // 早已按「先 /identity 比指纹、再探 health」处理，这里必须一致。
    const identity = identityOfHome(homedir());
    if ((await identityOnce(fromFile.port)) === identity.fingerprint) return fromFile;
  }
  return discoverServeRuntime();
}

/**
 * 取一次搜索结果：**服务优先，子进程兜底**。
 *
 * 为什么要两条：服务在跑时省掉一次 Node 启动（约 200ms）；服务不在时
 * 用户仍然能搜。只走一条就等于把可用性押在另一件事上。
 */
/**
 * 一个词是不是选项本身（而不是它的值）。
 *
 * 与 `src/kernel.ts` 的 `looksLikeOption` 同语义：长选项以 `--` 开头，
 * 短选项是单破折号加一个字母（`-q`、`-e` 等）。`dsh/` 不能 import `src/`，
 * 所以这份是逐字同义的副本；两边判据必须一致，否则同一条命令行在 CLI
 * 与插件入口会得到两种解释。
 */
function looksLikeOption(word: string): boolean {
  if (word.startsWith('--')) {
    return true;
  }
  return /^-[A-Za-z]$/.test(word);
}

/**
 * 把一份 CLI 风格的参数表翻译成服务端路由。
 *
 * 短式（`-q`/`-e`）与长式（`--query`/`--engine`）都认：插件自有工具用的是
 * 短式，而 provider seam 走的是长式；按位置下标取参数则会读到 flag 本身。
 *
 * 导出只为自己被测试：它是纯函数，而整条 HTTP 路径的测试只能观察到它
 * 最终拼出的 URL。
 */
export function toServeRequest(args: string[]): Bag | undefined {
  /**
   * 取一个选项的值，语义与 `src/kernel.ts` 的 `takeOption` 相同：
   *
   * - `--name value` 与 `--name=value` 等价（等号形式是表达「值本身以
   *   破折号开头」的唯一写法）；
   * - 下一个词若本身像选项（`looksLikeOption`），视为这个选项缺值。
   *
   * 早先这里是 `args.indexOf(name)` 再取下一项。`-q --timeout` 里查询词
   * 本身也是 argv 的一项，于是它被当成预算参数写进 URL，服务端的
   * positiveInt 直接 400。顺序扫描才分得清「选项名」与「取值位置」。
   */
  const flag = (...names: string[]): string | undefined => {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      for (const name of names) {
        if (arg === name) {
          const value = args[i + 1];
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
  };
  // 预算对搜索和读页都一样适用，所以先收好，两条路由各自带上。
  const budgets = new URLSearchParams();
  const timeout = flag('--timeout');
  if (timeout !== undefined) budgets.set('timeout', timeout);
  const deadline = flag('--deadline');
  if (deadline !== undefined) budgets.set('deadline', deadline);
  const withBudgets = (params: URLSearchParams): URLSearchParams => {
    for (const [key, value] of budgets) params.set(key, value);
    return params;
  };

  const query = flag('-q', '--query');
  if (query === undefined) return undefined;
  const params = withBudgets(
    new URLSearchParams({ q: query }),
  );
  // 引擎钉住要带过去。per-engine 工具（exa_search 等）靠它把一次搜索固定
  // 在某个引擎上；不带的话，服务常驻时它们会退化成全引擎融合。
  const engineFlag = flag('-e', '--engine');
  if (engineFlag !== undefined) params.set('engine', engineFlag);
  const max = flag('--max-results');
  if (max !== undefined) params.set('max', max);
  return { endpoint: '/v1/search', params };
}

/**
 * 三宿主共用的「服务定位与唤醒」模块（构建产物 `dist/serve-link.js`）。
 *
 * 为什么走动态 import 而不是静态 import `../src/serveLink.ts`：本插件受
 * `tsconfig.dsh.json` 管辖，那份配置的 `files` 只有两个入口，一旦静态跨进
 * `src/`，TypeScript 会顺着依赖树把整个 `src/` 拉进这次编译，满屏 TS5097。
 * 这也是本仓三个手写入口（本文件、`client.ts`、`spawnHidden.js`）一贯的
 * 取法：构建产物没有 .d.ts，所以显式忽略缺失的声明。
 *
 * 加载失败不致命，但**不静默**：`serveLink()` 抛出一条点名构建产物缺失的
 * 错误，由 `fetchOrSpawn` 上抛到宿主工具层。裸的 `ERR_MODULE_NOT_FOUND` 只说
 * 「找不到某个文件」，看不出修法；从源码安装的包里没有 `dist/`，用户需要
 * 知道的是「重新装成包名 / 重新构建」。
 */
let serveLinkModule: Promise<ServeLinkModule> | undefined;

async function serveLink(): Promise<ServeLinkModule> {
  if (serveLinkModule === undefined) {
    serveLinkModule = (async (): Promise<ServeLinkModule> => {
      try {
        // @ts-expect-error -- 生成的 JS 模块没有类型声明
        return (await import('../dist/serve-link.js')) as ServeLinkModule;
      } catch (error) {
        // 失败即清空缓存：留着这个被拒绝的 Promise，后续每次调用都会拿到同一个
        // 失败，于是「补跑构建后就能用」这件事必须重启宿主才生效。omp 侧同一语义
        // 已在 387a112 修成失败即清空，这里与之对齐。
        serveLinkModule = undefined;
        throw new Error(
          `searchfuse serve link unavailable (build is missing): ${caughtMessage(error)}`,
        );
      }
    })();
  }
  return await serveLinkModule;
}

/**
 * 定位并取一次结果：**共用的两级**——HTTP -> 唤醒并重试。
 *
 * 这里只提供传输 adapter（找端口、发请求、拉起服务）；「按什么顺序试、什么
 * 时候放弃、什么时候算用户取消」全在 `src/serveLink.ts` 那一份里，与 omp、
 * Claude 共用。没有第三级「搜完就 spawn 一个一次性 kernel」：那条路会绕过
 * 服务，让三宿主共享的缓存与冷却状态失去意义，而且等于给同一个查询维护
 * 第二套代码路径。服务起不来就如实报错，把故障暴露出来。
 *
 * 唤醒本身要起一个进程（`serve --ensure`），这是服务的入口，不是兜底的
 * 重复实现。注意它**不等退出码**（`startServe` 只 spawn + 轮询 `/healthz`），
 * 那正是 118 个僵尸进程事故的修法。
 */
async function fetchOrSpawn(args: string[], signal?: AbortSignal): Promise<string> {
  const link = await serveLink();
  const request = toServeRequest(args);
  if (request === undefined) {
    throw new Error('searchfuse could not translate this call into a service request');
  }
  // 预算原样带走：`toServeRequest` 已经把 `--timeout` / `--deadline` 收进
  // `params`，这里不能再从里面「挑」一次——早先漏掉 timeout 的那版就是这么
  // 把单引擎预算悄悄丢掉的（服务端于是按自己的默认值跑）。
  const payload = {
    query: request.params.get('q') ?? '',
    engine: request.params.get('engine') ?? undefined,
    maxResults: request.params.has('max') ? Number(request.params.get('max')) : undefined,
    timeoutMs: Number(request.params.get('timeout') ?? link.SEARCH_TIMEOUT_MS),
    deadlineMs: request.params.has('deadline') ? Number(request.params.get('deadline')) : undefined,
  };

  // adapter 三件事：探健康、发请求、拉起服务。取消的判定与顺序都由 serveLink
  // 决定，这里不重复实现任何一条策略。
  //
  // 唤醒失败的原因只在这一轮里有意义，所以是局部变量：写成模块级会让并发
  // 的两轮搜索互相覆盖。
  let wakeFailure: string | undefined;
  const transport = {
    // 「现在有没有一个能应答的服务」= runtime 定位得到。
    //
    // 为什么不探 `/healthz`：定位链里的询址本身已经包含身份指纹校验（
    // `locateServeRuntime` 会去问 `/identity`），再探一次 `/healthz` 等于
    // 多一发请求、多一个必须与桩/真服务对齐的端点。而定位失败时确实不该
    // 发业务请求——那正是「runtime.json 残留、端口被别的程序接手」的防护。
    health: async (): Promise<boolean> => (await locateServeRuntime()) !== undefined,
    // 业务请求：5xx 的正文要上抛，不能被吞成 undefined——宿主的错误信息
    // 才说得出实际试过哪些引擎。这一步由 `tryServeEndpoint` 负责。
    request: async (): Promise<unknown> =>
      (await tryServeEndpoint(payload, request.params, signal)).text,
    wake: async (): Promise<boolean> => {
      // signal 必须一路传到 startServe：它转给共享模块的轮询，轮询每轮复检。
      // 先前这里不传，于是用户在唤醒过程中取消后仍要空等满 SERVE_ENSURE_TIMEOUT_MS
      // （20 秒）才被上面那次复检注意到。
      const outcome = await startServe(undefined, signal);
      if (outcome.port !== undefined) return true;
      // 没起来：把失败原因带上去，让上层能区分「构建缺失」（可行动的重装
      // 指示）与「服务连不上」（去跑 doctor）。丢掉 reason 会把前者降级成后者。
      wakeFailure = outcome.reason;
      return false;
    },
  };

  const result = await link.locateAndRequest(transport, payload, signal);
  if (typeof result === 'string') return result;

  // **构建缺失是可行动的，不能降级成一句「去跑 doctor」。**
  // 从 GitHub 源码安装的插件没有 dist/，用户看到「服务连不上」会一头雾水；
  // 「重装成包名」才是那条出路。这条 reason 由 startServe 在 spawn 之前给出。
  if (wakeFailure !== undefined && wakeFailure.includes('build is missing')) {
    throw new Error(wakeFailure);
  }

  throw new Error(
    'searchfuse service is not reachable and could not be started. ' +
      'Run `npx @wenaixi/searchfuse serve --ensure` in a terminal to see why, ' +
      'then `npx @wenaixi/searchfuse doctor` to check the engine setup.',
  );
}

/**
 * 一次真正打到服务的搜索请求。成功带回正文；连不上或空正文的非 2xx 回 undefined。
 *
 * 非 2xx 只要有正文就是服务的业务回答（4xx 与 5xx 一样）：正文里带着逐引擎
 * 的尝试轨迹或具体错误（谁没登录、谁超时、token 过期），原样抛出去，
 * 宿主的错误信息才说得出实际发生了什么。
 */
async function tryServeEndpoint(
  payload: { query: string; engine?: string; maxResults?: number; timeoutMs: number; deadlineMs?: number },
  params: URLSearchParams,
  signal?: AbortSignal,
): Promise<{ ok: boolean; text?: string }> {
  const link = await serveLink();
  const runtime = await locateServeRuntime();
  if (runtime === undefined) return { ok: false };
  // 查询串原样转发：调用方（provider 与 per-engine 工具）给的预算必须一路
  // 带到服务端。少带一个 `timeout` 就等于让服务端按它自己的默认值跑。
  const search = new URLSearchParams(params);
  // 客户端的墙钟上限必须盖过服务端整轮的 deadline，而不是只看单引擎的
  // timeout：两者分开时客户端会先放弃，而服务端仍按自己的 deadline 在跑。
  // 超时随后被下面的 catch 吞成 undefined，上层 locateAndRequest 便会走
  // wake → 再发一次，同一个查询在服务端跑出第二份搜索，配额翻倍。
  // 多出的 5 秒是给最后一次引擎收尾与响应写回的余量。
  const budget = payload.deadlineMs ?? payload.timeoutMs;
  const wallClockMs = Math.min(budget + 5_000, 4_294_967_295);
  const timeout = AbortSignal.timeout(wallClockMs);
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const url = `http://127.0.0.1:${runtime.port}/v1/search?${search.toString()}`;
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${runtime.token}`, accept: 'application/json' },
      signal: combined,
    });
    const body = await response.text();
    if (response.ok) return { ok: true, text: body };
    // 4xx 也是服务的业务回答（401 旧 token、400 参数错误），正文里就是真实
    // 原因。旧实现只上抛 5xx，4xx 一律 ok:false，上层于是走 wake 再请求一次，
    // 最后报「服务不可达」——服务其实活着，真实原因被完全吞掉，还多打一发。
    if (body.trim() !== '') {
      throw new Error(describeServeFailure(response.status, body));
    }
  } catch (error) {
    // 服务端的业务错误要上抛。
    if (error instanceof Error && error.message.startsWith(SERVE_FAILURE_PREFIX)) throw error;
    // 取消不是故障：宿主的 exec.signal 被触发（用户中断这一轮）时，fetch 抛的
    // 是 AbortError。若和「连接被拒」一样吞成 undefined，上层会继续走唤醒 → 最终
    // 抛「service is not reachable」，把用户主动取消伪装成基础设施问题。
    if (link.isAbortLike(error, signal) === true) throw error;
    // 我们自己那次超时：它不是「连不上」，绝不能返回 undefined 让上层重试。
    // 宿主信号没 abort 才是我们超时；宿主 abort 已由上一行处理。
    if (timeout.aborted && signal?.aborted !== true) {
      throw new Error(
        `searchfuse service did not finish within ${wallClockMs} ms; ` +
          'the request was abandoned instead of being retried',
      );
    }
    // 连接被拒：交给上层决定下一步。
  }
  return { ok: false };
}

/** 一句前缀，用来把「服务端的业务错误」与「连不上」区分开。 */
const SERVE_FAILURE_PREFIX = 'searchfuse service error: ';

/** 把服务端的错误正文转成宿主可读的消息。 */
function describeServeFailure(status: number | string, body: string): string {
  let detail = body.trim();
  try {
    const parsed = JSON.parse(body);
    if (isPlainObject(parsed) && typeof parsed.error === 'string') {
      detail = parsed.error;
    }
  } catch {
    // 不是 JSON：正文本身就是那句话。
  }
  return `${SERVE_FAILURE_PREFIX}${status} ${detail.slice(0, 600)}`;
}

async function runCli(args: string[], signal?: AbortSignal): Promise<Bag> {
  const stdout = await fetchOrSpawn(args, signal);
  let parsed: Bag;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`searchfuse produced no JSON: ${stdout.trim().slice(0, 300)}`);
  }
  const entry = Array.isArray(parsed.results) ? parsed.results[0] : undefined;
  if (!entry || typeof entry.summary !== 'string') {
    throw new Error('searchfuse returned an envelope without a usable source entry');
  }
  if (entry.status === 'unavailable') {
    const attempts = (Array.isArray(entry.attempts) ? entry.attempts : [])
      .map((attempt: Bag) => `${attempt.engine}: ${attempt.error ?? 'skipped'}`)
      .join('; ');
    throw new Error(
      `searchfuse could not reach the requested source${attempts ? ` (${attempts})` : ''}. ` +
        'Run `npx @wenaixi/searchfuse doctor` in a terminal to check the engine setup.',
    );
  }
  return entry;
}

/** 把 CLI 的结果条目映射成 seam 的可引用来源结构，顺手丢掉垃圾项。 */
function toSources(items: unknown): Bag[] {
  if (!Array.isArray(items)) {
    return [];
  }
  return items
    .filter((item: Bag) => item && typeof item.url === 'string' && item.url !== '')
    .map((item: Bag) => ({
      url: item.url,
      ...(typeof item.title === 'string' && item.title !== '' ? { title: item.title } : {}),
      ...(typeof item.snippet === 'string' && item.snippet !== '' ? { snippet: item.snippet } : {}),
      ...(typeof item.published_at === 'string' && item.published_at !== ''
        ? { publishedAt: item.published_at }
        : {}),
    }));
}

function renderSearchEvidence(value: Bag): string {
  const lines: string[] = [];
  if (value.status === 'degraded') {
    // `degraded` 现在只表示「融合时有引擎失败」，不再是「用另一个语料库
    // 作答」——X 搜索移除后已经不可能有第二个语料库。早先这里打印
    // 「X 不可达，这是二手证据」，于是任一引擎超时就把一份完全一手、来自
    // 其余健康引擎的融合结果降格成「间接证据」，模型可能因此弃用。
    //
    // 不再断言「二手」，只说明它是不完整的：读者需要知道少了几路来源，
    // 但不需要（也不应该）据此降低对已有结果的信任。
    const failed = Array.isArray(value.attempts)
      ? value.attempts.filter((a: Bag) => a && a.ok === false)
      : [];
    const detail =
      failed.length > 0
        ? failed
            .map((a: Bag) => `${a.engine}${typeof a.error === 'string' && a.error !== '' ? `: ${a.error}` : ''}`)
            .join('; ')
        : '';
    lines.push(
      `[Incomplete: ${failed.length > 0 ? failed.length : 'some'} engine(s) did not answer this run${
        detail !== '' ? ` (${detail})` : ''
      }. The results below come from the engines that did.]`,
    );
  }
  lines.push(value.summary);
  const items = value.items ?? [];
  if (items.length > 0) {
    lines.push('', 'Results:');
    items.forEach((item: Bag, index: number) => {
      const dated = item.published_at ? ` (${item.published_at})` : '';
      lines.push(`${index + 1}. ${item.title}${dated} — ${item.url}`);
      if (item.snippet) {
        lines.push(`   ${item.snippet}`);
      }
    });
  }
  const uncertainty = value.uncertainty ?? [];
  if (uncertainty.length > 0) {
    lines.push('', `Uncertain: ${uncertainty.join('; ')}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 设置卡片，宿主这一半：它读写 ~/.searchfuse/config.json，也就是 CLI 编辑的
// 同一个文件，所以在浏览器里设的密钥，就是其他每个 harness 用的密钥。浏览器
// 永远收不到密钥本身，只会收到「有没有存过」。
// ---------------------------------------------------------------------------

/** 配置提升为独立工具的每个引擎，按它们注册时的名字。每次新鲜读取，使保存的
 * 改动在下一次加载时生效。 */
async function engineToolNames(): Promise<string[]> {
  try {
    const config = await migratedConfigView(readModsearchConfig());
    // **判据必须与 registerEngineTools 逐字一致。**
    //
    // 早先这里遍历的是原始文件条目，按该条目自身的 `expose.tool` 与
    // `enabled` 判断；而注册那边用 `fileSettingsFor` 做了别名合并。别名
    // 分条写配置时两者不等价：`{"exa":{"expose":{"tool":true}},
    // "Exa":{"toolName":"kagi_search"}}` 在那边注册成 `kagi_search`，
    // 在这边却只算出 `exa_search`——于是保留名单里没有真实工具名，
    // MCP 服务器可以抢注 `kagi_search`。
    const names: string[] = [];
    const pin = canonicalEngine(config.engine);
    for (const engine of CARD_ENGINES) {
      const rawSettings = fileSettingsFor(engine, config);
      const expose = isPlainObject(rawSettings.expose) ? (rawSettings.expose as Bag) : {};
      // 与卡片（client.ts 的 exposeState）和 src/config.ts 的 exposeOf 同一判据：
      // 手写的 "true" / "false" 字符串也要归一。只认严格 true 时，卡片显示
      // 「独立工具已开」而这里根本不建工具，热重载签名也认为没变。
      if (coerceBoolean(expose.tool) !== true) continue;
      if (!engineEnabled(engine, rawSettings, pin)) continue;
      names.push(
        typeof rawSettings.toolName === 'string' && rawSettings.toolName.trim() !== ''
          ? rawSettings.toolName.trim()
          : `${engine}_search`,
      );
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * 卡片提供的引擎，顺序与浏览器半边的 ENGINES 及路由基准顺序
 * （src/providers/index.ts 的 ROLE_PREFERENCE.search）一致。
 * dshPlugin.test.ts 有一道 lockstep 门禁守着两份清单逐项相等。
 */
const CARD_ENGINES = [
  'firecrawl',
  'keenable',
  'anysearch',
  'youcom',
  'antigravity-cli',
  'tavily',
  'exa',
];
/** 需要 API 密钥的引擎。 */
const KEYED_ENGINES = ['tavily', 'exa', 'firecrawl', 'keenable', 'anysearch'];
/**
 * 需要 `baseURL` 的引擎：它们都要一个对端主机来通信，而这份清单与需要密钥
 * 的那组分开校验，所以一次卡片保存不会把 API 密钥写到跟它毫无关系的引擎上。
 */
const ENDPOINT_ENGINES = [...KEYED_ENGINES];
/**
 * 一次运行真的会读取其 `model` 设置的引擎。其余引擎不显示这个字段，而不是
 * 显示一个背后什么都没有的输入框：HTTP 引擎（tavily、exa、firecrawl、
 * keenable、anysearch）、youcom 与只做抓页的 native 都不读它。
 */
const MODEL_ENGINES = ['antigravity-cli'];
/**
 * 默认不激活的引擎，与 `src/config.ts` 的 `OFF_UNLESS_ENABLED` 是一份跨端
 * 副本：本文件是手写 JavaScript，不能 import TypeScript 源码。
 * `dshPlugin.test.ts` 有一条 lockstep 断言两边一致。
 *
 * 它们仍然出现在卡片上，用户可以逐个打开；而 `doctor` 照样报告它们是否存在，
 * 所以「装了吗」和「开着吗」是两个可以分开看的答案。
 */
const DEFAULT_OFF_ENGINES = ['antigravity-cli'];
/**
 * 所有被接受的拼写，与 src/config.ts 里的 CANONICAL_ENGINE 对应。用别名保存
 * 的设置就是同一个引擎的设置，所以卡片必须在它们本来所在的地方读写。
 */
const ENGINE_ALIASES = {
  antigravity: 'antigravity-cli',
  agy: 'antigravity-cli',
};
/**
 * 按字段覆盖文件值的环境变量，与 src/config.ts 的 ENV_BINDINGS 对应。一张
 * 只读文件的卡片，对一个通过环境变量导出密钥的容器会显示空表单，并把一个
 * 正常工作的引擎报告成未配置。
 */
const ENGINE_ENV_BINDINGS = {
  tavily: { apiKey: 'TAVILY_API_KEY', baseURL: 'TAVILY_BASE_URL' },
  exa: { apiKey: 'EXA_API_KEY', baseURL: 'EXA_BASE_URL' },
  firecrawl: { apiKey: 'FIRECRAWL_API_KEY', baseURL: 'FIRECRAWL_BASE_URL' },
  keenable: { apiKey: 'KEENABLE_API_KEY', baseURL: 'KEENABLE_BASE_URL' },
  anysearch: { apiKey: 'ANYSEARCH_API_KEY', baseURL: 'ANYSEARCH_BASE_URL' },
};

/** 一个存储名所指的规范引擎；它什么都不指时返回 ''。 */
function canonicalEngine(name: unknown): string {
  if (typeof name !== 'string') {
    return '';
  }
  const trimmed = name.trim().toLowerCase();
  if (CARD_ENGINES.includes(trimmed)) {
    return trimmed;
  }
  // 只查自有属性：裸下标会走原型链，于是 "constructor" 会以一个函数的身份
  // 返回来，并被当成一个引擎。
  return Object.hasOwn(ENGINE_ALIASES, trimmed)
    ? (ENGINE_ALIASES as Bag)[trimmed]
    : '';
}

/** 只认 JSON 对象：null、数组和原型上的成员都不算设置。 */
function isPlainObject(value: unknown): value is Bag {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 对齐 CLI 对手改布尔值的处理方式，但不迁移文件。 */
function coerceBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return undefined;
}

/**
 * 这个引擎此刻是开着的吗？
 *
 * 与 `src/config.ts` 的 `engineSettings()` 里那段 OFF_UNLESS_ENABLED 判定
 * 对齐：未设置 `enabled` 时，名单里的引擎算关，其余算开；显式写下的值永远
 * 压过默认。宿主半边必须自己判一遍，因为它不能 import TypeScript 源码，而
 * 判错一次就是「卡片上打开的引擎其实从来没被用过」。
 */
function engineEnabled(name: string, settings: Bag = {}, pin = ''): boolean {
  const explicit = coerceBoolean(settings.enabled);
  if (explicit !== undefined) {
    return explicit;
  }
  // 钉住首选引擎本身就是一种表态，与 src/config.ts 的 engineSettings() 同源：
  // 被 chosenEngine 钉住的引擎即使默认关闭，路由也真的会用它。卡片若仍显示
  // 关闭，就会出现「路由在用、开关却关着、独立工具也不注册」的三方矛盾。
  if (pin !== '' && name === pin) {
    return true;
  }
  return !DEFAULT_OFF_ENGINES.includes(name);
}

/** 逗号分隔的 API 密钥值里是否至少含一个真实密钥。 */
function hasApiKeys(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value
      .split(',')
      .map((key) => key.trim())
      .some((key) => key !== '')
  );
}

/** ~/.searchfuse/config.json，每个 harness 共用的那一个文件。 */
function modsearchConfigPath() {
  // 与 src/config.ts 的 DIR_NAME 保持一致。这里曾返回 `.modsearch`，
  // 于是冲突：CLI 读写 `.searchfuse`，卡片读写 `.modsearch`，同一段注释
  // 却写着 `.searchfuse`。两个路径各存一份配置，改一边另一边看不到。
  return join(homedir(), '.searchfuse', 'config.json');
}

/**
 * 改名前的配置位置，只用于只读回退。
 *
 * 新路径不存在而旧路径还在，说明用户还没跑过会迁移的 CLI/kernel；
 * 卡片此时若只认新路径，会把用户已保存的引擎与密钥显示成「什么都没有」。
 * 回退只读：保存永远写新路径，旧文件不被触碰。
 */
function legacyModsearchConfigPath() {
  return join(homedir(), '.modsearch', 'config.json');
}

/**
 * 共享配置，原样读出。只有文件不存在才当作空：一个存在却解析不了的文件
 * 是某人的配置，一张把它当作空的卡片会在下次保存时覆盖掉它。
 *
 * 刻意不用 CLI 的 loadConfigFile：那个在读取时会迁移遗留结构，而一次保存
 * 并不是重写用户没要求处理的文件的时机。卡片不拥有的东西，它就不碰。
 */
function readModsearchConfig() {
  const file = modsearchConfigPath();
  let source = file;
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if (caughtCode(error) !== 'ENOENT') {
      throw new Error(`cannot read ${file}: ${caughtMessage(error)}`);
    }
    // 新路径还没有：只读回退到旧目录，别让改名前的配置在卡片上凭空消失。
    source = legacyModsearchConfigPath();
    try {
      raw = readFileSync(source, 'utf8');
    } catch (legacyError) {
      if (caughtCode(legacyError) === 'ENOENT') {
        return {};
      }
      throw new Error(`cannot read ${source}: ${caughtMessage(legacyError)}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // 不拼 JSON.parse 的原始消息：V8 会引用输入片段（前后各 10 个字符），
    // 配置里粘着密钥时那正是它的一部分。dsh 侧不能 import src/ 的脱敏规则，
    // 复制一份又会漂移，所以只说文件坏了，原文让用户自己打开文件看。
    throw new Error(`${source} is not valid JSON. Fix or delete the file.`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${source} does not hold a JSON object`);
  }
  return parsed;
}

/**
 * 旧形状配置的只读视图。
 *
 * 与运行时 loadConfigFile 是同一个迁移函数（src/config.ts 的
 * migrateLegacyConfig），通过它的构建产物 dist/config-view.js 在运行期加载：
 * dsh 侧不能 import src/，复制一份判据又会漂移。
 *
 * 只在深拷贝上跑。卡片拥有的只是「显示」，绝不把迁移结果写回文件：
 * 用户没要求处理的旧结构，不该因为打开一次卡片或保存一次别的字段就被改写成
 * 新形状。
 */
async function migratedConfigView(config: Bag): Promise<Bag> {
  if (!isPlainObject(config)) {
    return {};
  }
  const copy = JSON.parse(JSON.stringify(config)) as Bag;
  try {
    // @ts-expect-error -- 生成的 JS 模块没有类型声明
    const mod = (await import('../dist/config-view.js')) as {
      migrateLegacyConfig: (raw: Bag) => Bag;
    };
    return mod.migrateLegacyConfig(copy) as Bag;
  } catch {
    // 产物缺失（未构建的开发树）时退回原样：卡片显示旧形状，总比整张渲染失败好。
    return config;
  }
}

/** 持有某个引擎设置的文件条目键：它自己的，加上别名。 */
function fileKeysFor(engine: string, config: Bag): string[] {
  const engines = isPlainObject(config.engines) ? config.engines : {};
  return Object.keys(engines).filter((key) => canonicalEngine(key) === engine);
}

/**
 * 某个引擎的文件设置，别名条目按 CLI 的方式合并：按文件顺序，所以靠后的
 * 条目胜出，正是 migrateLegacyConfig 折叠它们的方式。
 */
function fileSettingsFor(engine: string, config: Bag): Bag {
  const engines = (isPlainObject(config.engines) ? config.engines : {}) as Bag;
  let settings: Bag = {};
  for (const key of fileKeysFor(engine, config)) {
    if (isPlainObject(engines[key])) {
      settings = { ...settings, ...engines[key] };
    }
  }
  return settings;
}

/**
 * 原始配置的旧 `providers` 段里是否有这个引擎的对象条目。
 * 旧段会被迁移折叠进 `engines`；要覆盖它显式写下的 `enabled:false`，保存时
 * 必须在新段写显式 `enabled:true`，不能只删覆盖键。别名按 canonicalEngine 对齐。
 */
function legacyProvidersHave(engine: string, config: Bag): boolean {
  const providers = isPlainObject(config.providers) ? (config.providers as Bag) : {};
  return Object.keys(providers).some(
    (key) => canonicalEngine(key) === engine && isPlainObject(providers[key]),
  );
}

/** 某个引擎的环境设置，按字段，与 engineSettings 应用它们的方式一致。 */
function envSettingsFor(engine: string, env: NodeJS.ProcessEnv = process.env): Bag {
  const settings: Bag = {};
  const bindings = (Object.hasOwn(ENGINE_ENV_BINDINGS, engine)
    ? (ENGINE_ENV_BINDINGS as Bag)[engine]
    : {}) as Bag;
  for (const [field, variable] of Object.entries(bindings)) {
    const raw = env[variable as string];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value !== '' && (field !== 'apiKey' || hasApiKeys(value))) {
      settings[field] = value;
    }
  }
  return settings;
}

/**
 * 默认 MCP 集合。与 `src/config.ts` 的 `DEFAULT_MCP` 是同一份事实。
 *
 * dsh 侧不能 import src（tsconfig.dsh.json 只编译两个入口），所以两边各存
 * 一份；`src/mcpDefaults.parity.test.ts` 对同一组 fixture 断言两个实现输出
 * 相等，防再次漂移。
 */
const DEFAULT_MCP_SERVERS: Bag = {
  context7: { transport: 'streamable-http', url: 'https://mcp.context7.com/mcp' },
  grep: { transport: 'streamable-http', url: 'https://mcp.grep.app' },
};

/**
 * 默认 MCP 与用户配置的合并，规则与 `src/config.ts` 的 `effectiveMcp` 完全一致：
 *
 * - 用户没写 → 用默认（端点升级时自动跟随）
 * - 用户写了同名 → 用户值整体胜出（可以换端点，也可以只写一部分字段）
 * - 用户写 `{ enabled: false }` → 关掉它，从结果里剔除
 * - 用户自己加的 server 也带上，同样剔除 `enabled: false` 的
 *
 * 注册与卡片都必须走这一份判据：两处各判一次正是「卡片说已注册、registry
 * 拿 undefined url 去握手」的来源。
 */
function mergeMcpServers(config: Bag): Bag {
  const configured: Bag = isPlainObject(config.mcp) ? config.mcp : {};
  const merged: Bag = {};
  for (const [name, defaults] of Object.entries(DEFAULT_MCP_SERVERS)) {
    const override = configured[name];
    if (isPlainObject(override) && override.enabled === false) {
      continue;
    }
    merged[name] = isPlainObject(override) ? { ...defaults, ...override } : { ...defaults };
  }
  for (const [name, value] of Object.entries(configured)) {
    if (Object.hasOwn(merged, name)) continue;
    if (!isPlainObject(value)) continue;
    if (value.enabled === false) continue;
    merged[name] = value;
  }
  return merged;
}

/**
 * 卡片被允许知道的内容：每个引擎的端点和模型，外加是否存过密钥以及它来自
 * 哪里，且永远不包括密钥本身。读不到秘密的浏览器泄漏不了秘密，也写不回一个
 * 空白值把它盖掉。
 *
 * 是 async 的：`serve` 段要探一次 `/healthz`，那是网络动作。
 */
async function engineSummary(
  config: Bag = readModsearchConfig(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<Bag> {
  // 卡片与运行时必须对同一份旧配置给出同一解释：运行时读取会迁移旧形状，
  // 卡片若直接读原文件，会显示「自动、无密钥」而搜索却钉住旧引擎并带密钥。
  // 只迁移这里的副本，保存路径（applyCardSettings）仍读原始文件。
  config = await migratedConfigView(config);
  const engines: Bag = {};
  // 钉住的首选引擎：与 engineSettings() 的同一条例外共用。
  const pin = canonicalEngine(config.engine);
  for (const name of CARD_ENGINES) {
    const fromFile = fileSettingsFor(name, config);
    const fromEnv = envSettingsFor(name, env);
    const fileKey = hasApiKeys(fromFile.apiKey);
    const envKey = hasApiKeys(fromEnv.apiKey);
    engines[name] = {
      // 端点与代理都可能带 userinfo（`http://user:pass@host`），而这份摘要
      // 会进浏览器 DOM 与截图。只下发掩码后的形态：客户端拿它做比较与展示
      // 都足够，凭据一个字都不该离开宿主进程。
      baseURL: maskUrlCredentials(
        fromEnv.baseURL ?? (typeof fromFile.baseURL === 'string' ? fromFile.baseURL : ''),
      ),
      model: typeof fromFile.model === 'string' ? fromFile.model : '',
      hasKey: envKey || fileKey,
      // 生效值：「文件里写没写」与「此刻开没开」是两回事，默认关闭的引擎
      // 在文件里往往一个字都没有。卡片要的是后者。
      enabled: engineEnabled(name, fromFile, pin),
      // 曝光矩阵以及随之而来的两个字段。只报告引擎自己的值：代理为空意味着
      // 文件里没有，这就是卡片显示的内容。
      expose: isPlainObject(fromFile.expose) ? fromFile.expose : {},
      proxy: maskUrlCredentials(typeof fromFile.proxy === 'string' ? fromFile.proxy : ''),
      toolName: typeof fromFile.toolName === 'string' ? fromFile.toolName : '',
      // 环境变量里的密钥在运行时压过文件里的密钥，所以一张报告文件密钥的
      // 卡片，会在一次看起来什么也没改的保存之后解释错误的原因。
      keySource: envKey ? 'env' : fileKey ? 'file' : null,
    };
  }
  // MCP server：卡片要能单独给每一个配代理。默认集合（context7/grep）
  // 即使文件里没写也要列出来——用户正是要给它们配代理才需要这张表。
  const mcp: Bag = {};
  const configuredMcp = isPlainObject(config.mcp) ? config.mcp : {};
  const defaultMcp = DEFAULT_MCP_SERVERS;
  const mcpNames = Object.keys(defaultMcp);
  for (const extra of Object.keys(configuredMcp)) {
    if (!mcpNames.includes(extra)) mcpNames.push(extra);
  }
  for (const name of mcpNames) {
    const fromFile = isPlainObject(configuredMcp[name]) ? configuredMcp[name] : {};
    const fromDefault = defaultMcp[name] || {};
    const enabled = fromFile.enabled !== false;
    mcp[name] = {
      // 同引擎端点：MCP 的 url 也可能内嵌凭据，浏览器只需要可读的主机部分。
      url: maskUrlCredentials(
        typeof fromFile.url === 'string' && fromFile.url !== '' ? fromFile.url : fromDefault.url || '',
      ),
      transport: typeof fromFile.transport === 'string' ? fromFile.transport : 'streamable-http',
      // 三态代理：'' = 跟随环境变量，'direct' = 直连，URL = 用该代理。
      // 空串与「没配」必须区分，所以文件里的 null 报成 'direct'。
      // URL 形态同样先打码：代理可能带 userinfo 凭据，而客户端会把它渲染
      // 进 placeholder，与 url 字段是同一条脱敏承诺。
      proxy:
        fromFile.proxy === null
          ? 'direct'
          : typeof fromFile.proxy === 'string'
            ? maskUrlCredentials(fromFile.proxy)
            : '',
      enabled,
      // 文件里没写这一项：卡片要标「默认」，并知道保存时是新建还是改已有的。
      isDefault: Object.hasOwn(configuredMcp, name) === false,
    };
  }

  return {
    // 三种状态分开：钉在某个引擎上、由它的某个别名钉住（按规范名报告），
    // 或者根本没有钉住，也就是由引擎链按可用性挑选。
    engine: canonicalEngine(config.engine),
    engines,
    keyed: KEYED_ENGINES,
    endpoints: ENDPOINT_ENGINES,
    models: MODEL_ENGINES,
    mcp,
    // 卡片要展示拖动排序与「聚合/退避」选择，所以两者都得下发。
    //
    // 顺序下发的是文件里写的那份**原始名单**，不是补齐后的完整顺序：卡片要
    // 区分「用户亲手排过的」与「从没排过的」，补全之后就看不出来了。卡片
    // 自己知道全部引擎是谁，补齐是它的事。
    engineOrder: Array.isArray(config.aggregate?.engineOrder)
      ? config.aggregate.engineOrder.filter((name: unknown) => typeof name === 'string')
      : [],
    // 与 src/config.ts 的 aggregateMode() 同一判据：大小写与空白都容忍。
    // 早先这里是 `config.aggregate?.mode === 'rrf'`，文件写 'RRF' 或 ' rrf '
    // 时后端按融合跑、卡片却显示退避模式——判据漂移是本仓的复发缺陷。
    // dsh 侧不能 import src（tsconfig.dsh.json 只编译两个入口），所以复制语义。
    aggregateMode:
      typeof config.aggregate?.mode === 'string' &&
      config.aggregate.mode.trim().toLowerCase() === 'rrf'
        ? 'rrf'
        : 'chain',
    // 宿主接入状态：卡片要显示「omp / Claude Code 现在接上了没」，
    // 而这件事只能靠看文件回答，没有任何宿主提供查询接口。
    //
    // 与 `hosts.<name>.enabled` 分开报告是对的：开关是「想不想接」，
    // 状态是「实际接上了没」。两者不同步正是最需要被看见的故障——
    // 开关写着 true、文件却没装，或者反过来。
    hosts: hostStatuses(config),
    // 本地服务在不在。它决定 Claude Code 与 omp 的搜索走 HTTP 还是退回
    // spawn 子进程，而那条降级路径用户完全感知不到——只在日志里留一条
    // ENOENT。所以卡片必须把它报出来。
    serve: await serveStatus(),
  };
}

/**
 * 把一次卡片提交应用到共享文件。只有卡片的三个关注点能动：引擎偏好、被点名
 * 的那个引擎自己的密钥、端点和模型，以及自动参与。`bin`、
 * `allowPrivateNetwork`、`cooldown` 和 `keylessFetch` 只留给 CLI，其余每个
 * 键都原样抄过去。
 *
 * 缺失或空的 `apiKey` 不动已存的那一个：卡片从不收到密钥，所以它也绝不能被
 * 一个它自己显示出来的空白字段给清掉。
 */
function applyCardSettings(patch: Bag): void {
  const config = readModsearchConfig();
  if (patch?.engine !== undefined) {
    const pin = typeof patch.engine === 'string' ? patch.engine.trim() : '';
    if (pin === '') {
      // 空串是 CLI 自己表示「自动」的拼法，不是一个缺失的值。
      config.engine = '';
    } else {
      // 与 src/config.ts 的 engine 分支同判据：只有抓页角色的引擎不能被钉成
      // 搜索首选。dsh 侧不能 import TS 源码，所以这是一份跨端小副本；native
      // 是本包唯一的纯抓页引擎。
      const FETCH_ONLY_ENGINES = ['native'];
      if (FETCH_ONLY_ENGINES.includes(pin.trim().toLowerCase())) {
        throw new Error(
          `${pin.trim()} cannot search: it only fetches pages. Pick a search engine.`,
        );
      }
      const engine = canonicalEngine(pin);
      if (!CARD_ENGINES.includes(engine)) {
        throw new Error(`unknown engine: ${patch.engine}`);
      }
      config.engine = engine;
    }
  }
  // 拖动排序写回：整份名单替换，而不是逐项追加。
  //
  // 顺序就是它本来的样子，不能用 merge 语义：把 A 拖到 B 前面，本质上是
  // 「A 和 B 的相对位置变了」，而任何只增不减的合并都表达不了这一点。
  // 名单过长的部分被截掉，重复项去重，未知引擎名直接拒绝 —— 它只可能来自
  // 一个过期的卡片，而静默丢弃会让用户看着屏幕上的顺序与文件里的不符。
  if (patch?.engineOrder !== undefined) {
    if (!Array.isArray(patch.engineOrder)) {
      throw new Error('engineOrder must be an array of engine names');
    }
    const seen = new Set<string>();
    const order: string[] = [];
    for (const raw of patch.engineOrder) {
      const engine = canonicalEngine(raw);
      if (!CARD_ENGINES.includes(engine)) {
        throw new Error(`unknown engine in engineOrder: ${String(raw)}`);
      }
      // 重复项保留第一次出现的位置，不报错：拖动实现里重复态是中间态，
      // 用户没有为此做错什么。
      if (seen.has(engine)) continue;
      seen.add(engine);
      order.push(engine);
    }
    if (order.length === 0) {
      // 空名单等于「没排过」，删键而不是写一个空数组：后者在文件里看起来
      // 像一次刻意的设置，而它其实只是用户把卡片收了起来。
      if (config.aggregate !== undefined) {
        delete config.aggregate.engineOrder;
        if (Object.keys(config.aggregate).length === 0) delete config.aggregate;
      }
    } else {
      config.aggregate = Object.assign({}, config.aggregate, { engineOrder: order });
    }
  }
  // 聚合与退避二选一。写 'chain' 或 'rrf' 都落成显式值；'chain' 是默认，
  // 但删键与写键的读回结果相同，写显式值让文件自己说明当前行为。
  if (patch?.aggregateMode !== undefined) {
    const mode = patch.aggregateMode;
    if (mode !== 'rrf' && mode !== 'chain') {
      throw new Error(`aggregateMode must be "rrf" or "chain", got: ${String(mode)}`);
    }
    config.aggregate = Object.assign({}, config.aggregate, { mode });
  }
  // 宿主开关。卡片只能改自己属于的那两个宿主；dsh 由「插件有没有被加载」
  // 表达，不是这里的一个布尔值。
  //
  // 这里只写配置，不触发 hosts sync：卡片是浏览器的，它没有权限去装文件，
  // 也不该在用户点「保存」时顺手改另一个 harness 的目录。落地的动作仍然由
  // `searchfuse hosts sync` 负责，卡片上的「需要更新」提示指向它。
  if (patch?.hostEnabled !== undefined) {
    if (!isPlainObject(patch.hostEnabled)) {
      throw new Error('hostEnabled must be an object');
    }
    for (const [name, value] of Object.entries(patch.hostEnabled as Bag)) {
      if (name !== 'claudeCode' && name !== 'omp') {
        throw new Error(`unknown host: ${name}`);
      }
      if (typeof value !== 'boolean') {
        throw new Error(`hosts.${name}.enabled must be true or false`);
      }
      config.hosts = Object.assign({}, config.hosts, {
        [name]: Object.assign({}, (config.hosts as Bag)?.[name], { enabled: value }),
      });
    }
  }
  // 引擎字段一次编辑一个引擎，由 `target` 点名。缺失意味着这次保存没有碰任何
  // 引擎设置，这正是「只改钉住项」的保存的样子。
  if (patch?.target !== undefined) {
    const engine = canonicalEngine(patch.target);
    if (!CARD_ENGINES.includes(engine)) {
      throw new Error(`unknown engine: ${patch.target}`);
    }
    if (!KEYED_ENGINES.includes(engine) && patch.apiKey !== undefined) {
      throw new Error(`${engine} takes no API key`);
    }
    if (!ENDPOINT_ENGINES.includes(engine) && patch.baseURL !== undefined) {
      throw new Error(`${engine} takes no base URL`);
    }
    if (!MODEL_ENGINES.includes(engine) && patch.model !== undefined) {
      throw new Error(`${engine} takes no model setting`);
    }
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    // 写到读取时真正生效的位置：持有该引擎设置的最后一个条目，就是合并时
    // 胜出的那个，所以用别名保存的密钥是被更新，而不是被一份 CLI 永远读不到
    // 的第二份副本遮蔽。
    const holders = fileKeysFor(engine, config);
    const target = holders.length > 0 ? holders[holders.length - 1] : engine;
    config.engines = { ...config.engines };
    if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
      throw new Error(`the "engines.${target}" entry of the config file is not an object`);
    }
    const settings = { ...config.engines[target] };
    if (patch.baseURL !== undefined) {
      const baseURL = typeof patch.baseURL === 'string' ? patch.baseURL.trim() : '';
      if (baseURL === '') {
        // 空串取消这个覆盖，回到官方端点。
        delete settings.baseURL;
      } else if (!/^https?:\/\//i.test(baseURL)) {
        // CLI 应用的也是同一条规则，理由也一样：这个主机会收到该引擎的 API
        // 密钥。
        throw new Error(
          `invalid base URL: ${maskUrlCredentials(baseURL)}. Use a full http(s) URL, e.g. https://api.example.com`,
        );
      } else {
        assertNotMaskedUrl(baseURL, 'base URL');
        settings.baseURL = baseURL;
      }
    }
    if (patch.model !== undefined) {
      const model = typeof patch.model === 'string' ? patch.model.trim() : '';
      if (model === '') {
        delete settings.model;
      } else {
        settings.model = model;
      }
    }
    const apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : '';
    if (apiKey !== '') {
      settings.apiKey = apiKey;
    }
    // 空白的代理字段是「别动它」，不是「清掉它」：对代理保存在文件里的引擎，
    // 卡片显示的是空字段，所以把空白当成删除，会抹掉用户从没看见过的值。要
    // 故意移除代理，用 CLI 的 `config set <engine>.proxy ""`。
    if (typeof patch.proxy === 'string' && patch.proxy.trim() !== '') {
      const proxy = patch.proxy.trim();
      if (!isValidProxyValue(proxy)) {
        throw new Error(
          `invalid proxy: ${maskUrlCredentials(proxy)}. Use "direct", "none", or a full http(s) URL such as http://127.0.0.1:7890`,
        );
      }
      assertNotMaskedUrl(proxy, 'proxy');
      settings.proxy = proxy;
    }
    // 曝光矩阵。缺失意味着这次保存没有碰它。
    if (isPlainObject(patch.expose)) {
      const aggregate = coerceBoolean(patch.expose.aggregate);
      const tool = coerceBoolean(patch.expose.tool);
      const next: Bag = {};
      if (aggregate !== undefined) {
        next.aggregate = aggregate;
      }
      if (tool !== undefined) {
        next.tool = tool;
      }
      if (Object.keys(next).length > 0) {
        settings.expose = { ...(isPlainObject(settings.expose) ? settings.expose : {}), ...next };
      }
    }
    if (typeof patch.toolName === 'string' && patch.toolName.trim() !== '') {
      const name = patch.toolName.trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        throw new Error(
          `invalid tool name: ${name}. Use 1-64 characters of A-Z, a-z, 0-9, _ or -`,
        );
      }
      settings.toolName = name;
    }
    config.engines[target] = settings;
  }
  // 自动路由授权。缺失意味着这次保存没有碰引擎链。`true` 移除覆盖项，因为
  // 启用是内置默认值。文件中只需要存在「退出」这一种状态。
  if (isPlainObject(patch?.enabled)) {
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error('the "engines" section of the config file is not an object');
    }
    config.engines = { ...config.engines };
    for (const engine of CARD_ENGINES) {
      const enabled = patch.enabled[engine];
      if (typeof enabled !== 'boolean') {
        continue;
      }
      const holders = fileKeysFor(engine, config);
      // 默认关闭的引擎，或旧 providers 段已有同名条目的引擎：启用（true）时
      // 必须写显式 enabled:true，否则旧段的 enabled:false 在迁移折叠后仍生效。
      const needsExplicitTrue =
        DEFAULT_OFF_ENGINES.includes(engine) || legacyProvidersHave(engine, config);
      if (enabled) {
        // **没有任何文件条目时，默认关闭的引擎要新建一条显式 true。**
        //
        // holders 为空时下面的循环一次都不执行；而客户端打开开关只发
        // `enabled[name]`，不带 target。DEFAULT_OFF_ENGINES 的引擎在空配置下
        // 被勾选开启，就会「保存成功、摘要仍 enabled:false、开关弹回」。
        // 下面那段只覆盖条目已存在的情形。
        if (holders.length === 0 && needsExplicitTrue) {
          if (config.engines[engine] !== undefined && !isPlainObject(config.engines[engine])) {
            throw new Error(`the "engines.${engine}" entry of the config file is not an object`);
          }
          config.engines[engine] = {
            ...(isPlainObject(config.engines[engine]) ? config.engines[engine] : {}),
            enabled: true,
          };
        }
        // 移除每一个别名上的覆盖。只删最后一个，可能暴露出更早的
        // `enabled: false`，而合并后的配置会把它读进去。
        for (const holder of holders) {
          if (!isPlainObject(config.engines[holder])) {
            throw new Error(`the "engines.${holder}" entry of the config file is not an object`);
          }
          const settings = { ...config.engines[holder] };
          delete settings.enabled;
          // **默认关闭的引擎必须写显式 true，不能只删键。**
          //
          // `engineEnabled` 在文件里没有显式值时回落到
          // `!DEFAULT_OFF_ENGINES.includes(name)`，对 antigravity-cli 就是
          // false。只删覆盖项的话，用户打开开关、保存、开关立刻弹回关闭，
          // 反复点也打不开——Web 用户没有终端去手写 `enabled: true`。
          if (needsExplicitTrue) {
            settings.enabled = true;
          }
          if (Object.keys(settings).length === 0) {
            delete config.engines[holder];
          } else {
            config.engines[holder] = settings;
          }
        }
        continue;
      }
      const target = holders.length > 0 ? holders[holders.length - 1] : engine;
      if (config.engines[target] !== undefined && !isPlainObject(config.engines[target])) {
        throw new Error(`the "engines.${target}" entry of the config file is not an object`);
      }
      config.engines[target] = { ...config.engines[target], enabled: false };
    }
  }

  // MCP server 的编辑：一个 patch 只碰一个 server，由 `mcpTarget` 点名。
  // 与引擎一样，缺失意味着这次保存没碰 MCP。
  if (patch?.mcpTarget !== undefined) {
    const mcpName = typeof patch.mcpTarget === 'string' ? patch.mcpTarget.trim() : '';
    if (mcpName === '') {
      throw new Error('mcpTarget must be a non-empty server name');
    }
    // server 名会成为工具名的一部分，合法字符集与 MCP 配置层一致。
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(mcpName)) {
      throw new Error(`invalid MCP server name: ${mcpName} (use A-Za-z0-9_- up to 32)`);
    }
    if (config.mcp !== undefined && !isPlainObject(config.mcp)) {
      throw new Error('the "mcp" section of the config file is not an object');
    }
    const existing = isPlainObject(config.mcp) && isPlainObject(config.mcp[mcpName]) ? config.mcp[mcpName] : {};

    const next = { ...existing };

    if (patch.mcpUrl !== undefined) {
      const url = typeof patch.mcpUrl === 'string' ? patch.mcpUrl.trim() : '';
      if (url !== '') {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error(`invalid MCP url: ${url}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`invalid MCP url: ${url} (use http or https)`);
        }
        assertNotMaskedUrl(url, 'MCP url');
      }
      if (url === '') {
        // 空串：如果这是默认项且原本没有文件条目，就不必写一个空 url。
        Reflect.deleteProperty(next, 'url');
      } else {
        next.url = url;
      }
    }

    if (patch.mcpTransport !== undefined) {
      const transport = typeof patch.mcpTransport === 'string' ? patch.mcpTransport.trim() : '';
      if (transport !== '' && transport !== 'streamable-http') {
        throw new Error(`unsupported MCP transport: ${transport} (only streamable-http)`);
      }
      if (transport === '') Reflect.deleteProperty(next, 'transport');
      else next.transport = transport;
    }

    // 代理三态。这里是「文件里存什么」的决定点：
    //   ''       → 删掉 proxy（跟随环境变量）
    //   'direct' → 存 null（显式直连）
    //   其它     → 必须是合法 http(s) URL
    if (patch.mcpProxy !== undefined) {
      const rawProxy = typeof patch.mcpProxy === 'string' ? patch.mcpProxy.trim() : '';
      if (rawProxy === '') {
        Reflect.deleteProperty(next, 'proxy');
      } else if (rawProxy === 'direct' || rawProxy === 'none') {
        next.proxy = null;
      } else {
        let parsedProxy: URL;
        try {
          parsedProxy = new URL(rawProxy);
        } catch {
          throw new Error(`invalid MCP proxy: ${rawProxy}`);
        }
        if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
          throw new Error(`invalid MCP proxy: ${rawProxy} (use http or https)`);
        }
        assertNotMaskedUrl(rawProxy, 'MCP proxy');
        next.proxy = rawProxy;
      }
    }

    if (patch.mcpEnabled !== undefined) {
      next.enabled = patch.mcpEnabled !== false;
    }

    config.mcp = { ...(isPlainObject(config.mcp) ? config.mcp : {}), [mcpName]: next };
  }

  writeConfigFile(config);
}

/**
 * 按 src/config.ts 写配置的方式写回：在同目录下新建一个 0600 权限的文件，再
 * 改名就位。writeFileSync 的 mode 只在它「创建」文件时生效，所以重写一个已存在
 * 的 0644 配置，会让新密钥以全局可读的权限落地，直到 chmod 才收紧。
 */
function writeConfigFile(config: Bag): void {
  const file = modsearchConfigPath();
  // 这里的符号链接会穿透到它指向的任何地方去写，所以直接拒绝而不是跟随：
  // CLI 写的是真实文件，别的形态都是这张卡片不该默默接受的安排。
  try {
    if (lstatSync(file).isSymbolicLink()) {
      throw new Error(`${file} is a symlink; edit the file it points at instead`);
    }
  } catch (error) {
    if (caughtCode(error) !== 'ENOENT') {
      throw error;
    }
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tmp = join(dir, `.config.${unique}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // 改名失败才是值得报告的那个错误
    }
    throw error;
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    // 在没有 POSIX 权限位的平台上尽力而为
  }
  // 回读一次并与刚写的对象逐键比对。
  //
  // 不回读的写入是「乐观写」：配额、只读挂载、杀毒软件拦截都可能让
  // rename 之后的文件不是我们以为的那份内容，而卡片会照常显示「保存
  // 成功」——用户以为密钥存进去了，下一次搜索才报未配置。
  let written: unknown;
  try {
    written = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (error) {
    throw new Error(`config write did not land at ${file}: ${caughtMessage(error)}`);
  }
  const expected = JSON.parse(JSON.stringify(config));
  if (JSON.stringify(written) !== JSON.stringify(expected)) {
    throw new Error(`config write produced different content at ${file}`);
  }
}

/**
 * 卡片自动模式区背后那份只读的就绪清单：这台机器上哪些引擎已经配好了。
 * `doctor --json` 不需要网络也没有配额，就能回答这个问题，所以这条路由拉起
 * 本包自带的 CLI，并从它的 roles 里取出逐引擎的判定。结果短暂缓存，因为一次
 * 探测要付出启动一个进程的代价，而重新展开卡片不该再付一遍；缓存以 CLI 路径
 * 为键，所以不同的二进制就是不同的答案。
 */
const READINESS_TTL_MS = 60_000;
const READINESS_TIMEOUT_MS = 20_000;
/** 只做搜索。 */
const READINESS_ROLES = ['search'];
let readinessCache: { cli: string; at: number; value: Bag } | null = null;
/**
 * 缓存代次。每次卸载插件实例时 +1；在飞探测在入口记录代次，写回缓存前
 * 必须仍然是同一代，否则说明它属于一个已经不存在的实例，直接丢弃。
 */
let readinessEpoch = 0;
/**
 * 最新一代就绪探测的取消器。engineReadiness 把它的 signal 并进超时信号，
 * 卸载时由 disposer abort 它。
 *
 * 槽位只是「最新一代」的登记：disposer 自己持有闭包里的那一个，从不读这里，
 * 所以旧实例的 disposer 不会误杀新实例的探测。
 */
let readinessAbortSlot: AbortController | null = null;

async function engineReadiness() {
  const cli = process.env.MODSEARCH_DSH_CLI || DOCTOR_CLI_PATH;
  const epoch = readinessEpoch;
  if (readinessCache !== null && readinessCache.cli === cli) {
    if (Date.now() - readinessCache.at < READINESS_TTL_MS) {
      return readinessCache.value;
    }
  }
  try {
    // 有界且可中止：卡住的探测会把卡片的展开也卡住，而卡片没有这一区照样
    // 能活。signal 两路合并：20 秒超时，加上插件卸载（abort 会通过 spawn 的
    // signal 真正终止子进程，而不是只让这次等待提前返回）。
    const unload = readinessAbortSlot;
    const { stdout, code } = await run(
      process.execPath,
      [cli, 'doctor', '--json'],
      AbortSignal.any([
        AbortSignal.timeout(READINESS_TIMEOUT_MS),
        ...(unload === null ? [] : [unload.signal]),
      ]),
      childEnv(),
    );
    if (code !== 0) {
      return null;
    }
    const roles = JSON.parse(stdout)?.roles;
    if (!Array.isArray(roles)) {
      return null;
    }
    const found = new Map();
    // 先筛掉非目标角色（如 fetch），再按目标角色优先级排序。否则
    // indexOf('fetch') === -1 会把 fetch 排到 search 前面，卡片就会拿
    // fetch 口径的 ready/keySource 覆盖同一引擎的搜索口径。
    const ordered = [...roles]
      .filter((role) => READINESS_ROLES.includes(role?.role))
      .sort((a, b) => READINESS_ROLES.indexOf(a?.role) - READINESS_ROLES.indexOf(b?.role));
    for (const role of ordered) {
      for (const candidate of Array.isArray(role?.candidates) ? role.candidates : []) {
        const engine = canonicalEngine(candidate?.engine);
        // 一个引擎只按它自己的角色判定一次：firecrawl 在 search 和 fetch 两个
        // 角色下服务、判定还不同，而卡片讲的是搜索。
        if (!CARD_ENGINES.includes(engine) || found.has(engine)) {
          continue;
        }
        found.set(engine, {
          engine,
          role: typeof role.role === 'string' ? role.role : '',
          ready: candidate.ready === true,
          reason: typeof candidate.reason === 'string' ? candidate.reason : '',
          // doctor 的候选带修法提示（如「searchfuse config set ...」）。
          // 卡片会把 reason 与 fix 一起摆出来；这里丢掉它，卡片就只能显示
          // 原因、永远没有可执行的下一步。
          fix: typeof candidate.fix === 'string' ? candidate.fix : undefined,
          keySource: candidate.keySource ?? null,
        });
      }
    }
    const value = CARD_ENGINES.filter((name) => found.has(name)).map((name) => found.get(name));
    if (epoch === readinessEpoch) {
      readinessCache = { cli, at: Date.now(), value };
    }
    return value;
  } catch {
    return null;
  }
}

/**
 * GET /searchfuse/config：上面那份摘要。POST：一次卡片提交。路由显式声明
 * `auth: 'required'`：Host/Origin/Fetch-Metadata 策略与鉴权由宿主 webserver +
 * Connection 的 isTrustedApiRequest 负责（Host 必填且为 loopback/trustedHosts/
 * bind；拒绝 sec-fetch-site: cross-site；Origin 出现须与 Host 同 host:port，
 * scheme 不要求与监听协议一致），随后再鉴权。无 authorize 监听的裸 webServer
 * 下 required 默认 deny 503（fail-closed）。插件不再自持弱平行规则，只保留
 * content-type 415、64 KiB 413、JSON/业务校验 400。
 *
 * 注册表会返回一个 disposer，但不把它绑定到任何人的生命周期上，而服务器的
 * 寿命比本插件长：Plugins 页面会不重启地关掉再打开一个 bundle。用 effect 持有
 * 它，路由就随插件一起走。放任不管的话，它会继续为一个已经关闭的插件提供配置
 * 文件，还让下一次打开变成重复注册。
 */

function isValidProxyValue(value: string): boolean {
  // `system` 与 `direct`/`none` 一样是关键字，不是 URL。它表示「跟随本机
  // 的 http_proxy / no_proxy」；早先这里漏了它，于是卡片无法设置这个唯一
  // 能走代理的取值。大小写不敏感，与 src/util/explicitProxy.ts 一致。
  const lower = value.toLowerCase();
  if (lower === 'direct' || lower === 'none' || lower === 'system') {
    return true;
  }
  if (!/^https?:\/\//i.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.hostname !== '';
  } catch {
    return false;
  }
}

/**
 * 掩掉 URL 里的 userinfo 与所有查询串参数值，保留可读的主机、路径与参数名。
 *
 * 真源是 `src/util/redact.ts` 的 `maskUrlCredentials`；这里是逐语义副本，
 * 因为 `dsh/*.ts` 不能 import `src/`（见 CLAUDE.md「dsh 两个入口现在走 tsc」
 * 一节，跨过去会让整个 src 依赖树被拉进这次编译）。改这里时同步改真源。
 *
 * 判据与真源一致：URL 能解析时，userinfo 重建为 `<scheme>://***@<host>...`，
 * 查询串参数值一律换成 `[redacted]`（无 userinfo 且无查询串时原样返回）；
 * 解析不了时只按 `scheme://...@` 的形态做正则兜底。
 */
function maskedSearch(search: string): string {
  if (search === '') return '';
  return (
    '?' +
    search
      .slice(1)
      .split('&')
      .map((part) => {
        const eq = part.indexOf('=');
        return eq === -1 ? part : `${part.slice(0, eq)}=[redacted]`;
      })
      .join('&')
  );
}

function maskUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url);
    const hasCreds = parsed.username !== '' || parsed.password !== '';
    if (!hasCreds && parsed.search === '') return url;
    // 手工重建而不是改 username/password：URL 序列化会把 [redacted] 这类
    // 字符百分号转义，反而看不懂。
    const auth = hasCreds ? '***@' : '';
    return `${parsed.protocol}//${auth}${parsed.host}${parsed.pathname}${maskedSearch(parsed.search)}${parsed.hash}`;
  } catch {
    // 两个分隔符起步，与真源的 RAW_USERINFO 一致：无斜杠的写法都能解析，
    // 走到这里的只可能是解析不了的形态。
    return url.replace(/^([a-z][a-z0-9+.-]*:[\\/]{2,4})[^\s/?#]*@/i, '$1***@');
  }
}

/**
 * 拒绝把脱敏后的端点原样写回配置。
 *
 * 卡片下发的 baseURL / proxy / MCP url / MCP proxy 是 maskUrlCredentials
 * 之后的形态（userinfo 为 `***@`，查询串值为 `[redacted]`），而客户端把它
 * 当作输入框的初值。用户在它上面改一个字符再保存，字面掩码就会被写进配置，
 * 把真实凭据永久盖掉。后端是最后一道闸：这里拒绝，并提示重填完整 URL 或
 * 保持字段不动。
 *
 * 解析不了的值不在这里判：各字段自己已有前缀 / 协议校验，它们会给出更准确
 * 的错误。
 */
function assertNotMaskedUrl(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return;
  }
  const hasMaskedQuery = Array.from(parsed.searchParams.values()).includes('[redacted]');
  if (parsed.username === '***' || parsed.password === '***' || hasMaskedQuery) {
    throw new Error(
      `${label} still contains the masked credentials (*** or [redacted]) from the settings card. Re-enter the full URL with the real credentials, or leave the field unchanged.`,
    );
  }
}

/**
 * 盯着配置文件，发现改动就回调。
 *
 * 宿主的 profile 重载信号永远不会为这份文件触发——它是插件自己的，不在
 * profile 里。每隔几秒 stat 一次是最便宜的发现办法；文件很小，代价可以忽略。
 *
 * 定时器用 unref 放掉，免得它自己把进程撑住；拆除登记在 ctx 上，所以插件
 * 卸载时不会留下一个还在跑的定时器。回调抛出的东西由调用方自己接住：这个
 * 助手只负责发现改动，不替调用方决定失败该怎么办。
 *
 * @returns 停止监视的函数。正常路径用不到它——ctx 卸载时会自己停掉。
 */
function watchModsearchConfigFile(ctx: any, onChange: () => void): () => void {
  const file = modsearchConfigPath();
  // 判据是 mtimeMs + size 的组合，不是单独 mtime。
  //
  // 只比 mtimeMs 时，「内容变了、长度没变」的保存会漏判：Windows 的文件
  // 时间戳粒度比 POSIX 粗，同一毫秒内两次写入可能拿到相同 mtime。带上
  // size 之后，绝大多数真实编辑至少改动了其中一个维度；剩下的极端情形
  // （同长度且同毫秒）由下一次真正改变大小的写入兜住。
  const fingerprintOf = (): string | undefined => {
    try {
      const stat = statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return undefined;
    }
  };
  // 还没有配置文件：把它当成「什么都没有」，第一次创建就是一次改动。
  let lastFingerprint = fingerprintOf();
  const pollTimer = setInterval(() => {
    // 文件被删掉也是一次值得理会的改动：指纹变成 undefined。
    const fingerprint = fingerprintOf();
    if (fingerprint === lastFingerprint) {
      return;
    }
    lastFingerprint = fingerprint;
    onChange();
  }, CONFIG_POLL_MS);
  if (typeof pollTimer?.unref === 'function') {
    pollTimer.unref();
  }
  const stop = () => {
    clearInterval(pollTimer);
  };
  try {
    ctx.effect(() => () => stop(), 'modsearch: config watch');
  } catch {
    // 一个已经失效的 ctx 没有 fiber 可以挂拆除；定时器会活到进程结束，
    // 这正是宿主对一个从不卸载的插件的处理方式。
  }
  return stop;
}

/**
 * 绑定配置文件 `mcp` 下点名的 MCP 服务器。
 *
 * 两条性质要紧：
 *
 * - 一个服务器连不上，绝不能拖住插件。搜索是产品；MCP 是附加项。每次失败
 *   变一行日志，其余服务器照常注册。
 * - session 活得比本次调用更久（已注册的工具要用它们），所以它们的拆除登记
 *   在 fiber 上。卸载插件会关掉它们。
 *
 * 注册是异步的，而 `apply` 是同步的。工作启动后，等它落定工具才出现；在一台
 * 服务器慢或不可达的机器上，搜索立刻可用，而不是等一个来回之后才可用。
 */
function registerMcpTools(ctx: any): () => Promise<void> {
  let result: Bag | undefined;
  let disposed = false;
  let lastSignature = '';
  let inFlight = false;
  /**
   * 在飞期间又来了一次重载请求。
   *
   * 监视器在 onChange 之前就更新了 lastFingerprint，同一次保存不会再触发
   * 第二遍；没有这个标记，握手期间（最长数十秒）到达的配置变更就被静默
   * 丢弃，工具永远停在旧配置上。
   */
  let dirty = false;
  /** 下一次过签名闸时强制重建（失败重试用：它必须绕开签名比对）。 */
  let force = false;
  /** 失败后的自动重试定时器；null 表示没有排队的重试。 */
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 连接参数指纹。这些字段不决定「哪些工具存在」，却决定「连不连得上、
   * 连到哪、用谁的身份」：只改 headers 或 proxy 也必须重建会话，否则轮换
   * 凭据后旧会话继续跑，故障只表现为 401 或连接错误。
   *
   * headers 的键顺序不影响语义，排序后再序列化；proxy 的三态必须区分
   * （undefined = 跟随环境变量，null = 直连，字符串 = 指定代理）。
   */
  const connectionShape = (server: Bag) => [
    typeof server.transport === 'string' ? server.transport : null,
    typeof server.url === 'string' ? server.url : null,
    typeof server.timeoutMs === 'number' ? server.timeoutMs : null,
    server.proxy === undefined ? '<env>' : server.proxy === null ? '<direct>' : String(server.proxy),
    isPlainObject(server.headers)
      ? Object.entries(server.headers as Bag).sort(([a], [b]) => a.localeCompare(b))
      : null,
  ];

  /** 配置里决定「哪些工具存在」的那一部分。 */
  const signatureOf = (servers: Bag) => {
    const shape = Object.entries(servers)
      .filter(([, server]) => isPlainObject(server))
      .map(([key, rawServer]) => {
        const server = rawServer as Bag;
        return [
          key,
          server.enabled !== false,
          Array.isArray(server.allowTools) ? [...(server.allowTools as unknown[])].sort() : null,
          isPlainObject(server.toolNames) ? Object.entries(server.toolNames as Bag).sort() : null,
          connectionShape(server),
        ];
      })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return JSON.stringify(shape);
  };

  /**
   * 一轮注册结束的统一收口：先归零在途计数，再决定要不要补跑一轮。
   *
   * 每一处提前 return 与收尾都必须走它。单独写 `inFlight = false` 的路径
   * 正是「在飞期间的配置变更被静默丢弃」的来源：监视器已经更新了指纹，
   * 同一次保存不会再触发，不在这里补跑就永远丢了。
   */
  const release = () => {
    inFlight = false;
    if (!dirty || disposed) {
      return;
    }
    dirty = false;
    queueMicrotask(() => {
      settle().catch((error) => {
        console.error(`[searchfuse] mcp reload failed: ${caughtMessage(error)}`);
      });
    });
  };

  const settle = async () => {
    if (inFlight) {
      // 记下这次请求，本轮结束后补跑；绝不能静默丢掉。
      dirty = true;
      return;
    }
    inFlight = true;
    let config: Bag;
    try {
      config = readModsearchConfig();
    } catch (error) {
      console.error(`[searchfuse] mcp skipped: ${caughtMessage(error)}`);
      release();
      return;
    }
    // 与 doctor / CLI 同一个合并点（src/config.ts 的 effectiveMcp）：默认集合
    // 必须在这里补齐。只读 config.mcp 时，默认项在文件里没有条目，用户关一次
    // 再开只会写进 enabled，registry 最终拿 undefined url 去握手。
    const servers = mergeMcpServers(config) as Bag;
    const enabled = Object.entries(servers).filter(
      ([, rawServer]) => isPlainObject(rawServer) && (rawServer as Bag).enabled !== false,
    );
    const signature = signatureOf(servers);
    // 自上一趟以来没有任何变化：已注册的工具正是对这一份配置的应答，替换它们
    // 只会毫无理由地把活着的工具定义删掉再重建。
    //
    // force 是失败重试的通行证：重试期间可能有一轮在飞、且恰好把 lastSignature
    // 写成了新值，只比签名会让这次重试被吞掉。
    if (!force && signature === lastSignature && result !== undefined) {
      release();
      return;
    }
    force = false;

    // 旧的一代先走。旧工具仍被占用时注册新工具，会在同名上冲突，让整趟注册
    // 失败。
    if (result !== undefined) {
      result.disposeTools();
      await result.closeAll().catch(() => undefined);
      result = undefined;
    }
    lastSignature = signature;

    if (enabled.length === 0) {
      release();
      return;
    }
    // 注册表自己产出它要的东西；宿主接受裸 JSON-Schema 定义，所以本插件仍然
    // 不导入任何 @deepseek-ai 包。
    let mod: Bag;
    try {
      // 这是构建产物，随包发布而不在本仓库的编译范围里；它没有 .d.ts，
      // 官方文档也没有承诺导出形状，所以这里显式忽略缺失的声明。
      // @ts-expect-error -- 生成的 JS 模块没有类型声明
      mod = await import('../dist/mcp-registry.js');
    } catch (error) {
      console.error(`[searchfuse] mcp client unavailable: ${caughtMessage(error)}`);
      release();
      return;
    }
    if (disposed) {
      release();
      return;
    }
    try {
      const registered: Bag = await mod.registerMcpServers(ctx, {
        servers: Object.fromEntries(enabled),
        allowTools: collectMcpAllowLists(servers),
        toolNames: collectMcpToolNames(servers),
        // 用户提升为工具的任何引擎：这些名字已经在屏幕上了，一个服务器
        // 悄悄占用其中一个，等于把一个能用的工具换成别人的。
        reservedNames: await engineToolNames(),
      });
      result = registered;
    } catch (error) {
      console.error(`[searchfuse] mcp registration failed: ${caughtMessage(error)}`);
      release();
      return;
    }
    release();
    // 从这一行起，`result` 就是这一代注册的会话；上面的 try/catch 已保证失败
    // 路径提前返回，所以这里用一个局部常量把「可能未定义」收窄掉。
    const session = result as Bag;
    if (disposed) {
      // 插件在它进行中时消失了：它刚注册的工具已经随 fiber 一起拆除，但 session
      // 是这一次调用自己的责任。
      await session.closeAll().catch(() => undefined);
      return;
    }
    for (const report of session.reports) {
      if (report.error) {
        console.error(`[searchfuse] mcp ${report.serverKey}: ${report.error}`);
      }
      // 跳过只记一条信息，不进重试判定：宿主已有同名工具是稳定事实，
      // 每 30 秒重试一次同样的跳过没有任何意义。
      for (const note of report.skipped ?? []) {
        console.error(`[searchfuse] mcp ${report.serverKey}: tool ${note}; skipped`);
      }
    }
    // 有服务端没连上：安排一次稍后的重试。
    //
    // 启动那一刻的网络抖动不该让一个服务端的工具永久消失。签名机制挡的是
    // 「配置没变还重连」，但它也意味着失败之后不会自己再试——用户得改点什么
    // 才会触发下一轮。这里补上自动重试，并给一个足够长的间隔：立刻重试只会
    // 撞上同一个故障，而太长的等待又让恢复显得像卡住了。
    const failed = session.reports.filter((r: Bag) => r.error !== undefined);
    // 这一轮全部连上了：排队中的失败重试已经失去理由。不清它，30 秒后
    // 回调仍会 force 重连，把已经健康的 MCP 会话全量 disposeTools + closeAll。
    if (failed.length === 0 && retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (failed.length > 0 && !disposed && retryTimer === null) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (disposed) {
          return;
        }
        // 清掉签名，让 settle 认为「配置变了」而重新注册：失败的那些服务端
        // 要借此获得第二次机会，而已经连上的会因为同名冲突预先被 disposeTools
        // 拆掉再重建——代价是它们也要重新握手一次，但这是唯一能让两者同时
        // 成立的路径，且只在有失败时才发生。
        //
        // force 额外兜一层：重试被触发时可能还有一轮在飞，那一轮结束时会把
        // lastSignature 写成新值；只靠空签名会被它覆盖，这次重试就白排了。
        force = true;
        lastSignature = '';
        settle().catch((error) => {
          console.error(`[searchfuse] mcp retry failed: ${caughtMessage(error)}`);
        });
      }, MCP_RETRY_DELAY_MS);
      if (typeof retryTimer?.unref === 'function') {
        retryTimer.unref();
      }
    }
  };

  try {
    ctx.effect(() => () => {
      disposed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      result?.closeAll().catch(() => undefined);
    }, 'modsearch: mcp sessions');
  } catch {
    // 一个已经失效的 ctx 没有 fiber 可以把拆除挂上去；于是 session 会活到进程
    // 结束，这正是宿主对一个从不卸载的插件的处理方式。
  }

  // 配置文件是插件自己的，所以宿主的 profile 重载信号永远不会为它触发。监视器
  // 由 apply 统一建一套，这里只把重载入口交出去：MCP 与独立引擎工具读的是同一
  // 份文件，各起一套定时器只会让两边在改动后短暂地看法不一致。
  settle().catch((error) => {
    console.error(`[searchfuse] mcp setup failed: ${error?.message ?? error}`);
  });
  return settle;
}

/** 服务器请求隐藏的 `<serverKey>/<toolName>` 条目。 */
function collectMcpAllowLists(servers: Bag): Bag {
  const allow: Bag = {};
  for (const [key, rawServer] of Object.entries(servers)) {
    const server = rawServer as Bag | undefined;
    if (Array.isArray(server?.allowTools)) {
      allow[key] = (server.allowTools as unknown[]).filter((name) => typeof name === 'string');
    }
  }
  return allow;
}

/** `<serverKey>/<rawName>` 映射到调用方选定的工具名。 */
function collectMcpToolNames(servers: Bag): Bag {
  const names: Bag = {};
  for (const [key, rawServer] of Object.entries(servers)) {
    const server = rawServer as Bag | undefined;
    if (isPlainObject(server?.toolNames)) {
      for (const [raw, chosen] of Object.entries((server.toolNames ?? {}) as Bag)) {
        if (typeof chosen === 'string' && chosen !== '') {
          names[`${key}/${raw}`] = chosen;
        }
      }
    }
  }
  return names;
}

/**
 * 独立引擎工具。
 *
 * 标了 `expose.tool` 的引擎就变成模型能按名字调用的工具，无论它是否也加入
 * 融合答案。这是曝光矩阵的另一半：没有它，「只做独立工具」就配置出一个任何
 * 模型都够不着的引擎。
 *
 * 注册是同步的，而且直接读配置文件，所以配置问题会在加载时暴露，并点名是哪
 * 个文件，而不是变成一个莫名其妙什么都不做的工具。
 */
function registerEngineTools(ctx: any): () => Promise<void> {
  /** 上一轮注册的撤销句柄，以及那一轮对应的配置签名。 */
  const registered: Array<() => void> = [];
  let lastSignature: string | undefined;

  /**
   * 配置里决定「哪些引擎工具存在」的那一部分：名字、引擎、以及开关。
   *
   * 密钥、代理、baseURL 之类刻意不进签名：换一把密钥不该让工具在屏幕上消失
   * 又出现一次，而用户是看着那个列表点下去的。
   */
  const signatureOf = (config: Bag): string => {
    // 抽取出来的每一段都必须与下面注册用的判据逐字一致，否则用户改配置
    // 之后签名认为「没变」而注册那边其实会变——工具于是永远停在旧名字上。
    //
    // 两处必须同源的判据：
    //   - 读设置一律走 fileSettingsFor：它按别名聚合（`exa` 与 `Exa` 是
    //     同一个引擎）。直接读 engines[name] 时，配置写在别名键下会让签名
    //     恒为空，改名永远不触发重建。
    //   - 开关一律走 engineEnabled：默认关闭的引擎（OFF_UNLESS_ENABLED）
    //     在配置文件里没有 enabled 条目时算关。写成 `coerceBoolean(...) !==
    //     false` 会把「没写」算成开，于是「从关到开」这一步签名不变。
    const pin = canonicalEngine(config.engine);
    const shape = CARD_ENGINES.map((name) => {
      const settings = fileSettingsFor(name, config);
      const expose = isPlainObject(settings.expose) ? settings.expose : {};
      return [
        name,
        coerceBoolean(expose.tool) === true,
        engineEnabled(name, settings, pin),
        typeof settings.toolName === 'string' ? settings.toolName.trim() : '',
      ];
    });
    return JSON.stringify(shape);
  };

  const disposeAll = () => {
    for (const undo of registered) {
      try {
        undo();
      } catch {
        // 已经消失的工具不值得当成错误上报。
      }
    }
    registered.length = 0;
  };

  const reload = async (): Promise<void> => {
    let raw: Bag;
    try {
      raw = readModsearchConfig();
    } catch (error) {
      // 配置文件坏了：保留现有工具，而不是先把它们撤掉再发现没东西可注册。
      // 一份写着半截 JSON 的文件不该让模型手里的工具突然消失。
      console.error(`[searchfuse] engine tools reload skipped: ${caughtMessage(error)}`);
      return;
    }
    // 与摘要共用同一个迁移投影：旧 providers 段（含别名、显式 enabled、
    // expose/toolName）注册成工具，与卡片显示的形态一致。
    const config = await migratedConfigView(raw);
    const signature = signatureOf(config);
    if (signature === lastSignature) {
      return;
    }
    // 旧的一代先走：新工具与旧工具同名的场合，同时存在会让整趟注册失败。
    disposeAll();

    const claimed = new Set<string>();
    // 遍历全部已知引擎，而不是只遍历配置文件里那些条目。
    //
    // 用户可以在卡片上给一个默认关闭的引擎（arXiv、antigravity-cli）打开
    // 工具形态；那样一来配置里就有了它的条目。但反过来，一个从没被碰过的
    // 引擎在文件里没有条目，只遍历文件就永远看不到它——而「它此刻是不是
    // 开着」正是签名要比对的东西。
    //
    // 配置里可能用别名写同一个引擎（`exa` / `Exa`），`fileSettingsFor` 会按
    // 别名聚合，所以这里按键查也不会漏。
    const pin = canonicalEngine(config.engine);
    for (const engine of CARD_ENGINES) {
      const rawSettings = fileSettingsFor(engine, config);
      const expose = isPlainObject(rawSettings.expose) ? rawSettings.expose : {};
      if (coerceBoolean(expose.tool) !== true) {
        continue;
      }
      // `enabled: false` 是彻底的总开关，不只是「不参与融合」。用户关掉的引擎
      // 不能再以工具的身份出现：否则这个开关的含义就跟它说的不一样了。
      // 用 engineEnabled 而不是直接查 enabled：默认关闭的引擎从没在文件里
      // 写过 enabled，只查文件等于让它们绕过了这道闸。
      if (!engineEnabled(engine, rawSettings, pin)) {
        continue;
      }
      const name =
        typeof rawSettings.toolName === 'string' && rawSettings.toolName.trim() !== ''
          ? rawSettings.toolName.trim()
          : `${engine}_search`;
      if (claimed.has(name)) {
        console.error(`[searchfuse] engine tool skipped: "${name}" is already taken`);
        continue;
      }
      // 宿主里可能已经有同名工具（别的插件先注册了同一个名字）。真宿主的
      // register 对重名会抛（entries.ts 的重复检查），而 apply 对初始 reload
      // 没有 try/catch：一个重名就让整个插件加载失败，连搜索 provider 都
      // 一起没了。这里的预检与 src/mcp/registry.ts 对同一风险的防护同判据。
      let hostHas = false;
      try {
        hostHas = typeof ctx.tools?.get === 'function' && ctx.tools.get(name) !== undefined;
      } catch {
        // 宿主的 get 自己出错时按「没有」处理：宁可让下面的 register 决定，
        // 也不该因为一次探测失败而吞掉这个工具。
      }
      if (hostHas) {
        console.error(`[searchfuse] engine tool skipped: "${name}" is already registered by the host`);
        continue;
      }
      claimed.add(name);
      const undo = ctx.tools.register(
        engineToolDefinition({ name, engine, describe: engineDescription(engine) }),
      );
      if (typeof undo === 'function') {
        registered.push(undo);
      }
    }
    // 签名只在整轮注册成功之后提交。中途抛错（重名、宿主拒绝）时下一轮
    // 必须看到旧签名、disposeAll 后重试；提前写死会让失败那轮的签名被当成
    // 已完成，下一轮同签名直接早退，剩余引擎的工具永久消失。
    lastSignature = signature;
  };

  void reload().catch((error) => {
    console.error(`[searchfuse] engine tools setup failed: ${caughtMessage(error)}`);
  });
  return reload;
}

/** 把一个引擎做成独立工具：它自己的 source、它自己的引擎钉住项。 */
function engineToolDefinition({ name, engine, describe }: { name: string; engine: string; describe: string }): Bag {
  return {
    name,
    description: describe,
    // 这个工具不接受执行目标机器，在任何宿主选择下都应可运行。省略 host
    // 等于只允许本地宿主，远程调用会在策略判定之前报 HOST_UNSUPPORTED；
    // 官方的 web_search / web_fetch 同样声明 independent。
    host: 'independent',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for' },
        max_results: {
          type: 'number',
          description: 'Maximum number of result items (default 8)',
        },
      },
      required: ['query'],
    },
    output: {
      schema: SEARCH_OUTPUT_SCHEMA,
      render: (_args: Bag, value: Bag) => [{ type: 'text', text: renderSearchEvidence(value) }],
      presentationMeta: (_args: Bag, value: Bag) => ({ sources: toSources(value.items) }),
    },
    timeoutMs: OWN_TOOL_BACKSTOP_MS,
    isConcurrencySafe: () => true,
    presentCall: (args: Bag) => ({
      card: 'generic',
      title: name,
      kind: 'search',
      rawInput: args,
    }),
    presentResult: (_args: Bag, result: Bag) => {
      if (result.isError || !result.meta || !Array.isArray(result.meta.sources)) {
        return undefined;
      }
      return { card: 'web', kind: 'search', sources: result.meta.sources, truncated: false };
    },
    async execute(args: Bag, exec: Bag) {
      if (typeof args?.query !== 'string' || args.query.trim() === '') {
        throw new Error(`${name} needs a non-empty string "query".`);
      }
      const cliArgs = [
        '-q=' + args.query,
        '--engine',
        engine,
        ...ownToolBudget(),
      ];
      if (typeof args.max_results === 'number' && args.max_results > 0) {
        cliArgs.push('--max-results', String(Math.floor(args.max_results)));
      }
      const entry = await runCli(cliArgs, exec.signal);
      return {
        status: entry.status,
        source: entry.source,
        summary: entry.summary,
        items: Array.isArray(entry.items) ? entry.items : [],
        uncertainty: Array.isArray(entry.uncertainty) ? entry.uncertainty : [],
      };
    },
  };
}

/** 一个孤立的引擎工具向模型描述它自己的方式。 */
function engineDescription(engine: string): string {
  const base = `Search the web through the ${engine} engine alone, pinned to it with no fallback. Use it when you want exactly this engine's index rather than a fused answer. Returns structured evidence with a summary, per-item results, and an uncertainty list.`;
  // 浏览器那一半有它自己的免密钥清单；这一半没有理由仅仅为了加一句话就复制
  // 一份，而对一个有密钥的用户来说，那句话在哪种情况下都成立。
  return base;
}

function registerConfigRoute(ctx: any): void {
  // 宿主 WebRoute 的契约只有 kind/path/handler/auth（auth 缺省即 required），
  // 没有 name：路由按 kind+path 匹配，多写的字段会被静默忽略。
  const route = {
    kind: 'exact',
    path: '/searchfuse/config',
    auth: 'required',
    handler: async (req: Bag, res: Bag) => {
      const send = (status: number, body: Bag): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET') {
        try {
          const summary = (await engineSummary()) as Bag;
          if (new URL(req.url, 'http://localhost').searchParams.has('doctor')) {
            // 探测失败时为 null：卡片于是不显示就绪区，而不是凭空编出一份。
            summary.readiness = await engineReadiness();
          }
          send(200, summary);
        } catch (error) {
          // 500 而非 409：409 说的是「你的请求与资源当前状态冲突」，
          // 而这里失败的是服务端读文件/拼摘要，与调用方的请求无关。
          send(500, { error: caughtMessage(error) });
        }
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      // 必须是 application/json。跨站「简单请求」只能用
      // text/plain、application/x-www-form-urlencoded、multipart/form-data
      // 这三种 content-type，强制 JSON 就让它在 CORS 预检阶段被拒。
      const contentType = String(req.headers?.['content-type'] ?? '');
      if (!contentType.toLowerCase().includes('application/json')) {
        send(415, { error: 'content-type must be application/json' });
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req as AsyncIterable<Buffer>) {
          total += chunk.length;
          if (total > 64 * 1024) {
            send(413, { error: 'config payload too large' });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Bag;
        // 独立动作，不走 applyCardSettings：它会 spawn 子进程，而
        // applyCardSettings 的契约是「只写配置文件的那些段」。
        if (body?.action === 'ensureServe') {
          const outcome = await startServe();
          send(200, {
            ok: outcome.started || outcome.port !== undefined,
            ...(outcome.port === undefined ? {} : { port: outcome.port }),
            ...(outcome.reason === undefined ? {} : { message: outcome.reason }),
          });
          return;
        }
        applyCardSettings(body);
        // 缓存里的判定说的是这次保存刚刚重写之前的那个文件。继续用一分钟，
        // 会在设置它的密钥刚存进来之后，告诉卡片某个引擎仍未配置。
        readinessCache = null;
        send(200, await engineSummary());
      } catch (error) {
        send(400, { error: caughtMessage(error) });
      }
    },
  };
  ctx.effect(() => ctx.webServer.register(route), 'modsearch: settings route');
}

// 设置卡片的另一半，住在 socket 的这一侧，可以像 client.js 暴露 `__card` 那样
// 从测试套件里够到。它读写真实的文件和真实的环境变量，所以它是针对这两者被
// 测试的，而不是只通过 HTTP 路由测。
export const __config = {
  engineSummary,
  applyCardSettings,
  modsearchConfigPath,
  mergeMcpServers,
  providerBudgets,
};

interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function run(
  command: string,
  args: string[],
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawnHidden(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      env,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ stdout, stderr, code }));
  });
}
