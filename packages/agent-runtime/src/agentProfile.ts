import type { LongRunConfig } from "./longRunOrchestrator.js";

/**
 * Agent profiles — ask, agent (default), power.
 *
 * Budgets only; real runs also depend on completion heuristics and user cancel (Ctrl+C).
 */
export type AgentProfileName = "ask" | "agent" | "power";

export interface AgentProfile {
  name: AgentProfileName;
  label: string;
  /** Short description shown in CLI */
  like: string;
  maxSteps: number;
  autoContinue: boolean;
  maxContinues: number;
  /** When true, wrap with multi-loop long-run by default */
  defaultLongRun: boolean;
  longRun: Partial<LongRunConfig>;
  systemSuffix: string;
}

const SHARED_AGENT_RULES = `
[Agent workflow]
1. Explore before editing: list/search/read; avoid blind writes
2. Small steps: prefer edit over rewriting whole files
3. Always verify: run_terminal for relevant test/lint/build/analyze
4. Fix on failure: iterate from stderr; never stop at "ask the user to run it"
5. Strict completion: do not claim done while errors/warnings still block
6. Never ask "should I continue?" — deliver first, summarize after
7. Paths must be workspace-relative only
`.trim();

export const AGENT_PROFILES: Record<AgentProfileName, AgentProfile> = {
  ask: {
    name: "ask",
    label: "Ask",
    like: "Read-only Q&A — minimal writes",
    maxSteps: 20,
    autoContinue: false,
    maxContinues: 0,
    defaultLongRun: false,
    longRun: { maxLoops: 1, maxStepsPerLoop: 20 },
    systemSuffix: `[Ask mode] Explain and advise; minimize writes/commands unless the user explicitly asks to change files.`,
  },
  agent: {
    name: "agent",
    label: "Agent",
    like: "Default coding agent — tools, verify gate, long-run",
    // Large tool-step budget per round + auto-continue for session-scale work
    maxSteps: 80,
    autoContinue: true,
    maxContinues: 12,
    defaultLongRun: true,
    longRun: {
      maxLoops: 15,
      maxStepsPerLoop: 80,
      maxDurationMs: 180 * 60 * 1000, // 3h
      switchModelOnStuck: true,
      fallbackModels: ["qwen3.8-max-preview"],
    },
    systemSuffix: SHARED_AGENT_RULES,
  },
  power: {
    name: "power",
    label: "Power",
    like: "Long-run delivery — extended loops and step budget",
    maxSteps: 100,
    autoContinue: true,
    maxContinues: 12,
    defaultLongRun: true,
    longRun: {
      maxLoops: 25,
      maxStepsPerLoop: 100,
      maxDurationMs: 360 * 60 * 1000, // 6h
      switchModelOnStuck: true,
      fallbackModels: ["qwen3.8-max-preview"],
    },
    systemSuffix: `${SHARED_AGENT_RULES}
[Power] Split large work into milestones yourself; verify each phase before the next.`,
  },
};

/** Default agent profile. */
export const DEFAULT_AGENT_PROFILE: AgentProfileName = "agent";

export function resolveAgentProfile(
  name?: string | null
): AgentProfile {
  const key = (name ?? process.env.BEANALIS_AGENT_PROFILE ?? DEFAULT_AGENT_PROFILE)
    .toLowerCase()
    .trim();
  if (key === "ask" || key === "chat" || key === "readonly") {
    return AGENT_PROFILES.ask;
  }
  if (key === "power" || key === "max" || key === "claude" || key === "long") {
    return AGENT_PROFILES.power;
  }
  return AGENT_PROFILES.agent;
}

export function mergeSystemPrompt(
  base: string | undefined,
  profile: AgentProfile
): string {
  const b = (base ?? "").trim();
  if (!b) return profile.systemSuffix;
  if (b.includes("[Agent workflow") || b.includes(profile.systemSuffix.slice(0, 20))) {
    return b;
  }
  return `${b}\n\n${profile.systemSuffix}`;
}
