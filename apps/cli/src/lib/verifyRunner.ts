import {
  detectVerifyGates,
  resolveWorkspacePath,
  runVerifyGate,
  type CommandExecutor,
  type VerifyCommand,
  type VerifyGateResult,
} from "@beanalis/agent-runtime";

export interface VerifyRunner {
  gates: VerifyCommand[];
  exec: CommandExecutor;
  run: () => Promise<VerifyGateResult>;
}

export async function createVerifyRunner(workspaceRoot: string): Promise<VerifyRunner> {
  const gates = await detectVerifyGates(workspaceRoot);
  const exec: CommandExecutor = async (gate) => execShellCommand(workspaceRoot, gate);

  return {
    gates,
    exec,
    run: () => runVerifyGate(gates, exec),
  };
}

async function execShellCommand(
  workspaceRoot: string,
  gate: VerifyCommand
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const cwdPath = resolveWorkspacePath(gate.cwd ?? ".", workspaceRoot);
  const timeoutMs = gate.timeoutMs ?? 120_000;
  const { spawn } = await import("node:child_process");
  const shell = process.env.SHELL || "/bin/bash";

  return new Promise((resolve) => {
    const child = spawn(shell, ["-lc", gate.command], {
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
        stdout: stdout.slice(-8000),
        stderr: stderr.slice(-8000),
      });
    });

    child.on("error", (err) => {
      finish({ exitCode: 1, stdout: "", stderr: err.message });
    });

    setTimeout(() => {
      child.kill("SIGTERM");
      finish({
        exitCode: 124,
        stdout: stdout.slice(-8000),
        stderr: `${stderr}\n[timeout ${Math.round(timeoutMs / 1000)}s]`.slice(-8000),
      });
    }, timeoutMs);
  });
}
