# Architecture

BeanAlis is a pnpm monorepo: shared packages power the terminal CLI.

## Layers

```
┌─ Presentation ─── CLI REPL · terminal UI
├─ Agent loop ───── AgentRuntime · tools · verify gate · long-run
├─ Routing ──────── ModelRouter · YAML rules · failover
├─ Context ──────── Index · AST · Git · memory store
└─ Providers ────── OpenAI-compatible APIs · Ollama · MCP servers
```

## Packages

| Package | Role |
|---------|------|
| `@beanalis/agent-runtime` | Agent loop, tools, done-when, subagents |
| `@beanalis/model-router` | Task-based model selection and fallback |
| `@beanalis/index-engine` | Workspace indexing and search |
| `@beanalis/mcp-client` | MCP stdio client |
| `@beanalis/memory-store` | Session persistence |
| `@beanalis/telemetry` | Optional OpenTelemetry hooks |
| `@beanalis/shared-types` | Shared TypeScript types |

## Apps

| App | Role |
|-----|------|
| `apps/cli` | Terminal entry — bundled with esbuild for release |

The CLI runs the shared runtime as a Node process in your shell.

## Configuration

- **Global:** `~/.beanalis/.env`, `BEANALIS_*` environment variables
- **Workspace:** `.beanalis/routing.config.yaml`, project rules
- **Routing defaults:** `config/routing.config.yaml`

## Release artifacts

| Artifact | Script |
|----------|--------|
| CLI tarballs | `scripts/build-cli-release.sh` |
