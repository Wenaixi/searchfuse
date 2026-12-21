# 新增一个搜索引擎

本文回答一个问题：**要接一个新的搜索服务，需要改几个地方、写多少代码。**

结论先说：一个 HTTP 引擎只需要**一个 spec 对象**，约 30 行；注册进两张表即可。
多密钥轮询、错误分类、脱敏、超时取消、输出形状由共享骨架负责，**不需要**重复实现。

---

## 一、先分清两类引擎

| 类型 | 特征 | 用什么造 |
|---|---|---|
| HTTP API 引擎 | 发一个 HTTP 请求、拿 JSON 回来（exa、tavily、firecrawl、keenable、anysearch、博查、智谱等） | `createHttpEngine(spec)` |
| MCP 搜索服务器 | 走 JSON-RPC `tools/call`（Parallel、Brave MCP 等） | `createMcpEngine(spec)` |
| 本地子进程引擎 | 要 spawn 一个 CLI（antigravity） | 手写 `buildInvocation` + `parseOutput`（见 `src/providers/antigravity.ts`） |

绝大多数新引擎属于第一类。

---

## 二、HTTP 引擎：一个 spec 就够了

### 1. 写 spec（新建 `src/providers/<name>.ts`）

```ts
import { createHttpEngine, type HttpEngineSpec } from './http-engine.ts';

const spec: HttpEngineSpec = {
  name: 'bocha',                        // 注册名，也是 `--engine` 接受的值
  requirement: 'set a Bocha key',       // 没配 key 时给人看的一句话
  base: 'https://api.bochaai.com',      // 默认端点
  path: '/v1/web-search',
  method: 'POST',
  envKey: 'BOCHA_API_KEY',              // 环境变量名（可选）
  auth: (key) => ({ authorization: `Bearer ${key}` }),
  body: (req) => ({ query: req.query, count: req.maxResults ?? 10 }),
  mapResponse: (data, req) => {
    const list = (data as { data?: { webPages?: { value?: unknown[] } } })?.data?.webPages?.value;
    return Array.isArray(list)
      ? list.map((r) => ({
          title: String((r as any).name ?? ''),
          url: String((r as any).url ?? ''),
          snippet: String((r as any).snippet ?? ''),
          source: (r as any).siteName,
        })).filter((it) => it.url !== '')
      : [];
  },
  classify: (status, detail) => {
    if (status === 401 || status === 403) return 'auth';
    if (status === 402 || status === 429 || /quota|credit/i.test(detail)) return 'quota';
    if (status >= 500) return 'transient';
    return 'hard';
  },
};

export const bochaProvider = createHttpEngine(spec);
```

各字段只回答一件事：

- `auth(key)`：**一把** key 怎么放请求头。不要在这里做轮询。
- `body(req)`：请求体。GET 时返回的对象会被摊平成 query 参数。
- `mapResponse(data, req)`：上游 JSON → 标准 item 数组。字段就四个：
  `title`、`url`、`snippet`、`source`（宿主名），有日期就再给 `published_at`。
  **`url` 为空的条目必须丢掉**，否则融合层会把它当成“指向同一页面”。
- `classify(status, detail)`：只回答“这属于哪类失败”。
  - `quota` / `auth` → 编排层换下一把 key
  - `transient` / `hard` → 直接放弃这个引擎
  这一项写错会让多密钥轮询失效：把额度错误判成 `hard`，后面那把健康的 key 就白放着。

### 2. 注册（改 `src/providers/index.ts`，两处）

```ts
// 顶部 import
import { bochaProvider } from './bocha.ts';

// ENGINES 注册表里加一行
const ENGINES: Record<string, SearchEngine> = {
  // ...
  bocha: bochaProvider,
};

// ROLE_PREFERENCE.search 里放到合适位置
export const ROLE_PREFERENCE: Record<Role, string[]> = {
  search: ['firecrawl', 'keenable', 'anysearch', 'bocha', 'youcom', ...],
};
```

### 3. 写测试（新建 `src/providers/<name>.test.ts`）

至少覆盖四条：200 返回 items、401 抛 `ApiKeyFailureError`、402 抛 `ApiKeyFailureError`、
无 key 抛 Error。打桩方式照抄 `src/providers/exa.test.ts`。

---

## 三、MCP 引擎：同样一个 spec

```ts
import { createMcpEngine } from './mcp-engine.ts';

export const parallelProvider = createMcpEngine({
  name: 'parallel',
  requirement: 'no key needed (anonymous tier)',
  url: 'https://mcp.parallel.ai/mcp',
  tool: 'web_search',
  headers: (key) => (key ? { authorization: `Bearer ${key}` } : {}),
  mapResponse: (data) => /* 解析 tools/call 的 content */,
});
```

`createMcpEngine` 已经处理了 JSON 与 SSE 两种响应、JSON-RPC 错误、连接失败转引擎失败。

---

## 四、配置与界面（可选）

**大部分引擎不需要动配置层。** `config set <name>.apiKey <key>` 对任何注册名都成立，
因为 `EngineSettings` 是通用形状。

只有两种情况要额外改：

- 引擎需要**专属字段**（如 baseURL 之外的签名参数）→ 改 `src/config.ts` 的
  `EngineSettings` 与 `src/providers/index.ts` 的读取
- 引擎要出现在**设置卡片**里 → 同时改 `dsh/index.ts` 的 `CARD_ENGINES`、`dsh/client.ts` 的 `ENGINES` 与 locale 文案

---

## 五、抓页能力：让一个引擎也能读网页

`createHttpEngine(spec)` 只产出搜索能力：它返回的对象写死了 `roles: ['search']`
（`src/providers/http-engine.ts`），而 `HttpEngineSpec` 目前没有 `fetch` 选项。
所以抓页不能在 spec 里声明，要在它返回的 `SearchEngine` 上补齐：

```ts
import { createHttpEngine, type HttpEngineSpec } from './http-engine.ts';
import type { EngineFetchOutput, SearchEngine } from './index.ts';

const spec: HttpEngineSpec = {
  // ...搜索部分同上
};

export const bochaProvider: SearchEngine = {
  ...createHttpEngine(spec),
  roles: ['search', 'fetch'],           // 让该引擎进 enginesForRole('fetch')
  fetchRequirement: 'set a Bocha key',  // 抓页缺什么时给人看的一句话
  fetch: async (url, options): Promise<EngineFetchOutput> => {
    // 真实实现参照 src/providers/firecrawl.ts 的 firecrawlFetch：
    // 先过 assertCloudTarget（私有网段不发给云端），再带着
    // resolveExplicitProxy(options.settings.proxy) 与
    // timeoutOrCancel(options.timeoutMs, options.signal) 发请求。
    return { url, statusCode: 200, kind: 'html', content: '', truncated: false };
  },
};
```

纯本地或子进程引擎不需要 `createHttpEngine`，直接手写整个 `SearchEngine` 对象即可。

三条不能违背的语义：

1. **非 2xx 是结果不是错误**：`statusCode` 原样返回。宿主契约明文如此，
   当成错误抛出会让 `web_fetch` 的行为与宿主不一致。
2. **私有/保留目标永不发给云端引擎**：`allowPrivateNetwork` 只影响本地抓取器，
   打开它也不会把内网地址送到第三方爬虫。
3. **`available()` 不许发网络请求**：只做本地配置检查。

抓页顺序由 `ROLE_PREFERENCE.fetch` 决定（当前 `firecrawl → keenable → native`）。
新增引擎若要参与抓页，把它加进那个数组；不参与就只声明 `search`。

```sh
searchfuse config set <name>.apiKey "k1,k2"   # 抓页同样支持多密钥轮换
```

## 六、多密钥：什么都不用做

把 key 用逗号连起来就生效：

```sh
searchfuse config set bocha.apiKey "key1,key2,key3"
```

轮询由 `src/search.ts` 用 `keyRunsFor` 完成：
未冷却的 key 排在前面，冷却的挪到后面；某个 key 报 `ApiKeyFailureError` 时换下一把。
**前提是你的 `classify` 把额度/鉴权错误判成 `quota`/`auth`。**

实测判据：配两把 key、第一把故意写错，日志里应出现
`Rotated to <engine> API key 2`，且最终拿到结果。

---

## 七、验收清单

- [ ] `pnpm test` 全绿
- [ ] `pnpm typecheck` 四套全过
- [ ] `searchfuse doctor` 里新引擎显示为 FUSED 或对应可用状态
- [ ] `searchfuse search -q "test" -e <name>` 真实返回 items
- [ ] 可失败检验：把 `classify` 的 quota 分支改成 `hard`，配额测试必须变红
