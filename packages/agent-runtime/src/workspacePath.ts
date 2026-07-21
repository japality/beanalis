import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Normalize LLM-provided paths to workspace-relative form.
 * Rejects path traversal and absolute paths outside the workspace.
 */
export function normalizeWorkspaceRelativePath(
  inputPath: string,
  workspaceRoot: string
): string {
  const root = resolve(workspaceRoot);
  let p = inputPath.trim().replace(/\\/g, "/");

  if (!p || p === ".") return ".";

  if (isAbsolute(p)) {
    const abs = resolve(p);
    return assertInsideWorkspace(relative(root, abs), root, inputPath);
  }

  p = p.replace(/^\.\/+/, "");

  // Model often echoes full path without leading slash: home/i/project/...
  const rootNorm = root.replace(/\\/g, "/");
  const rootParts = rootNorm.split("/").filter(Boolean);
  const pathParts = p.split("/").filter(Boolean);

  for (let i = 0; i <= pathParts.length - rootParts.length; i++) {
    const slice = pathParts.slice(i, i + rootParts.length).join("/");
    if (slice === rootParts.join("/")) {
      const rest = pathParts.slice(i + rootParts.length).join("/");
      return rest || ".";
    }
  }

  const baseName = rootParts[rootParts.length - 1];
  if (baseName) {
    const idx = pathParts.indexOf(baseName);
    if (idx >= 0 && idx < pathParts.length - 1) {
      return pathParts.slice(idx + 1).join("/");
    }
  }

  const abs = resolve(root, p);
  return assertInsideWorkspace(relative(root, abs), root, inputPath);
}

export function resolveWorkspacePath(inputPath: string, workspaceRoot: string): string {
  const rel = normalizeWorkspaceRelativePath(inputPath, workspaceRoot);
  return rel === "." ? resolve(workspaceRoot) : resolve(workspaceRoot, rel);
}

function assertInsideWorkspace(rel: string, root: string, original: string): string {
  const normalized = rel.replace(/\\/g, "/");
  if (normalized === "..") {
    throw new Error(`Path outside workspace: ${original}`);
  }
  if (normalized.startsWith("../") || normalized.includes("/../")) {
    throw new Error(
      `Path outside workspace (use paths relative to project root): ${original}`
    );
  }
  // Windows-style absolute after resolve edge cases
  if (normalized.startsWith("..\\") || /\\\\.\\.\\/.test(normalized)) {
    throw new Error(`Path outside workspace: ${original}`);
  }
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`Path outside workspace: ${original}`);
  }
  return normalized === "" ? "." : normalized;
}
