import { parseToolJson } from "./tool-json.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type Row = Record<string, unknown>;
export type ToolDefinition = { name: string; description?: string; inputSchema: Row };
export type ToolRejection = "rpc_invalid" | "rpc_concurrent" | "rpc_disconnected" | "rpc_failed" |
  "rpc_cancelled" | "bridge_timeout" | "bridge_closed" | "id_conflict";
export type ToolEndpointOptions = {
  tools: readonly ToolDefinition[];
  /** The consumer validates each tool's arguments and authorizes business effects. */
  handle: (name: string, args: Row, id: string | number, ticket: string | null) => unknown;
  signal?: AbortSignal;
  /** Synchronously capture the native announcement before reading the body. */
  capture?: () => string | null;
  /** Revoke the strict session on an invalid authenticated operation or lost reply. */
  reject?: (reason: ToolRejection) => void;
  maxBodyBytes?: number;
  integersOnly?: boolean;
  serverName?: string;
};
export type ToolEndpoint = { url: string; token: string; close(): Promise<void> };

const secret = () => randomBytes(32).toString("base64url");
const object = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
const keys = (x: Row, allowed: string[]) => Object.keys(x).every(k => allowed.includes(k));

/** One authenticated local MCP client, one request in flight, no retries. */
export async function openToolEndpoint(options: ToolEndpointOptions): Promise<ToolEndpoint> {
  const { tools, handle, signal, capture, reject, maxBodyBytes = 1024 * 1024,
    integersOnly = false, serverName = "js-agent-runtime" } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || typeof integersOnly !== "boolean" ||
      typeof serverName !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/u.test(serverName) ||
      typeof handle !== "function" || (capture !== undefined && typeof capture !== "function") ||
      (reject !== undefined && typeof reject !== "function")) throw new TypeError("Invalid tool endpoint options");

  // Snapshot the advertised JSON before opening a port.
  const catalog: unknown = JSON.parse(JSON.stringify(structuredClone(tools)));
  const names = new Set<string>();
  if (!Array.isArray(catalog) || !catalog.length || catalog.length > 256) throw new Error("Invalid tool catalog");
  for (const tool of catalog) {
    if (!object(tool) || typeof tool.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(tool.name) ||
      names.has(tool.name) || !object(tool.inputSchema) || tool.inputSchema.type !== "object")
      throw new Error("Invalid tool catalog");
    names.add(tool.name);
  }

  const token = secret(), bearer = Buffer.from("Bearer " + token), session = secret();
  const seen = new Set<string | number>();
  let protocol: string | undefined, ready = false, revoked = false, epoch = 0;
  let activeId: string | number | undefined;
  let active: Promise<unknown> | undefined, closing: Promise<void> | undefined;
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let authenticatedPost = false, operation = false;
    function invalidate(reason: ToolRejection) {
      if (!revoked && reject) {
        revoked = true;
        // Notify the coordinator immediately. A throwing hook must not leave
        // the port open or crash the process in the HTTP event listener.
        try { void Promise.resolve(reject(reason)).catch(() => undefined); } catch { /* already revoked */ }
        void close();
      }
    }
    function fail(status: number, reason: ToolRejection = "rpc_invalid") {
      res.writeHead(status, { Connection: "close" });
      res.end();
      if (authenticatedPost) invalidate(reason);
    }
    const h = req.headers;
    if (revoked || req.url !== "/mcp") return fail(404);
    if (["host", "authorization", "origin", "mcp-session-id", "mcp-protocol-version", "content-type"]
      .some(k => (req.headersDistinct[k]?.length ?? 0) > 1)) return fail(400);
    if (h.host !== host || (h.origin !== undefined && h.origin !== "http://" + host)) return fail(403);
    const auth = Buffer.from(h.authorization ?? "");
    if (auth.length !== bearer.length || !timingSafeEqual(auth, bearer)) return fail(401);
    if (protocol ? h["mcp-session-id"] !== session || h["mcp-protocol-version"] !== protocol :
      h["mcp-session-id"] !== undefined) return fail(404);
    if (req.method === "DELETE" && protocol) {
      if (active && reject) {
        fail(409);
        return invalidate("bridge_closed");
      }
      revoked = true;
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== "POST") return fail(405);
    authenticatedPost = true;
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(h["content-type"] ?? "")) return fail(415);
    if (Number(h["content-length"]) > maxBodyBytes) return fail(413);

    // A slow body cannot inherit a later announcement or a vacated write slot.
    const initial = protocol, version = epoch, busy = Boolean(active);
    let ticket: string | null;
    try { ticket = capture?.() ?? null; } catch { return fail(500); }
    res.on("close", () => { if (operation && !res.writableEnded) invalidate("rpc_disconnected"); });
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBodyBytes) chunks.push(chunk);
      else if (!res.writableEnded) fail(413);
    });
    req.on("error", () => res.destroy());
    req.on("end", async () => {
      if (res.destroyed || res.writableEnded) return;
      if (revoked || initial !== protocol) return fail(409);
      let rpc: unknown;
      try { rpc = parseToolJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)), integersOnly); } catch { return fail(400); }
      if (!object(rpc) || !keys(rpc, ["jsonrpc", "method", "id", "params"]) || rpc.jsonrpc !== "2.0" ||
          typeof rpc.method !== "string") return fail(400);
      const { method, id, params = {} } = rpc;
      if (!object(params)) return fail(400);
      operation = method === "tools/call";
      function reply(result: unknown) {
        if (!res.destroyed) {
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        }
      }
      if (method === "notifications/initialized" && protocol && !ready && id === undefined) {
        ready = true;
        res.writeHead(202);
        res.end();
        return;
      }
      if (reject && ready && method === "notifications/cancelled" && id === undefined) {
        // A cancellation carries no authority. Do not store client-supplied text
        // or treat a late notification as cancellation of a different request.
        res.writeHead(202);
        res.end();
        if (activeId !== undefined && params.requestId === activeId)
          invalidate(params.reason === "bridge_timeout" || params.reason === "bridge_closed"
            ? params.reason : "rpc_cancelled");
        return;
      }
      if (!(typeof id === "number" && Number.isSafeInteger(id) ||
        typeof id === "string" && id.length && id.length <= 128)) return fail(400);
      if (seen.has(id)) return fail(409, "id_conflict");
      if (seen.size >= 16_384) return fail(409);
      seen.add(id);
      if (method === "initialize" && !protocol) {
        if (typeof params.protocolVersion !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(params.protocolVersion))
          return fail(400);
        protocol = params.protocolVersion;
        res.setHeader("Mcp-Session-Id", session);
        if (reject) res.setHeader("X-JS-Agent-Cancel", "1");
        return reply({ protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1" } });
      }
      if (!ready) return fail(409);
      if (method === "tools/list") return reply({ tools: catalog });
      const { name, arguments: args = {} } = params;
      if (!operation || typeof name !== "string" || !names.has(name)) return fail(403);
      if (!keys(params, ["name", "arguments"]) || !object(args)) return fail(400);
      if (active || busy || version !== epoch) return fail(409, "rpc_concurrent");

      // Register the promise before invoking user code, even for a synchronous
      // abort from the callback. A lost HTTP reply cannot undo an admitted call.
      epoch++;
      activeId = id;
      active = Promise.resolve().then(() => handle(name, args, id, ticket));
      try {
        const text = JSON.stringify(await active);
        if (!text || text.includes(token) || text.includes(session)) throw new Error("Invalid tool result");
        reply({ content: [{ type: "text", text }] });
      } catch {
        reply({ isError: true, content: [{ type: "text", text: "Tool failed" }] });
        invalidate("rpc_failed");
      } finally {
        activeId = undefined;
        active = undefined;
      }
    });
  });

  function close(): Promise<void> {
    revoked = true;
    signal?.removeEventListener("abort", close);
    if (!closing) {
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      closing = (async () => {
        try { await active; } catch { /* reported by the request handler */ }
        server.closeAllConnections();
        await stopped;
      })();
    }
    return closing;
  }

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "127.0.0.1:" + (server.address() as AddressInfo).port;
  if (signal?.aborted) { await close(); signal.throwIfAborted(); }
  signal?.addEventListener("abort", close, { once: true });
  return { url: "http://" + host + "/mcp", token, close };
}
