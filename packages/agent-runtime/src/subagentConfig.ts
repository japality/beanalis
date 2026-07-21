/** Resolve model + routing for sub-agents (lighter override optional). */
export function resolveSubagentModel(options: {
  parentModel?: string;
  subagentModel?: string;
  parentAutoRoute?: boolean;
}): { model?: string; autoRoute: boolean } {
  const override = options.subagentModel?.trim();
  if (override) {
    return { model: override, autoRoute: false };
  }
  return {
    model: options.parentModel,
    autoRoute: options.parentAutoRoute ?? false,
  };
}

export function subagentModelFromEnv(): string | undefined {
  const v = process.env.BEANALIS_SUBAGENT_MODEL?.trim();
  return v || undefined;
}

export interface SubagentBudgetConfig {
  maxSteps: number;
  maxParallel: number;
  maxTokensPerSubagent?: number;
  maxTokensPerBatch?: number;
}

export function resolveSubagentBudgets(config: {
  subagentMaxSteps?: number;
  subagentMaxParallel?: number;
  subagentMaxTokens?: number;
  subagentMaxBatchTokens?: number;
}): SubagentBudgetConfig {
  const maxSteps = config.subagentMaxSteps ?? 50;
  const maxParallel = Math.max(1, Math.min(config.subagentMaxParallel ?? 3, 4));
  const maxTokens = config.subagentMaxTokens ?? 0;
  const maxBatchTokens = config.subagentMaxBatchTokens ?? 0;
  return {
    maxSteps,
    maxParallel,
    maxTokensPerSubagent: maxTokens > 0 ? maxTokens : undefined,
    maxTokensPerBatch: maxBatchTokens > 0 ? maxBatchTokens : undefined,
  };
}

export function subagentBudgetsFromEnv(): {
  subagentMaxSteps?: number;
  subagentMaxParallel?: number;
  subagentMaxTokens?: number;
  subagentMaxBatchTokens?: number;
} {
  const steps = Number(process.env.BEANALIS_SUBAGENT_MAX_STEPS);
  const parallel = Number(process.env.BEANALIS_SUBAGENT_MAX_PARALLEL);
  const tokens = Number(process.env.BEANALIS_SUBAGENT_MAX_TOKENS);
  const batchTokens = Number(process.env.BEANALIS_SUBAGENT_MAX_BATCH_TOKENS);
  return {
    ...(Number.isFinite(steps) && steps > 0 ? { subagentMaxSteps: steps } : {}),
    ...(Number.isFinite(parallel) && parallel > 0 ? { subagentMaxParallel: parallel } : {}),
    ...(Number.isFinite(tokens) && tokens > 0 ? { subagentMaxTokens: tokens } : {}),
    ...(Number.isFinite(batchTokens) && batchTokens > 0
      ? { subagentMaxBatchTokens: batchTokens }
      : {}),
  };
}

function mergeAbortSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((s): s is AbortSignal => !!s);
  if (!active.length) return undefined;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(active);
  }
  const ac = new AbortController();
  for (const s of active) {
    if (s.aborted) {
      ac.abort(s.reason);
      return ac.signal;
    }
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

/** Shared token budget across a parallel sub-agent batch. */
export function createSubagentBatchBudgetAbort(maxBatchTokens?: number): {
  signal?: AbortSignal;
  onStepTokens: (usage?: { promptTokens: number; completionTokens: number }) => void;
} {
  if (!maxBatchTokens) {
    return { onStepTokens: () => {} };
  }
  const budgetAc = new AbortController();
  let total = 0;
  return {
    signal: budgetAc.signal,
    onStepTokens(usage) {
      if (!usage || budgetAc.signal.aborted) return;
      total += usage.promptTokens + usage.completionTokens;
      if (total > maxBatchTokens) {
        budgetAc.abort(
          new Error(`Sub-agent batch token budget exceeded (${total} > ${maxBatchTokens})`)
        );
      }
    },
  };
}

/** Token budget abort merged with parent signals. */
export function createSubagentBudgetAbort(
  parentSignals: Array<AbortSignal | undefined>,
  maxTokens?: number
): { signal?: AbortSignal; onStepTokens: (usage?: { promptTokens: number; completionTokens: number }) => void } {
  if (!maxTokens) {
    return {
      signal: mergeAbortSignals(parentSignals),
      onStepTokens: () => {},
    };
  }
  const budgetAc = new AbortController();
  let total = 0;
  return {
    signal: mergeAbortSignals([...parentSignals, budgetAc.signal]),
    onStepTokens(usage) {
      if (!usage || budgetAc.signal.aborted) return;
      total += usage.promptTokens + usage.completionTokens;
      if (total > maxTokens) {
        budgetAc.abort(
          new Error(`Sub-agent token budget exceeded (${total} > ${maxTokens})`)
        );
      }
    },
  };
}

export { mergeAbortSignals };
