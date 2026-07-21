import { configFromEnv } from "@beanalis/model-router";
import { resolveAgentProfile, detectVerifyGates } from "@beanalis/agent-runtime";
import {
  CLI_VERSION,
  defaultRoutingFallback,
  resolvePermissionMode,
  resolveProfileFlag,
  resolveModelStrategyFromFlags,
  routingConfigPath,
  storeDir,
} from "../lib/env.js";
import { ui } from "../lib/ui.js";

export async function cmdConfig(
  _args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const permission = resolvePermissionMode(flags);
  const profile = resolveAgentProfile(resolveProfileFlag(flags));
  const modelStrategy = resolveModelStrategyFromFlags(flags);
  const verifyGates = await detectVerifyGates(workspaceRoot);

  let env: ReturnType<typeof configFromEnv> | null = null;
  let envError: string | null = null;
  try {
    env = configFromEnv();
  } catch (e) {
    envError = e instanceof Error ? e.message : String(e);
  }

  if (flags.json === true) {
    console.log(
      JSON.stringify(
        {
          version: CLI_VERSION,
          workspaceRoot,
          storeDir: storeDir(),
          routing: routingConfigPath(workspaceRoot),
          routingFallback: defaultRoutingFallback(),
          apiBase: process.env.BEANALIS_API_BASE ?? null,
          apiKeySet: !!process.env.BEANALIS_API_KEY,
          defaultModel: process.env.BEANALIS_DEFAULT_MODEL ?? "qwen3.8-max-preview",
          permissionMode: permission,
          profile: profile.name,
          modelStrategy,
          verifyGates: verifyGates.map((g) => g.name),
          ready: !!env,
          error: envError,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(ui.bold(`BeanAlis CLI v${CLI_VERSION}\n`));
  console.log(`  Workspace:     ${workspaceRoot}`);
  console.log(`  Session store: ${storeDir()}`);
  console.log(`  Routing:       ${routingConfigPath(workspaceRoot)}`);
  console.log(`  Routing (pkg): ${defaultRoutingFallback()}`);
  console.log(`  Permission:    ${permission}`);
  console.log(
    `  Agent profile: ${ui.cyan(profile.name)}  ≈ ${profile.like}`
  );
  console.log(
    `  Model strategy: ${modelStrategy === "multi" ? ui.cyan("multi (hybrid routing)") : ui.cyan("single (fixed model)")}`
  );
  console.log(
    `  Budget:        steps=${profile.maxSteps}/round · continues=${profile.maxContinues} · longRun=${profile.defaultLongRun}`
  );
  console.log(
    `  Verify gate:   ${
      verifyGates.length
        ? verifyGates.map((g) => g.name).join(" → ")
        : ui.dim("(none — add lint/test scripts)")
    }`
  );
  console.log(`  API base:      ${process.env.BEANALIS_API_BASE ?? "(default Bailian)"}`);
  console.log(
    `  API key:       ${process.env.BEANALIS_API_KEY ? ui.green("set") : ui.red("missing")}`
  );
  console.log(
    `  Default model: ${process.env.BEANALIS_DEFAULT_MODEL ?? "qwen3.8-max-preview"}`
  );

  if (envError) {
    console.log();
    ui.warn(envError);
  } else if (env) {
    console.log();
    ui.ok(`Ready · default ${env.defaultModel}`);
  }
}
