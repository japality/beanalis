export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  model?: string;
  timestamp: number;
}

export interface ChatUiEvent {
  type: string;
  payload: Record<string, unknown>;
  timestamp: number;
}

export interface ChatSession {
  id: string;
  title: string;
  workspaceRoot?: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  uiEvents?: ChatUiEvent[];
}

export interface RouteLogEntry {
  timestamp: number;
  taskType: string;
  model: string;
  reason: string;
  inputPreview: string;
}

export interface UsageLogEntry {
  timestamp: number;
  model: string;
  promptTokens: number;
  completionTokens: number;
  sessionId?: string;
}

export interface BeanAlisStoreData {
  version: 1;
  activeSessionId: string | null;
  sessions: ChatSession[];
  routeLog: RouteLogEntry[];
  usageLog: UsageLogEntry[];
}
