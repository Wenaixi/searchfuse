// 响应体的字节上限：引擎与 MCP 服务端的响应都先过这一道。
//
// 为什么需要：内置引擎和 MCP 客户端都跑在 DSH 宿主进程内，一个恶意或
// 被攻陷的端点只要持续吐数据，就能把整个宿主进程的内存吃光。本仓的本地
// 抓页器早有同类先例（providers/native-fetch.ts 的 MAX_BYTES = 5_000_000）。

const MIB = 1024 * 1024;

/** 单个 HTTP 响应体允许的最大字节数（16 MiB）。 */
export const MAX_RESPONSE_BYTES = 16 * MIB;

function overLimitError(label: string, maxBytes: number): Error {
  return new Error(`${label} response exceeded the ${Math.round(maxBytes / MIB)} MiB limit.`);
}

/**
 * 读取响应体，累计字节超过 `maxBytes` 就中止。
 *
 * 三层判据，按代价从低到高：
 * 1. content-length 声明已超限：不读正文，立即拒绝；
 * 2. 有流式 body：用 getReader() 分块累计真实字节（解码只用于拼文本），
 *    超限时先 cancel 掉流再抛，不让剩余数据继续进内存；
 * 3. 没有 body 的旧响应对象：退回 text()，再按 UTF-8 字节数复核。
 *
 * 只依赖 text()，headers/body 都是可选的：真实的 Response 一定有两者，
 * 而测试里的旧 fetch 桩可能只有一个 text()。缺 headers 只是少了提前拒绝
 * 的优化，流式路径仍会把上限守住；缺 body 则退回 text() 再按字节复核。
 */
export async function readBodyBounded(
  response: Pick<Response, 'text'> & {
    headers?: Headers;
    body?: ReadableStream<Uint8Array> | null;
  },
  maxBytes: number,
  label: string,
): Promise<string> {
  const declared = Number(response.headers?.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    // 声明已经超限：正文一个字都不读，但要把流取消掉，
    // 否则连接会一直挂着等我们把数据收完。
    await response.body?.cancel().catch(() => undefined);
    throw overLimitError(label, maxBytes);
  }

  if (response.body === null || response.body === undefined) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw overLimitError(label, maxBytes);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      received += value.byteLength;
      if (received > maxBytes) {
        // 取消失败不是这里要报告的错：超限本身才是。
        await reader.cancel().catch(() => undefined);
        throw overLimitError(label, maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
