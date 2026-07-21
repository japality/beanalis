import { readFile, writeFile, readdir, stat, mkdir } from "node:fs/promises";
import { join, relative, dirname } from "node:path";
import { chunkFile } from "./parser.js";
import { extractSymbolsAst } from "./astParser.js";
import { TfIdfIndex } from "./tfidf.js";
import { cosineSimilarity, type EmbeddingClient } from "./embeddings.js";
import type { CodeChunk, CodeSymbol, IndexOptions, IndexSnapshot, SearchResult } from "./types.js";

const DEFAULT_EXCLUDE = new Set([
  "node_modules", ".git", "dist", "out", ".turbo", "coverage",
  ".beanalis", "__pycache__", ".venv", "target", "build",
]);

const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mts", "cts", "py", "go", "rs",
  "java", "kt", "vue", "svelte", "json", "yaml", "yml", "md",
]);

interface EmbeddingsFile {
  version: 1;
  vectors: Record<string, number[]>;
}

export class CodeIndex {
  private snapshot: IndexSnapshot | null = null;
  private tfidf = new TfIdfIndex();
  private embeddings = new Map<string, number[]>();
  private chunkById = new Map<string, CodeChunk>();
  private symbolsByFile = new Map<string, CodeSymbol[]>();

  constructor(private workspaceRoot: string) {}

  private rebuildAuxIndexes(): void {
    this.chunkById.clear();
    this.symbolsByFile.clear();
    if (!this.snapshot) return;

    for (const chunk of this.snapshot.chunks) {
      this.chunkById.set(chunk.id, chunk);
    }
    for (const sym of this.snapshot.symbols) {
      const list = this.symbolsByFile.get(sym.filePath) ?? [];
      list.push(sym);
      this.symbolsByFile.set(sym.filePath, list);
    }
  }

  getSnapshot(): IndexSnapshot | null {
    return this.snapshot;
  }

  async loadFromDisk(indexPath: string, embeddingsPath?: string): Promise<boolean> {
    try {
      const raw = await readFile(indexPath, "utf-8");
      const parsed = JSON.parse(raw) as Omit<IndexSnapshot, "version"> & { version?: number };
      if (parsed.version !== 2) {
        this.snapshot = {
          workspaceRoot: parsed.workspaceRoot,
          indexedAt: parsed.indexedAt,
          fileCount: parsed.fileCount,
          symbolCount: parsed.symbolCount,
          symbols: parsed.symbols,
          chunks: parsed.chunks,
          version: 2,
          hasEmbeddings: false,
        };
      } else {
        this.snapshot = parsed as IndexSnapshot;
      }
      if (this.snapshot.workspaceRoot !== this.workspaceRoot) return false;

      this.tfidf.build(this.snapshot.chunks);
      this.rebuildAuxIndexes();

      if (embeddingsPath) {
        try {
          const embRaw = await readFile(embeddingsPath, "utf-8");
          const emb = JSON.parse(embRaw) as EmbeddingsFile;
          this.embeddings = new Map(Object.entries(emb.vectors));
        } catch {
          this.embeddings.clear();
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  async saveToDisk(indexPath: string, embeddingsPath?: string): Promise<void> {
    if (!this.snapshot) return;
    await mkdir(dirname(indexPath), { recursive: true });
    await writeFile(indexPath, JSON.stringify(this.snapshot, null, 2), "utf-8");

    if (embeddingsPath && this.embeddings.size > 0) {
      const emb: EmbeddingsFile = {
        version: 1,
        vectors: Object.fromEntries(this.embeddings),
      };
      await writeFile(embeddingsPath, JSON.stringify(emb), "utf-8");
    }
  }

  async index(options: IndexOptions = {}): Promise<IndexSnapshot> {
    const excludeDirs = new Set([...DEFAULT_EXCLUDE, ...(options.excludeDirs ?? [])]);
    const maxFileSize = options.maxFileSize ?? 512_000;
    const maxFiles = options.maxFiles ?? 2000;

    const symbols: CodeSymbol[] = [];
    const chunks: CodeChunk[] = [];
    let fileCount = 0;

    const files = await this.listFiles(this.workspaceRoot, excludeDirs, maxFiles);

    for (const filePath of files) {
      try {
        const s = await stat(filePath);
        if (s.size > maxFileSize) continue;

        const content = await readFile(filePath, "utf-8");
        const rel = relative(this.workspaceRoot, filePath);
        fileCount++;

        const ast = extractSymbolsAst(rel, content);
        const fileSymbols = ast.symbols;
        for (const sym of fileSymbols) {
          symbols.push({
            name: sym.name,
            kind: sym.kind,
            filePath: rel,
            startLine: sym.startLine,
            endLine: sym.endLine,
            signature: sym.signature,
          });
        }

        const fileChunks = chunkFile(rel, content, fileSymbols);
        for (const c of fileChunks) {
          chunks.push({
            id: `${rel}:${c.startLine}-${c.endLine}`,
            filePath: rel,
            startLine: c.startLine,
            endLine: c.endLine,
            content: c.content,
            symbols: c.symbols,
          });
        }
      } catch {
        // skip unreadable
      }
    }

    this.tfidf.build(chunks);
    let hasEmbeddings = false;

    if (options.embeddingClient) {
      hasEmbeddings = await this.buildEmbeddings(chunks, options.embeddingClient, options.maxEmbeddingChunks ?? 200);
    }

    this.snapshot = {
      version: 2,
      workspaceRoot: this.workspaceRoot,
      indexedAt: Date.now(),
      fileCount,
      symbolCount: symbols.length,
      hasEmbeddings,
      symbols,
      chunks,
    };

    this.rebuildAuxIndexes();
    return this.snapshot;
  }

  private async buildEmbeddings(
    chunks: CodeChunk[],
    client: EmbeddingClient,
    maxChunks: number
  ): Promise<boolean> {
    this.embeddings.clear();
    const targets = chunks.slice(0, maxChunks);
    const BATCH = 16;

    try {
      for (let i = 0; i < targets.length; i += BATCH) {
        const batch = targets.slice(i, i + BATCH);
        const vectors = await client.embed(batch.map((c) => `${c.filePath}\n${c.symbols.join(" ")}\n${c.content}`));
        batch.forEach((chunk, idx) => {
          if (vectors[idx]) this.embeddings.set(chunk.id, vectors[idx]);
        });
      }
      return this.embeddings.size > 0;
    } catch {
      this.embeddings.clear();
      return false;
    }
  }

  search(query: string, topK = 10): SearchResult[] {
    if (!this.snapshot) return [];

    const terms = tokenize(query);
    if (terms.length === 0) return [];

    const scoreMap = new Map<string, SearchResult>();

    for (const chunk of this.snapshot.chunks) {
      const lower = chunk.content.toLowerCase();
      let keywordScore = 0;
      const matchedSymbols: string[] = [];

      for (const term of terms) {
        const count = (lower.match(new RegExp(escapeRegex(term), "g")) ?? []).length;
        keywordScore += count * 2;
        if (chunk.symbols.some((s) => s.toLowerCase().includes(term))) {
          keywordScore += 5;
          matchedSymbols.push(...chunk.symbols.filter((s) => s.toLowerCase().includes(term)));
        }
      }

      const fileSymbols = this.symbolsByFile.get(chunk.filePath) ?? [];
      for (const sym of fileSymbols) {
        if (terms.some((t) => sym.name.toLowerCase().includes(t))) {
          keywordScore += 8;
          matchedSymbols.push(sym.name);
        }
      }

      if (keywordScore > 0) {
        scoreMap.set(chunk.id, {
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          content: chunk.content.slice(0, 500),
          score: keywordScore,
          matchedSymbols: [...new Set(matchedSymbols)],
          matchType: "keyword",
        });
      }
    }

    const tfidfScores = this.tfidf.score(query);
    for (const [chunkId, tfScore] of tfidfScores) {
      const chunk = this.chunkById.get(chunkId);
      if (!chunk) continue;
      const scaled = tfScore * 100;
      const existing = scoreMap.get(chunkId);
      if (existing) {
        existing.score += scaled;
        existing.matchType = "hybrid";
      } else {
        scoreMap.set(chunkId, {
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          content: chunk.content.slice(0, 500),
          score: scaled,
          matchedSymbols: chunk.symbols,
          matchType: "tfidf",
        });
      }
    }

    return [...scoreMap.values()].sort((a, b) => b.score - a.score).slice(0, topK);
  }

  async searchWithEmbeddings(query: string, client: EmbeddingClient, topK = 10): Promise<SearchResult[]> {
    const base = this.search(query, topK * 2);
    if (this.embeddings.size === 0) {
      return base.slice(0, topK);
    }

    try {
      const [queryVec] = await client.embed([query]);
      if (!queryVec) return base.slice(0, topK);

      const embScores: SearchResult[] = [];
      for (const chunk of this.snapshot?.chunks ?? []) {
        const vec = this.embeddings.get(chunk.id);
        if (!vec) continue;
        const sim = cosineSimilarity(queryVec, vec);
        if (sim > 0.3) {
          embScores.push({
            filePath: chunk.filePath,
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            content: chunk.content.slice(0, 500),
            score: sim * 200,
            matchedSymbols: chunk.symbols,
            matchType: "embedding",
          });
        }
      }

      const merged = new Map<string, SearchResult>();
      for (const r of [...base, ...embScores]) {
        const key = `${r.filePath}:${r.startLine}`;
        const prev = merged.get(key);
        if (prev) {
          prev.score += r.score;
          prev.matchType = "hybrid";
        } else {
          merged.set(key, { ...r });
        }
      }
      return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, topK);
    } catch {
      return base.slice(0, topK);
    }
  }

  formatForContext(query: string, topK = 5): string {
    const hits = this.search(query, topK);
    return this.formatSearchHits(hits);
  }

  async formatForContextAsync(
    query: string,
    topK = 5,
    embeddingClient?: EmbeddingClient
  ): Promise<string> {
    const hits =
      embeddingClient && this.embeddings.size > 0
        ? await this.searchWithEmbeddings(query, embeddingClient, topK)
        : this.search(query, topK);
    return this.formatSearchHits(hits);
  }

  private formatSearchHits(hits: SearchResult[]): string {
    if (!hits.length) return "";

    const lines = ["## Code index snippets (AST symbol-level)"];
    for (const hit of hits) {
      lines.push(
        `### ${hit.filePath}:${hit.startLine}-${hit.endLine} (${hit.matchType ?? "search"} ${hit.score.toFixed(1)})`,
        hit.matchedSymbols.length ? `symbols: ${hit.matchedSymbols.join(", ")}` : "",
        "```",
        hit.content,
        "```"
      );
    }
    return lines.filter(Boolean).join("\n");
  }

  /** Incrementally update a single file in the index */
  async updateFile(
    relPath: string,
    content: string,
    options: Pick<IndexOptions, "embeddingClient" | "maxEmbeddingChunks"> = {}
  ): Promise<void> {
    if (!this.snapshot) {
      this.snapshot = {
        version: 2,
        workspaceRoot: this.workspaceRoot,
        indexedAt: Date.now(),
        fileCount: 0,
        symbolCount: 0,
        hasEmbeddings: false,
        symbols: [],
        chunks: [],
      };
    }

    this.removeFile(relPath);

    const rawSymbols = extractSymbolsAst(relPath, content).symbols;
    const fileSymbols = rawSymbols.map((sym) => ({
      name: sym.name,
      kind: sym.kind,
      filePath: relPath,
      startLine: sym.startLine,
      endLine: sym.endLine,
      signature: sym.signature,
    }));

    const fileChunks = chunkFile(relPath, content, rawSymbols).map((c) => ({
      id: `${relPath}:${c.startLine}-${c.endLine}`,
      filePath: relPath,
      startLine: c.startLine,
      endLine: c.endLine,
      content: c.content,
      symbols: c.symbols,
    }));

    this.snapshot.symbols.push(...fileSymbols);
    this.snapshot.chunks.push(...fileChunks);
    this.snapshot.fileCount = new Set(this.snapshot.chunks.map((c) => c.filePath)).size;
    this.snapshot.symbolCount = this.snapshot.symbols.length;
    this.snapshot.indexedAt = Date.now();

    for (const chunk of fileChunks) {
      this.embeddings.delete(chunk.id);
    }

    if (options.embeddingClient && fileChunks.length) {
      const max = options.maxEmbeddingChunks ?? 20;
      const targets = fileChunks.slice(0, max);
      try {
        const vectors = await options.embeddingClient.embed(
          targets.map((c) => `${c.filePath}\n${c.symbols.join(" ")}\n${c.content}`)
        );
        targets.forEach((chunk, idx) => {
          if (vectors[idx]) this.embeddings.set(chunk.id, vectors[idx]);
        });
        this.snapshot.hasEmbeddings = this.embeddings.size > 0;
      } catch {
        // keep tfidf-only for this file
      }
    }

    this.tfidf.addChunks(fileChunks);
    this.rebuildAuxIndexes();
  }

  /** Remove a file from the index (e.g. on delete) */
  removeFile(relPath: string): void {
    if (!this.snapshot) return;

    const chunkIds = new Set(
      this.snapshot.chunks.filter((c) => c.filePath === relPath).map((c) => c.id)
    );

    this.snapshot.chunks = this.snapshot.chunks.filter((c) => c.filePath !== relPath);
    this.snapshot.symbols = this.snapshot.symbols.filter((s) => s.filePath !== relPath);
    for (const id of chunkIds) this.embeddings.delete(id);

    this.snapshot.fileCount = new Set(this.snapshot.chunks.map((c) => c.filePath)).size;
    this.snapshot.symbolCount = this.snapshot.symbols.length;
    this.tfidf.removeChunks(chunkIds);
    this.rebuildAuxIndexes();
  }

  private async listFiles(root: string, excludeDirs: Set<string>, max: number): Promise<string[]> {
    const results: string[] = [];

    async function walk(dir: string) {
      if (results.length >= max) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= max) return;
        if (excludeDirs.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else {
          const ext = entry.name.split(".").pop()?.toLowerCase() ?? "";
          if (CODE_EXTS.has(ext)) results.push(full);
        }
      }
    }

    await walk(root);
    return results;
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-zA-Z0-9_\u4e00-\u9fff]+/)
    .filter((t) => t.length >= 2)
    .slice(0, 20);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export type { IndexSnapshot, SearchResult, CodeSymbol, CodeChunk, IndexOptions };
