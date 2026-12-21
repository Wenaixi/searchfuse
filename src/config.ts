import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
// 运行期安全：providers/index.ts 在运行时并不从这个模块导入任何东西
// （它对 config 的导入只是类型级的），所以这里不会形成循环导入。
import { KNOWN_TOP_LEVEL_KEYS } from './config-schema.ts';
import { findEngine, listEngines } from './providers/index.ts';
import { splitApiKeys } from './util/apiKeys.ts';
import { resolveExplicitProxy } from './util/explicitProxy.ts';
import { maskUrlCredentials, redactSecrets, shownEngineName } from './util/redact.ts';

// 分层配置：命令行参数 > 环境变量 > ~/.searchfuse/config.json > 内置默认。
//
// `engine` 是软偏好。`engines.<name>.enabled` 决定自动路由可以使用哪些引擎，
// 缺省即视为启用。其余一切由引擎自身能力决定。凭据与可执行文件路径也放在
// `engines` 下面。

/** 引擎能承担的工作类型：搜索网页，或抓取单个网页。 */
export type Role = 'search' | 'fetch';

export const ROLES: Role[] = ['search', 'fetch'];

/** 首选引擎存放在顶层字段的那个角色。 */
export const CONFIGURED_ROLE: Role = 'search';

export type AggregateMode = 'rrf' | 'chain';

export interface AggregateConfig {
  /** 'rrf' 并发融合，'chain' 一次试一个引擎（默认）。 */
  mode?: AggregateMode;
  /**
   * 一次融合运行的墙钟预算，所有来源共享。过了这个点，还没回来的记为失败，
   * 运行带着已到达的部分继续。链式模式下忽略此项——那条路有自己的单引擎预算。
   */
  deadlineMs?: number;
  /**
   * 引擎尝试顺序，按引擎名排列。
   *
   * 只在 `mode: 'chain'` 下影响行为：那条路一次试一个引擎，顺序就是退避
   * 顺序，靠前的先试、失败才轮到后面的。融合模式下所有引擎并发跑，顺序
   * 不改变结果，但界面上仍按它排——用户拖动卡片得到的一致顺序在两种模式
   * 下都是同一个值。
   *
   * 未列出的引擎排在这些之后，按注册顺序。只写一部分是合法的：用户把
   * 三个常用引擎拖到前面，不必为此补全另外七个。
   */
  engineOrder?: string[];
}

/**
 * 已注册、可解析、可诊断，但在用户主动要求之前不参与自动路由的引擎。
 *
 * 这不等同于从角色偏好里删掉该引擎：AGENTS.md 承诺每个引擎默认都参与，
 * 排除某个引擎的唯一手段是 `enabled: false`，所以这种排除必须是一个用户
 * 可以随手切换的普通设置，而不是路由器里的特例。这里的值就是配置文件
 * 对该引擎只字未提时它得到的默认。
 *
 * antigravity-cli 之所以在这里，是因为它靠模型合成结果、要花一分钟甚至更久，
 * 超过任何有用的融合预算；留在链里也只能被跳过。想要它的用户写上
 * `engines.antigravity-cli.enabled: true` 就能把它拿回来。
 *
 */
const OFF_UNLESS_ENABLED: Record<string, true> = {
  'antigravity-cli': true,
};

export interface EngineSettings {
  apiKey?: string;
  model?: string;
  bin?: string;
  /** 是否参与自动路由。未设置即视为启用。 */
  enabled?: boolean;
  /**
   * 允许 Firecrawl 在没有 API key 的情况下抓取公开 URL。默认开启
   * （未设置即视为开启）；设为 false 可让页面抓取不走 Firecrawl 的云端。
   */
  keylessFetch?: boolean;
  /**
   * HTTP 引擎（tavily、exa、firecrawl、keenable）的端点基址，用来替换官方主机：
   * 可以是第三方兼容网关、代理或自托管部署。引擎会追加自己文档里规定的路径
   * （`/search`、`/v2/scrape`），并把 API key 发给这里指定的主机——这既是
   * 该设置的意义所在，也正是它的风险所在：只填你愿意托付这把 key 的主机。
   */
  baseURL?: string;
  /**
   * 单引擎代理。**未设置即直连**：这类调用面对的是公开 API，绕经一条本地
   * 代理只会引入「代理没开就连接拒绝」与「本该 200 却变成代理超时」两类故障。
   * `direct` / `none` 是直连的显式写法（与默认同义，写出来只为让文件自解释）；
   * `system` 则显式要求跟随机器上的 http_proxy / https_proxy / no_proxy。
   * 一个完整的 http(s) URL 让这个引擎走该代理，且只有它走——所有引擎共享同
   * 一个进程，所以这是让其中一个走不同路由的唯一办法。
   */
  proxy?: string;
  /**
   * 这个引擎如何参与融合搜索。两个键的默认值都是
   * `aggregate: true, tool: false`，这也是在这些设置出现之前写下的配置所得到的行为。
   *
   * - `aggregate` — 它的结果进入 `web_search` 的融合。
   * - `tool` — 它同时成为一个独立工具，可以按名称调用。
   *
   * 两者可以同时开启：这个引擎既参与融合答案，又能在模型只想要这一个来源时
   * 被直接点名调用。
   */
  expose?: {
    aggregate?: boolean;
    tool?: boolean;
  };
  /**
   * `expose.tool` 开启时独立工具使用的名称。默认是
   * `<engine>_search`。两个引擎不能占用同一个名称，内置工具的保留名也会被拒绝。
   */
  toolName?: string;
}

export interface ModsearchConfig {
  /** 用于搜索的引擎。空表示使用本机可用的最佳引擎。 */
  engine?: string;
  engines?: Record<string, EngineSettings>;
  /**
   * 多个来源如何组合。`chain`（默认值）保留原有行为：一次试一个引擎，在第一个
   * 给出答案的引擎处停下。`rrf` 并发运行符合条件的引擎，按倒数排名融合它们的
   * 列表，于是多个独立引擎一致认可的结果会压过单个引擎自己的偏好。
   */
  aggregate?: AggregateConfig;
  /**
   * MCP 服务端列表，由插件在加载时读取并注册成工具。这一段的形状由
   * mcp 客户端自己定义（transport/url/headers/allowTools/toolNames），
   * 配置层只负责原样搬运，不解释内容。
   */
  mcp?: Record<string, Record<string, unknown>>;
  /**
   * 配额冷却开关：'on'（默认）或 'off'。开启时，配额用尽的引擎会被记住并
   * 移到回退链的末尾，直到它恢复。关闭时，既不读也不写 state.json，路由行为不变。
   */
  cooldown?: string;
  /**
   * 全局网络策略，不是引擎设置：允许本地抓取器访问保留地址与私有地址段。
   * 它从不授权把保留地址（或解析到保留地址的目标）发给 Firecrawl。默认关闭。
   */
  allowPrivateNetwork?: boolean;
  /**
   * 抓页引擎的尝试顺序（软偏好）。不写则用 ROLE_PREFERENCE.fetch。
   *
   * 配置层没有为它建 schema，但它是合法的顶层键：写在这里，`config set`
   * 的白名单重建才不会把它丢掉（见 config-schema.ts 的 KNOWN_TOP_LEVEL_KEYS）。
   */
  fetchEngines?: string[];
  /**
   * 每个宿主是否接入。`false` 表示不接管该宿主（dsh 不注册 search provider、
   * Claude Code 的 hook 直接放行、omp 的配置被 hosts sync 改回公网）。
   * 缺省视为接入。
   */
  hosts?: {
    dsh?: { enabled?: boolean };
    claudeCode?: { enabled?: boolean };
    omp?: { enabled?: boolean };
  };
  /**
   * 本地服务的设置。仅 omp 需要它——dsh 与 Claude Code 走进程内内核调用，
   * 不经过这个服务。
   */
  serve?: {
    /**
     * 首选端口。默认 0：由操作系统挑一个当前空闲的端口，实际端口写进
     * `~/.searchfuse/runtime.json`，所有宿主都从那里读回。
     *
     * 不默认固定 7799 的理由：固定端口一旦被别的进程占住，新实例会启动
     * 失败，而旧实例还在响应该端口——前面就出现过「新进程打印 Listening、
     * 客户端却打到旧进程」的假故障。随机端口把这种冲突变成不存在。
     */
    port?: number;
    /** 空闲多少秒后退出。0（默认）表示不退出。 */
    idleExitSeconds?: number;
  };
}

/**
 * `serve.idleExitSeconds` 的上限。
 *
 * 空闲退出的延时是 `秒数 * 1000 + 2000`，而 Node 计时器的上限是 2^31-1
 * 毫秒：超过它 `setTimeout` 会溢出成 1ms，服务监听后几乎立刻退出。
 * 2147481 秒是仍能塞进上限的最大整数秒。
 */
const MAX_IDLE_EXIT_SECONDS = 2_147_481;

/** 角色偏好收敛成单个字段之前，旧配置使用的形状。 */
interface LegacyRoleConfig {
  engine?: string;
}

/** 改名前的目录名。迁移用，不再作为正常读取路径。 */
const LEGACY_DIR_NAME = '.modsearch';
/** 当前目录名。 */
const DIR_NAME = '.searchfuse';
/** 需要按键级合并的文件名：只有配置有「旧文件独有、新文件缺失」的风险。 */
const MERGE_FILE_NAME = 'config.json';
/**
 * 不参与迁移的文件名。
 *
 * `cache.json` 曾是融合结果的磁盘缓存，那个功能已被删除；迁移它是把一份
 * 已废弃的数据搬进新目录，于是出现过一个很费解的现象：删掉新目录里的
 * `cache.json`，每次运行都又「复活」，而且 mtime 永远是旧的——因为迁移用
 * `copyFileSync` 复制且保留时间戳。缓存没有保留价值，直接跳过。
 */
const LEGACY_SKIP_NAMES = new Set(['cache.json']);
/**
 * 合并完成后的标记文件名，写在旧目录里。
 *
 * 旧目录是复制而不是移动、永不删除，而合并规则是「新文件缺的键从旧文件补」。
 * 没有标记时，用户在新区里有意删掉的引擎或字段，会在下一条命令里被旧值复活。
 * 有标记就跳过该文件的合并；标记写失败则维持原行为，下次再试。
 */
const LEGACY_MERGED_MARKER = '.merged-into-searchfuse';

export const CONFIG_DIR = path.join(os.homedir(), DIR_NAME);
export const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

/** 在调用时才解析，这样伪造的 HOME（测试用）也会把配置重定向过去。 */
export function currentConfigPath(): string {
  return path.join(os.homedir(), DIR_NAME, 'config.json');
}

/**
 * 把旧目录里的文件搬到新目录，只搬一次。
 *
 * 改名不能让用户已经存好的密钥凭空消失，所以旧目录里的每一样东西都要跟过来：
 * 配置文件、冷却状态、融合缓存。三条规则：
 *
 * - 新目录已有同名文件就跳过：那是用户在新名下自己的东西，覆盖它等于丢数据。
 * - 旧文件复制而不是移动：万一新路径出问题，旧目录还在，回退只是改一行代码。
 * - 任何一步失败都静默跳过：一次迁移出问题不该让 CLI 起不来，用户还能手动搬。
 *
 * 这个函数是幂等的，重复调用没有额外影响。
 */
export function migrateLegacyDir(): void {
  const legacy = path.join(os.homedir(), LEGACY_DIR_NAME);
  const current = path.join(os.homedir(), DIR_NAME);
  if (legacy === current) {
    return;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(legacy);
  } catch {
    // 旧目录不存在，或者读不了：没有东西要搬。
    return;
  }
  try {
    fs.mkdirSync(current, { recursive: true, mode: 0o700 });
  } catch {
    return;
  }
  for (const name of entries) {
    if (LEGACY_SKIP_NAMES.has(name)) continue;
    // 标记文件是迁移自己的账本，不是要搬到新目录的用户数据。
    if (name === LEGACY_MERGED_MARKER) continue;
    const from = path.join(legacy, name);
    const to = path.join(current, name);
    try {
      if (fs.existsSync(to)) {
        // 配置文件是唯一的例外：两份都存在时，新文件可能缺了旧文件里
        // 独有的引擎设置。整文件跳过会让那些 key 静默消失——用户在新名
        // 下只配了一个引擎，旧名下的另外几个就再也回不来了。
        //
        // 但只合并一次：合并过的旧文件会留下标记，否则用户在新文件里
        // 有意删掉的键会被旧值永远补回来（旧目录从不删除）。
        if (name === MERGE_FILE_NAME) {
          const marker = path.join(legacy, LEGACY_MERGED_MARKER);
          if (!fs.existsSync(marker) && mergeLegacyConfig(from, to)) {
            try {
              fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
            } catch {
              // 标记写不出来：下次仍会合并，与加标记之前的行为一致。
            }
          }
        }
        continue;
      }
      fs.copyFileSync(from, to);
      // 权限跟着一起搬：密钥文件不该因为改名而变松。
      fs.chmodSync(to, 0o600);
    } catch {
      // 单个文件搬不动就跳过它，其余照常。
    }
  }
}

/**
 * 把旧配置里新文件缺的键补进来。
 *
 * 三条规则：
 * - **新文件已有的键一律不动**：那是用户在新名下自己的选择，覆盖等于丢数据。
 * - **只补缺，不删**：旧文件里没有的键保持新文件原样。
 * - **写之前先备份**：出问题能回退，备份名带时间戳，不覆盖上一次的备份。
 *
 * 深合并两层（`engines.<name>.<setting>`）：因为引擎设置是唯一按名字分组的
 * 嵌套结构，浅合并在 `engines` 这一层就会把整个引擎列表当成一个值，新旧
 * 各取其一，仍然会丢数据。
 *
 * 任何一步失败都静默放弃：迁移是便利，不是正确性的必要条件。
 *
 * 返回是否「已处理」：成功合并或无需合并（新文件什么都不缺）为 true，
 * 读不出来、写不进去为 false。调用方据此决定要不要写「已合并」标记——
 * 失败时不写，下次启动还会再试一次。
 */
function mergeLegacyConfig(legacyPath: string, currentPath: string): boolean {
  let legacyRaw: unknown;
  let currentRaw: unknown;
  try {
    legacyRaw = JSON.parse(fs.readFileSync(legacyPath, 'utf-8'));
    currentRaw = JSON.parse(fs.readFileSync(currentPath, 'utf-8'));
  } catch {
    // 任一侧读不出来或不是合法 JSON，就不合并。让用户自己决定怎么处理。
    return false;
  }
  if (!isPlainObject(legacyRaw) || !isPlainObject(currentRaw)) {
    return false;
  }

  let changed = false;
  for (const [key, legacyValue] of Object.entries(legacyRaw)) {
    if (!Object.hasOwn(currentRaw, key)) {
      currentRaw[key] = legacyValue;
      changed = true;
      continue;
    }
    // engines 是唯一值得深合并的一层。其余键保持新文件的整体值。
    if (key === 'engines' && isPlainObject(legacyValue) && isPlainObject(currentRaw.engines)) {
      const currentEngines = currentRaw.engines as Record<string, unknown>;
      for (const [engine, legacySettings] of Object.entries(legacyValue)) {
        if (!Object.hasOwn(currentEngines, engine)) {
          currentEngines[engine] = legacySettings;
          changed = true;
          continue;
        }
        const currentSettings = currentEngines[engine];
        if (isPlainObject(legacySettings) && isPlainObject(currentSettings)) {
          const target = currentSettings as Record<string, unknown>;
          for (const [field, fieldValue] of Object.entries(legacySettings)) {
            if (!Object.hasOwn(target, field)) {
              target[field] = fieldValue;
              changed = true;
            }
          }
        }
      }
    }
  }

  if (!changed) {
    return true;
  }

  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // 两份备份，两个理由：旧文件的备份是「合并前来源」的证据；而当前文件
    // 即将被覆盖，它自己的旧内容才是写坏时唯一的回退材料。
    const legacyBackup = `${legacyPath}.bak-${stamp}`;
    fs.copyFileSync(legacyPath, legacyBackup);
    const currentBackup = `${currentPath}.bak-${stamp}`;
    fs.copyFileSync(currentPath, currentBackup);
    for (const backup of [legacyBackup, currentBackup]) {
      try {
        fs.chmodSync(backup, 0o600);
      } catch {
        // Windows 上 chmod 静默无效，不阻塞迁移。
      }
    }
    // 与同文件其它写路径（writePrivateFile）同一语义：临时文件 + 改名。
    // 单次 writeFileSync 在中断时会留下半截当前配置。
    writePrivateFile(currentPath, `${JSON.stringify(currentRaw, null, 2)}\n`);
    return true;
  } catch {
    // 写入失败就保持原样：迁移不该让 CLI 起不来。
    return false;
  }
}

type StringEngineSetting = 'apiKey' | 'model' | 'bin' | 'baseURL';

const ENV_BINDINGS: Record<string, Partial<Record<StringEngineSetting, string>>> = {
  tavily: { apiKey: 'TAVILY_API_KEY', baseURL: 'TAVILY_BASE_URL' },
  exa: { apiKey: 'EXA_API_KEY', baseURL: 'EXA_BASE_URL' },
  firecrawl: { apiKey: 'FIRECRAWL_API_KEY', baseURL: 'FIRECRAWL_BASE_URL' },
  keenable: { apiKey: 'KEENABLE_API_KEY', baseURL: 'KEENABLE_BASE_URL' },
  anysearch: { apiKey: 'ANYSEARCH_API_KEY', baseURL: 'ANYSEARCH_BASE_URL' },
};

const SETTABLE_ENGINE_FIELDS: Array<keyof EngineSettings> = [
  'apiKey',
  'model',
  'bin',
  'enabled',
  'baseURL',
  'keylessFetch',
  'proxy',
  'toolName',
];

/** 过去被全局固定的引擎，映射到它们承担的角色。 */
const LEGACY_ENGINE_ROLES: Record<string, Role> = {
  'antigravity-cli': 'search',
  antigravity: 'search',
  agy: 'search',
  tavily: 'search',
};

/** 注册表接受的别名，映射到设置实际存储时使用的名称。 */
const CANONICAL_ENGINE: Record<string, string> = {
  antigravity: 'antigravity-cli',
  agy: 'antigravity-cli',
};

/**
 * 引擎的规范名，把别名（agy、http、direct 等）折叠进来。
 * 只查自有属性：别名表是个普通对象，裸下标会走原型链，于是 "constructor"
 * 解析成 Object 的构造函数、被当成真值，`config set constructor.apiKey`
 * 就把 key 写到了那个全局对象上，还打印了成功，实际上什么都没保存。
 */
export function canonicalEngineName(name: string): string {
  const trimmed = name.trim().toLowerCase();
  return Object.hasOwn(CANONICAL_ENGINE, trimmed) ? CANONICAL_ENGINE[trimmed] : trimmed;
}

/** 只认 JSON 解析出来的对象：null、数组以及原型链上的居民都不算设置。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface LegacyConfig {
  /** v2：一个全局提供方名称。 */
  provider?: string;
  providers?: Record<string, EngineSettings>;
  /** v3.0-3.1：每个角色一个引擎。 */
  search?: LegacyRoleConfig;
  fetch?: LegacyRoleConfig;
}

/** 把 'true'/'false'（大小写任意）或真正的布尔值转成布尔值，其余一律返回 undefined。 */
export function coerceBoolean(value: unknown): boolean | undefined {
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
 * 把配置文件读成当前的形状。这里始终会跑两项迁移，
 * 所以旧文件无需用户动手就能继续工作：
 *
 * - 别名的引擎键（agy、antigravity、grok、http、direct）折叠到各自的
 *   规范名，而在角色出现之前写下的配置（一个全局 `provider` 加一个 `providers`
 *   映射，或按角色的 search/fetch/social 段）会收敛为顶层的 `engine` 偏好。
 * - `allowPrivateNetwork` 从单引擎的字符串迁移到顶层布尔值。
 *   旧的 `engines.<name>.allowPrivateNetwork` 位置和旧的 `"true"`/
 *   `"false"` 字符串形式都会被读取，并提升到新的顶层键。
 */
/**
 * 原始文件携带过的每一个字符串 apiKey，包括被别名折叠挤掉的那些
 * （同一个引擎的两种别名拼法可能各带一把 key，合并时只保留一把）。
 * 被挤掉的 key 已不在配置对象里，却可能残留在其他字段的文本里，
 * 所以 config show 仍然必须知道要把它抹掉。以迁移后的配置对象为键：
 * 这从不改动 JSON 形状。
 */
const SEEN_API_KEYS = new WeakMap<ModsearchConfig, string[]>();

export function migrateLegacyConfig(raw: ModsearchConfig & LegacyConfig): ModsearchConfig {
  const hasLegacy = Boolean(raw.providers || raw.provider || raw.search || raw.fetch);
  const seenApiKeys = new Set<string>();

  // 顶层的字符串形式（"true"/"false"）也在这里一并转换。
  let allowPrivateNetwork = coerceBoolean(
    (raw as { allowPrivateNetwork?: unknown }).allowPrivateNetwork,
  );

  // 按每个引擎合并，而不是按整个映射合并：以前在新的 `engines.tavily.model`
  // 旁边放旧的 `providers.tavily.apiKey`，会把那把 key 整个丢掉。退役的
  // 单引擎 allowPrivateNetwork 标志被提升到顶层。
  //
  // 故意使用 null 原型：条目名来自一个可以手工编辑的文件，而在普通对象字面量上
  // `engines["__proto__"] = {...}` 并不定义一个属性，它会**设置原型**。
  // 于是该条目在 Object.entries 和 JSON.stringify 里隐形（doctor 会把继承来的
  // 键报成存在，下一次写入又会悄悄把它丢掉），而点号访问却仍然看得到它。
  // 在 null 原型对象上，同一个名字只是一个普通的自有属性：可见、可序列化，
  // 并像任何未知引擎一样被审视。
  const engines: Record<string, EngineSettings> = Object.create(null);
  const fold = (source: Record<string, Record<string, unknown>> | undefined) => {
    if (!isPlainObject(source)) {
      return;
    }
    for (const [name, rawSettings] of Object.entries(source)) {
      // 手工编辑出来、并非对象的条目（字符串、数组）没有字段可合并；
      // 跳过它，而不是把它的字符合并进来。
      if (!isPlainObject(rawSettings)) {
        continue;
      }
      if (typeof rawSettings.apiKey === 'string') {
        for (const apiKey of splitApiKeys(rawSettings.apiKey)) {
          seenApiKeys.add(apiKey);
        }
      }
      const canonical = canonicalEngineName(name);
      const {
        allowPrivateNetwork: legacyFlag,
        keylessFetch: rawKeylessFetch,
        enabled: rawEnabled,
        ...rest
      } = rawSettings;
      if (legacyFlag !== undefined) {
        allowPrivateNetwork ??= coerceBoolean(legacyFlag);
      }
      const keylessFetch = coerceBoolean(rawKeylessFetch);
      const enabled = coerceBoolean(rawEnabled);
      engines[canonical] = {
        ...engines[canonical],
        ...(rest as EngineSettings),
        ...(keylessFetch === undefined ? {} : { keylessFetch }),
        ...(enabled === undefined ? {} : { enabled }),
      };
    }
  };
  fold(raw.providers as Record<string, Record<string, unknown>> | undefined);
  fold(raw.engines as Record<string, Record<string, unknown>> | undefined);

  // 一个曾经只装着迁移标志的引擎条目现在是空的：删掉它，
  // 免得生效配置里出现一个空壳 `local: {}`。
  for (const [name, settings] of Object.entries(engines)) {
    if (Object.keys(settings).length === 0) {
      delete engines[name];
    }
  }

  // 任何旧形状都收敛为这个偏好：按角色的搜索引擎，或一个恰好是搜索引擎的
  // v2 全局提供方。当前形状的配置则原样保留它的 `engine`，空字符串也不例外。
  // 手写的文件里这些旧字段可以是任何 JSON 值。直接 `.trim()` 会在数字/对象上
  // 抛 TypeError，而 loadConfigFile 会把它包装成「解析失败」，把用户引向错误的
  // 方向。chosenEngine 早已挡过这种值，迁移这里也必须同样宽容。
  const legacySearch = typeof raw.search?.engine === 'string' ? raw.search.engine.trim() : '';
  const pinned = typeof raw.provider === 'string' ? raw.provider.trim() : '';
  const fromPin =
    pinned && Object.hasOwn(LEGACY_ENGINE_ROLES, pinned) && LEGACY_ENGINE_ROLES[pinned] === 'search'
      ? canonicalEngineName(pinned)
      : undefined;
  // 一个字符串 `engine` 永远说了算，空串也不例外：空串就是「自动」，
  // 与 chosenEngine 把空串判成未指定一致。旧形状只在 engine 缺失或不是
  // 字符串时才回退。早先把空串当作「不存在」，于是卡片把首选引擎清成
  // 「自动」之后，文件里遗留的 provider/search.engine 段又把它钉了回去，
  // 而卡片保存是整份回写、不迁移旧段，用户看到的「自动」从来没有生效过。
  const engineRaw =
    typeof raw.engine === 'string' ? raw.engine : hasLegacy ? legacySearch || fromPin : raw.engine;
  // `local` 与 `http` 是已删除的本地抓页引擎名，现在由 `native` 承担同一职责。
  // 不映射的话，旧配置里残留的名字会指向一个不存在的引擎：解析时报 Unknown engine，
  // 或者更糟——被静默当成空值，抓页永远落到默认链，用户以为自己的设置生效了。
  const RETIRED_FETCH_PINS = new Set(['local', 'http']);
  const engine =
    typeof engineRaw === 'string' && RETIRED_FETCH_PINS.has(engineRaw.trim())
      ? 'native'
      : engineRaw;

  const config: ModsearchConfig = { engines };
  if (engine !== undefined) {
    config.engine = engine;
  }
  if (raw.cooldown !== undefined) {
    config.cooldown = raw.cooldown;
  }
  if (allowPrivateNetwork !== undefined) {
    config.allowPrivateNetwork = allowPrivateNetwork;
  }
  // 这个函数会依据一份已知键清单重建配置，所以新增的顶层段
  // 除非在这里被搬运过去，否则就会被丢掉。漏掉一个不会大声报错：
  // 读取路径只会报告默认值。
  if (raw.aggregate !== undefined) {
    config.aggregate = raw.aggregate;
  }
  // 同一个陷阱的第二个实例：MCP 服务端配置住在这一份文件里（D3 决定的），
  // 而这里是一次白名单式的重建，不搬运就会在每一次 `config set` 之后把整个
  // mcp 段抹掉。它不会报错，只会让工具在下次加载时安静地消失。
  if (raw.mcp !== undefined) {
    config.mcp = raw.mcp;
  }
  // 上面那些 `if` 是历史遗留（每段都有自己的一段注释或规范化逻辑）。
  // 下面这段是**最后一道网**：遍历 `config-schema.ts` 的清单，把还没搬过来
  // 的已知顶层键统统搬过去。
  //
  // 这样做的理由：这个函数的陷阱没有尽头——每加一个顶层段就要记得补一行
  // `if`，漏了不报错，只在下一次 `config set` 之后静默消失。清单是唯一
  // 的事实来源（`config-schema.ts`，只被本文件引用）。已经搬过的键在这里
  // 是空操作（上面那些 if 已赋值），没搬过的会被捞回来。
  //
  // 注意 `allowPrivateNetwork` 也在清单里。它一度是「已失效的键」（抓页能力
  // 移除后无人读），但抓页恢复后它又是 `TargetPolicy` 的唯一来源了。搬它既是
  // 兼容老文件，也是让这个开关真的能落盘。
  for (const key of KNOWN_TOP_LEVEL_KEYS) {
    if (raw[key] !== undefined && (config as Record<string, unknown>)[key] === undefined) {
      (config as Record<string, unknown>)[key] = raw[key];
    }
  }
  // 白名单重建的最后一个缺口：用户手写的扩展顶层键不在 KNOWN 清单里，
  // 也不该被丢弃。卡片保存走整份回写、未知键天然保留，而 CLI 的任意一次写
  // 都会抹掉它们——同一条规则在两个写入方上行为相反，是最糟的腐蚀形态。
  // 已经消费过的旧形状段（provider/providers/search/fetch）是例外：它们的
  // 内容已折叠进 engines/engine，原样留下只会复活过时结构。
  const CONSUMED_LEGACY_SECTIONS = new Set(['provider', 'providers', 'search', 'fetch']);
  for (const key of Object.keys(raw)) {
    if (CONSUMED_LEGACY_SECTIONS.has(key)) continue;
    if ((KNOWN_TOP_LEVEL_KEYS as readonly string[]).includes(key)) continue;
    if ((config as Record<string, unknown>)[key] !== undefined) continue;
    (config as Record<string, unknown>)[key] = (raw as Record<string, unknown>)[key];
  }
  if (seenApiKeys.size > 0) {
    SEEN_API_KEYS.set(config, [...seenApiKeys]);
  }
  return config;
}

export function loadConfigFile(configPath = currentConfigPath()): ModsearchConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (error) {
    // 只有文件缺失才意味着「没有配置」。其他任何情况（权限问题、本该是文件
    // 的位置放了个目录）都是值得点名的真问题，而不是悄悄降级到默认值。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw new Error(
      `Cannot read ${configPath}: ${(error as Error).message}. Fix the file or its permissions.`,
    );
  }

  try {
    const parsed = JSON.parse(raw);
    // 顶层必须是普通对象。数组也是 typeof 'object'，放它进来会让数字下标被
    // 当成配置键搬进结果，下一次 `config set` 再把数组重写成带数字键的对象。
    // 与卡片侧的 readModsearchConfig 同一判据。
    if (!isPlainObject(parsed)) {
      return {};
    }
    return migrateLegacyConfig(parsed as ModsearchConfig & LegacyConfig);
  } catch (error) {
    // 不拼 JSON.parse 的原始消息：V8 会引用输入片段（前后各 10 个字符），
    // 未加引号的密钥被截成 `sk-live-SE` 这类长度时，redactSecrets 的 8 字符
    // 后缀门槛认不出来（Node 26 实测），而解析失败时也拿不到已知密钥。
    // 所以解析错误只报固定文案；非解析错误（迁移逻辑自己的 bug）保留原因。
    const detail = error instanceof SyntaxError ? 'not valid JSON' : (error as Error).message;
    throw new Error(`Failed to parse ${configPath}: ${detail}. Fix or delete the file.`);
  }
}

/**
 * 默认 MCP 集合：缺则注册，有则不碰。
 *
 * 为什么是代码常量而不是写进 `CONFIG_TEMPLATE`：写进用户文件里的默认值会
 * 静默压过将来的默认值变更（端点迁移时用户那份旧值永远赢）。放代码里，
 * 默认值升级时用户自动跟随；用户想改或想关，在 `mcp` 段写一行即可。
 */
export const DEFAULT_MCP = {
  context7: {
    transport: 'streamable-http',
    url: 'https://mcp.context7.com/mcp',
  },
  grep: {
    transport: 'streamable-http',
    url: 'https://mcp.grep.app',
  },
} as const satisfies Record<string, Record<string, unknown>>;

/**
 * 把默认 MCP 与用户配置合并，得到实际要注册的集合。
 *
 * 三条规则：
 * - 用户没写 → 用默认（端点升级时自动跟随）
 * - 用户写了同名 → 用户值整体胜出（可以换端点，也可以只写一部分字段）
 * - 用户写 `{ enabled: false }` → 关掉它，从结果里剔除
 *
 * 最后一条是「有则不碰」的另一面：默认集合不是不可关闭的。
 */
export function effectiveMcp(config: ModsearchConfig): Record<string, Record<string, unknown>> {
  const configured = isPlainObject(config.mcp) ? (config.mcp as Record<string, unknown>) : {};
  const out: Record<string, Record<string, unknown>> = {};

  for (const [name, defaults] of Object.entries(DEFAULT_MCP)) {
    const override = configured[name];
    if (isPlainObject(override) && override.enabled === false) {
      // 显式关闭：不注册。
      continue;
    }
    out[name] = isPlainObject(override) ? { ...defaults, ...override } : { ...defaults };
  }

  // 用户自己加的、不在默认集合里的 server 也要带上——默认集合只是「补缺」，
  // 不是白名单。
  for (const [name, value] of Object.entries(configured)) {
    if (Object.hasOwn(out, name)) continue;
    if (!isPlainObject(value)) continue;
    if (value.enabled === false) continue;
    out[name] = value;
  }

  return out;
}

/**
 * 用户指定的引擎，如果有的话。
 *
 * 必须规范化别名（`agy` → `antigravity-cli`）：手改文件或旧文件里写的
 * `"engine": "agy"` 会在 `engineSettings` 的 `OFF_UNLESS_ENABLED` 判据里
 * 与规范名对不上，于是 `antigravity-cli` 被当成「用户手动关闭」踢出引擎链——
 * 用户以为自己锁定了引擎，实际它被静默跳过。
 *
 * 也要挡非字符串：手写 `"engine": 123` 会让 `.trim()` 抛 TypeError，
 * doctor 与 search 都会崩在一个本可读懂的配置错误上。
 */
export function chosenEngine(config: ModsearchConfig): string | undefined {
  const raw = config.engine;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : canonicalEngineName(trimmed);
}

/** 配额冷却是否启用。默认开启，只有设为 'off' 时才关闭。 */
export function cooldownEnabled(config: ModsearchConfig): boolean {
  const raw = config.cooldown;
  if (typeof raw !== 'string') {
    return true;
  }
  return raw.trim().toLowerCase() !== 'off';
}

/** 是否允许保留地址与私有地址段。默认关闭。 */
export function allowsPrivateNetwork(config: ModsearchConfig): boolean {
  return config.allowPrivateNetwork === true;
}

/** 默认串行；`rrf` 需在配置里显式开启。 */
export function aggregateMode(config: ModsearchConfig): AggregateMode {
  // 大小写与空白都容忍：手写 `"Chain"` 静默退回默认值，会让用户以为切换了
  // 模式而实际没有。
  const raw = config.aggregate?.mode;
  if (typeof raw !== 'string') {
    return 'chain';
  }
  return raw.trim().toLowerCase() === 'rrf' ? 'rrf' : 'chain';
}

/**
 * 按用户排定的顺序给引擎名单排序。
 *
 * 用户只可能拖动几个常用引擎，所以这里做的是「名单里点过名的先按那个顺序
 * 排，没点名的保持传入顺序」，而不是要求配置里写全所有引擎。配置里出现
 * 名单之外的引擎名（拼错、或者已下线的引擎）会被静默忽略，而不是让整份
 * 顺序失效：一个拼写错误不该把用户所有卡片都打乱。
 *
 * 这是纯函数，不读配置也不写配置，调用方各自决定名单从哪来。
 */
export function orderEngines(names: string[], order: string[] | undefined): string[] {
  if (order === undefined || order.length === 0) {
    return names;
  }
  const rank = new Map<string, number>();
  for (let index = 0; index < order.length; index += 1) {
    const name = order[index];
    if (typeof name !== 'string') continue;
    // 先出现者胜：重复项只认第一个位置。
    if (!rank.has(name)) {
      rank.set(name, index);
    }
  }
  // 未名列者统一排到后面，彼此之间保持传入顺序。用两趟收集而不是把
  // Infinity 塞进比较器：比较器里返回 Infinity 的行为在各引擎实现上并不
  // 统一，而这里的语义本来就只是「分两批」。
  const listed: string[] = [];
  const rest: string[] = [];
  for (const name of names) {
    if (rank.has(name)) listed.push(name);
    else rest.push(name);
  }
  listed.sort((a, b) => (rank.get(a) as number) - (rank.get(b) as number));
  return listed.concat(rest);
}

/** `AbortSignal.timeout` 接受的毫秒上限，也是 Node 计时器的上限。 */
const MAX_DEADLINE_MS = 4_294_967_295;

/** 一次融合运行的总墙钟预算，单位为毫秒。 */
export function aggregateDeadlineMs(config: ModsearchConfig): number {
  const configured = config.aggregate?.deadlineMs;
  if (typeof configured === 'number' && Number.isFinite(configured) && configured > 0) {
    // 只判「有限正数」不够：AbortSignal.timeout 要求 1..MAX 的整数，
    // 8000.5 或 5e9 会在 fanout 里抛 RangeError，错误信息与「配置写错」
    // 毫无关联。与 kernel 的 --deadline 校验同口径。
    return Math.min(Math.max(1, Math.floor(configured)), MAX_DEADLINE_MS);
  }
  return 8_000;
}

/**
 * 一个引擎如何把自己暴露出去。缺失的键采用在这些设置出现之前
 * 写下的配置本该得到的默认值。
 */
export function exposeOf(settings: EngineSettings): { aggregate: boolean; tool: boolean } {
  const expose = isPlainObject(settings.expose) ? settings.expose : {};
  // 同一配置层的其它开关（enabled / keylessFetch，以及 `config set expose.*`）
  // 都经过 coerceBoolean；这里若只认严格布尔，手写的 "aggregate": "false"
  // 会被当成开启，行为与字面相反。
  return {
    aggregate: coerceBoolean(expose.aggregate) !== false,
    tool: coerceBoolean(expose.tool) === true,
  };
}

/** 单个引擎的设置，其中环境变量覆盖文件内容。 */
export function engineSettings(
  engineName: string,
  config: ModsearchConfig,
  env: NodeJS.ProcessEnv = process.env,
): EngineSettings {
  const engines = isPlainObject(config.engines) ? config.engines : {};
  const fromFile =
    Object.hasOwn(engines, engineName) && isPlainObject(engines[engineName])
      ? (engines[engineName] as EngineSettings)
      : {};
  const bindings = Object.hasOwn(ENV_BINDINGS, engineName) ? ENV_BINDINGS[engineName] : {};

  const settings: EngineSettings = { ...fromFile };
  // 一个「除非点名否则关闭」的引擎，只在文件没有表态时才采用该默认。
  // 有两样东西算作表态：这里显式给出的 enabled 值，以及它正是文件所钉住的
  // 首选引擎——钉住一个引擎然后又拒绝运行它，就是配置在自相矛盾。
  if (
    Object.hasOwn(OFF_UNLESS_ENABLED, engineName) &&
    settings.enabled === undefined &&
    chosenEngine(config) !== engineName
  ) {
    settings.enabled = false;
  }
  for (const [field, envName] of Object.entries(bindings) as Array<[StringEngineSetting, string]>) {
    const value = env[envName]?.trim();
    const present = field === 'apiKey' ? splitApiKeys(value).length > 0 : Boolean(value);
    if (value && present) {
      settings[field] = value;
    }
  }
  return settings;
}

/**
 * 设置一个带点的键，并以 0600 权限落盘。两种形状：
 *   search.engine tavily             角色到引擎
 *   engines.tavily.apiKey <key>      引擎设置
 * 可以省略 `engines.` 前缀：`tavily.apiKey` 也能用。
 */
export function setConfigValue(
  dottedKey: string,
  value: string,
  configPath = currentConfigPath(),
): void {
  const config = loadConfigFile(configPath);
  const parts = dottedKey.split('.').filter(Boolean);

  // `engine <name>` 就是角色层面的全部接口。`search.engine` 仍然可用，
  // 免得旧形状形成的肌肉记忆撞上错误。非空值必须是真实存在的引擎名：
  // 路由器在手工编辑的文件里遇到拼写错误会带着警告容忍过去，但 CLI 没有理由
  // 制造这种错误，而 doctor 又会把错误值原样回显出来（其中还带着粘贴进来的
  // 秘密，这种文本宁可拒绝也不要显示）。空值则回到自动模式。
  const isEngineKey =
    (parts.length === 1 && parts[0] === 'engine') ||
    (parts.length === 2 && parts[0] === 'search' && parts[1] === 'engine');
  if (isEngineKey) {
    const trimmed = value.trim();
    if (trimmed !== '') {
      const engine = findEngine(trimmed);
      if (!engine) {
        // 不回显被拒绝的值。注释里早就写了这条原则，实现却把 `value` 原样
        // 拼进消息——用户把密钥误当引擎名粘进来时，`Unknown engine: sk-abc…`
        // 会跟着进终端滚动记录与驱动它的 agent 上下文。
        throw new Error(
          `Unknown engine: <redacted>. Known engines: ${listEngines().join(', ')}.`,
        );
      }
      // `engine` 钉的是搜索首选。一个只有抓页角色的引擎（native）虽然已注册，
      // 却永远不会被搜索路由使用：钉住它只会得到「已保存」而毫无反馈。
      if (!engine.roles.includes('search')) {
        throw new Error(
          `${engine.name} cannot search: it only handles ${engine.roles.join(', ')}. Pick a search engine: ${listEngines()
            .filter((name) => findEngine(name)?.roles.includes('search'))
            .join(', ')}.`,
        );
      }
    }
    config.engine = trimmed === '' ? '' : canonicalEngineName(trimmed);
  } else if (parts.length === 1 && parts[0] === 'cooldown') {
    const normalized = value.trim().toLowerCase();
    if (normalized !== 'on' && normalized !== 'off') {
      throw new Error(`Invalid cooldown value: ${value}. Use on or off.`);
    }
    config.cooldown = normalized;
  } else if (parts.length === 1 && parts[0] === 'allowPrivateNetwork') {
    // 抓页恢复后这个开关重新有了消费者：`fetchChain` 把它转成 `TargetPolicy`
    // 的 allowPrivateNetwork，决定内网与保留地址段是否放行。默认关闭。
    // 与 cooldown 一样：大小写与空白容忍，布尔与 on/off 两种写法等价。
    const normalized = value.trim().toLowerCase();
    const parsed =
      normalized === 'true' || normalized === 'on'
        ? true
        : normalized === 'false' || normalized === 'off'
          ? false
          : undefined;
    if (parsed === undefined) {
      throw new Error(`Invalid allowPrivateNetwork value: ${value}. Use true/false/on/off.`);
    }
    config.allowPrivateNetwork = parsed;
  } else if (parts[0] === 'hosts') {
    // `hosts.<name>.enabled` 是宿主开关。名字必须是我们认识的那几个，
    // 否则用户以为自己关掉了某个宿主，实际什么也没发生。
    //
    // 两种写法都接受：文档、`CLAUDE.md` 与帮助文本写的是三段式
    // `hosts.omp.enabled`，而早期实现只认两段式 `hosts.omp`。只留一种会让
    // 另一种静默落到下面的引擎解析，报出「Unknown engine: hosts」——那条
    // 错误指错了地方，用户以为是自己拼错了引擎名。
    //
    // 第三段只允许是 `enabled`：`hosts.omp.foo` 这种拼写要当场拒绝，
    // 而不是把它当成两段式、把整段写进配置。
    if (parts.length !== 2 && parts.length !== 3) {
      throw new Error(
        `Unknown hosts setting: ${dottedKey}. Use hosts.<name> or hosts.<name>.enabled.`,
      );
    }
    const hostName = parts[1]!;
    const field = parts[2];
    if (field !== undefined && field !== 'enabled') {
      throw new Error(
        `Unknown hosts setting: hosts.${hostName}.${field}. Use hosts.${hostName}.enabled.`,
      );
    }
    const knownHosts = ['dsh', 'claudeCode', 'omp'] as const;
    if (!(knownHosts as readonly string[]).includes(hostName)) {
      throw new Error(`Unknown host: ${hostName}. Known hosts: ${knownHosts.join(', ')}.`);
    }
    const parsed = coerceBoolean(value);
    if (parsed === undefined) {
      throw new Error(`Invalid hosts.${hostName}.enabled value: ${value}. Use true or false.`);
    }
    config.hosts = { ...config.hosts, [hostName]: { ...config.hosts?.[hostName as 'dsh'], enabled: parsed } };
  } else if (parts.length === 2 && parts[0] === 'serve') {
    // `serve.port` 与 `serve.idleExitSeconds` 都必须是非负整数。
    const field = parts[1]!;
    if (field !== 'port' && field !== 'idleExitSeconds') {
      throw new Error(`Unknown serve setting: ${field}. Use port or idleExitSeconds.`);
    }
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`Invalid serve.${field} value: ${value}. Use a non-negative integer.`);
    }
    // 端口是 16 位整数。这里放行 70000 会得到一个「保存成功」的假象，而
    // serve 启动时仍会拒绝它（main.ts 的 invalid port），服务永远起不来。
    // 0 仍合法：它表示由内核挑一个空闲端口。
    if (field === 'port' && n > 65535) {
      throw new Error(
        `Invalid serve.port value: ${value} (invalid port). Use 0-65535; 0 picks a free port.`,
      );
    }
    // 超过计时器上限的秒数不会「等更久」，而是溢出成 1ms、让服务启动即退出。
    // 在这里拒绝，用户能看到原因；放到运行时只能看到一个莫名其妙关掉的服务。
    if (field === 'idleExitSeconds' && n > MAX_IDLE_EXIT_SECONDS) {
      throw new Error(
        `Invalid serve.idleExitSeconds value: ${value}. Use at most ${MAX_IDLE_EXIT_SECONDS} (the timer limit).`,
      );
    }
    config.serve = { ...config.serve, [field]: n };
  } else {
    const [rawEngineName, field] =
      parts[0] === 'engines' ? [parts[1], parts[2]] : [parts[0], parts[1]];
    // `expose` 是唯一一个嵌套的引擎设置，所以它的键多一段：
    // engines.<engine>.expose.aggregate / .tool。其余字段仍然只到第二段。
    const nestedField =
      field === 'expose' && parts[0] === 'engines' ? parts[3] : undefined;
    if (!rawEngineName || !field) {
      throw new Error(
        `Invalid config key: ${redactSecrets(dottedKey)}. Use "engine" or "engines.<engine>.<${SETTABLE_ENGINE_FIELDS.join('|')}>".`,
      );
    }
    // 文件是按精确的小写规范名回读的，所以一个未知或大小写不对的名字会被存进去、
    // 报成已保存，然后永远不再被读取。在这里拒绝，能把静默的数据丢失
    // 变成一个立刻可以发现、可以修复的错误。
    const engineName = canonicalEngineName(rawEngineName);
    if (!findEngine(engineName)) {
      throw new Error(
        `Unknown engine: ${shownEngineName(rawEngineName)}. Known engines: ${listEngines().join(', ')}.`,
      );
    }
    // `expose` 刻意不在 SETTABLE_ENGINE_FIELDS 里：它是唯一一个嵌套设置，
    // 需要一个额外的键段（.aggregate / .tool），白名单那条字符串直写路径
    // 处理不了它。它由下面的专门分支接手。
    if (field !== 'expose' && !SETTABLE_ENGINE_FIELDS.includes(field as keyof EngineSettings)) {
      throw new Error(
        `Unknown engine setting: ${redactSecrets(field)}. Use ${SETTABLE_ENGINE_FIELDS.join(', ')}, or expose.aggregate / expose.tool.`,
      );
    }
    // 手工编辑的文件在这些位置可能放任何东西。拒绝展开一个非对象，
    // 而不是让写盘结果被弄脏。
    if (config.engines !== undefined && !isPlainObject(config.engines)) {
      throw new Error(
        `The "engines" section of the config file is not an object. Fix or remove it.`,
      );
    }
    if (config.engines?.[engineName] !== undefined && !isPlainObject(config.engines[engineName])) {
      throw new Error(
        `The "engines.${engineName}" entry of the config file is not an object. Fix or remove it.`,
      );
    }
    if (field === 'keylessFetch' || field === 'enabled') {
      const parsed = coerceBoolean(value);
      if (parsed === undefined) {
        throw new Error(`Invalid ${field} value: ${value}. Use true or false.`);
      }
      // 默认启用的引擎：enabled=true 就是「回到默认」，删键更干净。
      // 默认关闭的引擎（OFF_UNLESS_ENABLED）反过来：删键会让它重新落回关闭，
      // 用户点名打开它的那条命令就成了空操作，所以必须把显式 true 写进文件。
      if (field === 'enabled' && parsed && !Object.hasOwn(OFF_UNLESS_ENABLED, engineName)) {
        const settings = config.engines?.[engineName];
        if (settings) {
          delete settings.enabled;
          if (Object.keys(settings).length === 0) {
            delete config.engines?.[engineName];
          }
        }
        writeConfigFile(config, configPath);
        return;
      }
      config.engines ??= {};
      config.engines[engineName] ??= {};
      config.engines[engineName][field] = parsed;
      writeConfigFile(config, configPath);
      return;
    }
    if (field === 'baseURL') {
      const trimmed = value.trim();
      // 空值会取消这项覆盖，回到官方端点。其他任何值都必须是完整的源，
      // 在这里就拒绝，而不是留到搜索时变成一个让人困惑的抓取失败。
      if (trimmed === '') {
        delete config.engines?.[engineName]?.baseURL;
        writeConfigFile(config, configPath);
        return;
      }
      if (!/^https?:\/\//i.test(trimmed)) {
        throw new Error(
          `Invalid baseURL: ${maskUrlCredentials(value)}. Use a full http(s) URL, e.g. https://api.example.com`,
        );
      }
      value = trimmed;
    }
    if (field === 'expose') {
      // 漏掉第三段就说明键写错了：`engines.x.expose` 本身没有值可设，
      // 它是个容器。在这个层级上默默接受只会写进一个没人读的东西。
      if (nestedField !== 'aggregate' && nestedField !== 'tool') {
        throw new Error(
          `Invalid config key: ${redactSecrets(dottedKey)}. Use "engines.<engine>.expose.aggregate" or "engines.<engine>.expose.tool".`,
        );
      }
      const parsed = coerceBoolean(value);
      if (parsed === undefined) {
        throw new Error(`Invalid expose.${nestedField} value: ${value}. Use true or false.`);
      }
      config.engines ??= {};
      config.engines[engineName] ??= {};
      const existing = config.engines[engineName].expose;
      const exposeBlock: { aggregate?: boolean; tool?: boolean } = isPlainObject(existing)
        ? { ...existing }
        : {};
      exposeBlock[nestedField] = parsed;
      config.engines[engineName].expose = exposeBlock;
      writeConfigFile(config, configPath);
      return;
    }
    if (field === 'proxy') {
      const trimmed = value.trim();
      // 空值会取消这项覆盖，回到默认（直连）。存下的值要么是关键字、要么是 URL，
      // 绝不会是半成品：路由器每次运行都会解析它，所以这里存下一个它无法
      // 生效的值，等到出错时就离这条命令很远了。
      if (trimmed === '') {
        delete config.engines?.[engineName]?.proxy;
        writeConfigFile(config, configPath);
        return;
      }
      // 用 sentinel 区分「非法」与「合法的跟随系统代理」。
      //
      // `resolveExplicitProxy` 对 `system` 返回 `undefined`，这是「跟随
      // http_proxy / no_proxy」的**合法**标记；早先这里把 undefined 一律
      // 当非法抛错，于是 `config set <engine>.proxy system` 必然失败，
      // 而错误消息还写着 `Use direct, none, system, or ...`——推荐一个它
      // 自己刚拒绝的值。只能走代理出网的机器上，用户因此只剩手改文件
      // 一条路。
      try {
        resolveExplicitProxy(trimmed);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(message.replace('engines.<name>.proxy', `engines.${engineName}.proxy`));
      }
      value = trimmed;
    }
    config.engines ??= {};
    config.engines[engineName] ??= {};
    config.engines[engineName][field as StringEngineSetting] = value;
  }

  writeConfigFile(config, configPath);
}

/**
 * 配置目录里存着密钥材料，所以按 0700 创建。已存在的目录保持它原有的权限模式：
 * 每次写入都重新收紧，会覆盖用户有意设置的权限，而目录里的文件自带 0600。
 * 在没有 POSIX 权限模式的平台上，chmod 尽力而为。
 */
function ensurePrivateDir(dir: string): void {
  if (fs.existsSync(dir)) {
    return;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 在没有 chmod 的平台上尽力而为
  }
}

/**
 * 把密钥材料写成一个崭新的 0600 文件，再改名就位。
 * writeFileSync 的 mode 只在它**创建**文件时生效：重写一个已存在的 0644 配置，
 * 会让新 key 在 chmod 之前处于人人可读状态；而一个被别人预先放好的文件，
 * 会把内容收进对方的 inode，而 chmod 又会静默失败。同目录的临时文件天生就是
 * 0600，改名替换的是 inode，于是这两个窗口都不存在。
 */
function writePrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(path.dirname(filePath));
  const unique = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  const tmp = path.join(path.dirname(filePath), `.config.${unique}.tmp`);
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 改名失败才是值得报告的那个错误
    }
    throw error;
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // 在没有 chmod 的平台上尽力而为
  }
  // rename 返回不代表目标内容一定是刚写的：回读核对，不一致明确报错。
  const written = fs.readFileSync(filePath, 'utf-8');
  if (written !== content) {
    throw new Error(
      `Write verification failed for ${filePath}: read-back content does not match what was written.`,
    );
  }
}

function writeConfigFile(config: ModsearchConfig, configPath: string): void {
  writePrivateFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * 起始文件只放形状，不放别的东西。预先填满每个引擎和每个默认值，
 * 看起来体贴、实则不是：它把真正的决策埋进了一堆占位符里，而且把今天的默认值
 * 写进文件就等于把它们冻结了，以后默认模型一改，就会被这份副本悄悄覆盖掉。
 */
export const CONFIG_TEMPLATE: ModsearchConfig = {
  // 空表示：使用本机可用的最佳引擎。
  engine: '',
  engines: {},
};

/** 写一个起始配置。除非设置了 force，否则拒绝覆盖已有文件。 */
export function initConfigFile(configPath = currentConfigPath(), force = false): void {
  if (!force && fs.existsSync(configPath)) {
    throw new Error(`${configPath} already exists. Use --force to overwrite.`);
  }
  writePrivateFile(configPath, `${JSON.stringify(CONFIG_TEMPLATE, null, 2)}\n`);
}

/** 文件或环境里持有的每一把 API key，包括被别名折叠挤掉的牺牲者。 */
function knownApiKeys(config: ModsearchConfig, env: NodeJS.ProcessEnv): string[] {
  const keys = new Set<string>(SEEN_API_KEYS.get(config) ?? []);
  const enginesRoot = isPlainObject(config.engines) ? config.engines : {};
  for (const entry of Object.values(enginesRoot)) {
    if (isPlainObject(entry) && typeof entry.apiKey === 'string') {
      for (const apiKey of splitApiKeys(entry.apiKey)) {
        keys.add(apiKey);
      }
    }
  }
  for (const bindings of Object.values(ENV_BINDINGS)) {
    const variable = bindings.apiKey;
    for (const apiKey of splitApiKeys(variable ? env[variable] : undefined)) {
      keys.add(apiKey);
    }
  }
  return [...keys];
}

/**
 * 把已知的每一把 key 从值树的所有字符串里抹掉，最长的 key 优先，
 * 免得互相重叠的较短 key 把较长的 key 切成还能复原的两半。
 * 完全不假设长度：配置层对 apiKey 不设下限，网关发多短的 key 就是多短，
 * 所以哪怕只有一个字符的 key，也要从它出现的每个字符串里抹掉。短 key 会把
 * 视图的可读性撕碎，而这正是正确的失败方式：这份输出是用来粘进 issue 的，
 * 撕碎的视图是安全的，而可读却泄露了凭据的视图不是。
 *
 * 仅限值，这是结构性约定：渲染视图里的每个属性名要么是编译期常量、
 * 要么是注册表里的引擎名，而用户数据（包括手写的引擎拼法）只存在于值里。
 */
function redactValues<T>(value: T, keys: string[]): T {
  const ordered = [...keys].sort((a, b) => b.length - a.length);
  const scrub = (text: string): string => {
    let out = text;
    for (const key of ordered) {
      if (key.length > 0) {
        out = out.split(key).join('[redacted]');
      }
    }
    return out;
  };
  const walk = (node: unknown): unknown => {
    // 已知 key 的拆抹不设长度下限，随后形状网（redactSecrets）再兜住那些
    // 没人声明为 key、但长得像令牌的字符串：粘在模型备注里的 sk- 凭据、
    // 网关 URL 里的 api_key= 参数。一个没有已知形状、又只住在非秘密字段里的
    // 秘密仍是无从得知的；安全文档也是这么写的。
    if (typeof node === 'string') return redactSecrets(scrub(node));
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = Object.create(null);
      for (const [key, entry] of Object.entries(node)) {
        out[key] = walk(entry);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}

/**
 * 渲染生效配置：searchfuse 实际会用什么，而不只是文件里写了什么。环境变量按
 * `engineSettings` 合并它们的方式合并进来，每个值都标注来源（`file` 或 `env`），
 * 别名的引擎键（agy、antigravity、grok、direct）显示在各自的规范名下，
 * API key 则始终保持遮掩。
 *
 * 脱敏在这里是一条边界，而不是逐字段的习惯：这份输出的产品契约就是
 * 「可以安全地粘进 issue」。key 在它自己的字段里被遮掩，在同一行的其他所有
 * 字段里被抹掉（以前一把粘进网关 URL 或模型备注里的 key，会在隔着它自己那个
 * 遮掩位的相邻字段里被完整打印出来），URL 里的凭据被遮掩，未知的引擎名变成
 * note 值而不是属性名，最后再对整个树里的每个字符串做一遍已知 key 的抹除。
 */
export function renderEffectiveConfig(
  config: ModsearchConfig,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const tag = (value: string | boolean, source: 'file' | 'env') => `${value} (${source})`;

  const out: Record<string, unknown> = {};
  out.engine = config.engine ? tag(config.engine, 'file') : '(unset: automatic)';
  out.cooldown = config.cooldown ? tag(config.cooldown, 'file') : 'on (default)';
  // 这个开关可以改了（抓页恢复后它是 TargetPolicy 的唯一来源），所以必须回显：
  // 设了却看不到，用户会以为没生效。
  out.allowPrivateNetwork =
    config.allowPrivateNetwork === true ? tag('on', 'file') : 'off (default)';

  const engines: Record<string, Record<string, string>> = {};
  const notes: string[] = [];
  const ensure = (name: string) => {
    engines[name] ??= {};
    return engines[name];
  };

  const shown = (field: string, value: unknown, entryKeys: string[]): string => {
    if (field === 'apiKey') {
      return maskKeys(String(value));
    }
    let text = String(value);
    if (field === 'baseURL' || field === 'proxy') {
      // 两者都可能在 userinfo 里携带凭据（`http://user:pass@host`），
      // 而这份输出是要能安全粘进 issue 的。
      text = maskUrlCredentials(text);
    }
    // 同行清洗：这一行自己的 key 不能存活在它的其他字段里。
    for (const entryKey of entryKeys) {
      text = text.split(entryKey).join('[redacted]');
    }
    return text;
  };

  // 先处理文件里的设置，别名的键折叠到各自的规范引擎。注册表不认识的引擎名
  // 永远不会变成属性名：手写的拼法是用户数据，而用户数据只存在于值里。
  for (const [rawName, settings] of Object.entries(config.engines ?? {})) {
    if (!isPlainObject(settings)) {
      notes.push(`engines entry is not an object and was ignored`);
      continue;
    }
    const canonical = canonicalEngineName(rawName);
    if (!findEngine(canonical)) {
      notes.push(`unknown engine entry (not one of: ${listEngines().join(', ')})`);
      continue;
    }
    const target = ensure(canonical);
    const entryKeys = splitApiKeys(
      typeof settings.apiKey === 'string' ? settings.apiKey : undefined,
    );
    for (const field of SETTABLE_ENGINE_FIELDS) {
      const value = settings[field];
      if (value === undefined) {
        continue;
      }
      target[field] = tag(shown(field, value, entryKeys), 'file');
    }
    // `expose` 是嵌套设置，白名单那个循环看不到它。一个引擎设了露出形态却
    // 在 `config show` 里什么都不显示，等于让人无法确认自己刚写的配置。
    if (isPlainObject(settings.expose)) {
      const expose = settings.expose as { aggregate?: unknown; tool?: unknown };
      const parts: string[] = [];
      if (typeof expose.aggregate === 'boolean') {
        parts.push(`aggregate=${expose.aggregate}`);
      }
      if (typeof expose.tool === 'boolean') {
        parts.push(`tool=${expose.tool}`);
      }
      if (parts.length > 0) {
        target.expose = tag(parts.join(', '), 'file');
      }
    }
  }

  // 环境变量覆盖，用的正是 engineSettings 应用的那套绑定。环境变量的值
  // 压过文件，所以它连来源标注也一并覆盖。
  for (const [engineName, bindings] of Object.entries(ENV_BINDINGS)) {
    const canonical = canonicalEngineName(engineName);
    const entryKeys = splitApiKeys(bindings.apiKey ? env[bindings.apiKey] : undefined);
    for (const [field, envName] of Object.entries(bindings) as Array<
      [StringEngineSetting, string]
    >) {
      const value = env[envName]?.trim();
      if (!value || (field === 'apiKey' && splitApiKeys(value).length === 0)) {
        continue;
      }
      ensure(canonical)[field] = tag(shown(field, value, entryKeys), 'env');
    }
  }

  out.engines = engines;
  if (notes.length > 0) {
    out.notes = notes;
  }

  // 其余已知顶层段：运行时真的会读它们，config show 却曾只显示上面四个键。
  // 用户排查「aggregate/serve/hosts/mcp 到底读到了没」时，最自然的结论就是
  // 「没读到」。只渲染文件里存在的段，缺省时不制造噪声。
  //
  // 这几个段的形状是开放的手写 JSON，所以不逐字段解构；它们的内容由最后的
  // redactValues 统一清洗。mcp 例外：headers/env 本身就是凭据容器，必须
  // 在渲染时就按结构遮掉（见 maskMcpForDisplay）。
  for (const key of ['aggregate', 'serve', 'hosts', 'fetchEngines'] as const) {
    const value = (config as Record<string, unknown>)[key];
    if (value !== undefined) {
      out[key] = value;
    }
  }
  if (config.mcp !== undefined) {
    out.mcp = maskMcpForDisplay(config.mcp);
  }

  // 最后一道防线：视图里的任何字符串都不许有已知 key 存活下来，
  // 无论它被粘进了哪个字段或哪条 note。
  return JSON.stringify(redactValues(out, knownApiKeys(config, env)), null, 2);
}

/**
 * MCP 段的展示副本：请求头与环境变量的值是凭据，逐个遮掉。
 *
 * 为什么不能整段 stringify 后只靠最后的 redactValues：那道网认的是「已知
 * key 原文」与「已知令牌形状」，一个自定义请求头（`X-Auth: my-secret`）
 * 两者都不匹配，会原样进到可以粘进 issue 的输出里。
 */
function maskMcpForDisplay(value: unknown): unknown {
  /** 整棵子树都是凭据容器：保留键名，叶子一律换成占位符。 */
  const maskAllLeaves = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(maskAllLeaves);
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node)) {
        out[key] = maskAllLeaves(entry);
      }
      return out;
    }
    return '****';
  };
  const SECRET_CONTAINERS = new Set(['headers', 'env']);
  const SECRET_FIELDS = /^(api[-_]?key|token|secret|password|authorization|cookie)$/i;
  const walk = (node: unknown, parent: string | undefined): unknown => {
    if (typeof node === 'string') {
      if (parent === 'url' || parent === 'endpoint') {
        return maskUrlCredentials(node);
      }
      return redactSecrets(node);
    }
    if (Array.isArray(node)) {
      return node.map((entry) => walk(entry, parent));
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(node)) {
        if (SECRET_CONTAINERS.has(key)) {
          out[key] = maskAllLeaves(entry);
          continue;
        }
        out[key] = SECRET_FIELDS.test(key) ? '****' : walk(entry, key);
      }
      return out;
    }
    return node;
  };
  return walk(value, undefined);
}

/**
 * 打码一个密钥，用于 `config show` 这类「可以安全粘进 issue」的输出。
 *
 * 门槛定在 16：`abcdefghi` 这种 9 字符的 key 按旧的 `slice(0,6)+slice(-2)`
 * 会露出 8 个字符，只剩 1 个未知——对一个自称「可安全粘贴」的输出而言，
 * 这等于把密钥交出去。16 以下一律全遮；之上只留 4+2。
 */
function maskKey(key: string): string {
  if (key.length < 16) {
    return '****';
  }
  return `${key.slice(0, 4)}...${key.slice(-2)}`;
}

function maskKeys(value: string): string {
  const keys = splitApiKeys(value);
  return keys.length > 0 ? keys.map(maskKey).join(', ') : '****';
}
