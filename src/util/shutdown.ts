/**
 * 关闭服务 → 放锁 → 退出，顺序只由这里决定。
 *
 * 独立成模块而不是留在 `main.ts`：`main.ts` 顶层有
 * `await program.parseAsync(process.argv)`，任何导入它的测试都会把整条 CLI
 * 解析跑一遍。顺序错了的后果很具体：先 exit 等于丢下 runtime.json（里面还有
 * token 副本）指向一个死端口；先放锁再关服务，close 按 pid 删文件时可能与
 * 后来者写下的新登记交错。exit 必须是最后一步，且只在 close 完成之后发生。
 */
export interface ShutdownParts {
  /** 关闭服务；它在关闭时会按 pid 删除属于自己的 runtime.json。 */
  close?: () => Promise<void> | void;
  /** 释放 serve --ensure 的跨进程锁。 */
  release?: () => void;
  /** 退出进程。测试注入假的，生产传 (code) => process.exit(code)。 */
  exit: (code: number) => void;
}

/**
 * 造一个幂等的关闭函数。
 *
 * SIGINT 与 SIGTERM 可能先后到达（用户连按两次 Ctrl+C）：只跑一次，
 * 第二次拿回同一个 Promise，而不是在 close 进行中再 exit 一次。
 */
export function createShutdown(parts: ShutdownParts): () => Promise<void> {
  let running: Promise<void> | undefined;
  return () => {
    running ??= (async () => {
      try {
        await parts.close?.();
      } finally {
        try {
          parts.release?.();
        } finally {
          parts.exit(0);
        }
      }
    })();
    return running;
  };
}
