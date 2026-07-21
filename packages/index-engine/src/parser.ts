import type { SymbolKind } from "./types.js";

const TS_PATTERNS: Array<{ kind: SymbolKind; regex: RegExp }> = [
  { kind: "function", regex: /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/ },
  { kind: "function", regex: /^(?:export\s+)?const\s+(\w+)\s*=\s*(?:async\s*)?\(/ },
  { kind: "class", regex: /^(?:export\s+)?class\s+(\w+)/ },
  { kind: "interface", regex: /^(?:export\s+)?interface\s+(\w+)/ },
  { kind: "type", regex: /^(?:export\s+)?type\s+(\w+)/ },
  { kind: "method", regex: /^\s+(?:async\s+)?(\w+)\s*\([^)]*\)\s*[:{]/ },
  { kind: "export", regex: /^export\s+(?:\{[^}]+\}|(?:default\s+)?(?:class|function|const|let|var|type|interface)\s+(\w+))/ },
];

const PY_PATTERNS: Array<{ kind: SymbolKind; regex: RegExp }> = [
  { kind: "function", regex: /^(?:async\s+)?def\s+(\w+)/ },
  { kind: "class", regex: /^class\s+(\w+)/ },
];

const GO_PATTERNS: Array<{ kind: SymbolKind; regex: RegExp }> = [
  { kind: "function", regex: /^func\s+(?:\([^)]*\)\s+)?(\w+)\s*\(/ },
  { kind: "method", regex: /^func\s+\([^)]+\)\s+(\w+)\s*\(/ },
  { kind: "type", regex: /^type\s+(\w+)\s+/ },
  { kind: "interface", regex: /^type\s+(\w+)\s+interface/ },
];

const RS_PATTERNS: Array<{ kind: SymbolKind; regex: RegExp }> = [
  { kind: "function", regex: /^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/ },
  { kind: "class", regex: /^(?:pub\s+)?struct\s+(\w+)/ },
  { kind: "type", regex: /^(?:pub\s+)?type\s+(\w+)/ },
  { kind: "interface", regex: /^(?:pub\s+)?trait\s+(\w+)/ },
];

function patternsForExt(ext: string): Array<{ kind: SymbolKind; regex: RegExp }> {
  if (ext === "py") return PY_PATTERNS;
  if (["ts", "tsx", "js", "jsx", "mts", "cts"].includes(ext)) return TS_PATTERNS;
  if (ext === "go") return GO_PATTERNS;
  if (ext === "rs") return RS_PATTERNS;
  return [];
}

/** Extract import/use/package header for AST context */
export function extractFileHeader(content: string, maxLines = 40): string {
  const lines = content.split("\n");
  const header: string[] = [];
  for (let i = 0; i < Math.min(lines.length, maxLines); i++) {
    const line = lines[i].trim();
    if (
      line.startsWith("import ") ||
      line.startsWith("from ") ||
      line.startsWith("use ") ||
      line.startsWith("package ") ||
      line.startsWith("#include") ||
      line.startsWith("export ") && line.includes(" from ") ||
      line === "" ||
      line.startsWith("//") ||
      line.startsWith("/*") ||
      line.startsWith("*")
    ) {
      header.push(lines[i]);
    } else if (header.length > 0 && !line.startsWith("@")) {
      break;
    }
  }
  return header.join("\n").trim();
}

export function extractSymbols(
  filePath: string,
  content: string
): Array<{ name: string; kind: SymbolKind; startLine: number; endLine: number; signature?: string }> {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  const patterns = patternsForExt(ext);

  if (!patterns.length) return [];

  const lines = content.split("\n");
  const symbols: Array<{ name: string; kind: SymbolKind; startLine: number; endLine: number; signature?: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const { kind, regex } of patterns) {
      const match = line.match(regex);
      if (match?.[1]) {
        const endLine = findBlockEnd(lines, i);
        symbols.push({
          name: match[1],
          kind,
          startLine: i + 1,
          endLine: endLine + 1,
          signature: line.trim().slice(0, 120),
        });
        break;
      }
    }
  }

  return symbols;
}

function findBlockEnd(lines: string[], start: number): number {
  let braceDepth = 0;
  let started = false;
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === "{") {
        braceDepth++;
        started = true;
      } else if (ch === "}") {
        braceDepth--;
        if (started && braceDepth <= 0) return i;
      }
    }
    if (!started && i > start && lines[i].trim() === "") return i - 1;
    if (i - start > 200) return i;
  }
  return Math.min(start + 30, lines.length - 1);
}

export function chunkFile(
  _filePath: string,
  content: string,
  symbols: ReturnType<typeof extractSymbols>
): Array<{ startLine: number; endLine: number; content: string; symbols: string[] }> {
  const header = extractFileHeader(content);
  const withHeader = (body: string) => (header ? `${header}\n\n${body}` : body);

  if (symbols.length === 0) {
    const lines = content.split("\n");
    const chunks: Array<{ startLine: number; endLine: number; content: string; symbols: string[] }> = [];
    const CHUNK = 80;
    for (let i = 0; i < lines.length; i += CHUNK) {
      const slice = lines.slice(i, i + CHUNK);
      chunks.push({
        startLine: i + 1,
        endLine: i + slice.length,
        content: slice.join("\n"),
        symbols: [],
      });
    }
    return chunks.slice(0, 20);
  }

  return symbols.map((s) => {
    const lines = content.split("\n");
    const slice = lines.slice(s.startLine - 1, s.endLine);
    return {
      startLine: s.startLine,
      endLine: s.endLine,
      content: withHeader(slice.join("\n").slice(0, 4000)),
      symbols: [s.name],
    };
  });
}
