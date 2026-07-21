import type { ModelRouter } from "@beanalis/model-router";
import {
  shouldSkipSynthesis,
  pickConsensusContent,
} from "./stageRouter.js";

export interface CompareModelResult {
  model: string;
  content: string;
  ms: number;
  tokens?: number;
  error?: string;
}

export interface ConsensusPlan {
  task: string;
  compareResults: CompareModelResult[];
  synthesis: string;
  synthesizerModel: string;
  executionPrompt: string;
}

export interface ConsensusOptions {
  compareModels: string[];
  synthesizerModel: string;
  maxTokens?: number;
  onProgress?: (phase: "compare" | "synthesize", message: string) => void;
}

function buildSynthesisPrompt(task: string, results: CompareModelResult[]): string {
  const blocks = results
    .map((r) => {
      if (r.error) return `### ${r.model}\n[error] ${r.error}`;
      return `### ${r.model}\n${r.content}`;
    })
    .join("\n\n");

  return `User task:
${task}

Opinions from multiple models:

${blocks}

As lead orchestrator, synthesize the above and output:
1) **Decision summary** (2-4 sentences)
2) **Step-by-step execution plan** (numbered list; each step actionable and verifiable for a coding agent)

Requirements: do not ask the user to continue; give the final plan directly.`;
}

export async function runConsensusPlan(
  router: ModelRouter,
  task: string,
  options: ConsensusOptions
): Promise<ConsensusPlan> {
  const models = options.compareModels.length
    ? options.compareModels
    : ["qwen3.8-max-preview"];

  options.onProgress?.("compare", `Comparing ${models.length} models…`);

  const compareResults = await Promise.all(
    models.map(async (model) => {
      const start = Date.now();
      try {
        const res = await router.chat([{ role: "user", content: task }], {
          model,
          maxTokens: options.maxTokens ?? 2048,
          temperature: 0.3,
        });
        return {
          model,
          content: res.content,
          ms: Date.now() - start,
          tokens: res.usage?.totalTokens,
        };
      } catch (err) {
        return {
          model,
          content: "",
          ms: Date.now() - start,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    })
  );

  let synthesis: string;
  let synthesizerModel = options.synthesizerModel;

  if (shouldSkipSynthesis(compareResults)) {
    options.onProgress?.("synthesize", "Compare results identical — skip synthesizer");
    synthesis = pickConsensusContent(compareResults);
    synthesizerModel = compareResults.find((r) => !r.error)?.model ?? options.synthesizerModel;
  } else {
    options.onProgress?.("synthesize", `Synthesizing with ${options.synthesizerModel}…`);

    const synthesisRes = await router.chat(
      [{ role: "user", content: buildSynthesisPrompt(task, compareResults) }],
      {
        model: options.synthesizerModel,
        maxTokens: 4096,
        temperature: 0.2,
      }
    );
    synthesis = synthesisRes.content;
  }

  const executionPrompt = `${task}

[Multi-model consensus execution plan — synthesized by ${synthesizerModel}]
${synthesis}

Execute autonomously per the plan above until deliverable; do not ask the user to continue.`;

  return {
    task,
    compareResults,
    synthesis,
    synthesizerModel,
    executionPrompt,
  };
}
