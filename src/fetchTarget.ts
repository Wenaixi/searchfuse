// 抓取目标的唯一判据模块：云端引擎（firecrawl、keenable）与本地引擎（native）
// 共用同一份「这个目标能不能抓」的判断，避免两处平行实现再次漂移。
//
// 三条口径由云端与本地共用：
// 1. 只接受 http/https，URL 不能内嵌凭据，长度不得超过 2048；
// 2. 本机与云元数据类主机名始终拒绝；
// 3. allowPrivateNetwork 关闭时拒绝私有/保留网段；字面地址直接判，
//    本地引擎再用 assertLocalResolvedTarget 解析一次 DNS 并把每个结果都判一遍。
//
// 这里没有「requester」这类身份字段：调用哪个函数就已经表达了身份差异
// （同步的 assertFetchTarget 只管 URL，异步的 assertLocalResolvedTarget 补 DNS）。
//
// 为什么云端也要拒凭据：把带凭据的 URL 交给第三方爬虫等于把密码送给它。
//
// ponytail: 这里只做预检、不把连接钉到解析出的 IP，理论上存在「检查之后、
// 连接之前」的 DNS 重绑定窗口。要堵死它得像旧 httpFetch 那样用 undici Agent
// 把 socket 钉住；当前先保住字面地址与常见解析结果这一层。
import * as dns from 'dns/promises';
import { BlockList, isIP } from 'node:net';

export interface TargetPolicy {
  allowPrivateNetwork: boolean;
}

/**
 * URL 长度上限，与宿主抓页契约一致。
 *
 * 这是有意的行为变更：旧的云端实现没有长度限制，统一到同一个上限后
 * 云端与本地对超长 URL 的判定一致。超长 URL 一律拒绝，不做截断。
 */
const MAX_URL_LENGTH = 2048;

/** 天生指向本机或云元数据的主机名，任何情况下都不该访问。 */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.amazonaws.com',
  'metadata.azure.internal',
]);

/**
 * 私有与保留网段表。交给标准库的 BlockList 而不是手写位运算：它认得 IPv4 与
 * IPv6 字面量，也认得 ::ffff:127.0.0.1 这种映射形式。
 *
 * IPv4 部分是两份旧表的并集：云端的 240.0.0.0/4 已由 224.0.0.0/3（224-255）
 * 数值覆盖，显式列出会重复，所以统一写成 CIDR；192.0.0.0/24 与 224.0.0.0/3
 * 是原先只有本地表才有的项，必须保留。
 */
const PRIVATE_RANGES = buildPrivateRanges();

function buildPrivateRanges(): BlockList {
  const list = new BlockList();
  const ipv4: Array<[string, number]> = [
    ['0.0.0.0', 8], // 本网络
    ['10.0.0.0', 8], // 私有
    ['100.64.0.0', 10], // 运营商级 NAT
    ['127.0.0.0', 8], // 回环
    ['169.254.0.0', 16], // 链路本地
    ['172.16.0.0', 12], // 私有
    ['192.0.0.0', 24], // IETF 协议分配
    ['192.168.0.0', 16], // 私有
    ['198.18.0.0', 15], // 基准测试 / 代理 fake-IP 占位段
    ['224.0.0.0', 3], // 组播 224-239 与保留 240-255，即包含云端的 240/4
  ];
  const ipv6: Array<[string, number]> = [
    ['::', 112], // 未指定地址与 ::1，以及 ::/112 内的一小段保留值
    ['fc00::', 7], // 唯一本地地址
    ['fe80::', 10], // 链路本地
    ['ff00::', 8], // 组播
    ['2001:db8::', 32], // 文档保留段
  ];
  for (const [network, prefix] of ipv4) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of ipv6) list.addSubnet(network, prefix, 'ipv6');
  return list;
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** 受限主机名：本机别名、云元数据端点，以及 .localhost/.local/.internal 后缀。 */
function isBlockedHostname(normalized: string): boolean {
  if (normalized === '') return true;
  if (BLOCKED_HOSTNAMES.has(normalized)) return true;
  return (
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  );
}

/** 地址是否落在私有/保留网段。认不出的地址按私有处理，宁可多拦。 */
function isReservedAddress(address: string): boolean {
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

function blockedAddressError(target: string): Error {
  return new Error(
    `私有或保留网段目标已被阻止：${target}。访问本机或内网需要显式开启 allowPrivateNetwork。`,
  );
}

/** 主机名是否属于私网/保留段（合并后的唯一表）。 */
export function isPrivateHostname(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).trim().toLowerCase();
  if (isBlockedHostname(normalized)) return true;
  if (isIP(normalized) > 0) return isReservedAddress(normalized);
  return false;
}

/**
 * 校验并归一化一个抓取目标；不合法时抛出。
 *
 * 注意：这里只做 URL 层面的判定，不发 DNS 查询。本地引擎的解析预检由
 * `assertLocalResolvedTarget` 补上——同步函数做不到 DNS。
 */
export function assertFetchTarget(input: string, policy: TargetPolicy): URL {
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
  if (parsed.username || parsed.password) {
    throw new Error('不允许 URL 内嵌凭据（credentials）。');
  }

  // 归一化后的主机名这里要用三次（受限主机名判定、错误消息、私有网段判定），
  // 只算一次，免得三处各写一遍同样的表达式。
  const normalizedHost = stripIpv6Brackets(parsed.hostname).trim().toLowerCase();
  if (isBlockedHostname(normalizedHost)) {
    throw new Error(`拒绝访问受限主机：${normalizedHost}。`);
  }
  if (policy.allowPrivateNetwork) {
    return parsed;
  }
  if (isPrivateHostname(normalizedHost)) {
    throw blockedAddressError(normalizedHost);
  }
  return parsed;
}

/** 只判定不告惩，供测试与预检用。同样不发 DNS 查询。 */
export function isFetchTargetAllowed(input: string, policy: TargetPolicy): boolean {
  try {
    assertFetchTarget(input, policy);
    return true;
  } catch {
    return false;
  }
}

/**
 * 本地引擎的 DNS 解析预检：主机名先解析，再把每个解析结果都判一遍。
 *
 * 云端爬虫够不到内网，所以云端不需要这一步；字面 IP 已由 assertFetchTarget 判过，
 * 这里只处理主机名。解析失败不在这里拦：真正的取数错误由 fetch 报，消息更有用。
 */
export async function assertLocalResolvedTarget(url: URL, policy: TargetPolicy): Promise<void> {
  if (policy.allowPrivateNetwork) return;
  const hostname = stripIpv6Brackets(url.hostname);
  if (isIP(hostname) > 0) return;

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    return;
  }
  const blocked = records.find(
    (record) => !isFakeIpPoolAddress(record.address) && isReservedAddress(record.address),
  );
  if (blocked) throw blockedAddressError(`${hostname} -> ${blocked.address}`);
}
