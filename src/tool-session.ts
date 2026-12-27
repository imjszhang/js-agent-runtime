import { toolRejection } from "./tool-diagnostics.js";
import type { ToolRejection } from "./tool-endpoint.js";
import { recoveryText, type RecoveredResult } from "./recovery-result.js";
import { observeStop } from "./tool-termination.js";
import { performance } from "node:perf_hooks";
import { sha256 } from "./snapshot.js";
import { assertPlan } from "./plan.js";
import { getMcpAdapter } from "./registry.js";
import { assertToolPolicy } from "./tool-policy.js";
import { decode, digest, ensure, row, toolArgumentsHash, ToolSessionError } from "./tool-native.js";
import type { NativeCall, ToolTrace } from "./tool-native.js";
import type { ExecutionPlan, RuntimeEvent, RunResult } from "./types.js";

// A recovery plan may only start through the session that owns its event
// stream. Keep this one-use binding out of serialized plans and public options.
type NoticeCheck = (nativeId: string) => boolean;
const recoverySessions = new WeakMap<AbortSignal, {
  planHash: string; event: (e: Event) => void; isNotice: NoticeCheck;
}>();

export function claimRecoverySession(planHash: string, signal?: AbortSignal, onEvent?: unknown): NoticeCheck {
  const session = signal && recoverySessions.get(signal);
  if (!signal || signal.aborted || !session || session.planHash !== planHash || session.event !== onEvent)
    throw new TypeError("Tool recovery requires an unused matching session signal and event handler");
  recoverySessions.delete(signal);
  return session.isNotice;
}

type Admission = { name: string; nativeIdHash: string; rpcIdHash: string; argsHash: string; sessionHash: string };
export type ToolReceipt =
  | (Admission & { phase: "admitted" })
  | (Admission & { phase: "returned" | "link"; outputHash: string });
/** A separate durable fact. No trace subscription or inference is required. */
export type ToolExpiryReceipt = {
  phase: "expired"; nativeIdHash: string; traceN: number; ms: number; returnedMs: number;
};
type Window = { nativeIdHash: string; returnedMs: number; deadlineMs: number; boundary: "run" | "host" };
type Read = Admission & { originalIdHash: string; outputHash: string };
/** A read never creates a link for an absent original completion. */
export type ToolDeliveryReceipt =
  | (Window & { phase: "waiting" })
  | (Window & { phase: "unconfirmed"; ms: number; traceN: number; reason: "deadline" | "closed" })
  | (Read & { phase: "not_executed" | "notice_confirmed" | "late_notice"; recoveryHash?: string })
  | (Read & { phase: "retrieved"; noticeIdHash?: string; originalOutputHash?: string })
  | (Read & { phase: "retrieval_confirmed"; recovered: boolean;
      noticeIdHash?: string; originalOutputHash?: string; noticeRecovered?: boolean })
  | (Admission & { phase: "late_completion"; outputHash: string });
/** A transport reply with no application callback, never a substitute for a result. */
export type ToolRecoveryNotice = {
  status: "not_executed"; reason: "previous_result_unconfirmed"; readTool: string; message: string;
};
type Call = {
  name: string; key: string; argsHash: string; reserved?: boolean;
  admission?: Admission; outputHash?: string; completed?: boolean; returnedMs?: number;
  reads?: Call; readIssued?: boolean; recovered?: boolean;
  noticeFor?: Call; notified?: boolean; recoveryHash?: string; covers?: Call;
};
type Event = Pick<RuntimeEvent, "type" | "data"> & Partial<Pick<RuntimeEvent, "runId">>;
type Result = Pick<RunResult, "status" | "exitCode" | "sessionId"> & Partial<Pick<RunResult, "runId" | "planHash">>;
export type ToolSessionOptions = {
  signal?: AbortSignal;
  /** Deadline from the local result. Later announcements do not reset it. */
  completionTimeoutMs?: number;
  /** Synchronously commit delivery evidence. Required for a toolRecovery plan. */
  onDelivery?: (receipt: ToolDeliveryReceipt) => void;
  /** Remaining host authority in milliseconds, sampled after each business result. */
  remainingMs?: () => number;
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
  const readTool = request.toolRecovery?.readTool;
  const fullIdentity = !!readTool || options.requireRunIdentity;
  const { onDelivery, remainingMs } = options;
  if (readTool && (typeof onDelivery !== "function" || options.completionTimeoutMs !== undefined ||
      (remainingMs !== undefined && typeof remainingMs !== "function")))
    throw new TypeError("Session recovery requires a delivery sink and no per-call timeout");
  if (!readTool && (onDelivery !== undefined || remainingMs !== undefined))
    throw new TypeError("Expected a recovery plan");
  const limit = options.completionTimeoutMs ?? 15_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 120_000) throw new RangeError("Invalid tool completion deadline");
  const controller = new AbortController();
  const { signal } = controller;
  const calls = new Map<string, Call>(), rpcIds = new Set<string>(), names: string[] = [];
  const trace: ToolTrace[] = [], start = performance.now();
  let first: Call | undefined, firstRpc = false;
  let rejection: ReturnType<typeof toolRejection>;
  let seq = 0, session: string | undefined, pending: Call | undefined, next: Call | undefined;
  let wake: (() => void) | undefined, timer: NodeJS.Timeout | undefined, deadline: number | undefined;
  let terminal = false, expired = false, closed = false, fault: unknown;
  // Only the most recent application result is retained. The serialized value
  // never enters receipts or diagnostics, and is discarded on close/admission.
  let snapshot: { call: Call; text: string } | undefined;
  let window: Window | undefined;
  // A declined successor still owes its own native echo. It never becomes
  // pending application work, even if the original completes immediately.
  let notice: Call | undefined;
  const recoverNotice = request.toolRecovery?.onPending === "recover_notice";
  const requestRead = recoverNotice || request.toolRecovery?.onPending === "request_read";
  let reads = 0, recovered = 0, notices = 0, recoveredNotices = 0, lateNotices = 0;
  const end = start + request.timeoutMs;
  const key = () => pending?.key ?? (session ? sha256(session) : digest(null));
  function note(phase: string, id = key(), now = performance.now()) {
    const point = { n: ++seq, phase, key: id, ms: Math.floor(now - start) };
    trace.push(point);
    if (trace.length > 24) trace.shift();
    options.onTrace?.({ ...point });
  }
  function disarm() { clearTimeout(timer); deadline = undefined; }
  function release() { const resolve = wake; wake = undefined; resolve?.(); }
  function delivery(receipt: ToolDeliveryReceipt) {
    barrier(onDelivery!({ ...receipt }));
  }
  function unresolved(reason: "deadline" | "closed", now = performance.now()) {
    if (!window) return;
    const current = window;
    window = undefined;
    delivery({ ...current, phase: "unconfirmed", ms: Math.floor(now - start), traceN: seq + 1, reason });
    note("unconfirmed", current.nativeIdHash, now);
  }
  function close() {
    if (closed) return;
    closed = true;
    if (readTool) recoverySessions.delete(signal);
    try { unresolved("closed"); } catch (e) { fault ??= e; }
    snapshot = undefined;
    disarm();
    options.signal?.removeEventListener("abort", cancel);
    release();
    controller.abort();
  }
  function fail(error: unknown, phase = "other", confirmed?: ReturnType<typeof toolRejection>) {
    if (closed) return;
    try { unresolved("closed"); } catch (e) { error = e; }
    fault = error;
    if (error instanceof ToolSessionError) {
      // Do not infer this from the tail of the trace. A later failed call
      // must not erase a previously linked or independently recovered result.
      error.toolFailure = {
        firstCall: !first ? "unobserved" : first.recovered ? "recovered" : first.completed ? "linked" :
          first.outputHash ? "returned" : first.admission ? "admitted" : firstRpc ? "rpc" : "announced",
        ...(error.code === "agent_failed" && confirmed && { rejection: confirmed }),
      };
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
    if (readTool && now >= (deadline ?? end)) {
      expired = true;
      if (notice && !window) throw new ToolSessionError("unverified_agent_tools", "notice_unconfirmed");
      if (!window) throw new ToolSessionError("agent_timeout");
      unresolved("deadline", now);
      throw new ToolSessionError("unverified_agent_tools", "completion_unconfirmed");
    }
    if (!readTool && deadline !== undefined && now >= deadline) {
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
      const until = deadline ?? (readTool ? end : undefined);
      if (until !== undefined) timer = setTimeout(alarm, Math.max(1, Math.ceil(until - performance.now())));
    } catch (e) { fail(e); }
  }
  function arm(call: Call, now: number, fresh: boolean) {
    check();
    if (fresh) {
      const available = remainingMs ? remainingMs() : request.timeoutMs;
      barrier(available);
      check();
      ensure(Number.isSafeInteger(available) && available >= 0, "none", "agent_receipt_failed");
      deadline = Math.min(end, now + available);
    }
    // A read, replay or reconnect may never extend the original authority.
    window = { nativeIdHash: call.key, returnedMs: call.returnedMs!, deadlineMs: Math.floor(deadline! - start),
      boundary: deadline! < end ? "host" : "run" };
    delivery({ phase: "waiting", ...window });
    if (closed) return;
    clearTimeout(timer);
    alarm();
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
  // A sink can synchronously revoke the session as it commits a match.
  // Only settle the matching window. A concurrent read needs its own proof.
  function confirm(id: string, commit: () => void) {
    const current = window;
    if (current?.nativeIdHash === id) window = undefined;
    try { commit(); }
    catch (e) { if (!closed) window = current; throw e; }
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
      const announced: Call = { key: id, name: call.name, argsHash: call.argsHash };
      const reading = call.name === readTool;
      const covering = recoverNotice && reading && notice;
      if (recoverNotice && (next || (notice && !covering) || pending?.reads ||
          (reading && (snapshot?.call.readIssued || call.argsHash !== toolArgumentsHash({})))))
        note(reading ? "blocked_read" : "blocked_operation", id);
      ensure(!pending || pending.outputHash, "admission_order");
      ensure(!next && (!notice || covering), "overlap_limit");
      if (reading) {
        // No business successor may be displaced. A read has its own native
        // identity, exact empty input and one chance to confirm the snapshot.
        ensure(snapshot && !snapshot.call.readIssued && (!pending || pending === snapshot.call) &&
          call.argsHash === toolArgumentsHash({}), "invalid_result_read");
        if (covering) {
          // Bind at announcement, even if the genuine notice arrives before
          // the RPC body. Never let a later echo change the promised shape.
          ensure(covering.noticeFor === snapshot.call && covering.admission && covering.recoveryHash &&
            !covering.completed && !covering.recovered, "invalid_result_read");
          announced.covers = covering;
        }
        announced.reads = snapshot.call;
        snapshot.call.readIssued = true;
        pending = announced;
      } else if (pending) {
        // A second ordinary request cannot trigger another notice or
        // displace an already issued read. Require a fresh decision later.
        ensure(!requestRead || (!pending.notified && !pending.reads), "invalid_result_read");
        next = announced;
      } else pending = announced;
      first ??= announced;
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
    if (known.noticeFor) {
      ensure(known === notice || known.recovered, "completion_order");
      ensure(known.admission && known.outputHash === call.outputHash, "return_mismatch");
      const phase = known.recovered ? "late_notice" : "notice_confirmed";
      delivery({ ...known.admission, phase, originalIdHash: known.noticeFor.key,
        outputHash: known.outputHash, ...(recoverNotice && { recoveryHash: known.recoveryHash }) });
      if (closed) return;
      known.completed = true;
      if (known.recovered) lateNotices++;
      else { notice = undefined; notices++; }
      note(phase, id);
      return;
    }
    ensure((known === pending || pending?.reads === known || known.recovered) &&
      known.admission && known.outputHash, "completion_order");
    ensure(call.outputHash === known.outputHash, "return_mismatch");
    if (known.recovered) {
      delivery({ ...known.admission, phase: "late_completion", outputHash: known.outputHash });
      known.completed = true;
      note("late_completion", id);
      return;
    }
    if (known.reads) {
      const original = known.reads;
      const covered = known.covers;
      if (covered) {
        ensure(covered.noticeFor === original && (notice === covered || covered.completed) &&
          covered.recoveryHash === known.outputHash && !covered.recovered, "return_mismatch");
      } else ensure(original.outputHash === known.outputHash, "return_mismatch");
      const receipt = { ...known.admission, phase: "retrieval_confirmed" as const, originalIdHash: original.key,
        outputHash: known.outputHash, recovered: !original.completed,
        ...(covered && { noticeIdHash: covered.key, originalOutputHash: original.outputHash,
          noticeRecovered: !covered.completed }) };
      confirm(id, () => delivery(receipt));
      if (closed) return;
      if (!original.completed) {
        original.recovered = true;
        names.push(original.name);
        recovered++;
      }
      if (covered && !covered.completed) {
        covered.recovered = true;
        notice = undefined;
        recoveredNotices++;
      }
      reads++;
      known.completed = true;
      note("retrieval_confirmed", id);
    } else {
      const receipt = { ...known.admission, phase: "link" as const, outputHash: known.outputHash };
      confirm(id, () => persist(receipt));
      if (closed) return;
      known.completed = true;
      names.push(known.name);
      note("completed", id);
      if (pending?.reads === known) {
        // The original arrived while the independent read was in flight.
        // The read still needs its own completion, within the same window.
        if (!pending.outputHash) window = undefined;
        return;
      }
    }
    window = undefined;
    if (!readTool) disarm();
    pending = next;
    next = undefined;
    release();
  }
  function event(event: Event) {
    if (closed || expired) return;
    let phase = "other";
    try {
      check();
      if (fullIdentity || "runId" in event)
        ensure(event.runId === runId, "session_mismatch", "invalid_agent_session");
      if (event.type === "started") note("runtime_started");
      rejection = toolRejection(request, event, rejection);
      if (event.type === "timed_out" || event.type === "cancelled" || event.type === "failed") {
        note(event.type);
        const error = new ToolSessionError(event.type === "timed_out" ? "agent_timeout" :
          event.type === "cancelled" ? "agent_cancelled" : "agent_failed");
        // Include queued calls, reads and unconfirmed notices, even when
        // their announcements have long since fallen out of the trace.
        let outstanding = 0;
        for (const call of calls.values()) if (!call.completed && !call.recovered) outstanding++;
        observeStop(event, error, { initialized: !!session, terminal, outstanding });
        throw error;
      }
      // Do not switch protocol implementations mid-stream on re-registration.
      ensure(protocol === getMcpAdapter(adapter)?.strict, "session_mismatch", "invalid_agent_session");
      if (!session && event.type === "raw") phase = "init";
      for (const item of decode(request, event, session)) {
        phase = item.phase;
        if (item.phase === "init") { session = item.session; note("initialized"); }
        else if (item.phase === "started" || item.phase === "completed") native(item);
        else if (item.phase === "terminal") {
          ensure(!terminal && !pending && !notice, "unpaired");
          terminal = true;
          note("terminal");
        } else note(item.phase);
      }
    } catch (e) {
      if (e instanceof ToolSessionError && e.detail === "parse_failure") {
        try { note("parse_failure"); } catch { /* retain the first failure */ }
      }
      fail(e, phase, event.type === "failed" ? rejection : undefined);
    }
  }
  function capture(): string | null {
    const candidate = next ?? pending;
    return !closed && !expired && !terminal && candidate && !candidate.reserved ? candidate.key : null;
  }
  function reject(reason?: ToolRejection) {
    if (!closed) {
      try { note("rpc_blocked", (next?.reserved ? next : notice)?.key); } catch (e) { fail(e); return; }
      fail(new ToolSessionError("unverified_agent_tools", reason ?? "early_rpc"));
    }
  }
  async function invoke<T>(ticket: string | null, name: string, args: Record<string, unknown>, rpcId: string | number,
                           handle: (session: string, signal: AbortSignal) => Promise<T> | T): Promise<T | ToolRecoveryNotice | RecoveredResult<T>> {
    try {
      check();
      const call = next ?? pending;
      if (!session || !ticket || !call || ticket !== capture()) {
        note("rpc_blocked");
        throw new ToolSessionError("unverified_agent_tools", "early_rpc");
      }
      if (call === first) firstRpc = true;
      note("rpc", call.key);
      ensure(name === call.name, "call_mismatch");
      ensure(row(args) && toolArgumentsHash(args) === call.argsHash, "argument_mismatch");
      const rpcIdHash = digest([session, rpcId]);
      ensure((Number.isSafeInteger(rpcId) || (typeof rpcId === "string" && rpcId.length)) && !rpcIds.has(rpcIdHash), "id_conflict");
      rpcIds.add(rpcIdHash);
      call.reserved = true;
      const admission = { name, nativeIdHash: call.key, rpcIdHash, argsHash: call.argsHash, sessionHash: sha256(session) };
      if (call === next && requestRead) {
        ensure(readTool && snapshot && pending === snapshot.call && window?.nativeIdHash === pending.key &&
          !pending.readIssued && !pending.notified && deadline !== undefined, "invalid_result_read");
        const reply: ToolRecoveryNotice = {
          status: "not_executed", reason: "previous_result_unconfirmed", readTool,
          message: "This call did not run. Call the read tool once with {}, then decide again.",
        };
        const outputHash = sha256(JSON.stringify(reply));
        notice = call;
        next = undefined;
        pending.notified = true;
        call.noticeFor = pending;
        call.admission = admission;
        call.outputHash = outputHash;
        // Commit the expected joint response before exposing the notice.
        if (recoverNotice) call.recoveryHash = sha256(recoveryText(snapshot.text, name));
        delivery({ ...admission, phase: "not_executed", originalIdHash: pending.key, outputHash,
          ...(recoverNotice && { recoveryHash: call.recoveryHash }) });
        check();
        note("not_executed", call.key);
        check();
        return reply;
      }
      if (call === next) {
        note("queued", call.key);
        check();
        await new Promise<void>(resolve => { wake = resolve; });
      }
      check();
      // Recheck the body after the wait. No callback or admission while held.
      ensure(call === pending && !call.admission && !terminal, "admission_order");
      ensure(toolArgumentsHash(args) === call.argsHash, "argument_mismatch");
      if (call.reads) {
        ensure(snapshot && call.reads === snapshot.call && call.reads.outputHash &&
          call.argsHash === toolArgumentsHash({}) && deadline !== undefined, "invalid_result_read");
        const covered = call.covers;
        const text = covered ? recoveryText(snapshot.text, covered.name) : snapshot.text;
        const outputHash = sha256(text);
        ensure(outputHash === (covered ? covered.recoveryHash : call.reads.outputHash), "return_mismatch");
        delivery({ ...admission, phase: "retrieved", originalIdHash: call.reads.key, outputHash,
          ...(covered && { noticeIdHash: covered.key, originalOutputHash: call.reads.outputHash }) });
        check();
        call.admission = admission;
        call.outputHash = outputHash;
        const now = performance.now();
        call.returnedMs = Math.floor(now - start);
        note("retrieved", call.key, now);
        arm(call, now, false);
        check();
        return JSON.parse(text) as T;
      }
      snapshot = undefined;
      persist({ ...admission, phase: "admitted" });
      call.admission = admission;
      note("admitted");
      check();
      if (readTool) { disarm(); alarm(); check(); }
      const output = await handle(session, signal);
      ensure(pending === call && !call.outputHash, "completion_order");
      const returnedAt = performance.now();
      const text = JSON.stringify(output);
      const outputHash = sha256(text);
      // The endpoint serializes JSON again. Reject an unstable representation
      // (for example a custom raw JSON value) before exposing any snapshot.
      if (readTool) ensure(JSON.stringify(JSON.parse(text)) === text, "return_mismatch");
      if (readTool && !closed) snapshot = { call, text };
      persist({ ...admission, phase: "returned", outputHash });
      call.outputHash = outputHash;
      call.returnedMs = Math.floor(returnedAt - start);
      note("returned", call.key, returnedAt);
      if (readTool) {
        check();
        arm(call, returnedAt, true);
      } else deadline = returnedAt + limit;
      check();
      if (!readTool) alarm();
      return readTool ? JSON.parse(text) as T : output;
    } catch (e) { fail(e); throw fault ?? e; }
  }
  function finish(result: Result) {
    try {
      check();
      if (fullIdentity || "runId" in result)
        ensure(result.runId === runId, "session_mismatch", "invalid_agent_session");
      if (fullIdentity || "planHash" in result)
        ensure(result.planHash === planHash, "session_mismatch", "invalid_agent_session");
      ensure(result.status === "completed" && result.exitCode === 0, "none",
        result.status === "timed_out" ? "agent_timeout" : "agent_failed");
      ensure(!fullIdentity || terminal, "unpaired");
      ensure(session && session === result.sessionId && !pending && !notice && names.length &&
        names.length + reads + notices + recoveredNotices === calls.size, "unpaired");
      return { sessionId: session, names: [...names], ...(readTool && { reads, recovered }), ...(requestRead && { notices }),
        ...(recoverNotice && { recoveredNotices, lateNotices }) };
    } catch (e) { fail(e); throw fault ?? e; }
    finally { close(); }
  }
  if (options.signal?.aborted) cancel();
  else options.signal?.addEventListener("abort", cancel, { once: true });
  if (readTool && !closed) {
    recoverySessions.set(signal, { planHash, event,
      isNotice: id => !!session && !!calls.get(digest([session, id]))?.noticeFor });
    alarm();
  }
  return { signal, event, capture, invoke, reject, finish, close, get error() { return fault; } };
}
