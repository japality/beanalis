# Hybrid model routing

BeanAlis can route each task to a different model based on rules in `routing.config.yaml`.

## How it works

1. The router classifies the task (codegen, review, chat, …).
2. Rules pick a primary model and fallbacks.
3. On failure or timeout, the next model in the chain is tried.

Default config lives in `config/routing.config.yaml`. Override per workspace:

```yaml
# .beanalis/routing.config.yaml
defaultModel: your-model-id
rules:
  - match: { task: codegen }
    model: fast-coding-model
    fallbacks: [backup-model]
```

## CLI

The CLI uses `@beanalis/model-router`. Set `BEANALIS_MODEL_STRATEGY=single` to disable multi-model routing and always use `BEANALIS_DEFAULT_MODEL`.

Inspect active routing:

```bash
beanalis models --routing
```

## Strategy modes

| Mode | Behavior |
|------|----------|
| `multi` (default) | Route by task type |
| `single` | Always use default model |

CLI flags: `--single-model` · `--multi-model` · `--model-strategy multi`
