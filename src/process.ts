import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ProcessStop } from "./tool-termination.js";
import type { ProcessPlan } from "./types.js";

export type ProcessOptions = { signal?: AbortSignal; timeoutMs: number; maxOutputBytes?: number; terminationGraceMs?: number; onLine?: (stream: "stdout" | "stderr", line: string) => void };
export type ProcessResult = { stdout: string; stderr: string; exitCode: number | null; signal: string | null; timedOut: boolean; cancelled: boolean; error: string | null };
const active = new Map<number, () => void>();
let parentTimer: NodeJS.Timeout | undefined;
function terminateGroups(): void { for (const stop of active.values()) stop(); }
function parentSignal(signal: NodeJS.Signals, own: () => void): void {
  terminateGroups();
  if (process.listeners(signal).some(listener => listener !== own)) return;
  if (parentTimer) clearTimeout(parentTimer);
  parentTimer = setTimeout(() => {
    process.removeListener("SIGTERM", onTerm); process.removeListener("SIGINT", onInt);
    try { process.kill(process.pid, signal); } catch { process.exit(signal === "SIGINT" ? 130 : 143); }
  }, 10);
}
const onTerm = (): void => parentSignal("SIGTERM", onTerm);
const onInt = (): void => parentSignal("SIGINT", onInt);
function register(pid: number, stop: () => void): () => void {
  if (!active.size) { process.on("exit", terminateGroups); process.prependListener("SIGTERM", onTerm); process.prependListener("SIGINT", onInt); }
  active.set(pid, stop);
  return () => { active.delete(pid); if (!active.size) { process.removeListener("exit", terminateGroups); process.removeListener("SIGTERM", onTerm); process.removeListener("SIGINT", onInt); } };
}
const allowedInherited = ["PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "COMSPEC", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
export function baseEnvironment(): Record<string, string> {
  return Object.fromEntries(allowedInherited.flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
}
const windows = process.platform === "win32";
/** Windows has no process groups for console children; taskkill ends the whole tree at once. Synchronous for exit handlers. */
function killWindowsTree(pid: number): boolean {
  const taskkill = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  const killed = spawnSync(taskkill, ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 10_000 });
  // 128: the process no longer exists.
  return !killed.error && (killed.status === 0 || killed.status === 128);
}
/** No shell interpolation. POSIX children own a process group, including renderer descendants.
 * Windows children are ended as a process tree while the root is still running. */
export function runProcess(processPlan: ProcessPlan, options: ProcessOptions): Promise<ProcessResult> {
  return runStdioProcess(processPlan, options);
}

/** Internal interactive protocols use the same time, output and process-tree limits. */
export type StdioChannel = { send(packet: unknown): void; end(): void; fail(reason?: "transport_failed" | "provider_failed"): void; signal: AbortSignal };
export async function runStdioProcess(processPlan: ProcessPlan, options: ProcessOptions,
                                      connect?: (channel: StdioChannel) => void,
                                      observe?: (sample: ProcessStop) => void): Promise<ProcessResult> {
  const empty = (): ProcessResult => ({ stdout: "", stderr: "", exitCode: null, signal: null, timedOut: false, cancelled: false, error: null });
  if (options.signal?.aborted) return { ...empty(), cancelled: true, error: "Run cancelled before process start" };
  return new Promise(resolve => {
    const result = empty();
    const live = new AbortController();
    // On Windows `detached` means DETACHED_PROCESS (no console), not a process group.
    const child = spawn(processPlan.executable, processPlan.args, { cwd: processPlan.cwd, env: processPlan.env, shell: false, ...(windows ? { windowsHide: true } : { detached: true }), stdio: ["pipe", "pipe", "pipe"] });
    let finished = false, terminating = false, closed = false, cleanupError = false;
    const counts = { stdout: 0, stderr: 0 };
    let cause: ProcessStop["cause"];
    const limit = options.maxOutputBytes ?? 16_777_216, grace = options.terminationGraceMs ?? 500;
    const buffers = { stdout: "", stderr: "" }, decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    const protocol = connect && new TextDecoder("utf-8", { fatal: true });
    let killTimer: NodeJS.Timeout | undefined, closeTimer: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (!child.pid) return;
      if (windows) {
        // There is no graceful signal for a console tree. Windows reuses PIDs quickly,
        // so only a root that has not exited yet is addressed.
        if (child.exitCode === null && child.signalCode === null && !killWindowsTree(child.pid)) {
          cleanupError = true;
          result.error ??= "Could not terminate child process tree";
        }
        return;
      }
      try { process.kill(-child.pid, signal); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          cleanupError = true;
          result.error ??= "Could not signal child process group";
        }
      }
    };
    let unregister = (): void => {};
    const line = (stream: "stdout" | "stderr", value: string): void => {
      // An interactive child must finish its frames before exiting. Never
      // discard trailing, unparsed stdout and accept a prior terminal event.
      if (connect && stream === "stdout" && live.signal.aborted && value.trim()) {
        cause ??= "invalid_protocol";
        result.error ??= "Incomplete interactive agent stream";
        return;
      }
      try { options.onLine?.(stream, value); } catch { cause ??= "observer_failed"; result.error ??= "Process output consumer failed"; terminate(); }
    };
    const finish = (): void => {
      if (finished) return; finished = true; live.abort();
      clearTimeout(timer); if (killTimer) clearTimeout(killTimer); if (closeTimer) clearTimeout(closeTimer);
      options.signal?.removeEventListener("abort", abort);
      signalGroup("SIGKILL"); unregister();
      for (const stream of ["stdout", "stderr"] as const) {
        try { buffers[stream] += protocol && stream === "stdout" ? protocol.decode() : decoders[stream].end(); }
        catch { cause ??= "invalid_protocol"; result.error ??= "Invalid interactive agent encoding"; }
        if (buffers[stream]) line(stream, buffers[stream]);
      }
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
      const { signal, exitCode } = result;
      // A grace timer is not a close event and a requested signal is not
      // evidence of how (or even whether) the child exited.
      const exit = signal ? "signal" : exitCode === null ? "unknown" : exitCode === 0 ? "zero" : "nonzero";
      observe?.({ exit, exitCode, stdoutBytes: counts.stdout, stderrBytes: counts.stderr, limitBytes: limit,
        cleanup: closed && !cleanupError && exit !== "unknown" ? "complete" : "unconfirmed",
        cause: cleanupError ? "cleanup_failed" : cause ?? (exit === "signal" ? "process_signal" :
          exit === "nonzero" ? "process_exit" : undefined) });
      resolve(result);
    };
    const terminate = (): void => {
      if (finished || terminating) return; terminating = true; live.abort(); signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), grace);
      closeTimer = setTimeout(finish, grace + 500);
    };
    const abort = (): void => { result.cancelled = true; result.error ??= "Run cancelled"; terminate(); };
    const timer = setTimeout(() => { result.timedOut = true; result.error ??= `Process timed out after ${options.timeoutMs} ms`; terminate(); }, Math.max(1, options.timeoutMs));
    const capture = (stream: "stdout" | "stderr", chunk: Buffer): void => {
      const remaining = Math.max(0, limit - counts.stdout - counts.stderr);
      counts[stream] += chunk.length;
      if (remaining) {
        const part = chunk.subarray(0, remaining);
        let value: string;
        try { value = protocol && stream === "stdout" ? protocol.decode(part, { stream: true }) : decoders[stream].write(part); }
        catch { cause ??= "invalid_protocol"; result.error ??= "Invalid interactive agent encoding"; terminate(); return; }
        if (!connect) result[stream] += value;
        buffers[stream] += value;
        let index: number;
        while ((index = buffers[stream].indexOf("\n")) >= 0) { const value = buffers[stream].slice(0, index).replace(/\r$/u, ""); buffers[stream] = buffers[stream].slice(index + 1); line(stream, value); }
      }
      if (counts.stdout + counts.stderr > limit) { cause ??= "output_limit"; result.error ??= `Process output exceeded ${limit} bytes`; terminate(); }
    };
    child.stdout.on("data", (chunk: Buffer) => capture("stdout", chunk)); child.stderr.on("data", (chunk: Buffer) => capture("stderr", chunk));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") {
        cause ??= "transport_failed";
        result.error ??= "Failed to write agent input";
      }
    });
    child.on("error", cause => { result.error ??= `Cannot start executable (${(cause as NodeJS.ErrnoException).code ?? "unknown"})`; finish(); });
    child.on("exit", (code, signal) => {
      result.exitCode = code; result.signal = signal; live.abort();
      // A descendant may keep the pipes open after its parent exits.
      signalGroup("SIGTERM"); if (!closeTimer) closeTimer = setTimeout(finish, grace + 500);
    });
    child.on("close", (code, signal) => { closed = true; result.exitCode = code; result.signal = signal; finish(); });
    if (child.pid) unregister = register(child.pid, () => signalGroup("SIGKILL"));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    if (!connect) child.stdin.end(processPlan.stdin);
    else if (!terminating && child.pid) {
      const fail: StdioChannel["fail"] = reason => {
        cause ??= reason ?? "invalid_protocol";
        result.error ??= "Interactive agent protocol failed";
        terminate();
      };
      try {
        connect({
          signal: live.signal, fail,
          send(value) {
            if (live.signal.aborted || child.stdin.writableEnded) throw new Error("Agent input closed");
            child.stdin.write(JSON.stringify(value) + "\n");
          },
          end() { child.stdin.end(); },
        });
      } catch { fail(); }
    }
  });
}
