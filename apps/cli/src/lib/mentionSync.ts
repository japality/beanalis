import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { REPL_SLASH_COMMANDS } from "./mentions.js";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".turbo",
  "coverage",
  ".next",
  ".cache",
  "vendor",
  "__pycache__",
  ".venv",
  "venv",
]);

export function listMentionCandidatesSync(
  workspaceRoot: string,
  prefix: string,
  limit = 40
): string[] {
  const norm = prefix.replace(/^\.\//, "");
  const hits: string[] = [];
  if (norm === "git" || "git".startsWith(norm)) hits.push("@git");
  walkSync(workspaceRoot, workspaceRoot, norm, hits, limit);
  return [...new Set(hits)].sort().slice(0, limit);
}

function walkSync(
  root: string,
  dir: string,
  prefix: string,
  out: string[],
  limit: number
): void {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    const rel = relative(root, abs).replace(/\\/g, "/");
    const token = entry.isDirectory() ? `${rel}/` : rel;
    if (prefix && !token.startsWith(prefix) && !token.includes(prefix)) continue;
    out.push(entry.isDirectory() ? `@${rel}/` : `@${rel}`);
    if (entry.isDirectory() && rel.split("/").length < 5) {
      walkSync(root, abs, prefix, out, limit);
    }
  }
}

export function completeReplLineSync(
  line: string,
  workspaceRoot: string
): [string[], string] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("/")) {
    const cmdPrefix = trimmed.split(/\s+/)[0] ?? "/";
    const matches = REPL_SLASH_COMMANDS.filter((c) => c.startsWith(cmdPrefix));
    return [matches.length ? matches : REPL_SLASH_COMMANDS, cmdPrefix];
  }
  const atMatch = line.match(/@([\w./@-]*)$/);
  if (atMatch) {
    const prefix = atMatch[1];
    const paths = listMentionCandidatesSync(workspaceRoot, prefix, 30);
    const base = line.slice(0, line.length - prefix.length);
    return [paths.map((p) => base + p.slice(1)), prefix];
  }
  return [[], line];
}
