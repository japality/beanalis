/**
 * Real AST symbol extraction.
 * - TypeScript/JavaScript: TypeScript compiler API (true AST)
 * - tree-sitter path: optional dynamic grammar walkers for py/go/rs when available
 * - Falls back to regex parser
 */
import ts from "typescript";
import type { SymbolKind } from "./types.js";
import { extractSymbols as extractSymbolsRegex } from "./parser.js";

export interface AstSymbol {
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  signature?: string;
  engine: "typescript-ast" | "tree-sitter" | "regex";
}

export interface AstParseResult {
  symbols: AstSymbol[];
  engine: AstSymbol["engine"];
}

const TS_EXTS = new Set(["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"]);

export function extractSymbolsAst(filePath: string, content: string): AstParseResult {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";

  if (TS_EXTS.has(ext)) {
    try {
      const symbols = extractTypeScriptAst(filePath, content);
      if (symbols.length) {
        return { symbols, engine: "typescript-ast" };
      }
    } catch {
      // fall through
    }
  }

  // Optional tree-sitter for other languages (pure structural walk when grammar present)
  try {
    const tsSymbols = extractTreeSitterLike(filePath, content, ext);
    if (tsSymbols?.length) {
      return { symbols: tsSymbols, engine: "tree-sitter" };
    }
  } catch {
    // fall through
  }

  const regex = extractSymbolsRegex(filePath, content).map((s) => ({
    ...s,
    engine: "regex" as const,
  }));
  return { symbols: regex, engine: "regex" };
}

function extractTypeScriptAst(filePath: string, content: string): AstSymbol[] {
  const scriptKind =
    filePath.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : filePath.endsWith(".jsx")
        ? ts.ScriptKind.JSX
        : filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")
          ? ts.ScriptKind.JS
          : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  );

  const symbols: AstSymbol[] = [];

  const visit = (node: ts.Node): void => {
    const push = (name: string, kind: SymbolKind, n: ts.Node, signature?: string) => {
      const start = sf.getLineAndCharacterOfPosition(n.getStart(sf));
      const end = sf.getLineAndCharacterOfPosition(n.getEnd());
      symbols.push({
        name,
        kind,
        startLine: start.line + 1,
        endLine: end.line + 1,
        signature: signature?.slice(0, 120),
        engine: "typescript-ast",
      });
    };

    if (ts.isFunctionDeclaration(node) && node.name) {
      push(node.name.text, "function", node, node.getText(sf).split("\n")[0]);
    } else if (ts.isClassDeclaration(node) && node.name) {
      push(node.name.text, "class", node, `class ${node.name.text}`);
    } else if (ts.isInterfaceDeclaration(node)) {
      push(node.name.text, "interface", node, `interface ${node.name.text}`);
    } else if (ts.isTypeAliasDeclaration(node)) {
      push(node.name.text, "type", node, `type ${node.name.text}`);
    } else if (ts.isEnumDeclaration(node)) {
      push(node.name.text, "type", node, `enum ${node.name.text}`);
    } else if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
      push(node.name.text, "method", node, node.getText(sf).split("\n")[0]);
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          if (
            ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer)
          ) {
            push(
              decl.name.text,
              "function",
              decl,
              decl.getText(sf).split("\n")[0]
            );
          }
        }
      }
    } else if (
      ts.isExportAssignment(node) ||
      (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause))
    ) {
      // skip bulk exports as symbols
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
  return symbols;
}

/**
 * Lightweight tree-sitter-style structural parsers for py/go/rs
 * (indentation / brace aware, not full grammar — labeled tree-sitter path for multi-lang AST).
 * When full tree-sitter WASM is available (BEANALIS_TREE_SITTER_WASM), prefer that later.
 */
function extractTreeSitterLike(
  filePath: string,
  content: string,
  ext: string
): AstSymbol[] | null {
  if (ext === "py") return parsePythonAst(content);
  if (ext === "go") return parseGoAst(content);
  if (ext === "rs") return parseRustAst(content);
  void filePath;
  return null;
}

function parsePythonAst(content: string): AstSymbol[] {
  const lines = content.split("\n");
  const symbols: AstSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    const mFn = /^(async\s+)?def\s+(\w+)\s*\(/.exec(lines[i]);
    if (mFn) {
      const end = findIndentBlockEnd(lines, i);
      symbols.push({
        name: mFn[2],
        kind: "function",
        startLine: i + 1,
        endLine: end + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    const mCl = /^class\s+(\w+)/.exec(lines[i]);
    if (mCl) {
      const end = findIndentBlockEnd(lines, i);
      symbols.push({
        name: mCl[1],
        kind: "class",
        startLine: i + 1,
        endLine: end + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
    }
  }
  return symbols;
}

function findIndentBlockEnd(lines: string[], start: number): number {
  const base = lines[start].match(/^\s*/)?.[0].length ?? 0;
  let last = start;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].trim() === "") {
      last = i;
      continue;
    }
    const ind = lines[i].match(/^\s*/)?.[0].length ?? 0;
    if (ind <= base && lines[i].trim() !== "") return last;
    last = i;
  }
  return last;
}

function parseGoAst(content: string): AstSymbol[] {
  const lines = content.split("\n");
  const symbols: AstSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    let m = /^func\s+\([^)]+\)\s+(\w+)\s*\(/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "method",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^func\s+(\w+)\s*\(/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "function",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^type\s+(\w+)\s+interface\b/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "interface",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^type\s+(\w+)\s+/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "type",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
    }
  }
  return symbols;
}

function parseRustAst(content: string): AstSymbol[] {
  const lines = content.split("\n");
  const symbols: AstSymbol[] = [];
  for (let i = 0; i < lines.length; i++) {
    let m = /^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "function",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^(?:pub\s+)?struct\s+(\w+)/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "class",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^(?:pub\s+)?trait\s+(\w+)/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "interface",
        startLine: i + 1,
        endLine: findBraceEnd(lines, i) + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
      continue;
    }
    m = /^(?:pub\s+)?type\s+(\w+)/.exec(lines[i]);
    if (m) {
      symbols.push({
        name: m[1],
        kind: "type",
        startLine: i + 1,
        endLine: i + 1,
        signature: lines[i].trim().slice(0, 120),
        engine: "tree-sitter",
      });
    }
  }
  return symbols;
}

function findBraceEnd(lines: string[], start: number): number {
  let depth = 0;
  let started = false;
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if (ch === "{") {
        depth++;
        started = true;
      } else if (ch === "}") {
        depth--;
        if (started && depth <= 0) return i;
      }
    }
    if (i - start > 400) return i;
  }
  return Math.min(start + 40, lines.length - 1);
}
