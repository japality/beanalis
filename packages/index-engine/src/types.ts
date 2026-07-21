export type SymbolKind =
  | "function"
  | "class"
  | "method"
  | "interface"
  | "type"
  | "variable"
  | "export"
  | "other";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  signature?: string;
}

export interface CodeChunk {
  id: string;
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  symbols: string[];
}

export interface IndexSnapshot {
  version: 2;
  workspaceRoot: string;
  indexedAt: number;
  fileCount: number;
  symbolCount: number;
  hasEmbeddings: boolean;
  symbols: CodeSymbol[];
  chunks: CodeChunk[];
}

export interface SearchResult {
  filePath: string;
  startLine: number;
  endLine: number;
  content: string;
  score: number;
  matchedSymbols: string[];
  matchType?: "keyword" | "tfidf" | "embedding" | "hybrid";
}

export interface IndexOptions {
  includePatterns?: string[];
  excludeDirs?: string[];
  maxFileSize?: number;
  maxFiles?: number;
  embeddingClient?: import("./embeddings.js").EmbeddingClient;
  maxEmbeddingChunks?: number;
}
