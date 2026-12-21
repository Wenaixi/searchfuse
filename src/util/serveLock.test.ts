import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STALE_LOCK_MS, shouldReclaimLock } from './serveLock.ts';

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 造一把内容与 mtime 年龄都可控的锁文件。 */
function lockFile(contents: string, ageMs: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'searchfuse-lock-'));
  created.push(dir);
  const file = path.join(dir, 'serve.ensure.lock');
  fs.writeFileSync(file, contents);
  const stamp = new Date(Date.now() - ageMs);
  fs.utimesSync(file, stamp, stamp);
  return file;
}

describe('shouldReclaimLock', () => {
  it('never reclaims a lock whose owner is alive, however old its mtime', () => {
    // 慢盘/杀软扫描让正常启动超过 STALE_LOCK_MS：按 mtime 抢占会起第二个服务。
    const file = lockFile(String(process.pid), STALE_LOCK_MS + 1_000);
    expect(shouldReclaimLock(file)).toBe(false);
  });

  it('reclaims a dead owner at once, even with a fresh mtime', () => {
    const file = lockFile('999999', 0);
    expect(shouldReclaimLock(file, Date.now(), () => false)).toBe(true);
  });

  it('falls back to mtime only when the owner pid is unreadable', () => {
    expect(shouldReclaimLock(lockFile('', STALE_LOCK_MS + 1_000))).toBe(true);
    expect(shouldReclaimLock(lockFile('', 0))).toBe(false);
    expect(shouldReclaimLock(lockFile('not-a-pid', STALE_LOCK_MS + 1_000))).toBe(true);
  });
});
