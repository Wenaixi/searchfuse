// native：把宿主 dsh-web-fetch-http 的本地抓取行为内联复刻成 searchfuse 的抓页引擎。
// 宿主那个包只导出插件、不导出内部类，所以这里按 docs/native-fetch-reference.md
// 的行为清单复刻，而不是 import 它（import 一个不导出的类也做不到）。
//
// 三条最容易做错的语义，全文都围绕它们：
// 1. 非 2xx 是结果不是错误，statusCode 原样返回；
// 2. 只跟随同源重定向，跨域直接报错并让调用方直接请求那个 URL；
// 3. Content-Length 声明超限立即拒绝，流式读超限只截断。
import { assertFetchTarget, assertLocalResolvedTarget } from '../fetchTarget.ts';
import { formatErrorWithCause } from '../util/errorCause.ts';
import { redactSecrets } from '../util/redact.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import type { EngineFetchOptions, EngineFetchOutput, SearchEngine } from './index.ts';

/** 响应字节上限：Content-Length 声明值超过它直接拒绝，流式读到它只截断。 */
const MAX_BYTES = 2_000_000;
/** 解码后的字符上限：超过就按字符截断，同样置 truncated。 */
const MAX_CHARS = 50_000;
/** 重定向跳数上限。 */
const MAX_REDIRECTS = 4;
/** 调用方没给 timeoutMs 时使用的默认截止时间。 */
const DEFAULT_TIMEOUT_MS = 20_000;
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
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } catch (error) {
    throw transportError(error, timeoutMs, callerSignal);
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
 * 按 content-type 的 charset 解码。正文被字节上限截断时是半截数据，
 * 末位可能正好是半个多字节字符，这时只能宽松解码；完整正文用严格模式，
 * 坏字节明确报错而不是产出乱码。认不出的 charset 直接报错。
 */
function decodeBody(bytes: Uint8Array, charset: string, partial: boolean): string {
  const label = charset === '' ? 'utf-8' : charset;
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(label, { fatal: !partial });
  } catch (error) {
    throw new Error(`不支持的字符编码 ${label}。`, { cause: error });
  }
  try {
    return decoder.decode(bytes);
  } catch (error) {
    throw new Error(`响应正文无法按 ${label} 解码。`, { cause: error });
  }
}

async function readResponse(
  response: Response,
  finalUrl: URL,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<EngineFetchOutput> {
  const contentType = response.headers.get('content-type') ?? '';
  const kind = classifyContentType(contentType);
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
    current = assertFetchTarget(current.href, { requester: 'local', allowPrivateNetwork });
    await assertLocalResolvedTarget(current, allowPrivateNetwork);
    let response: Response;
    try {
      // redirect: 'manual' 是刻意的：跳转必须由我们自己判定同源，不能交给 fetch 自动跟。
      response = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: { 'user-agent': USER_AGENT, accept: ACCEPT },
      });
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

    return await readResponse(response, current, timeoutMs, callerSignal);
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
    const url = assertFetchTarget(input, {
      requester: 'local',
      allowPrivateNetwork,
    });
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
