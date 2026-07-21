import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join, dirname } from "node:path";
import type {
  BeanAlisStoreData,
  ChatMessage,
  ChatSession,
  ChatUiEvent,
  RouteLogEntry,
  UsageLogEntry,
} from "./types.js";

const EMPTY_STORE = (): BeanAlisStoreData => ({
  version: 1,
  activeSessionId: null,
  sessions: [],
  routeLog: [],
  usageLog: [],
});

export class SessionStore {
  private data: BeanAlisStoreData = EMPTY_STORE();
  private storePath: string;
  private dirty = false;

  constructor(storeDir: string, workspaceKey: string) {
    this.storePath = join(storeDir, `${sanitizeKey(workspaceKey)}.json`);
  }

  async load(): Promise<void> {
    try {
      const raw = await readFile(this.storePath, "utf-8");
      this.data = JSON.parse(raw) as BeanAlisStoreData;
    } catch {
      this.data = EMPTY_STORE();
    }
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    await mkdir(dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2), "utf-8");
    await rename(tmp, this.storePath);
    this.dirty = false;
  }

  getActiveSession(): ChatSession | undefined {
    if (!this.data.activeSessionId) return undefined;
    return this.data.sessions.find((s) => s.id === this.data.activeSessionId);
  }

  getOrCreateActiveSession(workspaceRoot?: string): ChatSession {
    let session = this.getActiveSession();
    if (!session) {
      session = this.createSession(undefined, workspaceRoot);
    }
    return session;
  }

  createSession(title?: string, workspaceRoot?: string): ChatSession {
    const session: ChatSession = {
      id: crypto.randomUUID(),
      title: title ?? "New chat",
      workspaceRoot,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: [],
    };
    this.data.sessions.unshift(session);
    this.data.activeSessionId = session.id;
    this.trimSessions(50);
    this.dirty = true;
    return session;
  }

  setActiveSession(id: string): void {
    if (this.data.sessions.some((s) => s.id === id)) {
      this.data.activeSessionId = id;
      this.dirty = true;
    }
  }

  listSessions(): ChatSession[] {
    return [...this.data.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  appendMessage(sessionId: string, message: Omit<ChatMessage, "timestamp">): void {
    const session = this.data.sessions.find((s) => s.id === sessionId);
    if (!session) return;

    session.messages.push({ ...message, timestamp: Date.now() });
    session.updatedAt = Date.now();

    if (message.role === "user" && session.title === "New chat") {
      session.title = message.content.slice(0, 40).replace(/\n/g, " ");
    }

    this.trimMessages(session, 200);
    this.dirty = true;
  }

  getMessages(sessionId: string): ChatMessage[] {
    const session = this.data.sessions.find((s) => s.id === sessionId);
    return session ? [...session.messages] : [];
  }

  clearSession(sessionId: string): void {
    const session = this.data.sessions.find((s) => s.id === sessionId);
    if (session) {
      session.messages = [];
      session.uiEvents = [];
      session.updatedAt = Date.now();
      this.dirty = true;
    }
  }

  appendUiEvent(
    sessionId: string,
    event: Omit<ChatUiEvent, "timestamp">
  ): void {
    const session = this.data.sessions.find((s) => s.id === sessionId);
    if (!session) return;
    if (!session.uiEvents) session.uiEvents = [];
    session.uiEvents.push({ ...event, timestamp: Date.now() });
    session.updatedAt = Date.now();
    this.trimUiEvents(session, 400);
    this.dirty = true;
  }

  getUiEvents(sessionId: string): ChatUiEvent[] {
    const session = this.data.sessions.find((s) => s.id === sessionId);
    return session?.uiEvents ? [...session.uiEvents] : [];
  }

  deleteSession(sessionId: string): void {
    this.data.sessions = this.data.sessions.filter((s) => s.id !== sessionId);
    if (this.data.activeSessionId === sessionId) {
      this.data.activeSessionId = this.data.sessions[0]?.id ?? null;
    }
    this.dirty = true;
  }

  logRoute(entry: Omit<RouteLogEntry, "timestamp">): void {
    this.data.routeLog.unshift({ ...entry, timestamp: Date.now() });
    this.data.routeLog = this.data.routeLog.slice(0, 500);
    this.dirty = true;
  }

  logUsage(entry: Omit<UsageLogEntry, "timestamp">): void {
    this.data.usageLog.unshift({ ...entry, timestamp: Date.now() });
    this.data.usageLog = this.data.usageLog.slice(0, 1000);
    this.dirty = true;
  }

  getUsageStats(): { totalTokens: number; byModel: Record<string, number> } {
    const byModel: Record<string, number> = {};
    let totalTokens = 0;
    for (const entry of this.data.usageLog) {
      const tokens = entry.promptTokens + entry.completionTokens;
      totalTokens += tokens;
      byModel[entry.model] = (byModel[entry.model] ?? 0) + tokens;
    }
    return { totalTokens, byModel };
  }

  private trimSessions(max: number): void {
    if (this.data.sessions.length > max) {
      this.data.sessions = this.data.sessions.slice(0, max);
    }
  }

  private trimMessages(session: ChatSession, max: number): void {
    if (session.messages.length > max) {
      session.messages = session.messages.slice(-max);
    }
  }

  private trimUiEvents(session: ChatSession, max: number): void {
    if (session.uiEvents && session.uiEvents.length > max) {
      session.uiEvents = session.uiEvents.slice(-max);
    }
  }
}

function sanitizeKey(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "default";
}

export type { ChatMessage, ChatSession, ChatUiEvent, RouteLogEntry, UsageLogEntry, BeanAlisStoreData };
