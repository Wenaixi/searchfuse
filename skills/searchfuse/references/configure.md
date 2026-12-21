# 配置 SearchFuse

用户问怎么装 searchfuse、要加 key、要换引擎，或者遇到配置类的失败时，读这份文档。直接替用户把命令跑了，不要把说明贴给对方。

## 心智模型

searchfuse 支持两种工作：搜索公开网页，以及在支持抓页的宿主里抓取单个网页。

| 工作 | 引擎 | 可配置吗 |
| :-- | :-- | :-- |
| 搜公开网页（CLI、`web_search`、独立引擎工具） | `firecrawl`、`keenable`、`anysearch`、`youcom`、`antigravity-cli`、`tavily`、`exa` | 首选引擎、每引擎参与开关、`aggregate.mode` |
| 抓取单个网页（dsh 的 `web_fetch` provider） | `firecrawl`、`keenable`、`native` | `fetchEngines` 顺序、每引擎 `enabled`；云端抓页使用各自的 `proxy` |

搜索顺序固定为 `firecrawl`、`keenable`、`anysearch`、`youcom`、`antigravity-cli`、`tavily`、`exa`（`src/providers/index.ts` 的 `ROLE_PREFERENCE.search` 是这一顺序的唯一出处）。每个引擎默认都参与，唯一的例外是 `antigravity-cli`：它靠模型合成答案、动辄一分钟以上，默认不参与自动路由，要用 `engines.antigravity-cli.enabled: true` 打开。`engines.<name>.enabled: false` 会先排除一个引擎，可用性再过滤剩余名单，额度冷却最后重排就绪链（见下文）。

前四台是免注册的，这是「装完即用」的全部来源：

| 引擎 | 链上位置 | 免注册额度 |
| :-- | :-- | :-- |
| `firecrawl` | 1 | 每月 1,000 credits，无需注册 |
| `keenable` | 2 | 每 IP 每小时 1,000 次，每秒最多 10 次 |
| `anysearch` | 3 | 匿名额度，按 IP 限流；配 key 可解限流 |
| `youcom` | 4 | 每 IP 每天 100 次 |

后三台是需要配置的备份：`antigravity-cli` 要装 `agy` 并登录（默认关闭），`tavily`、`exa` 要 key。`firecrawl` 领跑两条链，因为它的免注册通道在裸机上就能用。`keenable` 排第二同理：`firecrawl` 额度用完时裸机上还有一个免注册后备。`anysearch` 排第三、`youcom` 排第四，是两条额度更小的免注册通道，给前几个都用完的繁忙 IP 兜底。

从这张表能推出一个事实，它回答大多数问题：

- **网页搜索可以在完全不配置的情况下跑起来。** 前面四台免注册引擎依次兜底：Firecrawl 免注册额度（每月 1,000 credits，无需注册）、Keenable（每个 IP 每小时 1,000 次）、AnySearch（匿名额度，按 IP 限流）、You.com（每个 IP 每天 100 次）。配置了 `engine` 时以配置为准。这几台免注册引擎全被限流时，搜索至少还需要一个带 key 的引擎或 `agy` 作为后备。

## 零配置

searchfuse 没有配置文件也能跑：按 `firecrawl`、`keenable`、`anysearch`、`youcom` 的顺序依次试四台免注册引擎。这几台都被限流时，需要一个带 key 的引擎或 `agy`。它看这台机器上有什么，用最好的那个。只有用户想改变这一点时才需要建配置。

首选的免费升级是 Antigravity CLI，它写带引用的综述，还不要 key：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy    # 用户在浏览器完成登录后退出
```

登录没法自动化，请用户本人跑一次 `agy`。

## 配置文件

`~/.searchfuse/config.json`，写入时权限 0600，展示时 key 打码。优先级：CLI 参数 > 环境变量 > 这个文件 > 内置默认值。

```bash
searchfuse config init     # 生成起步文件，每个字段都可省略
searchfuse config show     # 生效配置：文件与环境变量合并，每个值标注来源 (file)/(env)，key 打码，别名归一显示
```

完整结构。每个字段都可省略，文件本身也可省略：

```json
{
  "engine": "tavily",
  "cooldown": "on",
  "engines": {
    "antigravity-cli": { "bin": "agy", "model": "gemini-3.8-flash-low" },
    "tavily":          { "apiKey": "tvly-...", "baseURL": "https://gw.example.com/tavily" },
    "exa":             { "apiKey": "...", "enabled": false },
    "firecrawl":       { "apiKey": "fc-..." },
    "keenable":        { "apiKey": "..." }
  }
}
```

JSON 不支持注释，所以每个字段的说明在这里：

| 字段 | 类型 | 作用范围 | 含义 |
| :-- | :-- | :-- | :-- |
| `engine` | string | 顶层 | 由哪个引擎搜索。空表示自动（用本机可用的最好那个）。取值 `antigravity-cli`、`tavily`、`exa`、`firecrawl`、`keenable`、`anysearch`、`youcom` 之一。别名 `agy`、`antigravity` 也接受，会归一为正式名。 |
| `cooldown` | `"on"` / `"off"` | 顶层 | 额度冷却故障转移。默认开。关掉后不读不写任何状态，路由与从前完全一致。 |
| `allowPrivateNetwork` | boolean | 顶层 | 抓页时是否放行私有与保留网段（`127.x`、`10.x`、`192.168.x` 等）。只服务本机的抓取引擎，云端引擎永远不接收私有地址。默认 `false`。`searchfuse config set allowPrivateNetwork true` 可设（也接受 `false` / `on` / `off`）。 |
| `fetchEngines` | string[] | 顶层 | 抓页引擎的尝试顺序（软偏好）。不写则用默认顺序 `firecrawl`、`keenable`、`native`（云端优先、本地兜底）。只能手改配置文件，`config set` 不支持。 |
| `aggregate` | object | 顶层 | 聚合搜索设置。不写时为默认的 `chain` 串行回退；写 `aggregate.mode: rrf` 才并发询问多个引擎并合并它们的排序列表。详见下方「融合搜索」一节。 |
| `aggregate.mode` | `"rrf"` / `"chain"` | 顶层 | `chain`（默认）串行回退：一次试一个，先能用的那个胜出。`rrf` 并发扇出到每个合格引擎，用倒数排名融合。 |
| `aggregate.deadlineMs` | number | 顶层 | 整轮融合运行的墙钟预算，含所有引擎。慢引擎不能把整轮拖过这个上限。这一个值被两个界面共用，所以设在这里的数同时管着 CLI 与面向模型的工具。未设置时的回落值两边不同：CLI 是 `8000`，dsh 插件下是 `55000`——那里的调用方是一个正在等模型回答的人。部署方设了插件自己的 `providerDeadlineMs` 时，它优先于文件；但在 dsh 下最终仍会被夹到宿主 `web_search` 的默认预算（60 秒）之下，即最高 `55000`，CLI 则完整保留文件里的值。 |
| ~~`aggregate.cacheTtlMs`~~ | — | 已移除 | 旧版本有融合结果磁盘缓存，现已删除（源码中 `cacheTtlMs` 零命中）。设它不会有任何效果。理由见下方「没有缓存」。 |
| `mcp` | object | 顶层 | 要桥接成工具的 MCP 服务端，按服务端名分组。详见下方「MCP 服务端」一节。 |
| `mcp.<server>.transport` | `"streamable-http"` | `mcp` | 唯一支持的传输方式。Streamable HTTP，不是 stdio。 |
| `mcp.<server>.url` | string | `mcp` | 服务端的 MCP 端点。 |
| `mcp.<server>.enabled` | boolean | `mcp` | 省略表示启用。`false` 保留条目但不连接。 |
| `mcp.<server>.headers` | object | `mcp` | 附加的请求头，供需要自己那套凭据头的服务端使用。 |
| `mcp.<server>.timeoutMs` | number | `mcp` | 同时是握手超时与单次调用超时。默认：握手 `10000`，调用 `30000`。 |
| `mcp.<server>.proxy` | string | `mcp` | 这个 MCP 服务端专用的代理。未写时跟随本机 `http_proxy` / `https_proxy` / `no_proxy`（与引擎默认直连不同）；`direct` / `none` 表示直连，`system` 显式跟随本机代理，完整的 `http(s)://` URL 表示只让它走该代理。只能手改配置文件，或通过 dsh 设置卡片修改。 |
| `engines` | object | 顶层 | 按引擎正式名分组的每引擎设置。 |
| `engines.<name>.enabled` | boolean | 所有引擎 | 是否允许自动路由使用该引擎。省略表示启用，但下方「需要你打开才生效」一节列出的引擎除外。设为 `false` 会排除它；设为 `true` 时，默认启用的引擎删除 `enabled` 覆盖回到内置默认，默认关闭的引擎（如 `antigravity-cli`）必须写显式 `enabled:true` 才生效。单次显式 `--engine` 仍会强制使用该引擎。 |
| `engines.<name>.apiKey` | string | `tavily`、`exa`、`firecrawl`、`keenable`、`anysearch` | 一个 API key，或用英文逗号分隔的多个 key。解析时会忽略空白和空项。鉴权、限流或配额失败时按顺序轮换 key。网络、5xx 或解析失败时直接切换下一个引擎。也可用环境变量 `TAVILY_API_KEY` / `EXA_API_KEY` / `FIRECRAWL_API_KEY` / `KEENABLE_API_KEY` / `ANYSEARCH_API_KEY`，环境变量优先于文件。`anysearch` 的 key 是可选的：不配就走匿名限流档，配了且被上游拒绝也不失败，会自动降级回匿名档。 |
| `engines.<name>.baseURL` | string | `tavily`、`exa`、`firecrawl`、`keenable`、`anysearch` | 替换官方主机的接口地址：兼容的第三方网关、代理、自建部署。必须是完整的 http(s) URL。也可用环境变量 `TAVILY_BASE_URL` / `EXA_BASE_URL` / `FIRECRAWL_BASE_URL` / `KEENABLE_BASE_URL` / `ANYSEARCH_BASE_URL`。设为空即取消。详见下方端点一节。 |
| `engines.<name>.proxy` | string | `tavily`、`exa`、`firecrawl`、`keenable`、`anysearch`、`youcom` | 只让这个引擎走它自己的代理。**留空即直连**，不查任何 `http_proxy`。`direct` 或 `none` 是直连的显式写法（与默认同义）。`system` 表示跟随本机的 `http_proxy` / `https_proxy` / `no_proxy`。完整的 `http(s)://` URL 表示这个引擎的流量走它。既不是关键字、也不是完整 http(s) URL 的值会被拒绝而不是忽略——回落到环境变量会把手误出来的笔误悄悄送进你正想避开的那个代理。`antigravity-cli` 子进程不读取它；`native` 抓页也不读取它（见「抓页」一节）。 |
| `engines.<name>.expose` | object | 所有搜索引擎 | 这个引擎如何参与搜索。两个键默认都是 `aggregate: true, tool: false`，这也是在这些设置出现之前写下的配置所得到的行为。详见下方「能力矩阵」一节。 |
| `engines.<name>.expose.aggregate` | boolean | 所有搜索引擎 | 这个引擎是否参与 `web_search` 的自动选择：默认 `chain` 串行候选链与 `rrf` 融合都会跳过 `false` 的引擎；此时它只保留为独立工具（若同时开了 `expose.tool`）。显式 `-e` 与配置里的 `engine` 首选属于点名使用，不受这个开关限制。 |
| `engines.<name>.expose.tool` | boolean | 所有搜索引擎 | 这个引擎是否同时成为一个可按名调用的独立工具。两个开关可以同时打开。 |
| `engines.<name>.toolName` | string | 开了 `expose.tool` 的搜索引擎 | 模型看到的那个独立工具名。默认 `<engine>_search`。两个引擎不能同名，内置工具名是保留的。 |
| `engines.<name>.bin` | string | `antigravity-cli` | 该引擎 CLI 的路径。默认在 `PATH` 上找 `agy`。 |
| `engines.<name>.model` | string | `antigravity-cli` | 引擎使用的模型。默认 `gemini-3.8-flash-low`。 |
| `hosts.<name>.enabled` | boolean | 顶层 `hosts` | 是否接入某个宿主，`<name>` 取 `dsh`、`claudeCode`、`omp`。省略视为接入。`searchfuse config set hosts.omp.enabled false` 可设。 |
| `serve.port` | number | 顶层 `serve` | 本地服务端口。默认 `0`：由操作系统挑一个空闲端口，实际端口写进 `~/.searchfuse/runtime.json`。`searchfuse config set serve.port 7799` 可设（取值 0-65535）。 |
| `serve.idleExitSeconds` | number | 顶层 `serve` | 服务空闲多少秒后自动退出。默认 `0`：不退出。`searchfuse config set serve.idleExitSeconds 300` 可设（上限 2147481 秒）。 |

老文件里已下线的 `local`、`grok-cli` 引擎条目会被忽略，不影响其余配置。`searxng` 引擎在 0.3.0 起已移除：它的 `searxng.*` 配置段不再被读取（仅 omp 宿主自身 `config.yml` 里的 `searxng` 键仍由 `hosts` 同步保留，那是 omp 原生 provider 的设置，不属于本插件）。

```bash
searchfuse config set engine tavily            # 选定搜索引擎
searchfuse config set engine ""                # 回到自动
searchfuse config set tavily.apiKey <key>      # 引擎凭据
searchfuse config set tavily.apiKey <key1,key2> # 按此顺序轮换 key
searchfuse config set tavily.apiKey            # 不带值：隐藏输入提示（见下）
searchfuse config set tavily.baseURL <url>     # 兼容的第三方端点
searchfuse config set tavily.enabled false     # 不让 Tavily 参与自动故障转移
searchfuse config set tavily.enabled true      # 删除禁用覆盖
searchfuse config set cooldown off             # 关闭额度冷却故障转移
```

用户要往对话里贴 key 时，先给更干净的路径：让用户在自己的终端跑不带值的
`searchfuse config set <engine>.apiKey`，CLI 会弹出不回显的输入提示，key 不进这
个对话、不进 argv、不进 shell 历史（`pbpaste | searchfuse config set
tavily.apiKey` 管道喂入也行）。用户还是直接贴进对话的话，照常替他保存：这个选
项是给在意的人的，不是一道门。

通用 `enabled` 开关作用于搜索引擎。单次显式 `--engine` 不受这些持久化禁用项影响。

角色概念出现之前写的配置（一个全局 `provider` 加一个 `providers` 表）会被自动读取并映射，不用手动迁移。

## 引擎设置

### antigravity-cli（搜索，免费，无 key）

按上文安装并登录。它的免费额度是与 Antigravity 桌面应用和 SDK 共享的每周配额，重度使用的一天可能把它耗尽。耗尽时报错会明说。

```bash
searchfuse config set antigravity-cli.model gemini-3.1-pro-high   # 更难的研究型问题
searchfuse config set antigravity-cli.bin /custom/path/to/agy
```

### tavily（搜索，免费额度）

每月 1,000 credits，不绑卡，基础搜索一次一个 credit。key 在 https://app.tavily.com 领。

```bash
searchfuse config set tavily.apiKey <key>
# 或环境变量：export TAVILY_API_KEY=<key>
```

给免注册额度和 agy 都耗尽时上的好保险：有 key 在，网页搜索会自动落到 Tavily。

### exa（搜索，每月免费额度）

每月循环 $10 额度，约 1,400 次搜索，不绑卡。key 在 https://exa.ai 领。

```bash
searchfuse config set exa.apiKey <key>
# 或环境变量：export EXA_API_KEY=<key>
```

Exa 返回排好序的链接和高亮片段，但不写综述，所以它的 summary 是机械拼的，证据在 `items` 里。它在搜索顺序中排在 Tavily 之后。

### firecrawl（搜索，默认免注册）

默认引擎，也是裸安装能直接干活的原因：Firecrawl 的免注册通道[每月送 1,000 免费 credits，无需注册](https://www.firecrawl.dev/blog/firecrawl-keyless-launch)。免注册请求不发送 Authorization header，按 IP 计量，受每日请求数和 credits 两项上限约束（[限流文档](https://docs.firecrawl.dev/rate-limits#keyless-no-api-key)没有公开每日上限的具体数字）。在 https://firecrawl.dev 领一个免费 key，可以再得独享的每月 1,000 credits 和更高限额：

```bash
searchfuse config set firecrawl.apiKey <key>
# 或环境变量：export FIRECRAWL_API_KEY=<key>
```

开箱免 key 运行，不需要任何设置。


### keenable（搜索，默认免注册）

不要 key 也不用注册，在搜索顺序里排第二，紧跟 Firecrawl。免注册请求走 Keenable 的公共端点，每个 IP 每小时 1,000 次（同一 IP 上所有人共用），每秒最多 10 次。在 https://app.keenable.ai 领一个免费 key，请求就改走带 key 的端点：没有每小时上限，每个组织每月 100,000 次。

```bash
searchfuse config set keenable.apiKey <key>
# 或环境变量：export KEENABLE_API_KEY=<key>
```

Keenable 只搜索。它和 Exa 一样返回排好序的链接和片段（Keenable 有发布日期时也带上），但不写综述，所以 summary 是机械拼的，会有一条 warning 说明这一点，证据在 `items` 里。

### youcom（搜索，只有免注册）

不要 key 也不用注册，在搜索顺序里排第四，在 Firecrawl、Keenable 和 AnySearch 之后。请求走 `https://api.you.com/v1/agents/search`，每个 IP 每天 100 次（同一 IP 上所有人共用）。它没有 `apiKey`、`baseURL` 或模型设置，也没有带 key 的升级方式。`--max-results` 最多 50。想让自动路由跳过它，设 `engines.youcom.enabled: false`，`-e youcom` 仍可单次强制使用。

You.com 只搜索。它和 Keenable 一样返回排好序的链接和片段（You.com 有 `page_age` 时作为发布日期带上），但不写综述，所以 summary 是机械拼的，会有一条 warning 说明这一点，证据在 `items` 里。

### anysearch（搜索，默认免注册）

搜索引擎，在顺序里排第三，紧跟 Keenable。匿名档不要 key 也不用注册，额度按 IP 限流（具体上限未公开）。在 https://anysearch.com 领一个免费 key，请求就带上认证头，解掉匿名档的限流：

```bash
searchfuse config set anysearch.apiKey <key>
# 或环境变量：export ANYSEARCH_API_KEY=<key>
```

**key 无效时会自动降级，不会让搜索失败。** 带 key 的请求被上游判 401/403 时，这一次自动改用匿名档重试，并在结果里注明「key 被拒，已用匿名档」。所以用户填错 key 也不至于搜不动，只是回到了限流档。key 修好后下一次请求立刻恢复，不需要重启任何东西。

它和 Keenable 一样只搜索；返回排好序的链接和摘要、不写综述，summary 是机械拼的。`--max-results` 上限 50。端点基址是 `https://api.anysearch.com`，可指向兼容网关（见下方「第三方兼容端点」）。它还有一层相关性过滤：结果与查询共享词汇太少时整个批次按空结果处理，把机会让给下一个引擎。

### searxng（已在 0.3.0 移除）

内置 SearXNG 引擎、随包实例与 `searxng.*` 配置段都已删除，`searchfuse config set searxng.baseURL ...` 会报 `Unknown engine`。omp 宿主自己的 `config.yml` 里仍可能有 `searxng` 键（omp 原生 provider 的设置），那是 omp 的配置，由 `searchfuse hosts` 同步维护，与本插件无关。

五个 HTTP 引擎（tavily、exa、firecrawl、keenable、anysearch）可以指向任何与官方 API 同协议的端点；youcom 的端点写死，不读 baseURL：转售网关、区域代理、自建部署。设置 `baseURL` 后，引擎在它上面拼各自的文档路径（tavily 和 exa 是 `/search`，firecrawl 是 `/v2/search`，keenable 带 key 时是 `/v1/search`，免注册时是 `/v1/search/public`，anysearch 是 `/v1/search`），所以 base 为 `https://gw.example.com/tavily` 时会请求 `https://gw.example.com/tavily/search`。

官方基地址内置在 provider 代码里，分别是 `https://api.tavily.com`、`https://api.exa.ai`、`https://api.firecrawl.dev`、`https://api.keenable.ai`、`https://api.anysearch.com`。它们不会被复制进 `config.json`。`baseURL` 缺失或被清空都表示使用内置官方地址，这样后续版本修正默认值时不会被旧配置文件压住。dsh 设置卡片也遵守同一规则。

```bash
searchfuse config set tavily.baseURL https://gw.example.com/tavily
searchfuse config set tavily.baseURL ""        # 回到官方端点
# 或按次生效：export TAVILY_BASE_URL=... / EXA_BASE_URL=... / FIRECRAWL_BASE_URL=... / KEENABLE_BASE_URL=... / ANYSEARCH_BASE_URL=...
```

API key 会发给 base 指定的主机。这正是功能的意义，也正是信任决定：只指向你愿意把这个 key 交出去的主机。

## 额度冷却故障转移

某个 API key 因额度类错误失败时，searchfuse 把这个 key 记在 `~/.searchfuse/state.json`（与 `config.json` 分开）。下一次运行会先试同一引擎里的健康 key。只有所有已配置 key 都在冷却时，整个引擎才会移到后备链末尾。没有 API key 的引擎仍按引擎粒度冷却。这是软化的熔断器，不是负载均衡：健康 key 和健康引擎拿全部工作，冷却项仍保留为最后尝试。

- 冷却中的 key 不会被移除。某个 key 成功后只清除它自己的冷却。旧格式的引擎级状态仍可读取，并在任一 key 成功前作用于该引擎的所有 key。
- 恢复时间按精度从高到低取：服务器给的 `retry_after_seconds`（firecrawl 的免注册额度墙回 429 时带的 JSON 字段）→ 报错正文里的 `Resets in 94h19m9s` → 兜底。没写时间的额度错误冷却 45 分钟，月度额度（Tavily 的 432/433）冷却 24 小时。按秒的速率限制是瞬时的，从不记录——但**429 不等于瞬时限流**：正文写着 `"reason":"credits"` 的是花光的预算，会记。
- 显式 `-e`/`--engine` 仍是硬指定，不会跨引擎后备。同一引擎有多个 key 时，健康 key 仍排在冷却 key 前面。
- 结果的 `warnings` 会指出哪个 key 进入冷却。只有所有已配置 key 都在冷却并导致引擎后移时，路由 warning 才按引擎报告。

开关默认开：

```bash
searchfuse config set cooldown off   # 关闭：不读不写状态，路由与从前完全一致
searchfuse config set cooldown on    # 重新打开
searchfuse state clear               # 立即忘掉所有冷却
```

`searchfuse doctor` 会显示开关状态和当前在冷却的每个引擎或 key，以及剩余时间。

## 融合搜索

默认是串行回退（`aggregate.mode: chain`）：一次试一个引擎，先能用的那个胜出。打开融合（`aggregate.mode: rrf`）后，`web_search` 不再逐个尝试引擎。它会同时询问每个合格引擎，并合并它们的排序列表，于是答案反映多个索引，而不是谁先应答就用谁。

```
查询
  └─ 每个合格引擎，在同一个墙钟预算下并发
       └─ 倒数排名融合：得分 = Σ 1 / (60 + 名次)
            └─ 按规范化 URL 合并重复页面
```

**为什么用融合而不是故障转移。** 串行回退要先把最慢的失败等完，才去试下一个引擎；即便还有四个可用引擎能应答，它也只从单个索引取答案。融合只多花一轮并发请求，却返回共识：被两个引擎分别排在第一和第三的页面，得分高于只有一个引擎喜欢的页面。

**是倒数排名融合，不是数票。** 每个列表对它排名的每个页面贡献 `1/(60 + 名次)`，页面按得分之和排序。常数 60 用来压低相邻名次之间的差距；它是这个方法在文献里定下来的取值，不作为设置暴露。同分按规范化 URL 排序，于是同一个查询跑两遍会得到同样的顺序，而不取决于谁先应答。

**什么算同一个页面。** 合并之前每个 URL 都会规范化：去掉片段标识、去掉追踪参数（`utm_*`、`fbclid`、`gclid`、`mc_cid`、`mc_eid`、`ref`、`source`、`spm`）、剩余参数排序、host 小写、去掉默认端口、非根路径去掉末尾斜杠。`www.` 前缀与路径大小写**故意保留**：它们确实经常指向不同页面，合并它们会悄悄丢掉一个真实的第二来源。完全没有 URL 的条目则绝不互相合并，因为"没有链接"意味着地址未知，而不是两个结果指向同一页。

**结果形状。** 融合后的条目带 `score` 与 `foundIn`。`foundIn` 点名返回过这个页面的引擎，读者据此能分辨"多源共识"与"单一引擎的看法"。被合并条目的代表正文取各副本中最长的摘要，这样被截断的副本无法遮蔽完整的那份。

**部分失败不等于失败。** 一个引擎报错只损失它自己那份贡献。答案的其余部分照常成立，失败原因进 `warnings`。只有当什么都没回来时才抛错，且消息里点名每个引擎及其失败原因。

**被排除在外的引擎。** 因 `enabled: false`、`expose.aggregate: false`、本机不可用、或额度冷却而被排除的引擎，就是不参与。冷却不会瞒着自己：它会往 `warnings` 里加一行 `tavily: 处于冷却期，本次未参与（配额恢复后自动回归）`，措辞是"未参与"而不是"失败"，因为这两件事对读者含义不同。

**没东西可融合时。** 如果没有引擎合格，`web_search` 落回串行链，而不是用空结果作答。用 `--engine` 把运行钉在某一个引擎上时同理——一个被钉住的名字不是融合。

**没有缓存，这是有意的。** 曾经有一份短期磁盘缓存（旧文档里的 `aggregate.cacheTtlMs`），把重复查询变成一次磁盘读取。它被移除了：代价是「同一个问题问两次，第二次可能拿到旧答案，而你无从知道」。检索场景要的往往正是最新的那条，所以新鲜度优先。额度压力交给引擎自己的限流与冷却处理。

**打开它。** 手改配置文件（`config set` 的字段白名单里没有 `aggregate`，写了会报 `Unknown engine: aggregate`）：

```jsonc
{ "aggregate": { "mode": "rrf" } }
```

不写这个键就是默认的串行回退；写 `chain` 只是把默认值显式写出来。

## 能力矩阵

每个搜索引擎回答两个互相独立的问题，配置可以自由组合：

| | `expose.aggregate: true` | `expose.aggregate: false` |
| :-- | :-- | :-- |
| **`expose.tool: true`** | 两者兼得：既参与 `web_search`，也可按名调用 | 只做独立工具：被 `web_search` 自动路由跳过，可按名调用 |
| **`expose.tool: false`** | 只参与 `web_search`：默认形态 | 关闭：既不参与 `web_search` 也不做工具 |

`expose.aggregate: false` 在默认 `chain` 串行链与 `rrf` 融合下都会让自动路由跳过该引擎；显式 `-e` 与配置里的 `engine` 首选仍会使用它。

```bash
searchfuse config set engines.tavily.expose.aggregate false
searchfuse config set engines.tavily.expose.tool true
searchfuse config set engines.tavily.toolName tavily_web
```

独立工具钉在它自己的引擎上、没有回退，供只想用那一个索引、不要融合答案的调用方使用。两个开关同时打开是最好用的形态：引擎既贡献 `web_search`，模型也能单独点名要它。

**需要你打开才生效。** 有一个引擎默认关闭，它仍然出现在设置卡片上，一键即可打开：

- `antigravity-cli` 靠模型合成答案，可能要一分钟以上，超过任何有用的融合预算。打开它：`searchfuse config set engines.antigravity-cli.enabled true`。

它仍然会被 `searchfuse doctor` 报告，所以"装了吗"和"开着吗"始终是两个分开的答案。

## 每引擎代理

每个引擎的代理单独生效，不影响其余引擎（未设即直连）：

```bash
searchfuse config set engines.exa.proxy direct          # 仅此引擎：不走代理
searchfuse config set engines.tavily.proxy http://127.0.0.1:7890
searchfuse config set engines.tavily.proxy ""           # 恢复直连（空串=直连；要跟随本机代理请写 system）
```

三种状态，而前两种之间的区分正是这个功能的要点：

| 取值 | 含义 |
| :-- | :-- |
| 未设或空 | **直连**，不查 `http_proxy` |
| `direct` 或 `none` | 直连的显式写法，与默认同义 |
| `system` | 跟随本机的 `http_proxy` / `https_proxy` / `no_proxy` |
| 完整的 `http(s)://` URL | 这个引擎、且只有它，走那个代理 |

任何别的值都会被拒绝而不是忽略。笔误时回落到环境变量，会把手误出来的东西悄悄送进你正想避开的那个代理，而这正是这个设置存在的意义。

这是给一个引擎换一条路由的唯一办法，因为所有引擎共用一个进程：让免注册引擎走本地中继、让区域 API 走区域出口。

## 抓页（dsh 的 `web_fetch`）

CLI 只做搜索，直接运行 `searchfuse -u ...` 会被拒绝。dsh 插件另外注册 id 为 `searchfuse` 的 fetch provider，随包的 `cordis.patch.yml` 默认把宿主的 `fetchProvider` 指向它。抓页链默认顺序是 `firecrawl` → `keenable` → `native`：云端阅读器优先，本地 `native` 兜底。顶层 `fetchEngines` 数组可手改这个顺序（`config set` 不支持）；`engines.<name>.enabled: false` 也会把它排除在抓页链之外。云端的 `firecrawl`、`keenable` 抓页按各自的 `engines.<name>.proxy` 设置走代理。

- `allowPrivateNetwork` 只影响本地 `native`。云端阅读器永不接收私有、保留或云元数据目标；云元数据地址（如 `169.254.169.254`）即使打开 `allowPrivateNetwork` 也拒绝。
- `native` 的域名抓取在 DNS 预检后新建 undici `Agent` 直连并钉定预检记录，不读取 `engines.native.proxy`、`NODE_USE_ENV_PROXY` 或环境代理，也不使用代理 fake-IP（`198.18.0.0/15` 占位地址会被当作直连目标，通常无法到达）。依赖环境代理或 fake-IP 的部署，域名抓页可能失败；该边界尚未做真实公网 DNS/TLS、环境代理或 fake-IP 端到端验收。
- `native` 不执行 JavaScript，客户端渲染页可能返回空壳；抓页结果没有 `uncertainty` 通道，不会单独标注空壳。云端阅读器能读取的范围由服务方决定，需要登录或付费墙后的内容不保证可读。

## MCP 服务端

插件自己就是 MCP 客户端。写在 `mcp` 下的服务端会变成普通工具，所以不需要另装 MCP 插件，也没有第二份配置文件。

```json
{
  "mcp": {
    "grep": { "transport": "streamable-http", "url": "https://mcp.grep.app" },
    "context7": { "transport": "streamable-http", "url": "https://mcp.context7.com/mcp" }
  }
}
```

每个服务端的工具以 `mcp__<server>__<tool>` 出现，与宿主自己的 MCP 客户端使用同一套命名，于是同一个工具无论由哪一侧注册看起来都一样。名字会折叠到工具接受的字符集，超过 64 字符时用稳定的哈希缩短。

**范围。** 只做 Streamable HTTP：只做工具，不做 resources 与 prompts，不支持 stdio 传输，不支持 OAuth。这覆盖了人们实际会桥接的那些匿名服务端。

**连不上的服务端绝不妨碍插件。** 搜索照常工作；一个死掉的服务端只损失它自己的工具、一行日志，以及 30 秒后的一次自动重试。

**会话在工具注册期间保持打开**，因为关掉它会让每次调用都付出一次重新握手的代价。插件卸载时它们会被关闭。

**重载。** 插件盯着配置文件，当服务端集合、它们的 URL、允许的工具清单、或工具名覆盖发生变化时重新注册。改别的东西（例如某个引擎的 key）不会让它们重新握手。

**诊断。** `searchfuse doctor` 会列出每个已配置的服务端、它的 URL、是否启用、以及键名是否合法——不合法的键会成为工具名的一部分。那一节只报告配置事实；真实连接结果出现在插件日志里，因为一次 doctor 运行是另一个进程，看不到宿主那份 session。

## 故障排查

- `firecrawl rejected the keyless request`：免注册访问暂不可用或达到限额。配置免费 Firecrawl key，等待每日额度恢复，或改用其他引擎。换个引擎再试。
- agy 的额度报错：每周免费额度用完了。加一个带 key 的搜索引擎，或等报错里写的重置时间。冷却开着时，agy 会被自动挪到最后直到重置。
- `keenable's keyless pool for this IP is used up for the hour`：本 IP 共用的免注册额度（每小时 1,000 次）用完了。下一个搜索引擎会接手。配一个免费 Keenable key 可得独享的每月 100,000 次。
- `youcom's keyless allowance for this IP is used up for the day (100 searches)`：本 IP 共用的免注册额度（每天 100 次）用完了。下一个搜索引擎会接手，You.com 不会进入冷却。它没有可加的 key，所以等到第二天或换其他引擎。其他失败的信息形如 `youcom returned <status> <statusText>. <body>`。
- `exa is out of credits` / `firecrawl is out of credits` / `keenable is out of credits`：当前额度用完了。其他搜索引擎会自动接手，冷却把耗尽的挪到最后直到恢复。
- 配置里引擎名写错：searchfuse 在 `warnings` 里说明，并照常用一个能干活的引擎。用户想要回那个引擎时把名字改对。
- 超时：先用 `--timeout 300000` 重试一次再上报失败。
