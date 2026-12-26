# 宿主原生抓取实现要点（复刻参考）

来源：本机实测读取 `@deepseek-ai/dsh-web-fetch-http` 的 `lib/index.js`（初版为
`0.3.0-alpha.1`）；资源上限已于 2026-12-26 对照 `0.4.0-alpha.1` 的 `lib/index.js`
重新核对（与 0.3.0-rc.4 数值一致）。这是给「复刻 native 抓取引擎」任务用的行为清单，不是设计文档。

## 资源上限（与宿主默认值一致）

| 配置 | 宿主默认值 | searchfuse 的 native 引擎 |
|---|---|---|
| `maxResponseBytes` | 5_000_000 | 5_000_000 |
| `maxBodyChars` | 100_000 | 100_000 |
| `timeoutMs` | 30_000 | 30_000 |
| `maxRedirects` | 5 | 5 |

这些数字是复刻宿主的默认值，不是有意收紧：装了 searchfuse 不该得到比宿主原生
更弱的本地抓取。将来若要收紧，必须在此写明理由，并停止自称「复刻」。

## 不可导入，只能复刻

包只 export 插件本身，内部的 `HttpFetchProvider` 类**没有导出**。
所以不能 `new HttpFetchProvider(...)`，必须按下列行为自己实现。

## fetch 的整体流程

```
signal 已中止 → 立即抛 WEB_ABORTED
    ↓
套一层 deadline(signal, timeoutMs) → WEB_FETCH_TIMEOUT
    ↓
followAndRead(url, signal)
```

## 重定向规则（有两条容易做错）

1. **只跟随同源重定向**。跨域重定向**不自动跟随**，直接抛
   `WEB_REDIRECT_BLOCKED`，消息里给出目标 origin 并让调用方直接重试那个 URL。
   这是安全设计，不是偷懒。
2. 有跳数上限（原生 `maxRedirects`，默认 5）。超限抛 `WEB_REDIRECT_BLOCKED`。
3. 3xx 但没有 `Location` 头 → `WEB_PROVIDER_ERROR`。
4. 用 `redirect: 'manual'` 自己处理跳转，不要交给 fetch 自动跟随。

## 请求头

```
user-agent: <limits.userAgent>
accept: text/html,application/xhtml+xml,text/*;q=0.9,application/json;q=0.8
```

## 读正文（这是最容易漏的部分）

1. `content-type` 分类：可识别为 html → `kind: 'html'`；其它文本 → `'text'`；
   **无法识别时不猜，直接抛 `WEB_UNSUPPORTED_CONTENT_TYPE`**。
2. charset 从 `content-type` 的 charset 解析；解码失败抛
   `WEB_UNSUPPORTED_CONTENT_TYPE`（并带 `cause`）。
3. 字节上限两种情形：
   - `Content-Length` 声明超限 → **立即拒绝**，抛 `WEB_FETCH_TOO_LARGE`；
   - 流式读超过上限 → **截断而不是拒绝**，`truncated: true`。
     理由（源码注释原话）：服务器少报长度时仍应拿到「有界但可用」的正文。
4. 字符上限：解码后再按 `maxBodyChars` 截断，也置 `truncated: true`。
5. **非 2xx 不抛错**：`statusCode` 原样放进结果。`WebError` 只用于
   「无法安全获取或表述」，这是宿主契约的明文语义。

## 结果形状

```ts
{
  url: string,          // 最终 URL（同源跳转后）
  statusCode: number,
  body: { kind: 'html' | 'text', content: string },
  truncated: boolean,   // 字节截断或字符截断任一发生即为 true
}
```

## 错误分类对照

| 情形 | 原生错误码 |
|---|---|
| 调用方中止 | `WEB_ABORTED` |
| 超时 | `WEB_FETCH_TIMEOUT` |
| URL 非法 / 过长（>2048） | `WEB_INVALID_URL` |
| 重定向过多或跨域 | `WEB_REDIRECT_BLOCKED` |
| 响应体超字节上限（声明值） | `WEB_FETCH_TOO_LARGE` |
| content-type 不可识别 / 解码失败 | `WEB_UNSUPPORTED_CONTENT_TYPE` |
| 其它取数失败 | `WEB_PROVIDER_ERROR` |

## 给 searchfuse 复刻时的取舍

- 我们自己的错误类型是 `ApiKeyFailureError` + 普通 `Error`，不必强行套用宿主的 `WebError`；
  **但要在包装成 `WebFetchProvider` 时把语义翻译过去**（尤其「非 2xx 是结果」这一条）。
- `available()` 必须只做本地检查，**禁止发网络请求**（宿主契约明文要求）。
- 私有网段拦截复用 searchfuse 已有的 `allowPrivateNetwork` 策略，不要另起一套。
- searchfuse 在复刻行为之外增加两条：FQDN 尾点归一化后再做受限判据；DNS 预检失败或空记录直接拒绝（fail-closed），并把已校验地址通过 undici Agent 的 `connect.lookup` 钉到连接层（每跳重定向重新预检、重新钉定），封堵预检与连接之间的 DNS 重绑定。

## fake-IP 与私有网段护栏

代理的 fake-IP 模式（Clash、mihomo、Surge 等）把 DNS 答案换成 `198.18.0.0/15`
的占位地址，真实目标由代理解析后再连接。`resolveLocalTarget` 因此对**解析结果**
里的这一网段做一处豁免：不按私有段拒绝，否则 fake-IP 模式下所有抓页都会被判成
内网而失败。URL 里字面写死的 `198.18.x.x` 不豁免，仍按私有段拦截。

## 代理与环境代理：已知限制

域名抓取在预检之后新建 undici `Agent`，通过 `connect.lookup` 把连接钉定在预检
记录上（见 `src/providers/native-fetch.ts` 的 `followAndRead`）。这条直连路径
不读取 `engines.native.proxy`、`NODE_USE_ENV_PROXY` 或环境代理设置，因此：

- 依赖环境代理或代理 fake-IP 的部署，`native` 域名抓取不会把连接交给代理：
  fake-IP 的 `198.18.x.x` 占位地址会被当作直连目标，通常无法到达。云端抓页
  引擎（`firecrawl`、`keenable`）仍按各自的 `engines.<name>.proxy` 配置走代理。
- 需要严格隔离内网时，不要依赖 fake-IP 下的护栏：预检只对上述占位段豁免，
  连接层钉定的是预检返回的地址。代理规则若是 DIRECT 且域名实际指向内网，
  本机看到的仍只是占位地址，检不出真实目标。

本轮只在本地单测与回环桩中验证了预检失败/空记录拒绝和连接层钉定，没有实跑
真实公网 DNS 重绑定、TLS/SNI、环境代理或 Clash/Surge fake-IP 端到端；上线前
请在隔离环境验证实际代理与 DNS 组合。
