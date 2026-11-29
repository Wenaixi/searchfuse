// 内置 SearXNG 实例的生命周期管理。
//
// 目的：让 `engines.searxng` 在**没有填 baseURL** 时也能用——由本进程拉起
// 一个随包的 SearXNG，搜完即走。填了 baseURL 的用户完全不受影响，仍然连
// 自己的实例。
//
// 为什么把二进制交给 `@searxng-js/searxng` 而不是自己 spawn：
// 那个包已经处理了三件容易做错的事：
// 1. 找空闲端口（固定端口会跟用户自己的 SearXNG 撞）
// 2. 生成临时 settings.yml 并清理，并发健康轮询直到就绪
// 3. Windows 上的 onefile launcher 会留下持久的 server 子进程，
//    它用 taskkill /T 杀掉整棵树——自己 spawn 必然漏掉这一层
//
// 本模块只负责“什么时候起、起几个、什么时候停”，不重复那些细节。
import { startServer, type SearxngServer } from '@searxng-js/searxng';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SearxngConfig } from '../config.ts';
import { renderSettingsYml } from './searxngSettings.ts';

/** 一次进程内最多复用同一个实例多久，超时就换新的。 */
const IDLE_DISPOSE_MS = 10 * 60 * 1000;

/** 启动超时。冷启动解包约 2-3 秒，留足余量。 */
const START_TIMEOUT_MS = 60_000;

interface Managed {
  server: SearxngServer;
  timer: NodeJS.Timeout;
  /** 生成 settings.yml 的临时目录；实例停掉时要一起删。 */
  tempDir?: string;
  /** 启动时用的配置指纹。配置变了就不能复用这个实例。 */
  signature: string;
}

let current: Managed | undefined;
/** 记住上一次失败的因由，避免每次搜索都重新尝试一遍同样的失败。 */
let lastFailure: string | undefined;
/** 上次失败时的配置指纹：只有配置没变才复用那条失败消息。 */
let lastFailureSignature: string | undefined;

/** 判断「配置变没变」用的指纹。只需能区分，不需要稳定排序之外的性质。 */
function signatureOf(config: SearxngConfig | undefined): string {
  return JSON.stringify(config ?? null);
}

/**
 * 拿一个可用的内置实例。
 *
 * 配置变了就停掉旧实例另起新的：SearXNG 只在启动时读 settings.yml，
 * 没有热重载。复用旧实例会让用户改完代理却毫无效果，那种静默失效比
 * 多花两秒重启糟糕得多。
 */
/** 正在启动中的实例：并发首次调用共用同一份，而不是各起一个。 */
let pending: { signature: string; promise: Promise<SearxngServer> } | undefined;

export async function acquireSearxngServer(config?: SearxngConfig): Promise<SearxngServer> {
  const signature = signatureOf(config);

  if (current !== undefined) {
    if (current.signature === signature) {
      // 还活着、配置也没变：继续用，并重置闲置计时。
      clearTimeout(current.timer);
      current.timer = setTimeout(() => {
        void disposeSearxngServer();
      }, IDLE_DISPOSE_MS);
      current.timer.unref();
      return current.server;
    }
    // 配置变了：先收掉旧的。
    await disposeSearxngServer();
  }

  // **并发首次调用不能各起一个。** `startServer` 冷启动要 2-3 秒，
  // 而 `serve` 的 `/v1/search` 是并发处理的（直接 void search(...)，无队列）。
  // 两个请求同时首次触发时，都会看到 `current === undefined`，于是各起一个
  // 实例：双解包（约 22 MiB × 2）、双占端口，泄漏的那份要等进程退出才消失。
  // 复用同一份 in-flight promise。
  if (pending !== undefined && pending.signature === signature) {
    return pending.promise;
  }

  // 平台没有预编译二进制时，startServer 会抛错。把上一次的失败原因
  // 直接交出去，省掉每次搜索重新等一次启动超时。
  if (lastFailure !== undefined && current === undefined) {
    // 只有配置没变时才缓存失败；换了配置值得重试一次。
    if (lastFailureSignature === signature) {
      throw new Error(lastFailure);
    }
  }

  const starting = (async (): Promise<SearxngServer> => {
    let server: SearxngServer;
    let tempDir: string | undefined;
    try {
      const yml = renderSettingsYml(config);
      let settingsPath: string | undefined;
      if (yml !== undefined) {
        tempDir = await mkdtemp(join(tmpdir(), 'searchfuse-searxng-'));
        settingsPath = join(tempDir, 'settings.yml');
        await writeFile(settingsPath, yml, 'utf8');
      }
      server = await startServer({
        timeoutMs: START_TIMEOUT_MS,
        ...(settingsPath !== undefined ? { settingsPath } : {}),
      });
    } catch (error) {
      if (tempDir !== undefined) {
        await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      }
      const message = error instanceof Error ? error.message : String(error);
      lastFailure = message;
      lastFailureSignature = signature;
      throw new Error(message);
    }

    // **成功后清掉失败缓存。** 早先只在失败时写、从不复位，于是「配置 A
    // 启动失败 → 改成 B 成功 → 再改回 A」会直接复用那条旧失败消息，连
    // 重试一次的机会都没有。
    lastFailure = undefined;
    lastFailureSignature = undefined;

    const timer = setTimeout(() => {
      void disposeSearxngServer();
    }, IDLE_DISPOSE_MS);
    timer.unref();

    current = { server, timer, signature, ...(tempDir !== undefined ? { tempDir } : {}) };
    return server;
  })().finally(() => {
    // 无论成败都要清掉占位，否则一句失败会永久挡住后续调用。
    if (pending !== undefined && pending.signature === signature) pending = undefined;
  });

  pending = { signature, promise: starting };
  return starting;
}

/** 关掉当前实例。幂等：没有实例时什么都不做。 */
export async function disposeSearxngServer(): Promise<void> {
  const managed = current;
  if (managed === undefined) return;
  current = undefined;
  clearTimeout(managed.timer);
  try {
    await managed.server.stop();
  } catch {
    // 关不掉就算了。**注意：`@searxng-js/searxng` 自己没有挂 exit 钩子**
    // （早先这里的注释写反了），所以正常退出时未 stop 的子进程会残留。
    // 真正兜住它的是下面 `registerSearxngCleanup` 那几条信号处理器——但它们
    // 本身也有局限（异步 dispose 在 exit 事件里跑不完）。
  }
  if (managed.tempDir !== undefined) {
    await rm(managed.tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 进程收尾时确保子进程不留下。 */
export function registerSearxngCleanup(): void {
  const handler = (): void => {
    void disposeSearxngServer();
  };
  process.once('exit', handler);
  process.once('SIGINT', handler);
  process.once('SIGTERM', handler);
}

/** 测试用：重置内部状态。 */
export function resetSearxngServerForTests(): void {
  current = undefined;
  lastFailure = undefined;
  lastFailureSignature = undefined;
}
