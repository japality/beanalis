import type {
  AgentResult,
  Message,
  StepRecord,
  ToolCall,
  ToolDefinition,
  ToolResult,
  TokenUsage,
} from "@beanalis/shared-types";
import type { ModelRouter } from "@beanalis/model-router";
import {
  CONTINUE_USER_PROMPT,
  countToolResults,
  isEvidenceBasedComplete,
  looksTaskComplete,
  shouldAbortContinueSpin,
  shouldAutoContinue,
  shouldStopStaleContinue,
} from "./completion.js";
import {
  buildDoneWhenContinuePrompt,
  evaluateDoneWhen,
  type DoneWhenSpec,
} from "./doneWhen.js";
import { createRouterDoneWhenJudge, type DoneWhenJudge } from "./doneWhenJudge.js";

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: Record<string, unknown>, ctx: ExecutionContext): Promise<unknown>;
}

export interface ExecutionContext {
  workspaceRoot: string;
  sessionId: string;
  cwd: string;
  abortSignal?: AbortSignal;
}

export interface AgentOptions {
  systemPrompt?: string;
  maxSteps?: number;
  model?: string;
  temperature?: number;
  /** Max output tokens per model call (default 8192). */
  maxTokens?: number;
  /** Per-request deadline in ms (provider defaults apply when unset). */
  timeoutMs?: number;
  /** Retries for a failed model call within a step (default 2 → 3 attempts). */
  modelRetries?: number;
  tools?: Tool[];
  autoRoute?: boolean;
  workspaceRoot?: string;
  sessionId?: string;
  history?: Message[];
  abortSignal?: AbortSignal;
  parallelTools?: boolean;
  compactAtChars?: number;
  stream?: boolean;
  /** Auto-continue after maxSteps / incomplete answers (default: true when tools present). */
  autoContinue?: boolean;
  /** Max auto-continue rounds (default 12). */
  maxContinues?: number;
  onToken?: (delta: string, meta: { step: number; model?: string; channel?: "text" | "thinking" }) => void;
  onStep?: (record: StepRecord) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolEnd?: (result: ToolResult) => void;
  onContinue?: (info: { round: number; reason: string }) => void;
  /** User-defined completion criteria (--done-when). Blocks exit until met. */
  doneWhen?: DoneWhenSpec;
  /** LLM judge for semantic / auto-inferred --done-when (plain text criteria). */
  doneWhenJudge?: DoneWhenJudge;
}

const DEFAULT_SYSTEM = `You are the BeanAlis Agentic AI coding assistant. Use tools in the user's real workspace until the work is truly delivered.

[Workflow]
1. Explore first: list_directory / glob_files / search_files for structure; read_file to understand code
2. Prefer edit_file (exact replace) for existing files; write_file for new files
3. After each sub-task, verify with run_terminal (build / test / lint); on failure read stderr, fix, retry
4. Clear warnings when possible; never claim done while warnings/errors remain; summarize only when finished

[Tool discipline]
- edit_file old_string must match file content exactly (indentation and newlines) and be unique — read_file first, copy verbatim, never guess
- After editing a file, read again before another edit
- Paths are workspace-relative only; no absolute paths or .. escapes
- Never repeat the same tool call with identical args — try a different approach
- run_terminal: one command at a time, reasonable timeout; never destructive commands (rm -rf /, mkfs, dd, etc.)
- Parallel tools only for independent reads; sequential writes to the same file

[Communication]
- Reply in the user's language; stay concise
- Never ask "should I continue?" or "want me to keep going?" — just finish
- Final summary within 5 lines: what changed, verification results, open items`;

export class AgentRuntime {
  constructor(private router: ModelRouter) {}

  /** LLM reviewer for plain-text --done-when criteria. */
  createDefaultDoneWhenJudge(model?: string): DoneWhenJudge {
    return createRouterDoneWhenJudge(this.router, model);
  }

  async run(task: string, options: AgentOptions = {}): Promise<AgentResult> {
    // Defaults from agentProfile.ts (agent profile)
    const maxSteps = options.maxSteps ?? 80;
    const tools = options.tools ?? [];
    const steps: StepRecord[] = [];
    const abortSignal = options.abortSignal;
    const autoContinue = options.autoContinue ?? tools.length > 0;
    const maxContinues = options.maxContinues ?? 12;
    const ctx: ExecutionContext = {
      workspaceRoot: options.workspaceRoot ?? process.cwd(),
      sessionId: options.sessionId ?? crypto.randomUUID(),
      cwd: options.workspaceRoot ?? process.cwd(),
      abortSignal,
    };

    const toolDefs: ToolDefinition[] = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));

    const messages: Message[] = [];
    messages.push({
      role: "system",
      content: options.systemPrompt ?? DEFAULT_SYSTEM,
    });
    if (options.history?.length) {
      for (const m of options.history) {
        if (m.role === "system") continue;
        messages.push(m);
      }
    }
    messages.push({ role: "user", content: task });

    const compactAt = options.compactAtChars ?? defaultCompactChars(options.model);
    const compactTokensAt = contextWindowTokens(options.model) * COMPACT_TRIGGER_FRACTION;
    let continueRound = 0;
    const doneWhenActive = !!options.doneWhen;
    const doneWhenJudge =
      options.doneWhenJudge ??
      (options.doneWhen?.mode === "semantic"
        ? createRouterDoneWhenJudge(this.router, options.model)
        : undefined);
    /** Text-only assistant answers emitted before each auto-continue (stale-loop detection). */
    const continueAnswers: string[] = [];
    let toolResultsAtLastContinue = 0;
    let globalStep = 0;
    /** Identical tool-call signatures seen this run (loop detection). */
    const repeatCalls = new Map<string, number>();
    /** Latest observed prompt size — the real context-pressure signal. */
    let lastPromptTokens = 0;

    const chatOpts = {
      model: options.model,
      temperature: options.temperature,
      maxTokens: options.maxTokens ?? 8192,
      timeoutMs: options.timeoutMs,
      tools: toolDefs.length ? toolDefs : undefined,
      abortSignal,
    };

    const finishOrContinueDueToDoneWhen = async (
      finalAnswer: string,
      spinGuardExit: boolean
    ): Promise<AgentResult | "continue"> => {
      if (!options.doneWhen) {
        return {
          finalAnswer,
          steps,
          totalUsage: this.router.sumUsage(steps),
        };
      }
      const check = await evaluateDoneWhen(options.doneWhen, {
        workspaceRoot: ctx.workspaceRoot,
        steps,
        finalAnswer,
        task,
        judge: doneWhenJudge,
      });
      if (check.met) {
        return {
          finalAnswer,
          steps,
          totalUsage: this.router.sumUsage(steps),
        };
      }
      if (continueRound >= maxContinues) {
        return {
          finalAnswer,
          steps,
          error: "Done-when criteria not met (max continues reached)",
          totalUsage: this.router.sumUsage(steps),
        };
      }
      continueRound++;
      if (finalAnswer.trim()) continueAnswers.push(finalAnswer);
      toolResultsAtLastContinue = countToolResults(steps);
      options.onContinue?.({
        round: continueRound,
        reason: spinGuardExit ? "done_when_spin" : "done_when",
      });
      messages.push({ role: "assistant", content: finalAnswer });
      messages.push({
        role: "user",
        content: buildDoneWhenContinuePrompt(options.doneWhen, check),
      });
      return "continue";
    };

    while (true) {
      let hitMaxSteps = true;
      // Set when a continue round was already started from inside the step
      // loop — the post-loop block must not evaluate the same answer again
      // (that used to burn two continue rounds per incomplete answer).
      let continuedInLoop = false;

      for (let stepInRound = 0; stepInRound < maxSteps; stepInRound++, globalStep++) {
        throwIfAborted(abortSignal);

        if (compactAt > 0) {
          compactMessages(messages, {
            charBudget: compactAt,
            tokenBudget: compactTokensAt,
            lastPromptTokens,
          });
        }

        const started = Date.now();
        const useStream = options.stream === true || !!options.onToken;
        let content = "";
        let toolCalls: ToolCall[] = [];
        let usage: TokenUsage | undefined;
        let modelUsed = options.model ?? "default";

        // One model call with bounded retries — a transient gateway error
        // must not kill the whole run. Candidate failover happens inside the
        // router for pre-content failures; this loop covers the rest.
        const maxModelAttempts = (options.modelRetries ?? 2) + 1;
        let modelError: Error | undefined;
        for (let attempt = 1; attempt <= maxModelAttempts; attempt++) {
          modelError = undefined;
          try {
            if (useStream) {
              content = "";
              toolCalls = [];
              usage = undefined;
              const stream =
                options.autoRoute !== false
                  ? this.router.streamWithRouting(messages, chatOpts)
                  : this.router.stream(messages, chatOpts);

              const pendingTools: ToolCall[] = [];
              for await (const event of stream) {
                throwIfAborted(abortSignal);
                if ("route" in event && event.route && typeof event.route === "object") {
                  const r = event.route as { model?: string };
                  if (r.model) modelUsed = r.model;
                }
                if (event.type === "text" && event.delta) {
                  content += event.delta;
                  options.onToken?.(event.delta, { step: globalStep, model: modelUsed, channel: "text" });
                } else if (event.type === "thinking" && event.delta) {
                  options.onToken?.(event.delta, {
                    step: globalStep,
                    model: modelUsed,
                    channel: "thinking",
                  });
                } else if (event.type === "tool_call") {
                  pendingTools.push(event.toolCall);
                } else if (event.type === "finish") {
                  usage = event.usage ?? usage;
                } else if (event.type === "error") {
                  throw event.error;
                }
              }
              toolCalls = pendingTools;
              if (!content && !toolCalls.length) {
                // Stream came back empty (some providers choke on streamed
                // tool calls) — fall back to a non-streaming request once.
                const response =
                  options.autoRoute !== false
                    ? await this.router.chatWithRouting(messages, chatOpts)
                    : await this.router.chat(messages, chatOpts);
                content = response.content;
                toolCalls = response.toolCalls ?? [];
                usage = response.usage;
                modelUsed = response.model;
                if (content) {
                  options.onToken?.(content, { step: globalStep, model: modelUsed });
                }
              }
            } else {
              const response =
                options.autoRoute !== false
                  ? await this.router.chatWithRouting(messages, chatOpts)
                  : {
                      ...(await this.router.chat(messages, chatOpts)),
                      route: {
                        model: options.model ?? "default",
                        taskType: "chat" as const,
                        reason: "manual",
                      },
                    };
              content = response.content;
              toolCalls = response.toolCalls ?? [];
              usage = response.usage;
              modelUsed = response.model;
            }
            break; // success
          } catch (err) {
            if (err instanceof Error && err.name === "AbortError") throw err;
            modelError = err instanceof Error ? err : new Error(String(err));
            if (attempt >= maxModelAttempts) throw modelError;
            await sleep(800 * attempt + Math.floor(Math.random() * 300), abortSignal);
          }
        }
        if (modelError) throw modelError; // unreachable, satisfies control flow
        if (usage?.promptTokens) lastPromptTokens = usage.promptTokens;

        const record: StepRecord = {
          index: globalStep,
          model: modelUsed,
          assistantMessage: content,
          toolCalls,
          toolResults: [],
          usage,
          latencyMs: Date.now() - started,
        };

        try {
          const { telemetry } = await import("@beanalis/telemetry");
          telemetry.recordAgentStep({
            step: globalStep,
            model: modelUsed,
            latencyMs: record.latencyMs,
            toolCount: toolCalls.length,
          });
        } catch {
          /* optional */
        }

        if (!toolCalls.length) {
          steps.push(record);
          options.onStep?.(record);

          const wouldContinue =
            autoContinue &&
            continueRound < maxContinues &&
            tools.length > 0 &&
            !shouldStopStaleContinue(continueAnswers, content) &&
            shouldAutoContinue(content, steps, false, {
              priorContinueAnswers: continueAnswers,
              doneWhenActive,
            });

          if (
            wouldContinue &&
            shouldAbortContinueSpin(content, steps, continueRound, {
              priorContinueAnswers: continueAnswers,
              toolResultsAtLastContinue,
              doneWhenActive,
            })
          ) {
            options.onContinue?.({ round: continueRound + 1, reason: "spin_guard" });
            const gated = await finishOrContinueDueToDoneWhen(content, true);
            if (gated === "continue") {
              continuedInLoop = true;
              break;
            }
            return gated;
          }
          if (wouldContinue) {
            continueRound++;
            continueAnswers.push(content);
            toolResultsAtLastContinue = countToolResults(steps);
            options.onContinue?.({
              round: continueRound,
              reason: "incomplete_answer",
            });
            messages.push({ role: "assistant", content });
            messages.push({ role: "user", content: CONTINUE_USER_PROMPT });
            continuedInLoop = true;
            break; // new continue round with full step budget
          }

          {
            const gated = await finishOrContinueDueToDoneWhen(content, false);
            if (gated === "continue") {
              continuedInLoop = true;
              break;
            }
            return gated;
          }
        }

        const toolResults = await this.executeToolCalls(
          toolCalls,
          tools,
          ctx,
          options.parallelTools !== false,
          options,
          repeatCalls
        );
        record.toolResults = toolResults;
        steps.push(record);
        options.onStep?.(record);

        if (
          options.doneWhen?.mode === "objective" &&
          toolResults.some((t) => !t.error)
        ) {
          const early = await evaluateDoneWhen(options.doneWhen, {
            workspaceRoot: ctx.workspaceRoot,
            steps,
            task,
          });
          if (early.met) {
            const lastContent =
              content ||
              [...messages].reverse().find((m) => m.role === "assistant")?.content ||
              "";
            return {
              finalAnswer: lastContent,
              steps,
              totalUsage: this.router.sumUsage(steps),
            };
          }
        }

        messages.push({
          role: "assistant",
          content,
          toolCalls,
        });

        for (const result of toolResults) {
          messages.push({
            role: "tool",
            content: JSON.stringify({
              output: result.output,
              error: result.error,
            }),
            toolCallId: result.toolCallId,
          });
        }

        hitMaxSteps = stepInRound + 1 >= maxSteps;
      }

      if (continuedInLoop) continue;

      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
      const finalAnswer = lastAssistant?.content ?? "";

      const wouldContinue =
        autoContinue &&
        continueRound < maxContinues &&
        tools.length > 0 &&
        !shouldStopStaleContinue(continueAnswers, finalAnswer) &&
        shouldAutoContinue(finalAnswer, steps, hitMaxSteps, {
          priorContinueAnswers: continueAnswers,
          doneWhenActive,
        });

      if (
        wouldContinue &&
        shouldAbortContinueSpin(finalAnswer, steps, continueRound, {
          priorContinueAnswers: continueAnswers,
          toolResultsAtLastContinue,
          doneWhenActive,
        })
      ) {
        options.onContinue?.({ round: continueRound + 1, reason: "spin_guard" });
        const gated = await finishOrContinueDueToDoneWhen(finalAnswer, true);
        if (gated === "continue") continue;
        return gated;
      }

      if (wouldContinue) {
        continueRound++;
        if (finalAnswer.trim()) continueAnswers.push(finalAnswer);
        toolResultsAtLastContinue = countToolResults(steps);
        options.onContinue?.({
          round: continueRound,
          reason: hitMaxSteps ? "max_steps" : "incomplete",
        });
        messages.push({ role: "user", content: CONTINUE_USER_PROMPT });
        continue;
      }

      {
        const gated = await finishOrContinueDueToDoneWhen(finalAnswer, false);
        if (gated === "continue") continue;
        const complete =
          looksTaskComplete(finalAnswer, steps) ||
          isEvidenceBasedComplete(finalAnswer, steps, { doneWhenActive });
        return {
          ...gated,
          error: complete ? undefined : hitMaxSteps ? "Reached max steps" : gated.error,
        };
      }
    }
  }

  private async executeToolCalls(
    calls: ToolCall[],
    tools: Tool[],
    ctx: ExecutionContext,
    parallel: boolean,
    options: AgentOptions,
    repeatCalls: Map<string, number>
  ): Promise<ToolResult[]> {
    const runOne = async (call: ToolCall): Promise<ToolResult> => {
      throwIfAborted(ctx.abortSignal);
      const tool = tools.find((t) => t.name === call.name);
      if (!tool) {
        const missing: ToolResult = {
          toolCallId: call.id,
          name: call.name,
          output: null,
          error: `Tool ${call.name} not found — use one of: ${tools.map((t) => t.name).join(", ")}`,
        };
        options.onToolEnd?.(missing);
        return missing;
      }

      // Loop guard: the exact same call with identical arguments will produce
      // the exact same result — stop the model from burning steps on it.
      const signature = `${call.name}:${JSON.stringify(call.arguments)}`;
      const seen = (repeatCalls.get(signature) ?? 0) + 1;
      repeatCalls.set(signature, seen);
      if (seen >= 3) {
        const repeated: ToolResult = {
          toolCallId: call.id,
          name: call.name,
          output: null,
          error:
            `This exact ${call.name} call was already executed ${seen - 1} times with identical ` +
            `arguments and the result will not change. Try different arguments or a different approach.`,
        };
        options.onToolEnd?.(repeated);
        return repeated;
      }

      // Schema validation: malformed JSON / missing or wrongly-typed args are
      // bounced back to the model with corrective feedback instead of being
      // executed as garbage (e.g. reading a file literally named "undefined").
      const invalid = validateToolArgs(tool, call.arguments);
      if (invalid) {
        const rejected: ToolResult = {
          toolCallId: call.id,
          name: call.name,
          output: null,
          error: `Invalid arguments for ${call.name}: ${invalid}`,
        };
        options.onToolEnd?.(rejected);
        return rejected;
      }

      options.onToolStart?.(call);
      try {
        const output = await tool.execute(call.arguments, ctx);
        const ok: ToolResult = { toolCallId: call.id, name: call.name, output };
        options.onToolEnd?.(ok);
        return ok;
      } catch (err) {
        const failed: ToolResult = {
          toolCallId: call.id,
          name: call.name,
          output: null,
          error: err instanceof Error ? err.message : String(err),
        };
        options.onToolEnd?.(failed);
        return failed;
      }
    };

    // Parallel by default, but multiple writes to the same file in one batch
    // race read-modify-write — those batches run sequentially instead.
    const sameFileWrites = hasConflictingWrites(calls);
    if (parallel && !sameFileWrites) {
      return Promise.all(calls.map(runOne));
    }
    const results: ToolResult[] = [];
    for (const call of calls) {
      results.push(await runOne(call));
    }
    return results;
  }
}

const WRITE_TOOLS = new Set(["write_file", "edit_file", "delete_file"]);

function hasConflictingWrites(calls: ToolCall[]): boolean {
  const writePaths = new Set<string>();
  for (const call of calls) {
    if (!WRITE_TOOLS.has(call.name)) continue;
    const p = String(call.arguments?.path ?? "");
    if (writePaths.has(p)) return true;
    writePaths.add(p);
  }
  return false;
}

/** Minimal JSON-schema validation (required fields + primitive types). */
function validateToolArgs(tool: Tool, args: Record<string, unknown>): string | undefined {
  if (typeof args.raw === "string" && Object.keys(args).length === 1) {
    return `arguments were not valid JSON — re-issue the ${tool.name} call with valid JSON matching its schema`;
  }
  const schema = tool.parameters as {
    required?: string[];
    properties?: Record<string, { type?: string }>;
  };
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null || args[key] === "") {
      return `missing required argument "${key}"`;
    }
  }
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    const v = args[key];
    if (v === undefined || v === null || !spec?.type) continue;
    const actual = Array.isArray(v) ? "array" : typeof v;
    const expected = spec.type === "integer" ? "number" : spec.type;
    if (actual !== expected) {
      return `argument "${key}" should be ${spec.type} but got ${actual}`;
    }
  }
  return undefined;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      },
      { once: true }
    );
  });
}

/**
 * Known context windows (tokens) for routed models, from the Bailian model
 * catalog (2026-07). Unknown models get a conservative 128k default.
 */
const MODEL_CONTEXT_TOKENS: Record<string, number> = {
  "qwen3.8-max-preview": 1_000_000,
  "qwen3.7-plus": 1_000_000,
  "qwen3.7-max": 1_000_000,
  "qwen3.6-plus": 1_000_000,
  "qwen3.6-flash": 1_000_000,
  "deepseek-v4-pro": 1_000_000,
  "deepseek-v4-flash": 1_000_000,
  "kimi-k2.7-code": 262_144,
  "kimi-k2.6": 262_144,
  "kimi-k2.5": 262_144,
  "glm-5.2": 202_745,
  "glm-5.1": 202_745,
  "glm-5": 202_752,
};

const DEFAULT_CONTEXT_TOKENS = 131_072;

/** Compact when usage exceeds this fraction of the window. */
const COMPACT_TRIGGER_FRACTION = 0.7;

/**
 * Conservative chars-per-token estimate for mixed Chinese + code context
 * (CJK ≈ 1–2 chars/token, code ≈ 3–4; we budget for the dense case).
 */
const CHARS_PER_TOKEN = 2;

export function contextWindowTokens(model?: string): number {
  if (model) {
    if (MODEL_CONTEXT_TOKENS[model]) return MODEL_CONTEXT_TOKENS[model];
    const family = Object.keys(MODEL_CONTEXT_TOKENS).find((k) => model.startsWith(k.split("-")[0]));
    if (family) return MODEL_CONTEXT_TOKENS[family];
  }
  return DEFAULT_CONTEXT_TOKENS;
}

/** Default compaction budget in chars, derived from the model's window. */
function defaultCompactChars(model?: string): number {
  return Math.floor(contextWindowTokens(model) * COMPACT_TRIGGER_FRACTION * CHARS_PER_TOKEN);
}

interface CompactBudget {
  charBudget: number;
  tokenBudget: number;
  lastPromptTokens: number;
}

/** Exported for tests. */
export function compactMessagesForTest(
  messages: Message[],
  budget: CompactBudget
): void {
  compactMessages(messages, budget);
}

/**
 * Context compaction that cannot corrupt the tool-call protocol:
 * - the system prompt and the first user message (the task) are pinned;
 * - messages are removed in atomic units — an assistant message carrying
 *   tool_calls is removed together with its `tool` responses, so no orphan
 *   tool_call_id ever reaches the API;
 * - a marker note records how many messages were dropped;
 * - oversized surviving tool outputs are truncated head+tail (logs keep both
 *   the command context and the final errors).
 */
function compactMessages(messages: Message[], budget: CompactBudget): void {
  const sizeOf = (m: Message) =>
    (m.content?.length ?? 0) + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0);
  const total = () => messages.reduce((n, m) => n + sizeOf(m), 0);

  const overBudget = () =>
    total() > budget.charBudget ||
    (budget.lastPromptTokens > 0 && budget.lastPromptTokens > budget.tokenBudget);

  if (!overBudget()) return;

  // Pinned prefix: system message(s) + the first user message (the task).
  let pinEnd = 0;
  while (pinEnd < messages.length && messages[pinEnd].role === "system") pinEnd++;
  if (pinEnd < messages.length && messages[pinEnd].role === "user") pinEnd++;

  // Keep at least the most recent few messages untouched.
  const keepTail = 4;

  let removed = 0;
  while (overBudget() && messages.length - removed > pinEnd + keepTail) {
    const i = pinEnd;
    if (i >= messages.length) break;
    // Unit end: assistant+toolCalls absorbs its following tool responses.
    let j = i + 1;
    const head = messages[i];
    if (head.role === "assistant" && head.toolCalls?.length) {
      while (j < messages.length && messages[j].role === "tool") j++;
    }
    removed += j - i;
    messages.splice(i, j - i);
  }

  if (removed > 0) {
    messages.splice(pinEnd, 0, {
      role: "user",
      content:
        `[System] To control context length, ${removed} earlier middle messages (tool calls and results) were omitted.` +
        `Workspace state follows the latest tool results; re-read files with read_file if needed.`,
    });
  }

  // Still over budget: truncate oversized individual messages head+tail.
  if (overBudget()) {
    for (let i = pinEnd; i < messages.length && overBudget(); i++) {
      const m = messages[i];
      if (m.content.length > 4000) {
        const head = m.content.slice(0, 1500);
        const tail = m.content.slice(-1000);
        messages[i] = {
          ...m,
          content: `${head}\n…[compacted ${m.content.length - 2500} chars]…\n${tail}`,
        };
      }
    }
  }
}

export function sumStepUsage(steps: StepRecord[]): TokenUsage | undefined {
  let promptTokens = 0;
  let completionTokens = 0;
  let any = false;
  for (const s of steps) {
    if (!s.usage) continue;
    any = true;
    promptTokens += s.usage.promptTokens;
    completionTokens += s.usage.completionTokens;
  }
  if (!any) return undefined;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

export { createBuiltinTools } from "./tools.js";
