import { createCliContext, installSigint, printResult, resolveDoneWhenFlag, runAgentTask } from "../lib/client.js";
import { effectiveAutoRoute, resolveProfileFlag } from "../lib/env.js";
import { ui } from "../lib/ui.js";

export async function cmdAgent(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const prompt = args.join(" ").trim();
  if (!prompt) {
    ui.info("No task given — entering interactive mode. Example: beanalis agent \"fix failing tests\"");
    const { cmdRepl } = await import("./repl.js");
    await cmdRepl([], { ...flags, profile: flags.profile ?? "agent" });
    return;
  }

  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  // Agent command defaults to agent or power profile, never ask
  const profileName =
    resolveProfileFlag(flags) === "ask" ? "agent" : resolveProfileFlag(flags);
  const ctx = await createCliContext(workspaceRoot, {
    ...flags,
    profile: profileName,
  });
  const removeSig = installSigint(ctx);
  const useLongRun = flags["no-long-run"] !== true;

  if (flags.json !== true) {
    console.log(
      ui.bold("BeanAlis") +
        ui.dim(
          ` — agent · profile=${profileName}${useLongRun ? " + long-run" : ""} · ${ctx.permissionMode}\n`
        )
    );
    ui.info(`Workspace: ${workspaceRoot}`);
  }

  try {
    const result = await runAgentTask(ctx, {
      prompt,
      model: typeof flags.model === "string" ? flags.model : undefined,
      maxSteps: flags["max-steps"] ? Number(flags["max-steps"]) : undefined,
      longRun: useLongRun
        ? {
            maxLoops: flags.loops ? Number(flags.loops) : undefined,
            maxStepsPerLoop: flags["max-steps"] ? Number(flags["max-steps"]) : undefined,
          }
        : false,
      autoRoute: effectiveAutoRoute(ctx.modelStrategy, flags["no-route"] !== true),
      workspaceRoot,
      saveSession: flags["no-save"] !== true,
      quiet: flags.quiet === true,
      json: flags.json === true,
      profile: profileName,
      verify: flags["no-verify"] !== true,
      checkpoint: flags.checkpoint === true,
      doneWhen: resolveDoneWhenFlag(flags),
    });
    printResult(result, flags);
    if (result.error === "Aborted") process.exitCode = 130;
  } finally {
    removeSig();
  }
}
