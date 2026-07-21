export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface Message {
  role: MessageRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface ChatOptions {
  model?: string;
  temperature?: number;
  maxTokens?: number;
  tools?: ToolDefinition[];
  abortSignal?: AbortSignal;
  /** Overall request deadline in ms (provider defaults: chat 180s, stream 300s). */
  timeoutMs?: number;
  stream?: boolean;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ModelResponse {
  id: string;
  model: string;
  content: string;
  toolCalls: ToolCall[];
  usage?: TokenUsage;
  finishReason?: string;
}

export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; toolCall: ToolCall }
  | { type: "finish"; usage?: TokenUsage; finishReason?: string }
  | { type: "error"; error: Error };

export type TaskType =
  | "chat"
  | "code_completion"
  | "code_generation"
  | "code_review"
  | "refactoring"
  | "debugging"
  | "test_generation"
  | "vision"
  | "reasoning"
  | "fast";

export interface RoutingRule {
  taskType: TaskType;
  primary: string;
  fallback: string[];
  description?: string;
}

export interface BeanAlisConfig {
  apiBase: string;
  apiKey: string;
  defaultModel: string;
  routing: RoutingRule[];
}

export interface StepRecord {
  index: number;
  model: string;
  assistantMessage: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  usage?: TokenUsage;
  latencyMs: number;
}

export interface ToolResult {
  toolCallId: string;
  name: string;
  output: unknown;
  error?: string;
}

export interface AgentResult {
  finalAnswer: string;
  steps: StepRecord[];
  error?: string;
  totalUsage?: TokenUsage;
}
