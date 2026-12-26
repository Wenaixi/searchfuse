<p align="center">
  <img src="https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/banner.jpg" width="100%" alt="SearchFuse" />
</p>

<h1 align="center">SearchFuse</h1>

<p align="center"><b>在官方 App 里模型能联网，切到 API 就不能了。SearchFuse 把联网补回来：网页搜索。免费，免注册，免 API key。</b></p>

<p align="center"><b>全网最强的 DeepSeek Harness (dsh) 免费联网搜索插件</b></p>

<p align="center">引擎：<b>Firecrawl</b>（免注册，默认）· <b>Keenable</b>（免注册）· <b>AnySearch</b>（免注册）· <b>You.com</b>（免注册）· <b>Antigravity CLI</b> · <b>Tavily</b> · <b>Exa</b>，按此顺序路由；antigravity-cli 需显式开启</p>

<p align="center">
  <a href="./README.md">English</a> ·
  <a href="skills/searchfuse/references/configure.md">配置</a> ·
  <a href="skills/searchfuse/references/output-schema.md">输出契约</a> ·
  <a href="https://github.com/liustack/modlens">ModLens（视觉）</a>
</p>

<p align="center">
  <a href="https://x.com/liustack"><img src="https://img.shields.io/badge/follow-%40liustack-black?style=flat-square&logo=x&logoColor=white" alt="Follow @liustack on X"></a>
  <a href="https://www.npmjs.com/package/@wenaixi/searchfuse"><img src="https://img.shields.io/npm/v/@wenaixi/searchfuse?style=flat-square&label=npm&color=cb3837" alt="npm"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.4.x-7c3aed?style=flat-square" alt="DSH"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@wenaixi/searchfuse?style=flat-square" alt="Node.js"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Not%20backed%20by-Y%20Combinator-FF6600?style=flat-square&logo=ycombinator&logoColor=white" alt="Not backed by Y Combinator">
  <img src="https://img.shields.io/badge/users-unknown-lightgrey?style=flat-square" alt="Users unknown">
</p>

DeepSeek 和 GLM 等模型没有联网能力或联网能力羸弱。SearchFuse 通过外挂方式大幅增强模型的联网搜索能力。装完即用：默认引擎是 Firecrawl 的免注册通道，[每月 1,000 免费 credits](https://www.firecrawl.dev/blog/firecrawl-keyless-launch)，不用注册账号，不用 API key，不用绑卡。

运行时要求：本版本仅支持 DeepSeek Harness 0.4（`engines.dsh: >=0.4.0-alpha.1 <=0.4.99`），旧 0.3 线不再支持。

## 交流

用出问题了就[提个 issue](https://github.com/Wenaixi/searchfuse/issues/new/choose)。其他的都欢迎来 X 上聊：**[@liustack](https://x.com/liustack)**，你用它做了什么、在哪个 harness 上跑、接下来该做什么，新版本也是那边先发。社群正在筹备中。

## 特性

- **全网最强的 DeepSeek Harness (dsh) 免费联网搜索插件：** 一条命令即刻安装 `npx -y @deepseek-ai/dsh plugin --profile <profile> add @wenaixi/searchfuse@0.4.2`。把 `<profile>` 换成你实际运行的 profile（`web`、`tui`、`headless`，或 `$DSH_HOME/profiles` 下任意自定义名）。桌面版「添加插件」里填 `@wenaixi/searchfuse`，不要填 GitHub 地址。
- **开箱免费，免注册。** 搜索默认跑在 Firecrawl 免注册通道上：[每月 1,000 免费 credits](https://www.firecrawl.dev/blog/firecrawl-keyless-launch)，没有账号、没有 API key、没有绑卡。后备通道也全部免费：Keenable、AnySearch 和 You.com 各有一条免注册额度，Antigravity CLI 只需浏览器登录，Tavily、Exa 和免费的 Firecrawl key 各带独立的月度额度，均不要求绑卡。
- **默认串行，按需融合。** 默认情况下 `web_search` 一次试一个引擎，先能用的那个胜出。想要融合，在 `~/.searchfuse/config.json` 里写 `aggregate.mode: rrf`：同时询问每个可达引擎，用倒数排名融合合并它们的排序列表，于是答案反映多个索引；两个引擎都认可的页面，排在只有一个引擎喜欢的页面之前。
- **自动故障转移。** 一个通道失败或额度耗尽时自动切换下一个。融合模式下，一个引擎报错只损失它自己那份贡献，答案其余部分照常成立，失败原因写进 `warnings`（`uncertainty` 只承载引擎对事实本身的存疑）。
- **单引擎多密钥轮换。** Tavily、Exa、Firecrawl、Keenable、AnySearch 都可配置逗号分隔的多个密钥。鉴权、限流或配额失败时先轮换到下一个密钥，再按引擎链故障转移。
- **每个引擎各有缰绳。** 每个引擎可以独立地选择：参与融合、作为独立工具供模型点名调用、两者兼得、或关闭。每个 HTTP 引擎还可以单独配代理：一个引擎可单独走代理，其余保持直连（也可以各自显式写 `system` 跟随本机代理；`antigravity-cli` 子进程与 `native` 抓页不读取这个设置）。
- **MCP 服务端变成工具。** 把插件指向任意 Streamable HTTP MCP 服务端，它的工具就以 `mcp__<server>__<tool>` 出现，不需要另装插件。连接是并发建立的，连不上的服务端只损失它自己的工具。
- **宿主支持时也能抓页。** 在 dsh 里，本包同时注册 `web_fetch` provider：先云端阅读器（Firecrawl，再 Keenable），失败后用内置 `native` 抓取兜底。`native` 不执行 JavaScript，每次响应上限 5,000,000 字节 / 100,000 字符。CLI 本身只搜索；其他宿主使用各自的抓页工具。
- **一次安装，多端可用。** skill 通过 CLI 在 Claude Code、Codex、Pi、OpenCode 中运行；本包的原生接入覆盖 dsh（插件）、omp（扩展）与 Claude Code（hooks mod）。

## 实测

下面两张截图全部原样记录：分别来自 Codex 桌面 App 与 dsh web，驱动的都是自身不能联网的 DeepSeek 模型。

不指定目标，只问「今天有什么有趣的 AI 新闻」。36 秒后返回六条带来源的结果，并在结尾说明哪些信息来自检索聚合、细节可能有出入。该提醒来自 `uncertainty` 字段。

![开放问题返回六条带来源的结果，并附可信度说明](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-codex-search.png)

在 dsh web 里问今天有哪些重要的 AI 新闻。dsh 原生的搜索工具行直接跑在 searchfuse 引擎链上，18 秒返回三条当日消息，每条带来源链接。

![dsh web 的原生搜索跑在 searchfuse 引擎链上，返回三条带来源的当日新闻](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-dsh-web-search.zh-CN.png)


## 支持的引擎

Firecrawl、Keenable、AnySearch、You.com 零配置直接可用，其余引擎各一条命令。key 存在 `~/.searchfuse/config.json`（0600 权限，展示时打码）：

| 引擎 | 能做什么 | 免费额度 | 怎么开 |
| :-- | :-- | :-- | :-- |
| Firecrawl（默认） | 网页搜索 | 免注册每月 1,000 免费 credits。注册免费 key 再得独享的每月 1,000 | 无需任何操作，装完即用 |
| Keenable | 网页搜索 | 免注册每小时 1,000 次（按 IP 计，同一 IP 上所有人共用）。注册免费 key 得独享的每月 100,000 次 | 无需任何操作，装完即用 |
| AnySearch | 网页搜索 | 免注册匿名额度，按 IP 限流。免费 key 解开限流；key 被拒时自动降级回匿名档 | 无需任何操作，装完即用 |
| You.com | 网页搜索 | 免注册每天 100 次（按 IP 计，同一 IP 上所有人共用） | 无需任何操作，装完即用 |
| Tavily | 网页搜索 | 每月 1,000 credits，不绑卡 | `searchfuse config set tavily.apiKey <key>` |
| Exa | 网页搜索 | 每月 $10 循环额度（约 1,400 次），不绑卡 | `searchfuse config set exa.apiKey <key>` |
| Antigravity CLI | 网页搜索 | 免费，浏览器登录 | 默认关闭：安装 `agy` 并登录，再 `searchfuse config set engines.antigravity-cli.enabled true` |

key 也可以走环境变量（`TAVILY_API_KEY`、`EXA_API_KEY`、`FIRECRAWL_API_KEY`、`KEENABLE_API_KEY`、`ANYSEARCH_API_KEY`）。同一引擎可在配置文件或环境变量中写入逗号分隔的多个 key，例如 `key-one,key-two`。配了多个引擎时按顺序故障转移；写 `aggregate.mode: rrf` 才并发询问它们并融合排序列表。每个引擎默认都参与，但 `antigravity-cli` 例外——它要你用 `searchfuse config set engines.antigravity-cli.enabled true` 打开才生效，因为它慢到超出融合预算。任何引擎都可以用 `searchfuse config set <engine>.enabled false` 排除。想用 Tavily、Exa、Firecrawl、Keenable、AnySearch 兼容的第三方或自建端点？把引擎指过去即可：`searchfuse config set tavily.baseURL <url>`。官方地址始终内置在代码里，不会作为默认配置写入文件。每个引擎的全部配置项见[配置指南](skills/searchfuse/references/configure.md)。

## 安装

**第一步，交给你的 AI。** skill 一装好，搜索就跑在 Firecrawl 的免注册免费额度上，所以安装只是一句话：

> 按 https://github.com/Wenaixi/searchfuse 的 INSTALL.md 安装并配置 searchfuse skill，完成后运行体检并把结果告诉我。

DeepSeek Harness (dsh) 里发同一句话即可。INSTALL.md 会认出 dsh，改走原生插件而不是 skill，让 dsh 自带的 `web_search` 直接跑在 searchfuse 上。浏览器版由 AI 直接装好。桌面版只接受从自己窗口里装插件，AI 会请你打开「插件」，点「添加插件」，填 `@wenaixi/searchfuse`。

也可以直接通过 [skills.sh](https://skills.sh/) 安装同一个 skill：

```bash
npx skills add Wenaixi/searchfuse
```

**第二步（可选），再加免费引擎。** Antigravity CLI 的综述质量更高，Tavily、Exa 或免费 Firecrawl key 能在免注册额度之上再加一份个人额度，都不要求绑卡。只有 agy 的浏览器登录需要你亲手完成：

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy                                                           # 浏览器完成登录后退出
```

选了 key 的话，发一句话给 AI 即可：「把我的 tavily key 设成 tvly-...」。

dsh 用户还有一条不碰命令行的路。在 dsh 侧栏点开「插件」，进入 `@wenaixi/searchfuse`：选首选引擎、填 API 密钥和自建接口地址、用开关控制哪些引擎参与故障转移，点保存就生效。

![dsh「插件」面板里的 SearchFuse 页面：选首选引擎、填 API 密钥与接口地址、用开关控制参与故障转移的引擎](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-dsh-settings-card.jpg)

## 用法

装好之后不需要记任何命令。正常聊天，提出需要查证的问题，skill 会自动触发：选引擎、跑搜索，答案带着来源回来。要读取具体链接，请用宿主自带的抓页工具（Claude Code 的 WebFetch，dsh 的 web_fetch；在 dsh 里该工具由 SearchFuse 的抓页链承接）。

## 文档

| 文档                                                     | 适用场景                                    |
| :------------------------------------------------------- | :------------------------------------------ |
| [INSTALL.md](INSTALL.md)                                 | 一步步安装 skill（为 agent 编写）           |
| [CLI 手册](skills/searchfuse/references/cli.md)           | skill 所驱动的 CLI：参数、配置与体检        |
| [配置手册](skills/searchfuse/references/configure.md)     | 配置 key、切换引擎、排查配置                |
| [输出契约](skills/searchfuse/references/output-schema.md) | 解析 JSON 或构建下游工具                    |
| [更新日志](CHANGELOG.md)                                 | 查询版本变更                                |
| [架构总览](docs/architecture.md)                         | 参与开发或新增引擎                          |

本地 `native` 抓页会先检查 DNS，再用 undici `Agent` 把连接钉定到已检查的地址。这条路径有两条已知限制。域名抓页不读取环境代理（`NODE_USE_ENV_PROXY`、`HTTP(S)_PROXY`），依赖环境代理的部署必须单独验证抓页路径。代理的 fake-ip 模式（Clash、Clash Verge Rev、mihomo、Surge）也不会被这条直连路径使用：DNS 返回的 `198.18.0.0/15` 地址在判据里仍被视为 fake-ip 占位值，`http://198.18.0.5/` 这类直写地址在 `allowPrivateNetwork` 关闭时仍被拦，但钉定后的占位地址没有代理就连不上。本版尚未对环境代理与 fake-ip 抓页做实跑验证。

安全边界同样要说明：fake-ip 下本机只能看到 `198.18.0.0/15` 占位地址，真实目标由代理解析，所以私有网段护栏的强度等于代理规则的可信度。若代理规则是 DIRECT，指向 `127.0.0.1` 或 `192.168.x.x` 的域名不受本插件的护栏保护。

## 参与方式

本仓库不接受 PR。项目由作者独立维护，所有代码经作者本人审阅，这是它可靠性的前提。两种有效的参与方式：

- **[提交 issue](https://github.com/Wenaixi/searchfuse/issues)。** bug、建议、难以理解的报错或文档都欢迎。issue 会被认真阅读，并影响后续开发方向。
- **Fork。** MIT 协议下你的副本完全归你，修改和发布不受限制。

## 插入硬广一条

关注微信公众号「liustack」：AI 工具、实践与想法，第一时间推送。微信扫码，或搜一搜「liustack」：

<p align="center">
  <img src="https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/wechat-qrcode.png" width="420" alt="微信公众号 liustack" />
</p>

如果它对你有用，请给 [SearchFuse](https://github.com/Wenaixi/searchfuse) 一个 star，这是其他开发者找到它的方式。

## Star History

<a href="https://www.star-history.com/?repos=Wenaixi%2Fsearchfuse&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&theme=dark&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
 </picture>
</a>

## 免责声明

SearchFuse 以 MIT 许可发布，使用不受限制。作者不对任何用途（含商业使用）提供保证与背书。上游引擎（Antigravity CLI、Tavily、Exa、Firecrawl、Keenable、AnySearch、You.com）各有自己的条款与额度，遵守这些约束由使用者负责。

## License

MIT
