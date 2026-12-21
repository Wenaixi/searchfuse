import * as fs from 'node:fs';
import { isAlive } from './isAlive.ts';

/** 锁久到多久就认为持有者不正常（PID 复用兜底）。正常起服务只要几百毫秒。 */
export const STALE_LOCK_MS = 120_000;

/**
 * 读一把没抢到的 `serve --ensure` 锁，判定它是否该被回收。
 *
 * 两个输入回答两件不同的事：
 * - 锁里写的持有者 PID 还活着吗；
 * - 锁的 mtime 是否超过 `STALE_LOCK_MS`。
 *
 * **持有者 PID 可读时只认死活，不认 mtime。** 慢盘或杀软扫描会让一次正常
 * 启动超过 120 秒；按 mtime 抢占会把活着的持有者锁删掉，第二个 serve 于是
 * 起第二个实例。mtime 只作为「PID 读不出」（空锁、半写的锁、老版本残留）
 * 时的兜底。
 *
 * 独立成模块而不是留在 `main.ts`：`main.ts` 顶层有
 * `await program.parseAsync(process.argv)`，导入它的测试会把整个 CLI 解析
 * 跑一遍。这个判据必须能被单元测试直接验，而不是抄一份副本去测自己。
 *
 * `now` 与 `ownerAlive` 可注入只为测试稳定性：真实调用一律用默认值。
 */
export function shouldReclaimLock(
  lockFile: string,
  now: number = Date.now(),
  ownerAlive: (pid: number) => boolean = isAlive,
): boolean {
  let ownerPid = 0;
  try {
    ownerPid = Number(fs.readFileSync(lockFile, 'utf-8').trim());
  } catch {
    // 读不到就是空锁或半写的锁。
  }
  let tooOld = false;
  try {
    tooOld = now - fs.statSync(lockFile).mtimeMs > STALE_LOCK_MS;
  } catch {
    // stat 失败：文件可能在判定途中被持有者删掉了。
  }
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
    return tooOld;
  }
  return !ownerAlive(ownerPid);
}
