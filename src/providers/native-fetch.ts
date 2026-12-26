// native：把宿主 dsh-web-fetch-http 的本地抓取行为内联复刻成 searchfuse 的抓页引擎。
// 宿主那个包只导出插件、不导出内部类，所以这里按 docs/native-fetch-reference.md
// 的行为清单复刻，而不是 import 它（import 一个不导出的类也做不到）。
//
// 资源上限对齐宿主 0.4.0-alpha.1 的默认值（5_000_000 字节 / 100_000 字符 /
// 30_000 毫秒 / 5 跳；2026-12-26 在 dsh-web-fetch-http 复核，与 0.3.0-rc.4 一致）：
// 装了本插件不该得到比宿主原生更弱的抓取。若将来要收紧，
// 必须在这里写明理由，不能再自称复刻。
//
// 三条最容易做错的语义，全文都围绕它们：
// 1. 非 2xx 是结果不是错误，statusCode 原样返回；
// 2. 只跟随同源重定向，跨域直接报错并让调用方直接请求那个 URL；
// 3. Content-Length 声明超限立即拒绝，流式读超限只截断。
import { isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { assertFetchTarget, normalizeHostname, resolveLocalTarget } from '../fetchTarget.ts';
import { formatErrorWithCause } from '../util/errorCause.ts';
import { redactSecrets } from '../util/redact.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import type { EngineFetchOptions, EngineFetchOutput, SearchEngine } from './index.ts';

/** 响应字节上限：Content-Length 声明值超过它直接拒绝，流式读到它只截断。 */
const MAX_BYTES = 5_000_000;
/** 解码后的字符上限：超过就按字符截断，同样置 truncated。 */
const MAX_CHARS = 100_000;
/** 重定向跳数上限。 */
const MAX_REDIRECTS = 5;
/** 调用方没给 timeoutMs 时使用的默认截止时间。 */
const DEFAULT_TIMEOUT_MS = 30_000;
const USER_AGENT = 'searchfuse (+https://github.com/Wenaixi/searchfuse)';
const ACCEPT = 'text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8';

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isAbortLike(error: unknown): boolean {
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  }
  if (error === null || typeof error !== 'object') return false;
  const candidate = error as { name?: string; code?: string };
  return candidate.name === 'AbortError' || candidate.code === 'ABORT_ERR';
}

/** 把传输层的异常翻译成一句能读懂的话：取消、超时、还是别的取数失败。 */
function transportError(error: unknown, timeoutMs: number, callerSignal?: AbortSignal): Error {
  if (isAbortLike(error)) {
    return callerSignal?.aborted
      ? new Error('抓取已取消。')
      : new Error(`抓取超时（${timeoutMs} 毫秒）。`);
  }
  return new Error(`抓取失败：${formatErrorWithCause(error)}`);
}

function canceledError(): Error {
  return new Error('抓取已取消。');
}

/** content-type 分类：html -> html，其它文本 -> text，认不出就报错，绝不猜。 */
function classifyContentType(header: string): 'html' | 'text' {
  const mime = (header.split(';')[0] ?? '').trim().toLowerCase();
  if (mime === '') {
    throw new Error('响应缺少 content-type，无法判断正文类型。');
  }
  if (mime.includes('html') || mime.includes('xhtml')) return 'html';
  if (
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('xml') ||
    mime.includes('javascript') ||
    mime.includes('x-www-form-urlencoded')
  ) {
    return 'text';
  }
  throw new Error(`无法识别的 content-type：${header}。只接受 html 或文本类型。`);
}

/** 从 content-type 的 charset 参数取编码名，缺省空串表示 utf-8。 */
function charsetOf(contentType: string): string {
  const matched = /charset\s*=\s*"?([^";]+)"?/i.exec(contentType);
  return matched ? matched[1].trim().toLowerCase() : '';
}

/**
 * 读正文。两种超限情形按宿主语义分开处理：
 * - Content-Length 声明超限：立即拒绝，因为服务端自己都说会超；
 * - 流式读超限：截断并置 truncated，因为服务端少报长度时仍应拿到有界可用的正文。
 */
async function readBody(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const declared = response.headers.get('content-length');
  if (declared !== null) {
    const length = Number.parseInt(declared, 10);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`响应声明长度 ${length} 字节，超过上限 ${maxBytes} 字节。`);
    }
  }

  const body = response.body;
  if (body === null) return { bytes: new Uint8Array(), truncated: false };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.length === 0) continue;
      const room = maxBytes - total;
      if (value.length > room) {
        chunks.push(value.subarray(0, room));
        total = maxBytes;
        truncated = true;
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch (error) {
    throw transportError(error, timeoutMs, callerSignal);
  } finally {
    // 与宿主 readCapped 的 finally 一致：无论读完、截断还是读失败都释放 reader，
    // 未消费的响应流会一直占着连接。
    await reader.cancel().catch(() => {});
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, truncated };
}

/**
 * 按 content-type 的 charset 解码，判据照抄宿主 dsh-web-fetch-http 的
 * decoderForCharset：
 * - 默认用非 fatal 的 TextDecoder，坏字节替换成 U+FFFD，保留宿主的容错；
 * - 只有畸形 charset 声明（如 "utf-8, bogus"）本身构造失败、且其中某段是
 *   UTF-8 标签时，才退回严格 UTF-8 解码器，此时坏字节明确报错；
 * - 其余认不出的 charset 直接报错。
 * 正文被字节上限截断时是半截数据，末位可能正好是半个多字节字符：严格解码器
 * 配 stream 模式会先把不完整序列留在缓冲里，不会误报。
 */
function decodeBody(bytes: Uint8Array, charset: string, partial: boolean): string {
  const label = charset === '' ? 'utf-8' : charset;
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label);
  } catch (error) {
    if (!label.split(/[\s,]+/).some(isUtf8Label)) {
      throw new Error(`不支持的字符编码 ${label}。`, { cause: error });
    }
    decoder = new TextDecoder('utf-8', { fatal: true });
  }
  try {
    return decoder.decode(bytes, { stream: decoder.fatal && partial });
  } catch (error) {
    throw new Error(`响应正文无法按 ${label} 解码。`, { cause: error });
  }
}

/** 该标签是否指向 UTF-8（含标准别名）；不认识的标签不算。 */
function isUtf8Label(label: string): boolean {
  try {
    return new TextDecoder(label).encoding === 'utf-8';
  } catch {
    return false;
  }
}

async function readResponse(
  response: Response,
  finalUrl: URL,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<EngineFetchOutput> {
  const contentType = response.headers.get('content-type') ?? '';
  let kind: 'html' | 'text';
  try {
    kind = classifyContentType(contentType);
  } catch (error) {
    // 与宿主一致：认不出类型时先释放响应体再抛错，未消费的连接会一直占着。
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const read = await readBody(response, MAX_BYTES, timeoutMs, callerSignal);
  let content = decodeBody(read.bytes, charsetOf(contentType), read.truncated);
  let truncated = read.truncated;
  if (content.length > MAX_CHARS) {
    content = content.slice(0, MAX_CHARS);
    truncated = true;
  }
  return {
    url: finalUrl.href,
    statusCode: response.status,
    kind,
    content,
    truncated,
  };
}

async function followAndRead(
  start: URL,
  signal: AbortSignal,
  timeoutMs: number,
  allowPrivateNetwork: boolean,
  callerSignal?: AbortSignal,
): Promise<EngineFetchOutput> {
  let current = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    // 重定向后的每一跳都要重新过完整判据：否则从公网跳到 localhost 或
    // 字面私网 IP 就能绕过入口处的检查。
    current = assertFetchTarget(current.href, { allowPrivateNetwork });
    const literalIp = isIP(normalizeHostname(current.hostname)) > 0;
    let dispatcher: Agent | undefined;
    try {
      let response: Response;
      try {
        // redirect: 'manual' 是刻意的：跳转必须由我们自己判定同源，不能交给 fetch 自动跟。
        if (literalIp) {
          response = await fetch(current, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: { 'user-agent': USER_AGENT, accept: ACCEPT },
          });
        } else {
          // 域名路径：预检解析出的地址就是这一跳唯一的连接对端，Agent 的
          // connect.lookup 直接返回同一批已校验记录，连接层不再二次查 DNS。
          // TLS 的 SNI 仍取 URL 主机名，Host 头不变。
          const records = await resolveLocalTarget(current, { allowPrivateNetwork });
          dispatcher = new Agent({
            connect: {
              lookup: (_hostname, options, callback) => {
                if (options.all) {
                  callback(null, records);
                } else {
                  callback(null, records[0].address, records[0].family);
                }
              },
            },
          });
          response = (await undiciFetch(current.href, {
            method: 'GET',
            redirect: 'manual',
            signal,
            headers: { 'user-agent': USER_AGENT, accept: ACCEPT },
            dispatcher,
          } as unknown as Parameters<typeof undiciFetch>[1])) as unknown as Response;
        }
      } catch (error) {
        throw transportError(error, timeoutMs, callerSignal);
      }

      if (isRedirectStatus(response.status)) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (location === null) {
          throw new Error(`重定向响应（${response.status}）缺少 Location 头。`);
        }
        const next = new URL(location, current);
        // 绝对 Location 带尾点时先按同一规则归一化，再比较 origin，避免把
        // http://example.com./next 误判成跨域；下一跳仍会重新完整预检。
        const nextHost = normalizeHostname(next.hostname);
        if (isIP(nextHost) === 0 && next.hostname !== nextHost) {
          next.hostname = nextHost;
        }
        if (next.origin !== current.origin) {
          throw new Error(
            `跨域重定向已被阻止：${next.origin}。请直接请求那个 URL：${next.href}`,
          );
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error(`重定向次数超过上限 ${MAX_REDIRECTS}。`);
        }
        current = next;
        continue;
      }

      // 响应正文读完或取消之后才在 finally 里关闭 Agent，避免截断流。
      return await readResponse(response, current, timeoutMs, callerSignal);
    } finally {
      await dispatcher?.close().catch(() => {});
    }
  }
  throw new Error(`重定向次数超过上限 ${MAX_REDIRECTS}。`);
}

/**
 * 抓一个页面。这是引擎对外的唯一入口，负责合并取消与超时、统一脱敏错误消息。
 */
async function fetchNativePage(
  input: string,
  options: EngineFetchOptions,
): Promise<EngineFetchOutput> {
  const secrets = [options.settings?.apiKey];
  const callerSignal = options.signal;
  if (callerSignal?.aborted) throw canceledError();

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = timeoutOrCancel(timeoutMs, callerSignal);
  const allowPrivateNetwork = options.allowPrivateNetwork === true;

  try {
    const url = assertFetchTarget(input, { allowPrivateNetwork });
    return await followAndRead(url, signal, timeoutMs, allowPrivateNetwork, callerSignal);
  } catch (error) {
    if (error instanceof Error) {
      // 错误消息会进入 attempts、终端与模型上下文，先脱敏再抛。
      throw new Error(redactSecrets(error.message, secrets), { cause: error.cause });
    }
    throw error;
  }
}

export const nativeFetchProvider: SearchEngine = {
  name: 'native',
  roles: ['fetch'],
  // 纯本地实现：没有二进制、没有密钥、没有配额。
  requirement: 'built in, needs nothing installed',
  fetchRequirement: 'built in, needs nothing installed',
  // 只做本地检查：这里恒为真，不发任何网络请求。
  isAvailable: () => true,
  fetch: fetchNativePage,
};
