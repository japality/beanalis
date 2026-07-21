import type { Message, StepRecord } from "@beanalis/shared-types";
import type { ModelRouter } from "@beanalis/model-router";

export interface DoneWhenJudgeInput {
  criteria: string;
  task?: string;
  finalAnswer: string;
  steps: StepRecord[];
}

export interface DoneWhenJudgeResult {
  met: boolean;
  reason: string;
}

export type DoneWhenJudge = (
  input: DoneWhenJudgeInput
) => Promise<DoneWhenJudgeResult>;

/** Compact recent tool trail for the completion judge. */
export function summarizeStepsForJudge(steps: StepRecord[]): string {
  const lines: string[] = [];
  for (const s of steps.slice(-20)) {
    for (const t of s.toolResults) {
      if (t.error) {
        lines.push(`- ${t.name}: ERROR ${t.error.slice(0, 200)}`);
        continue;
      }
      if (t.name === "write_file" || t.name === "edit_file") {
        const path = (t.output as { path?: string })?.path ?? "?";
        lines.push(`- ${t.name}: ${path}`);
      } else if (t.name === "run_terminal") {
        const o = t.output as { exitCode?: number; stdout?: string; stderr?: string };
        const tail = `${o?.stdout ?? ""}\n${o?.stderr ?? ""}`.replace(/\s+/g, " ").trim().slice(-240);
        lines.push(`- run_terminal: exit=${o?.exitCode ?? "?"} ${tail}`);
      } else {
        lines.push(`- ${t.name}: ok`);
      }
    }
  }
  return lines.join("\n").slice(0, 5000);
}

function parseJudgeJson(content: string): DoneWhenJudgeResult | null {
  const trimmed = content.trim();
  const block = trimmed.match(/\{[\s\S]*\}/);
  const json = block ? block[0] : trimmed;
  try {
    const o = JSON.parse(json) as { met?: boolean; reason?: string };
    if (typeof o.met !== "boolean") return null;
    return { met: o.met, reason: String(o.reason ?? "").slice(0, 500) };
  } catch {
    const lower = trimmed.toLowerCase();
    if (/^yes\b|"met"\s*:\s*true/i.test(trimmed)) {
      return { met: true, reason: trimmed.slice(0, 200) };
    }
    if (/^no\b|"met"\s*:\s*false/i.test(trimmed) || lower.startsWith("no")) {
      return { met: false, reason: trimmed.slice(0, 200) };
    }
    return null;
  }
}

/** LLM reviewer: criteria met only with objective evidence in tools / terminal output. */
export function createRouterDoneWhenJudge(
  router: ModelRouter,
  model?: string
): DoneWhenJudge {
  return async (input) => {
    const toolSummary = summarizeStepsForJudge(input.steps);
    const messages: Message[] = [
      {
        role: "user",
        content: `You are the completion-criteria reviewer. Given completion criteria, the original task, Agent summary, and tool log, decide whether criteria are **objectively met**.

Output one JSON line only: {"met":true|false,"reason":"brief English reason"}

Rules:
- Agent saying "done" is not enough; require tool/terminal/file evidence
- When criteria are ambiguous, apply strict engineering judgment
- Blocking errors or missing deliverables → met:false

Completion criteria:
${input.criteria}

${input.task ? `Original task:\n${input.task.slice(0, 1500)}\n` : ""}
Agent final summary:
${input.finalAnswer.slice(0, 2500)}

Recent tool log:
${toolSummary || "(no tool records)"}`,
      },
    ];

    try {
      const res = await router.chat(messages, {
        model,
        temperature: 0,
        maxTokens: 256,
      });
      const parsed = parseJudgeJson(res.content ?? "");
      if (parsed) return parsed;
      return {
        met: false,
        reason: "Reviewer could not confirm completion (unparseable reply)",
      };
    } catch (err) {
      return {
        met: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };
}
