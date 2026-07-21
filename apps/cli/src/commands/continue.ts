/**
 * Resume the last session without an id (optional convenience alongside `-r session_<uuid>`).
 */
export async function cmdContinue(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const continueFlags = { ...flags, continue: true };
  const sub = args[0];

  if (sub === "agent" || sub === "run") {
    const { cmdAgent } = await import("./agent.js");
    await cmdAgent(args.slice(1), continueFlags);
    return;
  }
  if (sub === "chat") {
    const { cmdChat } = await import("./chat.js");
    await cmdChat(args.slice(1), continueFlags);
    return;
  }
  if (sub === "repl" || sub === "i" || sub === "interactive") {
    const { cmdRepl } = await import("./repl.js");
    await cmdRepl(args.slice(1), continueFlags);
    return;
  }

  const prompt = args.join(" ").trim();

  if (!prompt) {
    const { cmdRepl } = await import("./repl.js");
    await cmdRepl([], continueFlags);
    return;
  }

  const { cmdAgent } = await import("./agent.js");
  await cmdAgent(args, continueFlags);
}
