# Installing SearchFuse (for an AI agent)

You are an AI agent and your user told you to install the `searchfuse` skill. This
document is the procedure. Follow it in order. Every step is safe to run again,
and every step names what to do when it fails. Commands are POSIX shell
(macOS or Linux). A Windows note follows each block that needs one.

**Running in DeepSeek Harness (dsh), or installing for it?** Stop here and follow
[Step 0](#step-0-deepseek-harness-dsh-install-the-plugin-instead) instead. dsh
takes searchfuse as a plugin, not a skill.

The whole install is four steps:

1. Find the skill directory for your harness.
2. Put the `skills/searchfuse` folder into it.
3. Optionally add engines (search already works keyless out of the box).
4. Verify with `doctor` and one real search.

---

## Step 0: DeepSeek Harness (dsh): install the plugin instead

dsh already has a native `web_search` tool, wired to its own default search
provider. A skill cannot replace that tool, so a searchfuse skill in dsh mostly
goes unused. The plugin does replace it: it points `web_search` at the
searchfuse engine chain. It also registers a `web_fetch` provider, so dsh's
page fetcher runs on SearchFuse's chain (cloud readers first, then the local
`native` fetcher). In dsh, install the
plugin and skip Steps 1 to 4. Do not also install the skill.

You are in dsh if `echo $DSH_SHELL` prints `1`. dsh sets it in every shell call,
along with `DSH_PROFILE`, the profile you are running in. If you are another
agent installing for dsh, `DSH_PROFILE` is empty: run `ls ~/.dsh/profiles` and
ask the user which profile to use. The desktop app runs `desktop`. The browser
UI started with `dsh --profile web` runs `web`.

**The desktop app (`DSH_PROFILE` is `desktop`) is installed by the user, not by
you.** The dsh CLI refuses to change that profile (`profile "desktop" is managed
exclusively by the Electron application`), so do not run the commands below.
Ask the user to open **Plugins** in the dsh sidebar, click **Add plugin**, enter
`@wenaixi/searchfuse` (the package name, not the GitHub URL), and install. When
they say it is done, confirm the profile lists it:

```bash
grep '"@wenaixi/searchfuse"' ~/.dsh/profiles/desktop/package.json
```

Then skip to the restart step after the commands.

**Every other profile:** install it yourself.

```bash
PROFILE="${DSH_PROFILE:-web}"   # or the profile the user named
npx -y @deepseek-ai/dsh plugin --profile "$PROFILE" add @wenaixi/searchfuse@0.5.1
```

Keep the exact version. With `@latest`, pnpm's release-age filter can resolve
an older package that has no dsh bundle.

Then confirm the profile picked it up. Both lines must appear:

```bash
npx -y @deepseek-ai/dsh --profile "$PROFILE" --dump-config | grep -E 'searchProvider: modsearch|@wenaixi/searchfuse'
```

For either path, tell the user to quit and reopen dsh, then start a new
conversation. The running session keeps its old tools until then. Search works keyless out of
the box. To add engines or keys later, the user opens **Plugins** in the dsh
sidebar and picks `@wenaixi/searchfuse`, or you run `config set` as in Step 3
with `npx -y @wenaixi/searchfuse@0.5.1` in place of the launcher.

**If it fails:**
- `declares no dsh.bundle` -> an older package was resolved. Re-run the `add`
  line with the exact version above.
- `--dump-config` shows neither line -> the plugin went into a different
  profile. Check `PROFILE` and re-run the `add` line.
- Anything else -> run `searchfuse doctor`; it reports every engine's readiness
  and the reason behind it, without spending quota.

> **Windows:** in PowerShell, set the profile with
> `$DshProfile = if ($env:DSH_PROFILE) { $env:DSH_PROFILE } else { 'web' }` and pass
> `--profile $DshProfile`. Use `Select-String` in place of `grep`.

---

## Step 1: Find the skill directory for your harness

A skill is a folder your harness reads at startup. Each harness reads from a
fixed location:

| Harness | Skill directory (`TARGET`) |
| :-- | :-- |
| Claude Code | `~/.claude/skills/` |
| Codex | `~/.codex/skills/` |
| Pi, OpenCode | `~/.agents/skills/` |

Install into this global directory in the user's home, so the skill is available
in every project. Do not install into a project-local `.claude/skills` unless the
user explicitly asks to scope it to the current project.

Pick the row for the harness you are running in. If you cannot tell which harness
you are, decide by which config directory already exists:

```bash
ls -d ~/.claude ~/.codex ~/.agents 2>/dev/null
```

- `~/.claude` present -> use `~/.claude/skills/`
- `~/.codex` present -> use `~/.codex/skills/`
- `~/.agents` present -> use `~/.agents/skills/`

Create the directory so the rest of the steps have a target:

```bash
mkdir -p ~/.claude/skills   # replace with the TARGET for your harness
```

**If it fails:** a permission error means you are pointing at a directory you
cannot write. Confirm the path is under the user's home directory (`echo $HOME`),
not a system path.

> **Windows:** `~` is the user profile. The directories are
> `%USERPROFILE%\.claude\skills\`, `%USERPROFILE%\.codex\skills\`, and
> `%USERPROFILE%\.agents\skills\`. Create one with
> `mkdir "$env:USERPROFILE\.claude\skills"` in PowerShell.

---

## Step 2: Put `skills/searchfuse` into the skill directory

The skill is the `skills/searchfuse` folder in this repository: a `SKILL.md` and a
`references/` directory. Copy the whole folder into `TARGET`. There are two
equivalent ways. Use path A unless the user asked for the skills CLI.

### Path A: clone and copy (no extra tooling)

```bash
rm -rf /tmp/searchfuse-src
git clone --depth 1 https://github.com/Wenaixi/searchfuse.git /tmp/searchfuse-src
mkdir -p ~/.claude/skills/searchfuse          # replace with your TARGET
cp -R /tmp/searchfuse-src/skills/searchfuse/. ~/.claude/skills/searchfuse/
```

The copy overwrites any earlier install in place, so running it again just
refreshes the skill.

**If it fails:**
- `git: command not found` -> install git, or use Path B.
- Clone cannot reach GitHub -> check network access, then retry.
- After copying, confirm the skill and its launcher landed:
  ```bash
  ls ~/.claude/skills/searchfuse/SKILL.md ~/.claude/skills/searchfuse/scripts/run.sh ~/.claude/skills/searchfuse/references
  ```
  If `SKILL.md` or `scripts/run.sh` is missing, the copy targeted the wrong path.
  Re-run the `cp` line and check `TARGET`.

### Path B: the skills CLI (third party)

`skills` is a third-party CLI for installing agent skills. It is not required.

```bash
npx -y skills add Wenaixi/searchfuse
```

**If it fails** (the command is unavailable, or it does not place the folder under
your harness's skill directory): fall back to Path A, which needs only git.

> **Windows:** in PowerShell, replace the `cp -R` line with
> `Copy-Item -Recurse -Force "$env:TEMP\searchfuse-src\skills\searchfuse\*" "$env:USERPROFILE\.claude\skills\searchfuse\"`
> and clone into `"$env:TEMP\searchfuse-src"`.

---

## Step 3 (optional): Add more engines

searchfuse does one job, and nothing blocks on setup:

- **Web search (`-q`) works as installed.** The default
  engine is Firecrawl's keyless tier: 1,000 free credits/month, no account, no
  key. Keenable's keyless search (1,000 requests/hour per IP, no signup) backs
  it up, then AnySearch's anonymous tier (rate-limited per IP, a free key lifts
  it), then You.com's keyless search (100 searches/day per IP, no signup). If
  the user wants nothing more, skip to Step 4.
- **More engines mean more quota and better failover.** Add them below when the
  user asked for one or handed you a key.

If the user gave you an engine key, jump to the keyed-engine block at the end of
this step and configure it now.

The best free upgrade is Antigravity CLI (`agy`): it writes synthesized,
cited answers and needs no API key. It requires a one-time
browser sign-in that only the user can complete. Handle it in four idempotent
steps, each safe to re-run.

1. **Probe.** Is `agy` already installed?

   ```bash
   command -v agy
   ```

   If it prints a path, skip the install. If it prints nothing, install it (you
   run this, no user action needed):

   ```bash
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```

2. **Confirm it runs.** This spends no quota and needs no login:

   ```bash
   agy --version
   ```

   `agy: command not found` here means the installer did not add `agy` to this
   shell's PATH: open a new shell, or have the user do so, then probe again.

3. **Sign-in.** `agy` has no offline way to report whether it is already signed
   in, so decide from what you just saw. If `agy` was **already installed** before
   this run, the user most likely signed in earlier: go on to Step 4, whose real
   search is the definitive login check, and only come back here if that search
   reports a sign-in or auth error. If you **just installed** `agy`, it is not
   signed in yet: run it once, then **ask the user to complete the Google sign-in
   in the browser it opens, and wait for them to confirm before you continue.**
   Have them exit `agy` once signed in. You cannot do this sign-in yourself.

   ```bash
   agy   # opens the browser for the user's one-time sign-in, then they exit
   ```

4. **Turn it on.** `antigravity-cli` stays off by default even after sign-in (it
   can take a minute per query), so a working `agy` does not join the search
   chain by itself:

   ```bash
   bash ~/.claude/skills/searchfuse/scripts/run.sh config set engines.antigravity-cli.enabled true
   ```

   On dsh, run the same setting through the plugin instead:
   `npx -y @wenaixi/searchfuse@0.5.1 config set engines.antigravity-cli.enabled true`,
   or turn it on in the Plugins card.

If a browser sign-in is not possible, the keyless Firecrawl, Keenable, AnySearch, and
You.com defaults already keep the CLI fully usable. Add a key only when the user wants a personal
quota on top. Tavily, Exa, and Firecrawl have a free tier and need no card. A free
Keenable key (from https://app.keenable.ai) gives 100,000 requests a month. A free
AnySearch key (from https://anysearch.com) lifts its anonymous rate limit. Run settings through
the launcher (replace the path with your TARGET from Step 1), so they work even on
a host without npx:

One engine may take multiple keys. Join them with commas, for example
`first-key,second-key`. Authentication, rate-limit, and quota failures rotate to
the next key. Network, 5xx, and response parsing failures move directly to the
next engine instead.

Run each one without a value: the CLI then prompts for the key with hidden input (or feed it
from a pipe, e.g. `pbpaste | ... config set tavily.apiKey`), so the key never lands in argv,
the process list, or your shell history.

```bash
bash ~/.claude/skills/searchfuse/scripts/run.sh config set tavily.apiKey       # 1,000 credits/month
bash ~/.claude/skills/searchfuse/scripts/run.sh config set exa.apiKey          # $10/month credit, ~1,400 searches
bash ~/.claude/skills/searchfuse/scripts/run.sh config set firecrawl.apiKey    # personal 1,000 credits/month on top of the keyless quota
bash ~/.claude/skills/searchfuse/scripts/run.sh config set keenable.apiKey     # 100,000 requests/month, no hourly cap
bash ~/.claude/skills/searchfuse/scripts/run.sh config set anysearch.apiKey    # lifts the anonymous per-IP rate limit
```

**If it fails:**
- `agy: command not found` after the installer -> the install did not add `agy` to
  this shell's PATH. Open a new shell, or have the user do so, then re-run `agy`.
- A keyed `config set` writes `~/.searchfuse/config.json`. A permission error there
  means the home directory is not writable by this process.
- Not sure an engine is set up? Step 4 reports exactly which engines are ready.

> **Windows:** the `curl | bash` installer is for macOS and Linux. On Windows,
> agy is usable only if the tool ships a native Windows build on PATH
> (see the "平台支持" section in the skill's `references/cli.md`). The HTTP engines (Tavily, Exa, Firecrawl,
> Keenable, AnySearch, You.com) work the same on Windows.

---

## Step 4: Verify

First, run the diagnosis through the launcher. It spends no quota. (On a
machine where the launcher resolves to npx or bunx, the first call may download
the pinned package; that is how those runners work.)

```bash
bash ~/.claude/skills/searchfuse/scripts/run.sh doctor   # replace with your TARGET
```

The launcher prints its runtime selection first (whether it chose a `searchfuse`
on PATH, `npx`, or `bunx`), then chains searchfuse's own report below a
`--- searchfuse doctor ---` line. That report, on a healthy bare machine, looks
like this (trimmed):

```
Node
  version: 26.14.0
  minimum: 22.19.0
  status:  OK

Aggregate
  mode:     chain (sequential fallback)
  deadline: 8000 ms (whole run)
  - antigravity-cli  skip     关闭（enabled: false）
  - tavily           skip     本机不可用（缺少密钥或命令）
  - exa              skip     本机不可用（缺少密钥或命令）
  - firecrawl        FUSED    参与融合
  - keenable         FUSED    参与融合
  - anysearch        FUSED    参与融合
  - youcom           FUSED    参与融合

MCP
  - context7         on       https://mcp.context7.com/mcp
  - grep             on       https://mcp.grep.app
  note: these are config facts only; live connection results appear in the plugin log

search (search the web)
  resolved: firecrawl
  - firecrawl        READY    keyless: works with no key and no signup (Firecrawl grants 1,000 free credits/month, metered per IP per day). Set a free key for your own quota.
  - keenable         READY    keyless: works with no key and no signup (1,000 requests/hour, shared by everyone on this IP). Set a free key for 100,000 requests/month of your own.
  - anysearch        READY    built in, needs nothing installed
  - youcom           READY    keyless: works with no key and no signup (100 searches/day, shared by everyone on this IP).
  - antigravity-cli  disabled  binary "agy" not found on PATH (sign-in also required, once)
  - tavily           not set  no API key (not in TAVILY_API_KEY or the config file)
      fix: searchfuse config set tavily.apiKey <key>
  - exa              not set  no API key (not in EXA_API_KEY or the config file)
      fix: searchfuse config set exa.apiKey <key>

fetch (fetch a web page)
  resolved: firecrawl
  - firecrawl        READY    built in, needs nothing installed
  - keenable         READY    keyless: works with no key and no signup (1,000 requests/hour, shared by everyone on this IP). Set a free key for 100,000 requests/month of your own.
  - native           READY    built in, needs nothing installed

```

How to read it:

- **`Node status: OK`** means the runtime meets the floor (22.19+). If it says
  `TOO OLD`, upgrade Node and stop here, because nothing else will work.
- **`search resolved: <engine>`** means a web engine is ready. Keyless Firecrawl,
  Keenable, AnySearch, and You.com make this true on a bare install. Only
  `searchfuse config set engine <name>` changes which engine comes first: a
  configured key or an enabled agy just makes that engine usable when its turn
  comes, without changing the queue order. If it reads `(none available)`, the
  installation is inconsistent: reinstall this exact release before adding
  credentials. Each not-ready engine prints a `fix:` line when setup can help.

Then run one real search to confirm the whole path end to end:

```bash
bash ~/.claude/skills/searchfuse/scripts/run.sh -q "current Node.js LTS version"   # replace with your TARGET
```

Expect JSON on stdout: a `results` array whose first entry has an `engine` naming
who answered and an `items` list with `url`s. That is a working install.

**If it fails:**
- The launcher printed a JSON diagnosis and exited 78 -> no runtime could run
  searchfuse: no compatible `searchfuse` on PATH, no `npx`, and no `bunx`. Read the
  `nextSteps` field in that JSON and relay it. The manual path in phase A is to
  install Node 22.19+ (https://nodejs.org) or Bun (https://bun.sh), then re-run
  this step, since no native artifact is published yet. Do not report searchfuse
  as broken.
- `Every engine for the web source failed` -> the engines themselves errored at
  runtime (no network, a timeout, or spent quotas), not a setup gap: keyless
  Firecrawl, Keenable, AnySearch, and You.com mean a bare install always has a search engine. Read the per-engine
  attempt lines for the actual cause.
- A timeout -> retry once with `--timeout 300000`. agy runs take 10-30 seconds.
- Any other message -> run `searchfuse doctor`. It reports Node version, each
  engine's readiness with the reason, where every config value came from, and
  which engines are cooling. Most error messages already name their own fix.

---

## Done

The skill is installed and search works. From now on you do not type these
commands by hand: the skill triggers on its own when a task needs current
information, or a fresh fact to verify. To change engines or add a key later, see
[`skills/searchfuse/references/configure.md`](skills/searchfuse/references/configure.md).
