import { createServer, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { parseToolJson } from "./tool-json.js";
import { row, type Row } from "./tool-events.js";
import type { McpHttpBridge, Rpc } from "./mcp-stdio.js";
import type { LocalMcpClient } from "./mcp-local.js";

type Upstream = McpHttpBridge | LocalMcpClient;
type Admission = (tool: string, args: Row) => Promise<(ok: boolean) => void>;
const relay = fileURLToPath(new URL("./acp-relay.js", import.meta.url));

/** One private relay per explicit server. A permission label from the CLI
 * is not sufficient: enforce the grant again on the actual MCP transport. */
export class AcpMcp {
  private readonly server = createServer(socket => this.accept(socket));
  private socket?: Socket;
  private closing = false;
  private initialized = false;
  private sequence = 0;
  private catalog: Row[] = [];
  private readonly ids = new Set<string | number>();
  readonly names = new Set<string>();
  listed = false;
  constructor(readonly name: string, private readonly client: Upstream,
              private readonly enabled: string[] | undefined, private readonly admit: Admission,
              private readonly fail: () => void, private readonly limit: number) {}

  private async request(method: string, params: Row) {
    if (this.closing) throw new Error("MCP session closed");
    const reply = await this.client.handle({ jsonrpc: "2.0", id: ++this.sequence, method, params });
    if (this.closing || !reply || reply.error || !row(reply.result)) throw new Error("Invalid MCP response");
    return reply.result as Row;
  }

  async open(address: string) {
    const init = await this.request("initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "js-agent-runtime", version: "1" },
    });
    if (typeof init.protocolVersion !== "string") throw new Error("Invalid MCP initialization");
    await this.client.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
    const seen = new Set<string>();
    let cursor: unknown;
    do {
      const page = await this.request("tools/list", cursor ? { cursor } : {});
      if (!Array.isArray(page.tools)) throw new Error("Missing MCP catalog");
      for (const tool of page.tools) {
        if (!row(tool) || typeof tool.name !== "string") throw new Error("Invalid MCP tool");
        if (this.enabled && !this.enabled.includes(tool.name)) continue;
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(tool.name) || this.names.has(tool.name) ||
            !row(tool.inputSchema) || tool.inputSchema.type !== "object") throw new Error("Invalid MCP tool");
        this.names.add(tool.name);
        this.catalog.push(tool);
      }
      cursor = page.nextCursor;
      if (cursor === undefined) break;
      if (!cursor || typeof cursor !== "string" || seen.has(cursor) || seen.size >= 99) throw new Error("Invalid MCP cursor");
      seen.add(cursor);
    } while (true);
    if (this.enabled && this.names.size !== this.enabled.length) throw new Error("Missing granted MCP tool");
    if (this.closing) throw new Error("MCP session closed");
    this.server.listen(address);
    await once(this.server, "listening");
    this.server.on("error", this.fail);
    return { name: this.name, command: process.execPath, args: [relay, address], env: [] };
  }

  private accept(socket: Socket) {
    if (this.closing || this.socket) { socket.destroy(); return; }
    this.socket = socket;
    this.server.close();
    socket.on("error", () => { if (!this.closing) this.fail(); });
    socket.on("close", () => { if (!this.closing) this.fail(); });
    let buffer = "", bytes = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    socket.on("data", (chunk: Buffer) => {
      if (this.closing) return;
      try {
        bytes += chunk.length;
        if (bytes > this.limit) throw new Error("MCP input limit");
        buffer += decoder.decode(chunk, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n")) >= 0 && !this.closing) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (line.trim()) void this.dispatch(parseToolJson(line)).catch(this.fail);
        }
      } catch { this.fail(); }
    });
  }

  private async dispatch(frame: unknown) {
    if (!row(frame) || frame.jsonrpc !== "2.0" || typeof frame.method !== "string") throw new Error("Invalid MCP frame");
    const { id, method, params } = frame;
    if (id === undefined && method.startsWith("notifications/")) return;
    if ((typeof id !== "string" && typeof id !== "number") || this.ids.has(id)) throw new Error("Invalid MCP id");
    this.ids.add(id);
    const reply: Rpc = { jsonrpc: "2.0", id };
    // agy probes for the optional server/discover extension before the MCP
    // handshake. Decline it locally, then allow the usual initialize flow.
    if (method === "server/discover") reply.error = { code: -32601, message: "Unsupported MCP method" };
    else if (method === "initialize" && !this.initialized && row(params) && typeof params.protocolVersion === "string") {
      this.initialized = true;
      reply.result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: this.name, version: "1" } };
    } else if (!this.initialized || method === "initialize") throw new Error("Invalid MCP handshake");
    else if (method === "ping") reply.result = {};
    else if (method === "tools/list") {
      reply.result = { tools: this.catalog };
      this.listed = true;
    } else if (method === "tools/call") {
      if (!this.listed || !row(params) || typeof params.name !== "string" || !this.names.has(params.name) ||
          (params.arguments !== undefined && !row(params.arguments))) throw new Error("Unauthorized MCP call");
      const done = await this.admit(params.name, params.arguments ?? {});
      const result = await this.request("tools/call", { name: params.name, arguments: params.arguments ?? {} });
      if (!Array.isArray(result.content)) throw new Error("Invalid tool content");
      done(!result.isError);
      reply.result = result; // Keep native content blocks, including images.
    } else reply.error = { code: -32601, message: "Unsupported MCP method" };
    if (!this.closing) this.socket!.write(JSON.stringify(reply) + "\n");
  }

  close(): Promise<void> {
    this.closing = true;
    this.socket?.destroy();
    if (this.server.listening) this.server.close();
    return this.client.close();
  }
}
