import { readFile } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import type { RoutingRule, TaskType } from "@beanalis/shared-types";
import { DEFAULT_ROUTING } from "./router.js";

export interface RoutingConfigFile {
  version?: number;
  defaultModel?: string;
  rules?: Array<{
    task: string;
    primary: string;
    fallback?: string[];
    description?: string;
  }>;
}

export interface LoadedRoutingConfig {
  rules: RoutingRule[];
  defaultModel?: string;
  warnings: string[];
}

const VALID_TASKS = new Set<TaskType>([
  "chat",
  "code_completion",
  "code_generation",
  "code_review",
  "refactoring",
  "debugging",
  "test_generation",
  "vision",
  "reasoning",
  "fast",
]);

function parseRules(config: RoutingConfigFile, warnings: string[]): RoutingRule[] {
  if (!config.rules?.length) {
    warnings.push("routing config has no rules — using built-in DEFAULT_ROUTING");
    return DEFAULT_ROUTING;
  }

  const rules: RoutingRule[] = [];
  for (const [i, r] of config.rules.entries()) {
    if (!r?.task || !r?.primary) {
      warnings.push(`routing rule #${i + 1} missing task or primary — skipped`);
      continue;
    }
    if (!VALID_TASKS.has(r.task as TaskType)) {
      warnings.push(`routing rule #${i + 1} unknown task "${r.task}" — skipped`);
      continue;
    }
    rules.push({
      taskType: r.task as TaskType,
      primary: r.primary,
      fallback: r.fallback ?? [],
      description: r.description,
    });
  }

  if (!rules.length) {
    warnings.push("no valid routing rules — using built-in DEFAULT_ROUTING");
    return DEFAULT_ROUTING;
  }
  return rules;
}

export async function loadRoutingConfigFull(path: string): Promise<LoadedRoutingConfig> {
  const warnings: string[] = [];
  try {
    const raw = await readFile(path, "utf-8");
    const config = parseYaml(raw) as RoutingConfigFile;
    return {
      rules: parseRules(config, warnings),
      defaultModel: config.defaultModel?.trim() || undefined,
      warnings,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`failed to load routing config at ${path}: ${msg} — using DEFAULT_ROUTING`);
    return { rules: DEFAULT_ROUTING, warnings };
  }
}

/** Back-compat: rules only; logs warnings to stderr. */
export async function loadRoutingConfig(path: string): Promise<RoutingRule[]> {
  const loaded = await loadRoutingConfigFull(path);
  for (const w of loaded.warnings) {
    console.warn(`[beanalis routing] ${w}`);
  }
  return loaded.rules;
}

/** Unique model ids referenced by routing config (default + primaries + fallbacks). */
export function collectRoutingModels(loaded: LoadedRoutingConfig): string[] {
  const models = new Set<string>();
  if (loaded.defaultModel) models.add(loaded.defaultModel);
  for (const rule of loaded.rules) {
    models.add(rule.primary);
    for (const fb of rule.fallback ?? []) {
      if (fb) models.add(fb);
    }
  }
  return [...models];
}

export interface RoutingModelProbe {
  model: string;
  ok: boolean;
  detail: string;
}

/**
 * Check routing models against gateway /models when available;
 * optionally fall back to minimal chat probes (one model at a time).
 */
export async function probeRoutingModels(
  apiBase: string,
  apiKey: string,
  models: string[],
  options: { chatFallback?: boolean } = {}
): Promise<RoutingModelProbe[]> {
  const base = apiBase.replace(/\/$/, "");
  const headers = { Authorization: `Bearer ${apiKey}` };

  try {
    const res = await fetch(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const data = (await res.json()) as { data?: Array<{ id?: string }> };
      const listed = new Set(
        (data.data ?? []).map((m) => m.id).filter((id): id is string => Boolean(id))
      );
      return models.map((model) => ({
        model,
        ok: listed.has(model),
        detail: listed.has(model) ? "listed in /models" : "missing from /models",
      }));
    }
  } catch {
    // fall through to chat probe
  }

  if (!options.chatFallback) {
    return models.map((model) => ({
      model,
      ok: true,
      detail: "/models unavailable — skipped (use --probe-routing for chat probe)",
    }));
  }

  const results: RoutingModelProbe[] = [];
  for (const model of models) {
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
          stream: false,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        results.push({ model, ok: true, detail: "chat probe ok" });
      } else {
        const body = await res.text().catch(() => "");
        const snippet = body.slice(0, 120).replace(/\s+/g, " ");
        results.push({
          model,
          ok: false,
          detail: `HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`,
        });
      }
    } catch (e) {
      results.push({
        model,
        ok: false,
        detail: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return results;
}

export function configFromEnv(): {
  apiBase: string;
  apiKey: string;
  defaultModel: string;
} {
  const apiBase =
    process.env.BEANALIS_API_BASE ??
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
  const apiKey = process.env.BEANALIS_API_KEY ?? "";
  const defaultModel = process.env.BEANALIS_DEFAULT_MODEL ?? "qwen3.8-max-preview";

  if (!apiKey) {
    throw new Error("BEANALIS_API_KEY is required. Copy .env.example to .env and set your key.");
  }

  return { apiBase, apiKey, defaultModel };
}
