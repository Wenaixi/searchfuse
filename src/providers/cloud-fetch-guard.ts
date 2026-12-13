// 云端抓页引擎（firecrawl、keenable）共用的「目标是否可抓」入口门禁。
//
// 为什么必须预检：云端爬虫够不到内网地址，把内网 URL 发出去既无意义，又把
// 内网拓扑泄露给了第三方；把带凭据的 URL 发出去则等于把密码送给它。所以这三条
// 必须在请求发出之前判完。
//
// 判据本体仍只有一份，在 src/fetchTarget.ts（云端与本地引擎共用）。本文件不再
// 持有任何独立判据，只做「身份是云端」这一层的入口收口：调用 assertFetchTarget
// 一次即完成协议、凭据、私有网段三判，没有第二条能绕开私有网段的路径。
import { isIP } from 'node:net';
import { assertFetchTarget, isPrivateHostname, type TargetPolicy } from '../fetchTarget.ts';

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
 * 这个目标是不是天生就该留在本机：localhost 类主机名、`.local`/`.internal`
 * 后缀，或者 URL 里写死的私有/保留 IP。只读 URL 本身，不读 DNS。
 */
export function isLocalOrPrivateTarget(url: URL): boolean {
  return isPrivateHostname(url.hostname);
}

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
 * 旧签名的兼容入口：入参是已解析的 URL。保留只为调用面不断裂，实现退化成
 * 一行委托，判定口径与新入口完全同一份。
 */
export function assertCloudFetchTarget(url: URL, allowPrivateNetwork: boolean): void {
  assertCloudTarget(url.href, { allowPrivateNetwork });
}
