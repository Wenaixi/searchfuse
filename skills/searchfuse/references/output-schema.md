# SearchFuse 输出契约

CLI 向 stdout 打印一个 JSON 对象。顶层信封对每次运行都一样：

```json
{
  "mode": "search",
  "query": "current Node.js LTS",
  "results": [
    {
      "source": "web",
      "requestedSource": "web",
      "engine": "antigravity-cli",
      "model": "gemini-3.8-flash-low",
      "status": "ok",
      "durationSeconds": 5.5,
      "summary": "The current Node.js LTS is v24.19.0 (Krypton), released 2026-08-03.",
      "items": [
        {
          "title": "Node.js v24.19.0 release",
          "url": "https://nodejs.org/en/blog/release/v24.19.0",
          "snippet": "Krypton is the active LTS line.",
          "source": "nodejs.org",
          "published_at": "2026-08-03"
        }
      ],
      "uncertainty": [],
      "warnings": [],
      "attempts": [
        { "engine": "antigravity-cli", "ok": true, "durationSeconds": 5.5 }
      ]
    }
  ],
  "meta": {
    "generatedAt": "2026-08-06T12:00:00.000Z",
    "durationSeconds": 5.6
  }
}
```

要点：

- `results` 永远是数组，每个语料一条，所以哪怕单语料运行，结构也不变。
- **上面的示例信封是链式的形状**（`engine` 是单个引擎名、`attempts` 有记录、条目不带 `foundIn`）。默认是 chain 串行回退；融合需显式配置 `aggregate.mode: rrf`：`engine` 变成逗号连接的成功引擎列表，条目额外带 `score` 与 `foundIn`，`attempts` 同样记录每个参与引擎实际发出的请求及其耗时、花费、额度与密钥下标。路由类的失败、跳过、冷却与配置提示归 `warnings`，`uncertainty` 只保留事实存疑。字段集合与通用契约一致，下面另附融合信封示例。
- `meta` 只记录整次运行何时完成、总共多久。每个语料的耗时、引擎、模型在各自的 `results` 条目里，因为一次运行可能跨多个引擎。
- 路由事实（`source`、`engine`、`model`、`durationSeconds`）由 searchfuse 在引擎作答后盖章写入，引擎伪造不了是谁答的。

融合信封示例（`aggregate.mode: rrf`；`attempts` 记录真实尝试，首位成功引擎带 `cost`，冷却跳过不产生 attempt、只进 `warnings`）：

```json
{
  "mode": "search",
  "query": "current Node.js LTS",
  "results": [
    {
      "source": "web",
      "requestedSource": "web",
      "engine": "exa",
      "status": "degraded",
      "summary": "Fused 1 result(s) from 1 engine(s) (exa) for \"current Node.js LTS\". Read items for the sources; each item's foundIn names the engines that returned it.",
      "items": [
        {
          "title": "Node.js v24.19.0 release",
          "url": "https://a.example.com/p",
          "snippet": "Krypton is the active LTS line.",
          "source": "a.example.com",
          "score": 0.01639344262295082,
          "foundIn": ["exa"]
        }
      ],
      "uncertainty": [],
      "warnings": [
        "firecrawl: out of credits",
        "The firecrawl engine hit a lasting limit (quota or region) and is now cooling until 2026-08-07T00:00:00.000Z."
      ],
      "attempts": [
        { "engine": "exa", "ok": true, "durationSeconds": 0.42, "cost": 0.007 }
      ],
      "durationSeconds": 0.5
    }
  ],
  "meta": {
    "generatedAt": "2026-08-06T12:00:00.000Z",
    "durationSeconds": 0.6
  }
}
```

## `results` 条目

每条都以相同的路由字段开头，然后把引擎自己的结果字段平铺在旁边：

| 字段 | 含义 |
| :-- | :-- |
| `source` | `web`，这条证据实际来自的语料（当前唯一） |
| `requestedSource` | 被请求的语料。当前恒为 `web` |
| `engine` | 实际作答的引擎。融合模式下是逗号连接的多引擎列表（`firecrawl,keenable,anysearch,...`），因为一份融合答案来自多家；用 `-e` 钉住单个引擎时才是单个名字。语料不可达时为 `null` |
| `model` | 使用的模型，引擎有模型时才有值（没有时是空字符串） |
| `status` | `ok`、`degraded` 或 `unavailable`（见下文「`status`」一节的说明） |
| `warnings` | 这个语料的路由与运行警告：一次回退、一条降级说明、一个配置笔误、引擎的就绪或降级提示（例如没有 LLM 综述时 summary 是机械摘要）。说的是答案怎么产生的，不是答案里的事实。永远是数组，常为空 |
| `attempts` | 这个语料按顺序发出的每次请求：`{ engine, keyIndex?, ok, error?, durationSeconds, cost?, credits? }`。同一引擎配置多个 key 时会带零基的 `keyIndex`。单 key 和免 key 请求维持原有结构，不出现该字段。`ok: false` 的条目带失败 `error`。会上报消耗的引擎会附 `cost`（exa，美元）或 `credits`（firecrawl）。两个字段都可选，不上报的引擎上没有。因运行的 `--deadline` 已用完而被跳过的引擎记为 `ok: false`，`error` 写明原因，`durationSeconds` 为 `null`。链式模式成功时末尾恰有一条 `ok: true`（最后一条 attempt 即作答的引擎）；融合模式下每个成功引擎各有一条 `ok: true`，「最后一条即成功引擎」只在链式模式成立。融合模式下按参与引擎实际发出的请求记录（含耗时、花费与多密钥下标）；因配额冷却被跳过的引擎没有发出请求，不产生 attempt，只在 `warnings` 里说明 |
| `durationSeconds` | 这一个语料花了多久，什么都没跑时为 `null` |

其余字段取决于模式。

### `uncertainty` 与 `warnings` 的区别

两个独立的列表，转述结果时这个区分很重要：

- `uncertainty` 是引擎对**事实本身**的存疑：填不上的空缺、互相矛盾的来源、可能过期的数字、薄得不可信的页面。转述时把它们作为答案的保留意见。
- `warnings` 说的是**答案怎么产生的**：一个引擎挂了由另一个顶上、配置 key 是个笔误、某台引擎正在额度冷却。当它影响对路由的信任时要转述，但它不是对事实的怀疑。

老版本把两者都塞在 `uncertainty` 里。曾从 `uncertainty` 里解析路由信息的消费者现在应改读 `warnings`。

### `status`

`status` 告诉消费者这条结果把请求的语料服务得怎么样：

- `ok`：所有参与的引擎都成功。`source` 等于 `requestedSource`（现在恒为 `web`）。
- `degraded`：融合里有引擎失败，结果来自仍然答话的那些。**这是不完整，
  不是「二手证据」**——X 搜索与抓页不是第二个可融合的搜索语料库。
- `unavailable`：没有任何东西能服务这个语料。`engine` 为 `null`，`items`
  为空，`attempts` 列出试过或被跳过的每个引擎，`durationSeconds` 为 `null`，
  `warnings` 说明原因。



### attempt 上的引擎消耗

计量自己用量的引擎会在实际运行的那条 attempt 上报告，调用方可以据此统计一次运行的成本。两个字段都可选：只出现在上报它们的引擎上；除 exa（`cost`）与 firecrawl（`credits`）外，其余引擎都不上报（agy、tavily、keenable、anysearch、youcom 上没有这两个字段）。

- `cost`：美元，来自 exa。
- `credits`：firecrawl 的 credits。

```json
{
  "engine": "exa",
  "ok": true,
  "durationSeconds": 1.2,
  "cost": 0.007
}
```

## 搜索模式（`-q`）

平铺进条目的引擎结果：

```json
{
  "summary": "string",
  "items": [
    {
      "title": "string",
      "url": "string",
      "snippet": "string",
      "source": "string（可选）",
      "published_at": "string（可选）"
    }
  ],
  "uncertainty": ["string"]
}
```

- `items` 的顺序就是相关性排序。没有数值型 `relevance` 分数：模型会编造它，顺序本身已经携带了相关性。
- 融合模式下每条额外带 `score`（倒数排名融合得分）和 `foundIn`（返回过这个页面的引擎名列表）。`foundIn` 只在融合结果里出现；链式运行只由一个引擎作答，所以那里没有这个字段，而不是给一个长度为 1 的列表。
- `items` 为空且 `uncertainty` 有内容，表示这次搜索没找到可靠的东西。

## 备注

- `query` 与请求一一对应。CLI 自身不抓页（抓页由宿主 `web_fetch` provider 承接），所以搜索信封不含 `url` 字段。
- 上面的示例信封由 `src/output-schema.test.ts` 与真实的 `RunSearchResult` 对照校验。注意那条 shape 比对依赖真实子进程，在 Windows 上跳过——Linux CI 才会跑它。
