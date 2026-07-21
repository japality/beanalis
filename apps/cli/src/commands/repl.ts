import type { Message } from "@beanalis/shared-types";
import {
  createCliContext,
  installSigint,
  printResult,
  runAgentTask,
  resolveDoneWhenFlag,
} from "../lib/client.js";
import { resolveProfileFlag } from "../lib/env.js";
import { sessionMessagesToHistory } from "../lib/sessionHistory.js";
import { formatSessionRef, applyContinueSession } from "../lib/sessionResume.js";
import {
  createReplInterface,
  loadReplHistory,
  appendReplHistoryLine,
} from "../lib/replReadline.js";
import { ui } from "../lib/ui.js";

export async function cmdRepl(
  _args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const ctx = await createCliContext(workspaceRoot, flags);
  const removeSig = installSigint(ctx);

  ui.banner();
  ui.info(`Workspace: ${workspaceRoot}`);
  ui.info(`Permission: ${ctx.permissionMode}`);
  ui.info(
    `Profile: ${ctx.profile.label} ≈ ${ctx.profile.like}`
  );
  ui.info(
    "Input: @path/to/file tab-complete · /commands · persistent history"
  );
  ui.info("Commands: /help  /agent  /chat  /power  /ask  /models  /doctor  /continue  /resume  /exit");
  console.log();

  const history: Message[] = [];
  const active = ctx.store.getActiveSession();
  if (active?.messages.length) {
    history.push(...sessionMessagesToHistory(active.messages));
    ui.info(
      `Loaded ${formatSessionRef(active.id)} — ${active.title} (${history.length} messages)`
    );
    console.log();
  }
  let profileOverride: string | undefined;
  const rl = createReplInterface(workspaceRoot);
  const persisted = await loadReplHistory(workspaceRoot);
  rl.preloadHistory(persisted);

  try {
    while (true) {
      if (ctx.abortController.signal.aborted) {
        ctx.abortController = new AbortController();
      }

      const line = (await rl.question(ui.green("you> "))).trim();
      if (!line) continue;

      if (line === "/exit" || line === "/quit" || line === ":q") {
        ui.info("Bye.");
        break;
      }
      if (line === "/help") {
        printHelp(ctx.profile.name);
        continue;
      }
      if (line === "/ask") {
        profileOverride = "ask";
        ui.ok("Profile → ask (read-only Q&A)");
        continue;
      }
      if (line === "/agent") {
        profileOverride = "agent";
        ui.ok("Profile → agent (default coding agent)");
        continue;
      }
      if (line === "/power") {
        profileOverride = "power";
        ui.ok("Profile → power (long-run delivery)");
        continue;
      }
      if (line === "/models") {
        const { cmdModels } = await import("./models.js");
        await cmdModels([], { routing: true, cwd: workspaceRoot });
        continue;
      }
      if (line === "/doctor") {
        const { cmdDoctor } = await import("./doctor.js");
        await cmdDoctor([], { cwd: workspaceRoot, "no-probe": true });
        continue;
      }
      if (line === "/config") {
        const { cmdConfig } = await import("./config.js");
        await cmdConfig([], { cwd: workspaceRoot });
        continue;
      }
      if (line === "/session" || line.startsWith("/session ")) {
        const parts = line.slice(1).split(/\s+/);
        const { cmdSession } = await import("./session.js");
        await cmdSession(parts.slice(1), { cwd: workspaceRoot });
        continue;
      }
      if (line === "/clear") {
        history.length = 0;
        const { cmdSession } = await import("./session.js");
        await cmdSession(["clear"], { cwd: workspaceRoot });
        ui.ok("Context cleared");
        continue;
      }
      if (line === "/continue" || line === "/cont") {
        try {
          const match = applyContinueSession(ctx.store);
          await ctx.store.save();
          history.length = 0;
          history.push(...sessionMessagesToHistory(match.messages));
          ui.ok(
            `Continued ${formatSessionRef(match.id)} — ${match.title} (${history.length} messages in context)`
          );
        } catch (err) {
          ui.error(err instanceof Error ? err.message : String(err));
        }
        continue;
      }
      if (line.startsWith("/resume")) {
        const id = line.slice("/resume".length).trim();
        if (!id) {
          ui.error("Usage: /resume <session-id-prefix>");
          continue;
        }
        const match = ctx.store
          .listSessions()
          .find((s) => s.id.startsWith(id) || s.id === id);
        if (!match) {
          ui.error(`No session matching ${id}`);
          continue;
        }
        ctx.store.setActiveSession(match.id);
        await ctx.store.save();
        history.length = 0;
        history.push(...sessionMessagesToHistory(match.messages));
        ui.ok(
          `Resumed ${formatSessionRef(match.id)} — ${match.title} (${history.length} messages in context)`
        );
        continue;
      }

      let prompt = line;
      let runProfile =
        profileOverride ?? resolveProfileFlag(flags) ?? ctx.profile.name;
      if (line.startsWith("/agent ")) {
        prompt = line.slice(7).trim();
        runProfile = "agent";
      } else if (line.startsWith("/chat ") || line.startsWith("/ask ")) {
        prompt = line.replace(/^\/(chat|ask)\s+/, "").trim();
        runProfile = "ask";
      } else if (line.startsWith("/power ")) {
        prompt = line.slice(7).trim();
        runProfile = "power";
      }
      if (!prompt) continue;

      await appendReplHistoryLine(workspaceRoot, line);

      try {
        const result = await runAgentTask(ctx, {
          prompt,
          model: typeof flags.model === "string" ? flags.model : undefined,
          workspaceRoot,
          history: history.length ? history.slice(-20) : undefined,
          quiet: flags.quiet === true,
          stream: flags["no-stream"] === true ? false : undefined,
          profile: runProfile,
          maxSteps: flags["max-steps"] ? Number(flags["max-steps"]) : undefined,
          doneWhen: resolveDoneWhenFlag(flags),
        });
        printResult(result, flags);
        history.push({ role: "user", content: prompt });
        history.push({ role: "assistant", content: result.finalAnswer });
        console.log();
      } catch (err) {
        ui.error(err instanceof Error ? err.message : String(err));
      }
    }
  } finally {
    rl.close();
    removeSig();
  }
}

function printHelp(current: string): void {
  console.log(`
  Current profile: ${current}

  Modes:
    /ask             Read-only Q&A
    /agent           Default coding agent — code edits
    /power           Long-run delivery — larger budget

  Task:
    <text>           run with current profile
    /agent <task>    one-shot agent
    /chat <q>        one-shot ask
    /power <task>    one-shot power

  @ mentions (Tab complete):
    @src/foo.ts      inject file content into context
    @packages/       directory listing
    @git             git status + diff stat

  Other: /models /doctor /session /continue /resume <id> /clear /config /exit
  Continue: beanalis continue  (last session)  ·  beanalis -r session_<uuid>  (explicit)
  Cancel: Ctrl+C
`);
}
