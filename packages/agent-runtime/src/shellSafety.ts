/**
 * Shared shell command safety gate for CLI terminal tools.
 * Blocks obviously catastrophic patterns; normal build/test/git commands pass through.
 */

const BLOCKED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?\/\s*$/,
    reason: "recursive delete of filesystem root",
  },
  { re: /\bmkfs\b/i, reason: "filesystem format" },
  { re: /\bdd\s+if=.*of=\/dev\//i, reason: "raw disk write" },
  { re: /\bchmod\s+-R\s+777\s+\//, reason: "chmod on root" },
  { re: /\b:\(\)\s*\{\s*:\|:&\s*\}\;\:/, reason: "fork bomb" },
];

export function assessShellCommand(command: string): {
  blocked: boolean;
  reason?: string;
} {
  const cmd = command.trim();
  if (!cmd) {
    return { blocked: true, reason: "Empty command" };
  }
  for (const { re, reason } of BLOCKED_PATTERNS) {
    if (re.test(cmd)) {
      return { blocked: true, reason: `Command blocked by safety policy (${reason})` };
    }
  }
  return { blocked: false };
}

export function blockedShellCommandMessage(command: string): string | null {
  const a = assessShellCommand(command);
  return a.blocked ? (a.reason ?? "Command blocked by safety policy") : null;
}
