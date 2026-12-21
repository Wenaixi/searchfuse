// MCP server 的健康检查：判断「这个 server 现在能用吗」。
//
// 为什么需要它：注册一个连不上的 MCP server 的代价是，模型每次想用它都会
// 等超时。比「没有这个工具」更糟——后者模型会直接换个办法。
//
// 设计要点：
//
// - **探测有缓存**：`hosts sync` 或宿主启动时各探一次，结果落盘 5 分钟内复用。
//   没有缓存的话，同一个坏 server 会在每次启动时拖住 3 秒。
// - **失败不抛错**：探测的答案是「能用 / 不能用 / 不知道」，不是异常。
//   调用方据此决定注册哪一个，而不是让整次启动失败。
// - **超时短**：握手只是几次 HTTP 往返，3 秒还没回应就是连不上。

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { McpConnection, type McpServerConfig } from './protocol.ts';
import { maskUrlCredentials, redactSecrets } from '../util/redact.ts';

/** 单次探测的握手超时。 */
const PROBE_TIMEOUT_MS = 3_000;

/** 探测结果的复用时长。5 分钟足够避免重复探测，又不至于让结果过时太久。 */
const CACHE_TTL_MS = 5 * 60 * 1000;

/** 一个 server 的健康结论。 */
export interface McpHealth {
  ok: boolean;
  /** 不可用时的原因；可用时为 undefined。 */
  reason?: string;
  /** 结论产生的时间（epoch ms）。 */
  checkedAt: number;
  /** 是否来自缓存。 */
  fromCache: boolean;
  /**
   * 得出结论时的连接形状指纹（见 shapeOf）。
   *
   * 缓存原先只按 server 名做键，改完 url/headers/proxy 后 5 分钟内仍复用
   * 旧结论，而且没有任何提示。带上指纹后，形状一变就不再命中。
   */
  shape?: string;
}

/** 缓存文件的位置。与配置分离：它是可以随时删掉的缓存。 */
export function mcpHealthPath(): string {
  return path.join(os.homedir(), '.searchfuse', 'mcp-health.json');
}

/**
 * 把配置里的一条 MCP server 条目收敛成探测用的连接配置。
 *
 * 探测必须带与真正注册时相同的连接参数。早先 `hosts sync` 只构造
 * `{transport, url, timeoutMs}`，丢掉 headers 与 proxy：需要鉴权的服务端
 * 永远探测失败，随后从 omp 配置里被剔除，用户除了 `--skip-mcp-probe`
 * 没有别的自救办法。
 */
export function probeConfigOf(entry: Record<string, unknown>): McpServerConfig {
  const config: McpServerConfig = {
    transport: 'streamable-http',
    url: typeof entry.url === 'string' ? entry.url : '',
  };
  if (typeof entry.timeoutMs === 'number') {
    config.timeoutMs = entry.timeoutMs;
  }
  // 只认普通对象：数组、字符串都不是合法的请求头表。
  if (typeof entry.headers === 'object' && entry.headers !== null && !Array.isArray(entry.headers)) {
    config.headers = entry.headers as Record<string, string>;
  }
  // 三态代理：undefined = 跟随环境变量，null = 直连，字符串 = 指定代理。
  if (entry.proxy === null || typeof entry.proxy === 'string') {
    config.proxy = entry.proxy;
  }
  return config;
}

/** 缓存文件的内容：名字 → 健康结论。 */
type HealthCache = Record<string, McpHealth>;

/**
 * headers 单个值的稳定指纹。
 *
 * shape 只用于相等比较，不需要原文；而 mcp-health.json 是可分享的缓存文件，
 * 协议层已经用 redactSecrets 脱敏，缓存里不该再留下一份明文密钥副本。
 * 8 个十六进制字符（32 bit）足够区分配置变化；碰撞的后果是漏掉一次应有的
 * 重探而不是多余探测，7 分钟 TTL 后自然恢复。
 */
function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

/**
 * 连接形状的稳定指纹。
 *
 * 探测结论只对「同一个连接参数」有效：probeConfigOf 的注释已写明 url、
 * headers、proxy 都会改变结论。字段顺序在这里固定，headers 按名字排序，
 * 同一个连接永远得到同一个字符串，不同的连接一定不同。
 *
 * headers 的**值**、url 与 proxy 都只进哈希、不进原文：headers 键名保留可读，
 * 任一值不同指纹就不同。不能先 maskUrlCredentials 再哈希——掩码后不同密码
 * 会变成同一个形状，凭据轮换就不会让缓存失效。
 */
function shapeOf(config: McpServerConfig): string {
  const headers =
    config.headers === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(config.headers)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([name, value]) => [name, fingerprint(value)]),
        );
  return JSON.stringify({
    transport: config.transport,
    url: fingerprint(config.url),
    headers,
    proxy: typeof config.proxy === 'string' ? fingerprint(config.proxy) : config.proxy,
    timeoutMs: config.timeoutMs,
  });
}

function readCache(file: string): HealthCache {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: HealthCache = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const record = value as Record<string, unknown>;
      if (typeof record.ok !== 'boolean' || typeof record.checkedAt !== 'number') continue;
      out[name] = {
        ok: record.ok,
        checkedAt: record.checkedAt,
        fromCache: true,
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
        ...(typeof record.shape === 'string' ? { shape: record.shape } : {}),
      };
    }
    return out;
  } catch {
    // 缓存坏了就当没有：它是优化，不是正确性前提。
    return {};
  }
}

function writeCache(file: string, cache: HealthCache): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // 去掉 fromCache（那是读取时加的标记，不该写进文件）。
    const plain: Record<string, unknown> = {};
    for (const [name, health] of Object.entries(cache)) {
      const shape = health.shape === undefined ? {} : { shape: health.shape };
      plain[name] = health.ok
        ? { ok: true, checkedAt: health.checkedAt, ...shape }
        : { ok: false, checkedAt: health.checkedAt, reason: health.reason, ...shape };
    }
    fs.writeFileSync(file, `${JSON.stringify(plain, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // 写不了就下次重新探测，不影响功能。
  }
}

/**
 * 探测一个 MCP server 能否完成握手。
 *
 * 判据是「能列出工具」——比只发一个 `initialize` 更严格，因为很多服务端
 * 会接受 initialize 却在 `tools/list` 时才暴露真正的问题（鉴权过期、
 * 上游不可达）。代价是多一次往返，值得。
 */
export async function probeMcpServer(config: McpServerConfig, now: number = Date.now()): Promise<McpHealth> {
  const connection = new McpConnection({ ...config, timeoutMs: PROBE_TIMEOUT_MS });
  try {
    await connection.listTools();
    return { ok: true, checkedAt: now, fromCache: false };
  } catch (error) {
    // 健康结论会写进 mcp-health.json、打印到 hosts sync 终端：与协议错误
    // 用同一套脱敏，兜住非 McpProtocolError 的异常文本。
    const reason = redactSecrets(
      maskUrlCredentials(error instanceof Error ? error.message : String(error)),
      Object.values(config.headers ?? {}),
    );
    return { ok: false, reason: reason.slice(0, 200), checkedAt: now, fromCache: false };
  } finally {
    await connection.close();
  }
}

/**
 * 检查一组 server，能用缓存就用缓存。
 *
 * 返回每个 server 的健康结论；调用方据此决定注册哪些。**不可用的不会被
 * 抛出**，只是被标出来——注册与不注册是调用方的决定。
 */
export async function checkMcpHealth(
  servers: Record<string, McpServerConfig>,
  options: { cachePath?: string; maxAgeMs?: number; now?: number } = {},
): Promise<Record<string, McpHealth>> {
  const file = options.cachePath ?? mcpHealthPath();
  const maxAge = options.maxAgeMs ?? CACHE_TTL_MS;
  const now = options.now ?? Date.now();
  const cached = readCache(file);
  const results: Record<string, McpHealth> = {};
  let dirty = false;

  const pending: Array<[string, McpServerConfig, string]> = [];
  for (const [name, config] of Object.entries(servers)) {
    const shape = shapeOf(config);
    const hit = cached[name];
    // 命中要求三件事同时成立：还在 TTL 内、结论可用、连接形状没变。
    if (hit !== undefined && hit.shape === shape && now - hit.checkedAt < maxAge) {
      results[name] = hit;
      continue;
    }
    pending.push([name, config, shape]);
  }

  if (pending.length > 0) {
    // 并发探测：串行的话 N 个坏 server 会等 N 个 3 秒。
    const settled = await Promise.all(pending.map(async ([name, config, shape]) => {
      const health = await probeMcpServer(config, now);
      return [name, { ...health, shape }] as const;
    }));
    for (const [name, health] of settled) {
      results[name] = health;
      cached[name] = health;
      dirty = true;
    }
  }

  if (dirty) writeCache(file, cached);
  return results;
}

/** 从健康结论里挑出可用的那些。 */
export function usableMcpNames(health: Record<string, McpHealth>): string[] {
  return Object.entries(health)
    .filter(([, value]) => value.ok)
    .map(([name]) => name);
}
