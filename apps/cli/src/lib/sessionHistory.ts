import type { Message } from "@beanalis/shared-types";
import type { ChatMessage } from "@beanalis/memory-store";

const DEFAULT_MAX = 40;

/** Convert persisted session messages into agent `history` (user/assistant only). */
export function sessionMessagesToHistory(
  messages: ChatMessage[],
  maxMessages = DEFAULT_MAX
): Message[] {
  const filtered = messages.filter((m) => m.role === "user" || m.role === "assistant");
  return filtered.slice(-maxMessages).map((m) => ({
    role: m.role as "user" | "assistant",
    content: m.content,
  }));
}
