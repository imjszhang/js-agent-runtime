import type { RunResult } from "./types.js";

// Closed vocabulary. Never extract a cause from stderr, a provider message,
// a serialized event or a thrown exception.
const sources = {
  output_limit: "process", process_exit: "process", process_signal: "process",
  timeout: "runtime", cancelled: "runtime", cleanup_failed: "runtime", observer_failed: "runtime",
  invalid_protocol: "protocol", transport_failed: "transport", provider_failed: "provider", unknown: "unknown",
} as const;
type Cause = keyof typeof sources;
type SessionState = { initialized: boolean; terminal: boolean; outstanding: number };
type ProcessState = {
  exit: "zero" | "nonzero" | "signal" | "unknown";
  exitCode: number | null;
  stdoutBytes: number; stderrBytes: number; limitBytes: number;
  cleanup: "complete" | "unconfirmed";
};
export type ProcessStop = ProcessState & { cause?: Cause };
export type ToolTermination = Readonly<SessionState & ProcessState & {
  v: 1; source: typeof sources[Cause]; cause: Cause;
}>;

const keys = ["v", "source", "cause", "exit", "exitCode", "stdoutBytes", "stderrBytes",
  "limitBytes", "initialized", "terminal", "outstanding", "cleanup"] as const;
const count = (x: number) => Number.isSafeInteger(x) && x >= 0;

/** Validate stored JSON only. Shape cannot establish where the record came from. */
export function validToolTermination(value: unknown): value is ToolTermination {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== keys.length ||
        !keys.every(k => {
          const d = Object.getOwnPropertyDescriptor(value, k);
          return d?.enumerable && "value" in d;
        })) return false;
    const t = value as ToolTermination;
    if (t.v !== 1 || typeof t.cause !== "string" || !Object.hasOwn(sources, t.cause) ||
        t.source !== sources[t.cause] || !count(t.stdoutBytes) || !count(t.stderrBytes) ||
        !count(t.stdoutBytes + t.stderrBytes) || !count(t.limitBytes) || t.limitBytes < 1024 || t.limitBytes > 134_217_728 ||
        typeof t.initialized !== "boolean" || typeof t.terminal !== "boolean" ||
        !count(t.outstanding) || (!t.initialized && t.terminal) ||
        (t.terminal && t.outstanding > 0) || !["complete", "unconfirmed"].includes(t.cleanup)) return false;
    if (t.exit === "zero" ? t.exitCode !== 0 :
        t.exit === "nonzero" ? !Number.isSafeInteger(t.exitCode) || t.exitCode === 0 :
        !["signal", "unknown"].includes(t.exit) || t.exitCode !== null) return false;
    if (t.exit === "unknown" && t.cleanup === "complete") return false;
    if (t.cause === "cleanup_failed" && t.cleanup === "complete") return false;
    if (t.cause === "output_limit") return t.stdoutBytes + t.stderrBytes > t.limitBytes;
    if (t.cause === "process_exit" || t.cause === "process_signal")
      return t.stdoutBytes + t.stderrBytes <= t.limitBytes && t.exit === (t.cause === "process_exit" ? "nonzero" : "signal");
    return true;
  } catch { return false; }
}

// Bridge the exact event, result and session through the asynchronous observer
// drain. Neither a new error with the same code nor a copied result can match.
const observed = new WeakMap<object, { error: object; state: SessionState }>();
const finished = new WeakMap<RunResult, { error: object; signal: AbortSignal; record: ToolTermination }>();
const verified = new WeakMap<object, ToolTermination>();

export function observeStop(event: object, error: object, state: SessionState): void {
  observed.set(event, { error, state });
}

export function finishStop(result: RunResult, event: object, signal: AbortSignal | undefined,
                           sample: ProcessStop, cause: Cause, unprojected: number): void {
  const observation = observed.get(event);
  if (!observation || !signal) return;
  const { state, error } = observation;
  const record = Object.freeze({ ...sample, ...state, outstanding: state.outstanding + unprojected,
    v: 1 as const, source: sources[cause], cause });
  if (validToolTermination(record)) finished.set(result, { signal, error, record });
}

export function bindStop(result: RunResult, signal: AbortSignal, fault: unknown): void {
  const pending = finished.get(result);
  if (pending && pending.signal === signal && fault === pending.error) verified.set(pending.error, pending.record);
}

/** Read a live failure after runToolSession has revoked and closed its endpoint. */
export function toolSessionTermination(error: unknown): ToolTermination | undefined {
  return error && typeof error === "object" ? verified.get(error) : undefined;
}
