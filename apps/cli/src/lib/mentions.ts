import { readFile, readdir, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface MentionExpansion {
  original: string;
  cleanTask: string;
  contextBlocks: string[];
  mentions: Array<{ type: string; target: string }>;
}

const MENTION_RE = /@([\w./@-]+)/g;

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

export function mentionsToPromptSuffix(blocks: string[]): string {
  if (!blocks.length) return "";
  return `\n\n## User @ mention context\n${blocks.join("\n\n")}`;
}

/**
 * @ mentions for CLI: @path/to/file.ts · @folder · @git
 */
export async function expandMentions(
  text: string,
  workspaceRoot: string
): Promise<MentionExpansion> {
  const mentions: MentionExpansion["mentions"] = [];
  const contextBlocks: string[] = [];
  const matches = [...text.matchAll(MENTION_RE)];

  if (!matches.length) {
    return { original: text, cleanTask: text, contextBlocks, mentions };
  }

  for (const m of matches) {
    const token = m[1];
    mentions.push({ type: "ref", target: token });

    if (token === "git") {
      try {
        const { stdout: status } = await execFileAsync(
          "git",
          ["status", "--short"],
          { cwd: workspaceRoot, timeout: 5000 }
        );
        const { stdout: diff } = await execFileAsync(
          "git",
          ["diff", "--stat", "HEAD"],
          { cwd: workspaceRoot, timeout: 8000 }
        );
        contextBlocks.push(
          `### @git\n\`\`\`\n${String(status).slice(0, 2000)}\n${String(diff).slice(0, 3000)}\n\`\`\``
        );
      } catch {
        contextBlocks.push("### @git\n(not a git repo or git unavailable)");
      }
      continue;
    }

    const asPath = join(workspaceRoot, token);
    try {
      const s = await stat(asPath);
      if (s.isFile() && s.size < 400_000) {
        const content = await readFile(asPath, "utf-8");
        contextBlocks.push(
          `### @${token}\n\`\`\`\n${content.slice(0, 12_000)}\n\`\`\``
        );
        continue;
      }
      if (s.isDirectory()) {
        const entries = await readdir(asPath);
        contextBlocks.push(
          `### @${token}/ (directory)\n${entries.slice(0, 80).map((e) => `- ${e}`).join("\n")}`
        );
        continue;
      }
    } catch {
      const fuzzy = await findFileBySuffix(workspaceRoot, token, 1);
      if (fuzzy[0]) {
        const rel = fuzzy[0];
        const content = await readFile(join(workspaceRoot, rel), "utf-8");
        contextBlocks.push(
          `### @${token} → ${rel}\n\`\`\`\n${content.slice(0, 12_000)}\n\`\`\``
        );
      }
    }
  }

  return { original: text, cleanTask: text, contextBlocks, mentions };
}

/** Walk workspace for @ tab completion (relative paths). */
export async function listMentionCandidates(
  workspaceRoot: string,
  prefix: string,
  limit = 80
): Promise<string[]> {
  const norm = prefix.replace(/^\.\//, "");
  const hits: string[] = [];

  if (norm === "git" || "git".startsWith(norm)) {
    hits.push("git");
  }

  await walkForCompletion(workspaceRoot, workspaceRoot, norm, hits, limit);
  return [...new Set(hits)].sort().slice(0, limit);
}

async function walkForCompletion(
  root: string,
  dir: string,
  prefix: string,
  out: string[],
  limit: number
): Promise<void> {
  if (out.length >= limit) return;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (out.length >= limit) return;
    if (SKIP_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    const rel = relative(root, abs).replace(/\\/g, "/");
    const token = entry.isDirectory() ? `${rel}/` : rel;

    if (prefix && !token.startsWith(prefix) && !token.includes(prefix)) {
      continue;
    }
    out.push(entry.isDirectory() ? `@${rel}/` : `@${rel}`);

    if (entry.isDirectory() && rel.split("/").length < 6) {
      await walkForCompletion(root, abs, prefix, out, limit);
    }
  }
}

async function findFileBySuffix(
  root: string,
  suffix: string,
  limit: number
): Promise<string[]> {
  const hits: string[] = [];
  await walkForCompletion(root, root, suffix, hits, limit * 3);
  return hits
    .map((h) => h.replace(/^@/, "").replace(/\/$/, ""))
    .filter((p) => p.endsWith(suffix) || p.includes(suffix))
    .slice(0, limit);
}

export const REPL_SLASH_COMMANDS = [
  "/help",
  "/agent",
  "/chat",
  "/ask",
  "/power",
  "/models",
  "/doctor",
  "/config",
  "/session",
  "/continue",
  "/cont",
  "/resume",
  "/clear",
  "/exit",
  "/quit",
];

export function completeReplLine(line: string, workspaceRoot: string): Promise<[string[], string]> {
  return completeReplLineAsync(line, workspaceRoot);
}

async function completeReplLineAsync(
  line: string,
  workspaceRoot: string
): Promise<[string[], string]> {
  const trimmed = line.trimStart();

  if (trimmed.startsWith("/")) {
    const parts = trimmed.split(/\s+/);
    const cmdPrefix = parts[0] ?? "/";
    const matches = REPL_SLASH_COMMANDS.filter((c) => c.startsWith(cmdPrefix));
    if (parts.length === 1 && matches.length) {
      return [matches, cmdPrefix];
    }
    if (cmdPrefix === "/resume" && parts.length === 2) {
      return [[parts[0] + " "], parts[1] ?? ""];
    }
    return [[], line];
  }

  const atMatch = line.match(/@([\w./@-]*)$/);
  if (atMatch) {
    const prefix = atMatch[1];
    const paths = await listMentionCandidates(workspaceRoot, prefix, 40);
    const base = line.slice(0, line.length - prefix.length);
    return [paths.map((p) => base + p.slice(1)), prefix];
  }

  return [[], line];
}
