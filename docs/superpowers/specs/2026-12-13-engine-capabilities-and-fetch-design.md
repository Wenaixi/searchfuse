# searchfuse 引擎能力模型与抓页恢复 设计文档

日期：2026-12-13
状态：待主人审阅

## 一、目标（来自主人口述，逐条转写）

1. **默认串行**：聚合模式默认从 `rrf`（并发融合）改为 `chain`（一次试一个引擎，第一个成功即停）。
2. **每个引擎可选择暴露抓取工具**：引擎自己声明「能搜」「能抓」，配置层可逐个开关。
3. **恢复完整抓页能力**：2026-11-29 那次提交（`b04b6b7`）删掉的 fetch 角色与抓取引擎要回来。
4. **复刻 DSH 原生抓取引擎，用它替代 `local`**：不再自写 HTML 抽取，改为复刻宿主的本地抓取实现。
5. **默认串行是一次一个引擎**（已确认，不保留 rrf 作为默认）。
6. 抓页引擎选用：`firecrawl`、`keenable`、`native`（复刻的原生抓取，替代原 `local`）。
7. 一切要模块化、统一接口、新增引擎方便（已完成声明式骨架，本次延续）。

## 二、宿主事实（全部来自本机源码实测，非记忆）

### 2.1 web seam 的抓取注册面

`dsh-web/lib/index.js:159` 提供 `registerFetchProvider(provider)`，与 `registerSearchProvider` 同构：
注册即入表、卸载即移除、变更发 `web/providers-changed`。

### 2.2 WebFetchProvider 契约

```ts
interface WebFetchProvider {
  id: string;
  title?: string;
  description?: LocalizedText;
  available(): boolean;                    // 只做本地检查，禁止网络请求
  ready?(llmProvider?: string): Promise<boolean>;
  fetch(request: { url: string }, signal?: AbortSignal): Promise<WebFetchResult>;
}

interface WebFetchResult {
  url: string;              // 跟随重定向后的最终 URL
  statusCode: number;       // 非 2xx 也是结果，不是错误
  body: { kind: 'html' | 'text'; content: string };
  truncated: boolean;       // provider 是否截断过正文
}
```

关键语义（源码注释原文）：**非 2xx 的响应是结果不是错误**，`WebError` 只用于「无法安全获取或表述」的情形。

### 2.3 原生实现 `dsh-web-fetch-http`

- 文件 582 行，核心是 `:337` 的 `async fetch()`。
- 内部类名 `HttpFetchProvider`，**未从包导出**（包只 export 插件），因此无法直接 `new` 复用。
- 它做的事：URL 校验（最长 2048）、协议白名单、重定向跟随、字节上限、content-type 分类（html/text）、charset 解析、错误原因链（`MAX_CAUSE_HOPS=4`）、尝试次数上限（`MAX_ATTEMPTS=4`）。

### 2.4 歧义约束（决定性）

`dsh-web/lib/index.js:91`：**未配 id 且存在多个可用 provider 时报 `WEB_PROVIDER_AMBIGUOUS`**。
所以复刻的抓取 provider **不能与原生 http provider 同时可用**，否则 `web_fetch` 直接失败。
这是「用它替代 local」这条需求的真正理由。

## 三、设计

### 3.1 引擎能力模型（对应需求 2、3）

`SearchEngine` 增加可选抓取能力，保持现有接口零破坏：

```ts
// src/providers/index.ts
export interface SearchEngine {
  name: string;
  roles: Role[];                       // ['search'] 或 ['search', 'fetch'] 或 ['fetch']
  requirement: string;
  isAvailable: (...) => boolean;
  fetchRequirement?: string;           // 只有能抓的引擎才有
  execute?: (...) => Promise<EngineOutput>;
  fetch?: (url: string, options: EngineFetchOptions) => Promise<EngineFetchOutput>;
  // 其余字段不变
}

export interface EngineFetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  settings: EngineSettings;
}

export interface EngineFetchOutput {
  url: string;            // 重定向后最终 URL
  statusCode: number;
  kind: 'html' | 'text';
  content: string;
  truncated: boolean;
  evidence?: { usedEngine: string; warnings: string[] };
}
```

`Role` 从 `'search'` 扩成 `'search' | 'fetch'`。

各引擎的能力声明：

| 引擎 | search | fetch | 说明 |
|---|---|---|---|
| firecrawl | 是 | 是 | 云端浏览器，能读 JS 页 |
| keenable | 是 | 是 | 第二个云端阅读器 |
| native（复刻） | 否 | 是 | 替代原 `local`，纯本地抓取 |
| exa / tavily / anysearch / youcom | 是 | 否 | 只搜索 |
| antigravity-cli | 是 | 否 | 本轮不恢复它的抓页分支 |

新增配置开关：`engines.<name>.fetchEnabled`（默认：能抓的引擎为 true，不能抓的无此字段）。
与既有的 `enabled` 分开，语义是「是否允许参与抓页」，互不影响搜索。

### 3.2 默认串行（对应需求 1、5）

`src/config.ts` 的 `aggregateMode()` 默认返回值由 `'rrf'` 改为 `'chain'`。
保留 `'rrf'` 作为**显式可选值**（主人要求默认串行，但没有要求删掉融合能力）。
`schema` 的默认值与代码默认值必须同时改，否则界面与实际不一致。

### 3.3 复刻原生抓取引擎（对应需求 4、6）

新增 `src/providers/native-fetch.ts`，实现 `SearchEngine` 且 `roles: ['fetch']`：

- 直接搬 `dsh-web-fetch-http` 的核心逻辑：URL 校验、协议白名单、重定向跟随、字节上限、content-type 分类、charset 解析、错误原因链。
- **不依赖宿主内部类**（它没有导出），而是内联实现，避免版本漂移时静默失效。
- 私有网段拦截复用现有 `allowPrivateNetwork` 策略。

同时新增一个适配层 `src/providers/web-fetch-provider.ts`，把同一个抓取引擎包装成 `WebFetchProvider`：

```ts
function toWebFetchProvider(engine: SearchEngine): WebFetchProvider
```

这样同一个引擎既能被 searchfuse 自己的抓页链使用，也能注册进 DSH 的 web seam。

**替代 local 的具体做法**：`local` 引擎**已经不存在**——它在 `b04b6b7`（2026-11-29）那次「移除抓页」的提交里连同 `src/providers/httpFetch.ts`、`src/providers/http/`（SSRF 防护与 HTML 抽取）一起被删干净了。
所以这里不是「删除 local」，而是**用 `native` 补回本地抓取这一格能力**，并且这次直接复刻宿主的实现，而不是自写一套 HTML 抽取。

配置迁移：若旧配置里出现 `engine: local` 或 `fetchEngine: local`，映射成 `native` 并在迁移日志里记一笔（`local` 已不存在，不迁移会让该字段指向一个无效名，静默失效）。

### 3.4 歧义规避

注册 `WebFetchProvider` 时必须二选一，不能两个都开：

- 由 `hosts` 配置决定：`hosts.dsh.fetchProvider` = `native` 或 `http`（默认 `http`，即宿主原生）。
- searchfuse 只在被要求时才注册自己的 fetch provider；注册前检查 `ctx.web.listProviders().fetch`，若已有原生 `http` 且未要求替代，则**不注册**并在日志里说明原因。

### 3.5 抓页链（修链）

抓页按 `fetchEngines` 的偏好顺序逐个试，规则与搜索的 chain 一致：第一个成功即停，失败的记入 `attempts`。
顺序默认 `firecrawl → keenable → native`（云端优先，本地兜底）。

## 四、数据流

```
模型调用 web_fetch / read_page
        ↓
dsh-tool-web 选中的 WebFetchProvider
        ↓
（若 fetchProvider = searchfuse）
searchfuse 的抓页链：firecrawl → keenable → native
        ↓
WebFetchResult { url, statusCode, body{kind,content}, truncated }
```

搜索侧不变，只是默认 `mode` 变成 `chain`。

## 五、错误处理

- 抓页失败按引擎归因：每个引擎的失败原样记入 `attempts`，最终消息里列出。
- 私有网段：云端引擎（firecrawl/keenable）**一律不发送**，直接落到 `native`。
- 非 2xx：按宿主语义**作为结果返回**，不是错误。
- `available()` 只做本地配置检查，不发网络请求（宿主契约明确要求）。

## 六、测试

- 能力模型：每个引擎的 `roles` 与 `fetch` 存在性断言。
- 串行默认：`aggregateMode({})` 返回 `'chain'`；显式 `rrf` 仍生效。
- 复刻抓取：本地桩服务器验证 html/text 分类、charset、重定向、字节截断、非 2xx 作为结果。
- 歧义规避：同时存在原生与自有 provider 时不注册，且给出可行动日志。
- `local` → `native` 的配置迁移。
- 可失败检验：把 `aggregateMode` 默认改回 `'rrf'`，对应用例必须变红。

## 七、风险与取舍

1. **复刻会随宿主版本漂移**：宿主改了 `WebFetchResult` 形状，我们的复刻要跟进。降低风险的办法是在适配层做形状校验，不匹配时明确报错而不是静默退化。
2. **`native` 是全新引擎，没有存量用户**：`local` 早已删除，所以不存在「删掉 local 影响用户」的问题；但仍要处理旧配置里可能残留的 `local` 字面值（映射到 `native`），否则该字段指向无效名会静默失效。
3. **默认改 chain 会降低搜索质量**：多源共识没了。这是主人明确要求的取舍，文档里如实写明。
