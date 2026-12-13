// 云端抓页引擎（firecrawl、keenable）共用的「目标是否私有/reserved」预检。
//
// 为什么必须预检：云端爬虫够不到内网地址，把内网 URL 发出去既无意义，又把
// 内网拓扑泄露给了第三方。所以 allowPrivateNetwork 关闭时，这类目标连请求都
// 不该发出去。
//
// 判据本体已收进 src/fetchTarget.ts（云端与本地引擎共用那一份唯一表）；
// 这里只保留原有的导出名作为薄壳，避免 firecrawl.ts / keenable.ts 调用面断裂。
import { isIP } from 'node:net';
import { assertFetchTarget, isPrivateHostname } from '../fetchTarget.ts';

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
 * 云端抓页引擎的统一入口门禁。入参是已解析的 URL，所以凭据与协议这两条
 * 不依赖调用方先走 normalizeFetchUrl：无论从哪个入口来都拦得住。
 */
export function assertCloudFetchTarget(url: URL, allowPrivateNetwork: boolean): void {
  if (url.username || url.password) {
    throw new Error('Refusing to send URL-embedded credentials to a cloud fetcher.');
  }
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
  return assertFetchTarget(input, { allowPrivateNetwork: true });
}
