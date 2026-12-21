// modsearch dsh 插件的浏览器半边：设置卡片。
//
// dsh 的 Web 用户没有终端，`modsearch config set` 在那里够不着，引擎密钥
// 也就没有输入的口子。dsh 不会按设置 schema 渲染通用表单，所以这张卡片
// 通过 slot 贡献出去，而不是声明成一份 schema：dsh 0.1.6-alpha.2 起是
// 插件页上的 `plugins.bundle.config`，之前是设置页里的
// `settings.plugin.item`。它读写插件自己的路由，那条路由掌管
// ~/.searchfuse/config.json：浏览器永远看不到 API 密钥，也永远不会拿空值
// 覆盖已保存的密钥。
//
// 按 lazy-CJS 包协议手写（window.__ModuleLoader__.load，工厂函数返回
// cordis-plugin 的导出），所以没有构建步骤，也不从 dsh 客户端包里 import：
// 与宿主半边同样的零依赖立场。

/**
 * 宽松对象类型。理由与 dsh/index.ts 里的同名类型一样：这个文件里大量
 * 「先建空对象再逐键填空」的写法，`{}` 会被推断成没有属性的空类型。
 * 这些对象的形状由宿主下发的 JSON 决定，写死只会让改字段时还要改类型。
 */
type Bag = Record<string, any>;

/**
 * 宿主下发给卡片的那份摘要。字段全部来自服务端 `/modsearch/config` 的应答，
 * 这里只记录卡片真的读到的键；多出来的键由 `[others: string]: any` 兜住。
 *
 * 这些字段全部可选：老版本宿主、或某次应答缺了某一段，卡片都应该继续渲染，
 * 只是把对应的控件退化成空值，而不是整张卡片崩掉。
 */
interface EngineSummary {
  engine?: string;
  keyed?: string[];
  endpoints?: string[];
  models?: string[];
  engines?: Record<string, Bag>;
  mcp?: Record<string, Bag>;
  readiness?: Bag;
  /** 文件里写下的引擎尝试顺序，只含用户亲手排过的名字。 */
  engineOrder?: string[];
  /** 当前的聚合模式；未写等于 'chain'。 */
  aggregateMode?: string;
  [others: string]: any;
}

/**
 * 卡片内存里那份待保存的草稿。
 *
 * 与 `EngineSummary` 的关系是「用户改到一半的值」对「文件里此刻的值」。引擎
 * 维度的字段只有正在编辑的那一个引擎用得上（`editTarget`），其余引擎共用同一
 * 份草稿，所以每个字段都必须允许空串这个「不改动」的哨兵值。
 */
interface CardDraft {
  engine: string;
  enabled: Bag;
  editTarget: string;
  exposeState: string;
  apiKey: string;
  baseURL: string;
  model: string;
  proxy: string;
  toolName: string;
  mcpTarget: string;
  mcpUrl: string;
  /**
   * 三态哨兵：`undefined` 表示没动过（不提交），空串表示显式清除，
   * 其它值是新的代理地址。空串与「没动过」必须分得开，否则用户永远
   * 没有办法从卡片上删掉一条已存的代理。
   */
  mcpProxy?: string;
  mcpEnabled: boolean;
  /** 卡片上拖动与序号输入共同维护的那份顺序。 */
  engineOrder: string[];
  /** 'rrf' 并发融合，'chain' 一次试一个。 */
  aggregateMode: string;
  /** 每个宿主接入开关的草稿值，按宿主名索引。 */
  hostEnabled: Bag;
  [others: string]: any;
}

/** 页脚状态：与本地化文案解耦，语言切换不改变语义。 */
interface CardNote {
  kind: 'idle' | 'saving' | 'saved' | 'load-error' | 'save-error' | 'serve-error';
  detail?: string;
}

function noteText(note: CardNote, t: Bag): string {
  switch (note.kind) {
    case 'saving':
      return t.saving;
    case 'saved':
      return t.saved;
    case 'load-error':
      return note.detail || t.loadFailed;
    case 'save-error':
      return note.detail || t.saveFailed;
    case 'serve-error':
      // 函数替换：reason 来自服务端错误或路径，含 $&、$'、$$ 时不能展开成捕获组。
      return String(t.serveStartFailed).replace('{reason}', () => note.detail || t.saveFailed);
    default:
      return '';
  }
}

/**
 * 把 catch 抓到的未知值收窄成「有 message 的错误」。
 *
 * `catch` 的绑定在严格模式下是 unknown，而抛出来的东西什么形状都可能是：
 * Error、字符串、带 code 的 Node 错误、甚至 null。直接读 `.message` 会在类型
 * 层面被拒绝，在运行层面则对字符串抛异常得出一片空白。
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

/** dsh 的浏览器端按 lazy-CJS 包协议加载插件，这个全局由宿主注入。 */
const hostWindow = window as unknown as Bag;

hostWindow.__ModuleLoader__.load({
  id: '@wenaixi/searchfuse',
  factory: (require: (id: string) => any) => {
    var module: { exports: Bag } = { exports: {} };
    var exports: Bag = module.exports;

    // 卡片提供的引擎，逐项与 src/providers/index.ts 的 ROLE_PREFERENCE.search
    // 一致。这是**路由基准顺序，不是文档展示顺序**：文件里没点名的引擎按它
    // 补在后面（effectiveOrder），用户在卡片上拖动一次，这组相对顺序就会被
    // 写进 engineOrder，成为真实的链式尝试顺序。改这里必须同步
    // ROLE_PREFERENCE，src/dshClient.test.ts 有一条逐项比对守着两边相等。
    var ENGINES = [
      'firecrawl',
      'keenable',
      'anysearch',
      'youcom',
      'antigravity-cli',
      'tavily',
      'exa',
    ];

    // 既不需要密钥、也不需要注册就能搜索的引擎。
    var KEYLESS_ENGINES = ['firecrawl', 'keenable', 'anysearch', 'youcom'];

    var CHAIN_ENGINES = ENGINES;

    // 插件页按 npm 包名把配置分派给对应的 bundle。
    var PACKAGE_NAME = '@wenaixi/searchfuse';

    // 用两套短标签，而不是一个 locale 包：这张卡片总共几十个字符串，
    // 为它配一个包，机械开销比被标注的东西本身还大。
    var TEXT = {
      en: {
        title: 'Search engine (SearchFuse)',
        subtitle: 'Search engine provider configuration.',
        // 插件页上的小标题，那里已经写着插件名。
        section: 'Engine settings',
        automatic: 'Automatic (chain order decides)',
        // 免密钥这个默认说法放在列表里，也就是用户选引擎的地方。
        keylessSuffix: ' (keyless free tier)',
        mcpSection: 'MCP servers',
        mcpHint:
          'Context7 and grep are registered by default. Set a proxy per server if one needs to reach the network differently from the rest.',
        mcpDefault: 'default',
        mcpUrl: 'Server URL',
        mcpProxy: 'Proxy',
        mcpProxyHint:
          'Empty keeps the machine proxy. "direct" or "none" bypasses it for this server alone.',
        mcpEnabled: 'Enabled',
        mcpDisabled: 'disabled',
        notReadyLabel: 'not ready',
        keySetLabel: 'key set',
        envBadge: 'env',
        autoToggleHint: 'Include this engine in automatic routing',
        // 卡片表面的状态徽章：只说明「现在是什么状态」，不解释怎么改。
        badgeNoKey: 'no key',
        badgeProxy: 'proxy',
        badgeDirect: 'direct',
        badgeLoggedIn: 'signed in',
        badgeLoggedOut: 'not signed in',
        badgeOff: 'off',
        // 顺序与聚合模式。
        orderHint: 'Drag the card, or type a number, to change the try order.',
        rankLabel: 'Try order',
        // 列表内与成对信息之间的分隔符跟着界面语言走：英文用半角，
        // 中文用全角。写死任何一个都会让另一种语言读起来别扭。
        listSeparator: ', ',
        pairSeparator: '; ',
        rankInvalid: 'Enter a position between 1 and {n}.',
        modeLabel: 'Run mode',
        modeRrf: 'Fuse in parallel',
        modeChain: 'One at a time',
        modeRrfHint: 'Ask every enabled engine at once and merge the answers.',
        modeChainHint: 'Try one engine; only move on when it fails. Order matters.',
        // 宿主接入区。
        hostsSection: 'Host integration',
        hostsHint: 'Wire searchfuse into other harnesses, and see whether they loaded.',
        // 本地服务。它决定其他宿主走 HTTP 还是退回子进程，而那条降级路径
        // 用户完全感知不到，所以必须报出来。
        serveSection: 'Local service',
        serveRunning: 'Running on port {port}',
        serveStopped: 'Not running',
        serveUnknown: 'Status unknown',
        serveStart: 'Start it',
        serveStartHint: 'Starts the shared search service. Other harnesses will use it too.',
        serveStartFailed: 'Could not start: {reason}',
        hostLoaded: 'loaded',
        hostNotLoaded: 'not installed',
        hostStale: 'out of date',
        hostPartial: 'incomplete',
        hostToggleHint: 'Turn this host integration on or off',
        hostNeedsSync: 'Run `searchfuse hosts sync` to bring it up to date.',
        // 状态总览与引擎分组（设置界面重构）。
        overviewEngines: '{n} engines ready',
        overviewNoEngines: 'no engine ready',
        overviewMcp: '{n} MCP on',
        strategyTitle: 'Search strategy',
        strategyHint:
          'The preferred engine answers first; the rest of the chain is the fallback order.',
        advancedTitle: 'Advanced (endpoint / model / proxy / exposure)',
        advancedCustomized: '{n} customized',
        keyPlaceholderEnv: 'Using the environment variable (type to override)',
        keyPlaceholderSet: 'Key saved (leave blank to keep)',
        engine: 'Preferred engine',
        enginesTitle: 'Engines',
        apiKey: 'API key',
        apiKeyHint:
          'Separate multiple keys with commas. SearchFuse rotates to the next key after authentication, rate-limit, or quota failures.',
        baseUrl: 'Base URL',
        model: 'Model',
        unset: 'not set',
        endpointFallback: 'Built-in official endpoint, leave blank to use it',
        maskedEndpoint:
          'This URL shows its credentials masked (***). Saving it as-is would write *** into the config: re-enter the full URL with the real credentials first.',
        modelFallback: 'engine default',
        save: 'Save',
        saving: 'saving...',
        saved: 'saved',
        loading: 'loading...',
        discard: 'Discard',
        cliNote: 'This engine runs a local command-line tool: no key, no endpoint.',
        youcomNote:
          "Runs on You.com's keyless free tier (100 searches a day per IP): no key, no endpoint.",
        envNote:
          'This key comes from an environment variable, which overrides the config file. Clear the variable to let a saved key take effect.',
        autoUnknown: 'Engine status is unavailable right now, so every engine is listed.',
        autoEmpty: 'No engine is ready on this machine yet.',
        // 两条针对具体引擎的附注，各自由独立分支渲染，删掉任何一条都不必
        // 动卡片的其他部分。
        keylessTier: 'Runs on the keyless free tier by default. Add a key to raise the quota.',
        loadFailed: 'load failed',
        saveFailed: 'save failed',
        retry: 'Retry',
        exposeTitle: 'How this engine is exposed',
        exposeHint:
          'Choose one form per engine: join the fused web_search answer, stand alone as a tool the model can call by name, both, or off.',
        exposeStates: {
          aggregate: 'Fused into web_search only',
          tool: 'Standalone tool only',
          both: 'Fused and standalone',
          off: 'Off',
        },
        toolNameLabel: 'Tool name',
        toolNameHint:
          'The name the model calls. Two engines cannot share a name, and the built-in tool names are reserved.',
        proxyLabel: 'Proxy',
        proxyFallback: 'Empty is direct. Write "system" to follow the machine proxy',
        proxyHint:
          'Direct is the default: a local proxy mostly adds "connection refused" and "the proxy timed out" to calls that would otherwise just work. "direct" and "none" say so out loud; "system" follows http_proxy.',
      },
      zh: {
        // 不叫「网页搜索」：dsh 自带一张「网页搜索（DeepSeek 搜索提供方）」卡片，
        // 同一份列表里两个开头一样的名字谁也认不出来。这个名字与同门插件的
        // 「视觉引擎（ModLens）」成对。
        title: '搜索引擎（SearchFuse）',
        subtitle: '搜索引擎提供商配置。',
        section: '引擎设置',
        automatic: '自动（按故障转移顺序）',
        keylessSuffix: '（免注册免费）',
        mcpSection: 'MCP 服务',
        mcpHint:
          'context7 与 grep 默认注册。某个服务需要走不同的网络路径时，可以单独给它配代理。',
        mcpDefault: '默认',
        mcpUrl: '服务地址',
        mcpProxy: '代理',
        mcpProxyHint: '留空跟随系统代理；填 "direct" 或 "none" 表示这个服务单独直连。',
        mcpEnabled: '启用',
        mcpDisabled: '已禁用',
        notReadyLabel: '未就绪',
        keySetLabel: '已存密钥',
        envBadge: '环境变量',
        autoToggleHint: '让这个引擎参与自动故障转移',
        // 卡片表面的状态徽章：只说明「现在是什么状态」，不解释怎么改。
        badgeNoKey: '未配密钥',
        badgeProxy: '走代理',
        badgeDirect: '直连',
        badgeLoggedIn: '已登录',
        badgeLoggedOut: '未登录',
        badgeOff: '已关闭',
        // 顺序与聚合模式。
        orderHint: '拖动卡片，或直接输入序号，调整尝试顺序。',
        rankLabel: '尝试顺序',
        listSeparator: '，',
        pairSeparator: '；',
        rankInvalid: '请输入 1 到 {n} 之间的名次。',
        modeLabel: '运行方式',
        modeRrf: '并发融合',
        modeChain: '逐个退避',
        modeRrfHint: '同时向所有已启用引擎提问，再融合答案。',
        modeChainHint: '一次只试一个引擎，失败才轮到下一个。顺序有意义。',
        // 宿主接入区。
        hostsSection: '宿主接入',
        hostsHint: '把 searchfuse 接到其他 harness，并查看它们是否真的加载了。',
        // 本地服务。它决定其他宿主走 HTTP 还是退回子进程，而那条降级路径
        // 用户完全感知不到，所以必须报出来。
        serveSection: '本地服务',
        serveRunning: '运行中，端口 {port}',
        serveStopped: '未运行',
        serveUnknown: '状态未知',
        serveStart: '拉起',
        serveStartHint: '拉起后，其他宿主的搜索也会走这个服务。',
        serveStartFailed: '拉起失败：{reason}',
        hostLoaded: '已加载',
        hostNotLoaded: '未安装',
        hostStale: '需要更新',
        hostPartial: '不完整',
        hostToggleHint: '打开或关闭这个宿主接入',
        hostNeedsSync: '运行 `searchfuse hosts sync` 让它对齐。',
        // 状态总览与引擎分组（设置界面重构）。
        overviewEngines: '{n} 个引擎可用',
        overviewNoEngines: '没有可用的引擎',
        overviewMcp: '{n} 个 MCP 已启用',
        strategyTitle: '搜索策略',
        strategyHint: '首选引擎先答，其余按故障转移顺序接手。',
        advancedTitle: '高级选项（端点 / 模型 / 代理 / 露出形态）',
        advancedCustomized: '已自定义 {n} 项',
        keyPlaceholderEnv: '正在使用环境变量（输入以覆盖）',
        keyPlaceholderSet: '已保存密钥（留空保持不变）',
        engine: '首选引擎',
        enginesTitle: '引擎',
        apiKey: 'API 密钥',
        apiKeyHint: '多个密钥用英文逗号分隔。鉴权、限流或配额失败时会自动轮换到下一个密钥。',
        baseUrl: '接口地址',
        model: '模型',
        unset: '未设置',
        endpointFallback: '内置官方地址，留空即可使用',
        maskedEndpoint:
          '这个地址的凭据已被脱敏显示（***）。直接保存会把 *** 写回配置：请先重填含真实凭据的完整地址。',
        modelFallback: '使用该引擎默认值',
        save: '保存',
        saving: '保存中…',
        saved: '已保存',
        loading: '加载中…',
        discard: '放弃修改',
        cliNote: '该引擎走本机命令行工具，无需密钥和接口地址。',
        youcomNote: '走 You.com 免注册免费额度（每个 IP 每天 100 次），无需密钥和接口地址。',
        envNote: '该密钥来自环境变量，环境变量优先于配置文件。清掉变量后保存的密钥才会生效。',
        autoUnknown: '暂时读不到引擎状态，所以列出全部引擎。',
        autoEmpty: '本机暂无就绪的引擎。',
        keylessTier: '默认使用免注册的免费额度，填入密钥可提高配额。',
        loadFailed: '加载失败',
        saveFailed: '保存失败',
        retry: '重试',
        exposeTitle: '这个引擎怎么露出',
        exposeHint:
          '每个引擎选一种形态：只参与 web_search 融合、只作为独立工具供模型点名调用、两者兼得，或关闭。',
        exposeStates: {
          aggregate: '只融入 web_search',
          tool: '只作为独立工具',
          both: '既融合也独立',
          off: '关闭',
        },
        toolNameLabel: '工具名',
        toolNameHint: '模型调用时看到的名字。两个引擎不能同名，内置工具名已被占用。',
        proxyLabel: '代理',
        proxyFallback: '留空即直连。填 "system" 才跟随系统代理',
        proxyHint:
          '默认直连：一条本地代理通常只会给本来能通的调用添上两类故障——「连接被拒」与「代理超时」。"direct" 和 "none" 是直连的显式写法，"system" 则跟随 http_proxy。',
      },
    };

    // 这张卡片说的语言。`active` 是 dsh 自己的界面语言，前提是 locale
    // 服务在场能报出来。优先问它，因为页面语言并不是答案：构建出来的
    // index.html 把 `<html lang="zh-CN">` 冻死了，从不重写，于是设为英文的
    // 用户仍会读到一张中文卡片。服务缺席时（老版本宿主、不带 locale 的
    // profile），才由页面语言、再退到浏览器语言来定。
    function labels(active: string | undefined): Bag {
      var lang = (
        active ||
        document.documentElement.lang ||
        navigator.language ||
        'en'
      ).toLowerCase();
      return lang.indexOf('zh') === 0 ? TEXT.zh : TEXT.en;
    }

    // 请求失败时页脚显示什么。服务器说了什么就原样带过来，不翻译
    // （'unknown engine: x'、某个路径错误）：那是诊断信息，把它映射成错误码
    // 换来的会是一张翻译表，接触面远大于这张卡片本身的价值。只有静默的
    // 情况——没有任何细节可显示——才给一行本地化文案。
    function noteFrom(error: any, fallback: string): string {
      // message 为空的 Error 属于「没有细节」那一类，不该被字符串化：
      // 对它调 String(error) 只会得到 'Error'。
      var detail =
        error && typeof error.message === 'string' ? error.message : error ? String(error) : '';
      return detail || fallback;
    }

    /**
     * 读取一次配置请求的响应：先读文本再决定怎么解析，不把 JSON 解析异常当诊断。
     * 非 2xx 优先用 JSON 对象的 error/message，再退回纯文本（截断 200 字符），
     * 统一带 HTTP 状态码；2xx 但非 JSON 给出可读的 non-JSON 提示。
     */
    async function readResponse(r: any): Promise<Bag> {
      var text = '';
      var status: any = 'error';
      var fromJson = '';
      var detail = '';
      try {
        if (r && typeof r.text === 'function') {
          text = await r.text();
        } else if (r && typeof r.json === 'function') {
          // 兼容只实现 json() 的旧测试桩；真实 Response 总有 text()。
          text = JSON.stringify(await r.json());
        }
      } catch {
        status = r && r.status !== undefined ? r.status : 'error';
        throw new Error('HTTP ' + status + ' (failed to read response body)');
      }
      var body: any;
      try {
        body = text ? JSON.parse(text) : undefined;
      } catch {
        body = undefined;
      }
      if (!r || !r.ok) {
        status = r && r.status !== undefined ? r.status : 'error';
        fromJson =
          body && typeof body === 'object'
            ? typeof body.error === 'string'
              ? body.error
              : typeof body.message === 'string'
                ? body.message
                : ''
            : '';
        detail = fromJson || (typeof text === 'string' ? text.trim().slice(0, 200) : '');
        throw new Error('HTTP ' + status + (detail ? ' ' + detail : ''));
      }
      if (body === undefined || body === null || typeof body !== 'object') {
        throw new Error('HTTP ' + r.status + ' returned a non-JSON response');
      }
      return body as Bag;
    }

    /** 这个引擎是否根本就有密钥和接口地址可配。 */
    function keyed(summary: Bag, engine: string): boolean {
      return engine !== '' && (summary.keyed || []).indexOf(engine) >= 0;
    }

    /** 这个引擎是否接受 base URL（需要密钥的那几个引擎）。 */
    function endpointable(summary: Bag, engine: string): boolean {
      return engine !== '' && (summary.endpoints || []).indexOf(engine) >= 0;
    }

    /**
     * 某次运行是否读取这个引擎的 `model` 设置。 */
    function modelled(summary: Bag, engine: string): boolean {
      return engine !== '' && (summary.models || []).indexOf(engine) >= 0;
    }

    /**
     * 一个引擎的露出形态，取自四个具名状态之一。
     *
     * `aggregate` 和 `tool` 彼此正交，若把它们显示成两个独立的勾选框，就会
     * 引导出「这是两个互不相关的开关」这种读法。它们其实是对形态的一次
     * 选择：一个引擎加入融合答案、变成模型可以点名调用的工具、两者兼得，
     * 或者关闭。把二者收拢成一次单选，这项选择才以它本来的样子呈现。
     */
    var EXPOSE_STATES = ['both', 'aggregate', 'tool', 'off'];

    /**
     * 与 src/config.ts 的 coerceBoolean 同语义：真布尔，或 'true'/'false'
     * 字符串（大小写、首尾空白任意），其余一律 undefined。
     *
     * 客户端不能 import src/（tsconfig.dsh.json 只管两个入口），所以这里
     * 自带一份小的。必须与后端同一判据：后端已经认字符串，卡片若只认严格
     * 布尔，手写 "aggregate": "false" 会被显示成 aggregate 而实际行为是 off。
     */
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
     * 拖动事件是否来自卡片里的交互控件。
     *
     * 整张引擎卡片是可拖的，但输入框里选中一段文本再拖，人不想要的是
     * 文本，不是整张卡片换位。事件从这些控件冒泡到卡片的拖动处理器时，
     * 一律按「不是卡片拖动」处理。判据放在一处，两个处理器读同一份。
     */
    function fromInteractiveControl(event: Bag): boolean {
      const source = event && event.target;
      return !!(
        source &&
        typeof source.closest === 'function' &&
        source.closest('input, textarea, select, button, [contenteditable="true"]')
      );
    }

    function exposeState(summary: Bag, engine: string): string {
      var settings = (summary.engines && summary.engines[engine]) || {};
      var expose = settings.expose || {};
      var aggregate = coerceBoolean(expose.aggregate) !== false;
      var tool = coerceBoolean(expose.tool) === true;
      if (settings.enabled === false) {
        return 'off';
      }
      if (aggregate && tool) {
        return 'both';
      }
      if (aggregate) {
        return 'aggregate';
      }
      if (tool) {
        return 'tool';
      }
      // 两个标记都没设：引擎仍然能直接应答，所以把它称作关闭，会是一句
      // 保存动作兜不住谎。
      return 'off';
    }

    /**
     * 某个状态所代表的曝光标记。
     *
     * **只返回 `{aggregate, tool}`**，不含 `enabled`。后端读的是
     * `patch.expose.aggregate` 与 `patch.expose.tool` 两个扁平字段；早先
     * 这里返回 `{ enabled, expose: {…} }` 整个塞进 `payload.expose`，后端
     * 拿到的 `patch.expose.aggregate` 是 undefined，`next` 为空对象，
     * `Object.keys(next).length > 0` 判假，于是**一个字都不写**——用户
     * 改了形态、看到「已保存」，配置里却没动。
     *
     * `enabled` 走另一条通道：`payload.enabled[editName]`，见 savePayload。
     */
    function stateToExpose(state: string): Bag {
      if (state === 'off') {
        return { aggregate: false, tool: false };
      }
      if (state === 'both') {
        return { aggregate: true, tool: true };
      }
      if (state === 'tool') {
        return { aggregate: false, tool: true };
      }
      return { aggregate: true, tool: false };
    }

    /** 某个状态是否意味着「这个引擎不参与自动路由」。 */
    function stateIsOff(state: string): boolean {
      return state === 'off';
    }

    /** 状态包含独立工具时显示的工具名。 */
    function toolNameFor(summary: Bag, engine: string): string {
      var settings = (summary.engines && summary.engines[engine]) || {};
      return settings.toolName || engine + '_search';
    }


    /**
     * 本地服务状态的三态。
     *
     * 旧版摘要没有 `serve` 段时返回 'unknown' 而不是 'stopped'：把「不知道」
     * 报成「没在跑」会让卡片一直挂着拉起按钮，而那可能只是一份旧摘要。
     * 三态也守住「别假装知道」这条：摘要没说的事，界面就不该替它下结论。
     */
    function serveLabel(summary: Bag): string {
      var serve = summary?.serve;
      if (serve === undefined || serve === null) return 'unknown';
      return serve.running === true ? 'running' : 'stopped';
    }

    // 引擎切换或新的摘要到达时的下一份草稿。那些字段属于新选中的引擎，
    // 所以切换引擎永远不会把一个引擎的接口地址拷贝到另一个引擎上。
    //
    // `carry` 是上一份草稿，里面那些「与具体引擎无关」的用户改动要带过来：
    // 勾选、拖动顺序、聚合模式。不带的话，用户把三个引擎拖好、接着去改
    // 一个密钥，顺序就被悄悄还原了 —— 那是这张卡片最不该犯的错。
    function nextDraft(summary: EngineSummary, engine: string, carry?: CardDraft): CardDraft {
      // engine 为 '' 本身就是一种答案：未固定，由可用性决定。此时不存在
      // 某个引擎的密钥该放进这些字段，于是它们保持为空，卡片再说明怎么把
      // 它们找回来。
      var current = (summary.engines?.[engine] as Bag) || { baseURL: '', model: '' };
      // 当前生效的完整顺序：文件里写过的按那个名次，其余按展示顺序补在后面。
      // 卡片显示的、拖动改的、序号框写的，都是这一份。
      var order = effectiveOrder(summary);
      return {
        engine: engine,
        apiKey: '',
        baseURL: current.baseURL || '',
        model: current.model || '',
        // 空表示「不改动文件里的值」，与 API 密钥字段空着时的含义一致。
        // 否则，预填的代理会让每一次哪怕只改了别处的保存都重写文件。
        proxy: '',
        toolName: current.toolName || '',
        exposeState: exposeState(summary, engine),
        engineOrder: carry && Array.isArray(carry.engineOrder) ? carry.engineOrder.slice() : order,
        aggregateMode: carry ? carry.aggregateMode : (summary.aggregateMode || 'chain'),
        // 宿主开关：摘要里的生效值作初始，carry 时保留用户的改动。
        hostEnabled: carry
          ? carry.hostEnabled
          : Object.assign({}, (summary.hosts && summary.hosts.enabled) || {}),
        enabled: Object.assign(
          {},
          (carry && carry.enabled) ||            Object.fromEntries(
              ENGINES.map((name) => [name, summary.engines?.[name]?.enabled !== false]),
            ),
        ),
        // 正在原地展开编辑的引擎。'' 表示没有展开任何一个。
        //
        // 它与 draft.engine 是**两件不同的事**：engine 是「首选引擎」，会
        // 写进配置文件；editTarget 只是「这张卡片此刻在看哪一个」。
        // 之前把两者合成一个下拉框，于是想改 exa 的密钥得先把它设成首选，
        // 顺序完全反了 —— 那是把编辑器和偏好强行绑在一起。
        //
        // nextDraft 的入参就是「要为哪个引擎准备草稿」，所以它天然
        // 就是 editTarget。savePayload 也只按 editTarget 提交字段。
        editTarget: engine,
        // MCP 的编辑区：`mcpTarget` 是当前展开的 server，其余是该 server
        // 的待提交值。`mcpProxy` 是 undefined 而不是空串：空串现在表示
        // 「显式清除已存的代理」，没动过必须是另一个值。
        //
        // 有 carry 时（切换编辑目标）这些字段也要带过来：它们与具体引擎
        // 无关，丢掉等于把用户在 MCP 区打到一半的输入静默抹掉。三态代理
        // 原样搬运，undefined 仍然是「没动过」。
        mcpTarget: carry && typeof carry.mcpTarget === 'string' ? carry.mcpTarget : '',
        mcpUrl: carry && typeof carry.mcpUrl === 'string' ? carry.mcpUrl : '',
        mcpProxy: carry ? carry.mcpProxy : undefined,
        mcpEnabled: carry ? carry.mcpEnabled !== false : true,
      };
    }

    /**
     * 当前生效的完整引擎顺序。
     *
     * 文件里只记用户亲手排过的几个，其余引擎没点过名。卡片要显示一个完整
     * 的列表，所以把没名列的按展示顺序补在后面 —— 与 src/config.ts 的
     * orderEngines() 同一个语义，只是那边排的是引擎链、这边排的是卡片。
     *
     * 补齐的东西留在卡片里，不回写文件：用户根本没排过的引擎不该因为打开
     * 一次卡片就被写进 engineOrder。
     */
    function effectiveOrder(summary: EngineSummary): string[] {
      var listed = Array.isArray(summary.engineOrder) ? summary.engineOrder : [];
      var rank: Record<string, number> = {};
      listed.forEach((name, index) => {
        if (typeof name === 'string' && rank[name] === undefined) rank[name] = index;
      });
      var known: string[] = [];
      var rest: string[] = [];
      ENGINES.forEach((name) => {
        if (rank[name] !== undefined) known.push(name);
        else rest.push(name);
      });
      // 文件里的名字若不在当前引擎表里（拼错或引擎已下线），静默跳过，
      // 与 orderEngines() 一致：一个拼写错误不该让整份顺序失效。
      known.sort((a, b) => rank[a] - rank[b]);
      return known.concat(rest);
    }

    /** 某个引擎在当前顺序里的名次，从 1 开始；不在顺序里返回 0。 */
    function rankOf(order: string[], name: string): number {
      var index = order.indexOf(name);
      return index < 0 ? 0 : index + 1;
    }

    /**
     * 把某个引擎挪到指定名次（从 1 开始），其余引擎依次让位。
     *
     * 拖动与序号输入共用这一个函数，所以两种操作不可能得出两种结果。
     * 名次会被夹到合法区间，而不是报错：用户在一个 8 项的列表里填 12，
     * 想说的显然是「放到最后」。
     */
    function moveToRank(order: string[], name: string, target: number): string[] {
      var from = order.indexOf(name);
      if (from < 0) return order;
      var to = Math.min(Math.max(target - 1, 0), order.length - 1);
      if (to === from) return order;
      var next = order.slice();
      next.splice(from, 1);
      next.splice(to, 0, name);
      return next;
    }

    /**
     * 这份草稿是否与摘要一致到「没有东西可保存」。
     *
     * 顺序按**生效后的完整顺序**比，不是按文件里那份短名单：用户把 A 拖到
     * 第三位再拖回原位，文件里的名单可能一次都没变过，这时不该亮起保存
     * 按钮。反过来，把文件里从未列名的引擎拖到最前，虽然名单从 [] 变成
     * ['x', ...]，也是真的改动。
     */
    function orderChanged(summary: EngineSummary, draft: CardDraft): boolean {
      var original = effectiveOrder(summary);
      var current = draft.engineOrder;
      if (!Array.isArray(current) || current.length !== original.length) return true;
      for (let index = 0; index < original.length; index += 1) {
        if (current[index] !== original[index]) return true;
      }
      return false;
    }

    /** 展开某个 MCP server 的编辑区，把它的当前值填进去。 */
    function selectMcp(summary: EngineSummary, draft: CardDraft, name: string): CardDraft {
      var next = Object.assign({}, draft, { mcpTarget: name });
      if (name === '') {
        next.mcpUrl = '';
        next.mcpProxy = undefined;
        next.mcpEnabled = true;
        return next;
      }
      var server = (summary.mcp || {})[name] || {};
      next.mcpUrl = server.url || '';
      // 代理的三态起点是「没动过」：预填会让每一次保存都重写文件，而空串
      // 现在另有「清除」的含义。
      next.mcpProxy = undefined;
      next.mcpEnabled = server.enabled !== false;
      return next;
    }

    /**
     * 选择一个首选引擎，并让这项偏好发生在用户看得见的地方。
     *
     * 只有屏幕上带勾选框的引擎才会在这里被打开。去勾选一个隐藏的引擎，
     * 等于做了一次没人要求、也没人看得见的改动，随后的保存还会删掉一条
     * 用户从不知道存在的 `enabled: false`。没有行的引擎保持文件里写好的
     * 值：偏好照旧传递过去，而路由在被固定的引擎处于关闭状态时会明确
     * 说明。
     */
    function selectEngine(summary: EngineSummary, draft: CardDraft, engine: string): CardDraft {
      var next = nextDraft(summary, engine, draft);
      if (engine !== '' && chainEngines(summary).indexOf(engine) >= 0) {
        next.enabled[engine] = true;
      }
      return next;
    }

    /**
     * 更改自动参与状态，同时清掉一个不可能成立的偏好。
     *
     * 重新打开一个引擎时，曝光形态要跟着回来：exposeState 的第一条判据是
     * 「引擎被关掉就是 off」，所以关掉开关后下拉仍停在 off。若用户先选 off
     * 再关、再开开关，保存时 off 与文件里的形态不同，savePayload 会把引擎
     * 再关一次——用户最后一步「打开」被静默撤销。这里把形态恢复成摘要里
     * 已配置的那一个，只有摘要本身就是 off 时才保持 off。
     */
    function toggleEngine(
      summary: EngineSummary,
      draft: CardDraft,
      engine: string,
      enabled: boolean,
    ): CardDraft {
      var next = Object.assign({}, draft, { enabled: Object.assign({}, draft.enabled) });
      next.enabled[engine] = enabled;
      if (enabled && stateIsOff(next.exposeState) && !stateIsOff(exposeState(summary, engine))) {
        next.exposeState = exposeState(summary, engine);
      }
      if (!enabled && next.engine === engine) {
        next.engine = '';
      }
      return next;
    }

    /**
     * 这份草稿是否会被一次保存写出东西。
     *
     * 判据必须与 savePayload 逐条对齐，否则会出现两种相反的错误：
     * 按钮在会写出东西时灰着（用户以为改完了，其实没保存），或者在什么
     * 都不会写出时亮着（点一下「保存」，文件一动没动）。
     *
     * 引擎字段一律按 `editTarget` 比，不是按 `engine`：前者是「正在改哪个
     * 引擎」，后者是「首选哪个引擎」。两者独立，用错一个就会出现「改 exa
     * 的端点、首选却是 tavily，于是按钮不亮」。
     */
    function isDirty(summary: EngineSummary, draft: CardDraft): boolean {
      if (draft.engine !== summary.engine) {
        return true;
      }
      // 拖动顺序与聚合模式是两项全局设置，与「正在编辑哪个引擎」无关，
      // 所以放在最前面判断：只把卡片收起来看看、什么也没动，按钮就该
      // 灰着。
      if (orderChanged(summary, draft)) {
        return true;
      }
      if ((draft.aggregateMode || 'chain') !== (summary.aggregateMode || 'chain')) {
        return true;
      }
      // 宿主开关改变了也算一次改动。不判它，用户把 omp 关掉之后按钮仍然
      // 灰着，改动就永远提交不上去。
      if (isPlainObject(draft.hostEnabled)) {
        const current = (summary.hosts && summary.hosts.enabled) || {};
        for (const key of Object.keys(draft.hostEnabled)) {
          const next = draft.hostEnabled[key];
          if (typeof next === 'boolean' && next !== (current[key] !== false)) {
            return true;
          }
        }
      }
      var enabledChanged = Object.keys(draft.enabled || {}).some(
        (name) =>
          (draft.enabled[name] !== false) !== (summary.engines?.[name]?.enabled !== false),
      );
      if (enabledChanged) {
        return true;
      }
      // MCP 编辑区。
      if (draft.mcpTarget !== '') {
        const mcpServer = (summary.mcp || {})[draft.mcpTarget] || {};
        // 三态：undefined 是「没动过」，空串是「显式清除」，两者都算改动
        // 的只有后者。
        if (draft.mcpProxy !== undefined) return true;
        if (draft.mcpUrl !== (mcpServer.url || '')) return true;
        if (draft.mcpEnabled !== (mcpServer.enabled !== false)) return true;
      }
      // 被编辑的那个引擎自己的字段。
      var editName = draft.editTarget || '';
      if (editName !== '') {
        const pristine = nextDraft(summary, editName);
        const canKey = keyed(summary, editName);
        const canModel = modelled(summary, editName);
        const canEndpoint = endpointable(summary, editName);
        if (draft.exposeState !== pristine.exposeState) return true;
        if (canKey && draft.apiKey !== '') return true;
        if (canEndpoint && draft.baseURL !== pristine.baseURL) return true;
        if (canModel && draft.model !== pristine.model) return true;
        if (draft.proxy !== '') return true;
        const exposesTool = draft.exposeState === 'tool' || draft.exposeState === 'both';
        if (exposesTool && draft.toolName !== '' && draft.toolName !== pristine.toolName) {
          return true;
        }
      }
      return false;
    }

    // 一次保存到底在保存什么。固定偏好只在选择框被移动过时带上；引擎字段
    // 只在被编辑过时带上，而且只带那个引擎真正拥有的字段。若每次都把全部
    // 内容一并提交，就会固定一个没人选过的引擎，还会把卡片加载时读到的
    // 值写回文件，覆盖文件此刻的内容。
    function savePayload(summary: EngineSummary, draft: CardDraft): Bag {
      var payload: Bag = {};
      var enabled: Bag = {};
      // 只处理卡片真的渲染出勾选框的引擎。没有勾选框的引擎本就没有改动的
      // 途径，把它写在这里，只可能携带一次卡片对自己做的编辑。
      //
      // 集合必须与 statusRows 同源（listedEnginesOf）：未就绪引擎同样有一行
      // 开关，它的切换若不进 payload，就是「按钮亮了、保存却什么都没写」。
      listedEnginesOf(summary, draft).forEach((name) => {
        var before = summary.engines?.[name]?.enabled !== false;
        var after = draft.enabled?.[name] !== false;
        if (after !== before) {
          enabled[name] = after;
        }
      });
      // `enabled` 留到最后统一挂到 payload：处理曝光形态时可能再往里补一条
      // （`off` 形态要把这个引擎关掉），而那句挂载必须在补完之后。
      if (draft.engine !== summary.engine) {
        payload.engine = draft.engine;
      }
      // 引擎字段的编辑目标是 editTarget，不是 engine：前者是「正在改哪个
      // 引擎」，后者是「首选哪个引擎」。两者独立，混用会让改 exa 的密钥
      // 变成改首选。
      var editName = draft.editTarget || '';
      var pristine = nextDraft(summary, editName);
      var canKey = keyed(summary, editName);
      var canModel = modelled(summary, editName);
      var canEndpoint = endpointable(summary, editName);
      var exposesTool = draft.exposeState === 'tool' || draft.exposeState === 'both';
      var edited =
        (canKey && (draft.apiKey !== '' || draft.baseURL !== pristine.baseURL)) ||
        (canModel && draft.model !== pristine.model) ||
        (canEndpoint && draft.baseURL !== pristine.baseURL) ||
        draft.proxy !== '' ||
        (exposesTool && draft.toolName !== '' && draft.toolName !== pristine.toolName);
      // 露出形态单独传递：换一种形态就是一次改动，无论有没有任何文本框
      // 动过。`expose` 只带 {aggregate, tool}；`off` 形态还额外把引擎关掉，
      // 走 payload.enabled（后端对它的语义是「移除覆盖项等于启用」，
      // 所以只有 true 值得写，false 见上面 chainEngines 那段）。
      if (editName !== '' && draft.exposeState !== pristine.exposeState) {
        payload.target = editName;
        payload.expose = stateToExpose(draft.exposeState);
        if (stateIsOff(draft.exposeState) && !stateIsOff(pristine.exposeState)) {
          enabled[editName] = false;
        }
        // 被关闭的引擎，exposeState 永远显示 off（它第一条判据就是
        // enabled === false）。用户改选 aggregate/tool/both 是在说「我要它
        // 参与」，只写 expose 而不打开它，重载后界面又显示 off，那次选择
        // 被静默还原。
        if (!stateIsOff(draft.exposeState) && summary.engines?.[editName]?.enabled === false) {
          enabled[editName] = true;
        }
      }
      if (editName !== '' && edited) {
        payload.target = editName;
        if (canKey) {
          payload.apiKey = draft.apiKey;
        }
        // 端点只在真的改了时才发：只填密钥的保存不该把摘要里的端点
        // （可能来自环境变量）固化进配置文件，更不该因为它不是合法
        // URL 而让整次保存被拒、密钥也存不进去。
        if ((canEndpoint || canKey) && draft.baseURL !== pristine.baseURL) {
          payload.baseURL = draft.baseURL;
        }
        if (canModel) {
          payload.model = draft.model;
        }
        // 空表示「不改动文件」，与 API 密钥字段遵循同一份契约。用户从未
        // 设置过代理时，看到的就是一个空字段；若把空当成「清除代理」，就会
        // 悄悄重写一个这张卡片根本显示不出来的值。
        if (draft.proxy !== '') {
          payload.proxy = draft.proxy;
        }
        if (exposesTool && draft.toolName !== '' && draft.toolName !== pristine.toolName) {
          payload.toolName = draft.toolName;
        }
      }

      // MCP：一次只提交一个 server。代理字段用三态字符串：
      //   undefined → 不发（不改动）
      //   ''        → 发空串（后端删掉 proxy 键）
      //   'direct'  → 发 direct（后端存 null）
      //   URL       → 发该 URL
      // URL 也只在「与现有值不同」时才发，理由同代理字段：预填值不该
      // 让一次无关的保存重写文件。
      if (draft.mcpTarget !== '') {
        const mcpServer = (summary.mcp || {})[draft.mcpTarget] || {};
        let mcpEdited = false;
        if (draft.mcpProxy !== undefined) {
          payload.mcpProxy = draft.mcpProxy;
          mcpEdited = true;
        }
        const mcpUrlChanged = draft.mcpUrl !== (mcpServer.url || '');
        if (mcpUrlChanged) {
          payload.mcpUrl = draft.mcpUrl;
          mcpEdited = true;
        }
        const mcpEnabledChanged = draft.mcpEnabled !== (mcpServer.enabled !== false);
        if (mcpEnabledChanged) {
          payload.mcpEnabled = draft.mcpEnabled;
          mcpEdited = true;
        }
        if (mcpEdited) {
          payload.mcpTarget = draft.mcpTarget;
        }
      }

      // 拖动排序与聚合/退避模式是这张卡片的两项全局设置，与某个引擎无关。
      //
      // 只在真的变了时才发，理由同其余字段：一次只改密钥的保存不该顺手把
      // 排序重写一遍，那会让文件的修改时间变动、触发宿主重载，而屏幕上
      // 什么都没动。
      //
      // 比较用 orderChanged()，也就是与 isDirty 同一个判据。这里最容易犯
      // 的错是拿 draft.engineOrder（完整名单，9 项）去比 summary.engineOrder
      // （文件里的短名单，通常为空）—— 两者长度永远不等，于是每一次保存
      // 都附带一份顺序，用户没碰过排序也会被写进文件。
      if (orderChanged(summary, draft)) {
        payload.engineOrder = draft.engineOrder;
      }
      if ((draft.aggregateMode || 'chain') !== (summary.aggregateMode || 'chain')) {
        payload.aggregateMode = draft.aggregateMode;
      }
      // 宿主开关：只提交变过的那几个。与其余字段同一份契约——一次只改
      // 密钥的保存不该顺手把两个宿主开关一起重写。
      if (isPlainObject(draft.hostEnabled)) {
        const current = (summary.hosts && summary.hosts.enabled) || {};
        const changed: Bag = {};
        for (const key of Object.keys(draft.hostEnabled)) {
          const next = draft.hostEnabled[key];
          if (typeof next !== 'boolean') continue;
          if (next !== (current[key] !== false)) {
            changed[key] = next;
          }
        }
        if (Object.keys(changed).length > 0) {
          payload.hostEnabled = changed;
        }
      }

      if (Object.keys(enabled).length > 0) {
        payload.enabled = enabled;
      }

      return payload;
    }

    /** 判断一个值是不是普通对象（排除 null、数组、类实例）。 */
    function isPlainObject(value: unknown): value is Bag {
      return value !== null && typeof value === 'object' && !Array.isArray(value);
    }

    /**
     * 偏好列表提供的引擎。`local` 不在其中：它只抓取交给它的一个 URL，
     */
    function preferable(_summary: EngineSummary, _draft: CardDraft): string[] {
      return CHAIN_ENGINES;
    }

    /**
     * 链上为哪些引擎提供勾选框：doctor 在本机探测到已就绪的那些。在本机
     * 跑不起来的引擎不是用户必须做的决定，一行写明它跑不了，也是一行用户
     * 无法据此行动的东西。
     *
     * `readiness` 缺席意味着探测从未作答，而不是「这里什么都跑不了」的
     * 结论。这时所有搜索引擎都留在列表里：勾选框是唯一能重新打开它的
     * 办法，卡片不能拿一个自己并不知道的事实把它撤走。
     *
     * 这份列表同时也是保存时允许对 `enabled` 说些什么的范围：从未显示在
     * 屏幕上的，从未被编辑过。
     */
    function chainEngines(summary: EngineSummary): string[] {
      var probes: Bag[] | null = Array.isArray(summary.readiness) ? summary.readiness : null;
      if (probes === null) {
        return CHAIN_ENGINES;
      }
      const ready = probes;
      return CHAIN_ENGINES.filter((name) =>
        ready.some((entry: Bag) => entry.engine === name && entry.ready === true),
      );
    }

    /**
     * 卡片这次实际列出、因而允许切换的引擎集合。
     *
     * statusRows 渲染的是完整顺序里的每一个引擎（草稿还没带顺序时退回
     * 生效顺序），保存必须用同一份集合。两处各写一套判据时会出现：
     * 未就绪引擎的开关可点、可点亮、isDirty 也为真，但 savePayload 只遍历
     * 就绪引擎，于是永远提交不出去，保存按钮亮着却什么也没写。
     */
    function listedEnginesOf(summary: EngineSummary, draft: CardDraft): string[] {
      var order = draft && Array.isArray(draft.engineOrder) ? draft.engineOrder : [];
      return order.length > 0 ? order : effectiveOrder(summary);
    }

    /**
     * 把 API 密钥字段渲染成隐藏字符的方式。
     *
     * 用真正的 password 输入框，会让 Safari 的 iCloud 钥匙串提议为这个
     * 站点开启自动填充，然后每次聚焦都弹一次气泡，而这个字段永远是空的：
     * 密钥住在配置文件里，宿主从不把它送到浏览器，只送来「是否已存了
     * 一个」。`autocomplete` 关不掉它，因为 WebKit 有意在 password 字段上
     * 忽略该属性。用 text-security 做遮罩能得到同样的隐藏字符，却从来
     * 不是 password 字段，还能让一个只属于这台机器的密钥不进同步钥匙串。
     *
     * 靠特性探测，而不是假定。属性缺失的地方，字段退回 password 输入框：
     * 一点小烦恼，比替代方案便宜——另一个方案是把某人的 API 密钥在他打字
     * 时明文呈现。
     *
     * 这是一次权衡，代价落在不在现场的人身上。password 输入框会带着一个
     * protected 状态进入无障碍树，屏幕阅读器因为它而停止回读字符。遮罩
     * 只是涂色：VoiceOver 和 NVDA 会把这个密钥读出声来，而 ARIA 没有等价
     * 手段可以还原。这里接受这个代价，因为正常使用时字段是空的，于是屏幕
     * 阅读器能读回来的，只是用户此刻正在输入的内容，而不是一个存好的
     * 机密。
     */
    function supportsTextSecurity() {
      // 抛异常的 `supports` 一律按不支持处理。规范说两个参数的形式对未知
      // 属性返回 false 而不是抛出，但这段代码运行在 render 里，一个异常
      // 会拖垮整个设置界面，而不只是损失一个字段。
      try {
        return (
          typeof CSS === 'object' &&
          CSS !== null &&
          typeof CSS.supports === 'function' &&
          CSS.supports('-webkit-text-security', 'disc') === true
        );
      } catch {
        return false;
      }
    }

    function secretFieldProps() {
      if (!supportsTextSecurity()) {
        return { type: 'password' };
      }
      return {
        type: 'text',
        autoComplete: 'off',
        autoCorrect: 'off',
        autoCapitalize: 'off',
        spellCheck: false,
        style: { WebkitTextSecurity: 'disc' },
      };
    }

    // 原生 <select> 的弹出层遵循 color-scheme，不继承 color。WebView2 在
    // 未声明配色方案时仍会把该弹出层画成浅色，所以控件必须设置一个方案，
    // 并给每个选项单独设置背景。
    function parseCssColor(value: unknown) {
      if (typeof value !== 'string') {
        return null;
      }
      const s = value.trim();
      const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
      if (hex) {
        const h = hex[1];
        if (h.length === 3) {
          return [
            parseInt(h.charAt(0) + h.charAt(0), 16),
            parseInt(h.charAt(1) + h.charAt(1), 16),
            parseInt(h.charAt(2) + h.charAt(2), 16),
          ];
        }
        return [
          parseInt(h.slice(0, 2), 16),
          parseInt(h.slice(2, 4), 16),
          parseInt(h.slice(4, 6), 16),
        ];
      }
      const rgb =
        /^rgba?\(\s*([0-9]*\.?[0-9]+)(?:\s*,\s*|\s+)([0-9]*\.?[0-9]+)(?:\s*,\s*|\s+)([0-9]*\.?[0-9]+)/i.exec(
          s,
        );
      if (!rgb) {
        return null;
      }
      return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    }

    function cardThemeIsDark() {
      if (typeof getComputedStyle === 'function') {
        try {
          const target = document.body || document.documentElement;
          const rgb = parseCssColor(getComputedStyle(target).color);
          if (rgb) {
            const luminance =
              0.2126 * (rgb[0] / 255) + 0.7152 * (rgb[1] / 255) + 0.0722 * (rgb[2] / 255);
            return luminance > 0.5;
          }
        } catch {
          // 读不出的计算色不是主题的答案。
        }
      }
      const media =
        typeof matchMedia === 'function'
          ? matchMedia
          : typeof window.matchMedia === 'function'
            ? window.matchMedia
            : null;
      if (typeof media === 'function') {
        try {
          if (media('(prefers-color-scheme: dark)').matches === true) {
            return true;
          }
        } catch {
          // 抛异常的 matchMedia 不是主题的答案。
        }
      }
      return false;
    }

    /**
     * 卡片样式表。
     *
     * 数值与结构照抄官方 `dsh-client-ui-settings-web-search` 的 CSS module
     * （从它的 client.js 里直接读出来的，不是猜的）：
     *
     *   .sectionTitle  font-size:14px / weight:500 / line-height:20px
     *   .field         gap:6px, padding:8px 0 12px
     *   .selector      border:.5px, radius:var(--dsw-radius-md), height:34px
     *   .hint          font-size:12px, color:label-tertiary
     *   .panel         radius:var(--dsw-radius-md), padding:0 16px
     *
     * 三条硬规则：
     * 1. 颜色一律走 `--dsw-alias-*`，一个硬编码色值都不写；
     * 2. 描边用 0.5px 而不是 1px（官方 9 处都用 0.5px，1px 会显得笨重）；
     * 3. 不自创间距令牌 —— 官方压根没有 `--dsw-space-*`，一律裸 px。
     */
    var CARD_CSS_ID = 'searchfuse-card';

    var CARD_CSS = `
/* 只做布局，不定义视觉：颜色与形状一律取自官方 token。
   四条硬约束来自实测：
   1) bg-layer-* 是半透明混色，在壁纸下与背景只有 2.11:1，所以每个行块
      必须补 0.5px 描边把轮廓画出来（border-l4 实测 9.53:1）。
   2) 壁纸不在 DOM 里，backdrop-filter 无可模糊内容，需要实底时只能用
      card-fill（唯一不透明 token）。
   3) 页脚的滚动上下文是宿主的 pageBody（overflow-y:auto），sticky 可用，
      但吸底栏必须用 card-fill 实底，否则滚过的输入框会透出来。
   4) 描边一律 0.5px（官方 9 处均为 0.5px）。 */

.sf-root {
  display: flex;
  flex-direction: column;
  gap: 12px;
  width: 100%;
  max-width: 720px;
  box-sizing: border-box;
}

.sf-panel-title {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  margin: 0;
  color: var(--dsw-alias-label-primary);
}

.sf-section {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
}
.sf-section:last-child { border-bottom: 0; padding-bottom: 0; }

.sf-section-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  margin: 0;
  color: var(--dsw-alias-label-primary);
}
.sf-section-hint {
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
}
.sf-hint {
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
}

/* 行块：card-fill 实底 + 0.5px 描边 + radius-sm。
   实测：bg-layer-* 是 color-mix 半透明，在本机壁纸主题下几乎全透明，
   文字会直接糊在壁纸上看不清（对比度 2.11:1）。card-fill 是唯一不透明
   token，所以凡是要承载文字的表面一律用它。
   红线：块内不再叠第二层底色，次级区域只用 0.5px 顶边线分隔。 */
.sf-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l4);
  box-sizing: border-box;
}

/* 行内左侧文字：名称 + 一行说明，超长省略。 */
.sf-row-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}
.sf-row-name {
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* MCP 卡片头的展开按钮：整行都可以点，所以要把按钮的默认外观全退掉，
   只留下「一行文字 + 箭头」的样子。 */
.sf-row-title {
  appearance: none;
  font: inherit;
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  text-align: left;
  cursor: pointer;
}

/* 一张引擎卡片。
   与 .sf-row 的差别只有两点：纵向堆叠、头尾各留一点呼吸。其余一律沿用
   card-fill + 0.5px 描边，因为卡片的可读性约束与行块完全一样。
   拖动中的卡片用半透明表示「正被搬走」，落点用虚线框表示「会放在这里」——
   两种状态都不改底色，避免与壁纸主题下本就吃紧的对比度打架。 */
.sf-engine-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l4);
  box-sizing: border-box;
}
.sf-engine-card.sf-dragging {
  opacity: 0.5;
}
.sf-engine-card.sf-drop-target {
  border-style: dashed;
  border-color: var(--dsw-alias-label-secondary);
}

/* 卡片头：序号 + 名字 + 状态徽章 + 开关 + 展开箭头。
   序号是「拖动之外的第二条排序路径」：输入一个数字就把卡片挪过去，
   所以它必须是可编辑的输入框，而不是装饰性的数字。 */
.sf-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.sf-rank-input {
  width: 34px;
  flex: none;
  padding: 2px 4px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  text-align: center;
  box-sizing: border-box;
}
/* 拖动手柄：整张卡片头都可以拖，这个图标只是告诉人「这里能拖」。
   cursor: grab 是唯一的视觉提示，不再额外画点阵。 */
.sf-drag-handle {
  flex: none;
  cursor: grab;
  color: var(--dsw-alias-label-tertiary);
  font-size: 13px;
  line-height: 1.5;
  user-select: none;
}

.sf-chevron {
  flex: none;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}

/* 状态徽章行：把「有没有 key、有没有代理、登录了没、加载成没成」
   压成一行小标签，不占卡片正文的位置。 */
.sf-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.sf-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
  border: 0.5px solid var(--dsw-alias-border-l4);
  white-space: nowrap;
}
/* 未配置的状态用更淡的色，避免一片「未配置」抢走注意力。 */
.sf-badge.sf-badge-muted {
  color: var(--dsw-alias-label-tertiary);
  border-color: var(--dsw-alias-border-l2);
}

/* 全局模式选择：融合 / 退避。两个选项是互斥的，所以用一组分段按钮，
   而不是两个独立勾选框 —— 后者的读法是「可以同时开」，而它们不能。 */
.sf-mode-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.sf-mode-btn {
  appearance: none;
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  padding: 3px 12px;
  border-radius: 6px;
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: none;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.sf-mode-btn[aria-pressed='true'] {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
}
.sf-serve-state {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.sf-serve-state[data-state='stopped'] {
  color: var(--dsw-alias-label-primary);
}
.sf-serve-state[data-state='unknown'] {
  color: var(--dsw-alias-label-secondary);
  opacity: 0.7;
}

.sf-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sf-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  color: var(--dsw-alias-label-primary);
}

.sf-footer {
  position: sticky;
  bottom: 0;
  z-index: 10;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 10px;
  margin-top: 8px;
  border-radius: var(--dsw-radius-sm);
  /* 必须不透明：用 bg-layer-* 会让滚过的输入框透出来叠成一团。 */
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l4);
  box-shadow: var(--dsw-elevation-soft);
}
.sf-status {
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
.sf-status-error { color: var(--dsw-alias-state-error-primary); }

/* 状态总览：三枚状态点挤在一行小卡里。壁纸背景下小字裸露会糊，
   所以给它自己的一层底色与细描边。 */
.sf-overview {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 16px;
}
.sf-overview-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary);
}
.sf-overview-text {
  line-height: 1.5;
}

.sf-key-field {
  padding: 6px 0 0;
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.sf-tag-inline {
  margin-left: 6px;
  vertical-align: middle;
}
.sf-engine-advanced {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 2px 8px;
}
.sf-fix {
  color: var(--dsw-alias-label-tertiary);
}

/* 窄容器（老宿主的侧栏槽）：页脚换行，避免横向滚动条。 */
@media (max-width: 520px) {
  .sf-footer { flex-wrap: wrap; }
}

/* 输入控件：几何照官方 .selector —— 34px 高、radius-md、0.5px 描边。
   底色用 card-fill 之上的按钮底 token，保证在壁纸下仍是实心的。 */
.sf-control {
  width: 100%;
  box-sizing: border-box;
  min-height: 34px;
  padding: 6px 10px;
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  /* 实测 bg-layer-* 与 bg-module-platform 都是半透明：壁纸会从输入框里
     透出来，字压在上面读不清。只有 card-fill 是不透明实底，所以控件
     一律用它，再用描边把它和同底的父块区分开。 */
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-md);
  outline: none;
}
/* 官方 Input 把 className 拼在包裹 span 上，真正的 input 只拿它自己的
   css.input。所以 placeholder 与焦点态必须写成后代选择器，否则这两条
   规则对那个框永远不生效。原生 <input>/<select> 自身就带 .sf-control
   的情形（MCP 的两个文本框、曝光形态的 select）由前半条继续覆盖。 */
.sf-control::placeholder,
.sf-control input::placeholder { color: var(--dsw-alias-label-tertiary); }


/* 就地编辑面板：整块实底，内部字段靠间距分隔，不再叠第二层底色。 */
.sf-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-card-fill);
  border: 0.5px solid var(--dsw-alias-border-l4);
  box-sizing: border-box;
}

/* 原生勾选框：用主题色，不让浏览器默认蓝跳出来。 */
.sf-check {
  flex: none;
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--dsw-alias-state-business-primary);
}

/* 按钮：主操作是唯一实心，其余是描边幽灵。 */
.sf-btn {
  appearance: none;
  font: inherit;
  font-size: 13px;
  line-height: 1.4;
  cursor: pointer;
  padding: 6px 14px;
  min-height: 32px;
  border-radius: var(--dsw-radius-md);
  border: 0.5px solid var(--dsw-alias-border-l4);
  background: none;
  color: var(--dsw-alias-label-secondary);
}
.sf-btn:disabled { opacity: .5; cursor: default; }
.sf-btn-primary {
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-label-primary));
  color: var(--dsw-alias-label-primary-inverted, var(--dsw-alias-card-fill));
  border-color: transparent;
}

/* 可交互元素一律有焦点环。--dsw-focus-ring-color 实测为空，
   所以用 state-business-primary。
   覆盖面刻意用「凡是本卡片里可点、可输入的东西」：官方 primitives
   （Switch / Button / DisclosureRow / SegmentedControl）内部已经处理过
   自己的焦点态，这里补的是自绘控件与按钮。 */
:where(
  .sf-control,
  .sf-control input,
  .sf-btn,
  .sf-focusable,
  .sf-row-title,
  .sf-check,
  .sf-rank-input,
  .sf-mode-btn
):focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-alias-state-business-primary);
  outline-offset: 2px;
}

/* 尊重系统的「减少动态效果」设置。本卡片自己只有三处过渡：引擎行的
   背景、折叠箭头、页脚。全部降级为瞬时，不让动画成为前庭不适的来源。
   两个根元素自身也要列进来：折叠卡片的背景过渡写在自己的内联样式上，
   只写后代选择器（*）匹配不到根。 */
@media (prefers-reduced-motion: reduce) {
  .sf-root,
  .sf-root *,
  .sf-root::before,
  .sf-root::after,
  .sf-card,
  .sf-card *,
  .sf-card::before,
  .sf-card::after {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}

/* 窄容器（老宿主的侧栏槽）：横向栅格退化为纵向堆叠，避免横向滚动条。 */
`;

    /**
     * 为当前插件实例创建自己的样式标签并返回；卸载时由 ctx.effect 登记的
     * disposer 移除这个节点。不再查询/复用全局单例：旧实例的 disposer 只
     * 持有自己的 tag，不会误删新实例的样式，也不依赖宿主按属性回收。
     */
    function injectCardCss(): HTMLStyleElement | null {
      // 逐项探测而不是只判 `typeof document`：测试与部分宿主沙箱里
      // document 存在但没有 createElement，直接用会抛。
      if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return null;
      }
      var tag = document.createElement('style') as HTMLStyleElement;
      tag.dataset.pluginCss = CARD_CSS_ID;
      tag.textContent = CARD_CSS;
      if (document.head && typeof document.head.appendChild === 'function') {
        document.head.appendChild(tag);
      }
      return tag;
    }

    // `localeRef` 是指向 dsh locale 服务的 { current } 句柄，而不是服务
    // 本身：它是可选的，还可能在卡片构建之后才到位，所以要在渲染时读取，
    // 而不是在这里捕获。服务缺席时，下面两个辅助函数都返回空，labels()
    // 走它原有的路径。
    function ConfigCard(react: Bag, ui: Bag, localeRef: Bag | undefined): Bag {
      var h = react.createElement;
      var Input = ui.Input;
      // 官方原子组件。ponytail 这类官方风格插件的设置面板一律复用它们，
      // 不手写开关/标签：手写等于自造第二份实现，必然与宿主观感漂移。
      var Switch = ui.Switch;
      var Tag = ui.Tag;
      var StateDot = ui.StateDot;
      var DisclosureRow = ui.DisclosureRow;

      // 每张卡片只构建一次，免得 useSyncExternalStore 每次渲染都拿到新的
      // 订阅函数，从而每次都重新订阅。
      var subscribeLocale = (onChange: () => void) => {
        var locale = localeRef?.current;
        return locale ? locale.subscribe(onChange) : () => {};
      };
      var readLocale = () => {
        var locale = localeRef?.current;
        return locale ? locale.getSnapshot().active : '';
      };

      // 外壳照搬原生插件卡片，逐值对齐（描边、各层背景、12px 圆角、
      // 带旋转箭头的头部行、含放弃幽灵按钮与保存主按钮的页脚），让这张
      // 卡片读起来像内置卡片的同类，而不是借住的外来户。
      var chevron = (open: boolean) =>
        h(
          'svg',
          {
            width: 16,
            height: 16,
            viewBox: '0 0 16 16',
            style: {
              color: 'var(--dsw-alias-label-tertiary)',
              flex: 'none',
              transition: 'transform .16s',
              transform: open ? 'rotate(180deg)' : 'none',
            },
          },
          h('path', {
            d: 'M4 6l4 4 4-4',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: 1.5,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          }),
        );

      // `view` 是插件页提出的问题（dsh 0.1.6-alpha.2 起）：'page' 表示
      // bundle 页面上的表单，'summary' 表示一句话摘要。更老的宿主不传，
      // 得到的是可折叠卡片。
      // biome-ignore lint/correctness/noComponentHookFactories: 组件工厂把闭包里的 react/ui/locale 交给返回的组件，移到模块级就得搬走整套闭包状态。
      return function ModsearchCard(props: Bag) {
        var view = props ? props.view : undefined;
        // 订阅而不是采样：语言是活设置，一张开着的卡片必须跟着切换。
        // getSnapshot 与 subscribe 是 dsh 文档里认定对
        // useSyncExternalStore 安全的那一对。这个 hook 需要 React 18 及
        // 以上；缺席的地方改为每次渲染读取一次语言，只要有什么让卡片
        // 重新渲染就仍然跟随切换。分支依据一个闭包常量，因此钩子的顺序
        // 在同一张卡片内永远不变。
        var t = labels(
          typeof react.useSyncExternalStore === 'function'
            // biome-ignore lint/correctness/useHookAtTopLevel: 分支依据闭包常量（测试桩可能只提供部分 hook），同一张卡片内 hook 顺序恒定。
            ? react.useSyncExternalStore(subscribeLocale, readLocale)
            : readLocale(),
        );
        var openState = react.useState(false);
        var summaryState = react.useState(null);
        var draftState = react.useState(null);
        var noteState = react.useState({ kind: 'idle' } as CardNote);
        // 拖动状态：从哪张卡片开始拖、当前悬停在哪张卡片上。
        //
        // 放进 React state 而不是模块变量，是因为卡片会被卸载重建，一个活在
        // 外面的「正在拖谁」会在重建后指向一张已不存在的卡片，拖动就再也
        // 落不下去。'' 表示没有拖动 / 没有悬停。
        var dragFromState = react.useState('');
        var dragOverState = react.useState('');
        var dragFrom = dragFromState[0];
        var dragOver = dragOverState[0];
        var setDragFrom = dragFromState[1];
        var setDragOver = dragOverState[1];
        // 就绪刷新的代次。每次保存后的探测自增一次，只有最新一代的结果
        // 允许写回摘要：较早保存发出的慢探测若晚到，会把新结果覆盖成旧值，
        // 屏幕上的 enabled、端点、宿主开关整体回退，isDirty 又变真。
        //
        // useRef 缺席时（测试里的轻量 React 桩）退化成普通对象：同一渲染
        // 里的多次保存仍共享它，跨渲染则不需要，因为每次渲染都会重新绑定。
        // biome-ignore lint/correctness/useHookAtTopLevel: useRef 缺席时（测试桩）退化为普通对象，分支依据闭包常量。
        var readinessGen = typeof react.useRef === 'function' ? react.useRef(0) : { current: 0 };
        // 页面上已经有插件标题做表单的标题，所以那里的表单一开始就是展开
        // 的：标题底下一个折叠块，等于让人把同一次点击做两遍。
        var open = view === 'page' || openState[0];
        var summary = summaryState[0];
        var draft = draftState[0];
        var note = noteState[0] as CardNote;

        var load = react.useCallback(() => {
          // doctor：离线自检，说明本机哪些引擎已经配置好。每次展开付一次
          // 代价，宿端缓存结果。
          fetch('/searchfuse/config?doctor=1')
            .then(readResponse)
            .then((next) => {
              summaryState[1](next);
              draftState[1](nextDraft(next, next.engine));
              noteState[1]({ kind: 'idle' });
            })
            .catch((error) => {
              noteState[1]({ kind: 'load-error', detail: noteFrom(error, '') });
            });
        }, []);

        react.useEffect(() => {
          if (open && summary === null) {
            load();
          }
        }, [open, summary, load]);

        // 保存之后重新读取就绪状态，这是它唯一可能在这张卡片之下发生
        // 变化的时刻：刚写进去的密钥，正是让一个引擎就绪的东西。只替换
        // 就绪列表，所以字段保留已保存的值，屏幕上也没有任何东西闪回
        // 加载状态。探测失败时保留上一个答案与已保存的提示不动：保存
        // 已经落地，后续失败不是它的消息。
        var refreshReadiness = react.useCallback(() => {
          // 记下这一代；GET 返回时若已有更新的一代，这个结果就过期了，直接丢弃。
          var generation = ++readinessGen.current;
          fetch('/searchfuse/config?doctor=1')
            .then((r) => (r.ok ? readResponse(r) : null))
            .then((fresh) => {
              if (generation !== readinessGen.current) {
                return;
              }
              if (fresh && Array.isArray(fresh.readiness)) {
                // 函数式只合并 readiness：不拿请求发出时的旧快照覆盖并发写入的
                // serve 状态与保存字段。
                summaryState[1]((current: Bag | null) =>
                  current ? Object.assign({}, current, { readiness: fresh.readiness }) : current,
                );
              }
            })
            .catch(() => {});
        }, []);

        /**
         * 手动拉起本地服务。
         *
         * 这是一次真的副作用：宿端会 spawn `serve --ensure`。所以它与保存
         * 动作分开——`action` 字段让它走独立分支，绝不顺带改写配置。
         * 成功后再拉一次摘要，让状态行立刻变成「运行中，端口 N」。
         */
        var ensureServe = react.useCallback(() => {
          fetch('/searchfuse/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'ensureServe' }),
          })
            .then(readResponse)
            .then((body) => {
              if (!body.ok) {
                throw new Error(body.message || body.error || '');
              }
              return body;
            })
            .then((body) => {
              // 函数式更新：这次应答可能晚于一次 refreshReadiness，闭包里的
              // summary 是点击那一刻的旧快照，整体覆盖会把期间写入的新就绪
              // 状态与保存提示丢回去。只合并 serve 这一段。
              summaryState[1]((current: Bag | null) =>
                Object.assign({}, current || {}, { serve: { running: true, port: body.port } }),
              );
            })
            .catch((error) => {
              noteState[1]({ kind: 'serve-error', detail: noteFrom(error, '') });
            });
        }, [summary]);

        if (view === 'summary') {
          return t.subtitle;
        }

        // 包住单个控件的一行就是一个 label，由它给那个控件命名。包住一组
        // 控件的一行则不能这么做：label 会变成第一个控件的无障碍名称，
        // 并把整段的说明吞掉。那几行改用具名分组。

        // 一行字段。类名与结构照抄官方 settings-web-search 的 CSS module：
        // `.field`（纵向、gap 6、上下留白）里放 `.configLabel` 与控件。
        //
        // 只有包住单个控件时才用 <label>，因为 label 会成为那个控件的可访问
        // 名称；包住一组控件时必须退成具名分组，否则整段说明会被第一个控件
        // 吞掉。
        var fieldRow = (label: any, control: any, key?: string, groupName?: string) =>
          h(
            groupName ? 'div' : 'label',
            {
              key: key,
              role: groupName ? 'group' : undefined,
              'aria-label': groupName || undefined,
              className: 'sf-field',
            },
            label === '' ? null : h('div', { className: 'sf-label' }, label),
            control,
          );

        // 纯说明文字，不是字段，因此不占据 `.field` 的上半层。
        var hint = (text: any, key: string) =>
          text === null || text === undefined
            ? null
            : h('p', { key: key, className: 'sf-hint' }, text);

        // 宿主接入区：omp 与 Claude Code。
        //
        // 每张卡片回答一个问题：「这个 harness 现在真的在用 searchfuse 吗」。
        // 它把两件事并排显示 —— 用户想不想接（开关）与实际接上了没（状态
        // 徽章）—— 因为两者不同步正是最需要被看见的那类故障：开关写着开、
        // 文件却没装，或者装着旧版本。
        var hostBlock = null;
        var hostsInfo = (summary && summary.hosts) || null;
        if (hostsInfo !== null) {
          const hostDefs = [
            { key: 'claudeCode', label: 'Claude Code', status: hostsInfo.claudeCode },
            { key: 'omp', label: 'omp', status: hostsInfo.omp },
          ];
          const hostCards = hostDefs.map((def) => {
            var status = def.status || {};
            var on =
              typeof draft.hostEnabled?.[def.key] === 'boolean'
                ? draft.hostEnabled[def.key]
                : hostsInfo.enabled?.[def.key] !== false;
            // 状态判定按「最具体的那个问题」优先：缺文件比过期更严重，
            // 一个装了一半的宿主不该只被标成「过期」。
            var badges: any[] = [];
            if (status.missing?.length > 0) {
              badges.push(
                h('span', { key: 'b-missing', className: 'sf-badge sf-badge-muted' }, t.hostPartial),
              );
            } else if (status.stale?.length > 0) {
              badges.push(h('span', { key: 'b-stale', className: 'sf-badge sf-badge-muted' }, t.hostStale));
            } else if (status.installed === true) {
              badges.push(h('span', { key: 'b-loaded', className: 'sf-badge' }, t.hostLoaded));
            } else {
              badges.push(
                h('span', { key: 'b-notloaded', className: 'sf-badge sf-badge-muted' }, t.hostNotLoaded),
              );
            }
            if (!on) {
              badges.push(h('span', { key: 'b-off', className: 'sf-badge sf-badge-muted' }, t.badgeOff));
            }
            var needsSync =
              on && ((status.missing?.length ?? 0) > 0 || (status.stale?.length ?? 0) > 0);
            return h(
              'div',
              { key: 'host-' + def.key, className: 'sf-engine-card', 'data-host': def.key },
              h(
                'div',
                { className: 'sf-card-head' },
                h(
                  'div',
                  { className: 'sf-row-text' },
                  h('span', { className: 'sf-row-name' }, def.label),
                  h('div', { className: 'sf-badges' }, badges),
                ),
                h(Switch, {
                  checked: on,
                  label: t.hostToggleHint + ' ' + def.label,
                  onChange: (next: any) => {
                    draftState[1](
                      Object.assign({}, draft, {
                        hostEnabled: Object.assign({}, draft.hostEnabled, { [def.key]: next }),
                      }),
                    );
                  noteState[1]({ kind: 'idle' });
                  },
                }),
              ),
              needsSync ? h('p', { className: 'sf-hint' }, t.hostNeedsSync) : null,
            );
          });
          hostBlock = h(
            'section',
            { key: 'host-section', className: 'sf-section', 'aria-labelledby': 'sf-host-title' },
            h('h4', { id: 'sf-host-title', className: 'sf-section-title' }, t.hostsSection),
            h('p', { className: 'sf-section-hint' }, t.hostsHint),
            h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '8px' } }, hostCards),
          );
        }

        var body = null;
        // 页脚单独一份：page 视图把它放在 sf-root 末尾（吸底），
        // 折叠卡片视图把它放进卡片内部。
        var footerBlock = null;
        if (open) {
          if (summary === null || draft === null) {
            // 摘要还不存在时，唯一能写提示的就是一次失败的加载。可折叠
            // 卡片会在下次展开时重试，但页面从不折叠，所以在出错的地方
            // 提供一个重试。
            body = h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '12px 0',
                  color: 'var(--dsw-alias-label-tertiary)',
                  fontSize: '13px',
                },
              },
              h('span', { role: 'status', style: { marginRight: 'auto' } }, noteText(note, t) || t.loading),
              note.kind === 'load-error'
                ? h(
                    'button',
                    {
                      type: 'button',
                      // 自绘按钮没有 .sf-btn 的其它样式，只借用焦点环：
                      // 焦点环选择器按类名枚举，没名字的按钮永远不在里面。
                      className: 'sf-focusable',
                      onClick: () => {
                        noteState[1]({ kind: 'idle' });
                        load();
                      },
                      style: {
                        appearance: 'none',
                        font: 'inherit',
                        fontSize: '13px',
                        lineHeight: 1.5,
                        cursor: 'pointer',
                        border: '1px solid ' + 'var(--dsw-alias-border-l2)',
                        borderRadius: '8px',
                        padding: '5px 14px',
                        background: 'none',
                        color: 'var(--dsw-alias-label-secondary)',
                      },
                    },
                    t.retry,
                  )
                : null,
            );
          } else {
            // 可用性与许可分开。doctor 说一个引擎在本机能否运行；开关说的
            // 是自动路由是否可以使用它。未启用的引擎保留它的行：取消启用
            // 不该成为撤走开关的理由，而 dsh 的 Web 用户没有终端把它撤销
            // 回去。
            // 焦点态挂在输入框上：打字时看不见光标的那个框在哪，是这类
            // 面板最常见的可访问性缺口。
            // 控件样式全部来自 `.sf-control`（官方 `.selector` 的几何与
            // token），焦点态也由 CSS 的 `:focus-visible` 处理，不再需要
            // 内联的 focusRing。这里只留行为。
            // 每个引擎的字段都必须绑到**那个引擎自己的**草稿值上，所以
            // 这里不做「隐式读 draft[key]」的便捷封装：键名是全局唯一的
            // 槽位，但引擎有九个，显式传值与回调才不会串行。
            const textInput = (value: any, placeholder: any, onEdit?: any, extra?: any) =>
              h(
                Input,
                Object.assign(
                  {},
                  extra,
                  {
                    type: 'text',
                    value: value,
                    placeholder: placeholder,
                    onChange: (event: Bag) => onEdit(event.target.value),
                    className: 'sf-control',
                  },
                  // aria-label 只在调用方显式给出时才传。回退到 placeholder
                  // 会让它顶掉外层 <label> 的可见字段名：按 accname 规则
                  // aria-label 优先，读屏听到的就是占位提示而不是「接口地址」。
                  extra && extra['aria-label'] ? { 'aria-label': extra['aria-label'] } : {},
                ),
              );
            const textField = (label: string, value: string, placeholder: string, onEdit?: any, fieldId?: string) =>
              fieldRow(label, textInput(value, placeholder, onEdit), fieldId);

            // 引擎清单：每个引擎一块，看得见全部，就地可编辑。
            //
            // 为什么不是下拉框选一个再改：一个引擎的配置（密钥、端点、代理）
            // 是**独立的一件事**，而偏好顺序是另一件事。把两者挤进同一个
            // 下拉框，用户想改 exa 的密钥就得先把 exa 设成首选，操作顺序
            // 完全倒置。清单让「看全部状态」和「改某一个」同时成立。
            //
            // 每行三段：左侧勾选框（是否参与自动路由），中间名字与就绪状态，
            // 右侧展开箭头。点名字那一侧展开编辑区，勾选框独立可点。
            // 主题与下拉弹出层配色先算好：下面的引擎行与各处 select 都要用。
            const darkCard = cardThemeIsDark();
            const optionPaint = darkCard
              ? {
                  color: 'var(--dsw-alias-label-primary, #f9fafb)',
                  background: 'var(--dsw-alias-card-fill, #212123)',
                }
              : {
                  color: 'var(--dsw-alias-label-primary-inverted, #353638)',
                  background: 'var(--dsw-alias-button-primary-fill, #f9fafb)',
                };

            // 分组：按「怎么才能用」而不是按架构。用户扫这张表时问的是
            // 「哪些我能直接用、哪些要配东西」。组内每个引擎一块，块标题
            // 行右侧放官方 Switch，低频字段收进 DisclosureRow —— 这样
            // 视觉噪音不会淹没核心操作（填密钥、切开关）。
            // 引擎卡片按用户排定的顺序渲染，而不是按「怎么才能用」分组。
            //
            // 分组曾经解决的是「哪些我能直接用」这个问题，但卡片形态本身
            // 已经把答案写在表面了：密钥、代理、登录状态都是卡片头上的徽章，
            // 扫一眼就知道。再按可用方式分组，等于把同一份信息说两遍，还
            // 多出一层「拖动排序在组内生效还是在全局生效」的歧义 —— 用户
            // 要的顺序是一个，不是每组一个。
            //
            // 对 draft.engineOrder 的读取一律先做 Array 检查：这个字段是新
            // 加的，任何仍持有旧版草稿的宿主（以及测试里的裸对象）都可能给
            // 出 undefined，而一个字段的缺席不该让整张卡片渲染不出来。
            const orderList = Array.isArray(draft.engineOrder) ? draft.engineOrder : [];
            // 与 savePayload 共用同一个集合判据：列出来的才可切换，可切换的
            // 就必须能提交。
            const listedEngines: string[] = listedEnginesOf(summary, draft);

            // 改某个引擎的某个字段：若它还不是编辑目标，先把它的真值灌进
            // draft，再落这次改动。这样九个引擎共用一个 draft 也不会串。
            const editField = (name: string, key: string, value: any) => {
              // 切换编辑目标时必须与 pick() 同口径：把整份 draft 作为 carry
              // 交给 nextDraft。不带 carry 时，nextDraft 会用摘要重建草稿，
              // 用户刚改的排序、聚合模式、各引擎开关全被还原。
              var base =
                draft.editTarget === name
                  ? Object.assign({}, draft)
                  : nextDraft(summary, name, draft);
              // 编辑目标是「在看哪个引擎」，首选引擎是「用哪个引擎」。
              // nextDraft 的入参是编辑目标，但它同时会把 engine 设成它；
              // 这里把首选引擎还原回用户原来的选择，否则点一下别的引擎
              // 的输入框就等于悄悄改了首选。
              base.engine = draft.engine;
              base.editTarget = name;
              base[key] = value;
              draftState[1](base);
              noteState[1]({ kind: 'idle' });
            };

            const statusRows = listedEngines.map((name: string) => {
              const settings = summary.engines?.[name] || {};
              const checked = draft.enabled?.[name] !== false;
              const canKey = keyed(summary, name);
              const canModel = modelled(summary, name);
              const isReady = Array.isArray(summary.readiness)
                ? summary.readiness.some((entry: Bag) => entry.engine === name && entry.ready === true)
                : undefined;
              // 就绪状态只用三种词，不把 doctor 的整句原因抄进来 ——
              // 那是英文诊断文本，混进中文界面会被读成乱码。未就绪时
              // 单独一行给出 doctor 现成的原因与修法。
              const readinessEntry = Array.isArray(summary.readiness)
                ? summary.readiness.filter((entry: Bag) => entry.engine === name)[0]
                : null;
              const fixText =
                readinessEntry && readinessEntry.ready === false
                  ? [readinessEntry.reason, readinessEntry.fix].filter(Boolean).join(t.pairSeparator)
                  : '';
              // 卡片只有一个 draft。这里刻意让每个引擎的字段都直接绑
              // draft（而不是「编辑中才绑」）—— 因为「全部展开」意味着
              // 每一行都是可编辑的，同一时刻只有一个引擎在被打字，
              // draft 天然就是那个引擎的值。点进另一个引擎时，
              // selectEditor 会先把它的真值灌进 draft。
              const isEditing = draft.editTarget === name;
              const pick = () => {
                if (isEditing) return;
                // 一次切换编辑目标。nextDraft 的 carry 参数负责把「与引擎
                // 无关」的用户改动（勾选、拖动顺序、聚合模式、编辑区草稿）
                // 全部带过来 —— 早先这里是逐字段手工搬运，加一个字段就得
                // 改两处，漏一个就出现「换个引擎看看，顺序被还原了」。
                var next = nextDraft(summary, name, draft);
                // 只是「看一眼」这个引擎，不改首选。nextDraft 把 engine
                // 设成了入参，这里还原；editTarget 才是本次切换的落点。
                next.engine = draft.engine;
                next.editTarget = name;
                draftState[1](next);
                noteState[1]({ kind: 'idle' });
              };
              // 高级项里「有几项被改过」，让人不必展开也知道覆盖存在。
              const customized = [
                settings.baseURL && settings.baseURL !== '',
                settings.model && settings.model !== '',
                draft.editTarget === name && draft.proxy !== '',
                settings.hasKey === true,
              ].filter(Boolean).length;

              // 卡片头：拖动把手 + 序号 + 名字/说明 + 状态徽章 + 开关。
              //
              // 序号与拖动是两条并存的排序路径，指向同一个 draft.engineOrder：
              // 有人习惯拖，有人在键盘上敲一个数字更快，两种操作最后都落到
              // 同一份顺序上，所以不会出现「拖了之后序号没变」这种自相矛盾。
              const rank = rankOf(orderList, name);
              const setRank = (raw: string) => {
                const parsed = Number.parseInt(String(raw || ''), 10);
                if (!Number.isFinite(parsed)) {
                  noteState[1]({
                    kind: 'save-error',
                    detail: t.rankInvalid.replace('{n}', String(orderList.length)),
                  });
                  return;
                }
                const next = moveToRank(orderList, name, parsed);
                draftState[1](Object.assign({}, draft, { engineOrder: next }));
                noteState[1]({ kind: 'idle' });
              };

              // 徽章：只报状态，不解释原因。解释在展开后的编辑区里。
              //
              // 「没配密钥」这条只在真的可配密钥时才出现（keyed），否则
              // 一个免密钥引擎会一直挂着一个让人误以为必须去填的灰标。
              const badges: any[] = [];
              if (settings.enabled === false) {
                badges.push(h('span', { key: 'b-off', className: 'sf-badge sf-badge-muted' }, t.badgeOff));
              }
              if (keyed(summary, name)) {
                badges.push(
                  settings.hasKey === true
                    ? h('span', { key: 'b-key', className: 'sf-badge' }, t.keySetLabel)
                    : h('span', { key: 'b-nokey', className: 'sf-badge sf-badge-muted' }, t.badgeNoKey),
                );
              }
              // 代理：直连与跟随系统代理是两件不同的事，所以分开表达。
              // `direct`/`none` 是这张卡片自己认的直连写法。
              if (settings.proxy === 'direct' || settings.proxy === 'none') {
                badges.push(h('span', { key: 'b-direct', className: 'sf-badge' }, t.badgeDirect));
              } else if (typeof settings.proxy === 'string' && settings.proxy !== '') {
                badges.push(h('span', { key: 'b-proxy', className: 'sf-badge' }, t.badgeProxy));
              }
              // CLI 引擎的登录状态由 doctor 给出（readiness 里的 ready），
              // 与「本机能不能跑」是同一个探测结果，所以不再单独问一次。
              if (name === 'antigravity-cli') {
                badges.push(
                  isReady === true
                    ? h('span', { key: 'b-login', className: 'sf-badge' }, t.badgeLoggedIn)
                    : isReady === false
                      ? h('span', { key: 'b-logout', className: 'sf-badge sf-badge-muted' }, t.badgeLoggedOut)
                      : null,
                );
              }
              if (isReady === false) {
                badges.push(
                  h('span', { key: 'b-notready', className: 'sf-badge sf-badge-muted' }, t.notReadyLabel),
                );
              }

              const headerRow = h(
                'div',
                { key: 'row-' + name, className: 'sf-card-head', 'data-engine-row': name },
                h(
                  'span',
                  // 纯装饰：aria-hidden 会把整个子树从无障碍树移除，
                  // 给它 aria-label 是自相矛盾的（名字永远到不了辅助技术）。
                  // 拖动提示并入下面序号输入框的名称。
                  { className: 'sf-drag-handle', 'aria-hidden': 'true' },
                  '≡',
                ),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: orderList.length,
                  value: String(rank),
                  className: 'sf-rank-input',
                  'data-rank-input': name,
                  'aria-label': t.rankLabel + ' ' + name + t.listSeparator + t.orderHint,
                  onChange: (event: Bag) => setRank(event.target.value),
                  onClick: (event: Bag) => event.stopPropagation(),
                }),
                h(
                  'div',
                  { className: 'sf-row-text' },
                  h('span', { className: 'sf-row-name' }, name),
                  badges.length === 0
                    ? null
                    : h('div', { className: 'sf-badges' }, badges),
                ),
                h(Switch, {
                  checked,
                  label: t.autoToggleHint + ' ' + name,
                  onChange: (next: any) => {
                    draftState[1](toggleEngine(summary, draft, name, next));
                    noteState[1]({ kind: 'idle' });
                  },
                }),
              );

              // 密钥常显：这是这个引擎最常被改的一件事，必须零点击可粘贴。
              // 后端只回 hasKey / keySource，不回明文，所以输入框的值永远
              // 是空字符串，靠 placeholder 说明「已保存，留空即保持不变」。
              const keyRow = canKey
                ? h(
                    'div',
                    { key: 'key-' + name, className: 'sf-field sf-key-field' },
                    h(
                      'div',
                      { className: 'sf-label' },
                      t.apiKey,
                      settings.keySource === 'env'
                        ? h(Tag, { tone: 'info', className: 'sf-tag-inline' }, t.envBadge)
                        : null,
                      settings.hasKey === true && settings.keySource !== 'env'
                        ? h(Tag, { tone: 'success', className: 'sf-tag-inline' }, t.keySetLabel)
                        : null,
                    ),
                    h(Input, {
                      ...secretFieldProps(),
                      value: isEditing ? draft.apiKey : '',
                      placeholder:
                        settings.keySource === 'env'
                          ? t.keyPlaceholderEnv
                          : settings.hasKey === true
                            ? t.keyPlaceholderSet
                            : t.unset,
                      onFocus: pick,
                      onChange: (event: Bag) => editField(name, 'apiKey', event.target.value),
                      className: 'sf-control',
                      'aria-label': name + ' ' + t.apiKey,
                      'data-key-field': name,
                    }),
                    hint(t.apiKeyHint, 'keyhint-' + name),
                    // 可配密钥但本身免密钥的引擎（firecrawl / keenable /
                    // anysearch）：没存密钥时说明它本来就能用，否则那个空
                    // 输入框会被读成「必须先填密钥」。
                    KEYLESS_ENGINES.indexOf(name) >= 0 && settings.hasKey !== true
                      ? h('p', { className: 'sf-hint', key: 'keyless-' + name }, t.keylessTier)
                      : null,
                    KEYLESS_ENGINES.indexOf(name) >= 0 &&
                    settings.keySource === 'env'
                      ? h('p', { className: 'sf-hint', key: 'env-' + name }, t.envNote)
                      : null,
                  )
                : null;

              // 高级字段始终构造并交给 DisclosureRow：由组件自己决定
              // 展开时显示。若在这里按 isEditing 提前置空，折叠打开时
              // 会是一块空白。
              const editorRow = h(
                'div',
                { key: 'edit-' + name, className: 'sf-engine-advanced' },
                    // 免密钥引擎的「它本来就能用」说明放在这里：常显会和
                    // 密钥框抢注意力，而这句话只在想确认时才需要看。
                    canKey
                      ? null
                      : h(
                          'p',
                          { key: 'keyless-' + name, className: 'sf-hint' },
                          name === 'youcom'
                            ? t.youcomNote
                            : name === 'antigravity-cli'
                              ? t.cliNote
                              : t.keylessTier,
                        ),
                    // 未就绪时把 doctor 现成的原因与修法直接摆出来，
                    // 这是把技术设置页变「人性化」性价比最高的一步。
                    fixText === ''
                      ? null
                      : h('p', { key: 'fix-' + name, className: 'sf-hint sf-fix' }, fixText),
                    canKey
                      ? textField(
                          t.baseUrl,
                          isEditing ? draft.baseURL : (settings.baseURL || ''),
                          t.endpointFallback,
                          (value: string) => editField(name, 'baseURL', value),
                          'endpoint-' + name,
                        )
                      : null,
                    // 摘要里的端点是脱敏值（`***@host`）。它是输入框的初值，
                    // 用户在上面改动后保存会把字面 *** 写回配置、盖掉真实
                    // 凭据。后端也会拒绝，这行提示让用户提前知道为什么。
                    canKey &&
                    String((isEditing ? draft.baseURL : settings.baseURL) || '').indexOf('***@') >= 0
                      ? h(
                          'p',
                          { className: 'sf-hint', key: 'masked-endpoint-' + name },
                          t.maskedEndpoint,
                        )
                      : null,
                    canModel
                      ? textField(
                          t.model,
                          isEditing ? draft.model : (settings.model || ''),
                          t.modelFallback,
                          (value: string) => editField(name, 'model', value),
                          'model-' + name,
                        )
                      : null,
                    textField(
                      t.proxyLabel,
                      isEditing ? draft.proxy : '',
                      t.proxyFallback,
                      (value: string) => editField(name, 'proxy', value),
                      'proxy-' + name,
                    ),
                    hint(t.proxyHint, 'proxyhint-' + name),
                    // 露出形态属于高级行为，收在编辑区底部但仍然可见，
                    // 因为它是「这个引擎以什么身份被模型看到」的答案。
                    fieldRow(
                      t.exposeTitle,
                      h(
                        'select',
                        {
                          value: isEditing ? draft.exposeState : exposeState(summary, name),
                          'data-select': 'expose',
                          onChange: (event: Bag) => editField(name, 'exposeState', event.target.value),
                          className: 'sf-control',
                          style: { appearance: 'none', colorScheme: darkCard ? 'dark' : 'light' },
                        },
                        EXPOSE_STATES.map((state) =>
                          h(
                            'option',
                            { key: state, value: state, 'data-select': 'expose', style: optionPaint },
                            t.exposeStates[state],
                          ),
                        ),
                      ),
                      'expose-' + name,
                    ),
                    hint(t.exposeHint, 'exposehint-' + name),
                    (isEditing ? draft.exposeState : exposeState(summary, name)) === 'tool' ||
                    (isEditing ? draft.exposeState : exposeState(summary, name)) === 'both'
                      ? textField(
                          t.toolNameLabel,
                          isEditing ? draft.toolName : (settings.toolName || ''),
                          toolNameFor(summary, name),
                          (value: string) => editField(name, 'toolName', value),
                          'toolname-' + name,
                        )
                      : null,
                    (isEditing ? draft.exposeState : exposeState(summary, name)) === 'tool' ||
                    (isEditing ? draft.exposeState : exposeState(summary, name)) === 'both'
                      ? hint(t.toolNameHint, 'toolnamehint-' + name)
                      : null,
                );

              // 「全部展开」的粒度是「分段与实体常显」，不是「每个引擎的
              // 五项低频字段全摊开」。高级字段收进官方 DisclosureRow，
              // 标题旁挂「已自定义 N 项」—— 既不被默认值刷屏，也不会漏看
              // 已经生效的覆盖项。
              const advanced = h(DisclosureRow, {
                key: 'adv-' + name,
                icon: null,
                title: customized > 0
                  ? t.advancedTitle + ' · ' + t.advancedCustomized.replace('{n}', String(customized))
                  : t.advancedTitle,
                open: isEditing,
                expandable: true,
                onToggle: () => {
                  if (!isEditing) pick();
                  else {
                    draftState[1](Object.assign({}, draft, { editTarget: '' }));
                    noteState[1]({ kind: 'idle' });
                  }
                },
                children: editorRow,
              });

              // 卡片本体。拖动用 HTML5 drag-and-drop 的原生事件，不引入
              // 任何拖放库：这张卡片只需要「把 A 拖到 B 的位置」，而那正是
              // draggable + dragover 默认就提供的东西。
              //
              // 拖动状态放进了这张卡片自己的 React state（dragFrom），而不是
              // 模块级的变量：卡片会被卸载重建，一个活在外面的「正在拖谁」
              // 会在重建后指向一张不存在的卡片。
              return h(
                'div',
                {
                  key: name,
                  className:
                    'sf-engine-card' +
                    (dragFrom === name ? ' sf-dragging' : '') +
                    (dragOver === name && dragFrom !== name ? ' sf-drop-target' : ''),
                  'data-engine-card': name,
                  draggable: true,
                  onDragStart: (event: Bag) => {
                    // 输入框里拖选文本不是卡片重排：不进入拖动状态，
                    // 也不写 dataTransfer（写了会让整卡跟着动）。
                    if (fromInteractiveControl(event)) {
                      if (event.preventDefault) event.preventDefault();
                      return;
                    }
                    setDragFrom(name);
                    // 必须写一点数据，否则 Firefox 不会开始拖动。
                    if (event.dataTransfer) {
                      event.dataTransfer.setData('text/plain', name);
                      event.dataTransfer.effectAllowed = 'move';
                    }
                  },
                  onDragOver: (event: Bag) => {
                    // 来自交互控件的事件连「这里可以放下」都不该宣告，
                    // 否则输入框上方会亮起一条假的落点高亮。
                    if (fromInteractiveControl(event)) return;
                    // preventDefault 是「这里可以放下」的唯一信号。
                    if (event.preventDefault) event.preventDefault();
                    if (dragFrom !== name) setDragOver(name);
                  },
                  onDragLeave: () => {
                    if (dragOver === name) setDragOver('');
                  },
                  onDrop: (event: Bag) => {
                    if (event.preventDefault) event.preventDefault();
                    const from = dragFrom;
                    setDragFrom('');
                    setDragOver('');
                    if (from === '' || from === name) return;
                    // 「后移并让位」而不是「交换」：把第一项拖到第三项，
                    // 第二项应该上来，而不是与第一项对调。这个手感与序号
                    // 输入一致，因为两者最后都走 moveToRank。
                    const target = orderList.indexOf(name) + 1;
                    draftState[1](
                      Object.assign({}, draft, {
                        engineOrder: moveToRank(orderList, from, target),
                      }),
                    );
                    noteState[1]({ kind: 'idle' });
                  },
                  onDragEnd: () => {
                    setDragFrom('');
                    setDragOver('');
                  },
                },
                headerRow,
                keyRow,
                advanced,
              );
            });

            // 保存失败是一句需要被打断的报错，成功只是确认。两者的
            // aria-live 强度不同，所以先算出来给页脚用。
            const noteIsError =
              note.kind === 'load-error' ||
              note.kind === 'save-error' ||
              note.kind === 'serve-error';
            // 与 savePayload 走同一份判据，所以「保存」只会在真的会写出
            // 东西时亮起，也不会在会写出东西时保持灰着。
            const dirty = isDirty(summary, draft);

            // ── 状态总览 ─────────────────────────────────────────
            //
            // 打开设置页的第一个问题是「我配好了没有」。先给一句结论，
            // 再往下改，比一上来就给下拉框更贴近真实使用顺序。
            const readinessArr = Array.isArray(summary.readiness) ? summary.readiness : null;
            const readyEngines = readinessArr
              ? readinessArr.filter((entry: Bag) => entry.ready === true).length
              : null;
            const mcpEnabled = Object.keys(summary.mcp || {}).filter(
              (name) => (summary.mcp[name] || {}).enabled !== false,
            ).length;
            const overviewRow = h(
              'div',
              { key: 'overview', className: 'sf-row sf-overview' },
              h(
                'span',
                { className: 'sf-overview-item' },
                h(StateDot, {
                  state: readyEngines === null ? 'ongoing' : readyEngines > 0 ? 'done' : 'warning',
                }),
                h(
                  'span',
                  { className: 'sf-overview-text' },
                  readyEngines === null
                    ? t.autoUnknown
                    : readyEngines > 0
                      ? t.overviewEngines.replace('{n}', String(readyEngines))
                      : t.overviewNoEngines,
                ),
              ),
              h(
                'span',
                { className: 'sf-overview-item' },
                h(StateDot, { state: mcpEnabled > 0 ? 'done' : 'idle' }),
                h(
                  'span',
                  { className: 'sf-overview-text' },
                  t.overviewMcp.replace('{n}', String(mcpEnabled)),
                ),
              ),
            );

            // ── 搜索策略 ─────────────────────────────────────────
            //
            // 首选引擎是全局偏好，不属于任何单个引擎的字段，因此单独成段。
            const strategyBlock = h(
              'div',
              { key: 'strategy', className: 'sf-section' },
              h('h4', { className: 'sf-section-title' }, t.strategyTitle),
              h('p', { className: 'sf-section-hint' }, t.strategyHint),
              fieldRow(
                t.engine,
                h(
                  'select',
                  {
                    value: draft.engine,
                    onChange: (event: Bag) => {
                      draftState[1](selectEngine(summary, draft, event.target.value));
                      noteState[1]({ kind: 'idle' });
                    },
                    className: 'sf-control',
                    style: { appearance: 'none', colorScheme: darkCard ? 'dark' : 'light' },
                  },
                  [h('option', { key: '', value: '', style: optionPaint }, t.automatic)].concat(
                    preferable(summary, draft).map((name) =>
                      h(
                        'option',
                        { key: name, value: name, style: optionPaint },
                        KEYLESS_ENGINES.indexOf(name) >= 0 ? name + t.keylessSuffix : name,
                      ),
                    ),
                  ),
                ),
                'engine',
              ),
            );

            // 聚合/退避是两种互斥的运行方式，所以用一组分段按钮，而不是
            // 两个独立勾选框：后者读起来像「可以同时开」。
            //
            // 它放在引擎卡片之前，因为它决定那些卡片怎么被使用；放进某张
            // 卡片里，就等于把一个全局选择塞进一个局部容器。
            const modeBlock = h(
              'div',
              { key: 'mode', className: 'sf-section' },
              h('h4', { className: 'sf-section-title' }, t.modeLabel),
              h(
                'div',
                { className: 'sf-mode-row' },
                ['rrf', 'chain'].map((mode) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      key: mode,
                      'aria-pressed': (draft.aggregateMode || 'chain') === mode,
                      className: 'sf-mode-btn',
                      'data-mode': mode,
                      onClick: () => {
                        draftState[1](Object.assign({}, draft, { aggregateMode: mode }));
                        noteState[1]({ kind: 'idle' });
                      },
                    },
                    mode === 'rrf' ? t.modeRrf : t.modeChain,
                  ),
                ),
              ),
              h(
                'p',
                { className: 'sf-section-hint' },
                (draft.aggregateMode || 'chain') === 'rrf' ? t.modeRrfHint : t.modeChainHint,
              ),
              h('p', { className: 'sf-hint' }, t.orderHint),
            );

            // 本地服务。放在引擎卡片之前，与运行方式同一层：它不是某个引擎的
            // 属性，而是三个宿主共享的基础设施。只在确实需要拉起时才显示按钮
            // ——一个永远亮着的按钮等于噪音。
            const serveState = serveLabel(summary);
            const servePort =
              summary && summary.serve && summary.serve.port !== undefined ? String(summary.serve.port) : '';
            const serveBlock = h(
              'div',
              { key: 'serve', className: 'sf-section' },
              h('h4', { className: 'sf-section-title' }, t.serveSection),
              h(
                'div',
                { className: 'sf-mode-row' },
                h(
                  'span',
                  { className: 'sf-serve-state', 'data-state': serveState },
                  serveState === 'running'
                    ? String(t.serveRunning).replace('{port}', servePort)
                    : serveState === 'stopped'
                      ? t.serveStopped
                      : t.serveUnknown,
                ),
                serveState === 'running'
                  ? null
                  : h(
                      'button',
                      {
                        type: 'button',
                        className: 'sf-mode-btn',
                        'data-action': 'ensure-serve',
                        onClick: () => {
                          noteState[1]({ kind: 'idle' });
                          ensureServe();
                        },
                      },
                      t.serveStart,
                    ),
              ),
              serveState === 'running' ? null : h('p', { className: 'sf-section-hint' }, t.serveStartHint),
            );

            body = h(
              'div',
              { key: 'engine-body' },
              overviewRow,
              strategyBlock,
              modeBlock,
              serveBlock,
              h(
                'div',
                { key: 'engine-section', className: 'sf-section' },
                h('h4', { className: 'sf-section-title' }, t.enginesTitle),
                // 就绪状态是一句提示，不是筛选：引擎卡片照常全列，这行只
                // 说明「现在没有一个能直接搜」。
                readyEngines === 0
                  ? h('p', { className: 'sf-section-hint' }, t.autoEmpty)
                  : null,
                readinessArr === null
                  ? h('p', { className: 'sf-section-hint' }, t.autoUnknown)
                  : null,
                statusRows,
              ),
              hostBlock,
            );

            // 页脚不属于 body：它要作为 sf-root 的最后一个子元素，才能
            // 一直吸在滚动容器底部，而不是只在滚到内容末尾时才吸住。
            footerBlock = h(
              'div',
              {
                key: 'footer',
                className: 'sf-footer',
              },
                h(
                  'span',
                  {
                    // 成功与进行中用 polite，屏幕阅读器读完当前句子再插入；
                    // 失败用 alert，因为它需要立刻打断，否则用户会继续
                    // 以为「保存成功了」。
                    role: noteIsError ? 'alert' : 'status',
                    'aria-live': noteIsError ? 'assertive' : 'polite',
                    className: noteIsError ? 'sf-status sf-status-error' : 'sf-status',
                  },
                  noteText(note, t),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: !dirty || note.kind === 'saving',
                    onClick: () => {
                      draftState[1](nextDraft(summary, summary.engine));
                      noteState[1]({ kind: 'idle' });
                    },
                    // 次要动作：官方 `.ghost` 形态，描边 + 透明底。
                    className: 'sf-btn',
                  },
                  t.discard,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    disabled: !dirty || note.kind === 'saving',
                    onClick: () => {
                      // 状态已结构化：语言切换不会把保存中误判成可重入。
                      if (note.kind === 'saving') return;
                      noteState[1]({ kind: 'saving' });
                      fetch('/searchfuse/config', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify(savePayload(summary, draft)),
                      })
                        .then(readResponse)
                        .then((next) => {
                          // 函数式按字段合并：保存响应只覆盖普通配置字段，不能
                          // 用发请求时的旧快照把期间更新的 readiness 或已拉起的
                          // serve 状态打回去。
                          summaryState[1]((current: Bag | null) => {
                            if (!current) return next;
                            const merged: Bag = Object.assign({}, current, next);
                            if (Object.hasOwn(current, 'readiness')) {
                              merged.readiness = current.readiness;
                            }
                            if (current.serve && current.serve.running === true) {
                              merged.serve = current.serve;
                            }
                            return merged;
                          });
                          // 保存期间用户可能仍在输入（POST 在宿端还要等一次
                          // 健康探测，窗口可达数秒），而表单并没有被禁用。
                          // 只有草稿仍是发起请求那一份时才整体重置；否则保留
                          // 用户的新输入与新的编辑目标。
                          //
                          // 必须用函数式更新读当前值：这个闭包里的 draftState
                          // 是点击保存那次渲染的数组，它的 [0] 永远等于 draft，
                          // 直接比较守不住任何东西。
                          draftState[1]((current: CardDraft | null) =>
                            current === draft ? nextDraft(next, next.engine) : current,
                          );
                          noteState[1]({ kind: 'saved' });
                          refreshReadiness();
                        })
                        .catch((error) => {
                          noteState[1]({ kind: 'save-error', detail: noteFrom(error, '') });
                        });
                    },
                    // 主动作：官方 `.primary` 形态，实心反相。
                    className: 'sf-btn sf-btn-primary',
                  },
                  t.save,
                ),
              );
          }
        }

        // MCP 区块。结构照抄官方 settings-web-search：`section` + `h4`
        // 标题 + `.panel` 包裹逐项，每项用 `.row`（名字 + 状态徽标）。
        var mcpBlock = null;
        var mcpServers = (summary && summary.mcp) || {};
        var mcpNames = Object.keys(mcpServers);
        if (mcpNames.length > 0) {
          const mcpRows = mcpNames.map((name) => {
            var server = mcpServers[name];
            var isOpen = draft.mcpTarget === name;
            var editor = isOpen
              ? h(
                  'div',
                  { key: 'mcp-edit-' + name, className: 'sf-panel', style: { marginBottom: '10px' } },
                  h(
                    'div',
                    { className: 'sf-field' },
                    h('div', { className: 'sf-label' }, t.mcpUrl),
                    h('input', {
                      type: 'text',
                      value: draft.mcpUrl,
                      placeholder: server.url || '',
                      className: 'sf-control',
                      'aria-label': t.mcpUrl,
                      onChange: (event: Bag) =>
                        draftState[1](Object.assign({}, draft, { mcpUrl: event.target.value })),
                    }),
                    // 同引擎端点：脱敏初值被编辑后保存，会把 *** 写回配置。
                    draft.mcpUrl.indexOf('***@') >= 0
                      ? h('p', { className: 'sf-hint' }, t.maskedEndpoint)
                      : null,
                  ),
                  h(
                    'div',
                    { className: 'sf-field' },
                    h('div', { className: 'sf-label' }, t.mcpProxy),
                    h('input', {
                      type: 'text',
                      // 三态哨兵：undefined 显示为空，但 placeholder 报出
                      // 摘要里当前生效的代理，用户才知道现在是什么值。
                      value: draft.mcpProxy ?? '',
                      placeholder: server.proxy || t.mcpProxyHint,
                      className: 'sf-control',
                      'aria-label': t.mcpProxy,
                      onChange: (event: Bag) =>
                        draftState[1](Object.assign({}, draft, { mcpProxy: event.target.value })),
                    }),
                    h('p', { className: 'sf-hint' }, t.mcpProxyHint),
                  ),
                  h(
                    'div',
                    { className: 'sf-field' },
                    h(
                      'label',
                      { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
                      h('input', {
                        type: 'checkbox',
                        className: 'sf-check',
                        checked: draft.mcpEnabled,
                        onChange: (event: Bag) =>
                          draftState[1](Object.assign({}, draft, { mcpEnabled: event.target.checked })),
                      }),
                      h('span', { className: 'sf-label' }, t.mcpEnabled),
                    ),
                  ),
                )
              : null;

            // MCP \u5361\u7247\u4e0e\u5f15\u64ce\u5361\u7247\u540c\u4e00\u5f62\u6001\uff1a\u5361\u7247\u5934\u4e00\u884c\uff08\u540d\u5b57 + \u5fbd\u7ae0 + \u5f00\u5173 +
            // \u5c55\u5f00\u7bad\u5934\uff09\uff0c\u5c55\u5f00\u540e\u662f\u7f16\u8f91\u5668\u3002\u7528\u540c\u4e00\u4e2a .sf-engine-card \u7c7b\uff0c\u4e24\u5f20
            // \u5361\u7247\u5c31\u4e0d\u53ef\u80fd\u5728\u5706\u89d2\u3001\u63cf\u8fb9\u3001\u5185\u8fb9\u8ddd\u4e0a\u6f02\u79fb\u3002
            return h(
              'div',
              { key: 'mcp-' + name },
              h(
                'div',
                { className: 'sf-engine-card' },
                h(
                  'div',
                  { className: 'sf-card-head' },
                  h(
                    'button',
                    {
                      type: 'button',
                      'aria-expanded': isOpen,
                      onClick: () => draftState[1](selectMcp(summary, draft, isOpen ? '' : name)),
                      className: 'sf-row-title',
                    },
                    h(
                      'div',
                      { className: 'sf-row-text' },
                      h('span', { className: 'sf-row-name' }, name),
                      h(
                        'div',
                        { className: 'sf-badges' },
                        isOpen && draft.mcpEnabled === false
                          ? h('span', { className: 'sf-badge sf-badge-muted' }, t.mcpDisabled)
                          : server.enabled === false
                            ? h('span', { className: 'sf-badge sf-badge-muted' }, t.mcpDisabled)
                            : h('span', { className: 'sf-badge' }, server.url || ''),
                      ),
                    ),
                  ),
                  server.isDefault
                    ? h('span', { className: 'sf-badge sf-badge-muted' }, t.mcpDefault)
                    : null,
                  h(
                    'span',
                    { 'aria-hidden': 'true', className: 'sf-chevron' },
                    isOpen ? '\u2191' : '\u2193',
                  ),
                ),
                editor,
              ),
            );
          });

          mcpBlock = h(
            'section',
            { key: 'mcp-section', className: 'sf-section', 'aria-labelledby': 'sf-mcp-title' },
            h('h4', { id: 'sf-mcp-title', className: 'sf-section-title' }, t.mcpSection),
            h('p', { className: 'sf-section-hint' }, t.mcpHint),
            h('div', { style: { marginTop: '8px' } }, mcpRows),
          );
        }


        if (view === 'page') {
          // 不做整页大卡片。
          //
          // 官方风格插件的设置面板根容器是「无背景无边框，只靠 gap 与
          // 各段的下边线建立节奏」，每一行自己持实底。铺一张大卡片会让
          // 这段表单读起来像嵌进页面的外来面板，而官方区块之间只有节奏
          // 差异。
          //
          // 页脚是 sf-root 的直接子元素：只有这样它才会在整页滚动期间
          // 一直吸在滚动容器底部（宿主的 pageBody 是 overflow-y:auto）。
          return h(
            'div',
            { className: 'sf-root' },
            h('h4', { className: 'sf-panel-title' }, t.section),
            body,
            mcpBlock,
            footerBlock,
          );
        }

        return h(
          'div',
          {
            className: 'sf-card',
            style: {
              border: '1px solid ' + 'var(--dsw-alias-border-l2)',
              // 折叠卡片同用卡片的填充 token；收起时退回 layer-3，
              // 让「打开着」比「收起来」高一层。
              background: open
                ? 'var(--dsw-alias-card-fill)'
                : 'var(--dsw-alias-bg-layer-3)',
              borderRadius: '12px',
              transition: 'border-color .16s, background .16s',
            },
          },
          h(
            'button',
            {
              type: 'button',
              'aria-expanded': open,
              // 与重试按钮同理：自绘按钮只借焦点环这一个类。
              className: 'sf-focusable',
              onClick: () => {
                openState[1](!open);
              },
              style: {
                appearance: 'none',
                width: '100%',
                font: 'inherit',
                color: 'inherit',
                textAlign: 'left',
                cursor: 'pointer',
                background: 'none',
                border: 0,
                borderRadius: '12px',
                display: 'flex',
                alignItems: 'center',
                gap: '12px',
                padding: '14px 16px',
              },
            },
            h(
              'div',
              { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontSize: '14px', fontWeight: 600 } }, t.title),
              h(
                'div',
                {
                  style: {
                    color: 'var(--dsw-alias-label-tertiary)',
                    fontSize: '13px',
                    lineHeight: 1.5,
                  },
                },
                t.subtitle,
              ),
            ),
            chevron(open),
          ),
          open
            ? h(
                'div',
                { style: { margin: '0 16px', paddingBottom: '8px' } },
                body,
                mcpBlock,
                footerBlock,
              )
            : null,
        );
      };
    }

    function registerCard(ctx: any): void {
      // 在 cordis 里伸手去拿一个未声明的服务会抛异常，所以每个可选依赖
      // 各走一次自己范围的 ctx.inject：闭包在服务存在的地方运行，在不存在
      // 的地方绝不运行，与宿主半边取 webServer 的做法完全一致。
      if (typeof ctx.inject !== 'function') {
        return;
      }

      // dsh 的语言服务占用自己的一次 inject，并填充一个卡片稍后读取的
      // 句柄。把它与 slots 并列写在一起，比没用更糟：ctx.inject 会等待它
      // 点名的每一个服务，于是在一个从不提供 locale 的宿主上，卡片根本
      // 不会注册。放在这里，服务缺失只是让句柄空着，卡片退回页面语言。
      var localeRef = { current: null };
      ctx.inject(['locale'], (scope: any) => {
        localeRef.current = scope.locale;
        if (typeof scope.effect === 'function') {
          scope.effect(
            () => () => {
              localeRef.current = null;
            },
            'modsearch: locale handle',
          );
        }
      });

      ctx.inject(['slots'], (scope: any) => {
        // 卡片与它的路由同生共死：宿主路由关掉时（settingsCard: false，
        // 或没有 web profile），卡片只能渲染一个错误，而那不是「关掉一项
        // 功能」的含义。任何响应都证明路由存在；只有 404 或网络失败才
        // 算作不存在。
        fetch('/searchfuse/config')
          .then((response) => {
            if (response.status === 404) {
              return;
            }
            try {
              mountCard(scope, localeRef);
            } catch (error) {
              console.error(`[searchfuse] settings card skipped: ${error}`);
            }
          })
          .catch(() => {});
      });
    }

    function mountCard(ctx: any, localeRef: Bag): void {
      // 两个 require 必须在同一个 try 里。ui-primitives 曾裸在 try 之外：
      // 宿主模块表里没有它时抛的是「missed the module table」，那一次抛出
      // 越过了这里，被 registerCard 的 fetch 回调吞成一行日志，整张卡片
      // 静默消失。放在同一个 try 里，缺哪个都走同一条点名说出来的路径。
      let react!: Bag;
      let ui!: Bag;
      try {
        react = require('react');
        ui = require('@deepseek-ai/dsh-client-ui-primitives');
      } catch (error) {
        // 点名缺的是哪个包：只说 "settings card skipped" 时，下一次排查要
        // 从宿主的模块表一路倒推回来。
        console.error(
          `[searchfuse] settings card skipped: ${error}. Checked require targets: ` +
            'react, @deepseek-ai/dsh-client-ui-primitives (see dsh.client.inject)',
        );
        return;
      }
      var Card = ConfigCard(react, ui, localeRef);
      // slots.inject 会等待 slot 被声明；0.3 线宿主只声明插件页那个，
      // 设置页的 settings.plugin.item 已不存在。
      ctx.slots.inject('plugins.bundle.config', function* () {
        yield ctx.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, Card);
      });
    }

    function apply(ctx: any): void {
      // 样式先注入并由本实例的 fiber 持有：卡片渲染前已经存在，卸载时移除。
      ctx.effect(() => {
        const tag = injectCardCss();
        return () => {
          const parent = tag && tag.parentNode;
          if (parent && typeof parent.removeChild === 'function') {
            parent.removeChild(tag);
          }
        };
      }, 'searchfuse: card css');
      registerCard(ctx);
    }

    exports.apply = apply;
    // 仅供本仓库的测试使用；不属于插件契约。
    exports.__card = {
      nextDraft: nextDraft,
      selectEngine: selectEngine,
      toggleEngine: toggleEngine,
      savePayload: savePayload,
      isDirty: isDirty,
      secretFieldProps: secretFieldProps,
      ConfigCard: ConfigCard,
      // 排序相关的纯函数，暴露给测试。它们不依赖 DOM 也不依赖 React，
      // 所以能单独钉住「拖动与序号输入得出同一个结果」这条契约。
      effectiveOrder: effectiveOrder,
      moveToRank: moveToRank,
      orderChanged: orderChanged,
      serveLabel: serveLabel,
      rankOf: rankOf,
      // MCP 编辑区的展开：三态代理的起点靠它建立，所以测试要能直接调。
      selectMcp: selectMcp,
    };
    // `slots` 与 `locale` 都是可选的，所以这里不要求任何一个：registerCard
    // 各自用一次自范围的 inject 取用。
    exports.inject = [];
    return module.exports;
  },
});
