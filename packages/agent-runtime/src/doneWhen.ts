import { access } from "node:fs/promises";
import { spawn } from "node:child_process";
import { basename, join } from "node:path";
import type { StepRecord } from "@beanalis/shared-types";
import { resolveWorkspacePath } from "./workspacePath.js";
import type { CommandExecutor } from "./verifyGate.js";
import type { DoneWhenJudge } from "./doneWhenJudge.js";

export type DoneWhenClause =
  | { kind: "file"; path: string }
  | { kind: "cmd"; command: string; cwd?: string; timeoutMs?: number }
  | { kind: "output"; pattern: RegExp; label: string }
  | { kind: "text"; description: string };

/** objective = file/cmd/output; semantic = plain text + LLM judge; auto = infer from task. */
export type DoneWhenMode = "objective" | "semantic" | "auto";

export interface DoneWhenSpec {
  raw: string;
  clauses: DoneWhenClause[];
  mode: DoneWhenMode;
}

export interface DoneWhenCheck {
  label: string;
  met: boolean;
  detail?: string;
  required: boolean;
}

export interface DoneWhenResult {
  met: boolean;
  checks: DoneWhenCheck[];
}

const FLUTTER_APK_ALIASES: Record<string, string> = {
  "flutter-apk": "cmd:flutter build apk --release && file:build/app/outputs/flutter-apk/app-release.apk",
  "flutter-apk:release":
    "cmd:flutter build apk --release && file:build/app/outputs/flutter-apk/app-release.apk",
  "flutter-apk:debug":
    "cmd:flutter build apk --debug && file:build/app/outputs/flutter-apk/app-debug.apk",
};

const AUTO_ALIASES = new Set(["auto", "infer"]);

const OBJECTIVE_MARKER_RE = /\b(file:|cmd:|output:|flutter-apk(?::\w+)?)/i;

const CLAUSE_SPLIT_RE =
  /\s+&&\s+(?=(?:file:|cmd:|output:|flutter-apk(?::\w+)?)\b)/i;

function hasObjectiveClauses(clauses: DoneWhenClause[]): boolean {
  return clauses.some((c) => c.kind !== "text");
}

/** Expand built-in aliases (e.g. flutter-apk:release) before parsing. */
export function expandDoneWhenAliases(raw: string): string {
  const trimmed = raw.trim();
  if (AUTO_ALIASES.has(trimmed.toLowerCase())) return "auto";
  const alias = FLUTTER_APK_ALIASES[trimmed.toLowerCase()];
  if (alias) return alias;
  return trimmed;
}

function parsePlainTextDoneWhen(raw: string): DoneWhenSpec {
  const parts = raw.split(/\s+&&\s+/).map((s) => s.trim()).filter(Boolean);
  const clauses: DoneWhenClause[] = parts.map((p) => ({
    kind: "text",
    description: p,
  }));
  return { raw, clauses, mode: "semantic" };
}

/** Parse `--done-when` / BEANALIS_DONE_WHEN expression. */
export function parseDoneWhen(raw: string): DoneWhenSpec | undefined {
  const expanded = expandDoneWhenAliases(raw);
  if (!expanded) return undefined;

  if (expanded === "auto") {
    return { raw: "auto", clauses: [], mode: "auto" };
  }

  // Plain language — no file:/cmd:/ prefixes → semantic (LLM judge at exit)
  if (!OBJECTIVE_MARKER_RE.test(expanded)) {
    return parsePlainTextDoneWhen(expanded);
  }

  const segments = expanded.split(CLAUSE_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
  const clauses: DoneWhenClause[] = [];

  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower.startsWith("file:")) {
      clauses.push({ kind: "file", path: seg.slice(5).trim() });
      continue;
    }
    if (lower.startsWith("cmd:")) {
      clauses.push({
        kind: "cmd",
        command: seg.slice(4).trim(),
        timeoutMs: 600_000,
      });
      continue;
    }
    if (lower.startsWith("output:")) {
      const pattern = seg.slice(7).trim();
      try {
        clauses.push({
          kind: "output",
          pattern: new RegExp(pattern, "i"),
          label: `output ~ /${pattern}/`,
        });
      } catch {
        clauses.push({ kind: "text", description: seg });
      }
      continue;
    }
    if (FLUTTER_APK_ALIASES[lower]) {
      const nested = parseDoneWhen(FLUTTER_APK_ALIASES[lower]);
      if (nested) clauses.push(...nested.clauses);
      continue;
    }
    clauses.push({ kind: "text", description: seg });
  }

  if (!clauses.length) return undefined;
  const mode: DoneWhenMode = hasObjectiveClauses(clauses) ? "objective" : "semantic";
  return { raw: expanded, clauses, mode };
}

export function resolveDoneWhen(
  explicit?: string | DoneWhenSpec | null
): DoneWhenSpec | undefined {
  if (!explicit) {
    const env = process.env.BEANALIS_DONE_WHEN?.trim();
    return env ? parseDoneWhen(env) : undefined;
  }
  if (typeof explicit === "string") return parseDoneWhen(explicit);
  return explicit;
}

async function pathExists(absPath: string): Promise<boolean> {
  try {
    await access(absPath);
    return true;
  } catch {
    return false;
  }
}

/** Infer completion criteria from task text + workspace (no user syntax). */
export async function inferDoneWhenAuto(
  task: string,
  workspaceRoot: string
): Promise<DoneWhenSpec> {
  const clauses: DoneWhenClause[] = [];
  const t = task.trim();

  const hasPubspec = await pathExists(join(workspaceRoot, "pubspec.yaml"));
  const hasCargo = await pathExists(join(workspaceRoot, "Cargo.toml"));
  const hasPackageJson = await pathExists(join(workspaceRoot, "package.json"));

  const wantsApk = /apk|android|build.?apk|package.?apk/i.test(t);
  const wantsPaper = /manuscript|paper|thesis/i.test(t);
  const wantsTest = /test|unit.?test|tests?/i.test(t);

  if (hasPubspec && wantsApk) {
    clauses.push({
      kind: "text",
      description:
        "Flutter Android APK built successfully (must run flutter build apk with artifact present, not code-only changes)",
    });
  } else if (hasPubspec) {
    clauses.push({
      kind: "text",
      description: "Flutter task goals met and flutter test/analyze pass with no blocking failures",
    });
  }

  if (wantsPaper) {
    clauses.push({
      kind: "text",
      description: "Paper deliverables complete (manuscript.md plus benchmark/verification passing)",
    });
  }

  if (hasCargo && (wantsTest || /rust|cargo|benchmark/i.test(t))) {
    clauses.push({
      kind: "text",
      description: "Rust code compiles, cargo test passes, deliverables complete",
    });
  }

  if (hasPackageJson && wantsTest) {
    clauses.push({
      kind: "text",
      description: "Project tests pass and the user-described feature/fix is implemented",
    });
  }

  if (!clauses.length) {
    clauses.push({
      kind: "text",
      description: `User task fully and deliverably complete. Task: ${t.slice(0, 800)}`,
    });
  }

  return {
    raw: `auto (${clauses.map((c) => (c.kind === "text" ? c.description : "")).join("; ").slice(0, 200)})`,
    clauses,
    mode: "semantic",
  };
}

export function buildDoneWhenSystemSuffix(spec: DoneWhenSpec): string {
  if (spec.mode === "auto") {
    return `[Completion criteria — auto-inferred]
The system infers when to stop from your task and project type; deliver fully before summarizing — do not stop early.`;
  }

  const objective = spec.clauses
    .filter((c) => c.kind !== "text")
    .map((c) => {
      if (c.kind === "file") return `- File must exist: ${c.path}`;
      if (c.kind === "cmd") return `- Command must succeed (exit 0): ${c.command}`;
      if (c.kind === "output") return `- Terminal output must match: ${c.label}`;
      return "";
    })
    .filter(Boolean);

  const narrative = spec.clauses
    .filter((c): c is Extract<DoneWhenClause, { kind: "text" }> => c.kind === "text")
    .map((c) => c.description);

  if (spec.mode === "semantic" && !objective.length) {
    return `[Completion criteria — user description]
${narrative.map((t) => `- ${t}`).join("\n")}

All criteria must be **objectively met** (build/test/file evidence) before stopping; verbal claims alone are not enough.`;
  }

  const lines = [
    "[User-defined completion criteria — all must be satisfied before stopping]",
    ...objective,
    ...narrative.map((t) => `- ${t}`),
    "Do not claim the task is done until all criteria above are met; keep using tools to deliver and verify missing artifacts.",
  ];
  return lines.join("\n");
}

export function buildDoneWhenContinuePrompt(
  spec: DoneWhenSpec,
  result: DoneWhenResult
): string {
  const pending = result.checks.filter((c) => c.required && !c.met);
  const list = pending
    .map((c) => `- ${c.label}${c.detail ? ` (${c.detail})` : ""}`)
    .join("\n");
  const header =
    spec.mode === "semantic"
      ? "Natural-language completion criteria not yet met"
      : "User-specified --done-when not fully satisfied yet";
  return `[System auto-continue — ${header}]
${list || spec.raw}

Immediately:
1. Do not repeat long summaries of completed steps
2. Use tools to produce missing deliverables (build / write files / run verification)
3. Continue until all criteria above are met, then give a final summary
Do not ask "should I continue?".`;
}

export const DONE_WHEN_CONTINUE_PROMPT = buildDoneWhenContinuePrompt(
  { raw: "(configured)", clauses: [{ kind: "text", description: "see --done-when" }], mode: "semantic" },
  { met: false, checks: [{ label: "completion criteria", met: false, required: true }] }
);

async function findGlobFile(
  workspaceRoot: string,
  pattern: string
): Promise<string | null> {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized.includes("*")) {
    const abs = resolveWorkspacePath(normalized, workspaceRoot);
    return (await pathExists(abs)) ? normalized : null;
  }

  const namePattern = normalized.includes("/")
    ? normalized.slice(normalized.lastIndexOf("/") + 1)
    : normalized;

  const nameRe = globToRegExp(namePattern);
  const maxDepth = 12;

  async function walk(relDir: string, depth: number): Promise<string | null> {
    if (depth > maxDepth) return null;
    const absDir = relDir === "." ? workspaceRoot : join(workspaceRoot, relDir);
    let entries: string[];
    try {
      const { readdir } = await import("node:fs/promises");
      entries = await readdir(absDir);
    } catch {
      return null;
    }
    for (const name of entries) {
      if (name.startsWith(".") && name !== ".") continue;
      const rel = relDir === "." ? name : `${relDir}/${name}`;
      const relNorm = rel.replace(/\\/g, "/");
      const abs = join(workspaceRoot, relNorm);
      let isDir = false;
      try {
        const { stat } = await import("node:fs/promises");
        isDir = (await stat(abs)).isDirectory();
      } catch {
        continue;
      }
      if (!isDir && nameRe.test(basename(relNorm))) {
        return relNorm;
      }
      if (isDir) {
        const found = await walk(relNorm, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  return walk(".", 0);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

function terminalText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const o = output as { stdout?: string; stderr?: string };
    return `${o.stdout ?? ""}\n${o.stderr ?? ""}`;
  }
  return "";
}

function recentTerminalOutput(steps: StepRecord[] | undefined): string {
  if (!steps?.length) return "";
  const chunks: string[] = [];
  for (const s of steps.slice(-15)) {
    for (const t of s.toolResults) {
      if (t.name !== "run_terminal" || t.error) continue;
      chunks.push(terminalText(t.output));
    }
  }
  return chunks.join("\n");
}

export async function execDoneWhenCommand(
  workspaceRoot: string,
  command: string,
  cwd?: string,
  timeoutMs = 600_000
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cwdPath = resolveWorkspacePath(cwd ?? ".", workspaceRoot);
  const shell = process.env.SHELL || "/bin/bash";

  return new Promise((resolve) => {
    const child = spawn(shell, ["-lc", command], {
      cwd: cwdPath,
      env: { ...process.env, CI: process.env.CI ?? "1", FORCE_COLOR: "0" },
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result: { exitCode: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      finish({
        exitCode: code ?? 1,
        stdout: stdout.slice(-12_000),
        stderr: stderr.slice(-12_000),
      });
    });
    child.on("error", (err) => {
      finish({ exitCode: 1, stdout: "", stderr: err.message });
    });

    setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        exitCode: 124,
        stdout: stdout.slice(-12_000),
        stderr: `${stderr}\n[timeout ${Math.round(timeoutMs / 1000)}s]`.slice(-12_000),
      });
    }, timeoutMs);
  });
}

async function checkFileClause(
  workspaceRoot: string,
  path: string
): Promise<DoneWhenCheck> {
  const found = await findGlobFile(workspaceRoot, path);
  return {
    label: `file:${path}`,
    met: !!found,
    detail: found ? found : "not found",
    required: true,
  };
}

async function checkCmdClause(
  workspaceRoot: string,
  clause: Extract<DoneWhenClause, { kind: "cmd" }>,
  exec?: CommandExecutor
): Promise<DoneWhenCheck> {
  const run =
    exec ??
    (async (gate) =>
      execDoneWhenCommand(workspaceRoot, gate.command, gate.cwd, gate.timeoutMs));

  const result = await run({
    name: "done-when",
    command: clause.command,
    cwd: clause.cwd,
    timeoutMs: clause.timeoutMs,
  });
  const met = result.exitCode === 0;
  const detail = met
    ? "exit 0"
    : `exit ${result.exitCode}${result.stderr ? `: ${result.stderr.slice(0, 120)}` : ""}`;
  return {
    label: `cmd:${clause.command}`,
    met,
    detail,
    required: true,
  };
}

function checkOutputClause(
  steps: StepRecord[] | undefined,
  clause: Extract<DoneWhenClause, { kind: "output" }>
): DoneWhenCheck {
  const blob = recentTerminalOutput(steps);
  const met = clause.pattern.test(blob);
  return {
    label: clause.label,
    met,
    detail: met ? "matched" : "no recent terminal match",
    required: true,
  };
}

async function checkTextClause(
  clause: Extract<DoneWhenClause, { kind: "text" }>,
  ctx: {
    finalAnswer?: string;
    task?: string;
    steps?: StepRecord[];
    judge?: DoneWhenJudge;
  },
  enforceSemantic: boolean
): Promise<DoneWhenCheck> {
  if (!enforceSemantic) {
    return {
      label: clause.description,
      met: true,
      detail: "prompt-only",
      required: false,
    };
  }
  if (!ctx.judge || !ctx.finalAnswer?.trim()) {
    return {
      label: clause.description,
      met: false,
      detail: "Waiting for Agent summary before review",
      required: true,
    };
  }
  const verdict = await ctx.judge({
    criteria: clause.description,
    task: ctx.task,
    finalAnswer: ctx.finalAnswer,
    steps: ctx.steps ?? [],
  });
  return {
    label: clause.description,
    met: verdict.met,
    detail: verdict.reason,
    required: true,
  };
}

/** Evaluate completion: objective checks + semantic LLM judge for plain text. */
export async function evaluateDoneWhen(
  spec: DoneWhenSpec,
  ctx: {
    workspaceRoot: string;
    steps?: StepRecord[];
    exec?: CommandExecutor;
    finalAnswer?: string;
    task?: string;
    judge?: DoneWhenJudge;
  }
): Promise<DoneWhenResult> {
  const checks: DoneWhenCheck[] = [];

  for (const clause of spec.clauses) {
    if (clause.kind === "text") {
      checks.push(
        await checkTextClause(clause, ctx, spec.mode === "semantic")
      );
      continue;
    }
    if (clause.kind === "file") {
      checks.push(await checkFileClause(ctx.workspaceRoot, clause.path));
      continue;
    }
    if (clause.kind === "cmd") {
      checks.push(await checkCmdClause(ctx.workspaceRoot, clause, ctx.exec));
      continue;
    }
    if (clause.kind === "output") {
      checks.push(checkOutputClause(ctx.steps, clause));
    }
  }

  const required = checks.filter((c) => c.required);
  const met = required.length === 0 || required.every((c) => c.met);
  return { met, checks };
}

/** Resolve auto mode + attach judge context at run start. */
export async function resolveDoneWhenForRun(
  spec: DoneWhenSpec | undefined,
  task: string,
  workspaceRoot: string
): Promise<DoneWhenSpec | undefined> {
  if (!spec) return undefined;
  if (spec.mode !== "auto") return spec;
  return inferDoneWhenAuto(task, workspaceRoot);
}
