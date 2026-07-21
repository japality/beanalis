import { createCliContext } from "../lib/client.js";
import { storeDir } from "../lib/env.js";
import { formatSessionRef } from "../lib/sessionResume.js";
import { ui } from "../lib/ui.js";

export async function cmdSession(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const sub = args[0] ?? "list";
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const ctx = await createCliContext(workspaceRoot, flags);

  if (sub === "list" || sub === "ls") {
    const sessions = ctx.store.listSessions();
    if (flags.json === true) {
      console.log(JSON.stringify(sessions.map((s) => ({
        id: s.id,
        session: formatSessionRef(s.id),
        title: s.title,
        updatedAt: s.updatedAt,
        messages: s.messages.length,
        active: s.id === ctx.store.getActiveSession()?.id,
      })), null, 2));
      return;
    }
    console.log(ui.bold("Sessions") + ui.dim(`  store: ${storeDir()}\n`));
    if (!sessions.length) {
      ui.info("No sessions yet.");
      return;
    }
    const active = ctx.store.getActiveSession()?.id;
    for (const s of sessions) {
      const mark = s.id === active ? ui.green("*") : " ";
      const when = new Date(s.updatedAt).toISOString().replace("T", " ").slice(0, 19);
      console.log(
        `${mark} ${ui.cyan(formatSessionRef(s.id))}  ${s.title.slice(0, 32).padEnd(32)}  ${ui.dim(when)}  msgs=${s.messages.length}`
      );
    }
    return;
  }

  if (sub === "new") {
    const title = args.slice(1).join(" ") || undefined;
    const s = ctx.store.createSession(title, workspaceRoot);
    await ctx.store.save();
    ui.ok(`Created ${formatSessionRef(s.id)} — ${s.title}`);
    return;
  }

  if (sub === "use" || sub === "switch") {
    const id = args[1];
    if (!id) {
      ui.error("Usage: beanalis session use <id-prefix>");
      process.exitCode = 1;
      return;
    }
    const match = ctx.store.listSessions().find((s) => s.id.startsWith(id) || s.id === id);
    if (!match) {
      ui.error(`No session matching ${id}`);
      process.exitCode = 1;
      return;
    }
    ctx.store.setActiveSession(match.id);
    await ctx.store.save();
    const msgCount = match.messages.filter(
      (m) => m.role === "user" || m.role === "assistant"
    ).length;
    ui.ok(
      `Active ${formatSessionRef(match.id)} — ${match.title} (${msgCount} messages; continue: beanalis continue  or  -r ${formatSessionRef(match.id)})`
    );
    return;
  }

  if (sub === "show") {
    const session = ctx.store.getActiveSession();
    if (!session) {
      ui.info("No active session.");
      return;
    }
    console.log(ui.bold(session.title) + ui.dim(`  ${session.id}\n`));
    for (const m of session.messages) {
      const role = m.role === "user" ? ui.green("you") : ui.cyan("agent");
      console.log(
        `${role}: ${m.content.slice(0, 500)}${m.content.length > 500 ? "…" : ""}\n`
      );
    }
    return;
  }

  if (sub === "clear") {
    const s = ctx.store.createSession("New chat", workspaceRoot);
    await ctx.store.save();
    ui.ok(`New active session ${s.id.slice(0, 8)}`);
    return;
  }

  if (sub === "delete" || sub === "rm") {
    const id = args[1];
    if (!id) {
      ui.error("Usage: beanalis session delete <id-prefix>");
      process.exitCode = 1;
      return;
    }
    const match = ctx.store.listSessions().find((s) => s.id.startsWith(id) || s.id === id);
    if (!match) {
      ui.error(`No session matching ${id}`);
      process.exitCode = 1;
      return;
    }
    ctx.store.deleteSession(match.id);
    await ctx.store.save();
    ui.ok(`Deleted session ${match.id.slice(0, 8)}`);
    return;
  }

  ui.error(`Unknown session subcommand: ${sub}`);
  process.exitCode = 1;
}
