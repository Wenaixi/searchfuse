// 有上限的响应体读取。这里直接测模块本身：上限、取消、以及无 body 的旧桩。
import { describe, expect, it } from 'vitest';
import { readBodyBounded } from './boundedBody.ts';

/** 一串文本块构成的流；cancel 回调用于证明超限时流真的被取消了。 */
function streamOf(
  chunks: string[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]!));
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe('readBodyBounded', () => {
  it('returns a small response unchanged', async () => {
    const response = new Response(streamOf(['{"results":', '[]}']));
    await expect(readBodyBounded(response, 1024, 'engine')).resolves.toBe('{"results":[]}');
  });

  it('decodes a multi-byte character split across chunks', async () => {
    // 「中」的 UTF-8 是三字节，故意按字节拆开，流式解码必须拼回来。
    const bytes = new TextEncoder().encode('中');
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 1));
          controller.enqueue(bytes.slice(1));
          controller.close();
        },
      }),
    );
    await expect(readBodyBounded(response, 1024, 'engine')).resolves.toBe('中');
  });

  it('rejects a stream that grows past the limit and cancels it', async () => {
    let cancelled = false;
    const response = new Response(
      streamOf(['x'.repeat(8), 'y'.repeat(8), 'z'.repeat(8)], () => {
        cancelled = true;
      }),
    );
    await expect(readBodyBounded(response, 10, 'engine')).rejects.toThrow(
      /engine response exceeded the .* MiB limit/,
    );
    // 关键：不能只是停止读取，要把流取消掉，剩下的数据不再进内存。
    expect(cancelled).toBe(true);
  });

  it('rejects a declared content-length over the limit without reading the body', async () => {
    let pulled = false;
    const response = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled = true;
          controller.enqueue(new TextEncoder().encode('x'));
          controller.close();
        },
      }),
      { headers: { 'content-length': '999999' } },
    );
    await expect(readBodyBounded(response, 1024, 'engine')).rejects.toThrow(/exceeded/);
    expect(pulled).toBe(false);
  });

  it('still works with an old fetch stub that has no body', async () => {
    const legacy = {
      headers: new Headers(),
      body: undefined,
      text: async () => 'legacy body',
    };
    await expect(readBodyBounded(legacy, 1024, 'engine')).resolves.toBe('legacy body');
  });

  it('checks the byte size of a bodyless response after text()', async () => {
    const legacy = {
      headers: new Headers(),
      body: null,
      text: async () => 'x'.repeat(2048),
    };
    await expect(readBodyBounded(legacy, 1024, 'engine')).rejects.toThrow(/exceeded/);
  });
});
