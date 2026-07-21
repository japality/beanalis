import * as readline from "node:readline";
import { appendFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { beanalisHome } from "./env.js";
import { completeReplLineSync } from "./mentionSync.js";

const MAX_PERSISTED_LINES = 500;

function historyPath(workspaceRoot: string): string {
  const key = createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  return join(beanalisHome(), "repl-history", `${key}.log`);
}

export async function loadReplHistory(workspaceRoot: string): Promise<string[]> {
  try {
    const raw = await readFile(historyPath(workspaceRoot), "utf-8");
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-MAX_PERSISTED_LINES);
  } catch {
    return [];
  }
}

export async function appendReplHistoryLine(
  workspaceRoot: string,
  line: string
): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("/exit")) return;
  const dir = join(beanalisHome(), "repl-history");
  await mkdir(dir, { recursive: true });
  await appendFile(historyPath(workspaceRoot), `${trimmed}\n`, "utf-8");
}

export interface ReplInterface {
  question(prompt: string): Promise<string>;
  close(): void;
  preloadHistory(lines: string[]): void;
}

export function createReplInterface(
  workspaceRoot: string,
  output: NodeJS.WritableStream = process.stdout
): ReplInterface {
  const rl = readline.createInterface({
    input: process.stdin,
    output,
    terminal: process.stdout.isTTY === true,
    historySize: 300,
    completer: (line: string) => completeReplLineSync(line, workspaceRoot),
  });

  return {
    question(prompt: string): Promise<string> {
      return new Promise((resolve) => rl.question(prompt, resolve));
    },
    close(): void {
      rl.close();
    },
    preloadHistory(lines: string[]): void {
      const withHistory = rl as readline.Interface & { history?: string[] };
      if (!Array.isArray(withHistory.history)) return;
      for (const line of lines) {
        if (!withHistory.history.includes(line)) {
          withHistory.history.unshift(line);
        }
      }
    },
  };
}
