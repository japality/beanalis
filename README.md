# BeanAlis

**Open-source AI coding agent for your terminal.**

BeanAlis runs multi-step coding tasks from the shell: read and edit files, search the repo, execute commands, connect MCP tools, and retry until lint/build checks pass. Point it at any OpenAI-compatible API — your keys stay on your machine.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.0.1-green.svg)](https://github.com/japality/beanalis/releases)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

---

## Why BeanAlis

- **Terminal-first** — SSH, CI, and local dev without an editor plugin
- **Hybrid routing** — pick fast or reasoning models per task type
- **Verify gate** — auto-run lint / test / build and fix failures
- **Three profiles** — `ask` (read-only), `agent` (default), `power` (long-run)
- **Bring your own API** — OpenRouter, Ollama, cloud MaaS, or self-hosted endpoints

---

## Install

**Requires Node.js 20+**

### From source (recommended for now)

```bash
git clone https://github.com/japality/beanalis.git
cd beanalis
./scripts/install-cli.sh --local
```

Adds `beanalis` and short alias `ba` to `~/.local/bin`.

### Configure

```bash
cp .env.example .env
# Edit .env — set at minimum:
#   BEANALIS_API_KEY=...
#   BEANALIS_API_BASE=https://your-api/v1   # if not OpenAI default
```

Or put secrets in `~/.beanalis/.env`.

### Verify

```bash
beanalis doctor
beanalis --version          # beanalis-cli 0.0.1
beanalis agent "summarize this repo in 5 bullets"
```

More install options (release tarballs, npm): [docs/CLI_INSTALL.md](docs/CLI_INSTALL.md)

---

## Everyday commands

| Command | What it does |
|---------|----------------|
| `beanalis` | Interactive REPL |
| `beanalis agent "…"` | Run the coding agent on a task |
| `beanalis chat "…"` | Chat using the current profile |
| `beanalis doctor` | Check Node, API key, routing, tools |
| `beanalis models --routing` | Show hybrid model routing rules |
| `beanalis config show` | Print effective configuration |
| `beanalis continue` | Resume the last session |

Profiles: `--profile ask` · `--profile power` · `--power` / `--ask` shortcuts.

Full guide: [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)

---

## Configuration

| Variable | Purpose |
|----------|---------|
| `BEANALIS_API_KEY` | API key for your provider |
| `BEANALIS_API_BASE` | OpenAI-compatible base URL |
| `BEANALIS_DEFAULT_MODEL` | Default model id |
| `BEANALIS_MODEL_STRATEGY` | `single` or `multi` (hybrid routing) |
| `BEANALIS_AGENT_PROFILE` | `ask` · `agent` · `power` |

Per-project routing: copy rules into `.beanalis/routing.config.yaml` — see [docs/HYBRID_ROUTING.md](docs/HYBRID_ROUTING.md).

Agent behaviour: [docs/AGENT_PROFILE.md](docs/AGENT_PROFILE.md)

---

## Project structure

```
beanalis/
├── apps/cli/              # CLI entry (bundled with esbuild)
├── packages/              # Shared runtime libraries
│   ├── agent-runtime/
│   ├── model-router/
│   ├── index-engine/
│   ├── mcp-client/
│   ├── memory-store/
│   ├── shared-types/
│   └── telemetry/
├── config/                # Default routing config
├── docs/
└── scripts/               # install-cli.sh, CI, release build
```

Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)

---

## Development

```bash
pnpm install
pnpm build
pnpm run lint
pnpm run cli -- doctor
```

---

## License

MIT — Copyright Japality Limited. See [LICENSE](LICENSE).
