import { McpManager } from "@beanalis/mcp-client";
import { ui } from "../lib/ui.js";

export async function cmdMcp(
  args: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const sub = args[0] ?? "list";
  const workspaceRoot = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const paths = [
    ...(typeof flags.mcp === "string" ? [flags.mcp] : []),
    ...McpManager.defaultConfigPaths(workspaceRoot),
  ];
  const cfg = await McpManager.loadConfig(paths);
  if (!cfg) {
    ui.warn("No MCP config found. Create .beanalis/mcp.json");
    console.log(`
Example:
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    }
  }
}
`);
    process.exitCode = 1;
    return;
  }

  if (sub === "list" || sub === "ls") {
    const mgr = new McpManager();
    try {
      const tools = await mgr.connectAll(cfg);
      if (flags.json === true) {
        console.log(JSON.stringify({ servers: Object.keys(cfg.mcpServers), tools }, null, 2));
      } else {
        console.log(ui.bold("MCP tools\n"));
        for (const t of tools) {
          console.log(
            `  ${ui.cyan(t.qualifiedName)}  ${ui.dim(`(${t.server}/${t.name})`)}`
          );
          if (t.description) console.log(ui.dim(`    ${t.description.slice(0, 100)}`));
        }
        if (!tools.length) ui.info("No tools (servers may have failed to start)");
      }
    } finally {
      await mgr.close();
    }
    return;
  }

  ui.error(`Unknown mcp subcommand: ${sub}`);
  process.exitCode = 1;
}
