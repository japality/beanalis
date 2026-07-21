import type { StepRecord } from "@beanalis/shared-types";

/**
 * English word-boundary patterns for completion detection.
 */
function englishOnly(en: string[]): RegExp {
  return new RegExp(`\\b(?:${en.join("|")})\\b`, "i");
}

/**
 * Negated problem words ("no errors") are stripped before the veto
 * check so a clean wrap-up is not vetoed for merely mentioning errors/warnings.
 * Allows up to three adjective words between the negation and the noun, so
 * "no blocking errors", "no remaining test failures", "zero build errors" are
 * all recognized as negations (Japality stress-fix: clean summaries saying
 * "no blocking errors remain" were wrongly vetoed by the surviving word
 * "errors", perpetuating re-verify loops). Bounded to {0,3} to avoid
 * catastrophic backtracking.
 */
const NEGATED_PROBLEM_RE =
  /no (?:\w+ ){0,3}(?:errors?|warnings?|issues?|failures?|problems?|blockers?|blocks?)|zero (?:\w+ ){0,3}(?:errors?|warnings?|issues?|failures?|problems?)/gi;

/** Still working / should not stop. */
const INCOMPLETE_RE = englishOnly(
  [
    "fix(ing)?",
    "let me",
    "i('ll| will)",
    "next steps?",
    "remaining",
    "todo",
    "wip",
    "warnings?",
    "errors?",
    "fail(ed|ing|s)?",
    "still need",
    "not yet",
  ]
);

/** Strong completion signals. */
const COMPLETE_RE = englishOnly(
  [
    "all (done|complete|finished)",
    "fully complete",
    "completed successfully",
    "(?<!not )all tests passed",
    "tests? (all )?pass(ed)?",
    "build succeeded",
    "lints? clean",
  ]
);

/** Asking the user for permission to continue is never a completion. */
const ASK_CONTINUE_RE = englishOnly(
  [
    "should i continue",
    "shall i (continue|proceed)",
    "want me to (continue|proceed)",
    "do you want me to",
  ]
);

const SOFT_DONE_RE = englishOnly(
  ["done", "finished", "fixed", "resolved", "complete"]
);

const HEDGE_RE = englishOnly(
  ["however", "but still", "remaining"]
);

/**
 * Hard incomplete signals: genuine unfinished work (fixes, errors, failures,
 * remaining items). Unlike INCOMPLETE_RE this excludes soft narration like
 * "let me verify" / "i'll confirm" which agents emit
 * *after* deliverables are already done — exactly the re-verify loop the
 * Japality stress test exposed.
 */
const HARD_INCOMPLETE_RE = englishOnly(
  [
    "fix(ing)?",
    "still need",
    "not yet",
    "remaining",
    "todo",
    "wip",
    "warnings?",
    "errors?",
    "fail(ed|ing|s)?",
  ]
);

/** Model explicitly ending a no-tool Q&A / refusal loop (stop auto-continue). */
const EXPLICIT_NO_WORK_RE = englishOnly(
  [
    "will not execute",
    "won't execute",
    "refuse to (run|execute|use)",
    "no code changes",
    "zero changes",
    "position (remains )?unchanged",
    "already (delivered|answered|complete)",
  ]
);

/** Model notices the user/system is repeating the same continue injection. */
const REPEAT_LOOP_RE =
  /same (message|prompt)|identical message/i;

export function hasAnyToolActivity(steps: StepRecord[]): boolean {
  return steps.some(
    (s) => (s.toolCalls?.length ?? 0) > 0 || (s.toolResults?.length ?? 0) > 0
  );
}

function normalizeAnswerSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 320);
}

/** Stop when auto-continue produces near-duplicate text-only answers (refusal loops). */
export function shouldStopStaleContinue(
  priorAnswers: string[],
  currentAnswer: string
): boolean {
  if (REPEAT_LOOP_RE.test(currentAnswer)) return true;
  const cur = normalizeAnswerSnippet(currentAnswer);
  if (cur.length < 40) return false;
  for (const prev of priorAnswers.slice(-3)) {
    const p = normalizeAnswerSnippet(prev);
    if (p.length < 40) continue;
    if (p === cur) return true;
    if (p.length >= 80 && cur.includes(p.slice(0, Math.min(160, p.length)))) return true;
    if (cur.length >= 80 && p.includes(cur.slice(0, Math.min(160, cur.length)))) return true;
  }
  return false;
}

/**
 * Pure conversation / Q&A complete: no tools used, substantive answer, not mid-work.
 * Prevents auto-continue loops when the model refuses or has already answered.
 */
export function looksConversationComplete(
  finalAnswer: string,
  steps: StepRecord[]
): boolean {
  if (!finalAnswer?.trim() || steps.at(-1)?.toolCalls?.length) return false;
  if (hasAnyToolActivity(steps)) return false;
  if (ASK_CONTINUE_RE.test(finalAnswer)) return false;

  if (REPEAT_LOOP_RE.test(finalAnswer)) return true;
  if (EXPLICIT_NO_WORK_RE.test(finalAnswer) && finalAnswer.trim().length >= 60) {
    return true;
  }

  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");
  if (INCOMPLETE_RE.test(cleaned) || HARD_INCOMPLETE_RE.test(cleaned)) return false;

  if (COMPLETE_RE.test(finalAnswer)) return true;
  if (
    SOFT_DONE_RE.test(finalAnswer) &&
    finalAnswer.length >= 60 &&
    finalAnswer.length < 2000 &&
    !HEDGE_RE.test(finalAnswer)
  ) {
    return true;
  }
  // Substantive wrap-up with no pending-work language
  return finalAnswer.trim().length >= 80 && finalAnswer.length < 4000;
}

const CARGO_TEST_PASS_RE = /test result: ok\.\s*\d+ passed;\s*0 failed/i;

/**
 * Language-agnostic "this verification run passed" detector. The Japality batch
 * was Rust, but the completion principle is general: passing tests / a green
 * build mean the work is done. Besides cargo we recognize node --test / TAP
 * summaries (`pass N` with no `fail N>0`, `N passing`) and turbo build output
 * (`Tasks: N successful`). A non-zero fail count always wins, so a run that
 * merely *mentions* failures is never treated as green.
 */
function isPassingTestOutput(out: string): boolean {
  // Rust cargo test / build / clippy
  if (CARGO_TEST_PASS_RE.test(out)) return true;
  if (/\bcargo (test|build|clippy)\b/i.test(out) && /Finished|ok\.|clean/i.test(out)) {
    return true;
  }
  // turbo / build orchestrator: "Tasks: 9 successful, 9 total"
  if (/Tasks:\s*\d+\s+successful/i.test(out) && !/\bfailed\b/i.test(out)) {
    return true;
  }
  // Go: `go test` prints a `PASS` line and per-package `ok  <pkg>` lines.
  // A non-zero run prints `FAIL`, which always wins.
  if (/\bgo test\b/i.test(out) && /\bPASS\b/.test(out) && !/\bFAIL\b/.test(out)) {
    return true;
  }
  if (/(?:^|\n)ok\s+\S+/i.test(out) && !/\bFAIL\b/.test(out)) {
    return true;
  }
  // Maven / Gradle: an explicit successful build marker, never alongside a
  // failure marker. Maven also emits a `Tests run: N, Failures: 0, Errors: 0`
  // surefire summary which is authoritative on its own.
  if (/\bBUILD SUCCESS(FUL)?\b/i.test(out) && !/\bBUILD FAILURE\b/i.test(out)) {
    return true;
  }
  if (/Tests run:\s*\d+,\s*Failures:\s*0,\s*Errors:\s*0/i.test(out)) {
    return true;
  }
  // node --test / TAP / pnpm-npm test summaries: an explicit pass count line...
  const hasPassLine =
    /(?:^|\n)\s*(?:ℹ|#)?\s*pass(?:ed)?\s+\d+/i.test(out) ||
    /\b\d+\s+(?:passing|passed)\b/i.test(out);
  // ...and no non-zero fail count line (`fail 0` is fine, `fail 3` is not).
  const hasFail =
    /(?:^|\n)\s*(?:ℹ|#)?\s*fail(?:ed|ing)?\s+[1-9]\d*/i.test(out) ||
    /\b[1-9]\d*\s+(?:failing|failed)\b/i.test(out) ||
    /#\s*fail\s+[1-9]\d*/i.test(out);
  return hasPassLine && !hasFail;
}

function terminalText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const o = output as { stdout?: string; stderr?: string };
    return `${o.stdout ?? ""}\n${o.stderr ?? ""}`;
  }
  return "";
}

/** Recent green verification run (cargo / node --test / pnpm / turbo build). */
export function hasRecentVerificationEvidence(steps: StepRecord[]): boolean {
  for (const s of steps.slice(-10)) {
    for (const t of s.toolResults) {
      if (t.name !== "run_terminal" || t.error) continue;
      const o = t.output as { exitCode?: number } | undefined;
      if (o?.exitCode !== 0) continue;
      if (isPassingTestOutput(terminalText(t.output))) return true;
    }
  }
  return false;
}

/**
 * Objective deliverable evidence: a green verification (cargo test/build/etc.)
 * AND at least one successful file write/edit in the recent window. This is the
 * strongest "work is done" signal — used to stop agents that keep re-reading /
 * re-verifying after tests pass and the manuscript / source files exist.
 * (Japality stress-test: agents burned loops re-verifying after cargo test +
 * manuscript already existed.)
 */
export function hasDeliverableEvidence(steps: StepRecord[]): boolean {
  const recent = steps.slice(-12);
  let verified = false;
  let wrote = false;
  for (const s of recent) {
    for (const t of s.toolResults) {
      if (t.error) continue;
      if (t.name === "write_file" || t.name === "edit_file") {
        wrote = true;
        continue;
      }
      if (t.name !== "run_terminal") continue;
      const o = t.output as { exitCode?: number } | undefined;
      if (o?.exitCode !== 0) continue;
      if (isPassingTestOutput(terminalText(t.output))) {
        verified = true;
      }
    }
  }
  return verified && wrote;
}

/**
 * Whether the agent should stop. Conservative: prefer continue over early stop.
 */
export function looksTaskComplete(
  finalAnswer: string,
  steps: StepRecord[],
  opts?: { requireStrongSignal?: boolean }
): boolean {
  if (!finalAnswer?.trim()) return false;
  // Still mid tool-use
  if (steps.at(-1)?.toolCalls?.length) return false;

  if (ASK_CONTINUE_RE.test(finalAnswer)) return false;

  if (looksConversationComplete(finalAnswer, steps)) return true;

  // Veto on text with negated problems removed, so "all done, no errors"
  // is not vetoed by the word "errors" while "one error remains" still is.
  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");
  if (INCOMPLETE_RE.test(cleaned)) return false;

  if (COMPLETE_RE.test(finalAnswer)) return true;

  if (opts?.requireStrongSignal) return false;

  // Weak completion only if no tools failed recently and short wrap-up
  const lastTools = steps.at(-1)?.toolResults ?? [];
  const toolErrors = lastTools.some((t) => t.error);
  if (toolErrors) return false;

  return (
    SOFT_DONE_RE.test(finalAnswer) &&
    finalAnswer.length < 800 &&
    !HEDGE_RE.test(finalAnswer)
  );
}

export function countToolResults(steps: StepRecord[]): number {
  return steps.reduce((n, s) => n + (s.toolResults?.length ?? 0), 0);
}

/** Paper/benchmark pipeline artifacts (Japality batch). */
const PAPER_ARTIFACT_RE =
  /manuscript\.md|benchmark_summary\.json|reproduce\.sh|CODE_IMPROVEMENTS\.md|initial_findings\.md/i;

export function hasPaperArtifactEvidence(steps: StepRecord[]): boolean {
  for (const s of steps.slice(-20)) {
    for (const t of s.toolResults) {
      if (t.error) continue;
      if (t.name !== "write_file" && t.name !== "edit_file") continue;
      const path = String((t.output as { path?: string })?.path ?? "");
      if (PAPER_ARTIFACT_RE.test(path)) return true;
    }
  }
  return false;
}

/**
 * Abort auto-continue when rounds produce no new tool output (idle spin).
 * Japality logs: many runs burned 20 continues narrating "let me verify" or
 * repeating refusals without calling tools.
 */
export function shouldAbortContinueSpin(
  finalAnswer: string,
  steps: StepRecord[],
  continueRound: number,
  opts?: {
    priorContinueAnswers?: string[];
    toolResultsAtLastContinue?: number;
    /** When set, objective --done-when must pass before spin-guard early exit. */
    doneWhenActive?: boolean;
  }
): boolean {
  if (
    opts?.priorContinueAnswers?.length &&
    shouldStopStaleContinue(opts.priorContinueAnswers, finalAnswer)
  ) {
    return true;
  }

  if (continueRound < 2) return false;

  const toolsNow = countToolResults(steps);
  const toolsAtLast = opts?.toolResultsAtLastContinue ?? 0;
  const noNewTools = toolsNow <= toolsAtLast;
  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");

  if (noNewTools) {
    if (opts?.doneWhenActive) {
      if (continueRound >= 4) return true;
      return false;
    }
    if (isEvidenceBasedComplete(finalAnswer, steps)) return true;
    if (
      hasPaperArtifactEvidence(steps) &&
      hasRecentVerificationEvidence(steps) &&
      !HARD_INCOMPLETE_RE.test(cleaned)
    ) {
      return true;
    }
    if (
      (hasRecentVerificationEvidence(steps) || hasDeliverableEvidence(steps)) &&
      !HARD_INCOMPLETE_RE.test(cleaned)
    ) {
      return true;
    }
    // Hard idle cap: 3+ continues with zero new tool calls
    if (continueRound >= 3) return true;
  }

  return false;
}

/** True if max-steps stop should auto-continue. */
export function shouldAutoContinue(
  finalAnswer: string,
  steps: StepRecord[],
  hitMaxSteps: boolean,
  opts?: { priorContinueAnswers?: string[]; doneWhenActive?: boolean }
): boolean {
  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");

  if (
    opts?.priorContinueAnswers?.length &&
    shouldStopStaleContinue(opts.priorContinueAnswers, finalAnswer)
  ) {
    return false;
  }

  if (looksConversationComplete(finalAnswer, steps)) {
    return false;
  }

  // Strongest signal (Japality stress-test): green verification AND deliverable
  // files written. Stop even if the agent narrates soft continuation — the
  // objective evidence (tests pass + files exist) is authoritative. Only an
  // explicit "should I continue?" or a genuine blocking problem keeps the loop
  // alive.
  if (!opts?.doneWhenActive) {
    if (
      hasDeliverableEvidence(steps) &&
      !HARD_INCOMPLETE_RE.test(cleaned) &&
      !ASK_CONTINUE_RE.test(finalAnswer) &&
      finalAnswer.trim().length >= 15
    ) {
      return false;
    }
    // Stress-test fix: after a green cargo test/build, only *hard* incomplete
    // signals (fix/errors/fail/remaining) block stopping. Soft narration like
    // "let me do a final check" / "i'll confirm" no longer triggers re-verify
    // loops — the verification evidence is authoritative.
    if (
      hasRecentVerificationEvidence(steps) &&
      !HARD_INCOMPLETE_RE.test(cleaned) &&
      !ASK_CONTINUE_RE.test(finalAnswer) &&
      finalAnswer.trim().length >= 20
    ) {
      return false;
    }
  }
  if (!opts?.doneWhenActive && !hitMaxSteps && looksTaskComplete(finalAnswer, steps, { requireStrongSignal: true })) {
    return false;
  }
  if (hitMaxSteps) {
    const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");
    // Always continue once if still talking about work or recently used tools
    if (INCOMPLETE_RE.test(cleaned)) return true;
    if (steps.some((s) => s.toolResults.length > 0)) {
      // Had tool activity this run — likely unfinished delivery
      if (!looksTaskComplete(finalAnswer, steps, { requireStrongSignal: true })) {
        return true;
      }
    }
  }
  if (opts?.doneWhenActive) {
    if (HARD_INCOMPLETE_RE.test(cleaned)) return true;
    if (ASK_CONTINUE_RE.test(finalAnswer)) return true;
    // Route to finishOrContinueDueToDoneWhen — objective checks or LLM judge gate exit.
    return false;
  }
  return !looksTaskComplete(finalAnswer, steps);
}

/**
 * Objective delivery complete: green verification and/or files written, without
 * hard incomplete signals. Used when max-steps/continues are exhausted so runs
 * exit cleanly instead of relying on external post_verify scripts.
 */
export function isEvidenceBasedComplete(
  finalAnswer: string,
  steps: StepRecord[],
  opts?: { doneWhenActive?: boolean }
): boolean {
  if (opts?.doneWhenActive) return false;
  if (!finalAnswer?.trim() || steps.at(-1)?.toolCalls?.length) return false;
  if (ASK_CONTINUE_RE.test(finalAnswer)) return false;

  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");
  if (HARD_INCOMPLETE_RE.test(cleaned)) return false;

  if (hasDeliverableEvidence(steps) && finalAnswer.trim().length >= 15) {
    return true;
  }
  if (
    hasRecentVerificationEvidence(steps) &&
    finalAnswer.trim().length >= 20
  ) {
    return true;
  }
  if (
    hasPaperArtifactEvidence(steps) &&
    hasRecentVerificationEvidence(steps) &&
    finalAnswer.trim().length >= 15
  ) {
    return true;
  }
  return false;
}

export const CONTINUE_USER_PROMPT = `[System auto-continue — not yet deliverable]
Previous round stopped at step limit. Continue unfinished work immediately:
1. Do not repeat summaries of successful steps beyond 2 lines
2. Use tools to edit code / run verification directly
3. Continue until truly done (no blocking errors), then give a final summary
Do not ask "should I continue?".`;

/**
 * Long-run loop completion: strong text signals, or write+verify evidence
 * (successful terminal after file change) without incomplete hedging.
 */
export function looksLongRunLoopComplete(
  finalAnswer: string,
  steps: StepRecord[]
): boolean {
  if (looksTaskComplete(finalAnswer, steps, { requireStrongSignal: true })) {
    return true;
  }
  if (!finalAnswer?.trim() || steps.at(-1)?.toolCalls?.length) return false;
  if (ASK_CONTINUE_RE.test(finalAnswer)) return false;

  const cleaned = finalAnswer.replace(NEGATED_PROBLEM_RE, " ");

  // Strongest signal (Japality stress-test): green verification AND deliverable
  // files written → accept completion even without a strong textual signal, so
  // long-run loops stop instead of re-reading/re-verifying existing artifacts.
  if (
    hasDeliverableEvidence(steps) &&
    finalAnswer.length >= 15 &&
    !HARD_INCOMPLETE_RE.test(cleaned)
  ) {
    return true;
  }

  // Stress-test fix: verification evidence (green cargo test/build) is
  // authoritative — check BEFORE the soft INCOMPLETE_RE veto so that
  // "let me do a final check" narration after passing tests stops the loop.
  if (
    hasRecentVerificationEvidence(steps) &&
    finalAnswer.length >= 25 &&
    !HARD_INCOMPLETE_RE.test(cleaned)
  ) {
    return true;
  }

  if (INCOMPLETE_RE.test(cleaned)) return false;

  const recent = steps.slice(-2);
  const toolResults = recent.flatMap((s) => s.toolResults);
  const wrote = toolResults.some(
    (t) => (t.name === "write_file" || t.name === "edit_file") && !t.error
  );
  const ranOk = toolResults.some((t) => {
    if (t.name !== "run_terminal" || t.error) return false;
    const out = t.output as { exitCode?: number } | undefined;
    return out?.exitCode === 0;
  });

  if (wrote && ranOk && finalAnswer.length >= 40) {
    return COMPLETE_RE.test(finalAnswer) || SOFT_DONE_RE.test(finalAnswer);
  }

  return false;
}
