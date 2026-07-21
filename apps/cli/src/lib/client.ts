import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import * as readline from "node:readline";
import {
  AgentRuntime,
  createBuiltinTools,
  runLongRun,
  resolveAgentProfile,
  mergeSystemPrompt,
  mergeLongRunPartial,
  unifiedDiff,
  computeFileEdit,
  normalizeWorkspaceRelativePath,
  type AgentProfile,
  type BuiltinToolsOptions,
  type LongRunConfig,
  type LongRunVerifyOptions,
  singleModelLongRunOverrides,
  type Tool,
  DEFAULT_LONG_RUN,
  createSubagentTool,
  suggestSubagentSplit,
  buildParallelDelegationPrompt,
  discoverWorkspacePackages,
  suggestSubagentTasksFromPackages,
  resolveSubagentModel,
  subagentModelFromEnv,
  resolveSubagentBudgets,
  subagentBudgetsFromEnv,
  buildSubagentBatchStats,
  formatSubagentBatchStats,
  collectSubagentChangedPaths,
  runParallelIsolatedSubagents,
  buildSubagentIntegrationSummary,
  buildSubagentIntegrationPrompt,
  oneShotSystemSuffix,
  resolveOneShotAutopilot,
  type SubagentRunResult,
  resolveDoneWhen,
  buildDoneWhenSystemSuffix,
  type DoneWhenSpec,
  resolveDoneWhenForRun,
} from "@beanalis/agent-runtime";
import { ModelRouter, configFromEnv, loadRoutingConfigFull } from "@beanalis/model-router";
import { SessionStore } from "@beanalis/memory-store";
import { McpManager } from "@beanalis/mcp-client";
import { initTelemetry, telemetry } from "@beanalis/telemetry";
import type { Message, StepRecord, ToolResult, TokenUsage } from "@beanalis/shared-types";
import {
  defaultRoutingFallback,
  resolvePermissionMode,
  resolveProfileFlag,
  routingFallbackCandidates,
  routingConfigPath,
  storeDir,
  resolveModelStrategyFromFlags,
  effectiveAutoRoute,
  resolveTerminalSandboxFromFlags,
  resolveSubagentsFromFlags,
  type PermissionMode,
} from "./env.js";
import { ui, createSpinner, renderMarkdown, renderStreamLine, renderThinkingLine, printUnifiedDiff, formatTokens } from "./ui.js";
import { createVerifyRunner } from "./verifyRunner.js";
import { sessionMessagesToHistory } from "./sessionHistory.js";
import { expandMentions, mentionsToPromptSuffix } from "./mentions.js";
import {
  applyContinueSession,
  applyResumeSession,
  continueFlagFromFlags,
  formatSessionRef,
  resumeFlagFromFlags,
} from "./sessionResume.js";
import { createWorkspaceCheckpoint, formatCheckpointHint } from "./checkpoint.js";

export interface CliContext {
  router: ModelRouter;
  agent: AgentRuntime;
  store: SessionStore;
  workspaceRoot: string;
  permissionMode: PermissionMode;
  abortController: AbortController;
  mcp: McpManager;
  mcpToolCount: number;
  profile: AgentProfile;
  modelStrategy: import("./env.js").ModelStrategy;
  flags: Record<string, string | boolean>;
}

export async function createCliContext(
  workspaceRoot = process.cwd(),
  flags: Record<string, string | boolean> = {}
): Promise<CliContext> {
  initTelemetry({
    serviceName: "beanalis-cli",
    serviceVersion: "0.0.1",
    enabled:
      process.env.BEANALIS_OTEL === "1" ||
      !!process.env.BEANALIS_OTEL_ENDPOINT ||
      process.env.BEANALIS_OTEL_CONSOLE === "1",
    console: process.env.BEANALIS_OTEL_CONSOLE === "1",
  });

  let routingPath = routingConfigPath(workspaceRoot);
  let loaded;
  try {
    await access(routingPath);
    loaded = await loadRoutingConfigFull(routingPath);
  } catch {
    for (const candidate of routingFallbackCandidates()) {
      try {
        await access(candidate);
        loaded = await loadRoutingConfigFull(candidate);
        routingPath = candidate;
        break;
      } catch {
        // try next fallback
      }
    }
    if (!loaded) {
      const last = routingFallbackCandidates().at(-1) ?? defaultRoutingFallback();
      loaded = await loadRoutingConfigFull(last);
      routingPath = last;
    }
  }
  for (const w of loaded.warnings) {
    console.warn(`[beanalis routing] ${w}`);
  }
  const { apiBase, apiKey, defaultModel: envDefaultModel } = configFromEnv();
  const defaultModel = loaded.defaultModel ?? envDefaultModel;

  const router = new ModelRouter({
    apiBase,
    apiKey,
    defaultModel,
    routing: loaded.rules,
    ollamaApiBase: process.env.BEANALIS_OLLAMA_BASE,
    ollamaApiKey: process.env.BEANALIS_OLLAMA_KEY,
    ollamaDefaultModel: process.env.BEANALIS_OLLAMA_MODEL ?? "llama3.2",
    ollamaFallback: process.env.BEANALIS_OLLAMA_FALLBACK === "1",
  });

  const mcp = new McpManager();
  let mcpToolCount = 0;
  if (flags["no-mcp"] !== true) {
    const paths = [
      ...(typeof flags.mcp === "string" ? [flags.mcp] : []),
      ...McpManager.defaultConfigPaths(workspaceRoot),
    ];
    const cfg = await McpManager.loadConfig(paths);
    if (cfg) {
      const tools = await mcp.connectAll(cfg);
      mcpToolCount = tools.length;
      if (mcpToolCount && flags.quiet !== true && flags.json !== true) {
        ui.info(`MCP: ${mcpToolCount} tool(s) from ${Object.keys(cfg.mcpServers).length} server(s)`);
      }
    }
  }

  const store = new SessionStore(storeDir(), workspaceRoot);
  await store.load();

  const resumeRef = resumeFlagFromFlags(flags);
  const wantContinue = continueFlagFromFlags(flags);
  if (resumeRef && wantContinue) {
    throw new Error(
      "Use either -r/--resume <session-id> or --continue, not both"
    );
  }
  if (resumeRef) {
    const match = applyResumeSession(store, resumeRef);
    await store.save();
    if (flags.quiet !== true && flags.json !== true) {
      ui.info(
        `Resumed ${formatSessionRef(match.id)} — ${match.title} (${match.messages.length} msgs)`
      );
    }
  } else if (wantContinue) {
    const match = applyContinueSession(store);
    await store.save();
    if (flags.quiet !== true && flags.json !== true) {
      ui.info(
        `Continuing ${formatSessionRef(match.id)} — ${match.title} (${match.messages.length} msgs)`
      );
    }
  }

  const profile = resolveAgentProfile(resolveProfileFlag(flags));
  const modelStrategy = resolveModelStrategyFromFlags(flags);

  return {
    router,
    agent: new AgentRuntime(router),
    store,
    workspaceRoot,
    permissionMode: resolvePermissionMode(flags),
    abortController: new AbortController(),
    mcp,
    mcpToolCount,
    profile,
    modelStrategy,
    flags,
  };
}

export function installSigint(ctx: CliContext): () => void {
  const handler = (label: string) => {
    if (!ctx.abortController.signal.aborted) {
      ui.warn(`${label} — cancelling…`);
      ctx.abortController.abort();
    } else {
      process.exit(130);
    }
  };
  const onInt = () => handler("Ctrl+C");
  const onTerm = () => handler("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  return () => {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  };
}

function toolOptions(
  mode: PermissionMode,
  flags: Record<string, string | boolean> = {}
): BuiltinToolsOptions {
  if (mode === "readonly") {
    return { enableWrite: false, enableTerminal: false };
  }
  return {
    enableWrite: true,
    enableTerminal: true,
    terminalSandbox: resolveTerminalSandboxFromFlags(flags),
  };
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question(`${question} [y/N] `, resolve);
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function shouldPromptSubagentSplit(flags: Record<string, string | boolean>): boolean {
  if (resolveOneShotAutopilot(flags)) return false;
  if (flags["no-subagent-split"] === true) return false;
  if (process.env.BEANALIS_NO_SUBAGENT_SPLIT === "1") return false;
  return process.stdin.isTTY === true;
}

async function promptSubagentSplitChoice(): Promise<"parallel" | "direct"> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      rl.question("Large task — [P]arallel sub-agents or [D]irect run? [p/D]: ", resolve);
    });
    const t = answer.trim().toLowerCase();
    if (t === "p" || t === "parallel" || t === "y" || t === "yes") return "parallel";
    return "direct";
  } finally {
    rl.close();
  }
}

async function confirmFileChange(
  toolName: string,
  relPath: string,
  previous: string,
  next: string
): Promise<boolean> {
  if (previous === next) return true;
  printUnifiedDiff(toolName, unifiedDiff(previous, next, relPath));
  return confirm(`Apply ${toolName} to ${relPath}?`);
}

function wrapToolsWithAsk(tools: Tool[]): Tool[] {
  return tools.map((tool) => {
    if (
      tool.name !== "write_file" &&
      tool.name !== "edit_file" &&
      tool.name !== "delete_file" &&
      tool.name !== "run_terminal" &&
      !tool.name.startsWith("mcp_")
    ) {
      return tool;
    }
    return {
      ...tool,
      async execute(args, ctx) {
        if (tool.name === "write_file") {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          const filePath = join(ctx.workspaceRoot, relPath);
          let previous = "";
          try {
            previous = await readFile(filePath, "utf-8");
          } catch {
            // new file
          }
          const next = String(args.content);
          const ok = await confirmFileChange(tool.name, relPath, previous, next);
          if (!ok) return { denied: true, error: "User denied tool execution" };
          return tool.execute(args, ctx);
        }

        if (tool.name === "edit_file") {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          const filePath = join(ctx.workspaceRoot, relPath);
          const original = await readFile(filePath, "utf-8");
          const preview = computeFileEdit(
            original,
            String(args.old_string),
            String(args.new_string),
            args.replace_all === true
          );
          if (!preview.ok) {
            return { path: relPath, edited: false, error: preview.error };
          }
          const ok = await confirmFileChange(tool.name, relPath, original, preview.next);
          if (!ok) return { denied: true, error: "User denied tool execution" };
          return tool.execute(args, ctx);
        }

        if (tool.name === "delete_file") {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          const filePath = join(ctx.workspaceRoot, relPath);
          let previous = "";
          try {
            previous = await readFile(filePath, "utf-8");
          } catch {
            // already gone
          }
          if (previous) {
            printUnifiedDiff(tool.name, unifiedDiff(previous, "", relPath));
          }
          const ok = await confirm(`Delete ${relPath}?`);
          if (!ok) return { denied: true, error: "User denied tool execution" };
          return tool.execute(args, ctx);
        }

        const summary =
          tool.name === "run_terminal"
            ? `run_terminal: ${String(args.command).slice(0, 120)}`
            : `${tool.name}: ${JSON.stringify(args).slice(0, 120)}`;
        const ok = await confirm(`Allow ${summary}?`);
        if (!ok) {
          return { denied: true, error: "User denied tool execution" };
        }
        return tool.execute(args, ctx);
      },
    };
  });
}

export function buildTools(ctx: CliContext, profileName?: string): Tool[] {
  const base = [
    ...createBuiltinTools(toolOptions(ctx.permissionMode, ctx.flags)),
    ...ctx.mcp.toAgentTools(),
  ];

  const profile = profileName ?? ctx.profile.name;
  if (
    resolveSubagentsFromFlags(ctx.flags, profile) &&
    ctx.permissionMode !== "readonly"
  ) {
    const parentModel =
      typeof ctx.flags.model === "string" ? ctx.flags.model : undefined;
    const subModel = resolveSubagentModel({
      parentModel,
      subagentModel: subagentModelFromEnv(),
      parentAutoRoute: effectiveAutoRoute(ctx.modelStrategy, true),
    });
    const subBudget = resolveSubagentBudgets(subagentBudgetsFromEnv());
    base.push(
      createSubagentTool({
        agent: ctx.agent,
        parentOptions: {
          model: subModel.model,
          workspaceRoot: ctx.workspaceRoot,
          sessionId: ctx.store.getActiveSession()?.id ?? "cli",
          autoRoute: subModel.autoRoute,
          abortSignal: ctx.abortController.signal,
        },
        toolOptions: toolOptions(ctx.permissionMode, ctx.flags),
        maxSteps: subBudget.maxSteps,
        maxParallel: subBudget.maxParallel,
        maxTokensPerSubagent: subBudget.maxTokensPerSubagent,
        maxTokensPerBatch: subBudget.maxTokensPerBatch,
      })
    );
  }

  if (ctx.permissionMode === "ask") {
    return wrapToolsWithAsk(base);
  }
  return base;
}

async function resolveVerifyOptions(
  workspaceRoot: string,
  enabled: boolean
): Promise<LongRunVerifyOptions | undefined> {
  if (!enabled) return undefined;
  const runner = await createVerifyRunner(workspaceRoot);
  if (!runner.gates.length) return undefined;
  return { gates: runner.gates, run: runner.exec };
}

export function onStepPrinter(step: StepRecord, quiet = false): void {
  if (quiet) return;
  ui.step(step.index, step.model, step.latencyMs);
  if (step.assistantMessage?.trim() && step.toolCalls.length) {
    const preview = step.assistantMessage.trim().slice(0, 160).replace(/\n/g, " ");
    console.log(ui.dim(`  ${preview}`));
  }
  for (const tr of step.toolResults) {
    ui.tool(tr.name, !tr.error, tr.error ?? "ok");
  }
}

function printSubagentToolOutput(output: unknown, quiet: boolean): void {
  if (quiet || output == null || typeof output !== "object") return;
  const o = output as Record<string, unknown>;
  if (o.parallel && Array.isArray(o.results)) {
    const results = o.results as SubagentRunResult[];
    const stats = buildSubagentBatchStats(results);
    const line = formatSubagentBatchStats(stats);
    if (line) ui.info(`Sub-agents: ${line}`);
    const paths = collectSubagentChangedPaths(results);
    if (paths.length) {
      ui.info("Sub-agent files changed:");
      for (const p of paths) console.log(`  · ${p}`);
    }
    const failed = results.filter((r) => r.error);
    if (failed.length) {
      ui.warn(`${failed.length} sub-agent(s) failed — check summaries above`);
    }
    return;
  }
  const single = o as unknown as SubagentRunResult;
  if (single.subtask) {
    const parts = [
      single.model,
      single.steps != null ? `${single.steps} steps` : "",
      single.tokens != null ? `${single.tokens} tok` : "",
      single.latencyMs != null ? `${single.latencyMs}ms` : "",
    ].filter(Boolean);
    ui.info(
      `Sub-agent${single.error ? " failed" : ""}: ${single.subtask.slice(0, 72)}${parts.length ? ` (${parts.join(" · ")})` : ""}`
    );
    if (single.error) ui.warn(String(single.error).slice(0, 200));
  }
}

async function cliAutoSpawnParallel(
  ctx: CliContext,
  taskPrompt: string,
  suggestedTasks: string[],
  quiet: boolean
): Promise<string> {
  if (!quiet) {
    ui.info(`One-shot: spawning ${suggestedTasks.length} parallel sub-agents…`);
  }
  const parentModel =
    typeof ctx.flags.model === "string" ? ctx.flags.model : undefined;
  const subModel = resolveSubagentModel({
    parentModel,
    subagentModel: subagentModelFromEnv(),
    parentAutoRoute: effectiveAutoRoute(ctx.modelStrategy, true),
  });
  const subBudget = resolveSubagentBudgets(subagentBudgetsFromEnv());
  const sessionId = ctx.store.getActiveSession()?.id ?? "cli";
  const results = await runParallelIsolatedSubagents(
    {
      agent: ctx.agent,
      parentOptions: {
        model: subModel.model,
        workspaceRoot: ctx.workspaceRoot,
        sessionId,
        autoRoute: subModel.autoRoute,
        abortSignal: ctx.abortController.signal,
      },
      toolOptions: toolOptions(ctx.permissionMode, ctx.flags),
      maxSteps: subBudget.maxSteps,
      maxParallel: subBudget.maxParallel,
      maxTokensPerSubagent: subBudget.maxTokensPerSubagent,
      maxTokensPerBatch: subBudget.maxTokensPerBatch,
    },
    suggestedTasks,
    {
      workspaceRoot: ctx.workspaceRoot,
      sessionId,
      cwd: ctx.workspaceRoot,
      abortSignal: ctx.abortController.signal,
    },
    taskPrompt.slice(0, 6000)
  );
  if (!quiet) {
    printSubagentToolOutput({ parallel: true, count: results.length, results }, quiet);
  }
  const integration = buildSubagentIntegrationSummary(results);
  return buildSubagentIntegrationPrompt(taskPrompt, integration, results.length);
}

export function resolveDoneWhenFlag(
  flags: Record<string, string | boolean>
): string | undefined {
  const v = flags["done-when"];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export interface RunAgentOptions {
  prompt: string;
  model?: string;
  maxSteps?: number;
  longRun?: boolean | Partial<LongRunConfig>;
  autoRoute?: boolean;
  workspaceRoot?: string;
  systemPrompt?: string;
  saveSession?: boolean;
  quiet?: boolean;
  json?: boolean;
  stream?: boolean;
  history?: Message[];
  /** Override profile for this run (ask|agent|power) */
  profile?: string;
  /** Run lint/test/analyze verify gate after agent work (default true when long-run) */
  verify?: boolean;
  /** Create git stash / marker checkpoint before mutating workspace */
  checkpoint?: boolean;
  /** User-defined completion criteria (--done-when / BEANALIS_DONE_WHEN) */
  doneWhen?: string | DoneWhenSpec;
}

export async function runAgentTask(
  ctx: CliContext,
  options: RunAgentOptions
): Promise<{
  finalAnswer: string;
  totalTokens?: number;
  steps: StepRecord[];
  error?: string;
  models: string[];
  usage?: TokenUsage;
  sessionId?: string;
  answerStreamed?: boolean;
}> {
  const workspaceRoot = options.workspaceRoot ?? ctx.workspaceRoot;
  const profile = options.profile
    ? resolveAgentProfile(options.profile)
    : ctx.profile;
  const tools =
    profile.name === "ask"
      ? createBuiltinTools({ enableWrite: false, enableTerminal: false })
      : buildTools(ctx, profile.name);
  const session =
    options.saveSession !== false
      ? ctx.store.getOrCreateActiveSession(workspaceRoot)
      : undefined;

  let history = options.history;
  if (history !== undefined && history.length === 0) {
    history = undefined;
  }
  if (!history && session) {
    history = sessionMessagesToHistory(ctx.store.getMessages(session.id));
  }

  const mentionExpansion = await expandMentions(options.prompt, workspaceRoot);
  let taskPrompt =
    mentionExpansion.cleanTask + mentionsToPromptSuffix(mentionExpansion.contextBlocks);

  if (session) {
    ctx.store.appendMessage(session.id, { role: "user", content: options.prompt });
    await ctx.store.save();
  }

  const streamFlag =
    options.stream === true
      ? true
      : options.stream === false
        ? false
        : undefined;
  const wantStream =
    streamFlag !== false &&
    options.json !== true &&
    (streamFlag === true || process.stdout.isTTY === true);

  let streamedAny = false;
  let answerStreamed = false;
  let streamStep = -1;
  let streamLineBuf = "";
  let thinkingLineBuf = "";
  let inThinkingBlock = false;
  const quiet = options.quiet === true || options.json === true;
  const spinner =
    !quiet && !options.json ? createSpinner("Waiting for model…") : undefined;

  // longRun: explicit options.longRun wins; else profile.defaultLongRun
  let longRunOpt: boolean | Partial<LongRunConfig> | undefined = options.longRun;
  if (longRunOpt === undefined) {
    longRunOpt = profile.defaultLongRun ? { ...profile.longRun } : false;
  } else if (longRunOpt === true) {
    longRunOpt = { ...profile.longRun };
  } else if (typeof longRunOpt === "object") {
    longRunOpt = mergeLongRunPartial(
      { ...DEFAULT_LONG_RUN, ...profile.longRun } as LongRunConfig,
      longRunOpt
    );
  }

  if (!quiet && !options.json) {
    ui.info(
      `Profile: ${profile.label} ≈ ${profile.like}`
    );
    ui.info(
      `Model strategy: ${ctx.modelStrategy === "multi" ? "multi (hybrid routing)" : "single (fixed model)"}`
    );
    if (mentionExpansion.contextBlocks.length) {
      ui.info(
        `@mentions: ${mentionExpansion.mentions.map((m) => `@${m.target}`).join(", ")}`
      );
    }
    const sandbox = resolveTerminalSandboxFromFlags(ctx.flags);
    if (profile.name !== "ask" && ctx.permissionMode !== "readonly") {
      ui.info(`Terminal sandbox: ${sandbox}`);
    }
    if (
      resolveSubagentsFromFlags(ctx.flags, profile.name) &&
      profile.name !== "ask" &&
      ctx.permissionMode !== "readonly"
    ) {
      const splitHint = suggestSubagentSplit(options.prompt);
      if (splitHint.suggest && !shouldPromptSubagentSplit(ctx.flags)) {
        ui.info(
          `Sub-agent tip: ${splitHint.hint ?? "use spawn_subtask or tasks[] for parallel work"}`
        );
      }
    }
  }

  if (options.checkpoint && profile.name !== "ask" && ctx.permissionMode !== "readonly") {
    const cp = await createWorkspaceCheckpoint(workspaceRoot);
    if (cp && !quiet && !options.json) {
      ui.info(formatCheckpointHint(cp));
    }
  }

  const stopSpinner = () => spinner?.stop();

  const oneShot = resolveOneShotAutopilot(ctx.flags);
  if (
    oneShot &&
    resolveSubagentsFromFlags(ctx.flags, profile.name) &&
    profile.name !== "ask" &&
    ctx.permissionMode !== "readonly"
  ) {
    const splitHint = suggestSubagentSplit(options.prompt);
    if (splitHint.suggest) {
      const packages = await discoverWorkspacePackages(workspaceRoot);
      const suggestedTasks = suggestSubagentTasksFromPackages(packages, options.prompt);
      if (!quiet && !options.json) {
        ui.info(
          `One-shot autopilot${suggestedTasks.length >= 2 ? ` · ${suggestedTasks.length} package tasks` : ""}`
        );
      }
      if (suggestedTasks.length >= 2) {
        taskPrompt = await cliAutoSpawnParallel(
          ctx,
          taskPrompt,
          suggestedTasks,
          quiet || !!options.json
        );
      } else {
        taskPrompt = buildParallelDelegationPrompt(taskPrompt, splitHint.hint);
        if (suggestedTasks.length) {
          taskPrompt += `\n\nSuggested tasks[]:\n${JSON.stringify(suggestedTasks, null, 2)}`;
        }
      }
    }
  } else if (
    !quiet &&
    !options.json &&
    resolveSubagentsFromFlags(ctx.flags, profile.name) &&
    profile.name !== "ask" &&
    ctx.permissionMode !== "readonly"
  ) {
    const splitHint = suggestSubagentSplit(options.prompt);
    if (splitHint.suggest && shouldPromptSubagentSplit(ctx.flags)) {
      const packages = await discoverWorkspacePackages(workspaceRoot);
      const suggestedTasks = suggestSubagentTasksFromPackages(packages, options.prompt);
      if (suggestedTasks.length) {
        ui.info("Suggested parallel tasks:");
        for (let i = 0; i < suggestedTasks.length; i++) {
          console.log(`  ${i + 1}. ${suggestedTasks[i]}`);
        }
        console.log(`\nCopy tasks[]:\n${JSON.stringify(suggestedTasks, null, 2)}`);
      }
      const choice = await promptSubagentSplitChoice();
      if (choice === "parallel") {
        if (suggestedTasks.length >= 2) {
          taskPrompt = await cliAutoSpawnParallel(
            ctx,
            taskPrompt,
            suggestedTasks,
            quiet || !!options.json
          );
        } else {
          taskPrompt = buildParallelDelegationPrompt(taskPrompt, splitHint.hint);
          if (suggestedTasks.length) {
            taskPrompt += `\n\nSuggested tasks[]:\n${JSON.stringify(suggestedTasks, null, 2)}`;
          }
          ui.info("Using parallel sub-agent delegation prompt");
        }
      }
    }
  }

  const routeRequested = options.autoRoute !== false;
  const autoRoute = effectiveAutoRoute(ctx.modelStrategy, routeRequested);
  const primaryModel =
    options.model ?? process.env.BEANALIS_DEFAULT_MODEL ?? "qwen3.8-max-preview";

  const doneWhenSpec = await resolveDoneWhenForRun(
    resolveDoneWhen(options.doneWhen),
    taskPrompt,
    workspaceRoot
  );
  const doneWhenSuffix = doneWhenSpec ? `\n\n${buildDoneWhenSystemSuffix(doneWhenSpec)}` : "";
  const doneWhenJudge =
    doneWhenSpec?.mode === "semantic"
      ? ctx.agent.createDefaultDoneWhenJudge(options.model ?? primaryModel)
      : undefined;

  const baseOpts = {
    tools,
    autoRoute,
    workspaceRoot,
    model: options.model,
    maxSteps: options.maxSteps ?? profile.maxSteps,
    systemPrompt:
      mergeSystemPrompt(options.systemPrompt, profile) +
      (oneShot && profile.name !== "ask" ? `\n\n${oneShotSystemSuffix()}` : "") +
      doneWhenSuffix,
    history,
    abortSignal: ctx.abortController.signal,
    parallelTools: true,
    autoContinue: profile.autoContinue,
    maxContinues: profile.maxContinues,
    doneWhen: doneWhenSpec,
    doneWhenJudge,
    stream: wantStream,
    onContinue: (info: { round: number; reason: string }) => {
      if (!quiet) {
        const msg =
          info.reason === "spin_guard"
            ? `Stop idle spin (round ${info.round}) — no new tool progress / Q&A complete`
            : info.reason === "done_when" || info.reason === "done_when_spin"
              ? `Auto-continue #${info.round} (--done-when not met yet)`
              : `Auto-continue #${info.round} (${info.reason}) — task not finished yet`;
        ui.warn(msg);
      }
    },
    onToolEnd: (tr: ToolResult) => {
      if (quiet) return;
      if (tr.error) return;
      if (tr.name !== "write_file" && tr.name !== "edit_file") return;
      const out = tr.output as { diff?: string };
      if (typeof out?.diff === "string" && out.diff.trim()) {
        printUnifiedDiff(tr.name, out.diff);
      }
    },
    onToken: wantStream
      ? (delta: string, meta: { step: number; model?: string; channel?: "text" | "thinking" }) => {
          stopSpinner();
          if (!quiet && streamStep !== meta.step) {
            streamStep = meta.step;
            process.stdout.write(
              `\n${ui.dim(`[stream ${meta.step + 1}]`)} model=${ui.cyan(meta.model ?? "?")}\n`
            );
          }
          const isThinking = meta.channel === "thinking";
          if (isThinking && !inThinkingBlock && !quiet) {
            inThinkingBlock = true;
            process.stdout.write(`${ui.dim("--- thinking ---")}\n`);
          }
          if (!isThinking && inThinkingBlock) {
            if (thinkingLineBuf) {
              process.stdout.write(`${renderThinkingLine(thinkingLineBuf)}\n`);
              thinkingLineBuf = "";
            }
            process.stdout.write(`${ui.dim("--- answer ---")}\n`);
            inThinkingBlock = false;
          }
          const buf = isThinking ? thinkingLineBuf : streamLineBuf;
          let lineBuf = buf + delta;
          let nl = lineBuf.indexOf("\n");
          while (nl >= 0) {
            const line = lineBuf.slice(0, nl);
            lineBuf = lineBuf.slice(nl + 1);
            if (line) {
              process.stdout.write(
                `${isThinking ? renderThinkingLine(line) : renderStreamLine(line)}\n`
              );
            }
            nl = lineBuf.indexOf("\n");
          }
          if (isThinking) thinkingLineBuf = lineBuf;
          else streamLineBuf = lineBuf;
          streamedAny = true;
          answerStreamed = true;
        }
      : undefined,
    onStep: (s: StepRecord) => {
      stopSpinner();
      if (streamedAny) {
        if (thinkingLineBuf) {
          process.stdout.write(`${renderThinkingLine(thinkingLineBuf)}\n`);
          thinkingLineBuf = "";
        }
        if (streamLineBuf) {
          process.stdout.write(`${renderStreamLine(streamLineBuf)}\n`);
          streamLineBuf = "";
        }
        process.stdout.write("\n");
        streamedAny = false;
      }
      if (!quiet) {
        for (const tr of s.toolResults) {
          if (tr.name === "spawn_subtask" && tr.output && !tr.error) {
            printSubagentToolOutput(tr.output, quiet);
          }
        }
      }
      if (wantStream && !quiet) {
        for (const tr of s.toolResults) {
          ui.tool(tr.name, !tr.error, tr.error ?? "ok");
        }
        return;
      }
      onStepPrinter(s, quiet);
    },
  };

  let finalAnswer = "";
  let totalTokens: number | undefined;
  let steps: StepRecord[] = [];
  let error: string | undefined;

  const runSpan = telemetry.startSpan("beanalis.cli.run", {
    longRun: !!longRunOpt,
    stream: wantStream,
    profile: profile.name,
  });

  try {
    spinner?.start();
    if (longRunOpt) {
      let longRunCfg =
        typeof longRunOpt === "object" ? longRunOpt : profile.longRun;
      const singleOverrides = singleModelLongRunOverrides(ctx.modelStrategy, primaryModel);
      longRunCfg =
        typeof longRunCfg === "object"
          ? { ...longRunCfg, ...singleOverrides }
          : { ...profile.longRun, ...singleOverrides };
      const verifyEnabled =
        options.verify !== false &&
        profile.name !== "ask" &&
        ctx.permissionMode !== "readonly";
      const verify = await resolveVerifyOptions(workspaceRoot, verifyEnabled);
      if (verify && !quiet && !options.json) {
        ui.info(
          `Verify Gate: ${verify.gates.map((g) => g.name).join(" → ")}`
        );
      }
      if (doneWhenSpec && !quiet && !options.json) {
        ui.info(`Done-when: ${doneWhenSpec.raw}`);
      }
      const result = await runLongRun(ctx.agent, taskPrompt, {
        ...baseOpts,
        maxSteps: options.maxSteps ?? profile.maxSteps,
        longRun: longRunCfg,
        verify,
        onProgress: (p) => {
          if (!options.quiet && !options.json) {
            ui.info(`[loop ${p.loop}/${p.maxLoops}] ${p.phase} · ${p.model} — ${p.message}`);
          }
        },
      });
      finalAnswer = result.finalAnswer;
      totalTokens = result.totalUsage?.totalTokens;
      steps = result.steps;
      if (result.timedOut) error = "Long-run timed out";
      if (result.error) error = result.error;
    } else {
      const result = await ctx.agent.run(taskPrompt, {
        ...baseOpts,
        maxSteps: options.maxSteps ?? profile.maxSteps,
      });
      finalAnswer = result.finalAnswer;
      totalTokens = result.totalUsage?.totalTokens;
      steps = result.steps;
      error = result.error;
    }
    runSpan.end(error ? "error" : "ok");
  } catch (err) {
    runSpan.recordException(err);
    runSpan.end("error");
    if (err instanceof Error && err.name === "AbortError") {
      error = "Aborted";
      finalAnswer = finalAnswer || "(cancelled)";
    } else {
      throw err;
    }
  } finally {
    stopSpinner();
    if (streamedAny) {
      if (thinkingLineBuf) process.stdout.write(`${renderThinkingLine(thinkingLineBuf)}\n`);
      if (streamLineBuf) process.stdout.write(`${renderStreamLine(streamLineBuf)}\n`);
      process.stdout.write("\n");
    }
    await telemetry.flush();
  }

  if (session) {
    ctx.store.appendMessage(session.id, { role: "assistant", content: finalAnswer });
    await ctx.store.save();
  }

  const models = [...new Set(steps.map((s) => s.model).filter(Boolean))];
  const usage = ctx.router.sumUsage(steps);
  return {
    finalAnswer,
    totalTokens: usage?.totalTokens ?? totalTokens,
    steps,
    error,
    models,
    usage,
    sessionId: session?.id,
    answerStreamed,
  };
}

export function printResult(
  result: Awaited<ReturnType<typeof runAgentTask>>,
  flags: Record<string, string | boolean>
): void {
  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: !result.error || result.error === "Reached max steps",
          answer: result.finalAnswer,
          tokens: result.totalTokens,
          models: result.models,
          steps: result.steps.length,
          error: result.error,
          session: result.sessionId ? formatSessionRef(result.sessionId) : undefined,
        },
        null,
        2
      )
    );
    return;
  }
  const last = result.steps.at(-1);
  const likelyStreamed =
    result.answerStreamed === true ||
    (flags["no-stream"] !== true &&
      process.stdout.isTTY === true &&
      !!last &&
      !last.toolCalls.length &&
      !!result.finalAnswer.trim());
  if (!likelyStreamed && result.finalAnswer.trim()) {
    ui.divider("Answer");
    console.log(renderMarkdown(result.finalAnswer));
  }
  if (result.usage) {
    console.log(
      ui.dim(
        `\nTokens: ${formatTokens(result.usage.promptTokens)} in / ${formatTokens(result.usage.completionTokens)} out`
      )
    );
  } else if (result.totalTokens != null) {
    console.log(ui.dim(`\nTokens: ${formatTokens(result.totalTokens)}`));
  }
  if (result.models.length) {
    console.log(ui.dim(`Models: ${result.models.join(", ")}`));
  }
  if (result.sessionId) {
    console.log(
      ui.dim(
        `Session: ${formatSessionRef(result.sessionId)}  (continue: beanalis continue …  or  beanalis -r ${formatSessionRef(result.sessionId)} …)`
      )
    );
  }
  if (result.error) {
    ui.warn(result.error);
  }
}
