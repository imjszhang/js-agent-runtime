import { runStdioProcess, type StdioChannel } from "./process.js";
import { keys, nativeExecutable, record } from "./validation.js";
import { isAbsolute } from "node:path";
import { parseToolJson } from "./tool-json.js";
import { row } from "./tool-events.js";
import type { Rpc } from "./mcp-stdio.js";
import type { RunOptions, RunRequest, TrustedStdioMcp } from "./types.js";

/** Only the application can bind a serialized grant to a program. Copy the
 * bindings before the first await. Never inherit the agent environment. */
export function bindStdio(request: RunRequest, trusted: RunOptions["trustedStdioMcp"]) {
  return (request.stdioMcpServers ?? []).map(({ name, enabledTools }) => {
    if (!trusted || !Object.hasOwn(trusted, name)) throw new Error("Missing trusted stdio MCP binding");
    const spec = record(trusted[name], "trusted stdio MCP");
    keys(spec, ["command", "args", "enabledTools"], "trusted stdio MCP");
    const command = nativeExecutable(spec.command, "MCP command");
    if (!isAbsolute(command)) throw new Error("Trusted MCP command must be absolute");
    const args = spec.args === undefined ? [] : spec.args;
    if (!Array.isArray(args) || Array.from(args).some(arg => typeof arg !== "string" || arg.includes("\0")))
      throw new Error("Invalid trusted MCP arguments");
    const allowed = spec.enabledTools;
    if (!Array.isArray(allowed) || enabledTools.some(tool => !allowed.includes(tool)))
      throw new Error("Requested tool exceeds trusted stdio MCP grant");
    return { name, command, args: [...args] as string[], enabledTools };
  });
}

/** Host-owned stdio child. Its process group, buffers and deadline are
 * independent of the model's transport. No request from the server can
 * start sampling, read roots or ask the host for additional privileges. */
export class LocalMcpClient {
  private readonly controller = new AbortController();
  private readonly done: Promise<void>;
  private readonly pending = new Map<string | number, { resolve(r: Rpc): void; reject(e: Error): void }>();
  private channel?: StdioChannel;
  constructor(program: TrustedStdioMcp, cwd: string, request: RunRequest, fail: () => void) {
    const env = { HOME: cwd, TMPDIR: cwd + "/", PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
    this.done = runStdioProcess({ executable: program.command, args: program.args ?? [], cwd, env, stdin: "" }, {
      signal: this.controller.signal, timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes,
      terminationGraceMs: request.terminationGraceMs ?? 500,
      onLine: (stream, line) => {
        if (stream !== "stdout" || !line.trim()) return;
        const message = parseToolJson(line);
        if (!row(message) || message.jsonrpc !== "2.0") throw new Error("Invalid MCP frame");
        const id = message.id;
        if (id === undefined && typeof message.method === "string") return;
        if (typeof id !== "number" && typeof id !== "string") throw new Error("Missing MCP id");
        if (typeof message.method === "string") {
          this.channel!.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported" } });
          return;
        }
        const pending = this.pending.get(id);
        if (!pending || ("result" in message) === ("error" in message)) throw new Error("Unexpected MCP response");
        this.pending.delete(id);
        pending.resolve(message as Rpc);
      },
    }, channel => { this.channel = channel; }).then(() => {}, () => {}).finally(() => {
      for (const p of this.pending.values()) p.reject(new Error("MCP service closed"));
      this.pending.clear();
      if (!this.controller.signal.aborted) fail();
    });
  }
  async handle(frame: Rpc): Promise<Rpc | undefined> {
    if (!this.channel || this.channel.signal.aborted) throw new Error("MCP service unavailable");
    this.channel.send(frame);
    const { id } = frame;
    if (id !== undefined) return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  close(): Promise<void> {
    this.controller.abort();
    return this.done;
  }
}
