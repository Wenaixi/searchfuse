# 第三轮架构深化：清单与取消的收口

> **历史方案快照（2026-12-13）**：本文中的 DSH 兼容区间与依赖版本记录的是当时状态，已过时；现行支持范围以根目录 `package.json` 的 `engines.dsh` 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。
> 本文件是第三轮的正式计划，记录审查结论、我的裁定与实施。

**Goal:** 修掉第三轮审查发现的「今天已经在说谎」的缺陷，并堵住一处会复活的隐患。

**Architecture:** 两项都是最小止损——不动 module 结构，只让既有清单与轮询正确。

**Tech Stack:** TypeScript、vitest、四套独立 tsconfig。

**Spec:** `artifacts/arch-round3/status.md`（审查结论与裁定）

## Global Constraints

- `engines.dsh` 保持 `>=0.2.2-rc.1 <=0.3.0-rc.1`
- 只改 searchfuse 仓内代码；不碰任何正在服务的主实例
- 每项改动必须有可失败检验
- 每项结束：全量 `npm test` 全绿、四套 tsc 全过、`npm run build` 成功

## Review Focus

- **清单一致不等于清单正确**：两份清单相等了，但清单本身可能与发布包不符
- **构建期文件不得进运行期清单**：`tsconfig.json` 运行期不读、发布包也排除
- **死代码的隐患也要堵**：没有生产调用者的模块，一旦被接上就会复活旧的空窗
- **文档里的第三份清单**：`CLAUDE.md` 也抄了一份，易被遗漏

---

## Task A：`CLAUDE 落地清单补上 serveLink.ts`（c1047d7）

**Files:** `dsh/index.ts` 的 `CLAUDE_MOD_FILES`、`src/hosts.test.ts`

- [x] 补上缺失的 `hooks/serveLink.ts` 项
- [x] 新增两条用例：①`serveLink.ts` 与 `register.ts` 一起落地；②两份清单逐项相等
- [x] 可失败检验：清单退回缺项 → 等值断言精确变红
- [x] 全量绿 + 四套 tsc + build

## Task B：`tsconfig.json` 移出清单（2f2655e）

**Files:** `src/hosts.ts`、`dsh/index.ts`、`src/hosts.test.ts`、`CLAUDE.md`

**背景（评审员实测发现）**：`npm pack --dry-run` 显示发布包 `claude/` 只有 5 个文件，
**没有 `tsconfig.json`**（`package.json` 的 files 白名单明确排除它）。而清单要求 6 项，
于是从 npm 安装后目标目录永远缺它、`missing` 常非空、卡片永久显示「不完整」。

- [x] 从两份清单删掉 `tsconfig.json`，并写明理由
- [x] 补断言禁止它回到清单
- [x] 可失败检验：加回去 → 该条精确变红
- [x] 同步 `CLAUDE.md` 里的第三份清单
- [x] 全量绿 + 四套 tsc + build

## Task C：`serveEnsure` 轮询补取消（9e14ead）

**Files:** `src/serveEnsure.ts`、`src/serveEnsure.test.ts`

**背景**：该模块目前零生产调用者，但它那套轮询不接 `signal`——
**一旦将来被接上，第二轮刚修掉的 20 秒取消空窗会原样复活**。

- [x] `EnsureOptions.signal`
- [x] 入口与每次等待后各复检一次；取消抛 `AbortError`（与共享的 `pollUntilHealthy` 一致）
- [x] 可失败检验：删掉轮询中复检 → 新增用例精确变红
- [x] 全量绿 + 四套 tsc

## Task D：第三轮独立评审（rev-r3）

- [x] 派独立审查员复核 A/B/C
- [x] 评审结论：A PASS、B APPROVED（附长期取代建议）、C 三条遗漏
- [x] 三条遗漏中 C1/C2 已修（Task B 与 CLAUDE.md 同步）；C3（`wired` 死字段）记录待办

## 明确未做（我的裁定）

**候选一（`serveLocate`，五份定位实现合一）整个不做。**

理由：它跨 5 文件、3 宿主、4 个独立编译单元，而现有代码全绿可用、有测试保护。
为完成「三轮」的形式去动它，是拿能用的东西换可能不能用的东西。
审查员也认这一点，把它的 leverage 排在候选二之后。

**候选三（`spawnDetachedServe`）不做**：审查员自己标为「中」并指出 claude 的
能力面（`$.process.run` 会等到 timeout）会污染共享层，已劝退。
