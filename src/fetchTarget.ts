// 抓取目标的唯一判据模块：云端引擎（firecrawl、keenable）与本地引擎（native）
// 共用同一份「这个目标能不能抓」的判断，避免两处平行实现再次漂移。
//
// 三条口径由云端与本地共用：
// 1. 只接受 http/https，URL 不能内嵌凭据，长度不得超过 2048；
// 2. 本机与云元数据类主机名、云元数据地址始终拒绝（不受 allowPrivateNetwork 影响）；
//    主机名先归一化（小写、去 IPv6 方括号、去末尾的点），受限名单按归一化结果判；
// 3. allowPrivateNetwork 关闭时拒绝私有/保留网段；字面地址直接判，
//    本地引擎用 resolveLocalTarget 解析一次 DNS、逐条判完后把同一批地址交给
//    连接层钉定；解析失败或没有记录一律拒绝（fail-closed）。
//
// 这里没有「requester」这类身份字段：调用哪个函数就已经表达了身份差异
// （同步的 assertFetchTarget 只管 URL，异步的 resolveLocalTarget 补 DNS）。
//
// 为什么云端也要拒凭据：把带凭据的 URL 交给第三方爬虫等于把密码送给它。
//
// 连接钉定由本地引擎完成：每跳用 undici Agent 的 connect.lookup 只返回这里
// 校验过的记录，不再交给连接层做第二次 DNS 解析。代理 / fake-IP 部署下若
// 由代理解析域名，见 docs/native-fetch-reference.md 与 CHANGELOG 的边界说明。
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
 *
 * IPv6 侧的 NAT64（64:ff9b::/96）是整段拦截的保守选择：这段的唯一用途就是
 * 把 IPv6 连接转成 IPv4，内嵌的目标完全可能是内网地址，而只判前缀分不出
 * 是哪一种。纯 IPv6 网络要用 NAT64 访问公网 IPv4 时，用 allowPrivateNetwork
 * 显式放行，与访问其它私有目标的方式一致。
 */
const PRIVATE_RANGES = buildPrivateRanges();

/**
 * 云元数据端点：它们返回的不是网页，而是云账号的临时凭据。
 *
 * 这些地址本来就落在私有网段里（169.254/16、fc00::/7、100.64/10），所以
 * allowPrivateNetwork 一开就会被顺带放行——这正是要单独拦的原因：那个开关
 * 的语义是「允许访问内网」，不是「允许把云凭据交出去」。
 *
 * 用 BlockList 而不是字符串集合：它会把 IPv6 的等价写法（大小写、零压缩）
 * 归一后再比较，`[fd00:0ec2::254]` 与 `[fd00:ec2::254]` 判为同一个地址。
 *
 * 来源：
 * - 169.254.169.254：AWS / GCP / Azure / OpenStack 共用的 IMDS 地址；
 * - fd00:ec2::254：AWS 的 IPv6 IMDS 地址；
 * - 169.254.170.2：AWS ECS 任务元数据（容器凭据端点）；
 * - 100.100.100.200：阿里云元数据服务。
 */
const METADATA_ADDRESSES = buildMetadataAddresses();

function buildMetadataAddresses(): BlockList {
  const list = new BlockList();
  for (const address of ['169.254.169.254', '169.254.170.2', '100.100.100.200']) {
    list.addAddress(address, 'ipv4');
  }
  list.addAddress('fd00:ec2::254', 'ipv6');
  return list;
}

/** 地址是否是云元数据端点。只认 IP 字面量，主机名走 BLOCKED_HOSTNAMES。 */
function isMetadataAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return METADATA_ADDRESSES.check(address, 'ipv4');
  if (family === 6) return METADATA_ADDRESSES.check(address, 'ipv6');
  return false;
}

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
    // 未指定地址、::1 与整个 IPv4 兼容段（::/96，例如 ::127.0.0.1）。
    ['::', 96],
    ['64:ff9b::', 96], // NAT64：内嵌 IPv4，等价于换了写法的 IPv4 目标
    ['2002::', 16], // 6to4：内嵌 IPv4
    ['fc00::', 7], // 唯一本地地址
    ['fe80::', 10], // 链路本地
    ['fec0::', 10], // 已弃用的站点本地（仍可能出现在旧配置里）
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

/** 主机名归一化：去 IPv6 方括号、去首尾空白、小写、去末尾的点。 */
export function normalizeHostname(hostname: string): string {
  return stripIpv6Brackets(hostname).trim().toLowerCase().replace(/\.+$/, '');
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
 *
 * 信任边界（本机只看得到占位地址、真实目标由代理解析）见
 * docs/native-fetch-reference.md 的「fake-IP 与私有网段护栏」一节。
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

function metadataAddressError(target: string): Error {
  return new Error(
    `云元数据地址已被阻止：${target}。它可能泄露云账号凭据，allowPrivateNetwork 也不能放行。`,
  );
}

/** 主机名是否属于私网/保留段（合并后的唯一表）。 */
export function isPrivateHostname(hostname: string): boolean {
  const normalized = normalizeHostname(hostname);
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
  const normalizedHost = normalizeHostname(parsed.hostname);
  if (isBlockedHostname(normalizedHost)) {
    throw new Error(`拒绝访问受限主机：${normalizedHost}。`);
  }
  // 元数据端点必须在 allowPrivateNetwork 的早退之前判：它为访问内网而打开，
  // 而元数据地址恰好也在私有段里，晚一步判就会被一起放行。
  if (isMetadataAddress(normalizedHost)) {
    throw metadataAddressError(normalizedHost);
  }
  // 域名去尾点后写回：后续连接钉定、重定向同源比较与错误消息都使用同一形态；
  // IPv6 字面量保留 URL 的方括号形态，不在这里重写。
  if (isIP(normalizedHost) === 0 && parsed.hostname !== normalizedHost) {
    parsed.hostname = normalizedHost;
  }
  if (policy.allowPrivateNetwork) {
    return parsed;
  }
  if (isPrivateHostname(normalizedHost)) {
    throw blockedAddressError(normalizedHost);
  }
  return parsed;
}

/**
 * 抓取目标的 DNS 解析预检：主机名先解析，逐条判完返回已校验记录。
 *
 * 本地引擎用它把已校验记录钉到连接层；云端引擎不连接，只用它防主机名外泄
 * （见 cloud-fetch-guard 的 assertCloudResolvedTarget）。字面 IP 已由
 * assertFetchTarget 判过，这里对字面 IP 直接返回它自身，不再查 DNS。
 * 解析失败或没有记录一律抛错（fail-closed）：不再把「没查到」当成「可以连」。
 */
export async function resolveLocalTarget(
  url: URL,
  policy: TargetPolicy,
): Promise<Array<{ address: string; family: number }>> {
  const hostname = normalizeHostname(url.hostname);
  const literalFamily = isIP(hostname);
  if (literalFamily > 0) return [{ address: hostname, family: literalFamily }];

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法解析抓取目标主机 ${hostname}：${detail}`, { cause: error });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`无法解析抓取目标主机 ${hostname}：没有可用的地址记录。`);
  }
  // 元数据地址即使开了 allowPrivateNetwork 也拒绝：开关放行的是内网服务，
  // 不是云凭据端点。其它私有段在开关打开时不再判。
  const blocked = records.find((record) => {
    if (isMetadataAddress(record.address)) return true;
    return (
      !policy.allowPrivateNetwork &&
      !isFakeIpPoolAddress(record.address) &&
      isReservedAddress(record.address)
    );
  });
  if (blocked) {
    throw isMetadataAddress(blocked.address)
      ? metadataAddressError(`${hostname} -> ${blocked.address}`)
      : blockedAddressError(`${hostname} -> ${blocked.address}`);
  }
  return records;
}

/** 本地引擎的 DNS 预检兼容入口：只判不连，返回值保持 void。 */
export async function assertLocalResolvedTarget(url: URL, policy: TargetPolicy): Promise<void> {
  await resolveLocalTarget(url, policy);
}
