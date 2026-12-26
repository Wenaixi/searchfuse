# 第二轮架构深化：收掉第一轮的三个后遗症

> **历史方案快照（2026-12-13）**：本文中的 DSH 兼容区间与依赖版本记录的是当时状态，已过时；现行支持范围以根目录 `package.json` 的 `engines.dsh` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 `- [ ]` 勾选。

**Goal:** 修掉第一轮 module 化后暴露的三个后遗症：配置死角、云端 fail-open 入口、轮询策略三份手抄。

**Architecture:** 三项都是「第一轮把规则收进 module，但停在调用方最需要自己动手的那一半」。修法都是把剩下那一半也收进来，或删掉投机接口。

**Tech Stack:** TypeScript、vitest、四套独立 tsconfig。

**Spec:** `artifacts/arch-round2/decisions.md`

## Global Constraints

- `engines.dsh` 保持 `>=0.2.2-rc.1 <=0.3.0-rc.1`
- 只改 searchfuse 仓内代码；不碰任何正在服务的主实例
- `240_000`（搜索墙钟上限）与 `15_000`/`20_000`（唤醒上限）都是既有生产值，不得改数值
- 每任务必须有可失败检验
- 每任务结束：全量 `npm test` 全绿、四套 tsc 全过

## Review Focus

- **放行开关必须真的生效**：`allowPrivateNetwork: true` 时内网目标应被放行，`false` 时应被拒——两端都要有测试
- **云端入口不能有 fail-open 路径**：任何单次调用都必须同时做协议/凭据/私有网段三判
- **取消不能有 20 秒空窗**：唤醒轮询内部必须响应 `signal.aborted`
- **删投机接口不能让既有测试假绿**：删 `isFetchTargetAllowed` 后若有测试变红，说明它在被测着，要重写而非放宽
- **三家的唤醒预算语义必须一致**：omp/claude 是 15s、dsh 是 20s，收编时要么统一要么显式按宿主传入

---

## Task A：解开 `allowPrivateNetwork` 的配置死角

**Files:**
- Modify: `src/config.ts:924-931`（删拒设分支，改为正常接受布尔值）
- Modify: `src/config.test.ts:391-400`（该测试现在守着一条错误规则）
- Test: `src/config.test.ts`

**Interfaces:**
- Consumes: 无
- Produces: `setConfigValue(config, 'allowPrivateNetwork', 'true'|'false'|'on'|'off')` 正常写入；`allowsPrivateNetwork(config)` 读回

- [ ] **Step 1: 写失败测试** —— 断言 `setConfigValue` 接受 `'true'` 并写入 `config.allowPrivateNetwork === true`；接受 `'false'` 写成 false；非法值抛错
- [ ] **Step 2: 跑确认失败**（现在它无条件抛「no longer settable」）
- [ ] **Step 3: 实现** —— 删掉 `parts[0] === 'allowPrivateNetwork'` 的 throw 分支，改为与 `cooldown` 同款的布尔归一（接受 `true/false/on/off`，拒绝其它）
- [ ] **Step 4: 跑确认通过**
- [ ] **Step 5: 改掉守着错误规则的旧测试** —— `config.test.ts:391-400` 那条「refuses to set allowPrivateNetwork now that page fetch is gone」必须改写为新语义，**不要只删**
- [ ] **Step 6: 端到端可观测性验证** —— 写一条测试证明「设成 true 后，`fetchChain` 会把 true 传进 `engine.fetch`；设成 false 后被拒的内网目标会重新被拦」
- [ ] **Step 7: 可失败检验** —— 把拒设分支加回去，Step 1 必须红
- [ ] **Step 8: Commit**

## Task B：把 `fetchTarget` 的云端入口压成一条

**Files:**
- Modify: `src/providers/cloud-fetch-guard.ts`（`normalizeFetchUrl` 收成内部使用或改为不 fail-open；`assertCloudFetchTarget` 退化为一行委托）
- Modify: `src/fetchTarget.ts`（删 `isFetchTargetAllowed`）
- Modify: `src/providers/firecrawl.ts:215-217`、`src/providers/keenable.ts:181-183`（改为单次调用）
- Test: `src/providers/cloud-fetch-guard.test.ts`、`src/fetchTarget.test.ts`

**Interfaces:**
- Produces: `assertCloudTarget(input: string, policy: { allowPrivateNetwork: boolean }): URL` —— 一次调用同时做协议、凭据、私有网段三判，返回解析后的 URL
- 保留旧导出名 `assertCloudFetchTarget(url: URL, allowPrivateNetwork: boolean)` 作为薄委托，以免调用面断裂

- [ ] **Step 1: 写失败测试**（关键：证明没有 fail-open 路径）
  ```
  test('单次调用即拦住私有目标（不再依赖调用方补第二步）', () => {
    expect(() => assertCloudTarget('http://192.168.1.1/', { allowPrivateNetwork: false }))
      .toThrow(/private|保留|私有/i);
  });
  test('单次调用即拦住 URL 内嵌凭据', ...);
  test('放行开关为 true 时不拦私有目标', ...);
  ```
- [ ] **Step 2: 跑确认失败**
- [ ] **Step 3: 实现 `assertCloudTarget`**，并让 `normalizeFetchUrl` 不再导出（或内部使用且不关掉私有判定）
- [ ] **Step 4: 改两个消费者为单次调用**
- [ ] **Step 5: 删 `isFetchTargetAllowed`** —— 跑全量看是否有测试变红；若红，说明它在被测，重写测试而非保留接口
- [ ] **Step 6: 可失败检验** —— 让 `assertCloudTarget` 内部跳过私有判定，Step 1 第一条必须红
- [ ] **Step 7: Commit**

## Task C：把唤醒轮询上收进 `serveLink`

**Files:**
- Create: `src/serveLink.ts` 内新增 `pollUntilHealthy`
- Modify: `omp/extension.ts:360-406`（`wakeServe` 改为「起进程 + 交给 pollUntilHealthy」）
- Modify: `claude/hooks/register.ts:494-516`
- Modify: `dsh/index.ts:716-794`（`startServe` 同样收编；这是修 20 秒取消空窗的关键）
- Test: `src/serveLink.test.ts`（新增轮询的假 transport 用例）

**Interfaces:**
- Produces:
  ```ts
  export interface PollOptions { deadlineMs: number; signal?: AbortSignal; intervalMs?: number }
  export async function pollUntilHealthy(health: () => Promise<boolean>, options: PollOptions): Promise<boolean>;
  ```
  - 每 `intervalMs`（默认 500）探一次；超 `deadlineMs` 返回 false；`signal.aborted` 时立刻抛 `AbortError`

- [ ] **Step 1: 写失败测试** —— ①立刻健康则一次返回 true；②始终不健康则到 deadline 返回 false；③中途 `signal.abort()` 必须抛 `AbortError` 且不再继续轮询（断言 health 调用次数停止增长）
- [ ] **Step 2: 跑确认失败**
- [ ] **Step 3: 实现 `pollUntilHealthy`**
- [ ] **Step 4: 三家 `wakeServe`/`startServe` 改为「spawn 后交给 pollUntilHealthy」**，把各自的轮询循环删掉，保留各自的启动方式与预算值（omp/claude 15s、dsh 20s 作为参数传入）
- [ ] **Step 5: 可失败检验** —— 把 `pollUntilHealthy` 里的取消检查删掉，Step 1 第三条必须红
- [ ] **Step 6: 全量 + 四套 tsc**
- [ ] **Step 7: Commit**

## Task D：第二轮收尾

- [ ] `npm run build` 成功
- [ ] 抓页端到端复验（`https://example.com` 应 200 text）
- [ ] 更新 `CHANGELOG.md`（`allowPrivateNetwork` 恢复可设是用户可感知变更，必须记）
- [ ] 更新 `CLAUDE.md`
