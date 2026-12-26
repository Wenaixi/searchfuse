# searchfuse 引擎架构重构与 SearXNG 移除 实施计划

> **历史方案快照（2026-12-13）**：本文中的 DSH 兼容区间与依赖版本记录的是当时状态，已过时；现行支持范围以根目录 `package.json` 的 `engines.dsh` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development 逐任务实现。步骤用 `- [ ]` 勾选追踪。

**Goal:** 把 searchfuse 的引擎接入改造成「声明式定义 + 统一骨架」，新增引擎只写一份短声明；把所有引擎的多密钥轮询下沉到共享层；把 MCP 搜索服务器封装成与内置引擎同形的 provider；并彻底移除 SearXNG。

**Architecture:** 引入 `HttpEngineSpec` 声明式形状（端点、鉴权头、请求体、响应映射、错误分类），由 `createHttpEngine(spec)` 生成符合既有 `SearchEngine` 接口的对象。多密钥轮询由 `withKeyRotation` 统一提供，不再依赖各 provider 自觉抛 `ApiKeyFailureError`。MCP 搜索服务器由 `createMcpEngine(spec)` 生成。SearXNG 从注册表、配置 schema、设置卡片、依赖中全部删除。

**Tech Stack:** TypeScript、Node 24+、vitest、`@deepseek-ai/dsh` 0.3.0-alpha.1、`@modelcontextprotocol/sdk`（MCP，如需）。

**Spec:** 本文件（用户口头需求已转写为下列约束与任务）。

## Global Constraints

- `engines.dsh` 保持 `>=0.2.2-rc.1 <0.3.0`，不得改动。
- 不改动 `src/aggregate/`（并发与 RRF 融合已验证正确，本次不碰）。
- 新增/修改的 provider 必须保留现有输出形状：`{ summary, items[{title,url,snippet,source,published_at?}], uncertainty[], warnings?[] }`。
- 所有错误消息在进入输出前必须经 `redactSecrets` 脱敏。
- 每个 provider 必须可失败检验：把实现改回旧行为，对应测试必须变红。
- 不引入新的运行时依赖（MCP 若已有 SDK 则复用，否则用内置 fetch 打 Streamable HTTP）。
- 测试命令：`npm test`（vitest），类型检查 `pnpm typecheck`，构建 `npm run build`。

## Review Focus

- **空密钥与多密钥边界**：`apiKey: ''`、`apiKey: 'k1,,k2'`、单 key、五 key 时轮询行为必须一致，不能把空串当成有效 key。
- **配额型错误必须轮换而不是整引擎放弃**：402/429/credits 关键词命中时要换下一把 key，401/403 只在全部 key 失败后才放弃引擎。
- **声明式规格不可承载引擎专属怪癖**：若某引擎需要签名、分批、特殊头，规格必须支持 escape hatch，否则会写出「伪声明」。
- **MCP 服务器不可用时不得拖垮搜索**：连接失败要变成该引擎的一次失败，而不是异常穿透。
- **SearXNG 删除后不留悬空引用**：配置里残留 `searxng` 键时，`config set` 不得报错，要静默忽略或警告。

---

## 任务分解

### Task 1: 声明式 HTTP 引擎骨架

**Files:**
- Create: `src/providers/http-engine.ts`
- Create: `src/providers/http-engine.test.ts`

**Interfaces:**
- Produces:
  - `interface HttpEngineSpec { name: string; requirement: string; base: string; path: string; method: 'GET'|'POST'; envKey?: string; auth: (key: string) => Record<string,string>; body: (req) => unknown; mapResponse: (data: unknown, req) => string | ProviderItem[]; classify: (status: number, detail: string) => 'quota'|'auth'|'transient'|'hard' }`
  - `function createHttpEngine(spec: HttpEngineSpec): SearchEngine`

- [ ] **Step 1: 写失败测试** `src/providers/http-engine.test.ts`
  断言 `createHttpEngine` 返回的对象含 `name/roles/isAvailable/execute`；`execute` 在 401 时抛 `ApiKeyFailureError`；在 200 时返回含 `items` 的结果。
- [ ] **Step 2: 运行测试确认失败**：`npx vitest run src/providers/http-engine.test.ts`，预期 `createHttpEngine is not a function`。
- [ ] **Step 3: 实现** `src/providers/http-engine.ts`，复用 `requestText`/`timeoutOrCancel`/`redactSecrets`/`resolveEndpoint`/`resolveExplicitProxy`，内部统一调用 `classify` 决定抛哪种错误。
- [ ] **Step 4: 运行测试确认通过**。
- [ ] **Step 5: Commit**：`feat(providers): 声明式 HTTP 引擎骨架`。

### Task 2: 迁移 exa / tavily 到声明式骨架

**Files:**
- Modify: `src/providers/exa.ts`、`src/providers/tavily.ts`
- Test: 复用既有 `src/providers/*.test.ts`，全绿即等价

- [ ] **Step 1: 用 `createHttpEngine` 重写两文件**，保留原有错误消息文案（测试断言依赖它）。
- [ ] **Step 2: 运行** `npx vitest run src/providers/`，必须全绿。
- [ ] **Step 3: 可失败检验**：把 `classify` 的 402 分支改成返回 `hard`，确认配额测试变红后恢复。
- [ ] **Step 4: Commit**。

### Task 3: 统一多密钥轮询

**Files:**
- Create: `src/util/keyRotation.ts`、`src/util/keyRotation.test.ts`
- Modify: `src/search.ts`（把 `keyRuns` 构造与循环替换为共享函数）

**Interfaces:**
- Produces: `function keyRunsFor(apiKeys: string[], cooling: (i:number)=>boolean, hasKeys: boolean): KeyRun[]`

- [ ] **Step 1: 写测试** 覆盖：无 key（`[{apiKey:undefined}]`）、单 key、多 key、部分 key 冷却时冷却的排到后面。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现**并把 `search.ts:561-579` 改为调用它。
- [ ] **Step 4: 全量** `npm test` 必须全绿（此改动触及编排层）。
- [ ] **Step 5: Commit**。

### Task 4: youcom / antigravity 补齐配额识别

**Files:** Modify `src/providers/youcom.ts`、`src/providers/antigravity.ts`

- [ ] **Step 1: 写测试** 断言 402/429 抛 `ApiKeyFailureError`。
- [ ] **Step 2: 确认失败**（当前抛裸 `Error`）。
- [ ] **Step 3: 实现**：用 `isQuotaFailureMessage` + 状态码分类。
- [ ] **Step 4: 通过 + Commit**。

### Task 5: MCP 搜索引擎

**Files:**
- Create: `src/providers/mcp-engine.ts`、`src/providers/mcp-engine.test.ts`

**Interfaces:**
- Produces: `interface McpEngineSpec { name: string; url: string; tool: string; headers?: (key:string)=>Record<string,string>; mapResponse: (data:unknown)=>ProviderItem[] }`
- `function createMcpEngine(spec: McpEngineSpec): SearchEngine` —— 走 JSON-RPC `tools/call`，连接失败转成引擎失败。

- [ ] **Step 1: 写测试** 用本地桩 HTTP 服务模拟 MCP 响应，断言返回 items；模拟 500 断言抛错而非穿透。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 通过 + Commit**。

### Task 6: 深度移除 SearXNG

**Files:**
- Delete: `src/providers/searxng.ts`、`src/providers/searxngServer.ts`、`src/providers/searxngSettings.ts` 及三个对应测试
- Modify: `src/providers/index.ts`（注册表与偏好链删 `searxng`）、`src/config.ts`（删 `SearxngConfig`）、`src/config-schema.ts`、`src/search.ts`、`src/serve.ts`、`src/main.ts`、`src/doctor.ts`、`dsh/index.ts`、`dsh/client.ts`、`package.json`（删 `@searxng-js/*`）

- [ ] **Step 1: 先删注册与配置引用**，运行 `npm test` 看红在哪，逐条清理。
- [ ] **Step 2: 删除 UI 层**（`dsh/client.ts` 中 searxng 设置块）。
- [ ] **Step 3: 删依赖**并 `pnpm install`。
- [ ] **Step 4: 全量门禁** `pnpm typecheck && npm test && npm run build` 全绿。
- [ ] **Step 5: 残留检查**：`grep -ri searxng src/ dsh/ package.json` 必须为零（历史 CHANGELOG 除外）。
- [ ] **Step 6: Commit**。

### Task 7: 文档与验收

- [ ] 更新 `CHANGELOG.md`、`CLAUDE.md`、`docs/compatibility.md`
- [ ] 在隔离实例里跑一次真实搜索，确认剩余引擎可用
- [ ] 报告新增引擎只需写一份 spec 的实际步骤（开发者视角）
