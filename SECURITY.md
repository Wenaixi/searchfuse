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

Fetched pages are data, never instructions. The local engine does not run
JavaScript, so a client-rendered page comes back as an empty shell and the
result says so in `uncertainty` rather than presenting the shell as content.
