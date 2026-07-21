import type { CodeChunk } from "./types.js";

export class TfIdfIndex {
  private docFreq = new Map<string, number>();
  private docVectors: Array<{ chunkId: string; vector: Map<string, number>; norm: number }> = [];
  private chunkTermsById = new Map<string, Map<string, number>>();
  private totalDocs = 0;

  build(chunks: CodeChunk[]): void {
    this.docFreq.clear();
    this.docVectors = [];
    this.chunkTermsById.clear();
    this.totalDocs = chunks.length;

    const rawDocs = chunks.map((chunk) => ({
      chunkId: chunk.id,
      terms: chunkTerms(chunk),
    }));

    for (const doc of rawDocs) {
      this.chunkTermsById.set(doc.chunkId, doc.terms);
      for (const term of doc.terms.keys()) {
        this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1);
      }
    }

    for (const doc of rawDocs) {
      const { vector, norm } = vectorForTerms(doc.terms, this.docFreq, this.totalDocs);
      this.docVectors.push({ chunkId: doc.chunkId, vector, norm });
    }
  }

  /** Incrementally drop chunks (e.g. one file removed) without full rebuild. */
  removeChunks(chunkIds: Iterable<string>): void {
    for (const chunkId of chunkIds) {
      const terms = this.chunkTermsById.get(chunkId);
      if (!terms) continue;
      for (const term of terms.keys()) {
        const next = (this.docFreq.get(term) ?? 0) - 1;
        if (next <= 0) this.docFreq.delete(term);
        else this.docFreq.set(term, next);
      }
      this.chunkTermsById.delete(chunkId);
    }
    const drop = new Set(chunkIds);
    this.docVectors = this.docVectors.filter((d) => !drop.has(d.chunkId));
    this.totalDocs = this.docVectors.length;
  }

  /** Incrementally add chunks; call removeChunks first when replacing a file. */
  addChunks(chunks: CodeChunk[]): void {
    if (!chunks.length) return;

    for (const chunk of chunks) {
      const terms = chunkTerms(chunk);
      this.chunkTermsById.set(chunk.id, terms);
      for (const term of terms.keys()) {
        this.docFreq.set(term, (this.docFreq.get(term) ?? 0) + 1);
      }
    }

    this.totalDocs += chunks.length;
    for (const chunk of chunks) {
      const terms = this.chunkTermsById.get(chunk.id)!;
      const { vector, norm } = vectorForTerms(terms, this.docFreq, this.totalDocs);
      this.docVectors.push({ chunkId: chunk.id, vector, norm });
    }
  }

  score(query: string): Map<string, number> {
    const qTerms = termFreq(tokenize(query));
    const qVector = new Map<string, number>();
    let qNorm = 0;

    for (const [term, tf] of qTerms) {
      const df = this.docFreq.get(term) ?? 0;
      if (df === 0) continue;
      const idf = Math.log((this.totalDocs + 1) / (df + 1)) + 1;
      const weight = tf * idf;
      qVector.set(term, weight);
      qNorm += weight * weight;
    }
    qNorm = Math.sqrt(qNorm) || 1;

    const scores = new Map<string, number>();
    for (const doc of this.docVectors) {
      let dot = 0;
      for (const [term, qWeight] of qVector) {
        dot += qWeight * (doc.vector.get(term) ?? 0);
      }
      const cosine = dot / (qNorm * doc.norm);
      if (cosine > 0) scores.set(doc.chunkId, cosine);
    }
    return scores;
  }
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-zA-Z0-9_\u4e00-\u9fff]+/)
    .filter((t) => t.length >= 2);
}

function termFreq(terms: string[]): Map<string, number> {
  const freq = new Map<string, number>();
  for (const t of terms) {
    freq.set(t, (freq.get(t) ?? 0) + 1);
  }
  return freq;
}

function chunkTerms(chunk: CodeChunk): Map<string, number> {
  const text = `${chunk.symbols.join(" ")} ${chunk.content} ${chunk.filePath}`;
  return termFreq(tokenize(text));
}

function vectorForTerms(
  terms: Map<string, number>,
  docFreq: Map<string, number>,
  totalDocs: number
): { vector: Map<string, number>; norm: number } {
  const vector = new Map<string, number>();
  let norm = 0;
  for (const [term, tf] of terms) {
    const df = docFreq.get(term) ?? 1;
    const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
    const weight = tf * idf;
    vector.set(term, weight);
    norm += weight * weight;
  }
  return { vector, norm: Math.sqrt(norm) || 1 };
}
