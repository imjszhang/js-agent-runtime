import { request as http } from "node:http";
import { request as https } from "node:https";
import { Readable } from "node:stream";
import { McpHttpBridge, type McpTransport } from "./mcp-stdio.js";
import { row } from "./tool-events.js";
import type { StdioChannel } from "./process.js";
import type { ToolDefinition } from "./tool-endpoint.js";
import type { McpServer, OutputParser } from "./types.js";

// A host with NODE_USE_ENV_PROXY can send even numeric loopback URLs through
// its proxy. Use a direct, single-use socket. Never follow a redirect.
export const directMcp: McpTransport = (url, { method, headers, signal, body }) => new Promise((resolve, reject) => {
  const endpoint = new URL(url);
  const send = endpoint.protocol === "https:" ? https : http;
  const req = send(endpoint, { method, headers, signal, agent: false }, response => {
    const status = response.statusCode ?? 500;
    if (status < 200 || status > 299) {
      response.destroy();
      reject(new Error("Local MCP request failed"));
      return;
    }
    const headers = new Headers();
    for (const name of ["content-type", "mcp-session-id", "x-js-agent-cancel"]) {
      const value = response.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const empty = status === 204 || status === 205;
    if (empty) response.resume();
    // @types/node and lib.dom declare the same Web stream with different overloads.
    const stream = empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
    resolve(new Response(stream, { status, headers }));
  });
  req.on("error", reject);
  req.end(body);
});

/** The child sees only its own protocol. The host owns the HTTP bearer. */
export type ToolPort = StdioChannel & {
  /** Only the owning session classifies a declined successor, never its text. */
  isNotice?(nativeId: string): boolean;
  report(data: unknown): void;
  catalog(): Promise<ToolDefinition[]>;
  call(id: string, name: string, args: Record<string, unknown>): Promise<string>;
};
export type InteractiveParser = OutputParser & { connect(port: ToolPort, runtimeVersion: string): void };
export function interactive(parser: OutputParser): parser is InteractiveParser {
  return "connect" in parser && typeof parser.connect === "function";
}

export function toolPort(channel: StdioChannel, server: McpServer, token: string, report: ToolPort["report"],
                         delivered: () => Promise<void>, isNotice?: ToolPort["isNotice"]): ToolPort {
  if (!["127.0.0.1", "[::1]"].includes(new URL(server.url).hostname)) throw new Error("Expected a local MCP endpoint");
  const client = new McpHttpBridge({ url: server.url, enabledTools: server.enabledTools }, token, directMcp);
  const { signal } = channel;
  signal.addEventListener("abort", () => { void client.close(); }, { once: true });
  async function request(id: string, method: string, params: Record<string, unknown>) {
    signal.throwIfAborted();
    const response = await client.handle({ jsonrpc: "2.0", id, method, params });
    signal.throwIfAborted();
    if (!response || response.error || !row(response.result)) throw new Error("Local MCP request failed");
    return response.result;
  }
  return {
    ...channel, report, isNotice,
    async catalog() {
      await request("initialize", "initialize", { protocolVersion: "2025-06-18" });
      await client.handle({ jsonrpc: "2.0", method: "notifications/initialized" });
      const { tools } = await request("list", "tools/list", {});
      if (!Array.isArray(tools) || tools.length !== server.enabledTools?.length ||
          tools.some(t => !row(t) || typeof t.name !== "string" || !server.enabledTools?.includes(t.name) ||
            !row(t.inputSchema) || t.inputSchema.type !== "object" ||
            (t.description !== undefined && typeof t.description !== "string"))) throw new Error("Invalid tool catalog");
      return tools;
    },
    async call(id, name, args) {
      // The observer must have processed the announcement before HTTP headers
      // arrive. A failed/aborted observer cannot race a tool side effect.
      await delivered();
      const result = await request(id, "tools/call", { name, arguments: args });
      const { content } = result;
      if (result.isError || !Array.isArray(content) || content.length !== 1 ||
          content[0]?.type !== "text" || typeof content[0].text !== "string") throw new Error("Invalid tool result");
      return content[0].text;
    },
  };
}
