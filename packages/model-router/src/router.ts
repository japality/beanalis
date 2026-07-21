import type {
  ChatOptions,
  Message,
  ModelResponse,
  RoutingRule,
  StreamEvent,
  TaskType,
  TokenUsage,
} from "@beanalis/shared-types";
import { OpenAICompatibleProvider } from "./openai-provider.js";

export interface ModelRouterOptions {
  apiBase: string;
  apiKey: string;
  defaultModel?: string;
  routing?: RoutingRule[];
  ollamaApiBase?: string;
  ollamaApiKey?: string;
  ollamaDefaultModel?: string;
  ollamaFallback?: boolean;
}

export interface RouteDecision {
  model: string;
  taskType: TaskType;
  reason: string;
}

export class ModelRouter {
  private provider: OpenAICompatibleProvider;
  private ollama?: OpenAICompatibleProvider;
  private ollamaDefaultModel: string;
  private ollamaFallback: boolean;
  private routing: RoutingRule[];
  private defaultModel: string;

  constructor(options: ModelRouterOptions) {
    this.defaultModel = options.defaultModel ?? "qwen3.8-max-preview";
    this.ollamaDefaultModel = options.ollamaDefaultModel ?? "llama3.2";
    this.ollamaFallback = options.ollamaFallback ?? false;
    this.routing = options.routing ?? DEFAULT_ROUTING;
    this.provider = new OpenAICompatibleProvider({
      apiBase: options.apiBase,
      apiKey: options.apiKey,
      defaultModel: this.defaultModel,
    });
    if (options.ollamaApiBase) {
      this.ollama = new OpenAICompatibleProvider({
        name: "ollama",
        apiBase: options.ollamaApiBase,
        apiKey: options.ollamaApiKey ?? "ollama",
        defaultModel: this.ollamaDefaultModel,
      });
    }
  }

  private resolveProvider(model: string): { provider: OpenAICompatibleProvider; model: string } {
    if (model.startsWith("ollama/") || model.startsWith("local/")) {
      if (!this.ollama) throw new Error("Ollama not configured — enable beanalis.enableOllama in settings");
      return { provider: this.ollama, model: model.replace(/^(ollama|local)\//, "") };
    }
    return { provider: this.provider, model };
  }

  getOllamaDefaultModel(): string {
    return this.ollamaDefaultModel;
  }

  hasOllama(): boolean {
    return !!this.ollama;
  }

  setRouting(rules: RoutingRule[]): void {
    this.routing = rules;
  }

  resolveTaskType(input: string, hints?: { hasSelection?: boolean; isTerminal?: boolean }): TaskType {
    const lower = input.toLowerCase();

    if (/\b(screenshot|screen.?shot|image|ui.?mock|figma|vision)\b/i.test(lower)) {
      return "vision";
    }
    // Long-horizon / architecture → Kimi-class reasoning (see routing.config.yaml)
    if (
      /\b(architecture|architect|system design|monorepo|microservice|cross.?file|workspace.?wide|whole.?repo|long.?horizon)\b/i.test(
        lower
      )
    ) {
      return "reasoning";
    }
    if (
      /\b(stack trace|root cause|deep debug|memory leak|race condition|heisenbug)\b/i.test(
        lower
      )
    ) {
      return "reasoning";
    }
    if (/\b(refactor|rename across|extract module|large.?scale)\b/i.test(lower)) {
      return "refactoring";
    }
    // Simple shell one-liners → fast/cheap model pool (before test keyword)
    if (
      hints?.isTerminal ||
      (/^(pnpm|npm|yarn|git|python3?|node)\s+\S+/i.test(input.trim()) && input.length < 120)
    ) {
      return "fast";
    }
    if (
      /\b(unit test|unit tests|write tests?|generate tests?|jest|pytest)\b/i.test(lower) &&
      !/^(pnpm|npm|yarn)\s+(test|run)\b/i.test(input.trim())
    ) {
      return "test_generation";
    }
    if (/\b(review|audit|security)\b/i.test(lower)) return "code_review";
    if (/\b(fix|bug|error|debug)\b/.test(lower)) return "debugging";
    if (/\b(implement|create|write|generate)\b/.test(lower)) return "code_generation";
    if (/\b(curl|npm|pnpm|git|docker|kubectl|bash|sh)\b/.test(lower) && input.length < 200) {
      return "debugging";
    }
    if (hints?.hasSelection && input.length < 200) return "code_completion";
    if (input.length > 2000) return "reasoning";
    if (input.length < 80) return "fast";
    return "chat";
  }

  route(taskType: TaskType): RouteDecision {
    const rule = this.routing.find((r) => r.taskType === taskType);
    if (!rule) {
      return { model: this.defaultModel, taskType, reason: "default fallback" };
    }
    return {
      model: rule.primary,
      taskType,
      reason: rule.description ?? `routed by task type: ${taskType}`,
    };
  }

  getModelCandidates(taskType: TaskType): string[] {
    const rule = this.routing.find((r) => r.taskType === taskType);
    const primary = rule?.primary ?? this.defaultModel;
    const fallbacks = rule?.fallback ?? [];
    return [...new Set([primary, ...fallbacks, this.defaultModel])];
  }

  async *streamWithFallback(
    messages: Message[],
    options: ChatOptions & {
      taskHint?: string;
      hasSelection?: boolean;
      isTerminal?: boolean;
    } = {}
  ): AsyncIterable<StreamEvent & { route?: RouteDecision; modelUsed?: string }> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const input = options.taskHint ?? lastUser?.content ?? "";
    const taskType = this.resolveTaskType(input, {
      hasSelection: options.hasSelection,
      isTerminal: options.isTerminal,
    });
    const route = this.route(taskType);
    const candidates = this.getModelCandidates(taskType);

    let lastError: Error | undefined;
    let producedAny = false;
    for (const model of candidates) {
      lastError = undefined;
      try {
        const attemptRoute: RouteDecision = {
          ...route,
          model,
          reason: model === route.model ? route.reason : `fallback → ${model}`,
        };
        yield { type: "text", delta: "", route: attemptRoute, modelUsed: model };

        for await (const event of this.stream(messages, { ...options, model })) {
          if (event.type === "error") {
            lastError = event.error;
            break;
          }
          if (event.type === "text" && event.delta) {
            producedAny = true;
          }
          yield { ...event, modelUsed: model };
        }
        if (!lastError) return;
        if (producedAny) break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (lastError.name === "AbortError") throw lastError;
        if (producedAny) break;
      }
    }

    if (!producedAny && this.ollamaFallback && this.ollama) {
      const localModel = `ollama/${this.ollamaDefaultModel}`;
      try {
        yield {
          type: "text",
          delta: "",
          route: { ...route, model: localModel, reason: "cloud failed → local Ollama" },
          modelUsed: localModel,
        };
        for await (const event of this.stream(messages, { ...options, model: localModel })) {
          if (event.type === "error") {
            lastError = event.error;
            break;
          }
          if (event.type === "text" && event.delta) {
            producedAny = true;
          }
          yield { ...event, modelUsed: localModel };
        }
        if (!lastError) return;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    yield { type: "error", error: lastError ?? new Error("All models failed") };
  }

  async selectModel(input: string, hints?: { hasSelection?: boolean; isTerminal?: boolean }): Promise<RouteDecision> {
    const taskType = this.resolveTaskType(input, hints);
    return this.route(taskType);
  }

  async chat(messages: Message[], options: ChatOptions = {}): Promise<ModelResponse> {
    const model = options.model ?? this.defaultModel;
    const { provider, model: resolved } = this.resolveProvider(model);
    return provider.chat(messages, { ...options, model: resolved });
  }

  async chatWithRouting(
    messages: Message[],
    options: ChatOptions & { taskHint?: string; hasSelection?: boolean; isTerminal?: boolean } = {}
  ): Promise<ModelResponse & { route: RouteDecision }> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const input = options.taskHint ?? lastUser?.content ?? "";
    const route = await this.selectModel(input, {
      hasSelection: options.hasSelection,
      isTerminal: options.isTerminal,
    });

    const candidates = options.model
      ? [options.model]
      : this.getModelCandidates(route.taskType);

    let lastError: Error | undefined;
    for (const model of candidates) {
      try {
        const resolved = this.resolveProvider(model);
        const response = await resolved.provider.chat(messages, {
          ...options,
          model: resolved.model,
        });
        return {
          ...response,
          route: {
            ...route,
            model: response.model || model,
            reason:
              model === route.model
                ? route.reason
                : `failover → ${model} (after error)`,
          },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (lastError.name === "AbortError") throw lastError;
      }
    }

    if (this.ollamaFallback && this.ollama) {
      try {
        const localModel = this.ollamaDefaultModel;
        const response = await this.ollama.chat(messages, {
          ...options,
          model: localModel,
        });
        return {
          ...response,
          route: {
            ...route,
            model: `ollama/${localModel}`,
            reason: "cloud failed → local Ollama",
          },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError ?? new Error("All models failed");
  }

  async *stream(messages: Message[], options: ChatOptions = {}): AsyncIterable<StreamEvent> {
    const model = options.model ?? this.defaultModel;
    const { provider, model: resolved } = this.resolveProvider(model);
    yield* provider.stream(messages, { ...options, model: resolved });
  }

  /**
   * Streaming with the same failover chain as chatWithRouting: if a candidate
   * fails before producing any content, the next candidate is tried. Once
   * partial output has been emitted, the error is surfaced instead of
   * concatenating another model's stream onto it.
   */
  async *streamWithRouting(
    messages: Message[],
    options: ChatOptions & { taskHint?: string; hasSelection?: boolean; isTerminal?: boolean } = {}
  ): AsyncIterable<StreamEvent & { route?: RouteDecision }> {
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const input = options.taskHint ?? lastUser?.content ?? "";
    const route = await this.selectModel(input, {
      hasSelection: options.hasSelection,
      isTerminal: options.isTerminal,
    });

    const candidates = options.model
      ? [options.model]
      : this.getModelCandidates(route.taskType);

    let lastError: Error | undefined;
    for (const model of candidates) {
      lastError = undefined;
      const attemptRoute: RouteDecision = {
        ...route,
        model,
        reason: model === route.model ? route.reason : `failover → ${model} (stream)`,
      };
      yield { type: "text", delta: "", route: attemptRoute } as StreamEvent & {
        route: RouteDecision;
      };

      // True once this candidate emitted real content — after that point
      // switching models would corrupt the visible output.
      let produced = false;
      try {
        const resolved = this.resolveProvider(model);
        for await (const event of resolved.provider.stream(messages, {
          ...options,
          model: resolved.model,
        })) {
          if (event.type === "error") {
            lastError = event.error;
            break;
          }
          if ((event.type === "text" && event.delta) || event.type === "tool_call") {
            produced = true;
          }
          yield event;
        }
        if (!lastError) return;
        if (produced) break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (lastError.name === "AbortError") throw lastError;
        if (produced) break;
      }
    }

    yield { type: "error", error: lastError ?? new Error("All models failed") };
  }

  sumUsage(steps: Array<{ usage?: TokenUsage }>): TokenUsage | undefined {
    let prompt = 0;
    let completion = 0;
    let hasUsage = false;
    for (const step of steps) {
      if (!step.usage) continue;
      hasUsage = true;
      prompt += step.usage.promptTokens;
      completion += step.usage.completionTokens;
    }
    if (!hasUsage) return undefined;
    return { promptTokens: prompt, completionTokens: completion, totalTokens: prompt + completion };
  }
}

const DEFAULT_MODEL = "qwen3.8-max-preview";

export const DEFAULT_ROUTING: RoutingRule[] = [
  {
    taskType: "code_generation",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Code generation",
  },
  {
    taskType: "code_completion",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Code completion",
  },
  {
    taskType: "code_review",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Code review",
  },
  {
    taskType: "refactoring",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Refactoring",
  },
  {
    taskType: "debugging",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Debugging",
  },
  {
    taskType: "test_generation",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Test generation",
  },
  {
    taskType: "reasoning",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Reasoning",
  },
  {
    taskType: "vision",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Vision",
  },
  {
    taskType: "fast",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "Quick Q&A",
  },
  {
    taskType: "chat",
    primary: DEFAULT_MODEL,
    fallback: [DEFAULT_MODEL],
    description: "General chat",
  },
];
