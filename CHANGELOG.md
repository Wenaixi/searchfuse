# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

版本号从 0.1.0 重新起算。此前那轮 2.x–5.x 的开发记录仍在 git 历史里，但不再
作为发布线的一部分：它是同一个产品的多轮重写，不是 0.1.0 之前的版本。本文件
从这一版起重新记账。对应的旧 tag（v2.0.0 至 v5.10.14 共 55 个）于 2026-12-06
从本地与 GitHub 一并删除，这些 tag 上没有任何 Release 挂载。

## [Unreleased]

## [0.5.1] - 2026-12-26

### Fixed

- **网页搜索提供方显示名**：`web_search` 的 provider 补上 `title: 'SearchFuse'`，`web_fetch` 的 provider 标题同步统一为 `SearchFuse`。注册 id 仍保持 `modsearch`（搜索）与 `searchfuse`（抓取）不变，现有 `web.config.searchProvider` / `fetchProvider` 配置和迁移无需改动；DSH 设置页的“网页搜索提供方”不再把内部 id `modsearch` 当显示名。

## [0.5.0] - 2026-12-26

### Changed

- **破坏性变更 — DSH 依赖与兼容区间对齐 0.4.0-alpha.1**：`engines.dsh` 改为 `>=0.4.0-alpha.1 <=0.4.99`，移除旧 0.3 线支持；
  devDependencies 的 `@deepseek-ai/cordis` 升到 `~4.2.2-alpha.4`（实际解析 4.2.2-alpha.4），与宿主随带版本一致；
  本仓 peerDependencies 仅 react，保持 `^19.3.1`。

- **文档基准**：README 两版徽章归约为 `0.4.x`；`docs/native-fetch-reference.md` 与 `native-fetch.ts` 的抓页上限
  已在 0.4.0-alpha.1 的 `dsh-web-fetch-http` 复核一致。

### Removed

- **旧宿主兼容**：`dsh/index.ts` 移除两处 `typeof ctx.inject !== 'function'` 时用 `ctx.get('web')` 一次性读取的回退；
  0.4 宿主必有 scoped inject，web provider 统一挂在注入子作用域并随 fiber 撤销。测试 `load()` 假宿主补 scoped inject，
  `dshPlugin.test.ts` 的区间断言、版本表、inlineSatisfies 对照与宿主 verdicts 迁到 0.4；`loadHostCompatGate` 支持
  `DSH_APP_BOOT` 指向新宿主。

## [0.4.2] - 2026-12-22

### Changed

- **无模型时 `model` 由缺键改为空字符串**：`output-schema` 一直承诺「没有时是空字符串」，
  但链式出口之前直接放 `undefined`，JSON 序列化后该键消失。现在统一归一为 `''`，
  按契约判 `model === ''` 的消费者不再拿到 `undefined`。
- **超大响应现在报错，而不是耗尽内存**：引擎与 MCP 服务端的响应体统一走
  `src/util/boundedBody.ts`，上限 16 MiB（`MAX_RESPONSE_BYTES`）。content-length
  声明超限立即拒绝；流式正文按真实字节累计，超限时取消流并抛
  `<label> response exceeded the 16 MiB limit.`。此前 `timedRequest` 与
  `mcp/protocol` 都直接 `await response.text()`，一个恶意或被攻陷的端点即可把
  DSH 宿主进程 OOM。
- **`@deepseek-ai/cordis` 开发依赖 `~4.2.0` → `~4.2.1`**：对齐 DSH `0.3.0-rc.4`
  随带的 cordis `4.2.1`。
- **新增可选 peer 依赖 `react ^19.3.1`**：`peerDependenciesMeta.react.optional`
  把它限定为「只在用客户端界面时需要」；客户端 bundle 里的 `require('react')`
  由宿主模块表提供，与 DSH 客户端的 React 19 线对齐。
- **融合模式（`aggregate.mode: rrf`）输出契约恢复一致**（输出行为变更）：`attempts`
  不再恒为空，按参与引擎顺序记录耗时、多密钥原始 `keyIndex`、exa 的 `cost` 与
  firecrawl 的 `credits`；引擎失败、冷却跳过、冷却记录与配置 notes 统一归
  `warnings`，`uncertainty` 不再承载路由信息（原本从 `uncertainty` 读取路由信息的
  消费者请改读 `warnings`）。默认 `chain` 模式输出不变。
- **卡片旧 `providers` 配置统一迁移投影**：摘要、独立工具注册与 MCP 保留名共用
  `migrateLegacyConfig` 视图；卡片启用旧段里 `enabled:false` 的引擎会落显式
  `enabled:true` 覆盖，停用写显式 `false`，原 `providers` 段字节保留不改写。
- **卡片就绪角色先筛选再排序**：firecrawl 在 `search`/`fetch` 双角色下始终取
  `search` 口径的 `ready`、`reason` 与 `keySource`，不再被 `fetch` 候选覆盖。
- **选项形查询可直接搜索**：DSH search provider 与独立引擎工具改用 `-q=<query>`
  传参，`--deadline`、`--engine` 这类查询词不再被误判为缺值的选项。
- **DSH 设置路由显式 `auth: 'required'`**：Host/Origin/Fetch-Metadata 策略与鉴权
  交给宿主 webserver + Connection（支持 `trustedHosts` 与远程绑定）；插件删除
  只比 hostname 的弱守卫，保留 content-type 415、64 KiB 413 与业务 400。裸
  webServer 无 `authorize` 监听时 `required` 默认 deny 503（fail-closed）。
- **卡片 HTTP 错误与并发状态更准确**：`load` / 保存 / 拉起服务统一先读文本再解析，
  纯文本 401/403/503 显示状态码与原文，不再把 `SyntaxError` 当诊断；页脚状态改为
  `{ kind, detail }` 与本地化文案解耦，保存中切语言仍禁用防重入；保存回包与就绪
  刷新改为函数式按字段合并，旧快照不再覆盖已拉起的 `serve` 或更新的 `readiness`；
  卡片样式改为每实例一张并由 `ctx.effect` 随插件卸载移除。
- **维护者与用户文档校正**：CLAUDE/docs 修正 `search-schema.json`/`spawnHidden.js`、
  四份 tsconfig、`write-build-stamp.mjs`、DSH 运行形态与 provider、卡片实体/摘要
  字段与配置键说明；README 去除旧版设置入口与勾选文案；configure.md 完整结构 JSON
  合法且说明默认关闭引擎需显式 `enabled:true`；output-schema/SKILL/cli 同步 rrf
  契约与 CLI 不抓页事实；INSTALL doctor 示例改用隔离环境真实输出。
- **用户文档补齐抓页链、已知限制与验收说明**：README/README.zh-CN 移除已不适用的
  Codex skill 抓页演示，说明 dsh 的 `web_fetch` 走 `firecrawl -> keenable -> native`
  抓页链，并写明 `native` 域名抓页直连钉定、不读取环境代理或 fake-IP 的已知限制
  （未实跑端到端）；configure 同步抓页链、代理适用范围与 `expose.aggregate` 在
  chain/rrf 两种模式下的过滤语义；SECURITY 更正抓页引擎描述并披露自由文本 URL
  query 短值脱敏残余；CONTRIBUTING 补充构建戳、徽章、打包清单检查与 fork 手动
  触发 release 的说明。
- **打包与文档门禁补强**：`scripts/packManifest.test.mjs` 锁定 16 个运行期/随包
  伴生文件；`docClaims.test.ts` 覆盖维护者/用户文档与 rrf 信封；`output-schema.test.ts`
  增加跨平台真实 rrf 信封形状比对；`search.test.ts` 增加进程内链式契约与融合
  attempts/spend/warnings 的跨平台用例；`.gitignore` 明确忽略 `.superpowers/`
  运行时产物。
- **内部清理**：删除未接线的项目/宿主分层配置死代码（`loadLayeredConfig` 等）
  与 `preserveTopLevelKeys` 冗余导出并修正 `config-schema.ts` 注释；无用户可见行为变化。

### Fixed

- **整次运行 deadline 耗尽后不再以 1ms 预算启动下一个引擎**：`withinTime` 的超时
  计时器走独立单调时钟，可能比墙钟 `Date.now()` 跨过 `deadline.at` 早不到 1ms
  触发；此时 `attemptBudget()` 的 `remaining` 仍可能为 1–2ms，Linux CI 上
  `a whole-run deadline skips engines after it is used up` 因此偶发启动 firecrawl
  并收到第二个请求。现预留 10ms 启动余量，预算不足即视为已用尽并让下一引擎跳过。
- **干净检出上先构建再类型检查与测试**：`ci.yml`、`release.yml` 与
  `scripts/release.mjs` 原先把 `pnpm typecheck` 排在 `pnpm build` 前，新检出的
  Runner 因 `dshPlugin.test.ts` 导入尚未生成的 `../dist/config-view.js` 报 TS2882，
  0.4.2 首次 release 工作流因此失败。现统一先 `pnpm build` 再 `pnpm typecheck`
  与测试，`scripts/release-workflow.test.mjs` 新增顺序回归断言，`CONTRIBUTING.md`
  同步说明干净检出与发布门禁的构建前置。`docClaims.test.ts` 不再在干净检出上硬读
  被忽略的 `CLAUDE.md`（本地存在时才核对）；`dshClient.test.ts` 的 `settle()` 改为
  让出一个宏任务，修复 Node 22 Runner 上 `ensureServe` 的 `Response.text()` 链还没
  结算就断言、把点击时的 `idle` 误当成最终状态的问题。
- **含凭据的 omp `mcp.json` 一律写成 0600**：`writeAtomic` 新增可选 mode 参数，
  `syncOmpMcp` 显式传 `0o600`，不再沿用磁盘上原有的（可能是 0644 的）权限。
- **校验失败的错误消息不再回显凭据**：`explicitProxy` 的代理 URL、`config set`
  与卡片保存的 baseURL/proxy 都先用 `maskUrlCredentials` 掩掉 userinfo；
  `dsh/index.ts` 不能 import `src/`，在文件内保留同语义副本并注明真源。
- **抓取目标判据补齐 IPv6 保留段**：NAT64（`64:ff9b::/96`）、6to4（`2002::/16`）、
  站点本地（`fec0::/10`）与 IPv4 兼容段（`::/96`）。整段拦 NAT64 是保守选择，
  纯 IPv6 网络访问公网 IPv4 时可用 `allowPrivateNetwork` 显式放行。
- **非 JSON 的 200 响应不再把正文带进错误链**：`http-engine` 的 `JSON.parse`
  失败会先对消息做 `redactSecrets`；融合路径拼 `failures` 前也过一遍脱敏。
- **MCP 协议错误不再带原始 URL 与未脱敏正文**：URL 用 `maskUrlCredentials`
  掩码，响应片段用 `redactSecrets` 按请求头里的已知密钥脱敏。
- **doctor 报告的 MCP server URL 先掩码**：`--json` 与文本输出共用同一字段，
  报告可以安全粘贴。
- **服务端 Bearer token 改用 `timingSafeEqual`** 比较，长度不同仍先判 401。
- **云元数据地址不再被 `allowPrivateNetwork` 放行**：`fetchTarget` 单独识别
  `169.254.169.254`、`fd00:ec2::254`、`169.254.170.2`、`100.100.100.200`
  等元数据端点，URL 字面量与 DNS 解析结果在开关打开时照样拒绝。此前它们只靠
  私有段表拦截，开关一开就连云凭据端点一起放行。
- **设置摘要里的 MCP `proxy` 先掩码**：与同文件对引擎代理、MCP `url` 的处理
  一致，带 userinfo 的代理不再原样下发到浏览器。
- **MCP 健康缓存的 shape 指纹只存 headers 的哈希**：`mcp-health.json` 不再留下
  鉴权头原文的明文副本；旧缓存因指纹变化失效一次，属可接受的缓存语义。
- **兼容入口 `assertCloudFetchTarget` 忽略 `allowPrivateNetwork` 入参**：云端
  恒用关闭私有网段的硬策略。对现有外部调用者是行为收窄（只会更安全）。
- **抓页目标与连接安全加固**：FQDN 尾点统一归一化，`localhost.`、受限
  `.local`/`.internal`/`.localhost` 与元数据主机名尾点变体一律拒绝（云端不再外发）；
  本地 DNS 预检失败或空记录改为 fail-closed；域名抓取每跳重定向重新预检并把
  已校验地址通过 undici Agent 的 `connect.lookup` 钉到连接层，封堵 DNS 重绑定。
  说明：域名路径由直连 undici Agent 发出并钉定预检地址，不读取
  `engines.native.proxy`、`NODE_USE_ENV_PROXY` 或环境代理，fake-IP 占位地址会被
  当作直连目标；依赖环境代理或 fake-IP 的部署该路径可能抓页失败，真实环境代理与
  fake-IP 端到端未验证，列为隔离验收项。
- **URL 查询串凭据脱敏覆盖全部展示出口**：`maskUrlCredentials` 将所有查询参数值
  替换为 `[redacted]`（保留键名/顺序/裸参数与 userinfo `***@`），同步
  `dsh/index.ts` 同语义副本并重建产物，doctor/config show/卡片摘要不再泄漏
  `access_token`、短值或自定义参数；`assertNotMaskedUrl` 同时拒绝 `***@` 与
  query `[redacted]` 回写配置（覆盖 baseURL、proxy、MCP url、MCP proxy）。
  已知残余：`redactSecrets` 对自由文本中内嵌、无 userinfo 且参数名不是常见凭据名
  的短 query 值不逐一改写（见 SECURITY.md）；结构化展示出口与回写拦截不受影响。
- **MCP 健康缓存与错误出口统一脱敏**：健康缓存 shape 中 url/proxy 也只存 sha256
  指纹（凭据变化仍使缓存失效；旧缓存失效一次，残留旧条目可删除 `mcp-health.json`）；
  JSON-RPC error、`isError` 文本、注册报告 url/error、注册失败消息与健康 reason
  统一脱敏；`createMcpEngine` 标明仅导出/测试使用并对其 rpcError 脱敏。
- **anysearch 的 200 非 JSON 响应改走 `parseJsonOrThrow`**：解析错误先按已知密钥与
  端点脱敏，不再把上游正文或密钥片段带进错误链。
- **HTTP 引擎区分外部取消与真正超时**：`requestText` 按合并信号的 reason 判断，
  真正超时保持 `<label> timed out after <ms> ms.`，调用方取消读作
  `<label> cancelled.`；firecrawl/keenable 取消断言不再固化误报。
- **MCP 握手阶段响应调用方取消**：外部信号传播到 `initialize` 握手、
  `notifications/initialized` 通知与 404 会话重连握手，取消以 AbortError 快速返回；
  无外部取消时握手仍按原超时语义超时。
- **`hosts sync` 启用 omp 时不再改写用户 `modelRoles.web`**：只清理旧
  `searxng.endpoint/token/basic*` 接线，只有 `modelRoles.web: web/custom` 时零写入、
  空环境不新建 `~/.omp/agent/config.yml`；禁用时仍写回 `web/public` 并卸载扩展。
- **自有服务判据统一**：`findRunningServe`、`ensureServeRunning` 与
  `serve --ensure` 等锁循环共用 `/identity` 指纹匹配 + `/healthz` 的健康判据，
  只答 `/healthz` 的陌生服务不会被认成已有服务或拿到 Bearer token。
- **宿主备份与写入加固**：hosts 写入前备份在 POSIX 收紧为 0600；配置与 hosts
  原子写在 rename/chmod 后回读校验，内容不一致明确报错而非假成功。
- **`serve-token` 原子独占签发**：同目录 0600 临时文件完整写好再 `linkSync` 独占发布，
  空/空白旧文件先移走并收紧到 0600；并发首启的两个进程返回同一 token 且等于落盘真值；
  已有非空 token 原样保留。
- **卸载 omp 扩展不再吞错**：`removeOmpExtension` 只把 ENOENT 当「没有可删」，权限不足、
  路径是目录等错误上抛，`hosts sync` 以非 0 报错并对真实删除失败不再假成功。
- **主 CLI 数值参数与 kernel 共用严格判据**：`--timeout`、`--deadline`、
  `--max-results` 拒绝小数、尾随字符、科学计数与超过 4294967295 的值，参数阶段以
  退出码 2 返回且不进入 `runSearch`（`--deadline 0` 同样退 2）。
- **`pollUntilHealthy` 返回成功前复检取消**：`health()` 执行期间 signal 被 abort
  且返回 true 时仍抛 AbortError；`claude/hooks/serveLink.ts` 副本逐字同步。
- **`config set serve.port` 拒绝超过 65535 的值并保持原值**：与 `serve` 启动校验
  一致（0 仍表示内核分配端口）。

## [0.4.1] - 2026-12-15

### Changed

- **`engines.dsh` 统一改为 `>=0.3.0-0 <=0.3.99`**：弃 `<0.3.0` 支持，
  下界带 `-0` 是因为字面 `>=0.3.0` 在宿主 `includePrerelease` 判定下会拒掉
  `0.3.0-rc.2`（当前官方最新发布，2026-12-15 实测），`-0` 表示放行 0.3.0 整条
  预发布线（alpha/rc/正式版）但仍拒绝一切 0.3.0 以下版本；上界 `<=0.3.99` 把
  支持域收在 0.3 系列内。必过 `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、
  `0.3.0`、`0.3.99`；必拒 `0.2.3-alpha.4`、`0.2.2-rc.5`、`0.3.100`、`0.4.0`
  （`src/dshPlugin.test.ts` 用与宿主同源的 semver 与宿主 `evaluatePluginCompatibility`
  双判，可失败检验：把区间改回 `>=0.2.2-rc.1 <=0.3.0-rc.3` 时 `0.3.0` 放行与
  `0.2.3-alpha.4` 拒绝两条断言同时变红）。官方基线真值（2026-12-15）：DSH
  最新 `0.3.0-rc.2`，cordis `4.2.0` 正式版，schemastery `3.20.0` 正式版，
  客户端 React `^19.3.1`，Node v26。

### Removed（兼容残留清理）

- 版本门禁测试不再断言已弃的旧区间写法（旧下界 `>=0.2.2-rc.1`、旧上界
  `<=0.3.0-rc.3`、裸版本号单点），改为断言新区间并显式拦旧写法回归。
  全仓其余字面量经逐个核对均为历史记录（CHANGELOG 历史段落、CLAUDE.md
  验证记录、docs/superpowers 历史计划）或与 `<0.3.0` 无关的业务词
  （`mcp-engine`/`router`/`redact` 中的 fallback 指引擎回退链，不是宿主
  兼容分支），不盲删；`ctx.root`/`agents.register`/`rewind`/React 18/
  裸 `JSX.Element`/`useRef` 无初值在本仓均无命中，无可删的兼容残留代码。

### Note

- **以下是 0.4.1 发布时的事实，不是现状**：本仓当时无 `peerDependencies` 声明
  （`@deepseek-ai/dsh`/`dsh-*`/`cordis`/`schemastery`/`react` 均无 peer），故无
  peer 下限可抬；`devDependencies` 只有 `@deepseek-ai/cordis ~4.2.0`，无
  `@deepseek-ai/dsh-*` 家族声明，无 rc.1 残留可刷，devDeps 不动。
  0.4.1 之后新增了可选 peer `react`，见 [0.4.2]。

## [0.4.0] - 2026-12-14

### Changed

- **抓取目标判据收成单一 module `src/fetchTarget.ts`**：此前云端与本地各写一份，
  已经漂移——最实质的一条是 **URL 内嵌凭据只有云端拒**，而本地引擎恰恰能真正连内网。
  两张私有网段表本身在边界项上也有差异（云端表用整数区间、native 用前缀表，
  `240.0.0.0/4` 只在云端表显式列出）。合并后取两表并集，凭据拒绝对云端与本地
  **同时**生效。
- **URL 长度上限统一为 2048（有意的行为变更）**：旧云端实现没有长度限制，
  现在与本地引擎统一。超长签名 URL 会在 firecrawl/keenable 上被拒，而不是被
  发到上游再失败。
- **`allowPrivateNetwork` 恢复可设并回显**（用户可感知）：抓页能力恢复后它是
  `TargetPolicy` 的唯一输入，但 `config set` 仍以「抓页已移除」为由拒绝设置、
  设置视图也刻意不显示。现在可以设置（接受 `true`/`false`/`on`/`off`），
  且在 `config show` 里显示 `on (file)` / `off (default)`。
- **云端抓页门禁收成单次调用 `assertCloudTarget`**：此前 `normalizeFetchUrl`
  会以 `allowPrivateNetwork: true` 调用并解析，把私有网段判定跳过去，靠调用方
  记得再补 `assertCloudFetchTarget`——两步舞没有任何东西约束。现在一次调用同时
  做协议、凭据、私有网段三判，不存在 fail-open 路径。
- **唤醒轮询策略上收到 `serveLink` 的 `pollUntilHealthy`**：此前 dsh 与 omp
  各写一份轮询（间隔 500ms、上限 20s/15s），而 dsh 那份拿不到 `signal`，
  用户在唤醒过程中取消要等最多 20 秒才被发现。现在轮询在 module 内统一实现，
  每次探测后复检 `signal.aborted`。claude 侧本来就把等待交给宿主的
  `process.run({timeoutMs})`、返回后只探一次，这次按事实保留其形状。

### Fixed

- **claude 沙箱里的计时器**：第二轮把唤醒轮询收进 `serveLink` 时直接写了
  `setTimeout`。claude 的 mod 沙箱只注入显式声明的全局（那里连 `process`
  都没有），于是 `claude plugin validate` 报 `serveLink.ts:163 TS2304:
  Cannot find name 'setTimeout'`。当时侥幸没崩（claude 传 `deadlineMs: 0`，
  走不到那个分支），但任何人改那个参数都会让整条钩子在运行期失败。改成从
  `globalThis` 按名字取、取不到就立刻 resolve。

- **`isPrivateAddress` 保持 fail-closed 语义**：认不出的输入一律视为不可信。
  收编时若简单别名到 `isPrivateHostname`，方向会反转成放行（fail-open）。
- **云端入口门禁自己查凭据**：`assertCloudFetchTarget` 现在不再依赖调用方
  先走 `normalizeFetchUrl`，任何入口都拦得住 URL 内嵌凭据。

### Removed

- **`isFetchTargetAllowed` 与 `isLocalOrPrivateTarget`**：前者是当初为满足判定
  接口而加的投机导出、全仓零消费者；后者在 `assertCloudTarget` 收成唯一入口后
  失去全部调用点。二者都是纯委托，删除不影响任何行为。

## [0.3.0] - 2026-12-13

### Added

- **声明式引擎骨架**：新增 `src/providers/http-engine.ts` 的 `createHttpEngine(spec)`。
  一个 HTTP 引擎现在只需要一份 spec（端点、鉴权头、请求体、响应映射、错误分类），
  密钥读取、代理策略、超时取消、错误脱敏与输出形状由骨架统一负责。
  新增引擎的操作手册见 `docs/adding-an-engine.md`。
- **MCP 搜索引擎**：新增 `src/providers/mcp-engine.ts` 的 `createMcpEngine(spec)`，
  让 MCP 搜索服务器与内置引擎同形注册进 `ENGINES`，即可被融合层消费。
  走 JSON-RPC `tools/call`，兼容 JSON 与 SSE 两种响应。
- **引擎抓页能力（每引擎可单独声明）**：`SearchEngine` 增加可选 `fetch` 与
  `fetchRequirement`，`Role` 扩为 `'search' | 'fetch'`。`firecrawl`、`keenable`
  声明抓页能力，`native` 是纯本地抓页引擎；`exa`、`tavily`、`anysearch`、`youcom`
  仍只做搜索。抓页顺序由 `ROLE_PREFERENCE.fetch` 决定（云端优先、本地兜底）。
- **复刻宿主的本地抓取引擎 `native`**：按 `dsh-web-fetch-http` 的行为内联复刻
  （同源重定向、字节与字符双上限、content-type 分类、charset 解析）。
  **非 2xx 作为结果返回而不是错误**，与宿主语义一致。
- **抓页链 `runFetchChain`**：按引擎顺序回退，第一个成功即停，失败逐条记入
  `attempts`；单引擎内按 `keyRunsFor` 轮换多密钥。
- **注册为宿主 `web_fetch` provider 并设为默认**：`toWebFetchProvider` 把抓页链
  包装成宿主的 `WebFetchProvider`（`id: 'searchfuse'`），`cordis.patch.yml` 的
  `fetchProvider` 由 `http` 改为 `searchfuse`。由此避开宿主「多个可用 fetch
  provider → `WEB_PROVIDER_AMBIGUOUS`」的坑。

### Changed

- **聚合模式默认从 `rrf` 改为 `chain`**：不配置时一次只试一个引擎，第一个成功即停。
  `rrf` 与并发融合代码完整保留，需要时用 `aggregate.mode: rrf` 切回。
  **这是行为变更**：默认不再做多源交叉验证。
- **退役引擎名 `local` / `http` 映射到 `native`**：二者都是已删除的本地抓页引擎名。
  同时锁定 `fetch.engine` 的旧值不会被搬成「搜索首选引擎」，避免旧配置悄悄改变搜索路由。
- **exa / tavily 迁移到声明式骨架**：改由 `createHttpEngine` 生成，导出名与错误文案不变，
  既有测试保持全绿。骨架新增可选的成功钩子，让 exa 保留自己的 `costDollars` 与
  「不写综述」告诫，而不是退化成骨架的机械文案。
- **多密钥轮询顺序下沉**：`src/search.ts` 的 key 轮询顺序构造抽到
  `src/util/keyRotation.ts` 的 `keyRunsFor(apiKeys, isCooling)`，
  未冷却的 key 排在前面、已冷却的挪到后面，两组各自保持原 keyIndex 顺序。
- **对齐 DSH `0.3.0-rc.1`**：宿主从 `0.3.0-alpha.1` 升到 `0.3.0-rc.1`，
  随包带入的 `@deepseek-ai/cordis` 由 `4.2.0-alpha.4` 改为正式版 `4.2.0`。
  本仓 devDependencies 的 `@deepseek-ai/cordis` 同步改为 `~4.2.0`。
- **`engines.dsh` 上界改为精确值 `<=0.3.0-rc.1`**：从宽松的 `<0.3.0` 改为
  `>=0.2.2-rc.1 <=0.3.0-rc.1`。宽松写法在 `includePrerelease: true` 下放行 0.3.0
  的整条预发布线（含未来的 rc.2、rc.3），等于对未来一切 rc 预先表态；精确上界
  只认到当前这一版。宿主真实判定函数实测：`0.2.2-rc.1`、`0.2.3-alpha.4`、
  `0.3.0-alpha.1`、`0.3.0-rc.1` 接受；`0.3.0-rc.2`、`0.3.0`、`0.3.1-alpha.1`、
  `0.4.0-alpha.1` 拒绝。**不要写成裸 `0.3.0-rc.1`**：那不是区间而是单点要求，
  会把 `0.3.0-alpha.1` 一并拒掉。
- **`ctx.web` 契约两个版本之间无差异**（读 rc.1 的 `dsh-web/lib/types/types.d.ts`
  与 `lib/index.js` 逐项核对）：`registerSearchProvider` / `registerFetchProvider`
  仍在，`WebSearchProvider` / `WebFetchProvider` 形状未变，
  `WebFetchResult`（`url` / `statusCode` / `body` / `truncated`）未变，
  `web/providers-changed` 事件与 `listProviders()` 返回值（`{ search, fetch }`）未变。
  本仓的 `src/providers/web-fetch-provider.ts` 与 `dsh/index.ts` 无需改适配。

### Removed

- **内置 SearXNG 引擎彻底移除**：随包实例、`src/providers/searxng.ts` /
  `searxngServer.ts` / `searxngSettings.ts` 及其测试、`ModsearchConfig.searxng` 段、
  dsh 卡片上的整个 SearXNG 设置面板、`@searxng-js/searxng` 与
  `@searxng-js/win32-x64` 两个依赖全部删除。
  `serve.ts` 的 `toSearxngShape`（对外兼容输出格式，omp 靠它读结果）保留；
  `hosts.ts` 的 `syncOmp`（清 omp 宿主旧接线的唯一手段）保留。

## [0.2.3] - 2026-12-12

### Added

- **用宿主真实判定函数校验兼容性上界**：`src/dshPlugin.test.ts` 新增一条用例，直接
  import 宿主 `dsh-app-boot` 导出的 `evaluatePluginCompatibility`，拿本包 manifest
  逐版本问它收不收——`0.2.2-rc.1`、`0.2.3-alpha.4`、`0.3.0-alpha.1`、`0.3.0-alpha.2`、
  `0.3.0-rc.1` 必须接受，`0.3.0` 与 `0.3.1` 必须拒绝。它比「与宿主同源的 semver
  语义」更硬一层：两者一致才说明我们对上界的理解就是宿主运行时装插件时的理解。
  找不到宿主安装时跳过（CI 里没有全局 dsh 是常态）。可失败检验：上界改回
  `<0.3.0-0` 时该用例立即变红。

### Changed

- **`engines.dsh` 上界改为 `<0.3.0`，对齐 DSH `0.3.0-alpha.1`**：宿主用
  `semver.satisfies(runtime, range, { includePrerelease: true })` 判定兼容性，
  `<0.3.0-0` 在这一模式下会把 `0.3.0-alpha.1` 判为不兼容（`0.3.0-0` 低于
  `0.3.0-alpha.1`），升级后的宿主会静默跳过本插件。`<0.3.0` 放行 0.3.0 的
  整条预发布线（alpha、rc），在正式版前停住。
- **devDependencies 的 `@deepseek-ai/cordis` 由 `~4.2.0-alpha.3` 升到
  `~4.2.0-alpha.4`**，与 0.3.0-alpha.1 随包带入的版本一致。
- **README 徽章文本随上界归约**：`scripts/update-badges.mjs` 不再对排他上界
  一律减一，`<0.3.0` 归约为 `0.3.x`（原先把 `<0.3.0-0` 归约成 `0.2.x` 的规则
  会让徽章承诺错误）。新增 `--self-check` 与 `npm run badges:check` 钉住这条规则。

### Fixed

- **去掉文档里的精确测试计数**：这类数字每次新增用例就会漂移，写进文档即变成
  过时的假信息。现统一为定性表述，只保留「全绿 / 受控跳过 / 真失败」三档判据
  与可直接复跑的命令。

## [0.2.2] - 2026-12-06

### Changed

- **`engines.dsh` 补上精确版本上限 `<=0.2.3-alpha.4`**：此前只有下限
  `>=0.2.2-rc.1`，宿主升到 0.3 系列时包管理器仍判定为兼容并装上不可用的版本。
- **README 安装命令改用 profile 占位符**：`--profile web` → `--profile <profile>`，
  并说明可替换为 `web`、`tui`、`headless` 或 `$DSH_HOME/profiles` 下任意自定义名。
  删掉正文里硬编码的 `@0.2.1`。
- **新增 DSH 徽章**，文本由 `scripts/update-badges.mjs` 从 `engines.dsh` 推导，
  当前显示 `0.2.3-alpha.4`。

### Fixed

- **0.2.1 的 tag 推了但没发到 npm**：远程 `v0.2.1` 指向 `1ae4b36`，npm 上仍是
  `0.2.0`。本版把同一批修复连同上述文档改动重新发一次，`0.2.1` 视为未发布版本。

## [0.2.1] - 2026-12-05

### Fixed

- **三端 `runtime.json` 文件分支不验服务指纹，会把 Bearer token 泄漏给占端口的进程**：
  `runtime.json` 是服务在退出时写不完就会残留的文件（`close()` 跑不到），端口随后
  可能被任意本机程序接手——那个程序只要让 `/healthz` 返 200，三端就会把文件里的
  `runtime.token` 当作 Bearer 发过去。CLI 侧早就修过这条（`src/serveEnsure.ts`
  的文件分支先 `/identity` 比对指纹再探健康），但 dsh / omp / claude 三套宿主客户端
  一直只看 `/healthz`。现三端文件分支都补上指纹校验；claude 侧连缓存命中路径也补验
  ——缓存里存的是上一次验过的运行时，服务可能在这期间被 kill、端口被接手。

- **七个进程内引擎不读调用方取消信号，留下孤儿请求**：`EngineRequest` 类型里根本
  没有 `signal` 字段，融合路径是用 `as EngineRequest` 强塞进去的。类型系统看不见，
  于是 anysearch / exa / firecrawl / keenable / searxng / tavily / youcom 七个引擎
  一个都不读它，各自只用 `AbortSignal.timeout(options.timeoutMs)`。
  `aggregate.deadlineMs`（默认 8 秒）到点后 `Promise.race` 只是不再等待，在飞的
  HTTP 请求继续跑满自己的 timeout（默认 180 秒）。常驻 serve 进程里，一次客户端已
  取消的查询会在后台跑满六路 × 180 秒。
  现补 `EngineRequest.signal` 字段，并新增 `util/timeoutOrCancel.ts` 统一合并
  超时与取消信号，七个引擎改用同一入口。

- **claude 侧取消链完全缺失，用户取消会被执行成一次原生搜索**：沙箱里的
  `$.http.fetch` 与 `$.process.run` 在用户中断这一轮时抛 AbortError。claude 侧有
  四处把它吞成普通失败（`runKernel`、`callServe` 的 attempt、`wakeServe`、
  `kernelPathFromSettings` / `isHostEnabled` 读 settings），最终 `fetchOrSpawn`
  返回 undefined，上层 `return next(e)` 把这一轮交回宿主原生 WebSearch。
  用户点了取消，搜索照旧跑一遍。dsh 与 omp 两侧都已修过这条，claude 是漏掉的
  平行实现。现移植 `isAbortLike` 判据并在四处 catch 里判到取消就原样上抛。

- **search provider 的 disposer 被丢弃，关开 bundle 会撞重名**：宿主 `dsh-web`
  把 search provider 的注册挂在 WebRuntime 服务自己的 ctx 上，所以
  `registerSearchProvider()` 的返回值是插件唯一的注销通道。`dsh/index.ts` 直接
  丢掉了它。Plugins 页不重启地关掉再打开本 bundle 时，第二次 apply 会撞上同 id
  已注册，宿主抛 `already registered`。现改用 `ctx.effect` 持有 disposer。

- **omp 残留的抓页渲染分支会把带 content 的搜索结果整批丢掉**：抓页能力早已移除，
  `mode: 'fetch'` 不可能再出现，源文件注释也明写「只有搜索一种结构」，但 `isFetch`
  判定与整段抓页渲染一直没删。它的第二判据是 `typeof entry.content === 'string'`，
  只要某条搜索结果意外带上 content 字段，就会走进抓页渲染、把该条的 `items` 整段
  丢掉，最终误报「所有引擎都没有返回结果」。现删除该分支，只留搜索一条出口。

### Changed

- 删掉因此变成死代码的 `FETCH_CONTENT_CAP` / `FETCH_LINK_CAP` 常量与
  `KernelEntry` 的 `content` / `links` 字段；同步清理 `ompTranslate.test.ts` 里
  两条钉着已删能力的用例（「抓页模式把正文交出去」「正文与链接都有上限」）。

## [0.2.0] - 2026-12-04

### Removed

searchfuse 收窄为**只做网页搜索**。抓页与 X 搜索两条产品线整体移除，三端与
CLI 一并如此。

- **三端的 `x_search` 与 `read_page` 工具。** dsh 的 `registerXSearchTool` /
  `registerReadPageTool`、omp 的两个 `pi.registerTool`、Claude Code 的
  `session.start` 注册与 `tool.call` 处理器全部删除。抓页请用宿主自带的
  `web_fetch`（dsh）/ `WebFetch`（Claude Code）。
- **CLI 的抓页与 X 搜索。** 删掉 `-u` / `--url`、`-s` / `--source`，以及
  `fetch` 模式。`searchfuse` 现在只接受 `-q`。
- **引擎层的抓页能力。** 删 `local` 引擎（`httpFetch.ts`）与
  `src/providers/http/`（SSRF 防护、HTML 正文抽取）、`limits.ts`；
  `firecrawl` 与 `antigravity-cli` 的抓页分支拆掉，只保留 `search` 角色；
  `grok-cli` 引擎整个删除。
- **类型收窄。** `Role` 从 `search | fetch | social` 收成 `search`，
  `RunMode` 只剩 `search`，`Source` 只剩 `web`。
- **端点。** 删 `/v1/read-page`。
- **配置项。** `keylessFetch` 不再可设置（老文件里的残留值会被忽略）。

### Fixed

收窄之后做了一轮全仓审查（13 组并行 + 两轮独立验证），修掉的缺陷：

- **未鉴权的畸形请求能杀死整个共享服务。** `startServe` 的路由体同步执行，
  第一行 `new URL(req.url)` 在 token 校验之前；`GET //[` 抛
  `ERR_INVALID_URL`，而 Node 对 request 监听器里抛的同步错误没有兜底，
  进程直接退 1。三端共用的搜索服务因此可被本机任意进程一条裸 socket 打死。
  路由体现在包在 try/catch 里，回 400。
- **dsh 卡片的曝光矩阵存不进文件。** `stateToSetting()` 返回
  `{ enabled, expose: {…} }` 整个塞进 `payload.expose`，而后端读
  `patch.expose.aggregate` / `.tool` 两个扁平字段——拿到 undefined，什么都不写。
  测试的断言写的就是那个错误形状，所以一路绿到底。
- **dsh 卡片的「宿主接入」整节不渲染。** `body` 在 `hostBlock` 赋值之前就
  用了它，`var` 提升后读到 undefined。
- **融合路径漏传 `searxng` 配置。** `executeSearxngSearch` 读
  `options.searxng`，而融合请求不带它，于是默认安装下每次融合都报
  「needs embedded: true」——那个开关默认恰好是开的。现在判据统一到
  `settings.embedded`（链式与融合同一份）。
- **`degraded` 渲染谎称「X 不可达、二手证据」。** 它现在只表示「部分引擎
  失败」，而旧文案会把一份完全一手的结果降格成「间接证据」。
- **`--engine` 在 HTTP 路径上被丢弃。** per-engine 工具（`exa_search` 等）
  在服务常驻时实际跑的是全引擎融合，名不副实。
- **`proxy: system` 在所有写入路径上被拒**，而错误消息还推荐它。它是唯一
  能走代理的取值，只能手改文件。
- **月度额度只冷却 45 分钟。** `classifyQuota` 只认 Tavily 的 432/433，
  402 与 `"reason":"credits"` 全落到 45 分钟兜底，而注释写着配额类要挂一整天。
- **融合记冷却不带 keyIndex。** 记成引擎级键，而 `coolingEntry` 对引擎级键
  有「对所有 key 生效」的兼容回退，双 key 用户的 key1 被连坐跳过。
- **同一引擎两张列表算两票**（分数与来源数脱钩）；**相对 URL 被误合并**；
  **带 query 的尾斜杠不缩回**。
- **`runtime.json` 里带一份 token 副本却无权限**，且非原子写；
  `findRunningServe` 的文件分支只探 `/healthz` 不验指纹（残留文件 + 端口被
  别的程序接手时，会把带 token 的请求发过去）。
- **端口范围未校验（四处）**：`Number.isInteger(70000)` 是真，而
  `http.request` 对它同步抛 `ERR_SOCKET_BAD_PORT`。
- **`/v1/search` 的预算参数能被 `Infinity` 绕过**，`setTimeout(fn, Infinity)`
  被 Node 截成 1ms，「不设上限」反而立即超时。
- **`doctor` 与 `config set` 不脱敏**：`engine` 字段里的任意字符串原样回显
  （有人把密钥误粘进去就泄露了），而 `config show` 有末道防线——两个诊断面
  的承诺不一致。`maskKey` 对 9 字符的 key 露出 8 个，与「可安全粘贴」冲突。
- **七家 provider 对非数组 `results` 抛 TypeError**（上游给对象或字符串时
  整次搜索在解析阶段失败）；五家不过滤空 `url`。
- **`searxngServer` 并发首次调用各起一个实例**（双解包 ~22 MiB、双占端口）；
  成功后不清 `lastFailure`（配置改回旧值会永久复用失败消息）。
- **`engineToolNames` 与 `registerEngineTools` 判据不一致**：别名分条写
  配置时，保留名单漏掉真实工具名，MCP 服务器可抢注。
- **`allowPrivateNetwork` / `keylessFetch` 仍在 CLI 与帮助里宣传**，但已无
  任何消费者。现在显式拒绝并说明原因。

### Note

`allowPrivateNetwork` 与 `keylessFetch` 的字段定义与迁移逻辑保留，老配置文件
不会因为含这些键而报未知字段；但它们在搜索路径上已不起任何作用，且
`config set` 会明确拒绝。

### Fixed（取消语义，补齐三端）

- **用户主动取消被伪装成「服务不可达」。** `tryServe` 的 catch 把 `AbortError`
  与「连接被拒」合并成 undefined，上层最终报「搜索暂时不可用」，把一次用户取消
  说成基础设施故障，引向一次并无问题的排查。新增 `isAbortLike` 识别取消并原样
  上抛。
- **内部超时被误判成用户取消。** `signal` 与 `timeout` 经 `AbortSignal.any` 合并后，
  单看错误名分不开两者。原实现把 `TimeoutError` 也算取消，于是引擎真的卡住时，
  宿主看到的是「已取消」而不是一次失败的健康检查。改为先看宿主 `signal` 是否真被
  abort，只有它 aborted 才算取消；宿主没 abort 时只认纯 `AbortError`。
- **取消复检的位置错。** 复检被包在 `if (woke.woke)` 里：唤醒期间取消且
  `wakeServe` 返回 `woke:false` 时会跳过复检，落到「not reachable」。移到分支之外。
- **`omp/extension.ts` 原封不动带着同一批 bug。** `tryServe` 的 catch 是裸的、
  `fetchOrSpawn` 完全没有取消复检，最糟的是 `wakeServe` 的轮询循环——取消后
  `healthOnce` 每次都因 abort 返回 false，循环会空转到 `WAKE_TIMEOUT_MS` 才退出。
  用户主动取消等于白等一整轮。已修，现在 dsh 与 omp 的取消判定共 5 处完全对齐。

### Removed

- **`omp` 翻译层的 `isFetch` 死分支。** 抓页移除后 `mode: 'fetch'` 不可能再出现，
  它的第二判据反而会让意外带 `content` 的搜索结果静默走进抓页渲染、把 `items`
  整段丢掉。

状态：测试全绿，其中少量用例因平台限制受控跳过（Windows 上的 POSIX shell 脚本与 symlink 权限）；四份类型门禁全绿。

## [0.1.2] - 2026-11-28

这一版只做一件事：**让冷却机制在生产路径上真的工作，并补齐 omp 那一端**。

### Fixed

- **omp 扩展没有候选端口探测。** 删掉 `runtime.json` 后（服务被 kill 时
  `close()` 跑不到），omp 的 `readServeRuntime` 直接返回 undefined，会认为服务
  不在，白等 15 秒再报不可用。主包、dsh、claude 三端在 0.1.1 都有候选探测，
  只有这一端漏了——CHANGELOG 里「三端都能找回」的说法对它不成立。现已内联
  同一套身份算法，`tryServe` 与 `healthOnce` 都改走 `locateServeRuntime`。
  实测：删文件后用真实 `omp -p` 搜索，13 条结果，仍只有 1 个实例。
- **冷却控制器从未传入三端的真实链路。** `src/kernel.ts`（dsh / claude hook /
  omp 扩展全部走它）与 `src/serve.ts` 的三个端点都没传 `cooldown`，只有 CLI 的
  `searchfuse search` 传了——而三端没有一个走那条路。结果是 `state.json`
  永远是空的，被额度耗尽的引擎每次运行都被重新撞一遍墙。三个端点里
  `/v1/read-page` 是最晚被发现的：修前两个时漏了它，而 omp 的 `read_page`
  走的正是这条。
- **融合模式只读冷却、从不写。** 即使控制器传进去了，默认的 `rrf` 模式下
  `record`/`clear` 也只挂在链式路径上。`FanoutResult` 现在带 `outcomes`
  （保留原始 `Error` 对象，而不只是格式化后的字符串），融合路径据此记冷却；
  全灭时 `fanout` 抛出的 error 上也挂着 `outcomes`，那正是最该记的情况。
- **多密钥引擎在融合模式下会一直用那把已耗尽的 key。** 所有 HTTP provider 只读
  `splitApiKeys(apiKey)[0]`，而密钥轮换只发生在链式路径。链式把 key1 记成冷却
  后，下一次融合运行仍拿它去打同一堵墙。现在融合组目标时把健康的 key 排到首位，
  不必改任何 provider。
- **429 携带额度原因时被当成瞬时限流。** firecrawl 的免注册额度用完回 429，
  正文写着 `"reason":"credits"` 与 `"retry_after_seconds":66233`——那是花光的
  预算，不是每秒一次的抖动。`classifyQuota` 早先只看 `/429/` 就返回 null，
  而 `retry_after_seconds` 这个权威恢复时间全仓库没人读。现在认这类 JSON
  字段，恢复时间按 `retry_after_seconds` → `Resets in 94h19m9s` → 兜底 TTL
  的精度顺序取。
- **额度码的复合形态被判漏。** 判定「额度类」的正则早先写 `credits?\b`，
  但 JS 正则里 `_` 属于 `\w`，`_` 与字母之间**不构成词边界**，于是
  `"reason":"credits_exhausted"`、`credits_depleted` 这种最常见形状全部漏判；
  连字符形态 `daily-limit` 也漏（`[_-]?` 只允许下划线）。漏判的后果是每次运行
  都重新撞一次墙。现在改成显式后跟断言 `credits(?=["_]|$)`，并接受连字符。
- **瞬时限流码被误判成额度。** 同一个正则里独立成词的 `limit_reached` 会命中
  `rate_limit_reached` / `requests_limit_reached` 这类极常见的限流码，把一秒钟的
  抖动记成 45 分钟冷却——正是这段逻辑声明要避免的反向错误。现在 `limit` 必须
  带 `usage`/`daily`/`monthly`/`plan`/`billing` 这类表示配额的前缀。
- **外部可控的秒数能让冷却记录抛 RangeError。** `"retry_after_seconds":99999999999999`
  会算出 Invalid Date，而 Date 对象永远 truthy，`if (!until)` 拦不住，调用方
  `toISOString()` 抛出并**替换掉原本的引擎失败原因**。现在验证结果日期有效，
  并在记录侧包一层兜底。
- **`claude/.claude-plugin/plugin.json` 的版本号不在盖章表里。** 0.1.1 发版后
  `searchfuse --version` 报 0.1.1，而宿主里显示的仍是 0.1.0。已纳入
  `stampTargets`。

### Changed

- **成功引擎只在确实有冷却记录时才清状态。** `clearEngineCooldown` 无条件读盘
  （写被短路，读不会），融合模式下每个成功引擎触发一次，六个引擎就是每请求
  六次读盘，而绝大多数时候是空操作。

## [0.1.1] - 2026-11-27

这一版只做一件事：**服务定位不再依赖一个会消失的文件**。

### Fixed

- **`runtime.json` 消失后三端全部失联（僵尸态）。** 该文件曾是服务身份的唯一
  凭证，而它在 `close()` 里被删除；进程被信号杀掉或崩溃时 `close` 跑不到，于是
  出现「服务还在听、文件已经没了」的状态。实测 PID 27056 监听 64683（**旧机制
  下的观测值**：那时端口由内核随机分配）而 `runtime.json` 不存在，三端读不到
  端口，全部退回 spawn 慢路径。
- **并发 `serve --ensure` 的进程雪崩。** `serve.port` 默认 0（内核随机挑端口），
  并发的多个实例各绑各的端口、全部成功、全部常驻，谁最后写 `runtime.json` 谁赢，
  其余成为占坑的孤儿。
- **先退出的实例会删掉后退出的那个的文件。** `close()` 原先无条件 `rmSync`，
  服务 A 关闭时把服务 B 写下的 `runtime.json` 一并删掉，B 瞬间变瞎。
- **5xx 错误正文被吞。** dsh 的 `tryServe` 早先「先探 `/healthz` 再返回」，
  服务活着但健康检查恰好不通时被判成「服务不存在」，于是回退 spawn kernel，
  服务端 5xx 正文里逐引擎的尝试轨迹就此消失，用户看到「不可达」而非真实原因。

### Added

- **目录指纹与确定性候选端口。** 指纹是 `sha256(realpath(~/.searchfuse).toLowerCase())`
  的前 8 位，归一化消除尾斜杠、`.` 段与大小写差异。候选端口从
  `42000 + (指纹 % 2000)` 起连续 8 个，同一份状态目录必然得到同一组。
  服务按候选顺序找第一个能绑的，被占则顺延，全部被占才报错。
- **`GET /identity` 端点。** 返回 `{port, pid, fingerprint, version}`，免鉴权、
  不泄露 token。客户端按候选端口逐个探测，**必须比对指纹**才认——只看 `/healthz`
  200 会把恰好占着那个端口的别的程序认成自己的服务，然后把 token 发给它。
- **两级服务定位。** `runtime.json` 降级为缓存：文件在且形状合法就直接用；
  文件不在才走候选探测。三端（CLI / dsh / Claude Code）同一套判定。
- **`hosts sync` 把身份写进 Claude settings。** mod 的沙箱里既没有 `process`
  也没有 `crypto`，算不了指纹，只能拿 CLI 预先算好的 `fingerprint` 与 `ports`。

### Changed

- **`/healthz` 的 body 保持纯文本 `OK`。** 四个现存消费者都只看状态码，
  把 body 换成 JSON 是无谓的破坏性变更；身份校验走独立的 `/identity`。
- **`typecheck` 接上 `omp/tsconfig.json` 与 `claude/tsconfig.json`。**
  此前这两份从来不在 CI 里跑，「四道类型门禁」实际只有两道在跑。

### Tests

- 新增 `src/serveIdentity.test.ts`（6 条）：确定性、归一化、候选范围与连续性。
- 新增 `src/serveIdentity.postcondition.test.ts`（8 条）：用真实 HTTP 服务
  钉住核心承诺——文件删掉后靠指纹找回服务、`ensureServeRunning` 不另起实例、
  陌生服务占着候选端口不会被误认、`/identity` 与目录推导一致、候选被占时顺延。
- 新增 `src/serveIdentity.parity.test.ts`（4 条）：锁住三份拷贝一致。任何一份
  漂移都会造成「服务绑一个端口、客户端去探另一个」，症状与「服务没起来」
  一模一样，是最难查的一类故障。
- 反向验证：破坏指纹校验 → 「陌生服务」那条变红；去掉候选探测层 →
  「不另起实例」那条变红。两条都亲眼看到变红再恢复。

三项实测的端到端结果：

1. **服务绑在候选段内。** 本机指纹 `21fe1ece` → 候选 `42158..42165`，服务实际绑
   42158，`runtime.json` 与 `/identity` 报出的指纹与推导值一致。
2. **文件消失后三端都能找回。** 删掉 `runtime.json` 后：CLI / serveEnsure 在
   42158 认出指纹；dsh 的 `locateServeRuntime` 走候选探测，真实搜到 28 条结果
   （内容 809 字符）；Claude Code 从 settings 里的 `ports` 逐个探测。
3. **并发不雪崩。** 6 个进程同时跑 `serve --ensure`：1 个起服务、5 个报
   「Already running」退出，候选段内只有 1 个 LISTENING。
4. **删掉 runtime.json 后再 ensure 不起第二个。** 这是审查员实证击穿的那条：
   修复前 A 活 42800 → 删文件 → B 起在 42801 → 两个都在听。修复后报
   「Already running on 42158」，监听数始终为 1。

### 审查后补齐（第二轮）

两轮独立审查（代码审查 + 测试守护力）之后补的：

- **`serve --ensure` 接上候选探测**（阻断级）。它是唯一真正起服务的入口，
  早先只信 `runtime.json`，文件一消失就在下一个候选上起第二个实例。判据
  抽成 `findRunningServe`，CLI 与插件侧共用同一个函数。
- **指纹改用 `realpathSync`**。junction 与它指向的目标现在算出同一个指纹。
  Windows 的 8.3 短名（`C:\Users\ADMINI~1`）仍不会被展开——实测确认，
  `os.homedir()` 正常返回长名时碰不到，文档已如实写明这个限制。
- **`syncClaudeSettings` 的早退判据**从「只比 enabled」改成「所有要写的字段
  都比」。升级用户的旧 settings 没有 fingerprint/ports，只看 enabled 会早退，
  新字段永远写不进去。
- **omp 与 claude 的 `runtime.json` 形状检查**补齐 `Number.isInteger` 校验，
  与 `serveEnsure` / `main.ts` 逐条一致。
- **`__APP_VERSION__` 只守卫一次**、`/identity` 与 runtime.json 写入共用。
  早先裸跑时服务能起、`/identity` 能答，但 runtime.json 永远写不出。
- **`parity` 测试改成抽取 dsh 真身函数体求值**。先前从源码抓数字再自己重建，
  常量对得上但归一化/取模/截断任一漂移时全量测试零红——实测把 dsh 的
  `.toLowerCase()` 删掉，838 条一条不红。现在三条反向验证都能变红
  （去掉 toLowerCase → 4 红、取模 2000→2001 → 2 红、截断 8→6 → 3 红）。
- **候选端口遇 `EACCES` 也换下一个**（不只是 `EADDRINUSE`）；`listening`
  改 `once`，避免候选重试时重复写 runtime.json。
- **候选模式下的实例收敛**：启动成功后检查前序候选，有同指纹服务就让位退出。
- **锁等待超时的错误文案**区分「持锁者还在跑」与「持锁者已死」两种真相。
- 删掉 `candidatePorts` 里永不触发的 `<= 65535` 守卫（它让函数可能返回少于
  8 个元素，与契约矛盾）；`serve.ts` 两处「固定端口」过时注释改成候选语义。

<!-- 0.1.0 的完整记录见下 -->


<!-- 0.1.0 的完整记录见下 -->

## [0.1.0] - 2026-11-26

首个正式版本。searchfuse 是一个给模型用的联网搜索插件：把搜索查询变成带来源
的结构化证据，并把这套能力同时以 CLI、技能和 dsh 插件三种形态交付。

### Added

- **融合搜索。** `web_search` 默认并发询问每个可达引擎，用倒数排名融合
  （`score = Σ 1/(60 + 名次)`）合并它们的排序列表，而不是逐个回退。一个被两个
  引擎分别排在第一和第三的页面，得分高于只有一个引擎喜欢的页面。可用
  `aggregate.mode chain` 退回旧的串行行为。
- **结果去重与佐证。** 合并前按规范化 URL 归一：去掉片段标识与追踪参数
  （`utm_*`、`fbclid`、`gclid`、`mc_cid`、`mc_eid`、`ref`、`source`、`spm`），
  剩余参数排序，host 小写，去掉默认端口与非根路径的尾斜杠。`www.` 前缀与路径
  大小写刻意保留，因为合并它们会悄悄丢掉一个真实的第二来源。融合后的条目带
  `score` 与 `foundIn`，读者据此能分辨多源共识与单一引擎的看法。
- **十个搜索与抓取引擎。** 搜索链固定为 Firecrawl、Keenable、AnySearch、
  You.com、SearXNG、Antigravity CLI、Tavily、Exa；抓取链是 Firecrawl、
  Antigravity CLI、`local`；Grok 覆盖 X 语料。前五台免注册或免 key：Firecrawl、
  Keenable、AnySearch、You.com 各有自己的免注册额度，SearXNG 默认用随包实例
  （它自己的七十多个上游引擎经一个适配器进来）。Tavily、Exa 各带免费月度额度，
  Antigravity CLI 靠浏览器登录并合成答案（默认关闭，因为它慢到超出融合预算）。
  AnySearch 可配 `ANYSEARCH_API_KEY` 提升额度；带 key 的请求被 401/403 拒绝时
  自动降级匿名档重试一次，并在 `warnings` 里注明。它的结果带相关性过滤：与查询
  无共享词汇的整批判空，让融合有机会换下一个引擎。
- **能力矩阵。** 每个引擎用两个正交开关自由组合：`expose.aggregate` 决定它是否
  进入融合答案，`expose.tool` 决定它是否另成一个可按名调用的独立工具，两者可
  同时开启。`toolName` 覆盖独立工具的名字。
- **每引擎独立代理。** `engines.<name>.proxy` 三态：留空跟随本机代理环境变量，
  `direct`/`none` 表示仅此引擎绕过系统代理，完整 URL 表示仅此引擎走它。既不是
  关键字也不是 http(s) URL 的值会被拒绝而不是忽略——笔误时回落到环境变量，会把
  流量送进用户正想避开的那个代理。
- **内建 MCP 客户端。** 写在 `mcp` 下的 Streamable HTTP 服务端变成普通工具，
  命名与宿主自己的 MCP 客户端一致（`mcp__<server>__<tool>`）。握手并发的，
  一个服务端连不上只损失它自己的工具，并在 30 秒后自动重试一次。握手与工具调用
  使用各自独立的超时上限。
- **配额冷却。** 额度耗尽的引擎自动退到链尾并记下恢复时间，月度额度（Tavily 的
  432/433）按二十四小时算，其余按四十五分钟算。冷却中的引擎不参与融合，并在
  `uncertainty` 里写明"未参与"而非"失败"。
- **`searchfuse doctor`。** 不花额度、不发网络请求地诊断本机配置：Node 版本、
  引擎选择与其来源、配置文件权限、每个角色的候选引擎及其就绪原因、融合与 MCP
  两节的配置事实，缺什么附一条可直接复制的修复命令。
- **dsh 设置卡片。** 网页端没有终端，所以卡片提供首选引擎、密钥与端点、引擎
  开关、曝光矩阵与每引擎代理。密钥永远不下发到浏览器，只报告"有没有存过"。
- **单引擎多密钥轮换。** 一个引擎可配逗号分隔的多个 key，鉴权、限流或配额失败
  时按顺序轮换，再把工作交给下一个引擎。

### Changed

- **Antigravity CLI 默认不激活。** 它靠模型合成并引用答案，动辄一分钟以上，
  超过任何有用的融合预算，留在链里也只能被跳过。它仍出现在设置卡片上，一键即可
  打开，`doctor` 也照常报告它是否可用。想要它就写
  `engines.antigravity-cli.enabled: true`。
- **代理遵循 `no_proxy`。** 引擎 API 调用与单页抓取走同一套代理规则，不再出现
  "抓网页能通、搜索全失败"的分裂状态。失败的调用会点名原因（`ECONNREFUSED`、
  `EAI_AGAIN`），而不是一句光秃秃的 `fetch failed`。
- **权限收紧。** 配置文件以 `0600` 写入，目录以 `0700` 创建，采用同目录临时
  文件加原子重命名，避免写到一半的 JSON 变成下一次启动的故障源。

### Removed

- **Hacker News 与 Stack Overflow 适配器。** 它们返回的内容对通用检索的价值低于
  维护成本，把名次让给语义更匹配的来源。
- **Playwright 抓取路径。** 页面抓取只保留 Firecrawl 云端、Antigravity CLI 与
  内置直连三种，少一个需要额外安装的运行时依赖。

### Fixed

- **融合不再把无链接条目合并成一条。** 五个 HTTP 引擎都用 `url: r.url ?? ''`
  构造条目，上游漏一个链接就会送来空串。空串经规范化后仍是空串，于是所有无链接
  条目共用同一个键：一批互不相干的结果被合并成一条、`foundIn` 声称多个引擎都投了
  它、虚高的分数还把它顶到第一位。现在空 URL 使用由引擎名与列表内序号组成的合成
  键，各自独立保留。
- **超时不再被报成"被取消"。** 原先只用一份信号判定归因，而调用方手里没有取消
  信号，只能把自己的超时信号传进来，于是每次预算耗尽都写成"the run was
  cancelled"，用户会以为是自己点了停止。现在以"预算先到即超时、外部先到即取消"
  两份精确信息区分。
- **关掉的引擎不会以工具身份复活。** `enabled: false` 是彻底的总开关，不只是
  "不参与融合"。
- **切换配置不再吞掉 `aggregate` 与 `mcp` 段。** 配置读取是一次白名单式重建，
  新增的顶层段必须在其中被搬运过去，否则每次 `config set` 都会把它们抹掉，而且
  不会报错——只会让工具在下次加载时安静地消失。
- **`__proto__` 不会伪装成引擎设置。** 引擎映射使用 null 原型对象，因为手工编辑
  的 `engines["__proto__"] = {...}` 在普通对象字面量上会设置原型而不是定义属性，
  于是该条目在枚举与序列化里隐形，却仍能被点号访问看到。
- **Windows 上退出时不再崩溃。** 已经打印完结果的搜索会设置退出码并让 Node 自行
  收尾，而不是立刻结束进程——后者可能拆掉一个仍在关闭中的网络连接，让检查退出码
  的调用方丢掉一份好结果。

### Security

- **SSRF 防护与 DNS 重绑定闭合。** 安全检查解析一次主机名后，连接会钉在它验证过
  的那个 IP 上，Host 头与 TLS SNI 仍保留原主机名；每个重定向跳转都重新校验并重新
  钉住，堵住"检查后 DNS 答案变化"的时间窗。
- **私有与保留地址默认拦截。** `allowPrivateNetwork` 打开后才放行，且它从不授权
  Firecrawl 云端披露——URL 中直写的私有目标在任何配置下都不会发往云端。
- **工具可执行文件不经 shell 启动。** 子进程引擎一律 `spawn(bin, args)` 且不带
  shell，避免把参数拼进命令行。图形宿主下子进程窗口被隐藏，并有契约测试扫描发布
  源码，防止以后新加的 provider 悄悄把黑窗口闪回来。
- **密钥从不进入模型可读的输出。** `config show`、`doctor` 与卡片一律打码，只报告
  密钥来自环境变量还是配置文件。

### Compatibility

- **cordis 4.2 兼容**：`engines.dsh` 补上 `<0.3.0-0` 上界（DSH 0.2.3 系列
  随包带入 cordis 4.2.0-alpha.1 与 schemastery 3.20.0-alpha.1，实测引擎闸门
  与 bundle 组合均无回归）。
- **工具链在发版前全部升到最新**：TypeScript 5.9 → 7.0、Vite 6.4 → 8.3、
  Vitest 3.2 → 5.1、Biome 2.5 → 2.6、commander 13 → 15、undici 7.30 → 8.13、
  `@searxng-js/searxng` 0.1.2 → 0.1.3，CI 与 `packageManager` 一并钉在
  pnpm 12.23。两处必须跟着改：TypeScript 7 要求 `tsconfig.dsh.json` 显式写
  `rootDir`（否则退出码 2、`dsh/index.js` 不生成，包装不上）；undici 8 对
  `http://` 目标改用标准代理转发而非 CONNECT 隧道，测试里的假代理两条路都要接。

[Unreleased]: https://github.com/Wenaixi/searchfuse/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/Wenaixi/searchfuse/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/Wenaixi/searchfuse/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/Wenaixi/searchfuse/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/Wenaixi/searchfuse/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Wenaixi/searchfuse/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Wenaixi/searchfuse/compare/v0.2.3...v0.3.0
[0.2.3]: https://github.com/Wenaixi/searchfuse/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/Wenaixi/searchfuse/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/Wenaixi/searchfuse/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/Wenaixi/searchfuse/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/Wenaixi/searchfuse/releases/tag/v0.1.2
[0.1.1]: https://github.com/Wenaixi/searchfuse/releases/tag/v0.1.1
[0.1.0]: https://github.com/Wenaixi/searchfuse/releases/tag/v0.1.0
