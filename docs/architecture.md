# 架构总览

这是给贡献者的地图：一个 npm 包，同时接三种宿主，核心是一套共享的搜索/抓页编排。
细节以代码与各自的专题文档为准，本文只回答「东西在哪、谁负责什么」。

## 目录

| 路径 | 内容 |
| :-- | :-- |
| `src/` | TypeScript 核心与测试（测试与模块同目录，`*.test.ts`） |
| `dsh/` | DSH 插件入口：`index.ts`（注册工具/provider/设置路由）与 `client.ts`（设置卡片），由 tsc 编译成 `dsh/*.js` |
| `omp/` | omp 扩展模板 `extension.ts`，由 `hosts sync` 渲染安装到 omp 的 extensions 目录 |
| `claude/` | Claude Code 的 mod（hooks 机制），有自己的 `tsconfig.json` |
| `scripts/` | 发版、盖章、徽章、changelog 等工具及其测试 |
| `docs/` | 专题文档（见文末） |

## 运行形态

- **CLI**：`src/main.ts` → `dist/main.js`（commander）。
- **子进程内核**：`src/kernel.ts` → `dist/kernel.js`，Claude Code 与 omp 扩展 spawn 它；
  dsh 插件搜索走本地 HTTP 服务 + `serve --ensure` 唤醒，没有一次性 kernel spawn 的第三级。
- **本地服务**：`src/serve.ts` 起一个 HTTP 服务，把端口与 token 写进
  `~/.searchfuse/runtime.json`；`src/serveLink.ts` 是三宿主共享的
  「定位服务 → 唤醒 → 重试」链路，各家只提供传输 adapter。
- **DSH 插件**：`dsh/index.ts` 在运行期加载 `dist/` 的产物（它不能 import
  `src/`），注册搜索/抓页 provider（id `modsearch` / `searchfuse`，`web_search` 由宿主经
  provider 调用；抓页由宿主 `web_fetch` 承接）、独立引擎/MCP 工具与 `/searchfuse/config` 路由。

## 核心模块

| 模块 | 职责 |
| :-- | :-- |
| `src/providers/` | 各引擎。HTTP 引擎由 `http-engine.ts` 的 `createHttpEngine(spec)` 统一造出；`mcp-engine.ts` 的 `createMcpEngine(spec)` 当前无生产调用方（仅导出与测试）；`index.ts` 是 `ENGINES` 总表 |
| `src/router.ts` | 按 role（`search` / `fetch`）和 `ROLE_PREFERENCE` 排出候选链 |
| `src/search.ts` | 搜索编排：默认 chain 串行回退，`rrf` 时并发融合（`src/aggregate/`）；多密钥轮询与冷却在 `src/util/keyRotation.ts`、`src/cooldown.ts` |
| `src/fetchChain.ts` | 抓页链，与搜索链同构；目标判据统一在 `src/fetchTarget.ts`（主机名归一化、DNS 预检 fail-closed），连接层钉定与逐跳重定向校验在 `src/providers/native-fetch.ts` |
| `src/config.ts` | `~/.searchfuse/config.json` 的读写、迁移与写入回读校验；`config-schema.ts` 的键清单供 `migrateLegacyConfig` 补搬已知键与 `isKnownTopLevelKey` 使用，未知顶层键由 `migrateLegacyConfig` 内联保留（排除已消费旧段）；`configView.ts` 是卡片用的迁移投影 |
| `src/hosts.ts` | 检测/同步 omp 与 Claude Code 的安装状态；写入前备份（POSIX 0600）并在 rename 后回读校验 |
| `src/mcp/` | MCP 客户端：registry、协议、健康检查 |

## 构建与测试

- `pnpm build` = `vite build`（`dist/`，entry 表在 `vite.config.ts`）
  + `tsc -p tsconfig.dsh.json --outDir dsh`（产出 `dsh/*.js`）
  + `node scripts/write-build-stamp.mjs`（写 `dist/.build-stamp.json`）。
- 四份 tsconfig 都要零错误：根 `tsconfig.json`、`tsconfig.dsh.json`、
  `omp/tsconfig.json`、`claude/tsconfig.json`（`pnpm typecheck` 全跑）。
- 部分测试套件读的是 gitignore 的构建产物（`dist/kernel.js`、`dsh/index.js`、
  `dsh/client.js`），所以 `pnpm test` 会先 build。`pnpm test:unit` 会先校验
  构建戳：源码改动后没 `pnpm build` 就直接失败，不会在旧产物上跑出假绿。
  改过源码后先 `pnpm build` 再 `pnpm test:unit`。
- 本地门禁通过只代表隔离环境内的自动检查通过，不代表真实公网 DNS/TLS 或重绑定、
  环境代理与 fake-IP、真实浏览器/HMR、真实 MCP、真实 webserver/Connection 或
  GitHub Actions 托管 Runner 已经实跑；验收命令见 `CONTRIBUTING.md`，已知边界见
  `docs/native-fetch-reference.md`、`SECURITY.md` 与 `CHANGELOG.md`。

## 延伸阅读

- `docs/adding-an-engine.md`：接一个新搜索引擎要改哪些地方。
- `docs/native-fetch-reference.md`：复刻宿主原生抓取的行为清单。
- `docs/superpowers/specs/`、`docs/superpowers/plans/`：历次设计规格与实施计划。
- `skills/searchfuse/references/`：CLI、配置与输出契约（随包发布）。
