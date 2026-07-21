export interface ParsedArgs {
  command: string;
  args: string[];
  flags: Record<string, string | boolean>;
}

const BOOL_FLAGS = new Set([
  "long-run",
  "no-long-run",
  "no-route",
  "no-save",
  "routing",
  "all",
  "help",
  "version",
  "json",
  "yolo",
  "auto",
  "ask",
  "readonly",
  "read-only",
  "quiet",
  "stream",
  "no-stream",
  "no-mcp",
  "no-probe",
  "probe-routing",
  "compliance",
  "no-verify",
  "power",
  "checkpoint",
  "single-model",
  "multi-model",
  "continue",
  "sandbox",
  "no-sandbox",
  "subagents",
  "no-subagents",
  "no-subagent-split",
  "one-shot",
  "no-one-shot",
  "ask-split",
  "yes",
]);

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (BOOL_FLAGS.has(body)) {
        flags[body] = true;
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("-")) {
          flags[body] = next;
          i++;
        } else {
          flags[body] = true;
        }
      }
      continue;
    }
    if (a.startsWith("-") && a.length === 2) {
      const map: Record<string, string> = {
        m: "model",
        c: "cwd",
        h: "help",
        v: "version",
        j: "json",
        q: "quiet",
        r: "resume",
      };
      const key = map[a[1]];
      if (!key) continue;
      if (BOOL_FLAGS.has(key)) {
        flags[key] = true;
      } else if (argv[i + 1] && !argv[i + 1].startsWith("-")) {
        flags[key] = argv[i + 1];
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }
    positional.push(a);
  }

  const command = positional[0] ?? "repl";
  return { command, args: positional.slice(1), flags };
}

export function printUsage(): void {
  console.log(`BeanAlis CLI — multi-model coding agent

Usage:
  beanalis                         REPL (default profile: agent)
  beanalis agent <task>            Coding agent + long-run
  beanalis chat <prompt>           Chat / agent by profile
  beanalis models [--routing]
  beanalis doctor | config | index | mcp list
  beanalis git status | diff | ai-commit

Profiles:
  --profile agent     Coding agent with tools + verify gate  [default]
  --profile ask       Read-only Q&A
  --profile power     Long-run delivery — extended budget
  --power / --ask     shortcuts

Permissions:
  --yolo              auto write files + terminal (default)
  --readonly          read-only

Budget:
  --max-steps <n>     tool steps per round (agent default 80)
  --loops <n>         long-run loop count (agent default 15)
  --no-long-run       disable multi-loop long-run
  --no-verify         disable auto lint/test/analyze verify gate
  --done-when <text>  optional completion criteria (default: natural language, LLM judge)
                      auto — infer completion from task + project
                      e.g. --done-when "APK build complete"
                      e.g. --done-when "all tests pass and installable"
                      advanced: file:/cmd:/flutter-apk:release
                      env: BEANALIS_DONE_WHEN

Other:
  -m, --model <name>  -c, --cwd <path>  -j  --no-stream  --no-save
  -r, --resume <id>   Resume session (Kimi-style: session_<uuid> or prefix)
  --sandbox strict|normal|docker   Terminal sandbox (default: normal)
  --no-sandbox              Disable terminal sandbox (catastrophic cmds still blocked)
  --subagents               Enable spawn_subtask delegation (default: agent/power)
  --no-subagents            Disable sub-agents
  --no-subagent-split       Skip interactive parallel split prompt (TTY)
  --no-one-shot             Disable one-shot autopilot (ask before parallel split on TTY)
  --ask-split               Same as --no-one-shot
  BEANALIS_ONE_SHOT=0      Disable one-shot autopilot
  BEANALIS_SUBAGENT_MODEL  Model for spawn_subtask (default: same as parent, e.g. qwen3.8-max-preview)

Sessions (like Kimi \`imi -r session_...\`):
  beanalis session list
  beanalis continue | c               # shorthand: auto-resume last session
  beanalis continue "fix the tests"     # agent task on last session
  beanalis continue chat "where were we?"
  beanalis -r session_abc12345 agent "continue the refactor"
  beanalis -r abc12345 chat "where were we?"
  beanalis -r session_abc12345          # REPL with that session loaded
  beanalis agent --continue "next step" # same as continue, with other flags

Model strategy:
  --single-model      fixed single model (use --model or BEANALIS_DEFAULT_MODEL)
  --multi-model       hybrid multi-model routing (default)
  --model-strategy single|multi
  --no-route          disable auto routing in multi-model mode

Env:
  BEANALIS_API_KEY
  BEANALIS_AGENT_PROFILE=agent|ask|power
  BEANALIS_MODEL_STRATEGY=single|multi

Examples:
  beanalis agent "fix warnings and run tests"
  beanalis c "pick up where we left off"
  beanalis continue "pick up where we left off"
  beanalis -r session_a1b2c3d4 agent "continue fixing tests"
  beanalis --single-model -m qwen3.8-max-preview agent "small change"
  beanalis --profile power agent "large refactor"
  beanalis --done-when "Android APK build complete" agent "fix login and build APK"
  beanalis --done-when auto agent "finish this Rust paper"
  beanalis --profile ask chat "explain the architecture"
`);
}
