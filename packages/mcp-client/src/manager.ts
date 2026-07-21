import { readFile, access } from "node:fs/promises";
import { join } from "node:path";
import type { Tool, ExecutionContext } from "@beanalis/agent-runtime";
import { McpClient } from "./client.js";
import type { McpConfigFile, McpServerConfig, McpToolDescriptor } from "./types.js";

export class McpManager {
  private clients = new Map<string, McpClient>();
  private toolsByQualified = new Map<string, { client: McpClient; name: string }>();

  static async loadConfig(paths: string[]): Promise<McpConfigFile | null> {
    for (const p of paths) {
      try {
        await access(p);
        const raw = await readFile(p, "utf-8");
        return JSON.parse(raw) as McpConfigFile;
      } catch {
        // next
      }
    }
    return null;
  }

  static defaultConfigPaths(workspaceRoot: string): string[] {
    return [
      join(workspaceRoot, ".beanalis", "mcp.json"),
      join(workspaceRoot, "mcp.json"),
    ];
  }

  async connectAll(config: McpConfigFile): Promise<McpToolDescriptor[]> {
    const all: McpToolDescriptor[] = [];
    for (const [name, serverCfg] of Object.entries(config.mcpServers ?? {})) {
      if (serverCfg.disabled) continue;
      try {
        await this.connect(name, serverCfg);
        const client = this.clients.get(name)!;
        all.push(...client.toolDescriptors);
      } catch (err) {
        console.error(
          `[mcp] failed to start ${name}:`,
          err instanceof Error ? err.message : err
        );
      }
    }
    return all;
  }

  async connect(name: string, config: McpServerConfig): Promise<McpClient> {
    const existing = this.clients.get(name);
    if (existing) return existing;
    const client = new McpClient(name, config);
    await client.start();
    this.clients.set(name, client);
    for (const t of client.toolDescriptors) {
      this.toolsByQualified.set(t.qualifiedName, { client, name: t.name });
    }
    return client;
  }

  listTools(): McpToolDescriptor[] {
    const out: McpToolDescriptor[] = [];
    for (const c of this.clients.values()) out.push(...c.toolDescriptors);
    return out;
  }

  /** Convert MCP tools into AgentRuntime Tool[] */
  toAgentTools(): Tool[] {
    return this.listTools().map((desc) => {
      const schema = desc.inputSchema ?? {
        type: "object",
        properties: {},
      };
      return {
        name: desc.qualifiedName,
        description:
          desc.description ??
          `MCP tool ${desc.name} from server ${desc.server}`,
        parameters: schema,
        execute: async (args: Record<string, unknown>, _ctx: ExecutionContext) => {
          const entry = this.toolsByQualified.get(desc.qualifiedName);
          if (!entry) throw new Error(`MCP tool not registered: ${desc.qualifiedName}`);
          const result = await entry.client.callTool(entry.name, args);
          return result;
        },
      };
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.clients.values()].map((c) => c.close()));
    this.clients.clear();
    this.toolsByQualified.clear();
  }
}
