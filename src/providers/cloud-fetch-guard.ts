// 云端抓页引擎（firecrawl、keenable）共用的「目标是否私有/reserved」预检。
//
// 为什么必须预检：云端爬虫够不到内网地址，把内网 URL 发出去既无意义，又把
// 内网拓扑泄露给了第三方。所以 allowPrivateNetwork 关闭时，这类目标连请求都
// 不该发出去。
//
// 只做本地判定，不发 DNS 查询：这是抓页入口处的廉价门禁，不是 SSRF 的完整
// 防线。判定口径与被删除的 src/providers/http/network.ts 保持一致——那里
// 的 isLiteralReservedTarget 就是给云端引擎用的同一套语义。
import { isIP } from 'node:net';

/** 天生指向本机或云元数据的主机名，任何情况下都不该交给云端爬虫。 */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.amazonaws.com',
  'metadata.azure.internal',
]);

/** 私有与保留的 IPv4 网段。 */
const PRIVATE_IPV4_RANGES: Array<[string, string]> = [
  ['0.0.0.0', '0.255.255.255'], // 本网络
  ['10.0.0.0', '10.255.255.255'], // 私有
  ['100.64.0.0', '100.127.255.255'], // 运营商级 NAT
  ['127.0.0.0', '127.255.255.255'], // 回环
  ['169.254.0.0', '169.254.255.255'], // 链路本地
  ['172.16.0.0', '172.31.255.255'], // 私有
  ['192.0.0.0', '192.0.0.255'], // IETF 协议分配
  ['192.168.0.0', '192.168.255.255'], // 私有
  ['198.18.0.0', '198.19.255.255'], // 基准测试
  ['224.0.0.0', '239.255.255.255'], // 组播
  ['240.0.0.0', '255.255.255.255'], // 保留
];

function ipv4ToNumber(address: string): number {
  return address
    .split('.')
    .reduce((acc, part) => (acc << 8) + Number.parseInt(part, 10), 0) >>> 0;
}

function inIpv4Range(address: string, start: string, end: string): boolean {
  const value = ipv4ToNumber(address);
  return value >= ipv4ToNumber(start) && value <= ipv4ToNumber(end);
}

function isPrivateIpv4(address: string): boolean {
  return PRIVATE_IPV4_RANGES.some(([start, end]) => inIpv4Range(address, start, end));
}

/** 把 IPv6 展开成 8 组 16 位整数；失败返回 null。 */
function expandIpv6(address: string): number[] | null {
  const withoutScope = address.split('%')[0];
  const halves = withoutScope.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0) {
    return null;
  }
  const groups = [
    ...head,
    ...Array.from({ length: halves.length === 2 ? fill : 0 }, () => '0'),
    ...tail,
  ];
  if (groups.length !== 8) {
    return null;
  }
  const parsed = groups.map((group) => Number.parseInt(group, 16));
  return parsed.some((value) => !Number.isFinite(value) || value < 0 || value > 0xffff)
    ? null
    : parsed;
}

/** ::1、::、fc00::/7、fe80::/10 等本地/保留 IPv6。 */
function isPrivateIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) {
    // 解析不了就当私有：预检宁可误拒，也不能把可疑目标发给云端。
    return true;
  }
  const allZeroPrefix = groups.slice(0, 7).every((group) => group === 0);
  // :: 与 ::1
  if (allZeroPrefix) {
    return true;
  }
  // IPv4 映射地址 ::ffff:a.b.c.d
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const mapped = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
    return isPrivateIpv4(mapped);
  }
  // fc00::/7 唯一本地地址
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return true;
  }
  // fe80::/10 链路本地
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return true;
  }
  return false;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  const family = isIP(normalized);
  if (family === 4) {
    return isPrivateIpv4(normalized);
  }
  if (family === 6) {
    return isPrivateIpv6(normalized);
  }
  return true;
}

/**
 * 这个目标是不是天生就该留在本机：localhost 类主机名、`.local`/`.internal`
 * 后缀，或者 URL 里写死的私有/保留 IP。只读 URL 本身，不读 DNS。
 */
export function isLocalOrPrivateTarget(url: URL): boolean {
  const hostname = stripIpv6Brackets(url.hostname).trim().toLowerCase();
  if (!hostname) {
    return true;
  }
  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')) {
    return true;
  }
  if (hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    return true;
  }
  if (isIP(hostname) > 0) {
    return isPrivateAddress(hostname);
  }
  return false;
}

/**
 * 云端抓页引擎的统一入口门禁：目标私有且未放行时抛错，调用方据此跳过该引擎
 * （不发请求）。
 */
export function assertCloudFetchTarget(url: URL, allowPrivateNetwork: boolean): void {
  if (allowPrivateNetwork) {
    return;
  }
  if (isLocalOrPrivateTarget(url)) {
    throw new Error(
      `Refusing to send the private or reserved target ${url.hostname} to a cloud fetcher. Set allowPrivateNetwork to permit it, or use the local engine instead.`,
    );
  }
}

/** 抓页目标的标准校验：只接受 http/https，且不允许 URL 内嵌凭据。 */
export function normalizeFetchUrl(input: string): URL {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Fetch URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http/https URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL with embedded credentials is not allowed.');
  }
  return parsed;
}
