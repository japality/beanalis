import { readFile, writeFile, readdir, stat, mkdir, unlink, access } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Tool } from "./runtime.js";
import { unifiedDiff } from "./diff.js";
import { computeFileEdit } from "./fileEdit.js";
import { blockedShellCommandMessage } from "./shellSafety.js";
import {
  assertSandboxCwd,
  buildSandboxEnv,
  resolveTerminalSandboxMode,
  sandboxedShellCommandMessage,
  dockerSandboxAvailable,
  execInDockerSandbox,
  type TerminalSandboxMode,
} from "./terminalSandbox.js";
import { normalizeWorkspaceRelativePath, resolveWorkspacePath } from "./workspacePath.js";

const execFileAsync = promisify(execFile);

const PATH_HINT =
  "Path relative to workspace root only (e.g. src/index.ts). Never use absolute paths or ../ outside the project.";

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

const GLOB_CHARS = /[*?]/;

/**
 * Minimal glob matcher: `*` matches within a path segment, `**` across
 * segments, `?` a single char. Patterns match the full relative path, so
 * `*.ts` also matches `src/a.ts` (anchored after any `/`).
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i += 2;
        if (glob[i] === "/") i++; // "**/" collapses to any depth
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  return new RegExp(`(^|/)${re}$`, "i");
}

/** Match a workspace-relative path against a glob or plain substring. */
function matchPath(rel: string, pattern: string): boolean {
  if (GLOB_CHARS.test(pattern)) {
    return globToRegExp(pattern).test(rel);
  }
  const needle = pattern.toLowerCase();
  return rel.toLowerCase().includes(needle);
}

/** File-filter for search: ".ts" extension style or a glob pattern. */
function matchFileFilter(name: string, rel: string, filter: string | null): boolean {
  if (!filter) return true;
  if (GLOB_CHARS.test(filter)) {
    return globToRegExp(filter).test(rel) || globToRegExp(filter).test(name);
  }
  if (filter.startsWith(".")) {
    return name.toLowerCase().endsWith(filter.toLowerCase());
  }
  return name.toLowerCase().includes(filter.toLowerCase());
}

export interface BuiltinToolsOptions {
  /** When false, omit run_terminal (readonly mode). Default true. */
  enableTerminal?: boolean;
  /** When false, omit write/edit/delete. Default true. */
  enableWrite?: boolean;
  /** Default timeout for run_terminal. */
  terminalTimeoutMs?: number;
  /** Shell for run_terminal (default: process.env.SHELL or /bin/bash). */
  shell?: string;
  /** Terminal sandbox: strict | normal | off (default normal). */
  terminalSandbox?: TerminalSandboxMode | string;
}

export function createBuiltinTools(options: BuiltinToolsOptions = {}): Tool[] {
  const enableTerminal = options.enableTerminal !== false;
  const enableWrite = options.enableWrite !== false;
  const terminalTimeoutMs = options.terminalTimeoutMs ?? 120_000;
  const shell = options.shell ?? process.env.SHELL ?? "/bin/bash";
  const terminalSandbox = resolveTerminalSandboxMode(options.terminalSandbox);

  const tools: Tool[] = [
    {
      name: "read_file",
      description: `Read a file from the workspace. ${PATH_HINT}`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: PATH_HINT },
          offset: {
            type: "number",
            description: "1-based start line (optional)",
          },
          limit: {
            type: "number",
            description: "Max lines to return (optional, default all up to cap)",
          },
        },
        required: ["path"],
      },
      async execute(args, ctx) {
        const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
        const filePath = resolveWorkspacePath(relPath, ctx.workspaceRoot);
        const raw = await readFile(filePath, "utf-8");
        const lines = raw.split("\n");
        const offset = Math.max(1, Number(args.offset ?? 1));
        const limit = args.limit != null ? Math.max(1, Number(args.limit)) : lines.length;
        const slice = lines
          .slice(offset - 1, offset - 1 + limit)
          .map((l) => (l.length > 2000 ? l.slice(0, 2000) + "…" : l));
        const content = slice.join("\n").slice(0, 50_000);
        return {
          path: relPath,
          content,
          totalLines: lines.length,
          startLine: offset,
          endLine: offset - 1 + slice.length,
        };
      },
    },
    {
      name: "list_directory",
      description: `List files in a directory (dotfiles included; dependency/build dirs skipped). ${PATH_HINT}`,
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative directory path, default ." },
        },
      },
      async execute(args, ctx) {
        const relPath = normalizeWorkspaceRelativePath(String(args.path ?? "."), ctx.workspaceRoot);
        const dir = resolveWorkspacePath(relPath, ctx.workspaceRoot);
        const entries = await readdir(dir, { withFileTypes: true });
        return entries
          .filter((e) => !SKIP_DIRS.has(e.name))
          .slice(0, 500)
          .map((e) => ({
            name: e.name,
            type: e.isDirectory() ? "dir" : "file",
          }));
      },
    },
    {
      name: "search_files",
      description:
        "Search workspace files for a substring or regex, with optional context lines. Prefer this over shell grep for portability.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Substring (default) or regex when regex=true" },
          path: { type: "string", description: "Subdirectory to search (default .)" },
          maxResults: { type: "number" },
          glob: {
            type: "string",
            description: "File filter: extension (.ts) or glob pattern (*.test.ts, src/**/*.ts)",
          },
          regex: { type: "boolean", description: "Treat pattern as a RegExp (default false)" },
          caseSensitive: {
            type: "boolean",
            description: "Case-sensitive match (default false)",
          },
          contextLines: {
            type: "number",
            description: "Lines of context around each match (default 0)",
          },
        },
        required: ["pattern"],
      },
      async execute(args, ctx) {
        const rawPattern = String(args.pattern);
        const caseSensitive = args.caseSensitive === true;
        const useRegex = args.regex === true;
        const contextLines = Math.min(5, Math.max(0, Number(args.contextLines ?? 0)));
        let matcher: (line: string) => boolean;
        if (useRegex) {
          let re: RegExp;
          try {
            re = new RegExp(rawPattern, caseSensitive ? "" : "i");
          } catch (err) {
            return {
              error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          matcher = (line) => re.test(line);
        } else {
          const needle = caseSensitive ? rawPattern : rawPattern.toLowerCase();
          matcher = caseSensitive
            ? (line) => line.includes(needle)
            : (line) => line.toLowerCase().includes(needle);
        }
        const maxResults = Math.min(100, Number(args.maxResults ?? 20));
        const extFilter = args.glob ? String(args.glob) : null;
        const startRel = normalizeWorkspaceRelativePath(
          String(args.path ?? "."),
          ctx.workspaceRoot
        );
        const startDir = resolveWorkspacePath(startRel, ctx.workspaceRoot);
        const results: Array<{ file: string; line: number; text: string; context?: string[] }> =
          [];

        async function walk(dir: string): Promise<void> {
          if (results.length >= maxResults) return;
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (results.length >= maxResults) return;
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
              await walk(full);
            } else {
              const rel = relative(ctx.workspaceRoot, full);
              if (!matchFileFilter(entry.name, rel, extFilter)) continue;
              try {
                const s = await stat(full);
                if (s.size > 512_000) continue;
                const content = await readFile(full, "utf-8");
                const lines = content.split("\n");
                for (let i = 0; i < lines.length; i++) {
                  if (matcher(lines[i])) {
                    const hit: { file: string; line: number; text: string; context?: string[] } = {
                      file: rel,
                      line: i + 1,
                      text: lines[i].trim().slice(0, 200),
                    };
                    if (contextLines > 0) {
                      const from = Math.max(0, i - contextLines);
                      const to = Math.min(lines.length - 1, i + contextLines);
                      hit.context = lines
                        .slice(from, to + 1)
                        .map((l, k) => `${from + k + 1}: ${l.slice(0, 200)}`);
                    }
                    results.push(hit);
                    if (results.length >= maxResults) return;
                  }
                }
              } catch {
                // skip binary/unreadable
              }
            }
          }
        }

        await walk(startDir);
        return results;
      },
    },
    {
      name: "glob_files",
      description:
        "Find files by glob pattern (e.g. *.ts, src/**/*.test.ts) or name substring (e.g. package.json).",
      parameters: {
        type: "object",
        properties: {
          pattern: {
            type: "string",
            description: "Glob pattern or substring matched against the workspace-relative path",
          },
          path: { type: "string", description: "Subdirectory (default .)" },
          maxResults: { type: "number" },
        },
        required: ["pattern"],
      },
      async execute(args, ctx) {
        const pattern = String(args.pattern);
        const maxResults = Math.min(200, Number(args.maxResults ?? 50));
        const startRel = normalizeWorkspaceRelativePath(
          String(args.path ?? "."),
          ctx.workspaceRoot
        );
        const startDir = resolveWorkspacePath(startRel, ctx.workspaceRoot);
        const files: string[] = [];

        async function walk(dir: string): Promise<void> {
          if (files.length >= maxResults) return;
          let entries;
          try {
            entries = await readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const entry of entries) {
            if (files.length >= maxResults) return;
            if (SKIP_DIRS.has(entry.name)) continue;
            const full = join(dir, entry.name);
            if (entry.isDirectory()) {
              await walk(full);
            } else {
              const rel = relative(ctx.workspaceRoot, full);
              if (matchPath(rel, pattern)) {
                files.push(rel);
              }
            }
          }
        }

        await walk(startDir);
        return { pattern: args.pattern, count: files.length, files };
      },
    },
  ];

  if (enableWrite) {
    tools.push(
      {
        name: "write_file",
        description: `Create or overwrite a file. Prefer edit_file for small surgical changes. ${PATH_HINT}`,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: PATH_HINT },
            content: { type: "string" },
          },
          required: ["path", "content"],
        },
        async execute(args, ctx) {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          const filePath = resolveWorkspacePath(relPath, ctx.workspaceRoot);
          let previous = "";
          try {
            previous = await readFile(filePath, "utf-8");
          } catch {
            // new file
          }
          const next = String(args.content);
          await mkdir(dirname(filePath), { recursive: true });
          await writeFile(filePath, next, "utf-8");
          return {
            path: relPath,
            written: true,
            bytes: Buffer.byteLength(next),
            diff: unifiedDiff(previous, next, relPath),
          };
        },
      },
      {
        name: "edit_file",
        description:
          "Surgical edit: replace exact old_string with new_string. Without replace_all, old_string must match EXACTLY ONCE — include enough surrounding context to make it unique. Copy text verbatim from read_file output; never guess whitespace.",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: PATH_HINT },
            old_string: { type: "string", description: "Exact text to find (must be unique unless replace_all)" },
            new_string: { type: "string", description: "Replacement text" },
            replace_all: {
              type: "boolean",
              description: "Replace every occurrence (default false = must be unique)",
            },
          },
          required: ["path", "old_string", "new_string"],
        },
        async execute(args, ctx) {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          const filePath = resolveWorkspacePath(relPath, ctx.workspaceRoot);
          const original = await readFile(filePath, "utf-8");
          const oldStr = String(args.old_string);
          const newStr = String(args.new_string);
          const preview = computeFileEdit(original, oldStr, newStr, args.replace_all === true);
          if (!preview.ok) {
            return { path: relPath, edited: false, error: preview.error };
          }
          await writeFile(filePath, preview.next, "utf-8");
          return {
            path: relPath,
            edited: true,
            replacements: preview.replacements,
            diff: unifiedDiff(original, preview.next, relPath),
          };
        },
      },
      {
        name: "delete_file",
        description: `Delete a file in the workspace. ${PATH_HINT}`,
        parameters: {
          type: "object",
          properties: {
            path: { type: "string", description: PATH_HINT },
          },
          required: ["path"],
        },
        async execute(args, ctx) {
          const relPath = normalizeWorkspaceRelativePath(String(args.path), ctx.workspaceRoot);
          if (relPath === "." || relPath === "") {
            return { path: relPath, deleted: false, error: "Refusing to delete workspace root" };
          }
          const filePath = resolveWorkspacePath(relPath, ctx.workspaceRoot);
          try {
            await access(filePath);
          } catch {
            return { path: relPath, deleted: false, error: "File not found" };
          }
          await unlink(filePath);
          return { path: relPath, deleted: true };
        },
      }
    );
  }

  if (enableTerminal) {
    tools.push({
      name: "run_terminal",
      description:
        "Run a shell command in the workspace (build, test, git, install). Prefer non-interactive flags (-y, --yes, CI=1). cwd must be relative to workspace.",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Shell command to execute" },
          cwd: {
            type: "string",
            description: "Working directory relative to workspace root",
          },
          timeoutMs: { type: "number", description: "Timeout in ms" },
        },
        required: ["command"],
      },
      async execute(args, ctx) {
        const command = String(args.command).trim();
        const blocked =
          terminalSandbox === "off"
            ? blockedShellCommandMessage(command)
            : sandboxedShellCommandMessage(command, terminalSandbox);
        if (blocked) {
          return { command, exitCode: 1, error: true, stderr: blocked, sandbox: terminalSandbox };
        }
        const relCwd = args.cwd
          ? normalizeWorkspaceRelativePath(String(args.cwd), ctx.workspaceRoot)
          : ".";
        const cwd = resolveWorkspacePath(relCwd, ctx.workspaceRoot);
        const timeout = Number(args.timeoutMs ?? terminalTimeoutMs);
        try {
          await assertSandboxCwd(cwd, ctx.workspaceRoot);

          if (terminalSandbox === "docker") {
            const ok = await dockerSandboxAvailable();
            if (!ok) {
              return {
                command,
                cwd: relCwd,
                exitCode: 1,
                error: true,
                stderr:
                  "Docker sandbox requested but `docker` is unavailable. Install Docker or use --sandbox normal.",
                sandbox: "docker",
              };
            }
            const dr = await execInDockerSandbox(
              ctx.workspaceRoot,
              relCwd,
              command,
              timeout
            );
            return {
              command,
              cwd: relCwd,
              exitCode: dr.exitCode,
              stdout: dr.stdout.slice(0, 30_000),
              stderr: dr.stderr.slice(0, 10_000),
              timedOut: dr.timedOut,
              error: dr.exitCode !== 0,
              sandbox: "docker",
            };
          }

          const { stdout, stderr } = await execFileAsync(shell, ["-lc", command], {
            cwd,
            timeout,
            maxBuffer: 2 * 1024 * 1024,
            env: buildSandboxEnv(process.env, terminalSandbox),
          });
          return {
            command,
            cwd: relCwd,
            exitCode: 0,
            stdout: String(stdout).slice(0, 30_000),
            stderr: String(stderr).slice(0, 10_000),
            sandbox: terminalSandbox,
          };
        } catch (err) {
          const e = err as {
            code?: number | string;
            stdout?: string;
            stderr?: string;
            message?: string;
            killed?: boolean;
          };
          const msg = String(e.message ?? "");
          const sandboxEscape = msg.includes("Sandbox: cwd escapes");
          return {
            command,
            cwd: relCwd,
            exitCode: typeof e.code === "number" ? e.code : 1,
            stdout: String(e.stdout ?? "").slice(0, 30_000),
            stderr: String(e.stderr ?? e.message ?? "command failed").slice(0, 10_000),
            timedOut: !!e.killed,
            error: true,
            sandbox: terminalSandbox,
            ...(sandboxEscape ? { sandboxViolation: true } : {}),
          };
        }
      },
    });
  }

  return tools;
}
