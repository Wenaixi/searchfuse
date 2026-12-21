// 云端抓页引擎（firecrawl、keenable）共用的「目标是否可抓」入口门禁。
//
// 为什么必须预检：云端爬虫够不到内网地址，把内网 URL 发出去既无意义，又把
// 内网拓扑泄露给了第三方；把带凭据的 URL 发出去则等于把密码送给它。所以这三条
// 必须在请求发出之前判完。
//
// 云端不需要连接（爬虫自己连），但需要防主机名外泄：同步判据只认字面 IP 与
// 受限后缀，`http://wiki.corp.example` 这类只在内网解析的域名要再走一遍本地
// DNS 预检（assertCloudResolvedTarget）。
//
// 判据本体仍只有一份，在 src/fetchTarget.ts（云端与本地引擎共用）。本文件不再
// 持有任何独立判据，只做「身份是云端」这一层的入口收口：调用 assertFetchTarget
// 一次即完成协议、凭据、私有网段三判，没有第二条能绕开私有网段的路径。
import { isIP } from 'node:net';
import {
  assertFetchTarget,
  isPrivateHostname,
  resolveLocalTarget,
  type TargetPolicy,
} from '../fetchTarget.ts';

/**
 * 地址是否私有/保留。保持旧语义：认不出的输入一律视为不可信（fail-closed）。
 *
 * 不能直接别名到 `isPrivateHostname`：那个函数对 `example.com` 这类主机名返回
 * false，别名过来就会把 deny 名单的方向反过来变成 fail-open。这里只接受 IP
 * 字面量，其余一律拦。
 */
export function isPrivateAddress(address: string): boolean {
  const normalized = address.trim().toLowerCase();
  if (isIP(normalized) === 0) return true;
  return isPrivateHostname(normalized);
}

/**
 * 云端引擎的硬策略：私有/保留目标一律不发。
 *
 * `allowPrivateNetwork` 是给**本地**抓取器的开关（本地引擎真的能连内网），
 * 对云端引擎没有意义：第三方爬虫够不到内网地址，发出去只有泄露。所以这里
 * 不读用户配置，永远是关闭。
 */
export const CLOUD_TARGET_POLICY: TargetPolicy = { allowPrivateNetwork: false };

/**
 * 云端抓页目标的唯一入口：一次调用同时做协议、凭据、私有网段三判。
 *
 * 返回解析后的 URL。任何一条判据不通过都抛错，所以单次调用不存在 fail-open
 * 路径——不需要调用方再记得补第二道门。私有网段被拒时的消息由
 * `fetchTarget.blockedAddressError` 统一给出，这里不另写一句。
 */
export function assertCloudTarget(input: string, policy: TargetPolicy): URL {
  return assertFetchTarget(input, policy);
}

/**
 * 云端抓页的 DNS 预检：主机名先在本地解析一遍，解析结果落在私有/保留段就拒绝。
 *
 * 同步的 assertCloudTarget 只能认出字面 IP 与受限主机名后缀；`http://wiki.corp.example`
 * 这类只在内网解析的域名会原样发给第三方爬虫，等于把内网拓扑交出去。云端不需要
 * 连接，但需要这一步防止主机名外泄。
 *
 * 内部先跑一次同步判据：单独调用本函数也是一道完整的门，而不是「必须先调
 * assertCloudTarget」的两步舞。字面 IP 已由同步判据判定，`resolveLocalTarget`
 * 对它们直接返回、不再查 DNS。
 *
 * 解析失败或空记录按 fail-closed 拒绝，与 fetchTarget 的既定纪律一致：fake-IP
 * 部署下解析总会成功，普通部署下本地 DNS 也是上网的前提。
 */
export async function assertCloudResolvedTarget(url: URL): Promise<void> {
  assertFetchTarget(url.href, CLOUD_TARGET_POLICY);
  await resolveLocalTarget(url, CLOUD_TARGET_POLICY);
}

/**
 * 旧签名的兼容入口：入参是已解析的 URL。保留只为调用面不断裂，实现退化成
 * 一行委托，判定口径与新入口完全同一份。
 *
 * 第二个入参被刻意忽略：它是**本地**抓取器的开关，云端引擎永远够不到内网，
 * 透传它只会让一个开着 allowPrivateNetwork 的调用方把内网 URL 发给第三方。
 * 签名保留（参数名加下划线）是为了外部调用者不必改编译。
 */
export function assertCloudFetchTarget(url: URL, _allowPrivateNetwork: boolean): void {
  assertCloudTarget(url.href, CLOUD_TARGET_POLICY);
}
