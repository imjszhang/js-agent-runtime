// Contract v1. Diagnostics are suitable for bounded logs. They never authorize
// a tool call, establish an expiry or decide application recovery policy.
import type { ToolTrace } from "./tool-native.js";
import type { RunRequest, RuntimeEvent } from "./types.js";
import { row } from "./tool-events.js";
import { readRejection, type AcpToolRejection } from "./antigravity-diagnostics.js";

// Retain only the bounded diagnostic immediately preceding a matching failure.
// A generic stderr diagnostic, unrelated error or later call cannot acquire it.
export function toolRejection(request: RunRequest,
    event: Pick<RuntimeEvent, "type" | "data"> & { runId?: string },
    previous?: AcpToolRejection): AcpToolRejection | undefined {
  if (request.target.harness.adapter !== "antigravity" || event.runId !== request.runId) return;
  if (event.type === "diagnostic") return readRejection(event.data);
  if (event.type === "failed" && row(event.data) && typeof event.data.error === "string" &&
      event.data.error.startsWith("Antigravity ACP: ")) return previous;
}

const details = new Set([
  "rpc_invalid", "rpc_concurrent", "rpc_disconnected", "rpc_failed", "rpc_cancelled", "bridge_timeout", "bridge_closed",
  "none", "variant_missing", "variant_mixed", "name_missing", "name_type",
  "provider_missing", "provider_type", "envelope_missing", "envelope_type",
  "arguments_missing", "arguments_type", "id_missing", "id_conflict",
  "session_mismatch", "phase_unknown", "completion_orphan", "completion_order", "return_mismatch",
  "argument_mismatch", "admission_order", "unpaired", "notice_unconfirmed", "call_mismatch", "duplicate_conflict",
  "parse_failure", "provider_error", "completion_timeout", "early_rpc", "overlap_limit", "completion_unconfirmed", "invalid_result_read",
]);
const phases = new Set([
  "runtime_started", "initialized", "discovery", "started", "rpc", "queued", "admitted", "returned",
  "not_executed", "notice_confirmed", "retrieved", "retrieval_confirmed", "late_completion", "late_notice", "blocked_read", "blocked_operation", "unconfirmed", "completed", "replay", "rpc_blocked", "expired", "retry", "terminal", "cancelled", "timed_out", "failed", "parse_failure",
]);

export function validToolDetail(value: unknown): value is string {
  return typeof value === "string" && details.has(value);
}

/** A complete history starts at 1. An error can contain the last 24 points. */
export function validToolTrace(trace: unknown, full = false): trace is ToolTrace[] {
  if (!Array.isArray(trace) || (!full && (!trace.length || trace.length > 24))) return false;
  let n = 1, ms = 0;
  for (const point of trace) {
    if (!point || typeof point !== "object" || Array.isArray(point) ||
        Object.keys(point).sort().join(",") !== "key,ms,n,phase" ||
        !Number.isSafeInteger(point.n) || point.n < 1 ||
        (point.n !== n && (n !== 1 || full || trace.length !== 24)) ||
        !Number.isSafeInteger(point.ms) || point.ms < ms ||
        !phases.has(point.phase) || typeof point.key !== "string" || !/^[a-f0-9]{64}$/.test(point.key)) return false;
    n = point.n + 1;
    ms = point.ms;
  }
  return true;
}
