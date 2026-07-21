# Security Policy

## Supported versions

| Version | Supported |
|---------|-----------|
| 0.0.x   | Yes       |
| < 0.0.1 | No        |

## Reporting a vulnerability

**Please do not open public GitHub issues for security vulnerabilities.**

Contact the maintainers privately with:

- Description of the issue
- Steps to reproduce
- Impact assessment (data exposure, RCE, etc.)
- Affected component (CLI)

We aim to acknowledge within **72 hours** and provide a fix or mitigation timeline within **14 days** for confirmed issues.

## Scope

In scope:

- BeanAlis CLI in this repository
- Default tool sandbox (file writes, terminal command guards)
- Secret handling (API keys in env / `~/.beanalis`)

Out of scope:

- Third-party models or API providers
- User-configured MCP servers

## Safe usage

- Store `BEANALIS_API_KEY` in `.env` or `~/.beanalis/.env` — never commit keys
- Review MCP server configs before enabling
- Use `--readonly` / ask mode for untrusted prompts on sensitive repos
