// Which system HTTP proxy a request should use, read from the conventional
// http_proxy / https_proxy / no_proxy variables (either case). Shared by the
// local page fetch and every engine API call, so both honor one NO_PROXY.
function firstNonEmpty(values: Array<string | undefined>): string | null {
  for (const value of values) {
    if (value === undefined) {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed !== '') {
      return trimmed;
    }
  }
  return null;
}

function proxyUriForProtocol(protocol: string, env: NodeJS.ProcessEnv): string | null {
  if (protocol === 'http:') {
    return firstNonEmpty([env.http_proxy, env.HTTP_PROXY]);
  }
  if (protocol === 'https:') {
    return firstNonEmpty([env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY]);
  }
  return null;
}

function urlPort(url: URL): number {
  if (url.port) {
    return Number.parseInt(url.port, 10);
  }
  return url.protocol === 'https:' ? 443 : 80;
}

/** `URL.hostname` 对 IPv6 带方括号，no_proxy 条目两种写法都有；比较前统一去掉。 */
function stripIpv6Brackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * 拆一条 no_proxy 条目：主机（已去方括号、小写）与可选端口。
 *
 * 三种形态，顺序不能反：
 * - 方括号 IPv6：`[::1]`、`[::1]:3000`；
 * - 无方括号、含多个冒号：整体是 IPv6 主机（`::1`、`2001:db8::1`），不拆端口。
 *   按 host:port 拆会把 `::1` 拆成主机 ':' 加端口 1，条目于是永不命中；
 * - 其余（主机名、IPv4、`host:port`）：按最后一个冒号拆。
 */
function parseNoProxyEntry(part: string): { host: string; port?: number } {
  const bracketed = part.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracketed) {
    const host = bracketed[1]!.toLowerCase();
    return bracketed[2] === undefined
      ? { host }
      : { host, port: Number.parseInt(bracketed[2], 10) };
  }
  if ((part.match(/:/g) ?? []).length > 1) {
    return { host: part.toLowerCase() };
  }
  const parsed = part.match(/^(.+):(\d+)$/);
  if (parsed) {
    return { host: parsed[1]!.toLowerCase(), port: Number.parseInt(parsed[2]!, 10) };
  }
  return { host: part.toLowerCase() };
}

function isExcludedByNoProxy(url: URL, env: NodeJS.ProcessEnv): boolean {
  const raw = env.no_proxy ?? env.NO_PROXY;
  if (raw === undefined) {
    return false;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return false;
  }
  if (trimmed === '*') {
    return true;
  }

  const hostname = stripIpv6Brackets(url.hostname).toLowerCase();
  const port = urlPort(url);

  for (const part of trimmed.split(/[,\s]/)) {
    if (!part) {
      continue;
    }
    if (part === '*') {
      return true;
    }
    const { host: entryHostRaw, port: entryPort } = parseNoProxyEntry(part);
    const entryHost = entryHostRaw.replace(/^\*?\./, '');
    if (entryPort !== undefined && entryPort !== port) {
      continue;
    }
    if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

/** Which system HTTP proxy to use for this URL, or null to go direct. */
export function resolveProxyForUrl(url: URL, env: NodeJS.ProcessEnv): string | null {
  const proxyUrl = proxyUriForProtocol(url.protocol, env);
  if (!proxyUrl) {
    return null;
  }
  if (isExcludedByNoProxy(url, env)) {
    return null;
  }
  return proxyUrl;
}
