import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message, StepRecord } from "@beanalis/shared-types";

export const LONG_RUN_PROGRESS_FILE = ".beanalis/long-run-progress.md";

const MAX_PROGRESS_CHARS = 8000;
const MAX_HISTORY_MESSAGES = 20;
const MAX_ASSISTANT_CHARS = 2400;

/** Compact tool trail from one loop — survives context better than raw tool JSON. */
export function summarizeLoopSteps(steps: StepRecord[]): string {
  const lines: string[] = [];
  for (const step of steps) {
    for (const tr of step.toolResults) {
      if (tr.error) {
        lines.push(`✗ ${tr.name}: ${tr.error.slice(0, 120)}`);
        continue;
      }
      const o = tr.output as Record<string, unknown> | null;
      if (!o || typeof o !== "object") continue;
      if (tr.name === "write_file" && o.path) {
        lines.push(`✓ write ${String(o.path)}`);
      } else if (tr.name === "edit_file" && o.path) {
        lines.push(`✓ edit ${String(o.path)}${o.replacements != null ? ` (${o.replacements})` : ""}`);
      } else if (tr.name === "delete_file" && o.path) {
        lines.push(`✓ delete ${String(o.path)}`);
      } else if (tr.name === "run_terminal") {
        const cmd = typeof o.command === "string" ? o.command.slice(0, 80) : "cmd";
        lines.push(`✓ terminal exit ${o.exitCode ?? "?"}: ${cmd}`);
      } else if (tr.name === "read_file" && o.path) {
        lines.push(`· read ${String(o.path)}`);
      } else if (tr.name === "search_files" || tr.name === "glob_files") {
        const count = Array.isArray(o.matches)
          ? o.matches.length
          : Array.isArray(o.files)
            ? o.files.length
            : undefined;
        lines.push(`✓ ${tr.name}${count != null ? ` (${count})` : ""}`);
      }
    }
  }
  return lines.length ? lines.join("\n") : "(no tool calls)";
}

export function appendProgressLog(log: string[], loop: number, model: string, result: {
  finalAnswer: string;
  steps: StepRecord[];
}): void {
  const tools = summarizeLoopSteps(result.steps);
  const block = [
    `### Loop ${loop} · ${model}`,
    result.finalAnswer.slice(0, 2500),
    tools !== "(no tool calls)" ? `\nTools:\n${tools}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  log.push(block);
}

export function formatProgressLog(log: string[]): string {
  let text = log.join("\n\n");
  if (text.length > MAX_PROGRESS_CHARS) {
    text = "…(earlier loops truncated)…\n\n" + text.slice(-MAX_PROGRESS_CHARS);
  }
  return text;
}

export function appendVerifyFailureLog(
  log: string[],
  loop: number,
  failedGate: string | undefined,
  verifyLog: string
): void {
  log.push(
    [
      `### Loop ${loop} · VERIFY FAIL · ${failedGate ?? "unknown"}`,
      verifyLog.slice(0, 3500),
    ].join("\n")
  );
}

export function appendCheckpointFeedbackLog(
  log: string[],
  loop: number,
  feedback: string
): void {
  log.push(`### Loop ${loop} · USER FEEDBACK\n${feedback.slice(0, 2000)}`);
}

export async function persistProgressArtifact(
  workspaceRoot: string | undefined,
  task: string,
  progressLog: string[]
): Promise<string | undefined> {
  if (!workspaceRoot || !progressLog.length) return undefined;
  const rel = LONG_RUN_PROGRESS_FILE;
  const abs = join(workspaceRoot, rel);
  const body = [
    "# BeanAlis long-run progress",
    "",
    `Updated: ${new Date().toISOString()}`,
    "",
    "## Task",
    task.slice(0, 4000),
    "",
    "## Progress",
    formatProgressLog(progressLog),
  ].join("\n");
  await mkdir(join(workspaceRoot, ".beanalis"), { recursive: true });
  await writeFile(abs, body, "utf-8");
  return rel;
}

export function buildContinuePrompt(
  task: string,
  progressLog: string[],
  loop: number,
  progressFile?: string
): string {
  const progress = formatProgressLog(progressLog);
  const fileHint = progressFile
    ? `\n(Full progress written to \`${progressFile}\`; use read_file to view)`
    : "";
  return `${task}

--- Loop ${loop} continue (long run · cross-loop memory) ---
[Completed progress — do not repeat finished work]
${progress}${fileHint}

Continue unfinished work from above: use tools directly; do not ask the user.`;
}

/** Carry recent loop turns as agent history (user/assistant only). */
export function appendLoopHistory(
  history: Message[],
  loop: number,
  result: { finalAnswer: string; steps: StepRecord[] },
  extraUserNote?: string
): Message[] {
  const tools = summarizeLoopSteps(result.steps);
  const assistantBody = [
    result.finalAnswer.slice(0, MAX_ASSISTANT_CHARS),
    tools !== "(no tool calls)" ? `\n[loop ${loop} tools]\n${tools}` : "",
  ].join("");

  const next: Message[] = [
    ...history,
    {
      role: "user",
      content: extraUserNote ?? `[Loop ${loop} done] Continue the same task; see progress above.`,
    },
    { role: "assistant", content: assistantBody },
  ];
  return next.slice(-MAX_HISTORY_MESSAGES);
}

export function appendVerifyFailureHistory(
  history: Message[],
  loop: number,
  failedGate: string | undefined,
  verifyLog: string
): Message[] {
  const next: Message[] = [
    ...history,
    {
      role: "user",
      content: `[Loop ${loop} verify FAIL: ${failedGate ?? "unknown"}]\n${verifyLog.slice(0, 2000)}`,
    },
  ];
  return next.slice(-MAX_HISTORY_MESSAGES);
}
