import type { TaskScale } from "./taskPlaybook.js";

export interface TaskIntent {
  scale: TaskScale;
  confidence: number;
  reason: string;
}

/** Lightweight intent classifier for Playbook scale when user picks Auto. */
export function inferTaskScale(task: string): TaskIntent {
  const text = task.trim();
  const lower = text.toLowerCase();
  const len = text.length;

  if (
    /\b(from.?zero|whole project|entire codebase|multi-?phase|milestone|large project|architecture design|scaffold|monorepo|full.?stack|greenfield)\b/i.test(
      text
    ) ||
    len > 900
  ) {
    return { scale: "project", confidence: 0.88, reason: "large-scope" };
  }

  if (
    /\b(typo|small fix|tweak|single file|one file|fix lint|quick fix|rename|one.?line|single file)\b/i.test(
      text
    ) ||
    (len < 140 && /\b(fix|bug)\b/i.test(lower))
  ) {
    return { scale: "quick", confidence: 0.82, reason: "small-fix" };
  }

  if (
    /\b(implement|add feature|new module|refactor|integrate|feature|api endpoint)\b/i.test(
      text
    ) ||
    len > 220
  ) {
    return { scale: "feature", confidence: 0.75, reason: "feature-scope" };
  }

  return { scale: "quick", confidence: 0.55, reason: "default" };
}

export const PLAYBOOK_TOKEN_BUDGETS: Record<TaskScale, number> = {
  quick: 50_000,
  feature: 200_000,
  project: 500_000,
};

/** Use Playbook budgets when user run budget is 0 and adaptive mode is on. */
export function resolveEffectiveRunBudget(
  configuredRunBudget: number,
  scale: TaskScale | undefined,
  adaptive: boolean
): number {
  if (configuredRunBudget > 0) return configuredRunBudget;
  if (!adaptive || !scale) return 0;
  return PLAYBOOK_TOKEN_BUDGETS[scale];
}
