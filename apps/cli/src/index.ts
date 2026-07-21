#!/usr/bin/env node
import { CLI_VERSION, loadDotEnv } from "./lib/env.js";
import { parseArgs, printUsage } from "./lib/args.js";
import { ui } from "./lib/ui.js";

async function main(): Promise<void> {
  const envPath = await loadDotEnv();
  if (process.env.BEANALIS_DEBUG === "1" && envPath) {
    ui.dim(`loaded env: ${envPath}`);
  }

  const { command, args, flags } = parseArgs(process.argv.slice(2));

  if (flags.help === true || command === "help" || command === "-h" || command === "--help") {
    printUsage();
    return;
  }

  if (flags.version === true || command === "version" || command === "-v") {
    console.log(`beanalis-cli ${CLI_VERSION}`);
    return;
  }

  switch (command) {
    case "chat": {
      const { cmdChat } = await import("./commands/chat.js");
      await cmdChat(args, flags);
      break;
    }
    case "agent":
    case "run": {
      const { cmdAgent } = await import("./commands/agent.js");
      await cmdAgent(args, flags);
      break;
    }
    case "models":
    case "model": {
      const { cmdModels } = await import("./commands/models.js");
      await cmdModels(args, flags);
      break;
    }
    case "session":
    case "sessions": {
      const { cmdSession } = await import("./commands/session.js");
      await cmdSession(args, flags);
      break;
    }
    case "config":
    case "cfg": {
      const { cmdConfig } = await import("./commands/config.js");
      await cmdConfig(args, flags);
      break;
    }
    case "doctor": {
      const { cmdDoctor } = await import("./commands/doctor.js");
      await cmdDoctor(args, flags);
      break;
    }
    case "index": {
      const { cmdIndex } = await import("./commands/indexCmd.js");
      await cmdIndex(args, flags);
      break;
    }
    case "mcp": {
      const { cmdMcp } = await import("./commands/mcp.js");
      await cmdMcp(args, flags);
      break;
    }
    case "continue":
    case "cont":
    case "c": {
      const { cmdContinue } = await import("./commands/continue.js");
      await cmdContinue(args, flags);
      break;
    }
    case "git": {
      const { cmdGit } = await import("./commands/git.js");
      await cmdGit(args, flags);
      break;
    }
    case "repl":
    case "i":
    case "interactive": {
      const { cmdRepl } = await import("./commands/repl.js");
      await cmdRepl(args, flags);
      break;
    }
    default: {
      if (command && !command.startsWith("-")) {
        const { cmdChat } = await import("./commands/chat.js");
        await cmdChat([command, ...args], flags);
        break;
      }
      ui.error(`Unknown command: ${command}`);
      printUsage();
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  ui.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
