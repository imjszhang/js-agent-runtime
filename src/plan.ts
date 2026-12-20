import path from "node:path";
import { tmpdir } from "node:os";
import { assertToolPolicy } from "./tool-policy.js";
import { getAdapter } from "./registry.js";
import { validateRequest } from "./request.js";
import { hashObject } from "./snapshot.js";
import { mcpCredentials } from "./mcp.js";
import { absolute, envName, keys, nativeExecutable, overlaps, record } from "./validation.js";
import type { AdapterPlan, ExecutionPlan, RunRequest } from "./types.js";

export { getAdapter, registerAdapter, listAdapters } from "./registry.js";
export const RUNTIME_VERSION = "0.7.1-rc.1";
function validateAdapterPlan(p: AdapterPlan, request: RunRequest, state: string): void {
  const raw = record(p, "adapter plan"); keys(raw, ["process", "files", "credential", "mcpCredentials"], "adapter plan");
  const proc = record(p.process, "process"); keys(proc, ["executable", "args", "cwd", "stdin", "env"], "process");
  nativeExecutable(proc.executable, "process.executable");
  if (proc.cwd !== request.workspace || proc.stdin !== request.prompt) throw new Error("Adapter must retain the requested workspace and prompt");
  if (!Array.isArray(proc.args) || !proc.args.every(a => typeof a === "string" && !a.includes("\0"))) throw new Error("Adapter args must be a string array");
  for (const [key, value] of Object.entries(record(proc.env, "process.env"))) { envName(key, "environment key"); if (typeof value !== "string" || value.includes("\0")) throw new Error("Invalid process environment"); }
  if (!Array.isArray(p.files)) throw new Error("Adapter files must be an array");
  const seen = new Set<string>();
  for (const file of p.files) {
    keys(record(file), ["path", "content", "mode", "encoding"], "planned file");
    const target = absolute(file.path, "planned file path");
    if (!target.startsWith(`${state}${path.sep}`) || seen.has(target)) throw new Error("Adapter files must be unique files inside stateDir");
    seen.add(target);
    if (typeof file.content !== "string" || (file.mode !== undefined && file.mode !== 0o600 && file.mode !== 0o700)) throw new Error("Invalid planned file");
    if (file.encoding !== undefined && file.encoding !== "utf8" && file.encoding !== "latin1") throw new Error("Invalid planned file encoding");
  }
  for (const credential of [...(p.credential ? [p.credential] : []), ...(p.mcpCredentials ?? [])]) {
    keys(record(credential), ["ref", "envVar"], "credential"); envName(credential.ref, "credential.ref"); envName(credential.envVar, "credential.envVar");
    if (p.process.env[credential.envVar] !== undefined) throw new Error("Credential value must not appear in a plan");
  }
}
/** Synchronous, serializable and side-effect free: does not inspect auth or disk. */
export function plan(value: RunRequest): ExecutionPlan {
  const request = validateRequest(value), adapter = getAdapter(request.target.harness.adapter);
  adapter.validate(structuredClone(request.target));
  if (request.strictTools) assertToolPolicy(request);
  const stateDir = request.stateDir ?? path.join(tmpdir(), "js-agent-runtime", `${request.runId}-${hashObject(request.workspace).slice(0, 12)}`);
  if (overlaps(stateDir, request.workspace)) throw new Error("stateDir must not overlap workspace");
  // Keep the authorized request separate from mutable adapter inputs.
  const output = { ...adapter.plan(structuredClone(request), { stateDir }) };
  if (output.mcpCredentials !== undefined) throw new Error("MCP credentials must come from explicit servers");
  if (request.strictTools && output.credential !== undefined) throw new Error("Strict tools require native login without API credentials");
  const planned = { ...output, ...(request.mcpServers?.length ? { mcpCredentials: mcpCredentials(request) } : {}) };
  validateAdapterPlan(planned, request, stateDir);
  const body = { schemaVersion: 1 as const, runtimeVersion: RUNTIME_VERSION, adapter: { id: adapter.id, version: adapter.version }, request, stateDir, ...planned };
  return { ...body, planHash: hashObject(body) };
}
export function assertPlan(value: ExecutionPlan): ExecutionPlan {
  const canonical = plan(value.request);
  if (hashObject(value) !== hashObject(canonical)) throw new Error("Execution plan was modified or its adapter changed; create a new plan");
  return canonical;
}
