import type {
  ChatOptions,
  Message,
  ModelResponse,
  StreamEvent,
  ToolCall,
  ToolDefinition,
} from "@beanalis/shared-types";

export interface OpenAIProviderOptions {
  name?: string;
  apiBase: string;
  apiKey: string;
  defaultModel?: string;
}

/** Default request deadlines — a hung connection must never stall a run forever. */
const CHAT_TIMEOUT_MS = 180_000;
const STREAM_TIMEOUT_MS = 300_000;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

interface OpenAIChatCompletion {
  id: string;
  model: string;
  choices: Array<{
    message: {
      role: string;
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

interface OpenAIStreamChunk {
  id: string;
  model: string;
  choices: Array<{
    delta: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: OpenAIChatCompletion["usage"];
}

function toOpenAIMessages(messages: Message[]) {
  return messages.map((m) => {
    if (m.role === "tool") {
      return {
        role: "tool" as const,
        content: m.content,
        tool_call_id: m.toolCallId,
      };
    }
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant" as const,
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments),
          },
        })),
      };
    }
    return { role: m.role, content: m.content };
  });
}

function parseToolCallArgs(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || "{}") as Record<string, unknown>;
  } catch {
    // Malformed JSON from the model — surfaced to the runtime via this marker
    // so the tool call is rejected with corrective feedback instead of
    // executing with garbage arguments.
    return { raw };
  }
}

function parseToolCalls(
  raw?: OpenAIChatCompletion["choices"][0]["message"]["tool_calls"]
): ToolCall[] {
  if (!raw?.length) return [];
  return raw.map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    arguments: parseToolCallArgs(tc.function.arguments),
  }));
}

/** Combine the caller's abort signal with our own deadline, tracking which fired. */
function timeoutSignal(userSignal: AbortSignal | undefined, ms: number): {
  signal: AbortSignal;
  timedOut: () => boolean;
  clear: () => void;
} {
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    controller.abort();
  }, ms);
  const onUserAbort = () => controller.abort();
  if (userSignal?.aborted) {
    controller.abort();
  } else {
    userSignal?.addEventListener("abort", onUserAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => fired,
    clear: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

export class OpenAICompatibleProvider {
  readonly name: string;
  private apiBase: string;
  private apiKey: string;
  private defaultModel: string;

  constructor(options: OpenAIProviderOptions) {
    this.name = options.name ?? "bailian";
    this.apiBase = options.apiBase.replace(/\/$/, "");
    this.apiKey = options.apiKey;
    this.defaultModel = options.defaultModel ?? "qwen3.8-max-preview";
  }

  async chat(messages: Message[], options: ChatOptions = {}): Promise<ModelResponse> {
    const body: Record<string, unknown> = {
      model: options.model ?? this.defaultModel,
      messages: toOpenAIMessages(messages),
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 4096,
      stream: false,
    };

    if (options.tools?.length) {
      body.tools = options.tools;
      body.tool_choice = "auto";
    }

    const started = Date.now();
    const deadline = timeoutSignal(options.abortSignal, options.timeoutMs ?? CHAT_TIMEOUT_MS);
    try {
      const res = await this.fetchWithRetry(
        `${this.apiBase}/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: deadline.signal,
        },
        4
      );
      const data = (await res.json()) as OpenAIChatCompletion;

      const choice = data.choices[0];
      if (!choice) {
        throw new Error("Model API error: empty choices in response");
      }
      const usage = data.usage
        ? {
            promptTokens: data.usage.prompt_tokens,
            completionTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined;
      void recordModelTelemetry({
        model: data.model,
        latencyMs: Date.now() - started,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        ok: true,
      });
      return {
        id: data.id,
        model: data.model,
        content: choice.message.content ?? "",
        toolCalls: parseToolCalls(choice.message.tool_calls),
        finishReason: choice.finish_reason ?? undefined,
        usage,
      };
    } catch (err) {
      void recordModelTelemetry({
        model: String(options.model ?? this.defaultModel),
        latencyMs: Date.now() - started,
        ok: false,
      });
      if (deadline.timedOut()) {
        throw new Error(
          `Model request timed out after ${Math.round((options.timeoutMs ?? CHAT_TIMEOUT_MS) / 1000)}s`
        );
      }
      throw err;
    } finally {
      deadline.clear();
    }
  }

  /**
   * Retry transient HTTP failures (429 / 5xx) and network errors with
   * exponential backoff. Non-retryable HTTP statuses fail immediately.
   */
  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    maxAttempts: number
  ): Promise<Response> {
    let lastErr: Error | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(url, init);
        if (res.ok) {
          return res;
        }
        const errText = await res.text();
        lastErr = withStatus(new Error(formatApiError(res.status, errText)), res.status);
        if (!RETRYABLE_STATUS.has(res.status) || attempt === maxAttempts) {
          throw lastErr;
        }
        const retryAfter = Number(res.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(8000, 400 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 200);
        await sleep(delayMs, init.signal ?? undefined);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt === maxAttempts) throw lastErr;
        const status = statusOf(lastErr);
        // HTTP error with a non-retryable status → fail fast; otherwise retry.
        if (status !== undefined && !RETRYABLE_STATUS.has(status)) throw lastErr;
        await sleep(Math.min(8000, 400 * 2 ** (attempt - 1)), init.signal ?? undefined);
      }
    }
    throw lastErr ?? new Error("Model API request failed");
  }

  async *stream(messages: Message[], options: ChatOptions = {}): AsyncIterable<StreamEvent> {
    const body: Record<string, unknown> = {
      model: options.model ?? this.defaultModel,
      messages: toOpenAIMessages(messages),
      temperature: options.temperature ?? 0.2,
      max_tokens: options.maxTokens ?? 4096,
      stream: true,
      // Ask the API to attach token usage to the final chunk.
      stream_options: { include_usage: true },
    };

    if (options.tools?.length) {
      body.tools = options.tools;
      body.tool_choice = "auto";
    }

    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? STREAM_TIMEOUT_MS;
    const deadline = timeoutSignal(options.abortSignal, timeoutMs);
    const model = String(options.model ?? this.defaultModel);

    let res: Response;
    try {
      res = await this.fetchWithRetry(
        `${this.apiBase}/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: deadline.signal,
        },
        3
      );
    } catch (err) {
      deadline.clear();
      void recordModelTelemetry({ model, latencyMs: Date.now() - started, ok: false });
      if (deadline.timedOut()) {
        yield {
          type: "error",
          error: new Error(`Model request timed out after ${Math.round(timeoutMs / 1000)}s`),
        };
        return;
      }
      yield { type: "error", error: err instanceof Error ? err : new Error(String(err)) };
      return;
    }

    if (!res.body) {
      deadline.clear();
      void recordModelTelemetry({ model, latencyMs: Date.now() - started, ok: false });
      yield { type: "error", error: new Error("Empty response body") };
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let sawDone = false;
    const pendingToolCalls = new Map<number, { id: string; name: string; args: string }>();
    let usage: ModelResponse["usage"];
    let finishReason: string | undefined;

    const flushToolCalls = (): ToolCall[] => {
      const calls: ToolCall[] = [];
      for (const tc of pendingToolCalls.values()) {
        calls.push({ id: tc.id, name: tc.name, arguments: parseToolCallArgs(tc.args) });
      }
      pendingToolCalls.clear();
      return calls;
    };

    try {
      while (!sawDone) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") {
            sawDone = true;
            break;
          }

          let chunk: OpenAIStreamChunk;
          try {
            chunk = JSON.parse(payload) as OpenAIStreamChunk;
          } catch {
            continue;
          }

          // usage arrives on the final chunk, often with empty choices
          if (chunk.usage) {
            usage = {
              promptTokens: chunk.usage.prompt_tokens,
              completionTokens: chunk.usage.completion_tokens,
              totalTokens: chunk.usage.total_tokens,
            };
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;

          if (choice.delta?.content) {
            yield { type: "text", delta: choice.delta.content };
          }

          const thinkingDelta =
            choice.delta?.reasoning_content ?? choice.delta?.reasoning ?? null;
          if (thinkingDelta) {
            yield { type: "thinking", delta: thinkingDelta };
          }

          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              const existing = pendingToolCalls.get(tc.index) ?? {
                id: tc.id ?? "",
                name: "",
                args: "",
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) existing.name = tc.function.name;
              if (tc.function?.arguments) existing.args += tc.function.arguments;
              pendingToolCalls.set(tc.index, existing);
            }
          }

          // Flush accumulated tool calls on ANY finish reason — providers do
          // not always terminate tool-call streams with exactly "tool_calls",
          // and dropping them silently used to force a costly re-request.
          if (choice.finish_reason) {
            finishReason = choice.finish_reason;
            for (const toolCall of flushToolCalls()) {
              yield { type: "tool_call", toolCall };
            }
          }
        }
      }

      // Stream ended without a finish chunk — flush whatever accumulated.
      for (const toolCall of flushToolCalls()) {
        yield { type: "tool_call", toolCall };
      }
      yield { type: "finish", finishReason, usage };
      void recordModelTelemetry({
        model,
        latencyMs: Date.now() - started,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        ok: true,
      });
    } catch (err) {
      void recordModelTelemetry({ model, latencyMs: Date.now() - started, ok: false });
      if (deadline.timedOut()) {
        yield {
          type: "error",
          error: new Error(`Model request timed out after ${Math.round(timeoutMs / 1000)}s`),
        };
        return;
      }
      // User abort and mid-stream network failures propagate to the caller.
      throw err;
    } finally {
      deadline.clear();
      reader.releaseLock();
    }
  }

  toToolDefinitions(tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>): ToolDefinition[] {
    return tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
}

function withStatus(err: Error, status: number): Error {
  (err as Error & { status?: number }).status = status;
  return err;
}

function statusOf(err: Error): number | undefined {
  return (err as Error & { status?: number }).status;
}

async function recordModelTelemetry(info: {
  model: string;
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  ok: boolean;
}): Promise<void> {
  try {
    const { telemetry } = await import("@beanalis/telemetry");
    telemetry.recordModelCall({ ...info, operation: "chat" });
  } catch {
    /* optional */
  }
}

function formatApiError(status: number, body: string): string {
  const snippet = body.replace(/\s+/g, " ").slice(0, 400);
  if (status === 401 || status === 403) {
    return `Model API error ${status}: unauthorized — check BEANALIS_API_KEY. ${snippet}`;
  }
  if (status === 429) {
    return `Model API error ${status}: rate limited / quota. ${snippet}`;
  }
  if (status === 404) {
    return `Model API error ${status}: model or endpoint not found. ${snippet}`;
  }
  return `Model API error ${status}: ${snippet}`;
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      },
      { once: true }
    );
  });
}
