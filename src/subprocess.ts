import type { ProviderInvocation } from './providers/index.ts';
import { redactSecrets } from './util/redact.ts';
import { spawnHidden } from './util/spawnHidden.ts';

/**
 * 子进程引擎的调用层。
 *
 * **注意适用面**：当前八个引擎里只有 `antigravity-cli` 走这条路
 * （它有 `buildInvocation` / `parseOutput`）。其余七个都是进程内 `execute`，
 * 它们的取消靠 `withinTime` 的 `Promise.race` 与各自 provider 内部的
 * `AbortSignal.timeout`——**不是**这里的 SIGTERM/SIGKILL 升级。
 * 所以下面这些宽限与 `pendingKills` 只服务 1/8 的引擎路径，读的时候
 * 不要以为 `killAfterMs` 对所有引擎生效。
 */
export interface CommandResult {
  stdout: string;
  stderr: string;
}

// After the engine exits, how long to keep draining stdout before giving up
// on the pipe closing. Reset whenever more output arrives.
const DRAIN_GRACE_MS = 500;
// How long a killed child gets before SIGKILL.
const SIGKILL_GRACE_MS = 2_000;

// Kill escalations still in flight: each settles when its child exits or the
// SIGKILL is sent.
const pendingKills = new Set<Promise<void>>();

/**
 * Resolve once every timed-out child has exited or been sent SIGKILL. A
 * caller that ends the process itself waits on this first, or exiting would
 * cancel the SIGKILL and orphan a child that ignored SIGTERM. Bounded by
 * SIGKILL_GRACE_MS.
 */
export async function waitForPendingKills(): Promise<void> {
  await Promise.all(pendingKills);
}

/**
 * Run an engine binary and collect its output.
 *
 * 'close' waits for every stdio pipe to close, but agy leaves a language
 * server running that inherited the pipe, so its write end never closes and
 * 'close' never fires (modlens issue #1). Settle on 'exit' plus a drain window
 * instead, and drop the pipes afterwards so the lingering descendant cannot
 * keep this process alive either.
 */
export function runCommand(
  engineName: string,
  invocation: ProviderInvocation,
  timeoutMs: number,
  describeFailure?: (context: {
    stdout: string;
    stderr: string;
    code: number | null;
  }) => string | null,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const abortError = () => {
    const error = new Error(`${engineName} engine was cancelled.`);
    error.name = 'AbortError';
    return error;
  };
  // 已经取消了：连子进程都不该起。
  if (signal?.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise((resolve, reject) => {
    const child = spawnHidden(invocation.command, invocation.args, {
      cwd: invocation.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Mark engine children so a nested `modsearch` refuses to start.
      // spawnHidden is shared with the dsh plugin, which launches dist/main.js
      // as a normal parent and must not set this.
      env: { ...process.env, MODSEARCH_NESTED: '1' },
    });

    // Decoders keep state across chunks: a multi-byte character split down the
    // middle used to come out as replacement characters.
    const outDecoder = new TextDecoder('utf-8');
    const errDecoder = new TextDecoder('utf-8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    // 调用方取消与超时是两种结局：取消要回 AbortError，不能落进
    // code !== 0 的通用失败文案。
    let cancelled = false;
    let settled = false;
    let drainTimer: NodeJS.Timeout | undefined;
    // Track the real exit, not child.killed. child.killed flips to true the
    // moment any signal is *sent*, so a process that ignores SIGTERM would read
    // as "killed" and never get the follow-up SIGKILL. Only the 'exit' event
    // proves it is actually gone.
    let exitCode: number | null = null;
    let exited = false;
    let killTimer: NodeJS.Timeout | undefined;

    /**
     * 杀掉子进程并保证它真的死：先 SIGTERM，宽限期后再 SIGKILL。
     *
     * 超时与调用方取消共用这一份升级逻辑。两份各写一遍的升级代码迟早
     * 会漂移（例如只有一处把升级推进 pendingKills，另一处就留下孤儿）。
     */
    const killWithEscalation = () => {
      child.kill('SIGTERM');
      // A child that ignores SIGTERM used to keep the caller waiting for as
      // long as it liked, so report the failure now and make sure it dies.
      settle(null);
      // The timer holds the event loop on purpose, so a caller that ends right
      // after the kill still sends the SIGKILL instead of orphaning the child.
      // 'exit' clears it.
      const escalation = new Promise<void>((resolve) => {
        // 子进程已经退出：没有可升级的信号，别让 pendingKills 白等 2 秒。
        if (exited) {
          resolve();
          return;
        }
        killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, SIGKILL_GRACE_MS);
        child.once('exit', () => resolve());
      });
      pendingKills.add(escalation);
      void escalation.then(() => pendingKills.delete(escalation));
    };

    const onAbort = () => {
      if (settled) {
        return;
      }
      cancelled = true;
      killWithEscalation();
    };

    const timer = setTimeout(() => {
      // 子进程已在 drain 宽限期内退出：按真实退出码收尾，不要误判成超时。
      // 正常退出后还要走 500ms drain，恰好在这段窗口里到 deadline 时，
      // 一次成功的运行会被判成 timed out（agy 这类留下语言服务器的引擎
      // 正是 drain 存在的理由）。旧顺序把 settle(null) 放在这个判断之前，
      // 已经来不及。
      if (exited) {
        settle(exitCode);
        return;
      }
      timedOut = true;
      killWithEscalation();
    }, timeoutMs);

    const settle = (code: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      // 取消句柄只在本次运行期间有意义：收尾时摘掉，避免长命的 signal
      // 上堆积回调（一次 serve 进程会跑很多轮）。
      signal?.removeEventListener('abort', onAbort);
      // Flush the decoders: trailing bytes of a split character were dropped.
      stdout += outDecoder.decode();
      stderr += errDecoder.decode();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();

      if (cancelled) {
        // 取消有自己的一句话，不要落进下面 code !== 0 的通用失败文案：
        // 那会把「调用方点了停止」说成「引擎失败」。
        reject(abortError());
        return;
      }
      if (timedOut) {
        reject(new Error(`${engineName} engine timed out after ${timeoutMs} ms.`));
        return;
      }
      if (code !== 0) {
        const explained = describeFailure?.({ stdout, stderr, code }) ?? null;
        // A failing CLI's stderr is foreign text: auth errors love to echo
        // tokens, so the whole message is scrubbed before it travels into
        // errors, attempts, and model contexts.
        reject(
          new Error(
            redactSecrets(
              explained ??
                `${engineName} engine failed with code ${code}.${stderr ? ` stderr: ${stderr.trim()}` : ''}`,
            ),
          ),
        );
        return;
      }
      resolve({ stdout, stderr });
    };

    const restartDrain = () => {
      if (!exited || settled) {
        return;
      }
      clearTimeout(drainTimer);
      drainTimer = setTimeout(() => settle(exitCode), DRAIN_GRACE_MS);
    };

    // 调用方取消：与超时共用同一条 SIGTERM→SIGKILL 升级，结局由 settle
    // 的 cancelled 分支给出 AbortError。once 让取消只处理一次。
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += outDecoder.decode(chunk, { stream: true });
      restartDrain();
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderr += errDecoder.decode(chunk, { stream: true });
      restartDrain();
    });

    child.on('error', (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(
          new Error(`Engine CLI not found: ${invocation.command}. Install it and sign in first.`),
        );
        return;
      }
      reject(error);
    });

    child.on('exit', (code) => {
      exitCode = code;
      exited = true;
      clearTimeout(killTimer);
      restartDrain();
    });

    // Normal engines close their pipes right after exiting: settle at once.
    child.on('close', (code) => settle(code));
  });
}
