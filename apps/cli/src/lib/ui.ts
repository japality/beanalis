import { CLI_VERSION } from "./env.js";

const isTTY = process.stdout.isTTY === true;
const enabled = isTTY && process.env.NO_COLOR !== "1";

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  italic: "\x1b[3m",
  underline: "\x1b[4m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  white: "\x1b[97m",
  bgGray: "\x1b[100m",
  bgBlue: "\x1b[44m",
};

function paint(code: string, text: string): string {
  if (!enabled) return text;
  return `${code}${text}${c.reset}`;
}

/* ── Terminal metrics ─────────────────────────────────────────────── */

/** Current terminal width (fallback 80). */
export function termWidth(): number {
  return process.stdout.columns || 80;
}

/* ── Formatting helpers ───────────────────────────────────────────── */

/** Human-readable duration: 42ms, 1.3s, 2m 05s. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** Compact token count: 1234 → "1.2k". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** Truncate text to maxLen, appending "…" when clipped. */
export function truncate(text: string, maxLen = 80): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 1) + "…";
}

/* ── Spinner ──────────────────────────────────────────────────────── */

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface Spinner {
  start(): void;
  stop(): void;
  update(label: string): void;
}

export function createSpinner(label: string): Spinner {
  let timer: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let text = label;
  let active = false;
  let startedAt = 0;

  const render = () => {
    if (!isTTY) return;
    const ch = SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length]!;
    const elapsed = Date.now() - startedAt;
    const timeHint = elapsed > 2000 ? paint(c.gray, ` ${formatDuration(elapsed)}`) : "";
    process.stdout.write(`\r${paint(c.cyan, ch)} ${text}${timeHint}\x1b[2K`);
  };
  return {
    start() {
      if (!isTTY || active) return;
      active = true;
      frame = 0;
      startedAt = Date.now();
      render();
      timer = setInterval(render, 80);
    },
    stop() {
      if (!active) return;
      active = false;
      if (timer) clearInterval(timer);
      timer = undefined;
      if (isTTY) process.stdout.write("\r\x1b[2K");
    },
    update(label: string) {
      text = label;
    },
  };
}

/* ── Markdown rendering ───────────────────────────────────────────── */

function renderInline(line: string): string {
  let out = line;
  // `inline code`
  out = out.replace(/`([^`]+)`/g, (_, inner: string) =>
    enabled ? `${c.bgGray}${c.white} ${inner} ${c.reset}` : `\`${inner}\``
  );
  // **bold**
  out = out.replace(/\*\*(.+?)\*\*/g, (_, inner: string) => paint(c.bold, inner));
  // *italic* (not inside words)
  out = out.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, (_, inner: string) => paint(c.dim, inner));
  // [text](url)
  out = out.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    (_, label: string, url: string) =>
      `${paint(c.cyan, label)}${paint(c.dim, ` (${url})`)}`
  );
  return out;
}

/** Lightweight terminal markdown (no deps). */
export function renderMarkdown(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inCode = false;

  for (const line of lines) {
    const fence = line.trimStart();
    if (fence.startsWith("```")) {
      inCode = !inCode;
      const lang = fence.slice(3).trim();
      if (!inCode && lang) {
        out.push(paint(c.dim, `── ${lang} ──`));
      }
      continue;
    }
    if (inCode) {
      out.push(enabled ? `${c.bgGray}${c.white} ${line}${c.reset}` : line);
      continue;
    }
    if (/^#{1,6}\s/.test(line)) {
      const level = line.match(/^#+/)?.[0].length ?? 1;
      const title = line.replace(/^#+\s*/, "");
      const color = level <= 2 ? c.bold + c.cyan : c.bold;
      out.push(paint(color, title));
      continue;
    }
    if (/^>\s?/.test(line)) {
      out.push(paint(c.dim, "│ ") + renderInline(line.replace(/^>\s?/, "")));
      continue;
    }
    if (/^[-*]\s/.test(line)) {
      out.push(`  ${paint(c.yellow, "•")} ${renderInline(line.slice(2))}`);
      continue;
    }
    if (/^\d+\.\s/.test(line)) {
      const m = line.match(/^(\d+)\.\s(.*)$/);
      if (m) {
        out.push(`  ${paint(c.yellow, `${m[1]}.`)} ${renderInline(m[2] ?? "")}`);
        continue;
      }
    }
    out.push(renderInline(line));
  }
  return out.join("\n");
}

export function renderThinkingLine(line: string): string {
  return paint(c.dim + c.magenta, `💭 ${line}`);
}

/** Render one streamed line with lightweight markdown when complete. */
export function renderStreamLine(line: string): string {
  if (line.trimStart().startsWith("```")) return paint(c.dim, line);
  if (/^#{1,6}\s/.test(line)) return paint(c.bold + c.cyan, line.replace(/^#+\s*/, ""));
  if (/^>\s?/.test(line)) return paint(c.dim, "│ ") + renderInline(line.replace(/^>\s?/, ""));
  if (/^[-*]\s/.test(line)) return `  ${paint(c.yellow, "•")} ${renderInline(line.slice(2))}`;
  if (/^\d+\.\s/.test(line)) {
    const m = line.match(/^(\d+)\.\s(.*)$/);
    if (m) return `  ${paint(c.yellow, `${m[1]}.`)} ${renderInline(m[2] ?? "")}`;
  }
  return renderInline(line);
}

/* ── Diff rendering ───────────────────────────────────────────────── */

export interface DiffStats {
  additions: number;
  deletions: number;
}

export function diffStats(diff: string): DiffStats {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions++;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions++;
  }
  return { additions, deletions };
}

const MAX_DIFF_LINES = 40;

export function printUnifiedDiff(name: string, diff: string): void {
  if (!diff.trim()) return;
  const stats = diffStats(diff);
  const header = `diff ${name}  ${paint(c.green, `+${stats.additions}`)} ${paint(c.red, `-${stats.deletions}`)}`;
  console.log(paint(c.dim, `\n  ${header}`));
  const lines = diff.split("\n");
  const shown = lines.slice(0, MAX_DIFF_LINES);
  let lineNo = 0;
  for (const line of shown) {
    if (line.startsWith("@@")) {
      console.log(paint(c.dim, `  ${line}`));
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lineNo++;
      console.log(`  ${paint(c.dim, String(lineNo).padStart(4))} ${paint(c.green, line)}`);
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      console.log(`  ${paint(c.dim, "    ")} ${paint(c.red, line)}`);
    } else if (line.startsWith("---") || line.startsWith("+++")) {
      console.log(paint(c.dim, `  ${line}`));
    } else if (line.startsWith(" ")) {
      lineNo++;
      console.log(paint(c.dim, `  ${String(lineNo).padStart(4)}${line}`));
    } else {
      console.log(paint(c.dim, `  ${line}`));
    }
  }
  if (lines.length > MAX_DIFF_LINES) {
    console.log(paint(c.dim, `  … ${lines.length - MAX_DIFF_LINES} more lines`));
  }
}

/* ── Progress bar ─────────────────────────────────────────────────── */

/** Render an inline progress bar string, e.g. `████░░░░░░ 40%`. */
export function progressBar(fraction: number, width = 20): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  const pct = `${Math.round(clamped * 100)}%`.padStart(4);
  return `${paint(c.cyan, bar)} ${paint(c.dim, pct)}`;
}

/* ── Tree rendering ───────────────────────────────────────────────── */

/** Render a flat list of paths as a simple tree with box-drawing chars. */
export function renderTree(paths: string[]): string {
  if (!paths.length) return paint(c.dim, "  (empty)");
  const sorted = [...paths].sort();
  const lines: string[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const isLast = i === sorted.length - 1;
    const prefix = isLast ? "└─ " : "├─ ";
    lines.push(`  ${paint(c.dim, prefix)}${sorted[i]}`);
  }
  return lines.join("\n");
}

/* ── Main UI object ───────────────────────────────────────────────── */

export const ui = {
  bold: (t: string) => paint(c.bold, t),
  dim: (t: string) => paint(c.dim, t),
  italic: (t: string) => paint(c.italic, t),
  underline: (t: string) => paint(c.underline, t),
  red: (t: string) => paint(c.red, t),
  green: (t: string) => paint(c.green, t),
  yellow: (t: string) => paint(c.yellow, t),
  blue: (t: string) => paint(c.blue, t),
  magenta: (t: string) => paint(c.magenta, t),
  cyan: (t: string) => paint(c.cyan, t),
  gray: (t: string) => paint(c.gray, t),

  banner(): void {
    console.log(
      ui.cyan(
        ui.bold(`
  ╔═══════════════════════════════════════╗
  ║   BeanAlis CLI  ·  v${CLI_VERSION}              ║
  ╚═══════════════════════════════════════╝`)
      )
    );
  },

  info(msg: string): void {
    console.log(ui.blue("ℹ"), msg);
  },

  ok(msg: string): void {
    console.log(ui.green("✓"), msg);
  },

  warn(msg: string): void {
    console.log(ui.yellow("⚠"), msg);
  },

  error(msg: string): void {
    console.error(ui.red("✗"), msg);
  },

  step(index: number, model: string, latencyMs: number): void {
    console.log(
      ui.dim(`\n[step ${index + 1}]`) +
        ` model=${ui.cyan(model)}` +
        ui.dim(`  ${formatDuration(latencyMs)}`)
    );
  },

  tool(name: string, ok: boolean, detail?: string): void {
    const mark = ok ? ui.green("·") : ui.red("·");
    const line = detail ? `${name}: ${detail}` : name;
    console.log(`  ${mark} tool ${ui.yellow(line)}`);
  },

  divider(title?: string): void {
    if (title) {
      console.log(`\n${ui.bold("--- " + title + " ---")}\n`);
    } else {
      console.log(ui.dim("─".repeat(Math.min(termWidth(), 60))));
    }
  },

  /** Adaptive horizontal rule spanning terminal width. */
  hr(title?: string): void {
    const w = Math.min(termWidth(), 80);
    if (!title) {
      console.log(paint(c.dim, "─".repeat(w)));
      return;
    }
    const label = ` ${title} `;
    const left = Math.max(2, Math.floor((w - label.length) / 2));
    const right = Math.max(2, w - left - label.length);
    console.log(paint(c.dim, "─".repeat(left)) + paint(c.bold, label) + paint(c.dim, "─".repeat(right)));
  },

  /** Aligned key-value line: `  key ··· value`. */
  kv(key: string, value: string, keyWidth = 18): void {
    console.log(`  ${ui.dim(key.padEnd(keyWidth))} ${value}`);
  },

  /** Simple aligned table from rows of string arrays. */
  table(rows: string[][], gap = 2): void {
    if (!rows.length) return;
    const colWidths: number[] = [];
    for (const row of rows) {
      for (let i = 0; i < row.length; i++) {
        colWidths[i] = Math.max(colWidths[i] ?? 0, (row[i] ?? "").length);
      }
    }
    for (const row of rows) {
      const line = row
        .map((cell, i) => (cell ?? "").padEnd((colWidths[i] ?? 0) + gap))
        .join("")
        .trimEnd();
      console.log(`  ${line}`);
    }
  },

  /** Boxed message block. */
  box(title: string, lines: string[]): void {
    const w = Math.min(termWidth() - 4, 60);
    const top = `╭─ ${title} ${"─".repeat(Math.max(0, w - title.length - 3))}╮`;
    const bottom = `╰${"─".repeat(w)}╯`;
    console.log(paint(c.cyan, top));
    for (const line of lines) {
      const padded = truncate(line, w - 2).padEnd(w - 2);
      console.log(paint(c.cyan, "│") + ` ${padded} ` + paint(c.cyan, "│"));
    }
    console.log(paint(c.cyan, bottom));
  },

  /** Compact status line with icon + elapsed time. */
  status(icon: "ok" | "fail" | "run" | "skip", msg: string, ms?: number): void {
    const icons: Record<string, string> = {
      ok: ui.green("✓"),
      fail: ui.red("✗"),
      run: ui.cyan("▸"),
      skip: ui.dim("○"),
    };
    const time = ms != null ? ui.dim(` (${formatDuration(ms)})`) : "";
    console.log(`  ${icons[icon]} ${msg}${time}`);
  },
};
