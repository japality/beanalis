import type { Message, AgentResult, StepRecord } from "@beanalis/shared-types";
import { AgentRuntime, type AgentOptions } from "./runtime.js";
import {
  buildVerifyFixPrompt,
  runVerifyGate,
  type CommandExecutor,
  type VerifyCommand,
} from "./verifyGate.js";
import {
  buildCheckpointFeedbackPrompt,
  type LongRunCheckpointOptions,
} from "./checkpoint.js";
import {
  looksLongRunLoopComplete,
  isEvidenceBasedComplete,
  countToolResults,
} from "./completion.js";
import {
  buildDoneWhenContinuePrompt,
  buildDoneWhenSystemSuffix,
  evaluateDoneWhen,
} from "./doneWhen.js";
import {
  appendLoopHistory,
  appendProgressLog,
  appendVerifyFailureLog,
  appendVerifyFailureHistory,
  appendCheckpointFeedbackLog,
  buildContinuePrompt,
  persistProgressArtifact,
} from "./longRunProgress.js";

export interface LongRunConfig {
  /** Total agent loops before stopping (each loop = one agent.run). */
  maxLoops: number;
  maxStepsPerLoop: number;
  /** Wall-clock limit in milliseconds. */
  maxDurationMs: number;
  /** When stuck, try these models in order. */
  fallbackModels: string[];
  /** Switch model after a loop hits max steps or throws. */
  switchModelOnStuck: boolean;
}

export interface LongRunProgress {
  loop: number;
  maxLoops: number;
  model: string;
  phase: "running" | "evaluating" | "verify_pass" | "verify_fail" | "switching_model" | "done" | "timeout";
  message: string;
}

export interface LongRunVerifyOptions {
  gates: VerifyCommand[];
  run: CommandExecutor;
}

export interface LongRunResult extends AgentResult {
  loops: number;
  modelsUsed: string[];
  timedOut: boolean;
  transcript: string[];
}

/** Default multi-loop budget for long-run agent mode */
const DEFAULT_LONG_RUN: LongRunConfig = {
  maxLoops: 15,
  maxStepsPerLoop: 80,
  maxDurationMs: 180 * 60 * 1000,
  fallbackModels: ["qwen3.8-max-preview"],
  switchModelOnStuck: true,
};

const LONG_RUN_SYSTEM_SUFFIX = `
[Long-run mode]
- Push autonomously until deliverable; never ask the user "should I continue?" or "what next?"
- Each loop: read code → edit code → run build/test → fix failures
- Stop only when all checks pass or you truly cannot continue; end with a completion summary`;

/** Merge partial long-run config without undefined wiping defaults. */
export function mergeLongRunPartial(
  base: LongRunConfig,
  overrides?: Partial<LongRunConfig>
): LongRunConfig {
  if (!overrides) return { ...base };
  const merged = { ...base };
  for (const [key, value] of Object.entries(overrides) as Array<
    [keyof LongRunConfig, LongRunConfig[keyof LongRunConfig] | undefined]
  >) {
    if (value !== undefined) {
      (merged as Record<string, unknown>)[key as string] = value;
    }
  }
  return merged;
}

function looksComplete(
  finalAnswer: string,
  steps: StepRecord[],
  doneWhenActive?: boolean
): boolean {
  return (
    looksLongRunLoopComplete(finalAnswer, steps) ||
    isEvidenceBasedComplete(finalAnswer, steps, { doneWhenActive })
  );
}

async function doneWhenBlocksExit(
  options: AgentOptions,
  allSteps: StepRecord[],
  workspaceRoot: string | undefined,
  finalAnswer: string,
  task: string
): Promise<string | undefined> {
  if (!options.doneWhen || !workspaceRoot) return undefined;
  const check = await evaluateDoneWhen(options.doneWhen, {
    workspaceRoot,
    steps: allSteps,
    finalAnswer,
    task,
    judge: options.doneWhenJudge,
  });
  if (check.met) return undefined;
  return buildDoneWhenContinuePrompt(options.doneWhen, check);
}

function answerSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 280);
}

export async function runLongRun(
  agent: AgentRuntime,
  task: string,
  options: AgentOptions & {
    longRun?: Partial<LongRunConfig>;
    verify?: LongRunVerifyOptions;
    checkpoint?: LongRunCheckpointOptions;
    onProgress?: (p: LongRunProgress) => void;
  }
): Promise<LongRunResult> {
  const cfg = mergeLongRunPartial(DEFAULT_LONG_RUN, options.longRun);
  const started = Date.now();
  const transcript: string[] = [];
  const modelsUsed: string[] = [];
  let currentModel = options.model ?? cfg.fallbackModels[0] ?? "qwen3.8-max-preview";
  let fallbackIndex = 0;
  let lastAnswer = "";
  let allSteps: StepRecord[] = [];
  let combinedUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const progressLog: string[] = [];
  let loopHistory: Message[] = options.history ? [...options.history] : [];
  let nextPromptOverride: string | undefined;
  let progressFile: string | undefined;
  let prevLoopToolResults = 0;
  let prevLoopAnswerSnippet = "";

  const systemPrompt = [
    options.systemPrompt ?? "",
    LONG_RUN_SYSTEM_SUFFIX,
    options.doneWhen ? buildDoneWhenSystemSuffix(options.doneWhen) : "",
  ]
    .filter(Boolean)
    .join("\n")
    .trim();
  const workspaceRoot = options.workspaceRoot;
  const doneWhenActive = !!options.doneWhen;

  for (let loop = 0; loop < cfg.maxLoops; loop++) {
    if (options.abortSignal?.aborted) {
      return {
        finalAnswer: lastAnswer || "(cancelled)",
        steps: allSteps,
        totalUsage: combinedUsage,
        loops: loop,
        modelsUsed,
        timedOut: false,
        transcript,
        error: "Aborted",
      };
    }
    if (Date.now() - started > cfg.maxDurationMs) {
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "timeout",
        message: "Reached time limit",
      });
      return {
        finalAnswer: lastAnswer || "Time limit reached",
        steps: allSteps,
        totalUsage: combinedUsage,
        loops: loop,
        modelsUsed,
        timedOut: true,
        transcript,
        error: "Long run time limit",
      };
    }

    const prompt =
      nextPromptOverride ??
      (loop === 0 ? task : buildContinuePrompt(task, progressLog, loop + 1, progressFile));
    nextPromptOverride = undefined;

    options.onProgress?.({
      loop: loop + 1,
      maxLoops: cfg.maxLoops,
      model: currentModel,
      phase: "running",
      message: `Loop ${loop + 1}/${cfg.maxLoops}`,
    });

    if (!modelsUsed.includes(currentModel)) modelsUsed.push(currentModel);

    let result: AgentResult;
    try {
      result = await agent.run(prompt, {
        ...options,
        systemPrompt,
        model: currentModel,
        maxSteps: cfg.maxStepsPerLoop,
        autoRoute: false,
        autoContinue: options.autoContinue !== false,
        maxContinues: options.maxContinues ?? 4,
        history: loop === 0 ? options.history : loopHistory,
      });
    } catch (err) {
      transcript.push(`[loop ${loop + 1}] error: ${err instanceof Error ? err.message : String(err)}`);
      if (cfg.switchModelOnStuck) {
        fallbackIndex = (fallbackIndex + 1) % cfg.fallbackModels.length;
        currentModel = cfg.fallbackModels[fallbackIndex] ?? currentModel;
        options.onProgress?.({
          loop: loop + 1,
          maxLoops: cfg.maxLoops,
          model: currentModel,
          phase: "switching_model",
          message: `Switching to ${currentModel}`,
        });
      }
      continue;
    }

    allSteps = [...allSteps, ...result.steps];
    if (result.totalUsage) {
      combinedUsage.promptTokens += result.totalUsage.promptTokens ?? 0;
      combinedUsage.completionTokens += result.totalUsage.completionTokens ?? 0;
      combinedUsage.totalTokens += result.totalUsage.totalTokens ?? 0;
    }

    lastAnswer = result.finalAnswer;
    appendProgressLog(progressLog, loop + 1, currentModel, result);
    loopHistory = appendLoopHistory(loopHistory, loop + 1, result);
    progressFile = await persistProgressArtifact(workspaceRoot, task, progressLog);
    transcript.push(`[loop ${loop + 1} · ${currentModel}]\n${result.finalAnswer}`);

    const toolResultsNow = countToolResults(allSteps);
    const answerSnip = answerSnippet(result.finalAnswer);
    if (
      loop >= 1 &&
      toolResultsNow === prevLoopToolResults &&
      isEvidenceBasedComplete(result.finalAnswer, allSteps, { doneWhenActive })
    ) {
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "done",
        message: "Long-run stopped: no progress but deliverables verified",
      });
      return {
        finalAnswer: result.finalAnswer,
        steps: allSteps,
        totalUsage: combinedUsage,
        loops: loop + 1,
        modelsUsed,
        timedOut: false,
        transcript,
      };
    }
    if (
      loop >= 2 &&
      answerSnip.length >= 60 &&
      answerSnip === prevLoopAnswerSnippet &&
      isEvidenceBasedComplete(result.finalAnswer, allSteps, { doneWhenActive })
    ) {
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "done",
        message: "Long-run stopped: repeated summary with evidence",
      });
      return {
        finalAnswer: result.finalAnswer,
        steps: allSteps,
        totalUsage: combinedUsage,
        loops: loop + 1,
        modelsUsed,
        timedOut: false,
        transcript,
      };
    }
    prevLoopToolResults = toolResultsNow;
    prevLoopAnswerSnippet = answerSnip;

    const hasVerify = !!options.verify?.gates.length && !!options.verify.run;

    if (hasVerify) {
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "evaluating",
        message: "Running verify gate",
      });

      const verifyResult = await runVerifyGate(options.verify!.gates, options.verify!.run);
      transcript.push(
        `[verify loop ${loop + 1}] ${verifyResult.passed ? "PASS" : `FAIL (${verifyResult.failedGate})`}\n${verifyResult.log.slice(0, 2000)}`
      );

      if (verifyResult.passed) {
        options.onProgress?.({
          loop: loop + 1,
          maxLoops: cfg.maxLoops,
          model: currentModel,
          phase: "verify_pass",
          message: "Verify gate passed",
        });

        const checkpoint = options.checkpoint;
        if (checkpoint?.milestoneMode && checkpoint.handler) {
          const cp = await checkpoint.handler({
            kind: "milestone",
            loop: loop + 1,
            summary: result.finalAnswer,
            verifyLog: verifyResult.log,
          });

        if (cp.action === "reject" || cp.action === "rollback") {
          return {
            finalAnswer: `${result.finalAnswer}\n\n[Milestone ${loop + 1} · ${cp.action === "rollback" ? "user rollback" : "user stop"}]`,
              steps: allSteps,
              totalUsage: combinedUsage,
              loops: loop + 1,
              modelsUsed,
              timedOut: false,
              transcript,
            };
          }

          if (cp.action === "continue_with_feedback" && cp.feedback?.trim()) {
            appendCheckpointFeedbackLog(progressLog, loop + 1, cp.feedback);
            progressFile = await persistProgressArtifact(workspaceRoot, task, progressLog);
            nextPromptOverride = buildCheckpointFeedbackPrompt(task, cp.feedback, verifyResult.log);
          } else {
            nextPromptOverride = buildContinuePrompt(task, progressLog, loop + 2, progressFile);
          }
          continue;
        }

        options.onProgress?.({
          loop: loop + 1,
          maxLoops: cfg.maxLoops,
          model: currentModel,
          phase: "done",
          message: "Task complete (verified)",
        });
        const doneWhenPrompt = await doneWhenBlocksExit(
          options,
          allSteps,
          workspaceRoot,
          result.finalAnswer,
          task
        );
        if (doneWhenPrompt) {
          nextPromptOverride = doneWhenPrompt;
          options.onProgress?.({
            loop: loop + 1,
            maxLoops: cfg.maxLoops,
            model: currentModel,
            phase: "running",
            message: "Verify passed but --done-when not met — continuing",
          });
          continue;
        }
        return {
          finalAnswer: `${result.finalAnswer}\n\n[Verify Gate PASSED: ${options.verify!.gates.map((g) => g.name).join(" → ")}]`,
          steps: allSteps,
          totalUsage: combinedUsage,
          loops: loop + 1,
          modelsUsed,
          timedOut: false,
          transcript,
        };
      }

      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "verify_fail",
        message: `Verify failed: ${verifyResult.failedGate}`,
      });

      const checkpoint = options.checkpoint;
      if (checkpoint?.pauseOnVerifyFail && checkpoint.handler) {
        const cp = await checkpoint.handler({
          kind: "verify_fail",
          loop: loop + 1,
          summary: result.finalAnswer,
          verifyLog: verifyResult.log,
          failedGate: verifyResult.failedGate,
        });

        if (cp.action === "reject" || cp.action === "rollback") {
          return {
            finalAnswer: lastAnswer || result.finalAnswer,
            steps: allSteps,
            totalUsage: combinedUsage,
            loops: loop + 1,
            modelsUsed,
            timedOut: false,
            transcript,
            error: cp.action === "rollback" ? "Rolled back at checkpoint" : "Stopped at human checkpoint",
          };
        }

        if (cp.action === "continue_with_feedback" && cp.feedback?.trim()) {
          appendCheckpointFeedbackLog(progressLog, loop + 1, cp.feedback);
          progressFile = await persistProgressArtifact(workspaceRoot, task, progressLog);
          nextPromptOverride = buildCheckpointFeedbackPrompt(task, cp.feedback, verifyResult.log);
        } else {
          appendVerifyFailureLog(progressLog, loop + 1, verifyResult.failedGate, verifyResult.log);
          loopHistory = appendVerifyFailureHistory(
            loopHistory,
            loop + 1,
            verifyResult.failedGate,
            verifyResult.log
          );
          progressFile = await persistProgressArtifact(workspaceRoot, task, progressLog);
          nextPromptOverride = buildVerifyFixPrompt(task, verifyResult, loop + 1);
        }
      } else {
        appendVerifyFailureLog(progressLog, loop + 1, verifyResult.failedGate, verifyResult.log);
        loopHistory = appendVerifyFailureHistory(
          loopHistory,
          loop + 1,
          verifyResult.failedGate,
          verifyResult.log
        );
        progressFile = await persistProgressArtifact(workspaceRoot, task, progressLog);
        nextPromptOverride = buildVerifyFixPrompt(task, verifyResult, loop + 1);
      }

      if (cfg.switchModelOnStuck && cfg.fallbackModels.length > 1) {
        fallbackIndex = (fallbackIndex + 1) % cfg.fallbackModels.length;
        currentModel = cfg.fallbackModels[fallbackIndex] ?? currentModel;
        options.onProgress?.({
          loop: loop + 1,
          maxLoops: cfg.maxLoops,
          model: currentModel,
          phase: "switching_model",
          message: `Verify failed — switching to ${currentModel}`,
        });
      }
      continue;
    }

    options.onProgress?.({
      loop: loop + 1,
      maxLoops: cfg.maxLoops,
      model: currentModel,
      phase: "evaluating",
      message: "Evaluating completion",
    });

    if (looksComplete(result.finalAnswer, result.steps, doneWhenActive)) {
      const doneWhenPrompt = await doneWhenBlocksExit(
        options,
        allSteps,
        workspaceRoot,
        result.finalAnswer,
        task
      );
      if (doneWhenPrompt) {
        nextPromptOverride = doneWhenPrompt;
        options.onProgress?.({
          loop: loop + 1,
          maxLoops: cfg.maxLoops,
          model: currentModel,
          phase: "running",
          message: "Heuristic complete but --done-when not met — continuing",
        });
        continue;
      }
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "done",
        message: "Task complete",
      });
      return {
        finalAnswer: result.finalAnswer,
        steps: allSteps,
        totalUsage: combinedUsage,
        loops: loop + 1,
        modelsUsed,
        timedOut: false,
        transcript,
      };
    }

    const stuck = !!result.error || result.steps.length >= cfg.maxStepsPerLoop;
    if (stuck && cfg.switchModelOnStuck && cfg.fallbackModels.length > 1) {
      fallbackIndex = (fallbackIndex + 1) % cfg.fallbackModels.length;
      currentModel = cfg.fallbackModels[fallbackIndex] ?? currentModel;
      options.onProgress?.({
        loop: loop + 1,
        maxLoops: cfg.maxLoops,
        model: currentModel,
        phase: "switching_model",
        message: `Stuck — switching to ${currentModel}`,
      });
    }
  }

  return {
    finalAnswer: lastAnswer,
    steps: allSteps,
    totalUsage: combinedUsage,
    loops: cfg.maxLoops,
    modelsUsed,
    timedOut: false,
    transcript,
    error: "Reached max loops",
  };
}

export { DEFAULT_LONG_RUN };
