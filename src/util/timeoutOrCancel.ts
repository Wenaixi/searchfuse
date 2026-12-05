/**
 * 把引擎自己的超时信号与调用方的取消信号合并成一个。
 *
 * 为什么需要：`AbortSignal.timeout(ms)` 只覆盖「自己超时」，完全看不见调用方
 * 的取消。融合路径里总 deadline 到点后 `Promise.race` 只是不再等待，在飞的
 * HTTP 请求仍各自跑满自己的 timeout；常驻 serve 进程里，一次客户端已取消的
 * 查询会在后台跑满六路 × 180 秒，`scheduleIdleExit` 只看请求级计数，看不见
 * 这些孤儿请求。
 *
 * 没有取消信号时直接返回超时信号，避免多绕一层 `AbortSignal.any`。
 */
export function timeoutOrCancel(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (signal === undefined) return timeout;
  return AbortSignal.any([timeout, signal]);
}
