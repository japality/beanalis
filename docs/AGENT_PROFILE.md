# Agent profiles

BeanAlis exposes three profiles that map to common product modes.

| Profile | Mode | Writes files | Long-run | Typical max steps |
|---------|------------|--------------|----------|-------------------|
| **ask** | Chat / Ask mode | No | No | ~20 |
| **agent** (default) | Full coding agent | Yes | Yes | ~80 |
| **power** | Long-session coding agents | Yes | Yes (extended) | ~100 |

## CLI usage

```bash
beanalis chat "what does this repo do?" --profile ask
beanalis agent "fix the failing test"              # default agent profile
beanalis agent "implement auth end-to-end" --profile power --loops 15
```

Shortcuts: `--ask` · `--power`

Environment default: `BEANALIS_AGENT_PROFILE=ask|agent|power`

## When to use which

- **ask** — exploration, explanation, review without edits
- **agent** — everyday feature work, bug fixes, refactors
- **power** — multi-file features, migrations, batch refactors with verify gate
