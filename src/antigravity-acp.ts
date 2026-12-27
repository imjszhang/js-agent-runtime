import { chmod, copyFile, lstat, mkdir, realpath, rm } from "node:fs/promises";
import { constants, mkdtempSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { declaredName, describeRejection, type AcpToolRejection } from "./antigravity-diagnostics.js";
import { AntigravityUsage } from "./antigravity-usage.js";
import { AcpMcp } from "./acp-mcp.js";
import { McpHttpBridge } from "./mcp-stdio.js";
import { LocalMcpClient, type bindStdio } from "./mcp-local.js";
import { directMcp } from "./tool-stdio.js";
import { agyInput, agyOutput, checkAgyModel, helium } from "./antigravity-tools.js";
import { ANTIGRAVITY_STRICT_VERSION } from "./metadata.js";
import { overlaps } from "./validation.js";
import { nonempty, row, toolArgumentsHash, type Row } from "./tool-events.js";
import type { StdioChannel } from "./process.js";
import type { OutputParser, ParsedOutput, RunRequest } from "./types.js";

type Call = { tool: string; argsHash?: string; stage: "new" | "granted" | "active" | "returned" | "completed" };
type Context = {
  bindings: ReturnType<typeof bindStdio>; tokens: string[]; stateDir: string;
  report(data: Row): void; delivered(): Promise<void>;
};
const loginPath = ".gemini/antigravity-cli/antigravity-oauth-token";
async function statIfPresent(file: string) {
  try { return await lstat(file); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
}

export class AcpLoginError extends Error {
  constructor() {
    super("A private file-based Antigravity login is required. Sign in separately with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true.");
  }
}

/** Stage only the native cached login, never user settings, plugins or hooks.
 * A refresh must be free to replace or truncate the file without writing back. */
export async function prepareAcpHome(home: string, workspace: string, loginHome = homedir()) {
  if (process.platform === "win32") throw new Error("Antigravity ACP currently requires POSIX");
  for (const name of [".agents", ".agent", ".gemini"]) {
    if (await statIfPresent(path.join(workspace, name))) throw new Error("Use a staged workspace without Antigravity customizations");
  }
  const target = path.join(home, loginPath);
  try {
    const source = path.join(await realpath(loginHome), loginPath);
    const stat = await lstat(source);
    if (!stat.isFile() || stat.uid !== process.getuid!() || stat.nlink !== 1 ||
        stat.size === 0 || (stat.mode & 0o077) || await realpath(source) !== source ||
        overlaps(path.dirname(source), await realpath(workspace))) throw new AcpLoginError();
    const root = await lstat(home);
    if (!root.isDirectory() || root.uid !== process.getuid!() || (root.mode & 0o077)) throw new AcpLoginError();
    // Exclusive directories reject links or files left by a previous CLI step.
    await mkdir(path.join(home, ".gemini"), { mode: 0o700 });
    await mkdir(path.dirname(target), { mode: 0o700 });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o600);
    const after = await lstat(source);
    if (stat.ino !== after.ino || stat.dev !== after.dev || stat.ctimeMs !== after.ctimeMs) throw new AcpLoginError();
  } catch {
    // Filesystem errors can contain personal paths. Only expose a fixed diagnostic.
    throw new AcpLoginError();
  }
}

function requireFrame(test: unknown, detail: string): asserts test {
  if (!test) throw new Error(detail);
}

/** One JSON-RPC session and one turn. Expose projected messages and real
 * upstream tool activity only, never raw ACP packets or account metadata. */
export class AntigravityAcp implements OutputParser {
  private readonly result: ParsedOutput = { completed: false, failed: false, text: "", error: null,
    usage: null, cost: null, sessionId: null, responseModel: null };
  private readonly usage = new AntigravityUsage();
  private readonly bridges: AcpMcp[] = [];
  private readonly calls = new Map<string, Call>();
  private readonly permissions = new Set<string | number>();
  private channel!: StdioChannel;
  private context!: Context;
  private stage = "";
  private id = 0;
  private socketDir?: string;
  private cleanup?: Promise<void>;
  private canClose = false;
  private selected = false;
  private verified = false;
  private checking?: { id: unknown; params: Row };

  constructor(private readonly request: RunRequest) {}

  start(channel: StdioChannel, context: Context) {
    this.channel = channel;
    this.context = context;
    channel.signal.addEventListener("abort", () => this.revoke(), { once: true });
    this.ask("initialize", { protocolVersion: 1, clientCapabilities: {} });
  }
  private ask(method: string, params: Row) {
    this.stage = method;
    this.channel.send({ jsonrpc: "2.0", id: ++this.id, method, params });
  }
  // A declaration precedes the projected native start and may still be
  // awaiting permission at shutdown. Count it exactly once.
  get unprojectedCalls() {
    let n = 0;
    for (const call of this.calls.values()) if (call.stage === "new") n++;
    return n;
  }
  private fail(detail: string, reason?: "transport_failed" | "provider_failed") {
    if (this.result.failed || this.channel.signal.aborted) return;
    this.result.failed = true;
    this.result.error = "Antigravity ACP: " + detail;
    this.channel.fail(reason);
  }
  private revoke() {
    this.cleanup ??= Promise.all(this.bridges.map(b => b.close())).then(() => {});
  }
  async dispose() {
    this.revoke();
    try { await this.cleanup; }
    finally { if (this.socketDir) await rm(this.socketDir, { recursive: true, force: true }); }
  }
  private async open() {
    const { tokens, stateDir, bindings } = this.context;
    // Short paths also work under long macOS TMPDIRs. mkdtemp creates a
    // private directory, removed even when a session fails before startup.
    this.socketDir = mkdtempSync("/tmp/js-acp-");
    const add = (name: string, tools: string[] | undefined, client: McpHttpBridge | LocalMcpClient) => {
      this.bridges.push(new AcpMcp(name, client, tools, (tool, args) => this.admit(name, tool, args),
        () => this.fail("MCP transport or authorization failed", "transport_failed"), this.request.maxOutputBytes ?? 16_777_216));
    };
    for (const [i, server] of (this.request.mcpServers ?? []).entries()) {
      add(server.name, server.enabledTools, new McpHttpBridge(server, tokens[i]!, directMcp));
    }
    for (const [i, binding] of bindings.entries()) {
      const cwd = path.join(stateDir, "stdio-" + i);
      mkdirSync(cwd, { mode: 0o700 });
      add(binding.name, binding.enabledTools, new LocalMcpClient(binding, cwd, this.request, () => this.fail("Local MCP service exited", "transport_failed")));
    }
    const servers = await Promise.all(this.bridges.map((b, i) => b.open(path.join(this.socketDir!, String(i)))));
    if (this.channel.signal.aborted) return;
    // agy 1.5.29 identifies permission prompts by tool title alone.
    const names = this.bridges.flatMap(server => [...server.names]);
    if (names.length !== new Set(names).size) return this.fail("Ambiguous tool names across MCP servers");
    this.ask("session/new", { cwd: this.request.workspace, mcpServers: servers });
  }

  private async admit(server: string, tool: string, args: Row) {
    const entry = [...this.calls].find(([, call]) => call.tool === tool && call.stage === "granted");
    requireFrame(this.stage === "session/prompt" && entry && !this.cleanup, "Unapproved tool call");
    const [toolCallId, call] = entry;
    if (this.request.strictTools) requireFrame(this.verified && call.argsHash === toolArgumentsHash(args),
      "MCP arguments do not match native request");
    call.stage = "active";
    const report = (status: string) => this.context.report({ server, toolName: tool, toolCallId, status });
    if (!this.request.strictTools) report("started");
    await this.context.delivered();
    this.channel.signal.throwIfAborted();
    requireFrame(!this.cleanup, "Revoked tool call");
    return (ok: boolean) => {
      if (this.cleanup) return;
      call.stage = "returned";
      if (!this.request.strictTools) report(ok ? "completed" : "failed");
      if (!ok) this.fail("MCP tool returned an error");
    };
  }

  private permission(id: unknown, params: Row) {
    const { toolCall, options } = params;
    requireFrame((typeof id === "string" || typeof id === "number") && !this.permissions.has(id), "Invalid permission id");
    this.permissions.add(id);
    const call = row(toolCall) && typeof toolCall.toolCallId === "string" && this.calls.get(toolCall.toolCallId);
    const choices = Array.isArray(options) ? options.filter(o => row(o) && o.kind === "allow_once") : [];
    const optionId = choices[0]?.optionId;
    if (this.stage !== "session/prompt" || !call || call.stage !== "new" ||
        !row(toolCall) || toolCall.title !== "MCP Tool " + call.tool ||
        choices.length !== 1 || !nonempty(optionId) || !Array.isArray(options) ||
        options.filter(o => o?.optionId === optionId).length !== 1) {
      this.channel.send({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      return this.fail("Unrecognized tool permission");
    }
    if (this.request.strictTools) {
      requireFrame(this.selected && !this.checking && toolCall.status === "pending" &&
        agyInput(toolCall, this.bridges[0]!.name, call.tool) === call.argsHash, "Permission identity mismatch");
      if (!this.verified) {
        // session/new omits cwd, and a session is first listed after prompting.
        // Hold the first permission until agy itself attests the current root.
        this.checking = { id, params };
        this.channel.send({ jsonrpc: "2.0", id: "check-cwd", method: "session/list", params: { cwd: this.request.workspace } });
        return;
      }
      this.project("started", toolCall.toolCallId as string, call);
    }
    call.stage = "granted";
    this.channel.send({ jsonrpc: "2.0", id, result: { outcome: { outcome: "selected", optionId } } });
  }

  private project(phase: "started" | "completed", id: string, call: Call, outputHash?: string) {
    this.context.report({ phase, session: this.result.sessionId, id, name: call.tool, server: this.bridges[0]!.name,
      argsHash: call.argsHash, ...(outputHash && { outputHash }) });
  }

  private verifiedRoot(result: unknown) {
    const pending = this.checking;
    requireFrame(pending && row(result) && Array.isArray(result.sessions) && result.sessions.length === 1 &&
      result.sessions[0]?.sessionId === this.result.sessionId && result.sessions[0].cwd === this.request.workspace &&
      !result.nextCursor, "Unverified ACP workspace");
    this.checking = undefined;
    this.verified = true;
    this.result.responseModel = helium;
    this.context.report({ phase: "init", session: this.result.sessionId, model: helium, cwd: this.request.workspace });
    this.permissions.delete(pending.id as string | number);
    this.permission(pending.id, pending.params);
  }

  private update(update: unknown): ReturnType<OutputParser["push"]> {
    requireFrame(row(update) && nonempty(update.sessionUpdate), "Malformed update");
    const kind = update.sessionUpdate;
    if (this.request.strictTools && kind === "config_option_update") {
      checkAgyModel(update.configOptions);
      this.selected = true;
    }
    if (this.request.strictTools && kind === "current_mode_update")
      requireFrame(update.currentModeId === "default", "Unexpected permission mode");
    if (this.stage === "session/prompt" && kind === "usage_update") this.usage.observe(update);
    if (kind === "agent_message_chunk") {
      requireFrame(this.stage === "session/prompt" && row(update.content) && update.content.type === "text" &&
        typeof update.content.text === "string", "Unexpected message");
      this.result.text += update.content.text;
      return [{ type: "message", data: { delta: update.content.text, text: this.result.text } }];
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = update.toolCallId;
      requireFrame(this.stage === "session/prompt" && nonempty(id), "Unexpected tool event");
      if (kind === "tool_call") {
        const tool = declaredName(update.title);
        const allowed = tool && this.bridges.some(b => b.listed && b.names.has(tool));
        const prior = this.calls.get(id);
        if (!allowed || prior) {
          const known = tool && this.bridges.some(b => b.names.has(tool));
          // Revoke before notifying observers. A title and even a rejected
          // identifier can contain private data. Project only closed facts.
          this.fail("Unknown or duplicate tool");
          let outstanding = 0;
          for (const call of this.calls.values()) if (call.stage !== "completed") outstanding++;
          return [{ type: "diagnostic", data: {
            code: "acp_tool_rejected", titleValid: !!tool,
            catalog: !tool ? "unchecked" : allowed ? "match" : known ? "unlisted" : "outside",
            duplicateId: !!prior, priorStage: prior?.stage ?? null, outstanding,
            ...(this.request.strictTools && { context: describeRejection("declaration", update,
              this.bridges[0]!, !!prior, outstanding) }),
          } }];
        }
        if (this.request.strictTools) {
          requireFrame(this.selected && ![...this.calls.values()].some(c =>
            c.stage === "new" || c.stage === "granted" || c.stage === "active"), "Overlapping ACP tool declarations");
        }
        this.calls.set(id, { tool, stage: "new", ...(this.request.strictTools &&
          { argsHash: agyInput(update, this.bridges[0]!.name, tool) }) });
      }
      const call = this.calls.get(id);
      requireFrame(call && (update.title == null || update.title === "MCP Tool " + call.tool), "Tool identity changed");
      if (this.request.strictTools) {
        requireFrame(call.stage !== "completed" && agyInput(update, this.bridges[0]!.name, call.tool) === call.argsHash &&
          ((update.status === "completed" && kind === "tool_call_update") ||
            ((update.status === "pending" || update.status === "in_progress") &&
              update.rawOutput == null && update.content == null)), "Invalid ACP tool update");
      }
      if (update.status === "failed") this.fail("Native tool call failed");
      if (update.status === "completed") {
        requireFrame(call.stage === "returned", "Unverified tool completion");
        if (this.request.strictTools) this.project("completed", id, call, agyOutput(update));
        call.stage = "completed";
      }
    }
    return [];
  }

  private prompt() {
    if (!this.request.strictTools) this.result.responseModel = this.request.target.backend.model;
    this.ask("session/prompt", { sessionId: this.result.sessionId, prompt: [{ type: "text", text: this.request.prompt }] });
  }
  private response(result: unknown) {
    const model = this.request.target.backend.model;
    requireFrame(row(result), "Invalid RPC result");
    switch (this.stage) {
      case "initialize": {
        requireFrame(result.protocolVersion === 1 && row(result.agentCapabilities), "Unsupported protocol");
        const caps = result.agentCapabilities.sessionCapabilities;
        this.canClose = row(caps) && row(caps.close);
        if (this.request.strictTools) requireFrame(this.canClose && row(caps) && row(caps.list) &&
          row(result.agentInfo) && result.agentInfo.name === "Antigravity ACP Server" &&
          result.agentInfo.version === ANTIGRAVITY_STRICT_VERSION, "Unreviewed ACP server");
        this.stage = "opening";
        void this.open().catch(() => this.fail("MCP startup or tool discovery failed", "transport_failed"));
        break;
      }
      case "session/new": {
        const models = result.models;
        requireFrame(nonempty(result.sessionId) && (!result.cwd || result.cwd === this.request.workspace), "Invalid session");
        this.result.sessionId = result.sessionId;
        requireFrame(row(models) && Array.isArray(models.availableModels) &&
          models.availableModels.some(m => m?.modelId === model), "Requested model unavailable");
        if (models.currentModelId === model) {
          if (this.request.strictTools) { checkAgyModel(result.configOptions); this.selected = true; }
          this.prompt();
        }
        else this.ask("session/set_model", { sessionId: result.sessionId, modelId: model });
        break;
      }
      case "session/set_model":
        requireFrame(result.modelId === undefined || result.modelId === model, "Model mismatch");
        this.prompt();
        break;
      case "session/prompt":
        requireFrame(result.stopReason === "end_turn", "Turn did not complete");
        // A missing echo can only settle through independent recovery. The
        // session checks that no result or notice remains outstanding at terminal.
        requireFrame(this.bridges.every(b => b.listed) && [...this.calls.values()].every(c => c.stage === "completed" ||
          (this.request.strictTools && this.request.toolRecovery && c.stage === "returned")),
          "MCP activation or completion missing");
        if (this.request.strictTools) {
          requireFrame(this.verified && !this.checking, "Unverified ACP session");
          this.context.report({ phase: "terminal", session: this.result.sessionId });
        }
        this.result.usage = this.usage.finish(result.usage);
        this.revoke();
        if (this.canClose) { this.ask("session/close", { sessionId: this.result.sessionId }); break; }
        this.complete();
        break;
      case "session/close": this.complete(); break;
      default: throw new Error("Unexpected reply");
    }
  }
  private complete() {
    this.stage = "done";
    this.result.completed = true;
    this.channel.end();
  }
  push(value: unknown): ReturnType<OutputParser["push"]> {
    if (this.channel.signal.aborted) return [];
    let rejected: { stage: AcpToolRejection["stage"]; frame: Row } | undefined;
    try {
      requireFrame(this.stage !== "done" && row(value) && value.jsonrpc === "2.0", "Unexpected frame");
      if (value.method === undefined) {
        if (value.id === "check-cwd" && this.checking && !("params" in value) && !("error" in value)) {
          this.verifiedRoot(value.result);
          return [];
        }
        requireFrame(value.id === this.id && !("params" in value), "Mismatched response");
        if ("error" in value) this.fail("RPC failed during " + this.stage, "provider_failed");
        else this.response(value.result);
      } else {
        const params = value.params;
        requireFrame(!("result" in value) && !("error" in value) && row(params), "Malformed request");
        if (value.method === "session/update" || value.method === "session/request_permission") {
          requireFrame(this.result.sessionId && params.sessionId === this.result.sessionId, "Mismatched session");
          if (this.request.strictTools && this.stage === "session/prompt") {
            if (value.method === "session/request_permission" && row(params.toolCall)) {
              rejected = { stage: "permission", frame: params.toolCall };
            } else if (value.method === "session/update" && row(params.update) &&
                (params.update.sessionUpdate === "tool_call" || params.update.sessionUpdate === "tool_call_update")) {
              rejected = { stage: params.update.sessionUpdate === "tool_call" ? "declaration" : "update",
                frame: params.update };
            }
          }
          if (value.method === "session/request_permission") this.permission(value.id, params);
          else {
            requireFrame(value.id === undefined, "Unexpected update id");
            const events = this.update(params.update);
            if (!this.result.failed || events.length) return events;
          }
        } else requireFrame(value.id === undefined, "Unsupported agent request");
      }
    } catch (error) {
      this.fail(error instanceof Error ? error.message : "Protocol failure");
    }
    if (rejected && this.result.failed && this.bridges.length === 1) {
      let outstanding = 0;
      for (const call of this.calls.values()) if (call.stage !== "completed") outstanding++;
      const id = rejected.frame.toolCallId;
      const prior = rejected.stage !== "declaration" && nonempty(id) ? this.calls.get(id) : undefined;
      const context = describeRejection(rejected.stage, rejected.frame, this.bridges[0]!, false, outstanding, prior);
      return [{ type: "diagnostic", data: { code: "acp_tool_invalid", context } }];
    }
    return [];
  }
  finish(): ParsedOutput {
    if (!this.result.completed) this.result.error ??= "Antigravity ACP ended without a complete turn";
    if (this.result.error) { this.result.failed = true; this.result.completed = false; this.result.usage = null; }
    return structuredClone(this.result);
  }
}
