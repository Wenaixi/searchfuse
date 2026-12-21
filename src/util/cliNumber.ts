/** `AbortSignal.timeout` 与 Node 定时器接受的毫秒上限。 */
export const MAX_TIMER_MS = 4_294_967_295;

/**
 * 严格解析正整数命令行参数：只接受整串十进制数字，上限与 Node 定时器一致。
 * 小数、尾随字符、科学计数、十六进制、负数、0 与超上限一律返回 undefined，
 * 由调用方按参数错误处理（退出码 2），不静默截断或进入深层 RangeError。
 */
export function parsePositiveInt(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 && value <= MAX_TIMER_MS ? value : undefined;
}
