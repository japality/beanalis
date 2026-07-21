import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  McpServerConfig,
  McpToolDescriptor,
} from "./types.js";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

/**
 * Minimal MCP client over stdio (JSON-RPC 2.0, line-delimited or Content-Length).
 * Implements initialize + tools/list + tools/call.
 */
export class McpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private contentLengthMode = false;
  private tools: McpToolDescriptor[] = [];
  private closed = false;
  private startPromise: Promise<void> | null = null;

  constructor(
    readonly serverName: string,
    private config: McpServerConfig
  ) {}

  get toolDescriptors(): McpToolDescriptor[] {
    return this.tools;
  }

  async start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    if (this.proc) return;
    const env = { ...process.env, ...this.config.env };
    this.proc = spawn(this.config.command, this.config.args ?? [], {
      cwd: this.config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.on("error", (err) => {
      this.failAllPending(
        new Error(
          `MCP server ${this.serverName} failed to start: ${err.message}`
        )
      );
    });

    this.proc.stderr.on("data", (chunk: Buffer) => {
      if (process.env.BEANALIS_MCP_DEBUG === "1") {
        console.error(`[mcp:${this.serverName}]`, chunk.toString("utf-8").slice(0, 500));
      }
    });

    this.proc.stdout.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });

    this.proc.on("exit", (code) => {
      this.closed = true;
      this.failAllPending(
        new Error(`MCP server ${this.serverName} exited (${code ?? "signal"})`)
      );
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      clientInfo: { name: "beanalis", version: "0.0.1" },
    });
    this.notify("notifications/initialized", {});

    const listed = (await this.request("tools/list", {})) as {
      tools?: Array<{
        name: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
      }>;
    };
    this.tools = (listed.tools ?? []).map((t) => ({
      server: this.serverName,
      name: t.name,
      qualifiedName: qualifyToolName(this.serverName, t.name),
      description: t.description,
      inputSchema: t.inputSchema,
    }));
  }

  async callTool(
    name: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    const result = await this.request("tools/call", {
      name,
      arguments: args,
    });
    return result;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (!this.proc) return;
    this.proc.stdin.end();
    this.proc.kill("SIGTERM");
    this.proc = null;
    this.startPromise = null;
  }

  private failAllPending(err: Error): void {
    this.closed = true;
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  private notify(method: string, params: unknown): void {
    const msg: JsonRpcNotification = { jsonrpc: "2.0", method, params };
    this.write(msg);
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed || !this.proc) {
      return Promise.reject(new Error(`MCP server ${this.serverName} not running`));
    }
    const id = this.nextId++;
    const msg: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, 60_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write(msg);
    });
  }

  private write(msg: object): void {
    if (!this.proc?.stdin.writable) return;
    const body = JSON.stringify(msg);
    this.proc.stdin.write(
      `Content-Length: ${Buffer.byteLength(body, "utf-8")}\r\n\r\n${body}`
    );
  }

  private drainBuffer(): void {
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd >= 0) {
        const header = this.buffer.subarray(0, headerEnd).toString("utf-8");
        const match = /content-length:\s*(\d+)/i.exec(header);
        if (match) {
          this.contentLengthMode = true;
          const len = Number(match[1]);
          const bodyStart = headerEnd + 4;
          if (this.buffer.length < bodyStart + len) return;
          const bodyBuf = this.buffer.subarray(bodyStart, bodyStart + len);
          this.buffer = this.buffer.subarray(bodyStart + len);
          this.handleMessage(bodyBuf.toString("utf-8"));
          continue;
        }
      }

      if (!this.contentLengthMode) {
        const nl = this.buffer.indexOf("\n");
        if (nl < 0) return;
        const lineBuf = this.buffer.subarray(0, nl);
        this.buffer = this.buffer.subarray(nl + 1);
        const line = lineBuf.toString("utf-8").trim();
        if (!line) continue;
        this.handleMessage(line);
        continue;
      }

      return;
    }
  }

  private handleMessage(raw: string): void {
    let msg: JsonRpcResponse | JsonRpcNotification;
    try {
      msg = JSON.parse(raw) as JsonRpcResponse;
    } catch {
      return;
    }
    if ("id" in msg && msg.id != null && this.pending.has(Number(msg.id))) {
      const p = this.pending.get(Number(msg.id))!;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        p.reject(new Error(msg.error.message));
      } else {
        p.resolve(msg.result);
      }
    }
  }
}

export function qualifyToolName(server: string, name: string): string {
  const s = server.replace(/[^a-zA-Z0-9_]/g, "_");
  const n = name.replace(/[^a-zA-Z0-9_]/g, "_");
  return `mcp_${s}_${n}`;
}

export function parseQualifiedToolName(
  qualified: string
): { server: string; name: string } | null {
  if (!qualified.startsWith("mcp_")) return null;
  const rest = qualified.slice(4);
  const idx = rest.indexOf("_");
  if (idx < 0) return null;
  return { server: rest.slice(0, idx), name: rest.slice(idx + 1) };
}

/** Parse Content-Length framed JSON-RPC messages from a byte buffer (for tests). */
export function drainContentLengthFrames(buffer: Buffer): {
  messages: string[];
  rest: Buffer;
} {
  const messages: string[] = [];
  let rest = buffer;
  while (true) {
    const headerEnd = rest.indexOf("\r\n\r\n");
    if (headerEnd < 0) break;
    const header = rest.subarray(0, headerEnd).toString("utf-8");
    const match = /content-length:\s*(\d+)/i.exec(header);
    if (!match) {
      rest = rest.subarray(headerEnd + 4);
      continue;
    }
    const len = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (rest.length < bodyStart + len) break;
    messages.push(rest.subarray(bodyStart, bodyStart + len).toString("utf-8"));
    rest = rest.subarray(bodyStart + len);
  }
  return { messages, rest };
}
