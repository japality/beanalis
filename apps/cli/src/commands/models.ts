import { access } from "node:fs/promises";
import { DEFAULT_ROUTING, loadRoutingConfig } from "@beanalis/model-router";
import { defaultRoutingFallback, routingConfigPath } from "../lib/env.js";
import { ui } from "../lib/ui.js";

const KNOWN = [
  "qwen3.8-max-preview",
  "qwen3.7-plus",
  "qwen3.7-max",
  "qwen3.6-plus",
  "qwen3.6-flash",
  "kimi-k2.7-code",
  "kimi-k2.6",
  "kimi-k2.5",
  "deepseek-v4-pro",
  "deepseek-v4-flash",
  "deepseek-v3.2",
  "glm-5.2",
  "glm-5.1",
  "glm-5",
  "MiniMax-M2.5",
];

export async function cmdModels(
  _args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  if (flags.json === true) {
    const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    let path = routingConfigPath(workspaceRoot);
    try {
      await access(path);
    } catch {
      path = defaultRoutingFallback();
    }
    const rules = await loadRoutingConfig(path);
    console.log(JSON.stringify({ models: KNOWN, routing: rules.length ? rules : DEFAULT_ROUTING, path }, null, 2));
    return;
  }

  console.log(ui.bold("Supported models") + ui.dim(" (OpenAI-compatible / Bailian)\n"));
  for (const m of KNOWN) console.log(`  ${ui.cyan("•")} ${m}`);

  if (flags.routing === true || flags.all === true) {
    const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
    let path = routingConfigPath(workspaceRoot);
    try {
      await access(path);
    } catch {
      path = defaultRoutingFallback();
    }
    const rules = await loadRoutingConfig(path);
    const list = rules.length ? rules : DEFAULT_ROUTING;
    console.log(`\n${ui.bold("Routing table")}` + ui.dim(`  (${path})\n`));
    for (const r of list) {
      console.log(
        `  ${ui.yellow(r.taskType.padEnd(18))} → ${ui.cyan(r.primary)}` +
          (r.fallback?.length ? ui.dim(`  fallback: ${r.fallback.join(", ")}`) : "")
      );
      if (r.description) console.log(ui.dim(`    ${r.description}`));
    }
  } else {
    console.log(ui.dim("\nTip: beanalis models --routing"));
  }
}
