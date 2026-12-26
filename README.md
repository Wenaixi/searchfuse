<p align="center">
  <img src="https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/banner.jpg" width="100%" alt="SearchFuse" />
</p>

<h1 align="center">SearchFuse</h1>

<p align="center"><b>In the chat app your model can search the web. On the API it cannot. SearchFuse puts the web back: web search. Free, no signup, no API key.</b></p>

<p align="center"><b>The strongest free web search plugin for DeepSeek Harness (dsh)</b></p>

<p align="center">Engines: <b>Firecrawl</b> (keyless, default) · <b>Keenable</b> (keyless) · <b>AnySearch</b> (keyless) · <b>You.com</b> (keyless) · <b>Antigravity CLI</b> · <b>Tavily</b> · <b>Exa</b>, routed in this order; antigravity-cli must be enabled explicitly</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="skills/searchfuse/references/configure.md">Configuration</a> ·
  <a href="skills/searchfuse/references/output-schema.md">Output contract</a> ·
  <a href="https://github.com/liustack/modlens">ModLens (vision)</a>
</p>

<p align="center">
  <a href="https://x.com/liustack"><img src="https://img.shields.io/badge/follow-%40liustack-black?style=flat-square&logo=x&logoColor=white" alt="Follow @liustack on X"></a>
  <a href="https://www.npmjs.com/package/@wenaixi/searchfuse"><img src="https://img.shields.io/npm/v/@wenaixi/searchfuse?style=flat-square&label=npm&color=cb3837" alt="npm"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/DSH-0.4.x-7c3aed?style=flat-square" alt="DSH"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/@wenaixi/searchfuse?style=flat-square" alt="Node.js"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" alt="License"></a>
  <img src="https://img.shields.io/badge/Not%20backed%20by-Y%20Combinator-FF6600?style=flat-square&logo=ycombinator&logoColor=white" alt="Not backed by Y Combinator">
  <img src="https://img.shields.io/badge/users-unknown-lightgrey?style=flat-square" alt="Users unknown">
</p>

Models like DeepSeek and GLM have no web access, or a weak one. SearchFuse is a plug-in that greatly strengthens web search. It works the moment it lands: the default engine is Firecrawl's keyless tier, [1,000 free credits every month](https://www.firecrawl.dev/blog/firecrawl-keyless-launch), with no account, no API key, and no card.

Runtime requirement: this release supports DeepSeek Harness 0.4 only (`engines.dsh: >=0.4.0-alpha.1 <=0.4.99`); the 0.3 line is no longer supported.

## Talk to us

Hit a problem? [Open an issue](https://github.com/Wenaixi/searchfuse/issues/new/choose). Everything else is welcome on X: **[@liustack](https://x.com/liustack)**. What you built with it, which harness you are on, what should come next. New releases land there first. A community space is on the way.

## Features

- **The strongest free web search plugin for DeepSeek Harness (dsh):** one command installs it, `npx -y @deepseek-ai/dsh plugin --profile <profile> add @wenaixi/searchfuse@0.5.1`. Replace `<profile>` with the profile you actually run (`web`, `tui`, `headless`, or any custom one under `$DSH_HOME/profiles`). In the desktop app's Add plugin dialog, enter `@wenaixi/searchfuse`, not the GitHub URL.
- **Free out of the box, no signup.** Search runs on Firecrawl Keyless by default: [1,000 free credits/month](https://www.firecrawl.dev/blog/firecrawl-keyless-launch), no account, no API key, no card. Every fallback channel is free too: Keenable, AnySearch, and You.com each add a keyless pool, Antigravity CLI needs only a browser sign-in, and Tavily, Exa, and a free Firecrawl key each add their own monthly quota with no card required.
- **Chained by default, fused on request.** By default `web_search` tries engines one at a time and the first usable one wins. Set `aggregate.mode: rrf` in `~/.searchfuse/config.json` to ask every reachable engine at once and merge their ranked lists with reciprocal rank fusion, so an answer reflects several indexes and a page two engines agree on outranks one only a single engine liked.
- **Automatic failover.** When a channel fails or exhausts its quota, the next one takes over. Under fusion, one engine erroring costs only its own contribution; the rest of the answer stands and the failure is named in `warnings` (`uncertainty` carries only an engine's doubts about the facts themselves).
- **Per-engine key rotation.** Give Tavily, Exa, Firecrawl, Keenable, or AnySearch multiple comma-separated keys. Authentication, rate-limit, and quota failures rotate to the next key before the engine chain falls back.
- **Every engine on its own leash.** Each engine can join the fused answer, become a standalone tool the model calls by name, do both, or be switched off — independently. Each HTTP engine can also take its own proxy: one engine routes through a proxy while the rest stay direct (or follow the machine's proxy with an explicit `system`).
- **MCP servers become tools.** Point the plugin at any Streamable HTTP MCP server and its tools appear as `mcp__<server>__<tool>`, no separate plugin to install. Connections are made concurrently and a server that cannot be reached costs only its own tools.
- **Page fetch where the host supports it.** In dsh the package also registers a `web_fetch` provider: cloud readers (Firecrawl, then Keenable) run first, with a built-in `native` fetcher as the fallback. The native fetcher does not execute JavaScript and limits each response to 5,000,000 bytes / 100,000 characters. The CLI itself only searches; other hosts use their own page-fetch tool.
- **Install once, use everywhere.** The skill runs through the CLI in Claude Code, Codex, Pi, and OpenCode. Native integrations in this package cover dsh (plugin), omp (extension), and Claude Code (hooks mod).

## See it work

These screenshots are unedited runs from the Codex desktop app and dsh web, driving DeepSeek models with no web access of their own.

Give it no target at all, just "anything interesting in AI today?". Thirty-six seconds later: six sourced stories, with a closing note on which details came from aggregation and deserve a second look. The note comes from the `uncertainty` field.

![An open-ended question comes back as six sourced stories with a stated confidence caveat](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-codex-search.png)

Ask dsh web for today's top AI stories. dsh's native search tool row runs straight on the searchfuse engine chain, and eighteen seconds later three stories come back, each with a source link.

![dsh web's native search running on the searchfuse engine chain, returning three sourced stories](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-dsh-web-search.png)


## Supported engines

Firecrawl, Keenable, AnySearch, and You.com work with zero setup. Every other engine is one command away. Keys live in `~/.searchfuse/config.json` (0600, masked when shown):

| Engine | Does | Free tier | Turn it on |
| :-- | :-- | :-- | :-- |
| Firecrawl (default) | web search | keyless: 1,000 free credits/month, no signup. A free key adds your own 1,000/month | nothing, it works as installed |
| Keenable | web search | keyless: 1,000 requests/hour per IP (shared by everyone on that IP), no signup. A free key gives 100,000 requests/month of your own | nothing, it works as installed |
| AnySearch | web search | keyless: anonymous quota, rate-limited per IP. A free key lifts the rate limit; a rejected key falls back to the anonymous tier automatically | nothing, it works as installed |
| You.com | web search | keyless: 100 searches/day per IP (shared by everyone on that IP), no signup | nothing, it works as installed |
| Tavily | web search | 1,000 credits/month, no card | `searchfuse config set tavily.apiKey <key>` |
| Exa | web search | $10/month recurring credit (~1,400 searches), no card | `searchfuse config set exa.apiKey <key>` |
| Antigravity CLI | web search | free, browser sign-in | off by default: install `agy`, sign in, then `searchfuse config set engines.antigravity-cli.enabled true` |

Keys can also come from the environment (`TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`, `KEENABLE_API_KEY`, `ANYSEARCH_API_KEY`). One engine can take multiple keys as a comma-separated value such as `key-one,key-two`, in either the config file or its environment variable. Multiple engines configured means they are tried in order with automatic failover; set `aggregate.mode: rrf` to ask them together and fuse their ranked lists. Every engine participates by default except `antigravity-cli`, which stays off until you turn it on with `searchfuse config set engines.antigravity-cli.enabled true` because it is too slow for a fusion budget. Exclude any engine with `searchfuse config set <engine>.enabled false`. Using a Tavily-, Exa-, Firecrawl-, Keenable-, or AnySearch-compatible third-party or self-hosted endpoint? Point the engine at it: `searchfuse config set tavily.baseURL <url>`. Official endpoints stay built into the code and are never written as default config. Every knob, engine by engine, is in the [configuration guide](skills/searchfuse/references/configure.md).

## Installation

**Step 1, hand it to your AI.** Search works as soon as the skill lands, on Firecrawl's free keyless quota, so installation is one message:

> Install and configure the searchfuse skill following INSTALL.md at https://github.com/Wenaixi/searchfuse, then run the health check and tell me the result.

On DeepSeek Harness (dsh), send the same message. INSTALL.md recognizes dsh and switches to the native plugin instead of the skill, so dsh's own `web_search` runs on searchfuse. In the browser UI your AI installs it. The desktop app only takes plugins from its own window, so there your AI asks you to open **Plugins**, click **Add plugin**, and enter `@wenaixi/searchfuse`.

Prefer a direct command? Install the same skill through [skills.sh](https://skills.sh/):

```bash
npx skills add Wenaixi/searchfuse
```

**Step 2 (optional), add more free engines.** Antigravity CLI writes better synthesized answers. A free Tavily, Exa, or Firecrawl key adds a personal quota on top of the keyless one. None requires a card. agy's browser sign-in is the only step that needs your hands:

```bash
curl -fsSL https://antigravity.google/cli/install.sh | bash
agy                                                           # sign in, then exit
```

Picked a key instead? Send one line to your AI: "set my tavily key to tvly-...".

dsh users have a path that never touches the command line. Open **Plugins** in the dsh sidebar and pick `@wenaixi/searchfuse`: pick the preferred engine, fill in an API key or a self-hosted endpoint, use the switches to choose which engines join failover, hit save and it takes effect.

![The SearchFuse page in the dsh Plugins panel, shown in Chinese: pick the preferred engine, fill in an API key and endpoint, use the switches to choose which engines join failover](https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/demo-dsh-settings-card.jpg)

## Usage

Once installed, you do not need to remember any commands. Just chat. Ask anything that needs checking, and the skill triggers on its own: it picks an engine and runs the search, and the answer comes back with sources. To read a specific URL, use your host's own fetch tool (WebFetch in Claude Code, web_fetch in dsh; in dsh that tool is served by SearchFuse's fetch chain).

## Documentation

| Doc | Read it when |
| :-- | :-- |
| [INSTALL.md](INSTALL.md) | Installing the skill step by step (written for an agent) |
| [CLI manual](skills/searchfuse/references/cli.md) | The CLI the skill drives: flags, config, doctor |
| [Configuration](skills/searchfuse/references/configure.md) | Setting a key, switching engines, fixing config |
| [Output contract](skills/searchfuse/references/output-schema.md) | Parsing the JSON or building on it |
| [CHANGELOG](CHANGELOG.md) | Finding what changed in a version |
| [Architecture](docs/architecture.md) | Working on the code or adding an engine |

The local `native` fetcher checks DNS before connecting and pins the connection to the checked addresses with an undici `Agent`. This has two known limits. A domain fetch on this path does not use the environment proxy (`NODE_USE_ENV_PROXY` or `HTTP(S)_PROXY`), so a deployment that relies on an environment proxy must verify its fetch path in isolation. Proxy fake-IP mode (Clash, Clash Verge Rev, mihomo, Surge) is not used by that direct connection either: DNS answers in `198.18.0.0/15` are still treated as fake-IP placeholders during the check, and literal URLs such as `http://198.18.0.5/` stay blocked when `allowPrivateNetwork` is off, but a pinned placeholder address is not reachable without the proxy. Environment-proxy and fake-IP page fetches have not been validated end to end in this release.

The security flip side also remains: under fake-IP the local resolver only ever sees the `198.18.0.0/15` placeholder, and the proxy resolves the real target. The private-network guard is therefore only as strong as your proxy rules. If a proxy rule is DIRECT, a domain that points at `127.0.0.1` or `192.168.x.x` is not caught by searchfuse's check.

## Contributing

This repo does not accept pull requests. The project is maintained by the author alone. Every line is reviewed in person, and that review is the premise of its reliability. Two effective ways to contribute:

- **[Open an issue](https://github.com/Wenaixi/searchfuse/issues).** Bugs, suggestions, confusing errors, unclear docs. Issues are read and shape what gets built next.
- **Fork it.** Under MIT your copy is fully yours to modify and publish.

## Shameless plug

Follow the WeChat official account **liustack** (Chinese-language): AI tools, practice, and ideas, posted as they land. Scan the code, or search WeChat for "liustack":

<p align="center">
  <img src="https://raw.githubusercontent.com/Wenaixi/searchfuse/main/assets/wechat-qrcode.png" width="420" alt="WeChat official account liustack" />
</p>

If it helps, star [SearchFuse](https://github.com/Wenaixi/searchfuse). Stars are how the next developer finds it.

## Star History

<a href="https://www.star-history.com/?repos=Wenaixi%2Fsearchfuse&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&theme=dark&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=Wenaixi/searchfuse&type=date&legend=top-left&sealed_token=ymc92zQxHuDgpexZjaqDbEhMCuCjGHskpQGkzkwwrU0FksWoq5MasrMA64y9G2CxNV9O3EFeRjKneWSDYmHH4HWjpUiaAme0haCp-1Y72cRmHDv8coW35A" />
 </picture>
</a>

## Disclaimer

SearchFuse is MIT-licensed, so use is not restricted. The author gives no warranty and no endorsement for any particular use, commercial or otherwise. The upstream engines it drives (Antigravity CLI, Tavily, Exa, Firecrawl, Keenable, AnySearch, You.com) each carry their own terms and quotas, and complying with them is the user's responsibility.

## License

MIT
