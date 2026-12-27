import type { AcpToolRejection } from "./antigravity-diagnostics.js";
import { sha256 } from "./snapshot.js";
import { toolSessionTermination } from "./tool-termination.js";

export type Row = Record<string, unknown>;
export const row = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
export const nonempty = (x: unknown): x is string => typeof x === "string" && !!x.trim();
export const digest = (x: unknown): string => sha256(JSON.stringify(x));
/** Canonicalize only object keys. Returned text is compared byte for byte. */
export function toolArgumentsHash(x: unknown): string {
  return sha256(JSON.stringify(x, (_, v) => row(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}

export type ToolTrace = { n: number; key: string; phase: string; ms: number };
/** Last observed progress of the first business call, independent of later failures.
 * A diagnostic is not a receipt and never authorizes another attempt. */
export type ToolFailure = {
  firstCall: "unobserved" | "announced" | "rpc" | "admitted" | "returned" | "linked" | "recovered";
  rejection?: AcpToolRejection;
};
export class ToolSessionError extends Error {
  toolFailure?: ToolFailure;
  diagnostic?: { variant: "mcp" | "other"; phase: string; trace: ToolTrace[] };
  get termination() { return toolSessionTermination(this); }
  constructor(readonly code: string, readonly detail = "none") { super(code); }
}
export function ensure(ok: unknown, detail: string, code = "unverified_agent_tools"): asserts ok {
  if (!ok) throw new ToolSessionError(code, detail);
}

export function field(r: Row, k: string, label: string): string {
  ensure(Object.hasOwn(r, k), label + "_missing", "agent_tool_shape");
  const value = r[k];
  ensure(nonempty(value), label + "_type", "agent_tool_shape");
  return value;
}
