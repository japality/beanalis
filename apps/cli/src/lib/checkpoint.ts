import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CheckpointInfo {
  id: string;
  kind: "git-stash" | "marker";
  path?: string;
}

/** Create a restorable checkpoint before agent work (git stash when available). */
export async function createWorkspaceCheckpoint(workspaceRoot: string): Promise<CheckpointInfo | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: workspaceRoot,
    });
    if (stdout.trim() !== "true") return createMarkerCheckpoint(workspaceRoot);
  } catch {
    return createMarkerCheckpoint(workspaceRoot);
  }

  try {
    const { stdout } = await execFileAsync("git", ["stash", "create"], { cwd: workspaceRoot });
    const id = stdout.trim();
    if (!id) return createMarkerCheckpoint(workspaceRoot);
    return { id, kind: "git-stash" };
  } catch {
    return createMarkerCheckpoint(workspaceRoot);
  }
}

async function createMarkerCheckpoint(workspaceRoot: string): Promise<CheckpointInfo> {
  const dir = join(workspaceRoot, ".beanalis", "checkpoints");
  await mkdir(dir, { recursive: true });
  const id = `cp-${Date.now()}`;
  const path = join(dir, `${id}.json`);
  await writeFile(
    path,
    JSON.stringify({ id, createdAt: new Date().toISOString(), note: "marker-only (non-git workspace)" }),
    "utf-8"
  );
  return { id, kind: "marker", path };
}

export function formatCheckpointHint(cp: CheckpointInfo): string {
  if (cp.kind === "git-stash") {
    return `Checkpoint: git stash ${cp.id.slice(0, 8)} (restore: git stash apply ${cp.id})`;
  }
  return `Checkpoint marker: ${cp.id}`;
}
