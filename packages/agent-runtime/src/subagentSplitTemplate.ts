import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

/** Relative workspace paths that look like packages (have package.json). */
export async function discoverWorkspacePackages(workspaceRoot: string): Promise<string[]> {
  const roots = new Set<string>();

  await addWorkspaceGlobs(workspaceRoot, roots);
  await addPnpmWorkspaceGlobs(workspaceRoot, roots);
  await addPackageJsonWorkspaces(workspaceRoot, roots);

  const packages: string[] = [];
  for (const dir of [...roots].sort()) {
    try {
      const pkgPath = join(workspaceRoot, dir, "package.json");
      await stat(pkgPath);
      packages.push(dir.replace(/\\/g, "/"));
    } catch {
      /* not a package */
    }
  }

  return packages;
}

async function addPnpmWorkspaceGlobs(workspaceRoot: string, out: Set<string>): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(join(workspaceRoot, "pnpm-workspace.yaml"), "utf-8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const m = line.match(/^\s*-\s*["']?([^"']+)["']?\s*$/);
    if (m?.[1]) await expandGlob(workspaceRoot, m[1].trim(), out);
  }
}

async function addPackageJsonWorkspaces(workspaceRoot: string, out: Set<string>): Promise<void> {
  let pkg: { workspaces?: string[] | { packages?: string[] } };
  try {
    pkg = JSON.parse(await readFile(join(workspaceRoot, "package.json"), "utf-8"));
  } catch {
    return;
  }
  const ws = pkg.workspaces;
  const patterns = Array.isArray(ws) ? ws : ws?.packages;
  if (!patterns?.length) return;
  for (const pattern of patterns) {
    await expandGlob(workspaceRoot, pattern, out);
  }
}

async function addWorkspaceGlobs(workspaceRoot: string, out: Set<string>): Promise<void> {
  for (const pattern of ["packages/*", "apps/*"]) {
    await expandGlob(workspaceRoot, pattern, out);
  }
}

async function expandGlob(workspaceRoot: string, pattern: string, out: Set<string>): Promise<void> {
  const norm = pattern.replace(/\\/g, "/");
  if (!norm.includes("*")) {
    out.add(norm.replace(/^\.\//, ""));
    return;
  }
  const idx = norm.indexOf("*");
  const base = norm.slice(0, idx).replace(/\/$/, "");
  const baseAbs = join(workspaceRoot, base);
  let entries: string[];
  try {
    entries = await readdir(baseAbs);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue;
    out.add(relative(workspaceRoot, join(baseAbs, name)).replace(/\\/g, "/"));
  }
}

const TASK_PACKAGE_HINTS: Array<{ pattern: RegExp; pkgPattern: RegExp; boost: number }> = [
  { pattern: /\b(cli|command|terminal|repl)\b/i, pkgPattern: /(?:^|\/)cli\b|beanalis$/i, boost: 6 },
  { pattern: /\b(runtime|agent|orchestrat)\b/i, pkgPattern: /agent-runtime|runtime/i, boost: 5 },
  { pattern: /\b(router|model|llm)\b/i, pkgPattern: /model-router|router/i, boost: 5 },
  { pattern: /\b(mcp|tool)\b/i, pkgPattern: /mcp/i, boost: 4 },
  { pattern: /\b(memory|session|store)\b/i, pkgPattern: /memory-store|session/i, boost: 4 },
  { pattern: /\b(index|embed|search)\b/i, pkgPattern: /index-engine|index/i, boost: 4 },
  { pattern: /\b(test|spec|vitest|jest)\b/i, pkgPattern: /.*/, boost: 0 },
];

/** Score packages by relevance to the user task (higher = better match). */
export function rankPackagesForTask(packages: string[], task: string): Array<{ pkg: string; score: number }> {
  const text = task.toLowerCase();
  const tokens = text.split(/[^\p{L}\p{N}_-]+/u).filter((t) => t.length >= 2);

  return packages
    .map((pkg) => {
      const path = pkg.toLowerCase();
      const name = (pkg.split("/").pop() ?? pkg).toLowerCase();
      let score = 0;

      if (text.includes(path)) score += 12;
      if (text.includes(name)) score += 10;
      for (const tok of tokens) {
        if (name.includes(tok)) score += 4;
        if (path.includes(tok)) score += 3;
      }
      for (const hint of TASK_PACKAGE_HINTS) {
        if (hint.pattern.test(task) && hint.pkgPattern.test(pkg)) {
          score += hint.boost;
        }
      }
      return { pkg, score };
    })
    .sort((a, b) => b.score - a.score || a.pkg.localeCompare(b.pkg));
}

function pickRelevantPackages(packages: string[], task: string, max: number): string[] {
  const ranked = rankPackagesForTask(packages, task);
  const top = ranked[0]?.score ?? 0;
  if (top <= 0) return packages.slice(0, max);
  const threshold = Math.max(2, Math.floor(top * 0.45));
  const picked = ranked.filter((r) => r.score >= threshold).map((r) => r.pkg);
  return (picked.length >= 2 ? picked : ranked.map((r) => r.pkg)).slice(0, max);
}

/** Build spawn_subtask tasks[] suggestions from monorepo packages. */
export function suggestSubagentTasksFromPackages(
  packages: string[],
  task: string,
  max = 4
): string[] {
  if (packages.length < 2) return [];
  const scope = task.trim().replace(/\s+/g, " ").slice(0, 160);
  const picked = pickRelevantPackages(packages, task, max);
  return picked.map((pkg) => {
    const name = pkg.split("/").pop() ?? pkg;
    return `In \`${pkg}\` (${name}): ${scope}`;
  });
}
