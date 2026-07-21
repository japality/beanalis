/** Resolve one-shot autopilot from env (CLI). Default: on unless explicitly disabled. */
export function oneShotAutopilotFromEnv(): boolean {
  const v = process.env.BEANALIS_ONE_SHOT?.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  return true;
}

/** CLI flags: --no-one-shot / --ask-split disable autopilot prompts skip. */
export function resolveOneShotAutopilot(flags: Record<string, string | boolean>): boolean {
  if (flags["no-one-shot"] === true || flags["ask-split"] === true) return false;
  if (flags["one-shot"] === false) return false;
  if (process.env.BEANALIS_ASK_SPLIT === "1") return false;
  return oneShotAutopilotFromEnv();
}
