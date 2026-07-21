import type { ChatSession } from "@beanalis/memory-store";
import type { SessionStore } from "@beanalis/memory-store";

/** Kimi-style `session_<uuid>` or bare uuid / prefix. */
export function normalizeSessionRef(raw: string): string {
  return raw.trim().replace(/^session_/i, "");
}

export function formatSessionRef(sessionId: string): string {
  return `session_${sessionId}`;
}

export function findSessionByRef(
  store: SessionStore,
  ref: string
): ChatSession | undefined {
  const needle = normalizeSessionRef(ref);
  if (!needle) return undefined;
  const sessions = store.listSessions();
  return (
    sessions.find((s) => s.id === needle) ??
    sessions.find((s) => s.id.startsWith(needle)) ??
    sessions.find((s) => formatSessionRef(s.id) === ref.trim())
  );
}

export function applyResumeSession(store: SessionStore, ref: string): ChatSession {
  const match = findSessionByRef(store, ref);
  if (!match) {
    throw new Error(
      `No session matching "${ref}". List sessions: beanalis session list`
    );
  }
  store.setActiveSession(match.id);
  return match;
}

export function resumeFlagFromFlags(
  flags: Record<string, string | boolean>
): string | undefined {
  const r = flags.resume ?? flags.r;
  return typeof r === "string" && r.trim() ? r.trim() : undefined;
}

/** Pick the session to auto-continue (no id): active with history, else latest with messages. */
export function resolveContinueSession(store: SessionStore): ChatSession | undefined {
  const sessions = store.listSessions();
  if (!sessions.length) return undefined;

  const active = store.getActiveSession();
  if (active?.messages.length) return active;

  const withMessages = sessions.find((s) => s.messages.length > 0);
  if (withMessages) return withMessages;

  return active ?? sessions[0];
}

export function applyContinueSession(store: SessionStore): ChatSession {
  const match = resolveContinueSession(store);
  if (!match) {
    throw new Error(
      'No previous session to continue. Start one with: beanalis agent "your task"'
    );
  }
  store.setActiveSession(match.id);
  return match;
}

export function continueFlagFromFlags(
  flags: Record<string, string | boolean>
): boolean {
  return flags.continue === true;
}
