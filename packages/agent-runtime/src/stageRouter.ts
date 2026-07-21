import type { TaskScale } from "./taskPlaybook.js";

export interface CompareLikeResult {
  content: string;
  error?: string;
  model?: string;
}

export type PipelineStage = "compare" | "synthesize" | "execute" | "verify_fix" | "chat";

export interface StageRouterConfig {
  defaultModel: string;
  compareModels: string[];
  synthesizerModel: string;
  fallbackModels: string[];
  taskScale?: TaskScale;
}

export interface StageRoute {
  stage: PipelineStage;
  model: string;
  candidates: string[];
  reason: string;
}

export function resolveStageRoute(stage: PipelineStage, cfg: StageRouterConfig): StageRoute {
  const fallbacks = cfg.fallbackModels.filter(Boolean);
  const compare = cfg.compareModels.filter(Boolean);

  switch (stage) {
    case "compare":
      return {
        stage,
        model: compare[0] ?? cfg.defaultModel,
        candidates: compare.length ? compare : [cfg.defaultModel],
        reason: "compare pool",
      };
    case "synthesize":
      return {
        stage,
        model: cfg.synthesizerModel,
        candidates: [cfg.synthesizerModel, ...fallbacks],
        reason: "synthesizer",
      };
    case "execute":
      if (cfg.taskScale === "quick") {
        return {
          stage,
          model: cfg.defaultModel,
          candidates: [cfg.defaultModel, ...fallbacks],
          reason: "quick execute",
        };
      }
      if (cfg.taskScale === "project") {
        return {
          stage,
          model: cfg.defaultModel,
          candidates: [cfg.defaultModel, cfg.synthesizerModel, ...fallbacks],
          reason: "project execute",
        };
      }
      return {
        stage,
        model: cfg.synthesizerModel,
        candidates: [cfg.synthesizerModel, cfg.defaultModel, ...fallbacks],
        reason: "consensus execute",
      };
    case "verify_fix":
      return {
        stage,
        model: cfg.defaultModel,
        candidates: [cfg.defaultModel, ...fallbacks],
        reason: "verify fix",
      };
    case "chat":
      return {
        stage,
        model: cfg.defaultModel,
        candidates: [cfg.defaultModel, ...fallbacks],
        reason: "chat",
      };
  }
}

function normalizeCompareContent(content: string): string {
  return content.trim().replace(/\s+/g, " ");
}

/** Stable semantic fingerprint for consensus dedup. */
export function contentFingerprint(content: string): string {
  const n = normalizeCompareContent(content);
  let h = 5381;
  for (let i = 0; i < n.length; i++) {
    h = ((h << 5) + h) ^ n.charCodeAt(i);
  }
  return (h >>> 0).toString(36);
}

/** True when all successful compare outputs match — skip synthesizer. */
export function shouldSkipSynthesis(results: CompareLikeResult[]): boolean {
  const ok = results.filter((r) => !r.error && r.content.trim());
  if (ok.length < 2) return false;
  const first = contentFingerprint(ok[0]!.content);
  return ok.every((r) => contentFingerprint(r.content) === first);
}

export function pickConsensusContent(results: CompareLikeResult[]): string {
  const ok = results.find((r) => !r.error && r.content.trim());
  return ok?.content.trim() ?? "";
}

export function buildModelChain(
  primary: string | undefined,
  fallbacks: string[],
  opts?: { skipPrimary?: boolean }
): string[] {
  const chain = [primary, ...fallbacks.filter((m) => m && m !== primary)].filter(Boolean) as string[];
  if (opts?.skipPrimary && chain.length > 1) return chain.slice(1);
  return chain;
}
