import { plan } from "./plan.js";
import { run } from "./run.js";
import { openToolEndpoint } from "./tool-endpoint.js";
import { createToolSession } from "./tool-session.js";
import type { ToolEndpointOptions } from "./tool-endpoint.js";
import type { ToolSessionOptions } from "./tool-session.js";
import { bindStop } from "./tool-termination.js";
import type { RunRequest, RunResult } from "./types.js";

export type ToolRunRequest = Omit<RunRequest, "strictTools" | "mcpServers" | "stdioMcpServers">;
export type ToolRunOptions = Omit<ToolSessionOptions, "requireRunIdentity"> &
  Pick<ToolEndpointOptions, "tools" | "maxBodyBytes" | "integersOnly"> & {
    /** Provider name used in the agent's tool namespace. */
    serverName: string;
    /** Optional application name in the MCP initialize response. */
    serverInfoName?: string;
    onStart?: () => void;
    /** Validate business arguments and return a JSON value. Never retry a lost reply. */
    handle: (name: string, args: Record<string, unknown>, sessionId: string, signal: AbortSignal) => unknown;
  };

/**
 * Run one pinned agent with a private endpoint. The application owns its
 * workspace, business effects and storage. Only inject a trusted executor:
 * it has the same credential and event authority as run().
 */
export async function runToolSession(input: ToolRunRequest, options: ToolRunOptions, execute = run) {
  const { signal, serverName, serverInfoName = serverName, maxBodyBytes, integersOnly, handle,
    completionTimeoutMs, onReceipt, onExpired, onDelivery, remainingMs, onTrace, onStart } = options;
  signal?.throwIfAborted();
  if ("mcpServers" in input || "stdioMcpServers" in input || "strictTools" in input || typeof handle !== "function")
    throw new TypeError("Provide one local tool catalog and handler");
  const request = structuredClone(input);
  const tools = structuredClone(options.tools);
  if (request.toolRecovery) {
    const { readTool } = request.toolRecovery;
    const schema = tools.find(t => t.name === readTool)?.inputSchema;
    if (!schema) throw new TypeError("Recovery requires a dedicated read tool");
    const { properties, required, additionalProperties } = schema;
    if (schema.type !== "object" ||
        Object.keys(schema).some(k => !["type", "properties", "required", "additionalProperties", "title", "description", "$schema"].includes(k)) ||
        (properties !== undefined && (!properties || typeof properties !== "object" ||
          Array.isArray(properties) || Object.keys(properties).length > 0)) ||
        (required !== undefined && (!Array.isArray(required) || required.length > 0)) ||
        (additionalProperties !== undefined && additionalProperties !== false))
      throw new TypeError("Expected a zero-argument recovery tool with an empty object schema");
  }
  const ref = "LOCAL_TOOL_SESSION";
  let result: RunResult | undefined;
  let session: ReturnType<typeof createToolSession> | undefined;
  const endpoint = await openToolEndpoint({
    signal, tools, maxBodyBytes, integersOnly, serverName: serverInfoName,
    capture: () => session?.capture() ?? null,
    reject: reason => session?.reject(reason),
    handle: (name, args, id, ticket) => session!.invoke(ticket, name, args, id,
      (sessionId, live) => handle(name, args, sessionId, live)),
  });
  try {
    signal?.throwIfAborted();
    const server = { name: serverName, url: endpoint.url, bearerTokenRef: ref, enabledTools: tools.map(t => t.name) };
    const execution = plan({ ...request, strictTools: true, mcpServers: [server] });
    if (execution.credential || execution.mcpCredentials?.length !== 1 || execution.mcpCredentials[0]?.ref !== ref)
      throw new Error("Unexpected tool session credentials");
    session = createToolSession(execution, {
      signal, completionTimeoutMs, onReceipt, onExpired, onDelivery, remainingMs, onTrace, requireRunIdentity: true,
    });
    session.signal.addEventListener("abort", endpoint.close, { once: true });
    onStart?.();
    session.signal.throwIfAborted();
    result = await execute(execution, {
      signal: session.signal, onEvent: session.event,
      resolveCredential: key => key === ref ? endpoint.token : undefined,
    });
    return session.finish(result);
  } catch (error) {
    throw session?.error ?? error;
  } finally {
    session?.close();
    await endpoint.close();
    if (session && result) bindStop(result, session.signal, session.error);
  }
}
