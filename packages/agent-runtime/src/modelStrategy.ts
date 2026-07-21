export type ModelStrategy = "single" | "multi";

export interface ModelStrategyOptions {
  /** CLI flag / env value */
  explicit?: string | boolean | null;
  env?: string;
  defaultStrategy?: ModelStrategy;
}

/** Resolve whether to use one fixed model or hybrid multi-model routing. */
export function resolveModelStrategy(opts: ModelStrategyOptions = {}): ModelStrategy {
  const raw = opts.explicit;
  if (raw === true || raw === "multi" || raw === "multi-model") return "multi";
  if (raw === false || raw === "single" || raw === "single-model") return "single";
  if (typeof raw === "string") {
    const v = raw.toLowerCase().trim();
    if (v === "single" || v === "one") return "single";
    if (v === "multi" || v === "hybrid") return "multi";
  }
  const env = (opts.env ?? process.env.BEANALIS_MODEL_STRATEGY ?? "").toLowerCase().trim();
  if (env === "single" || env === "multi") return env;
  return opts.defaultStrategy ?? "multi";
}

export function isMultiModelStrategy(strategy: ModelStrategy): boolean {
  return strategy === "multi";
}

/** Effective auto-route: only when multi-model strategy and not explicitly disabled. */
export function effectiveAutoRoute(
  strategy: ModelStrategy,
  autoRouteEnabled = true
): boolean {
  return isMultiModelStrategy(strategy) && autoRouteEnabled;
}

export function singleModelLongRunOverrides(
  strategy: ModelStrategy,
  primaryModel: string
): { fallbackModels: string[]; switchModelOnStuck: boolean } {
  if (isMultiModelStrategy(strategy)) {
    return { fallbackModels: [], switchModelOnStuck: true };
  }
  return {
    fallbackModels: [primaryModel],
    switchModelOnStuck: false,
  };
}
