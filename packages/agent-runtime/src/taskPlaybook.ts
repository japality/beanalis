import type { LongRunConfig } from "./longRunOrchestrator.js";

/** Task scale — maps to recommended BeanAlis workflow. */
export type TaskScale = "quick" | "feature" | "project";

export type TaskRunMode = "agent" | "longrun" | "consensus";

export interface TaskPlaybook {
  scale: TaskScale;
  label: string;
  labelZh: string;
  description: string;
  descriptionZh: string;
  recommendedMode: TaskRunMode;
  /** Prepended to user task for clearer acceptance criteria. */
  taskPrefix: string;
  longRunOverrides: Partial<LongRunConfig>;
  maxAgentSteps: number;
  steps: string[];
}

export const TASK_PLAYBOOKS: Record<TaskScale, TaskPlaybook> = {
  quick: {
    scale: "quick",
    label: "Quick fix",
    labelZh: "Quick fix",
    description: "Bug fix, typo, single-file tweak — skip consensus, fast Agent.",
    descriptionZh: "Bug/tweak/single-file — skip consensus, fast Agent fix + verify.",
    recommendedMode: "agent",
    taskPrefix: `[Task type: Quick fix]
Acceptance: fix the target issue + related tests/build pass; do not expand scope.
`,
    longRunOverrides: { maxLoops: 3, maxStepsPerLoop: 25 },
    maxAgentSteps: 25,
    steps: [
      "Locate context (read_file / search)",
      "Minimal fix (write_file)",
      "run_terminal verify (test/lint/build)",
    ],
  },
  feature: {
    scale: "feature",
    label: "Feature",
    labelZh: "Feature",
    description: "New module or refactor — Compare→Synthesis→LongRun.",
    descriptionZh: "New feature/module refactor — consensus planning + long run + test loop.",
    recommendedMode: "consensus",
    taskPrefix: `[Task type: Feature]
Acceptance: feature works end-to-end + tests pass + no regressions.
`,
    longRunOverrides: { maxLoops: 10, maxStepsPerLoop: 40 },
    maxAgentSteps: 35,
    steps: [
      "Compare multi-model options → Synthesis picks architecture",
      "Implement step by step (write_file)",
      "run_terminal test/lint",
      "Fix failures and retry",
    ],
  },
  project: {
    scale: "project",
    label: "Large project",
    labelZh: "Large project",
    description: "Multi-phase delivery — consensus, high loops, model fallback.",
    descriptionZh: "Cross-module/greenfield — phased consensus + high loops + model fallback.",
    recommendedMode: "consensus",
    taskPrefix: `[Task type: Large project]
Acceptance: phased deliverables + build/test per phase + final integration works.
Split milestones yourself; do not ask the user whether to continue.
`,
    longRunOverrides: {
      maxLoops: 20,
      maxStepsPerLoop: 50,
      maxDurationMs: 240 * 60 * 1000,
    },
    maxAgentSteps: 40,
    steps: [
      "Consensus produces global plan and milestones",
      "Implement by milestone via LongRun",
      "run_terminal integration verify each phase",
      "Switch fallback model when stuck",
    ],
  },
};

export function getTaskPlaybook(scale?: string): TaskPlaybook {
  if (scale === "quick" || scale === "feature" || scale === "project") {
    return TASK_PLAYBOOKS[scale];
  }
  return TASK_PLAYBOOKS.feature;
}

export function enrichTaskWithPlaybook(task: string, scale?: string): string {
  if (scale !== "quick" && scale !== "feature" && scale !== "project") return task;
  const pb = TASK_PLAYBOOKS[scale];
  if (task.includes("[Task type:")) return task;
  return `${pb.taskPrefix}\n${task}`;
}

export function mergeLongRunConfig(
  base: LongRunConfig,
  scale?: string
): LongRunConfig {
  if (scale !== "quick" && scale !== "feature" && scale !== "project") return base;
  return { ...base, ...TASK_PLAYBOOKS[scale].longRunOverrides };
}
