# Security Policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub Security Advisories: go to the repository's
**Security** tab and choose **Report a vulnerability**. That opens a private
channel with the maintainers. We aim to acknowledge a report within a few days.

Helpful things to include: the affected version (`searchfuse --version`), the URL
or input that triggers it, and the smallest reproduction you can manage.

## Scope

The most sensitive surface is the outbound HTTP calls to search-engine APIs
and the query text an agent sends to them. Credential handling and the output
boundaries are summarised here.

### Keys and outbound output

- Keys live in `~/.searchfuse/config.json` at mode 0600 in a 0700 directory.
  There is no keychain integration and no encryption at rest: file permissions
  plus the output boundaries below are the protection.
- `config show`, `doctor`, and the dsh settings card mask keys. Referenced
  external text (gateway error bodies, subprocess stderr) is scrubbed before
  reaching the terminal, `attempts`, `warnings`, or the cooldown state file.
- Environment variables (`TAVILY_API_KEY`, `EXA_API_KEY`, `FIRECRAWL_API_KEY`,
  `KEENABLE_API_KEY`, `ANYSEARCH_API_KEY`) override the file and are never
  written to disk.

### Untrusted page content

Fetched pages are data, never instructions.

- In dsh, `web_fetch` is served by the `searchfuse` fetch provider. Its default
  chain is `firecrawl`, then `keenable` (cloud readers that process the URL on
  their own infrastructure), then the built-in local `native` fetcher. Cloud
  readers receive the public URL, so do not send internal URLs to them.
- The local `native` fetcher does not run JavaScript, so a client-rendered page
  can come back as an empty shell. Fetch results have no `uncertainty` channel
  and are not flagged separately: treat such a shell as untrusted or empty
  content.
- Target checks reject private, reserved, and cloud metadata addresses before
  cloud readers receive them. `allowPrivateNetwork` only affects the local
  `native` fetcher; metadata endpoints stay blocked even when it is on.

### Known boundaries

- `native` domain fetches pin the DNS addresses that passed the check into an
  undici `Agent`. That path does not use `engines.native.proxy`, environment
  proxies such as `NODE_USE_ENV_PROXY` or `HTTP(S)_PROXY`, or a proxy's fake-IP
  resolution. Do not rely on it behind an environment proxy or a fake-IP-only
  proxy until that deployment has been validated.
- Structured outputs (`config show`, `doctor`, settings card summaries, and
  validation errors) mask every URL query value and reject write-back of masked
  placeholders. Free-form upstream error text is scrubbed with `redactSecrets`;
  its URL branch masks only URLs that carry userinfo, so a URL without userinfo
  whose query values are short and use an unrecognized parameter name can
  retain those values in arbitrary error text. Known request secrets and common
  token shapes are still scrubbed.
