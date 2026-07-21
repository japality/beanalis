# Getting started

Five-minute path from zero to a working CLI agent.

## Prerequisites

- **Node.js 20+**
- An **OpenAI-compatible API** key (OpenRouter, OpenAI, Ollama gateway, etc.)

---

## Install and run

```bash
git clone https://github.com/japality/beanalis.git
cd beanalis
./scripts/install-cli.sh --local

cp .env.example .env   # edit BEANALIS_API_KEY
beanalis doctor
beanalis agent "list files and summarize the project"
```

Useful commands:

```bash
beanalis chat "explain hybrid routing"
beanalis models --routing
beanalis config show
```

See [CLI_INSTALL.md](CLI_INSTALL.md) for global install from releases.

---

## Profiles

| Profile | Use when |
|---------|----------|
| `ask` | Read-only Q&A — no file writes |
| `agent` | Default coding agent — tools + verify gate |
| `power` | Long-horizon tasks — more steps and auto-continue |

CLI: `--profile ask` · `--profile power` · `--power` shortcut

Details: [AGENT_PROFILE.md](AGENT_PROFILE.md)

---

## Next steps

- [Architecture](ARCHITECTURE.md)
- [Hybrid routing](HYBRID_ROUTING.md)
- [Compliance notes](COMPLIANCE.md)
