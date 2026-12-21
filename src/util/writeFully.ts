/**
 * 把一段文本写进流，并等到流确实收下它。
 *
 * 为什么不能写完就走：stdout/stderr 接管道时写入是异步的，进程立刻
 * `process.exit` 会把还没交给管道的部分截断。结果越大越必现，而调用方
 * 只会看到一段解析不了的半截 JSON。
 *
 * 回调是唯一可靠的完成信号：`write()` 的返回值只表示缓冲区还装不装得下，
 * 不表示数据已经交出去。
 */
export function writeFully(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()));
  });
}
