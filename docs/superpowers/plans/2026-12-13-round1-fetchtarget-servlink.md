# 第一轮架构深化：SSRF 判据合一 · 宿主服务定位合一

> **历史方案快照（2026-12-13）**：本文中的 DSH 兼容区间与依赖版本记录的是当时状态，已过时；现行支持范围以根目录 `package.json` 的 `engines.dsh` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development 逐任务实现。步骤用 `- [ ]` 勾选。

**Goal:** 把「抓取目标是否合法」和「服务在哪、怎么唤醒」两件事各自收成一个深 module，消除已漂移的两份实现。

**Architecture:** 两处都遵循同一手法——把重复的**判据**上收为一个 module，把真正的差异（云端 vs 本地抓取、三家宿主的传输方式）降级为 adapter。两个 module 分别为 `fetchTarget` 与 `serveLink`，都在 `src/` 下，宿主与 provider 通过薄适配调用。

**Tech Stack:** TypeScript、Node 24+、vitest、4 套独立 tsconfig（src / dsh / omp / claude）。

**Spec:** `artifacts/arch-round1/evidence.md`（第一轮证据台账与裁定）

## Global Constraints

- `engines.dsh` 保持 `>=0.2.2-rc.1 <=0.3.0-rc.1`，不得改动。
- 只改 searchfuse 仓内代码；绝不触碰任何正在服务的主实例（桌面版 7367 禁动）。
- 三份 `SEARCH_TIMEOUT_MS = 240_000` 合并后必须仍是 `240_000`（这是已实测的生产值）。
- `claude/` 侧的 `RunKernel` 三级兜底**必须保留**（沙箱无 `process`），但降级为 adapter 差异而非策略分裂。
- 每任务必须有可失败检验：把实现改回旧行为，对应测试必须变红。
- 每任务结束：`npm test` 全绿、`tsc` 四套全过。

## Review Focus

- **凭据拒绝不能只在云端成立**：URL 内嵌 `user:pass@` 必须对云端与本地**同时**拒绝；现在只有云端拒。
- **私有网段表必须唯一**：`240.0.0.0/4` 现在只在云端表里有；合并后两份判据结果必须一致。
- **取消信号不能被 adapter 吞掉**：三家宿主的传输方式不同，`AbortSignal` 传递必须一致。
- **`available()` 不许发网络请求**：`serveLink` 的定位部分若要探测健康，必须受调用方控制。
- **`uncertainty`/`attempts` 字段语义互换**：本轮不动它，但 `serveLink` 不得加剧这种不一致（不读这两个字段）。

---

## Task 1: 抓取目标判据合一

**Files:**
- Create: `src/fetchTarget.ts`、`src/fetchTarget.test.ts`
- Modify: `src/providers/cloud-fetch-guard.ts`（改为薄适配）、`src/providers/native-fetch.ts:30-156`（删平行实现，改调用）
- Test: `src/fetchTarget.test.ts`（新建）、既有 `native-fetch.test.ts` 与两云端 provider 测试须保持绿

**Interfaces:**
- Produces:
  ```ts
  export type RequesterKind = 'cloud' | 'local';
  export interface TargetPolicy {
    requester: RequesterKind;
    allowPrivateNetwork: boolean;
  }
  /** 校验并归一化一个抓取目标；不合法时抛出。 */
  export function assertFetchTarget(input: string, policy: TargetPolicy): URL;
  /** 只判定不告惩，供测试与预检用。 */
  export function isFetchTargetAllowed(input: string, policy: TargetPolicy): boolean;
  /** 主机名是否属于私网/保留段（合并唯一表）。 */
  export function isPrivateHostname(hostname: string): boolean;
  ```

- [ ] **Step 1: 写失败测试**（`src/fetchTarget.test.ts`）
  ```ts
  // 凭据拒绝：云端与本地都必须拒——这是当前 native 缺的一条
  test('两种 requester 都拒绝 URL 内嵌凭据', () => {
    for (const requester of ['cloud', 'local'] as const) {
      expect(() => assertFetchTarget('https://u:p@example.com/', { requester, allowPrivateNetwork: false }))
        .toThrow(/credentials|凭据/i);
    }
  });
  // 网段表唯一：240.0.0.0/4 原本只在云端表里有
  test('两份 requester 对 240/4 判定一致', () => {
    expect(isPrivateHostname('240.1.2.3')).toBe(true);
  });
  // 协议白名单
  test('拒绝非 http/https', () => {
    expect(() => assertFetchTarget('file:///etc/passwd', { requester: 'local', allowPrivateNetwork: true })).toThrow();
  });
  // allowPrivateNetwork 放行
  test('放行开关打开时私有地址不抛', () => {
    expect(() => assertFetchTarget('http://192.168.1.1/', { requester: 'local', allowPrivateNetwork: true })).not.toThrow();
  });
  ```
- [ ] **Step 2: 跑测试确认失败**：`./node_modules/.bin/vitest run src/fetchTarget.test.ts` → `Cannot find module './fetchTarget'`
- [ ] **Step 3: 实现 `src/fetchTarget.ts`**：合并两份表的**并集**（云端表 + native 的 BlockList 前缀），补上凭据拒绝（对两种 requester 都生效），`requester` 只影响「是否做 DNS 预检」这一条差异。
- [ ] **Step 4: 跑测试确认通过**
- [ ] **Step 5: 改两个消费者**
  - `cloud-fetch-guard.ts`：内部改为 `assertFetchTarget(url, { requester:'cloud', allowPrivateNetwork })`，保留它原有的导出名以免调用面断裂
  - `native-fetch.ts`：删掉 `BLOCKED_HOSTNAMES`/`buildPrivateRanges`/本地 `isPrivateAddress`/本地 `normalizeFetchUrl`/本地 `assertTargetAllowed`，改调 `assertFetchTarget(url, { requester:'local', allowPrivateNetwork })`；只保留 `followAndRead`/流式读取/解码/同源重定向
- [ ] **Step 6: 全量回归**：`npm test` 全绿（既有 `native-fetch.test.ts` 15 条、firecrawl/keenable 的 fetch 用例不得变红）
- [ ] **Step 7: 可失败检验**：把凭据拒绝从 `fetchTarget` 里删掉 → Step 1 第一条必须红；恢复后转绿。记录实际输出。
- [ ] **Step 8: Commit**：`refactor(providers): 抓取目标判据收成 fetchTarget，消除两份漂移`

## Task 2: 宿主服务定位与唤醒合一

**Files:**
- Create: `src/serveLink.ts`、`src/serveLink.test.ts`
- Modify: `dsh/index.ts:897-1013`（改调 serveLink）、`omp/extension.ts:265-387`、`claude/hooks/register.ts:322-488`
- Test: `src/serveLink.test.ts`（新建，用注入的假传输驱动）

**Interfaces:**
- Consumes: Task 1 无关，独立。
- Produces:
  ```ts
  export const SEARCH_TIMEOUT_MS = 240_000;
  export function isAbortLike(error: unknown, signal?: AbortSignal): boolean;
  export interface ServeTransport {
    /** 一次 HTTP 探测，返回是否可用。 */
    health(): Promise<boolean>;
    /** 一次搜索请求。 */
    request(payload: ServeRequest, signal?: AbortSignal): Promise<unknown>;
    /** 把服务拉起来；返回是否成功唤醒。 */
    wake(): Promise<boolean>;
    /** 可选：直接跑 kernel 子进程（claude 沙箱无 process 时不提供）。 */
    runKernel?(payload: ServeRequest, signal?: AbortSignal): Promise<unknown>;
  }
  export interface ServeRequest { query: string; engine?: string; maxResults?: number; timeoutMs: number; deadlineMs?: number }
  /** 定位方式：http → [可选的 kernel] → wake → 再试 http。 */
  export async function locateAndRequest(transport: ServeTransport, payload: ServeRequest, signal?: AbortSignal): Promise<unknown>;
  ```

- [ ] **Step 1: 写失败测试**（`src/serveLink.test.ts`，全用假 transport，不碰真网络）
  ```ts
  test('健康时直接走 http，不唤醒', async () => {
    const calls: string[] = [];
    const t = fakeTransport({ health: async () => { calls.push('health'); return true }, request: async () => { calls.push('request'); return 'ok' } });
    expect(await locateAndRequest(t, baseReq)).toBe('ok');
    expect(calls).toEqual(['health', 'request']);
  });
  test('健康失败 → 唤醒 → 再试 http', async () => { /* 断言顺序 health,wake,request */ });
  test('提供了 runKernel 时走三级兜底；未提供时走两级', async () => {
    expect(await withKernel()).toBe('from-kernel');
    expect(await withoutKernel()).toBe('from-http-after-wake');
  });
  test('取消：signal 已中止时立刻抛，且不触发 wake', async () => { /* 断言 wake 未被调用 */ });
  test('isAbortLike 对 AbortError 与 signal.aborted 都判真', () => { /* 两条断言 */ });
  ```
- [ ] **Step 2: 跑确认失败**：`vitest run src/serveLink.test.ts` → 模块不存在
- [ ] **Step 3: 实现 `src/serveLink.ts`**：`locateAndRequest` 按「health → (kernel 若提供) → wake → request」推进；取消检查放在**每次等待之后**（这是 `dsh/index.ts:1024-1029` 注释记的那个 bug 的修法）；`SEARCH_TIMEOUT_MS` 与 `isAbortLike` 从此单一来源。
- [ ] **Step 4: 跑确认通过**
- [ ] **Step 5: 三家宿主改为构造 adapter 并调 `locateAndRequest`**
  - `dsh/index.ts`：删本地 `tryServe`/`wakeServe`/`healthOnce`/`isAbortLike`/`SEARCH_TIMEOUT_MS`，构造 `{health, request, wake}` 三个薄函数
  - `omp/extension.ts`：同上
  - `claude/hooks/register.ts`：同上，且**额外提供 `runKernel`**（保留它原有的三级兜底，语义不变）
- [ ] **Step 6: 全量回归**：`npm test` 全绿；`dshClient.test.ts`/`dshPlugin.test.ts`/`ompTranslate.test.ts`/`claudeHook.test.ts`/`spawnContract.test.ts` 全部不得变红
- [ ] **Step 7: 可失败检验**：把取消检查从「每次等待之后」移到「只在开头」→ Step 1 的取消用例必须红；恢复后转绿。
- [ ] **Step 8: 四套 tsc**：`tsc -p tsconfig.json --noEmit`、`tsc -p tsconfig.dsh.json --noEmit`、`tsc -p omp/tsconfig.json --noEmit`、`tsc -p claude/tsconfig.json --noEmit` 全过
- [ ] **Step 9: Commit**：`refactor(hosts): 服务定位与唤醒收成 serveLink，三宿主只留传输 adapter`

## Task 3: 本轮收尾验证

- [ ] **Step 1**: `npm run build` 成功，`dist/web-fetch-provider.js` 正常产出
- [ ] **Step 2**: 抓页端到端复验：
  ```bash
  node --experimental-strip-types --input-type=module -e "import('./src/fetchChain.ts').then(m=>m.runFetchChain({},process.env,'https://example.com',{timeoutMs:30000}).then(r=>console.log(r.output.statusCode,r.output.kind,r.attempts.map(a=>a.engine+':'+a.ok)))"
  ```
  预期 `200 text [...]`
- [ ] **Step 3**: `--dump-config` 三项判据全 0（用隔离 `DSH_HOME`，绝不碰主实例）
- [ ] **Step 4**: 更新 `CLAUDE.md` 与 `CHANGELOG.md`
- [ ] **Step 5: Commit**
