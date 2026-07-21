import { createCliContext, installSigint, printResult, resolveDoneWhenFlag, runAgentTask } from "../lib/client.js";
import { effectiveAutoRoute, resolveProfileFlag } from "../lib/env.js";
import { ui } from "../lib/ui.js";

export async function cmdChat(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const prompt = args.join(" ").trim();
  if (!prompt) {
    ui.info("No prompt given — entering interactive mode. Example: beanalis chat \"introduce this project\"");
    const { cmdRepl } = await import("./repl.js");
    await cmdRepl([], flags);
    return;
  }

  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const ctx = await createCliContext(workspaceRoot, flags);
  const removeSig = installSigint(ctx);
  const profileName = resolveProfileFlag(flags);

  if (flags.json !== true) {
    console.log(
      ui.bold("BeanAlis") +
        ui.dim(` — chat · permission=${ctx.permissionMode} · profile=${profileName}\n`)
    );
  }

  try {
    const result = await runAgentTask(ctx, {
      prompt,
      model: typeof flags.model === "string" ? flags.model : undefined,
      maxSteps: flags["max-steps"] ? Number(flags["max-steps"]) : undefined,
      // Explicit long-run flags override profile; otherwise profile decides
      longRun:
        flags["no-long-run"] === true
          ? false
          : flags["long-run"] === true
            ? true
            : undefined,
      autoRoute: effectiveAutoRoute(ctx.modelStrategy, flags["no-route"] !== true),
      workspaceRoot,
      saveSession: flags["no-save"] !== true,
      quiet: flags.quiet === true,
      json: flags.json === true,
      stream: flags["no-stream"] === true ? false : flags.stream === true ? true : undefined,
      profile: profileName,
      doneWhen: resolveDoneWhenFlag(flags),
    });
    printResult(result, flags);
    if (result.error === "Aborted") process.exitCode = 130;
  } finally {
    removeSig();
  }
}
