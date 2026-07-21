import { realpath } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { relative, resolve, sep } from "node:path";
import { assessShellCommand } from "./shellSafety.js";

const execFileAsync = promisify(execFile);

export type TerminalSandboxMode = "strict" | "normal" | "off" | "docker";

const NORMAL_EXTRA: Array<{ re: RegExp; reason: string }> = [
  { re: /\bsudo\b/i, reason: "sudo is disabled in sandbox" },
  { re: /\bsu\s+-/i, reason: "su is disabled in sandbox" },
  { re: /\b(curl|wget)\s+[^\n|]*\|\s*(ba)?sh\b/i, reason: "pipe remote script to shell" },
  { re: /\b(bash|sh|zsh)\s+<\(\s*(curl|wget)\b/i, reason: "process substitution from remote" },
  {
    re: /\brm\s+(-[a-zA-Z]*r[a-zA-Z]*\s+)?(~|\$HOME|\$\{HOME\})/,
    reason: "recursive delete of home directory",
  },
  { re: /\bchmod\s+-R\s+777\s+/i, reason: "world-writable chmod" },
  { re: />\s*\/dev\/sd[a-z]/i, reason: "raw block device write" },
  { re: /\bgit\s+push\b[^\n]*--force/i, reason: "force push blocked in sandbox" },
  { re: /\bgit\s+push\b[^\n]*-f\b/i, reason: "force push blocked in sandbox" },
];

const STRICT_EXTRA: Array<{ re: RegExp; reason: string }> = [
  ...NORMAL_EXTRA,
  { re: /\b(curl|wget|ssh|scp|rsync|nc|netcat)\b/i, reason: "network commands disabled in strict sandbox" },
  { re: /\bnpm\s+publish\b/i, reason: "npm publish disabled in strict sandbox" },
  { re: /\bpnpm\s+publish\b/i, reason: "pnpm publish disabled in strict sandbox" },
  { re: /\bdocker\s+(run|push|rmi)\b/i, reason: "docker mutations disabled in strict sandbox" },
  { re: /\bgit\s+push\b/i, reason: "git push disabled in strict sandbox" },
];

const SANDBOX_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "CI",
  "NODE_ENV",
  "NODE_OPTIONS",
  "PNPM_HOME",
  "NVM_DIR",
  "VIRTUAL_ENV",
  "PYTHONPATH",
  "GOPATH",
  "RUSTUP_HOME",
  "CARGO_HOME",
  "FORCE_COLOR",
  "NO_COLOR",
]);

export function resolveTerminalSandboxMode(
  explicit?: TerminalSandboxMode | string
): TerminalSandboxMode {
  const env = (process.env.BEANALIS_TERMINAL_SANDBOX ?? "normal").toLowerCase();
  if (explicit === "strict" || explicit === "normal" || explicit === "off" || explicit === "docker") {
    return explicit;
  }
  if (env === "strict" || env === "normal" || env === "off" || env === "docker") return env;
  return "normal";
}

export function assessSandboxedShellCommand(
  command: string,
  mode: TerminalSandboxMode
): { blocked: boolean; reason?: string } {
  if (mode === "off") {
    return assessShellCommand(command);
  }

  // Docker wraps execution in container; assess with normal policy on inner command.
  const assessMode = mode === "docker" ? "normal" : mode;

  const base = assessShellCommand(command);
  if (base.blocked) return base;

  const extras = assessMode === "strict" ? STRICT_EXTRA : NORMAL_EXTRA;
  const cmd = command.trim();
  for (const { re, reason } of extras) {
    if (re.test(cmd)) {
      return { blocked: true, reason: `Command blocked by terminal sandbox (${reason})` };
    }
  }
  return { blocked: false };
}

export function sandboxedShellCommandMessage(
  command: string,
  mode: TerminalSandboxMode
): string | null {
  const a = assessSandboxedShellCommand(command, mode);
  return a.blocked ? (a.reason ?? "Command blocked by terminal sandbox") : null;
}

/** Ensure resolved cwd stays inside workspace (symlink-safe). */
export async function assertSandboxCwd(
  cwd: string,
  workspaceRoot: string
): Promise<void> {
  const realCwd = await realpath(cwd);
  const realRoot = await realpath(workspaceRoot);
  if (realCwd !== realRoot && !realCwd.startsWith(realRoot + sep)) {
    throw new Error(`Sandbox: cwd escapes workspace (${relative(workspaceRoot, cwd) || "."})`);
  }
}

export function buildSandboxEnv(
  base: NodeJS.ProcessEnv = process.env,
  mode: TerminalSandboxMode = "normal"
): NodeJS.ProcessEnv {
  if (mode === "off") {
    return {
      ...base,
      CI: base.CI ?? "1",
      FORCE_COLOR: "0",
    };
  }

  const env: NodeJS.ProcessEnv = {};
  for (const key of SANDBOX_ENV_KEYS) {
    if (base[key] !== undefined) env[key] = base[key];
  }
  env.CI = base.CI ?? "1";
  env.FORCE_COLOR = "0";
  env.BEANALIS_SANDBOX = mode;

  if (mode === "strict") {
    const pathParts = (env.PATH ?? "/usr/bin:/bin").split(":");
    env.PATH = pathParts.filter((p) => !/\/\.(npm|cargo|local)\//.test(p)).join(":") || "/usr/bin:/bin";
  }

  return env;
}

export function workspaceMarkerPath(workspaceRoot: string): string {
  return resolve(workspaceRoot, ".beanalis", "sandbox.marker");
}

export async function dockerSandboxAvailable(): Promise<boolean> {
  try {
    await execFileAsync("docker", ["info"], { timeout: 8000 });
    return true;
  } catch {
    return false;
  }
}

/** Build `docker run … bash -lc <command>` argv (workspace bind-mount). */
export function buildDockerRunArgs(
  workspaceRoot: string,
  relCwd: string,
  command: string
): string[] {
  const absRoot = resolve(workspaceRoot);
  const workdir =
    relCwd === "." || !relCwd
      ? "/workspace"
      : `/workspace/${relCwd.replace(/\\/g, "/")}`;
  const image =
    process.env.BEANALIS_DOCKER_SANDBOX_IMAGE ?? "node:22-bookworm-slim";
  const network = process.env.BEANALIS_DOCKER_NETWORK ?? "none";
  return [
    "run",
    "--rm",
    "-i",
    "--network",
    network,
    "-v",
    `${absRoot}:/workspace:rw`,
    "-w",
    workdir,
    "-e",
    "CI=1",
    "-e",
    "FORCE_COLOR=0",
    image,
    "bash",
    "-lc",
    command,
  ];
}

export async function execInDockerSandbox(
  workspaceRoot: string,
  relCwd: string,
  command: string,
  timeoutMs: number
): Promise<{ stdout: string; stderr: string; exitCode: number; timedOut?: boolean }> {
  const args = buildDockerRunArgs(workspaceRoot, relCwd, command);
  try {
    const { stdout, stderr } = await execFileAsync("docker", args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env: process.env,
    });
    return { stdout: String(stdout), stderr: String(stderr), exitCode: 0 };
  } catch (err) {
    const e = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      message?: string;
      killed?: boolean;
    };
    return {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? e.message ?? "docker run failed"),
      exitCode: typeof e.code === "number" ? e.code : 1,
      timedOut: !!e.killed,
    };
  }
}
