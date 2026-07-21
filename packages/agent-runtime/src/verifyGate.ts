import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface VerifyCommand {
  name: string;
  command: string;
  /** Working directory relative to workspace root. */
  cwd?: string;
  timeoutMs?: number;
}

export interface VerifyStepResult {
  name: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface VerifyGateResult {
  passed: boolean;
  failedGate?: string;
  log: string;
  results: VerifyStepResult[];
}

export type CommandExecutor = (
  gate: VerifyCommand
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function resolvePackageRunner(workspaceRoot: string): Promise<"pnpm" | "yarn" | "npm"> {
  if (await fileExists(join(workspaceRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (await fileExists(join(workspaceRoot, "yarn.lock"))) return "yarn";
  return "npm";
}

function scriptCommand(runner: "pnpm" | "yarn" | "npm", script: string): string {
  if (runner === "pnpm") return `pnpm run ${script}`;
  if (runner === "yarn") return `yarn ${script}`;
  return `npm run ${script}`;
}

async function detectGatesInDir(
  workspaceRoot: string,
  relDir: string
): Promise<VerifyCommand[]> {
  const absDir = relDir === "." ? workspaceRoot : join(workspaceRoot, relDir);
  const gates: VerifyCommand[] = [];
  const cwd = relDir === "." ? undefined : relDir;

  if (await fileExists(join(absDir, "package.json"))) {
    try {
      const raw = await readFile(join(absDir, "package.json"), "utf-8");
      const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
      const scripts = pkg.scripts ?? {};
      const runner = await resolvePackageRunner(absDir);
      if (scripts.lint) gates.push({ name: "lint", command: scriptCommand(runner, "lint"), cwd });
      if (scripts.analyze) {
        gates.push({ name: "analyze", command: scriptCommand(runner, "analyze"), cwd });
      }
      if (scripts.test) gates.push({ name: "test", command: scriptCommand(runner, "test"), cwd });
      else if (scripts.build) gates.push({ name: "build", command: scriptCommand(runner, "build"), cwd });
    } catch {
      /* ignore malformed package.json */
    }
  }

  if (await fileExists(join(absDir, "pubspec.yaml"))) {
    gates.push({ name: "analyze", command: "flutter analyze", cwd, timeoutMs: 180_000 });
    gates.push({ name: "test", command: "flutter test", cwd, timeoutMs: 180_000 });
  }

  return gates;
}

/** Detect lint/test/build commands for the workspace (supports nested Flutter/Node projects). */
export async function detectVerifyGates(workspaceRoot: string): Promise<VerifyCommand[]> {
  const rootGates = await detectGatesInDir(workspaceRoot, ".");
  if (rootGates.length) return rootGates;

  try {
    const entries = await readdir(workspaceRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "build") {
        continue;
      }
      const subGates = await detectGatesInDir(workspaceRoot, entry.name);
      if (subGates.length) return subGates;
    }
  } catch {
    /* ignore unreadable workspace */
  }

  return [];
}

function formatVerifyLog(results: VerifyStepResult[]): string {
  return results
    .map((r) => {
      const out = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
      return `[${r.name}] exit=${r.exitCode}\n${out}`.trim();
    })
    .join("\n\n");
}

export async function runVerifyGate(
  gates: VerifyCommand[],
  exec: CommandExecutor
): Promise<VerifyGateResult> {
  const results: VerifyStepResult[] = [];

  for (const gate of gates) {
    const r = await exec(gate);
    results.push({ name: gate.name, ...r });
    if (r.exitCode !== 0) {
      return {
        passed: false,
        failedGate: gate.name,
        log: formatVerifyLog(results),
        results,
      };
    }
  }

  return {
    passed: true,
    log: formatVerifyLog(results),
    results,
  };
}

export function buildVerifyFixPrompt(
  task: string,
  verify: VerifyGateResult,
  loop: number
): string {
  return `${task}

--- Verify Gate failed (loop ${loop}) ---
Failed check: ${verify.failedGate ?? "unknown"}
Log:
${verify.log.slice(0, 6000)}

Fix the errors above and re-verify; do not ask the user.`;
}
