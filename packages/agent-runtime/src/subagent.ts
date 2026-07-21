import { createSubagentBudgetAbort, createSubagentBatchBudgetAbort, mergeAbortSignals } from "./subagentConfig.js";
import type { StepRecord } from "@beanalis/shared-types";
import type { AgentRuntime, AgentOptions, Tool, ExecutionContext } from "./runtime.js";
import { createBuiltinTools, type BuiltinToolsOptions } from "./tools.js";
import { summarizeLoopSteps } from "./longRunProgress.js";

const SUBAGENT_SYSTEM = `You are a BeanAlis sub-agent delegated by the parent agent for one bounded subtask.

Rules:
1. Complete only the assigned subtask; do not expand scope
2. You may use read/write/edit/search/terminal tools
3. Do not spawn further subtasks
4. End with a concise summary: what you did, files changed, command results
5. Paths must be workspace-relative`;

export interface SubagentRunResult {
  subtask: string;
  summary: string;
  steps: number;
  toolsTrail: string;
  error?: string;
  tokens?: number;
  model?: string;
  latencyMs?: number;
}

export interface SubagentToolOptions {
  agent: AgentRuntime;
  parentOptions: Pick<
    AgentOptions,
    "model" | "workspaceRoot" | "sessionId" | "autoRoute" | "abortSignal"
  >;
  maxSteps?: number;
  maxSubagents?: number;
  /** Max concurrent sub-agents when using tasks[] batch (default 3). */
  maxParallel?: number;
  maxTokensPerSubagent?: number;
  /** Shared token cap across all sub-agents in one parallel batch. */
  maxTokensPerBatch?: number;
  batchTokenBudget?: ReturnType<typeof createSubagentBatchBudgetAbort>;
  /** Resolve batch cancel signal at execution time. */
  getBatchAbortSignal?: () => AbortSignal | undefined;
  toolOptions?: BuiltinToolsOptions;
  /** When set, sub-agents use these tools instead of the default set. */
  tools?: Tool[];
  onSubagentStart?: (info: { index: number; task: string; parallel: boolean }) => void;
  onSubagentStep?: (info: {
    index: number;
    task: string;
    stepIndex: number;
    step: StepRecord;
  }) => void;
  onSubagentEnd?: (info: { index: number; task: string; error?: string }) => void;
  onSubagentBatchStart?: (info: { total: number }) => void;
  onSubagentBatchEnd?: (info: { total: number; failed: number }) => void;
}

function toolsUsedSummary(steps: StepRecord[]): string {
  const s = summarizeLoopSteps(steps);
  return s === "(no tool calls)" ? "" : s;
}

export function primaryModelFromSteps(steps: StepRecord[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i--) {
    const m = steps[i]?.model;
    if (m) return m;
  }
  return undefined;
}

async function runPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      if (shouldStop?.()) break;
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function shouldStopSubagentRun(opts: SubagentToolOptions, ctx: ExecutionContext): () => boolean {
  return () => {
    if (opts.getBatchAbortSignal?.()?.aborted) return true;
    if (opts.batchTokenBudget?.signal?.aborted) return true;
    if (ctx.abortSignal?.aborted) return true;
    if (opts.parentOptions.abortSignal?.aborted) return true;
    return false;
  };
}

function batchRunOpts(
  opts: SubagentToolOptions,
  batchBudget: ReturnType<typeof createSubagentBatchBudgetAbort>
): SubagentToolOptions {
  return {
    ...opts,
    batchTokenBudget: batchBudget,
  };
}

function resolveRunAbortSignals(
  opts: SubagentToolOptions,
  ctx: ExecutionContext
): AbortSignal | undefined {
  return mergeAbortSignals([
    opts.parentOptions.abortSignal,
    opts.getBatchAbortSignal?.(),
    opts.batchTokenBudget?.signal,
    ctx.abortSignal,
  ]);
}

async function executeSubagentRun(
  opts: SubagentToolOptions,
  task: string,
  context: string,
  ctx: ExecutionContext,
  spawnIndex: number
): Promise<SubagentRunResult> {
  const prompt = context
    ? `${task}\n\n--- Context from parent agent ---\n${context.slice(0, 6000)}`
    : task;

  const tools =
    opts.tools ??
    createBuiltinTools({
      enableWrite: true,
      enableTerminal: true,
      ...opts.toolOptions,
    });

  const budget = createSubagentBudgetAbort(
    [resolveRunAbortSignals(opts, ctx)],
    opts.maxTokensPerSubagent
  );

  let latencyMs = 0;

  const result = await opts.agent.run(prompt, {
    ...opts.parentOptions,
    tools,
    systemPrompt: SUBAGENT_SYSTEM,
    maxSteps: opts.maxSteps ?? 40,
    maxContinues: 2,
    autoContinue: true,
    history: undefined,
    workspaceRoot: ctx.workspaceRoot,
    sessionId: `${ctx.sessionId}:sub:${spawnIndex}`,
    parallelTools: true,
    abortSignal: budget.signal,
    onStep: (record) => {
      latencyMs += record.latencyMs ?? 0;
      budget.onStepTokens(record.usage);
      opts.batchTokenBudget?.onStepTokens(record.usage);
      opts.onSubagentStep?.({
        index: spawnIndex,
        task,
        stepIndex: record.index,
        step: record,
      });
    },
  });

  const budgetAbort =
    budget.signal?.aborted && !result.error
      ? budget.signal.reason instanceof Error
        ? budget.signal.reason.message
        : "Sub-agent token budget exceeded"
      : undefined;
  const batchAbort =
    opts.batchTokenBudget?.signal?.aborted && !result.error && !budgetAbort
      ? opts.batchTokenBudget.signal.reason instanceof Error
        ? opts.batchTokenBudget.signal.reason.message
        : "Sub-agent batch token budget exceeded"
      : undefined;
  const parentAbort =
    mergeAbortSignals([
      opts.parentOptions.abortSignal,
      opts.getBatchAbortSignal?.(),
      opts.batchTokenBudget?.signal,
    ])?.aborted &&
    !result.error &&
    !budgetAbort &&
    !batchAbort
      ? "Sub-agent batch cancelled"
      : undefined;

  return {
    subtask: task.slice(0, 200),
    summary: result.finalAnswer.slice(0, 5000),
    steps: result.steps.length,
    toolsTrail: toolsUsedSummary(result.steps),
    error: result.error ?? budgetAbort ?? batchAbort ?? parentAbort,
    tokens: result.totalUsage?.totalTokens,
    model: primaryModelFromSteps(result.steps) ?? opts.parentOptions.model,
    latencyMs: latencyMs || undefined,
  };
}

/** Run one sub-agent without spawn_subtask nesting (retry path). */
export async function runIsolatedSubagent(
  opts: SubagentToolOptions,
  task: string,
  ctx: ExecutionContext,
  spawnIndex = 1,
  context = ""
): Promise<SubagentRunResult> {
  return executeSubagentRun(opts, task, context, ctx, spawnIndex);
}

/** Run a parallel batch outside spawn_subtask (auto-spawn path). */
export async function runParallelIsolatedSubagents(
  opts: SubagentToolOptions,
  tasks: string[],
  ctx: ExecutionContext,
  context = "",
  maxParallel = 3
): Promise<SubagentRunResult[]> {
  const limit = opts.maxParallel ?? maxParallel;
  const batchBudget = createSubagentBatchBudgetAbort(opts.maxTokensPerBatch);
  const runOpts = batchRunOpts(opts, batchBudget);
  const stop = shouldStopSubagentRun(runOpts, ctx);
  opts.onSubagentBatchStart?.({ total: tasks.length });
  const results = await runPool(
    tasks,
    limit,
    async (task, index) => {
      runOpts.onSubagentStart?.({ index, task, parallel: true });
      try {
        const r = await executeSubagentRun(runOpts, task, context, ctx, index + 1);
        runOpts.onSubagentEnd?.({ index, task, error: r.error });
        return r;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        runOpts.onSubagentEnd?.({ index, task, error: msg });
        return {
          subtask: task.slice(0, 200),
          summary: "",
          steps: 0,
          toolsTrail: "",
          error: msg,
        };
      }
    },
    stop
  );
  opts.onSubagentBatchEnd?.({
    total: tasks.length,
    failed: results.filter((r) => r.error).length,
  });
  return results;
}

/** Text block for parent agent after parallel sub-agents finish. */
export function buildSubagentIntegrationSummary(results: SubagentRunResult[]): string {
  return results
    .map((r, i) => {
      const head = `### Sub-agent ${i + 1}: ${r.subtask}`;
      if (r.error) return `${head}\nERROR: ${r.error}`;
      const trail = r.toolsTrail ? `\nTools: ${r.toolsTrail}` : "";
      const meta =
        r.model || r.steps || r.tokens || r.latencyMs
          ? `\n(${[
              r.model,
              r.steps != null ? `${r.steps} steps` : "",
              r.tokens != null ? `${r.tokens} tok` : "",
              r.latencyMs != null ? `${r.latencyMs}ms` : "",
            ]
              .filter(Boolean)
              .join(" · ")})`
          : "";
      return `${head}${meta}\n${r.summary}${trail}`;
    })
    .join("\n\n");
}

export interface SubagentBatchStats {
  count: number;
  failed: number;
  totalSteps: number;
  totalTokens: number;
  totalLatencyMs: number;
  models: string[];
}

export function buildSubagentBatchStats(results: SubagentRunResult[]): SubagentBatchStats {
  const models = new Set<string>();
  let totalSteps = 0;
  let totalTokens = 0;
  let totalLatencyMs = 0;
  let failed = 0;
  for (const r of results) {
    if (r.error) failed++;
    if (r.model) models.add(r.model);
    totalSteps += r.steps ?? 0;
    totalTokens += r.tokens ?? 0;
    totalLatencyMs += r.latencyMs ?? 0;
  }
  return {
    count: results.length,
    failed,
    totalSteps,
    totalTokens,
    totalLatencyMs,
    models: [...models],
  };
}

export function formatSubagentBatchStats(stats: SubagentBatchStats): string {
  const parts: string[] = [];
  if (stats.totalSteps) parts.push(`${stats.totalSteps} steps`);
  if (stats.totalTokens) parts.push(`${stats.totalTokens} tok`);
  if (stats.totalLatencyMs) parts.push(`${stats.totalLatencyMs}ms`);
  if (stats.models.length) parts.push(stats.models.join(", "));
  if (stats.failed) parts.push(`${stats.failed} failed`);
  return parts.join(" · ");
}

/** Collect write/edit paths from sub-agent tool trails. */
export function collectSubagentChangedPaths(results: SubagentRunResult[]): string[] {
  const paths = new Set<string>();
  for (const r of results) {
    if (!r.toolsTrail) continue;
    for (const line of r.toolsTrail.split("\n")) {
      const write = line.match(/^✓ write\s+(\S+)/);
      const edit = line.match(/^✓ edit\s+(\S+)/);
      if (write?.[1]) paths.add(write[1]);
      if (edit?.[1]) paths.add(edit[1].replace(/\s*\([^)]*\)\s*$/, ""));
    }
  }
  return [...paths];
}

/** Delegated sub-task execution (single or parallel batch). */
export function createSubagentTool(opts: SubagentToolOptions): Tool {
  let spawned = 0;
  const maxSubagents = opts.maxSubagents ?? 4;
  const maxParallel = opts.maxParallel ?? 3;

  return {
    name: "spawn_subtask",
    description:
      "Delegate sub-task(s) to isolated sub-agent(s). " +
      "Use `task` for one, or `tasks` (string array) for parallel batch (max 3 concurrent). " +
      "Returns summary — not full tool logs.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description: "Single sub-task (use this OR tasks, not both)",
        },
        tasks: {
          type: "array",
          items: { type: "string" },
          description: "Multiple sub-tasks to run in parallel",
        },
        context: {
          type: "string",
          description: "Optional shared context from parent",
        },
      },
    },
    async execute(args, ctx: ExecutionContext) {
      const context = args.context ? String(args.context).trim() : "";
      const batchRaw = args.tasks;
      const batch = Array.isArray(batchRaw)
        ? batchRaw.map((t) => String(t).trim()).filter(Boolean)
        : [];

      if (batch.length > 0) {
        if (spawned + batch.length > maxSubagents) {
          return {
            error: true,
            message: `Sub-agent limit: need ${batch.length} slots but only ${maxSubagents - spawned} left.`,
          };
        }
        spawned += batch.length;
        opts.onSubagentBatchStart?.({ total: batch.length });
        const batchBudget = createSubagentBatchBudgetAbort(opts.maxTokensPerBatch);
        const runOpts = batchRunOpts(opts, batchBudget);
        const stop = shouldStopSubagentRun(runOpts, ctx);
        const results = await runPool(
          batch,
          maxParallel,
          async (task, index) => {
            runOpts.onSubagentStart?.({ index, task, parallel: true });
            try {
              const r = await executeSubagentRun(
                runOpts,
                task,
                context,
                ctx,
                spawned - batch.length + index + 1
              );
              runOpts.onSubagentEnd?.({ index, task, error: r.error });
              return r;
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              runOpts.onSubagentEnd?.({ index, task, error: msg });
              return {
                subtask: task.slice(0, 200),
                summary: "",
                steps: 0,
                toolsTrail: "",
                error: msg,
              };
            }
          },
          stop
        );
        opts.onSubagentBatchEnd?.({
          total: batch.length,
          failed: results.filter((r) => r.error).length,
        });
        return {
          parallel: true,
          count: results.length,
          results,
        };
      }

      const task = String(args.task ?? "").trim();
      if (!task) {
        return { error: true, message: "task or tasks[] is required" };
      }
      if (spawned >= maxSubagents) {
        return {
          error: true,
          message: `Sub-agent limit reached (${maxSubagents}). Continue in main agent or summarize.`,
        };
      }
      spawned++;
      opts.onSubagentStart?.({ index: spawned, task, parallel: false });
      try {
        const result = await executeSubagentRun(opts, task, context, ctx, spawned);
        opts.onSubagentEnd?.({ index: spawned, task, error: result.error });
        return result;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.onSubagentEnd?.({ index: spawned, task, error: msg });
        return { error: true, message: msg, subtask: task.slice(0, 200) };
      }
    },
  };
}

export function subagentsEnabledForProfile(profileName: string): boolean {
  return profileName === "agent" || profileName === "power";
}
