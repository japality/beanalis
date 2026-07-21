import { inferTaskScale } from "./taskIntent.js";

export interface SubagentSplitSuggestion {
  suggest: boolean;
  reason: string;
  hint?: string;
}

/** Heuristic: large / multi-part tasks benefit from spawn_subtask / tasks[]. */
export function suggestSubagentSplit(task: string): SubagentSplitSuggestion {
  const text = task.trim();
  if (!text) return { suggest: false, reason: "empty" };

  if (/\b(spawn_subtask|tasks\s*\[)\b/i.test(text)) {
    return { suggest: false, reason: "already-delegating" };
  }

  const intent = inferTaskScale(text);
  const numbered = (text.match(/^\s*[\d\-*•]+[\.)]/gm) || []).length;
  const multiClause =
    text.split(/\band\b|;/i).filter((s) => s.trim().length > 8).length >= 3;

  if (intent.scale === "project") {
    return {
      suggest: true,
      reason: "project-scale",
      hint: "Use spawn_subtask with tasks[] to explore modules in parallel, then integrate.",
    };
  }

  if (intent.scale === "feature" && (text.length > 280 || numbered >= 2 || multiClause)) {
    return {
      suggest: true,
      reason: "feature-multi-part",
      hint: "Split into spawn_subtask per file/module (e.g. tests, impl, docs).",
    };
  }

  if (numbered >= 3 || multiClause) {
    return {
      suggest: true,
      reason: "multi-step-list",
      hint: "Consider tasks: [\"step1\", \"step2\", …] for parallel sub-agents.",
    };
  }

  if (
    /\b(entire repo|whole project|multiple packages|monorepo|each module|parallel|refactor entire)\b/i.test(
      text
    )
  ) {
    return {
      suggest: true,
      reason: "explicit-breadth",
      hint: "Breadth-heavy task — delegate with spawn_subtask.",
    };
  }

  return { suggest: false, reason: "single-scope" };
}

/** Prepends delegation instructions for parallel spawn_subtask / tasks[]. */
export function buildParallelDelegationPrompt(task: string, hint?: string): string {
  const lead =
    "[Delegation] Large task — plan modules first, then use spawn_subtask with tasks[] " +
    "(max 3 concurrent). Integrate sub-agent summaries before finishing.";
  const hintLine = hint ? `\nHint: ${hint}` : "";
  return `${lead}${hintLine}\n\n${task.trim()}`;
}

/** System suffix for one-shot autopilot — no mid-run user prompts. */
export function oneShotSystemSuffix(): string {
  return [
    "[One-shot autopilot]",
    "Deliver autonomously; never ask the user \"should I continue?\", \"what next?\", or \"what do you need?\".",
    "On failure, fix, retry, or spawn subtasks until verify passes or reasonable attempts are exhausted.",
  ].join("\n");
}

/** Append integration instruction after auto-spawn batch. */
export function buildSubagentIntegrationPrompt(
  taskPrompt: string,
  integrationSummary: string,
  count: number,
  verifyNote?: string
): string {
  return (
    `${taskPrompt}\n\n--- Parallel sub-agents (${count}) ---\n${integrationSummary}` +
    (verifyNote ? `\n\n${verifyNote}` : "") +
    "\n\nIntegrate the sub-agent results above, fix any failures, and complete remaining work."
  );
}
