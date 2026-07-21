import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createCliContext, runAgentTask } from "../lib/client.js";
import { resolvePermissionMode } from "../lib/env.js";
import { ui } from "../lib/ui.js";

const execFileAsync = promisify(execFile);

async function runGit(
  workspaceRoot: string,
  args: string[]
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: workspaceRoot,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 120_000,
    });
    return { stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? ""),
      code: typeof e.code === "number" ? e.code : 1,
    };
  }
}

export async function cmdGit(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const sub = args[0] ?? "status";
  const rest = args.slice(1);

  if (sub === "status" || sub === "st") {
    const r = await runGit(workspaceRoot, ["status", "--short", ...rest]);
    process.stdout.write(r.stdout || r.stderr);
    if (r.code !== 0) process.exitCode = r.code;
    return;
  }

  if (sub === "diff") {
    const r = await runGit(workspaceRoot, ["diff", ...rest]);
    process.stdout.write(r.stdout || r.stderr);
    if (r.code !== 0) process.exitCode = r.code;
    return;
  }

  if (sub === "log") {
    const r = await runGit(workspaceRoot, ["log", "--oneline", "-15", ...rest]);
    process.stdout.write(r.stdout || r.stderr);
    if (r.code !== 0) process.exitCode = r.code;
    return;
  }

  if (sub === "commit") {
    await cmdGitCommit(workspaceRoot, rest, flags);
    return;
  }

  if (sub === "ai-commit" || sub === "aic") {
    await cmdGitCommit(workspaceRoot, ["--ai", ...rest], { ...flags, ai: true });
    return;
  }

  ui.error(`Unknown git subcommand: ${sub}`);
  console.log(`Usage:
  beanalis git status
  beanalis git diff [--staged]
  beanalis git log
  beanalis git commit -m "message"
  beanalis git ai-commit          # generate message from staged diff (agent)
  beanalis git ai-commit --yes    # skip confirm`);
  process.exitCode = 1;
}

async function cmdGitCommit(
  workspaceRoot: string,
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const useAi = flags.ai === true || args.includes("--ai");
  const autoYes = flags.yes === true || flags.y === true || args.includes("--yes");

  let message = "";
  if (typeof flags.m === "string") message = flags.m;
  else if (typeof flags.message === "string") message = flags.message;
  else {
    const mi = args.indexOf("-m");
    if (mi >= 0 && args[mi + 1]) message = args[mi + 1];
  }

  if (!message && !useAi) {
    ui.error('Provide -m "message" or use ai-commit / --ai');
    process.exitCode = 1;
    return;
  }

  if (useAi) {
    const staged = await runGit(workspaceRoot, ["diff", "--cached"]);
    if (!staged.stdout.trim()) {
      ui.error("No staged changes. Run: git add …");
      process.exitCode = 1;
      return;
    }

    const ctx = await createCliContext(workspaceRoot, {
      ...flags,
      profile: "ask",
      "no-subagents": true,
    });
    ui.info("Generating commit message from staged diff…");
    const result = await runAgentTask(ctx, {
      prompt: `Write a Conventional Commits subject line from the **staged** git diff below (one line only, ≤72 chars, English). Output only that line — no explanation or code block.

\`\`\`diff
${staged.stdout.slice(0, 12_000)}
\`\`\``,
      profile: "ask",
      workspaceRoot,
      saveSession: false,
      quiet: flags.quiet === true,
      json: flags.json === true,
    });
    message = result.finalAnswer.trim().split("\n")[0]?.replace(/^["']|["']$/g, "") ?? "";
    if (!message) {
      ui.error("Agent did not produce a commit message");
      process.exitCode = 1;
      return;
    }
    console.log(ui.bold("Proposed commit:") + ` ${message}`);
  }

  if (!autoYes && resolvePermissionMode(flags) === "ask") {
    const readline = await import("node:readline");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ok = await new Promise<boolean>((resolve) => {
      rl.question('Commit with this message? [y/N] ', (a) => {
        rl.close();
        resolve(/^y(es)?$/i.test(a.trim()));
      });
    });
    if (!ok) {
      ui.info("Commit cancelled");
      return;
    }
  }

  const r = await runGit(workspaceRoot, ["commit", "-m", message]);
  if (r.code === 0) {
    ui.ok(`Committed: ${message}`);
  } else {
    ui.error(r.stderr || r.stdout || "git commit failed");
    process.exitCode = r.code;
  }
}
