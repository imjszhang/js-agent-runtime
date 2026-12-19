import { builtInAdapters } from "./adapters.js";
import { name, record, text } from "./validation.js";
import type { Adapter, McpAdapter } from "./types.js";

const adapters = new Map(builtInAdapters.map(adapter => [adapter.id, adapter]));
export function getMcpAdapter(id: string): McpAdapter | undefined { return adapters.get(id)?.mcp; }

// Snapshot the reviewed declaration. Editing the original object must not turn
// a regular MCP extension into a strict adapter after registration.
function reviewedMcp(value: McpAdapter): McpAdapter {
  record(value, "adapter.mcp");
  const { validate, strict } = value;
  if (validate !== undefined && typeof validate !== "function") throw new Error("Invalid MCP validator");
  const mcp: McpAdapter = { validate: validate?.bind(value) };
  if (strict !== undefined) {
    const { contract, command, nativeAuth, decode, isPinnedModel, acceptsServer, recovery } = strict ?? {};
    if (contract !== 1 || (recovery !== undefined && recovery !== true) || typeof decode !== "function" ||
        (isPinnedModel !== undefined && typeof isPinnedModel !== "function") ||
        (acceptsServer !== undefined && typeof acceptsServer !== "function"))
      throw new Error("Invalid strict tool adapter");
    mcp.strict = Object.freeze({
      contract, recovery, command: text(command, "adapter.mcp.strict.command"),
      nativeAuth: text(nativeAuth, "adapter.mcp.strict.nativeAuth"),
      decode: decode.bind(strict), isPinnedModel: isPinnedModel?.bind(strict), acceptsServer: acceptsServer?.bind(strict),
    });
  }
  return Object.freeze(mcp);
}

/** The host must separately approve extensions for access to explicit MCP servers. */
export function registerAdapter(adapter: Adapter, options: { trustedMcp?: true } = {}): () => void {
  const id = name(adapter.id, "adapter.id"), version = text(adapter.version, "adapter.version");
  if (adapters.has(id)) throw new Error(`Adapter already registered: ${id}`);
  const { validate, plan, createParser } = adapter;
  if (typeof validate !== "function" || typeof plan !== "function" || typeof createParser !== "function") throw new Error("Adapter must implement validate, plan and createParser");
  const declaration = Object.hasOwn(options, "trustedMcp") && options.trustedMcp === true ? adapter.mcp : undefined;
  const mcp = declaration === undefined ? undefined : reviewedMcp(declaration);
  const registered: Adapter = Object.freeze({
    id, version, mcp, probeArgs: adapter.probeArgs?.slice(),
    validate: validate.bind(adapter), plan: plan.bind(adapter), createParser: createParser.bind(adapter),
  });
  adapters.set(id, registered);
  return () => { if (adapters.get(id) === registered) adapters.delete(id); };
}
export function getAdapter(id: string): Adapter {
  const adapter = adapters.get(id); if (!adapter) throw new Error(`Unknown adapter: ${id}`); return adapter;
}
export function listAdapters(): Array<{ id: string; version: string }> { return [...adapters.values()].map(({ id, version }) => ({ id, version })); }
