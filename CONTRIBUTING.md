# Contributing to SearchFuse

First, the policy: **SearchFuse does not accept pull requests.** It is a
deliberately small tool with a single maintainer who reviews and owns every
line, and keeping that loop tight is what keeps it dependable.

Two contributions that genuinely help:

- **[Open an issue](https://github.com/Wenaixi/searchfuse/issues).** Bugs,
  ideas, a confusing error message, docs that read wrong. Issues get read and
  drive what gets built. The templates tell you what to include.
- **Fork it.** The MIT license means your copy is fully yours: rename it,
  rewire it, publish it. No permission needed.

Everything below is for people working on a fork.

## Getting set up

```bash
pnpm install
pnpm build       # vite build to dist/, tsc dsh entries, refresh the build stamp
pnpm build:dsh   # only re-emit dsh/*.js (does not refresh the build stamp)
pnpm typecheck   # all four tsconfigs
pnpm test        # build, then the full vitest run (includes scripts/*.test.mjs and the pack manifest)
pnpm test:unit   # build-stamp check, then vitest run
pnpm lint        # Biome
pnpm badges:check # DSH badge matches engines.dsh; also runs the badge self-check
node scripts/check-build-stamp.mjs  # confirm artifacts correspond to current inputs
```

Several suites read or import gitignored build artifacts (`dist/config-view.js`,
`dist/kernel.js`, `dsh/index.js`, `dsh/client.js`). On a clean checkout run
`pnpm build` before `pnpm typecheck` and before `pnpm test:unit`; otherwise
typecheck reports `TS2882` for the missing `dist` module and runtime suites see
missing generated files. `pnpm test` rebuilds before running so those suites
never validate stale output. `pnpm test:unit` first verifies the build stamp:
when any build input changed since the last `pnpm build`, it exits with an
error instead of running the suites on stale output.

Requires Node 22.19+. CI runs the full gate on Linux (Node 22, 24, 26) and Windows (Node 22, 26). Platform-specific test suites are gated in code with `SPAWNS_FAKE_CLI` and `expectPosixMode`.

## Tests never go online

Unit tests must not touch the network. The HTTP engines (Tavily, Exa,
Firecrawl, Keenable, AnySearch, You.com) are exercised with a stubbed `fetch`, a page fetch runs against the
loopback server in `src/testing/helpers.ts`, and the
`agy` subprocess engine is replaced with a fake CLI that echoes canned
envelopes. A fake CLI is a POSIX shell script, so the suites that spawn one run
on Unix only and are skipped on Windows. Real `agy` calls spend quota and
are end-to-end checks, not unit tests, so they stay out of `pnpm test`.

Tests are co-located: most modules have an adjacent `*.test.ts`. Add or update a
test in the same commit as any behavior change. Release and repository gates
live in `scripts/*.test.mjs`; the client manifest check lives in
`test/client-manifest.test.ts`.

## Live MCP integration tests

`src/mcp/real-server.integration.test.ts` talks to two real anonymous MCP
servers (`mcp.grep.app` and `mcp.context7.com`). It is opt-in because it needs
real network access, so the default suite skips it:

```bash
MODSEARCH_LIVE=1 pnpm vitest run src/mcp/real-server.integration.test.ts
```

In PowerShell, set the variable first:
`$env:MODSEARCH_LIVE='1'; pnpm vitest run src/mcp/real-server.integration.test.ts`.

No API key is needed (both servers are anonymous), but they are shared and
rate-limited. A failure here usually means the upstream MCP protocol or
endpoint changed, not that the local client is wrong; check the server's
documentation before changing the client.

## Releases

The release gates are the same locally and in CI: `pnpm build`, `pnpm typecheck`,
`pnpm lint`, `pnpm badges:check`, and `pnpm test:unit` (or `pnpm test`). `pnpm release <version|patch|minor|major>` requires a clean
`main` branch, an unused tag and a non-empty CHANGELOG section, runs those
gates, bumps the version and stamped version strings, refreshes the build
stamp, then commits, tags and pushes. It does not publish to npm.

This repository is a fork, so a pushed tag does not start GitHub Actions. After
pushing a release commit and tag, start the publisher manually from `main`:

```bash
gh workflow run release.yml --repo Wenaixi/searchfuse --ref main
```

The workflow reads the version from `package.json` rather than
`GITHUB_REF_NAME`, refuses a tag that disagrees with `package.json`, refuses a
manual dispatch from a branch other than `main`, skips publishing when that
version is already on the registry, and falls back from OIDC trusted publishing
to the `NPM_TOKEN` secret for a first publish.

## Commits

Use Conventional Commits (`feat`, `fix`, `docs`, `test`, `chore`, ...), one change
per commit, imperative summary under 72 characters, no trailing period. Put the
why in the body, not a restatement of the diff. Do not mix a pure refactor or
formatting pass with a behavior change, and add the test in the same commit as
the behaviour it covers. Never use `--amend` to hide a failed hook: fix the
problem and make a new commit. Do not push without the maintainer asking.

For the lay of the land, read `docs/architecture.md`. `README.md` covers what
the product does, and `docs/adding-an-engine.md` and
`docs/native-fetch-reference.md` go deeper on the engine and fetch layers.
