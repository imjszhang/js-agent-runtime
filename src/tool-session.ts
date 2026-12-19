import { performance } from "node:perf_hooks";
import { sha256 } from "./snapshot.js";
import { assertPlan } from "./plan.js";
import { getMcpAdapter } from "./registry.js";
import { assertToolPolicy } from "./tool-policy.js";
import { decode, digest, ensure, row, toolArgumentsHash, ToolSessionError } from "./tool-native.js";
import type { NativeCall, ToolTrace } from "./tool-native.js";
import type { ExecutionPlan, RuntimeEvent, RunResult } from "./types.js";

type Admission = { name: string; nativeIdHash: string; rpcIdHash: string; argsHash: string; sessionHash: string };
export type ToolReceipt =
  | (Admission & { phase: "admitted" })
  | (Admission & { phase: "returned" | "link"; outputHash: string });
/** A separate durable fact. No trace subscription or inference is required. */
export type ToolExpiryReceipt = {
  phase: "expired"; nativeIdHash: string; traceN: number; ms: number; returnedMs: number;
};
type Call = {
  name: string; key: string; argsHash: string; reserved?: boolean;
  admission?: Admission; outputHash?: string; completed?: boolean; returnedMs?: number;
};
type Event = Pick<RuntimeEvent, "type" | "data"> & Partial<Pick<RuntimeEvent, "runId">>;
type Result = Pick<RunResult, "status" | "exitCode" | "sessionId"> & Partial<Pick<RunResult, "runId" | "planHash">>;
export type ToolSessionOptions = {
  signal?: AbortSignal;
  /** Deadline from the local result. Later announcements do not reset it. */
  completionTimeoutMs?: number;
  /** Synchronous persistence barrier. Throw to veto further work. */
  onReceipt?: (receipt: ToolReceipt) => void;
  /** Same synchronous barrier as onReceipt, including when tracing is disabled. */
  onExpired?: (receipt: ToolExpiryReceipt) => void;
  /** Require full run metadata and a native terminal event (always on in runToolSession). */
  requireRunIdentity?: boolean;
  onTrace?: (trace: ToolTrace) => void;
};

/**
 * A session owns exactly one native event stream and one loopback endpoint.
 * Capture the current announcement at headers, before reading the body. Never
 * await an RPC in onEvent: native completions must flow while an RPC is held.
 */
export function createToolSession(input: ExecutionPlan, options: ToolSessionOptions = {}) {
  const { request, planHash } = assertPlan(input);
  assertToolPolicy(request);
  const { runId } = request;
  const adapter = request.target.harness.adapter;
  const protocol = getMcpAdapter(adapter)?.strict;
  const allowed = new Set(request.mcpServers![0]!.enabledTools!);
  const limit = options.completionTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 120_000) throw new RangeError("Invalid tool completion deadline");
  const controller = new AbortController();
  const { signal } = controller;
  const calls = new Map<string, Call>(), rpcIds = new Set<string>(), names: string[] = [];
  const trace: ToolTrace[] = [], start = performance.now();
  let seq = 0, session: string | undefined, pending: Call | undefined, next: Call | undefined;
  let wake: (() => void) | undefined, timer: NodeJS.Timeout | undefined, deadline: number | undefined;
  let terminal = false, expired = false, closed = false, fault: unknown;
  const key = () => pending?.key ?? (session ? sha256(session) : digest(null));
  function note(phase: string, id = key(), now = performance.now()) {
    const point = { n: ++seq, phase, key: id, ms: Math.floor(now - start) };
    trace.push(point);
    if (trace.length > 24) trace.shift();
    options.onTrace?.({ ...point });
  }
  function disarm() { clearTimeout(timer); deadline = undefined; }
  function release() { const resolve = wake; wake = undefined; resolve?.(); }
  function close() {
    if (closed) return;
    closed = true;
    disarm();
    options.signal?.removeEventListener("abort", cancel);
    release();
    controller.abort();
  }
  function fail(error: unknown, phase = "other") {
    if (closed) return;
    fault = error;
    if (error instanceof ToolSessionError) {
      error.diagnostic = {
        variant: error.code.includes("tool") || error.code.includes("replay") || error.code === "agent_foreign_provider" ? "mcp" : "other",
        phase, trace: trace.map(x => ({ ...x })),
      };
    }
    close();
  }
  function cancel() {
    try { note("cancelled"); } catch (e) { fail(e); return; }
    fail(options.signal?.reason ?? new ToolSessionError("agent_cancelled"));
  }
  function check() {
    if (closed) throw fault ?? new ToolSessionError("agent_cancelled");
    const now = performance.now();
    if (deadline !== undefined && now >= deadline) {
      expired = true;
      disarm();
      ensure(pending?.returnedMs !== undefined, "completion_order");
      // Commit the deadline independently. The optional trace is only a
      // diagnostic cross-reference to the same monotonic clock reading.
      barrier(options.onExpired?.({
        phase: "expired", nativeIdHash: pending.key, traceN: seq + 1,
        ms: Math.floor(now - start), returnedMs: pending.returnedMs,
      }));
      note("expired", pending.key, now);
      throw new ToolSessionError("unverified_agent_tools", "completion_timeout");
    }
  }
  function alarm() {
    try {
      check();
      if (deadline !== undefined) timer = setTimeout(alarm, Math.max(1, Math.ceil(deadline - performance.now())));
    } catch (e) { fail(e); }
  }
  function persist(receipt: ToolReceipt) {
    barrier(options.onReceipt?.({ ...receipt }));
  }
  function barrier(value: unknown) {
    // Awaiting even a foreign thenable would let more events cross the barrier.
    if (value != null && typeof (value as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(value).catch(() => undefined);
      throw new ToolSessionError("agent_receipt_failed");
    }
  }
  function native(call: NativeCall) {
    ensure(session && !terminal, "session_mismatch", "invalid_agent_session");
    if (call.name !== undefined) ensure(allowed.has(call.name), "none", "agent_unknown_tool");
    const id = digest([session, call.id]), known = calls.get(id);
    if (known && call.name !== undefined) {
      ensure(known.name === call.name && known.argsHash === call.argsHash,
        call.phase === "started" ? "duplicate_conflict" : "argument_mismatch", "conflicting_agent_replay");
    }
    if (call.phase === "started") {
      if (known) { note("replay", id); return; }
      const announced = { key: id, name: call.name, argsHash: call.argsHash };
      ensure(!pending || pending.outputHash, "admission_order");
      ensure(!next, "overlap_limit");
      if (pending) next = announced;
      else pending = announced;
      calls.set(id, announced);
      note("started", id);
      return;
    }
    ensure(known, "completion_orphan");
    if (known.completed) {
      ensure(known.outputHash === call.outputHash, "duplicate_conflict", "conflicting_agent_replay");
      note("replay", id);
      return;
    }
    ensure(known === pending && known.admission && known.outputHash, "completion_order");
    ensure(call.outputHash === known.outputHash, "return_mismatch");
    persist({ ...known.admission, phase: "link", outputHash: known.outputHash });
    known.completed = true;
    names.push(known.name);
    disarm();
    note("completed", id);
    pending = next;
    next = undefined;
    release();
  }
  function event(event: Event) {
    if (closed || expired) return;
    let phase = "other";
    try {
      check();
      if (options.requireRunIdentity || "runId" in event)
        ensure(event.runId === runId, "session_mismatch", "invalid_agent_session");
      if (event.type === "started") note("runtime_started");
      if (event.type === "timed_out" || event.type === "cancelled" || event.type === "failed") {
        note(event.type);
        throw new ToolSessionError(event.type === "timed_out" ? "agent_timeout" :
          event.type === "cancelled" ? "agent_cancelled" : "agent_failed");
      }
      // Do not switch protocol implementations mid-stream on re-registration.
      ensure(protocol === getMcpAdapter(adapter)?.strict, "session_mismatch", "invalid_agent_session");
      if (!session && event.type === "raw") phase = "init";
      for (const item of decode(request, event, session)) {
        phase = item.phase;
        if (item.phase === "init") { session = item.session; note("initialized"); }
        else if (item.phase === "started" || item.phase === "completed") native(item);
        else if (item.phase === "terminal") {
          ensure(!terminal && !pending, "unpaired");
          terminal = true;
          note("terminal");
        } else note(item.phase);
      }
    } catch (e) {
      if (e instanceof ToolSessionError && e.detail === "parse_failure") {
        try { note("parse_failure"); } catch { /* retain the first failure */ }
      }
      fail(e, phase);
    }
  }
  function capture(): string | null {
    const candidate = next ?? pending;
    return !closed && !expired && !terminal && candidate && !candidate.reserved ? candidate.key : null;
  }
  function reject() {
    if (!closed) {
      try { note("rpc_blocked"); } catch (e) { fail(e); return; }
      fail(new ToolSessionError("unverified_agent_tools", "early_rpc"));
    }
  }
  async function invoke<T>(ticket: string | null, name: string, args: Record<string, unknown>, rpcId: string | number,
                           handle: (session: string, signal: AbortSignal) => Promise<T> | T): Promise<T> {
    try {
      check();
      const call = next ?? pending;
      if (!session || !ticket || !call || ticket !== capture()) {
        note("rpc_blocked");
        throw new ToolSessionError("unverified_agent_tools", "early_rpc");
      }
      note("rpc", call.key);
      ensure(name === call.name, "call_mismatch");
      ensure(row(args) && toolArgumentsHash(args) === call.argsHash, "argument_mismatch");
      const rpcIdHash = digest([session, rpcId]);
      ensure((Number.isSafeInteger(rpcId) || (typeof rpcId === "string" && rpcId.length)) && !rpcIds.has(rpcIdHash), "id_conflict");
      rpcIds.add(rpcIdHash);
      call.reserved = true;
      if (call === next) {
        note("queued", call.key);
        await new Promise<void>(resolve => { wake = resolve; });
        check();
      }
      // Recheck the body after the wait. No callback or admission while held.
      ensure(call === pending && !call.admission && !terminal, "admission_order");
      ensure(toolArgumentsHash(args) === call.argsHash, "argument_mismatch");
      const admission = { name, nativeIdHash: call.key, rpcIdHash, argsHash: call.argsHash, sessionHash: sha256(session) };
      persist({ ...admission, phase: "admitted" });
      call.admission = admission;
      note("admitted");
      check();
      const output = await handle(session, signal);
      ensure(pending === call && !call.outputHash, "completion_order");
      const returnedAt = performance.now();
      const outputHash = digest(output);
      persist({ ...admission, phase: "returned", outputHash });
      call.outputHash = outputHash;
      call.returnedMs = Math.floor(returnedAt - start);
      deadline = returnedAt + limit;
      note("returned", call.key, returnedAt);
      check();
      alarm();
      return output;
    } catch (e) { fail(e); throw fault ?? e; }
  }
  function finish(result: Result) {
    try {
      check();
      if (options.requireRunIdentity || "runId" in result)
        ensure(result.runId === runId, "session_mismatch", "invalid_agent_session");
      if (options.requireRunIdentity || "planHash" in result)
        ensure(result.planHash === planHash, "session_mismatch", "invalid_agent_session");
      ensure(result.status === "completed" && result.exitCode === 0, "none",
        result.status === "timed_out" ? "agent_timeout" : "agent_failed");
      ensure(!options.requireRunIdentity || terminal, "unpaired");
      ensure(session && session === result.sessionId && !pending && names.length && names.length === calls.size, "unpaired");
      return { sessionId: session, names: [...names] };
    } catch (e) { fail(e); throw fault ?? e; }
    finally { close(); }
  }
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  return { signal, event, capture, invoke, reject, finish, close, get error() { return fault; } };
}
