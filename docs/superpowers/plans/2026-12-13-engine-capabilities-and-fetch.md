# 引擎能力模型与抓页恢复 实施计划

> **历史方案快照（2026-12-13）**：本文中的 DSH 兼容区间与依赖版本记录的是当时状态，已过时；现行支持范围以根目录 `package.json` 的 `engines.dsh` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: 用 superpowers:subagent-driven-development 逐任务实现。步骤用 `- [ ]` 勾选追踪。

**Goal:** 默认串行（保留 rrf 可选）、引擎可声明并单独开关「抓页」能力、恢复抓页链路、复刻宿主本地抓取并默认替代 DSH 原生 `web_fetch`。

**Architecture:** `SearchEngine` 增加可选 `fetch` 与 `fetchRequirement`，`Role` 扩成 `'search' | 'fetch'`。抓页走与搜索相同的 chain 语义（一次一个引擎、第一个成功即停）。新增 `native-fetch` 引擎内联复刻宿主 `dsh-web-fetch-http` 的行为，再由适配层包装成宿主 `WebFetchProvider` 注册进 `ctx.web`，profile patch 把 `fetchProvider` 指向它。

**Tech Stack:** TypeScript、Node 24+、vitest、DSH 0.3.0-alpha.1、`ctx.web.registerFetchProvider`。

**Spec:** `docs/superpowers/specs/2026-12-13-engine-capabilities-and-fetch-design.md`（本计划实现它，两者一起读）

## Global Constraints

- `engines.dsh` 保持 `>=0.2.2-rc.1 <0.3.0`，不得改动。
- **`rrf` 与 `src/aggregate/` 全部保留**，本计划只改默认值，不删融合能力。
- 复刻抓取必须遵守宿主语义：**非 2xx 是结果不是错误**，`WebError` 只用于「无法安全获取」。
- `available()` 只做本地检查，禁止网络请求（宿主契约明确要求）。
- 所有错误消息进入输出前必须经 `redactSecrets`。
- 每个任务都要可失败检验：把实现改回旧行为，对应用例必须变红。
- 门禁：`npm test`、`pnpm typecheck`（四套）、`npm run build`。

## Review Focus

- **默认值两处分叉**：`aggregateMode()` 的代码默认值与 schema 默认值必须同时是 `chain`，否则界面显示与实际行为不一致（本仓复发缺陷）。
- **私有网段不发给云端引擎**：`allowPrivateNetwork` 关闭时，firecrawl/keenable 必须跳过并落 `native`，不能把内网 URL 发出去。
- **抓页链失败归因**：每个引擎的失败要原样进 `attempts`，最终错误里列出，不能只报「全部失败」。
- **`native` 与宿主原生的歧义**：未配 `fetchProvider` 时两个都可用会 `WEB_PROVIDER_AMBIGUOUS`，profile patch 必须显式指向。
- **旧配置里的 `engine: local`**：`local` 已不存在，残留值要映射成 `native` 并记日志，否则静默失效。

---

## 任务分解

### Task 1: 聚合默认改 chain（保留 rrf）

**Files:**
- Modify: `src/config.ts`
- Test: `src/aggregate-config.test.ts`、`src/config.test.ts`

**Interfaces:**
- Produces: `aggregateMode(config)` 在 `config.aggregate?.mode` 未写时返回 `'chain'`

- [ ] **Step 1: 写失败测试**（在 `src/aggregate-config.test.ts`）
```ts
test('未配置 aggregate.mode 时默认串行', () => {
  assert.equal(aggregateMode({}), 'chain');
  assert.equal(aggregateMode({ aggregate: {} }), 'chain');
});
test('显式 rrf 仍然生效', () => {
  assert.equal(aggregateMode({ aggregate: { mode: 'rrf' } }), 'rrf');
});
```
- [ ] **Step 2: 跑测试确认失败**：`./node_modules/.bin/vitest run src/aggregate-config.test.ts`，预期第一条断言得到 `'rrf'`。
- [ ] **Step 3: 改** `src/config.ts` 的 `aggregateMode()`：`return 'rrf'` 改成 `return 'chain'`。同步检查 schema 里 `mode` 的默认值（若有默认值声明，一并改成 `chain`）。
- [ ] **Step 4: 跑测试确认通过**，再跑 `npm test` 全量（本次会红若干断言 rrf 为默认的旧用例，逐个改成 `chain`；**不允许**改 `rrf` 显式生效的用例）。
- [ ] **Step 5: Commit**：`feat(config): 聚合默认改为 chain，rrf 保留为可选`

### Task 2: 引擎能力模型（roles 扩到 fetch）

**Files:**
- Modify: `src/providers/index.ts`、`src/config.ts`
- Test: `src/providers/index.test.ts`（新建）

**Interfaces:**
- Produces:
```ts
export type Role = 'search' | 'fetch';
export interface EngineFetchOptions { signal?: AbortSignal; timeoutMs?: number; allowPrivateNetwork?: boolean; settings: EngineSettings }
export interface EngineFetchOutput {
  url: string; statusCode: number; kind: 'html' | 'text';
  content: string; truncated: boolean;
}
export interface SearchEngine {
  // ...既有字段不变
  fetchRequirement?: string;
  fetch?: (url: string, options: EngineFetchOptions) => Promise<EngineFetchOutput>;
}
```

- [ ] **Step 1: 写测试**：断言 `firecrawl`、`keenable` 的 `roles` 含 `'fetch'` 且 `fetch` 是函数；`exa`、`tavily`、`anysearch`、`youcom` 的 `roles` 只有 `'search'` 且无 `fetch`。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现类型与 `enginesForRole('fetch')`**；`ROLES` 常量加 `'fetch'`。
- [ ] **Step 4: 通过 + Commit**：`feat(providers): 引擎能力模型支持 fetch 角色`

### Task 3: 复刻宿主的本地抓取引擎 native

**Files:**
- Create: `src/providers/native-fetch.ts`、`src/providers/native-fetch.test.ts`
- Modify: `src/providers/index.ts`（注册表加 `native`，偏好链不参与搜索）

**Interfaces:**
- Consumes: Task 2 的 `EngineFetchOutput` / `EngineFetchOptions`
- Produces: `export const nativeFetchProvider: SearchEngine`（`name: 'native'`、`roles: ['fetch']`）

实现要点（照 `dsh-web-fetch-http/lib/index.js` 的行为复刻，不要 import 它——它不导出内部类）：
- URL 校验：长度上限 2048，只允许 http/https
- 重定向跟随（有上限），返回最终 URL
- 响应字节上限，超限时 `truncated: true`
- `content-type` 分类：`text/html` → `kind: 'html'`，其余文本 → `'text'`
- charset 解析（`content-type` 的 charset 优先，其次 utf-8）
- **非 2xx 作为结果返回**，不抛错
- `allowPrivateNetwork` 关闭时拒绝私有网段（复用既有 SSRF 判定）

- [ ] **Step 1: 写测试**（本地桩 HTTP 服务）覆盖：200 html、200 text、404 作为结果、字节超限 truncated、私有网段被拒、重定向跟随。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现**。
- [ ] **Step 4: 通过 + Commit**：`feat(providers): 复刻宿主本地抓取为 native 引擎`

### Task 4: firecrawl / keenable 补抓页能力

**Files:**
- Modify: `src/providers/firecrawl.ts`、`src/providers/keenable.ts`
- Test: 各自 `.test.ts` 补 fetch 用例

- [ ] **Step 1: 写测试**：两引擎的 `fetch` 在 200 时返回 `kind`/`content`；402/429 抛 `ApiKeyFailureError`；私有网段不发请求直接跳过。
- [ ] **Step 2: 确认失败**（当前无 `fetch`）。
- [ ] **Step 3: 用既有 spec 骨架补 `fetch` 实现**（云端抓取走各自的抓页端点）。
- [ ] **Step 4: 通过 + Commit**：`feat(providers): firecrawl/keenable 支持抓页`

### Task 5: 抓页链（chain 语义）

**Files:**
- Create: `src/fetchChain.ts`、`src/fetchChain.test.ts`
- Modify: `src/config.ts`（加 `fetchEngines` 顺序字段）、`src/main.ts`（CLI 暴露）

**Interfaces:**
- Produces: `export async function runFetchChain(config, env, url, options): Promise<{ output: EngineFetchOutput; attempts: Array<{engine:string; ok:boolean; error?:string}> }>`

- [ ] **Step 1: 写测试**：第一个引擎成功即停（不试第二个）；第一个失败、第二个成功时 `attempts` 两条且结果来自第二个；全部失败时抛出聚合错误并列出每条的失败原因。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现**：按 `fetchEngines` 顺序（默认 `['firecrawl','keenable','native']`）遍历，复用 `keyRunsFor` 的多密钥轮询。
- [ ] **Step 4: 通过 + Commit**：`feat: 抓页链按引擎顺序回退`

### Task 6: 包装成宿主 WebFetchProvider 并默认替代

**Files:**
- Create: `src/providers/web-fetch-provider.ts`、`src/providers/web-fetch-provider.test.ts`
- Modify: `dsh/index.ts`（注册进 `ctx.web`）、`cordis.patch.yml`（`fetchProvider` 指向）

**Interfaces:**
- Produces: `export function toWebFetchProvider(runChain): WebFetchProvider`，`id: 'searchfuse'`

- [ ] **Step 1: 写测试**：`toWebFetchProvider` 返回对象含 `id/title/available/fetch`；`available()` 不发网络请求（用 spy 断言 fetch 未被调用）；`fetch()` 把链结果映射成 `{url,statusCode,body,truncated}`。
- [ ] **Step 2: 确认失败**。
- [ ] **Step 3: 实现**并在 `dsh/index.ts` 用 `ctx.effect(() => web.registerFetchProvider(...))` 注册（disposer 交 `ctx.effect` 持有）。
- [ ] **Step 4: `cordis.patch.yml` 把 `fetchProvider` 改成 `searchfuse`**，确认不与宿主原生冲突。
- [ ] **Step 5: 通过 + Commit**：`feat(dsh): 注册 searchfuse 为 web_fetch provider 并设为默认`

### Task 7: 配置迁移与文档

- [ ] **Step 1**: `migrateLegacyConfig` 里把 `engine: local` / `fetchEngine: local` 映射成 `native`，并往迁移日志写一条。
- [ ] **Step 2**: 更新 `CHANGELOG.md`（写明默认从 rrf 改 chain 是**行为变更**）、`CLAUDE.md`、`docs/adding-an-engine.md`（加 fetch 能力怎么声明）。
- [ ] **Step 3**: 在隔离实例启动一次，验证 `web_fetch` 真的走 searchfuse 而不是宿主原生（用一次真实 URL 抓取）。
- [ ] **Step 4: Commit**。
