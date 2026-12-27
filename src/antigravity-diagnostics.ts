import { nonempty, row, toolArgumentsHash, type Row } from "./tool-events.js";

// This vocabulary is the entire data boundary. Never copy titles, identifiers,
// tool names, arguments or provider error strings to a session exception.
const fields = {
  stage: ["declaration", "permission", "update"],
  source: ["mcp", "command", "file", "web", "other", "unknown"],
  title: ["missing", "unexpected", "canonical", "conflict"],
  server: ["match", "different", "unknown"],
  tool: ["match", "outside", "unlisted", "unknown"],
  envelope: ["match", "conflict", "invalid"],
  declaration: ["match", "conflict", "unknown"],
} as const;
export type AcpToolRejection = {
  [K in keyof typeof fields]: typeof fields[K][number]
} & { duplicateId: boolean; outstanding: number };

function source(name: unknown): AcpToolRejection["source"] {
  if (!nonempty(name)) return "unknown";
  switch (name) {
    case "call_mcp_tool": return "mcp";
    case "run_command": return "command";
    case "read_file": case "view_file": case "list_dir": case "write_to_file": return "file";
    case "read_url_content": case "search_web": return "web";
    default: return "other";
  }
}

export function declaredName(title: unknown) {
  return typeof title === "string" ? /^MCP Tool ([A-Za-z0-9_-]{1,64})$/u.exec(title)?.[1] : undefined;
}

type Bridge = { name: string; names: ReadonlySet<string>; listed: boolean };

/** Only called after revocation. These comparisons must never replace agyInput. */
export function describeRejection(stage: AcpToolRejection["stage"], frame: Row, bridge: Bridge,
                                  duplicateId: boolean, outstanding: number,
                                  prior?: { tool: string; argsHash?: string }): AcpToolRejection {
  const input = row(frame.rawInput) ? frame.rawInput : undefined;
  const label = declaredName(frame.title);
  const server = input?.ServerName, tool = input?.ToolName;
  let envelope: AcpToolRejection["envelope"] = "invalid";
  let declaration: AcpToolRejection["declaration"] = "unknown";
  if (input && nonempty(server) && nonempty(tool) && Object.keys(input).length === 3 &&
      row(input.Arguments) && row(frame.args)) {
    try {
      envelope = toolArgumentsHash(input) === toolArgumentsHash(frame.args) ? "match" : "conflict";
      if (prior?.argsHash) declaration = server === bridge.name && tool === prior.tool &&
        toolArgumentsHash(input.Arguments) === prior.argsHash ? "match" : "conflict";
    } catch { /* malformed metadata cannot mask the original failure */ }
  }
  return {
    stage, source: source(frame.name),
    title: !nonempty(frame.title) ? "missing" : !label ? "unexpected" :
      nonempty(tool) && label !== tool ? "conflict" : "canonical",
    server: !nonempty(server) ? "unknown" : server === bridge.name ? "match" : "different",
    tool: !nonempty(tool) ? "unknown" : !bridge.names.has(tool) ? "outside" : bridge.listed ? "match" : "unlisted",
    envelope, declaration, duplicateId, outstanding,
  };
}

// createToolSession also accepts externally supplied events. Project again at
// that boundary, and ignore any incomplete, extended or ill-typed record.
export function readRejection(data: unknown): AcpToolRejection | undefined {
  if (!row(data) || (data.code !== "acp_tool_rejected" && data.code !== "acp_tool_invalid")) return;
  const context = data.context;
  if (!row(context) || Object.keys(context).length !== Object.keys(fields).length + 2) return;
  const { duplicateId, outstanding } = context;
  if (typeof duplicateId !== "boolean" || typeof outstanding !== "number" || !Number.isSafeInteger(outstanding) || outstanding < 0) return;
  const result: Row = { duplicateId, outstanding };
  for (const [key, values] of Object.entries(fields)) {
    const value = context[key];
    if (typeof value !== "string" || !(values as readonly string[]).includes(value)) return;
    result[key] = value;
  }
  return result as AcpToolRejection;
}
