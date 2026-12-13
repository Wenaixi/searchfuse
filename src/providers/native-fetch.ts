// native：把宿主 dsh-web-fetch-http 的本地抓取行为内联复刻成 searchfuse 的抓页引擎。
// 宿主那个包只导出插件、不导出内部类，所以这里按 docs/native-fetch-reference.md
// 的行为清单复刻，而不是 import 它（import 一个不导出的类也做不到）。
//
// 三条最容易做错的语义，全文都围绕它们：
// 1. 非 2xx 是结果不是错误，statusCode 原样返回；
// 2. 只跟随同源重定向，跨域直接报错并让调用方直接请求那个 URL；
// 3. Content-Length 声明超限立即拒绝，流式读超限只截断。
import * as dns from 'dns/promises';
import { BlockList, isIP } from 'node:net';
import { formatErrorWithCause } from '../util/errorCause.ts';
import { redactSecrets } from '../util/redact.ts';
import { timeoutOrCancel } from '../util/timeoutOrCancel.ts';
import type { EngineFetchOptions, EngineFetchOutput, SearchEngine } from './index.ts';

/** URL 长度上限，与宿主一致。 */
const MAX_URL_LENGTH = 2048;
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

/** 永不值得访问的主机名：本机、云元数据端点、局域网别名。 */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.amazonaws.com',
  'metadata.azure.internal',
]);

/**
 * 私有与保留网段表。交给标准库的 BlockList 而不是手写位运算：
 * 它认得 IPv4 与 IPv6 字面量，也认得 ::ffff:127.0.0.1 这种映射形式。
 */
const PRIVATE_RANGES = buildPrivateRanges();

function buildPrivateRanges(): BlockList {
  const list = new BlockList();
  const ipv4: Array<[string, number]> = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['224.0.0.0', 3],
  ];
  const ipv6: Array<[string, number]> = [
    ['::1', 128],
    ['fc00::', 7],
    ['fe80::', 10],
    ['ff00::', 8],
    ['2001:db8::', 32],
  ];
  for (const [network, prefix] of ipv4) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of ipv6) list.addSubnet(network, prefix, 'ipv6');
  return list;
}

/** IP 是否落在私有或保留网段。认不出的地址按私有处理，宁可多拦。 */
function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return PRIVATE_RANGES.check(address, 'ipv4');
  if (family === 6) return PRIVATE_RANGES.check(address, 'ipv6');
  return true;
}

/**
 * 198.18.0.0/15 是 Clash 这类代理的 fake-IP 占位段：DNS 把它答成这个网段的地址，
 * 只是为了让连接交给代理，并不代表目标真的在内网。所以只有「DNS 解析出来的」
 * 这个网段才放行；URL 里直接写死的 198.18.x.x 仍然按私有拦截。
 */
function isFakeIpPoolAddress(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const parts = address.split('.').map((part) => Number.parseInt(part, 10));
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  if (normalized === '') return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return (
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  );
}

/** 抓取 URL 的合法性：非空、长度上限、只允许 http/https。 */
function normalizeFetchUrl(input: string): URL {
  const trimmed = input.trim();
  if (trimmed === '') {
    throw new Error('抓取 URL 不能为空。');
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new Error(`抓取 URL 过长（${trimmed.length} 个字符，上限 ${MAX_URL_LENGTH}）。`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 URL：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('只支持 http/https 的 URL。');
  }
  return parsed;
}

/**
 * 目标是否可访问。allowPrivateNetwork 关闭时拒绝私有网段：字面 IP 直接判，
 * 主机名先解析再判每一个地址。
 *
 * ponytail: 这里只做预检、不把连接钉到解析出的 IP，理论上存在「检查之后、
 * 连接之前」的 DNS 重绑定窗口。要堵死它得像旧 httpFetch 那样用 undici Agent
 * 把 socket 钉住；当前先保住字面地址与常见解析结果这一层。
 */
async function assertTargetAllowed(url: URL, allowPrivateNetwork: boolean): Promise<void> {
  const hostname = stripIpv6Brackets(url.hostname);
  if (isBlockedHostname(hostname)) {
    throw new Error(`拒绝访问受限主机：${hostname}。`);
  }
  if (allowPrivateNetwork) return;

  if (isIP(hostname) > 0) {
    if (isPrivateAddress(hostname)) throw privateBlockedError(hostname);
    return;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    // 解析不出来就不在这里拦：真正的取数错误由 fetch 报，消息更有用。
    return;
  }
  const blocked = records.find(
    (record) => !isFakeIpPoolAddress(record.address) && isPrivateAddress(record.address),
  );
  if (blocked) throw privateBlockedError(`${hostname} -> ${blocked.address}`);
}

function privateBlockedError(target: string): Error {
  return new Error(
    `私有网段目标已被阻止：${target}。访问本机或内网需要显式开启 allowPrivateNetwork。`,
  );
}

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
    await assertTargetAllowed(current, allowPrivateNetwork);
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
    const url = normalizeFetchUrl(input);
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
