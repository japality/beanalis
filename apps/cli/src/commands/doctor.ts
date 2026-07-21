import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { configFromEnv, loadRoutingConfigFull, collectRoutingModels, probeRoutingModels } from "@beanalis/model-router";
import { createBuiltinTools, detectVerifyGates, AGENT_PROFILES, resolveAgentProfile } from "@beanalis/agent-runtime";
import { CLI_VERSION, defaultRoutingFallback, routingConfigPath, storeDir } from "../lib/env.js";
import { ui } from "../lib/ui.js";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export async function cmdDoctor(
  _args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const checks: Check[] = [];

  // Node version
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    ok: nodeMajor >= 20,
    detail: `v${process.versions.node}${nodeMajor >= 20 ? "" : " (need >=20)"}`,
  });

  // API key / env
  try {
    const env = configFromEnv();
    checks.push({
      name: "api_key",
      ok: true,
      detail: `set · base ${env.apiBase}`,
    });
    checks.push({
      name: "default_model",
      ok: true,
      detail: env.defaultModel,
    });

    // Live probe (optional lightweight)
    if (flags["no-probe"] !== true) {
      try {
        const res = await fetch(`${env.apiBase.replace(/\/$/, "")}/models`, {
          headers: { Authorization: `Bearer ${env.apiKey}` },
          signal: AbortSignal.timeout(12_000),
        });
        checks.push({
          name: "api_reachable",
          ok: res.ok || res.status === 404, // some gateways omit /models
          detail: res.ok
            ? `HTTP ${res.status}`
            : `HTTP ${res.status} (chat may still work)`,
        });
      } catch (e) {
        checks.push({
          name: "api_reachable",
          ok: false,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } catch (e) {
    checks.push({
      name: "api_key",
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  // Routing config
  let path = routingConfigPath(workspaceRoot);
  try {
    await access(path);
  } catch {
    path = defaultRoutingFallback();
  }
  try {
    const loaded = await loadRoutingConfigFull(path);
    checks.push({
      name: "routing",
      ok: loaded.rules.length > 0,
      detail: `${loaded.rules.length} rules · ${path}`,
    });

    if (flags["probe-routing"] === true && loaded.rules.length > 0) {
      try {
        const env = configFromEnv();
        const models = collectRoutingModels(loaded);
        const fallbacks = [
          ...(AGENT_PROFILES.agent.longRun.fallbackModels ?? []),
          ...(AGENT_PROFILES.power.longRun.fallbackModels ?? []),
        ];
        for (const m of fallbacks) {
          if (m && !models.includes(m)) models.push(m);
        }
        const probes = await probeRoutingModels(env.apiBase, env.apiKey, models, {
          chatFallback: true,
        });
        const bad = probes.filter((p) => !p.ok);
        checks.push({
          name: "routing_models",
          ok: bad.length === 0,
          detail: bad.length
            ? `${bad.length} bad: ${bad.map((p) => `${p.model} (${p.detail})`).join("; ")}`
            : `${probes.length} models ok (incl. long-run fallbacks)`,
        });
      } catch (e) {
        checks.push({
          name: "routing_models",
          ok: false,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } catch (e) {
    checks.push({
      name: "routing",
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  // Workspace tools smoke — show full tool set matching the effective profile.
  // Stress-test fix: doctor previously hardcoded readonly tools (read_* only),
  // misleading power/agent users into thinking write_file/run_terminal were
  // unavailable. Now we resolve the effective profile (flag > env > default
  // "agent") and list the tools that profile actually receives.
  try {
    const profile = resolveAgentProfile(
      typeof flags.profile === "string" ? flags.profile : undefined
    );
    const isReadonly = profile.name === "ask";
    const tools = createBuiltinTools({
      enableTerminal: !isReadonly,
      enableWrite: !isReadonly,
    });
    const names = tools.map((t) => t.name);
    const hasWrite = names.includes("write_file") && names.includes("edit_file");
    const hasTerminal = names.includes("run_terminal");
    checks.push({
      name: "tools",
      ok: names.includes("read_file") && names.includes("search_files") &&
        (isReadonly || (hasWrite && hasTerminal)),
      detail: `${names.join(", ")} (profile: ${profile.name})`,
    });
  } catch (e) {
    checks.push({
      name: "tools",
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  // Verify gate detection
  try {
    const gates = await detectVerifyGates(workspaceRoot);
    checks.push({
      name: "verify_gate",
      ok: true,
      detail: gates.length
        ? gates.map((g) => g.name).join(" → ")
        : "none detected (no lint/test in package.json)",
    });
  } catch (e) {
    checks.push({
      name: "verify_gate",
      ok: false,
      detail: e instanceof Error ? e.message : String(e),
    });
  }

  // Workspace readable
  try {
    await access(workspaceRoot);
    const pkg = join(workspaceRoot, "package.json");
    try {
      await readFile(pkg, "utf-8");
      checks.push({ name: "workspace", ok: true, detail: workspaceRoot });
    } catch {
      checks.push({
        name: "workspace",
        ok: true,
        detail: `${workspaceRoot} (no package.json)`,
      });
    }
  } catch {
    checks.push({ name: "workspace", ok: false, detail: `inaccessible: ${workspaceRoot}` });
  }

  checks.push({
    name: "session_store",
    ok: true,
    detail: storeDir(),
  });

  checks.push({
    name: "subagents",
    ok: true,
    detail: "spawn_subtask enabled for agent/power ( --no-subagents to disable )",
  });

  if (flags.compliance === true) {
    try {
      const { access: a } = await import("node:fs/promises");
      let root = workspaceRoot;
      for (let i = 0; i < 8; i++) {
        try {
          await a(join(root, "NOTICE"));
          break;
        } catch {
          const parent = join(root, "..");
          if (parent === root) break;
          root = parent;
        }
      }
      const notice = join(root, "NOTICE");
      await a(notice);
      checks.push({
        name: "compliance_notice",
        ok: true,
        detail: notice,
      });
    } catch (e) {
      checks.push({
        name: "compliance",
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }

  const failed = checks.filter((c) => !c.ok);

  if (flags.json === true) {
    console.log(
      JSON.stringify(
        { version: CLI_VERSION, ok: failed.length === 0, checks },
        null,
        2
      )
    );
  } else {
    console.log(ui.bold(`BeanAlis doctor v${CLI_VERSION}\n`));
    for (const c of checks) {
      const mark = c.ok ? ui.green("✓") : ui.red("✗");
      console.log(`${mark} ${c.name.padEnd(16)} ${ui.dim(c.detail)}`);
    }
    console.log();
    if (failed.length) {
      ui.error(`${failed.length} check(s) failed`);
    } else {
      ui.ok("All checks passed");
    }
  }

  if (failed.length) process.exitCode = 1;
}
