import { readFile, access } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { resolveModelStrategy, effectiveAutoRoute, type ModelStrategy } from "@beanalis/agent-runtime";

function devModuleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export const CLI_VERSION =
  process.env.BEANALIS_CLI_VERSION ?? process.env.npm_package_version ?? "0.0.1";

export type { ModelStrategy };
export { effectiveAutoRoute };

export function resolveModelStrategyFromFlags(
  flags: Record<string, string | boolean>
): ModelStrategy {
  if (flags["single-model"] === true) return "single";
  if (flags["multi-model"] === true) return "multi";
  if (typeof flags["model-strategy"] === "string") {
    return resolveModelStrategy({ explicit: flags["model-strategy"] });
  }
  return resolveModelStrategy({});
}

export async function loadDotEnv(startDir = process.cwd()): Promise<string | null> {
  const candidates = [
    join(startDir, ".env"),
    join(startDir, ".beanalis", ".env"),
    join(homedir(), ".beanalis", ".env"),
  ];
  if (process.env.BEANALIS_BUNDLED !== "1") {
    candidates.push(resolve(devModuleDir(), "../../../../.env"));
  }

  for (const path of candidates) {
    try {
      await access(path);
      const raw = await readFile(path, "utf-8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let value = trimmed.slice(eq + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = value;
        }
      }
      return path;
    } catch {
      // try next
    }
  }
  return null;
}

export function storeDir(): string {
  return process.env.BEANALIS_STORE_DIR ?? join(homedir(), ".beanalis", "sessions");
}

export function routingConfigPath(workspaceRoot: string): string {
  return (
    process.env.BEANALIS_ROUTING_CONFIG ??
    join(workspaceRoot, ".beanalis", "routing.config.yaml")
  );
}

export function beanalisHome(): string {
  return process.env.BEANALIS_HOME ?? join(homedir(), ".beanalis");
}

/** Ordered routing config fallbacks (installed bundle → monorepo dev). */
export function routingFallbackCandidates(): string[] {
  const candidates: string[] = [];
  if (process.env.BEANALIS_ROUTING_FALLBACK) {
    candidates.push(process.env.BEANALIS_ROUTING_FALLBACK);
  }
  candidates.push(join(beanalisHome(), "lib", "routing.config.yaml"));
  if (process.env.BEANALIS_BUNDLED !== "1") {
    candidates.push(resolve(devModuleDir(), "../../../../config/routing.config.yaml"));
  }
  return [...new Set(candidates)];
}

export function defaultRoutingFallback(): string {
  return routingFallbackCandidates()[0] ?? join(beanalisHome(), "lib", "routing.config.yaml");
}

export type PermissionMode = "auto" | "ask" | "readonly";

export type TerminalSandboxMode = "strict" | "normal" | "off" | "docker";

export function resolveTerminalSandboxFromFlags(
  flags: Record<string, string | boolean>
): TerminalSandboxMode {
  if (flags["no-sandbox"] === true) return "off";
  if (flags.sandbox === "strict" || flags.sandbox === "normal" || flags.sandbox === "off" || flags.sandbox === "docker") {
    return flags.sandbox;
  }
  if (flags.sandbox === true) return "normal";
  const env = (process.env.BEANALIS_TERMINAL_SANDBOX ?? "normal").toLowerCase();
  if (env === "strict" || env === "normal" || env === "off") return env;
  return "normal";
}

export function resolveSubagentsFromFlags(
  flags: Record<string, string | boolean>,
  profileName: string
): boolean {
  if (flags["no-subagents"] === true || flags["no-subagent"] === true) return false;
  if (flags.subagents === true) return true;
  const env = process.env.BEANALIS_SUBAGENTS?.toLowerCase();
  if (env === "0" || env === "false" || env === "off") return false;
  if (env === "1" || env === "true" || env === "on") return true;
  return profileName === "agent" || profileName === "power";
}

export function resolvePermissionMode(
  flags: Record<string, string | boolean>
): PermissionMode {
  if (flags.readonly === true || flags["read-only"] === true) return "readonly";
  if (flags.ask === true || flags.yolo === false) return "ask";
  if (flags.yolo === true || flags.auto === true) return "auto";
  const env = (process.env.BEANALIS_PERMISSION_MODE ?? "auto").toLowerCase();
  if (env === "ask" || env === "readonly" || env === "auto") return env;
  return "auto";
}

/** ask | agent | power — see @beanalis/agent-runtime agentProfile */
export function resolveProfileFlag(
  flags: Record<string, string | boolean>
): string {
  if (flags.power === true) return "power";
  if (flags.ask === true && flags.readonly !== true) return "ask";
  if (typeof flags.profile === "string") return flags.profile;
  return process.env.BEANALIS_AGENT_PROFILE ?? "agent";
}
