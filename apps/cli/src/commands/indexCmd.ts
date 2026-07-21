import { join } from "node:path";
import { CodeIndex } from "@beanalis/index-engine";
import { ui } from "../lib/ui.js";

export async function cmdIndex(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const workspaceRoot =
    typeof flags.cwd === "string"
      ? flags.cwd
      : args[0]
        ? args[0]
        : process.cwd();

  const index = new CodeIndex(workspaceRoot);
  if (flags.json !== true) {
    ui.info(`Indexing (AST) ${workspaceRoot} …`);
  }

  const started = Date.now();
  const snap = await index.index({
    maxFiles: flags["max-files"] ? Number(flags["max-files"]) : 2000,
  });
  const outDir = join(workspaceRoot, ".beanalis");
  const indexPath = join(outDir, "index.json");
  await index.saveToDisk(indexPath);

  const payload = {
    files: snap.fileCount,
    symbols: snap.symbolCount,
    chunks: snap.chunks.length,
    ms: Date.now() - started,
    path: indexPath,
  };

  if (flags.json === true) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    ui.ok(
      `Indexed ${payload.files} files · ${payload.symbols} symbols · ${payload.chunks} chunks (${payload.ms}ms)`
    );
    ui.info(`Saved → ${indexPath}`);
  }
}
