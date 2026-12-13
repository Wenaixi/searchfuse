# 宿主原生抓取实现要点（复刻参考）

来源：本机实测读取 `@deepseek-ai/dsh-web-fetch-http@0.3.0-alpha.1` 的 `lib/index.js`。
这是给「复刻 native 抓取引擎」任务用的行为清单，不是设计文档。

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
2. 有跳数上限（原生 `maxRedirects`）。超限抛 `WEB_REDIRECT_BLOCKED`。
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
