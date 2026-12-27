import { appendFileSync, writeFileSync, constants } from "node:fs";
import { access, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { claimRecoverySession } from "./tool-session.js";
import { withMcpNoProxy } from "./mcp.js";
import { bindStdio } from "./mcp-local.js";
import { AntigravityAcp, prepareAcpHome } from "./antigravity-acp.js";
import { assertPlan, getAdapter, RUNTIME_VERSION } from "./plan.js";
import { parseToolJson } from "./tool-json.js";
import { interactive, toolPort } from "./tool-stdio.js";
import { baseEnvironment, runProcess, runStdioProcess } from "./process.js";
import { finishStop, type ProcessStop } from "./tool-termination.js";
import { createRedactor } from "./redaction.js";
import { absolute, envName, overlaps } from "./validation.js";
import { builtInIds, metadataProcess, processSucceeded, assertCompatibleVersion, loginVerdict } from "./metadata.js";
import { assertCursorWorkspace } from "./cursor.js";
import { planOpenCodeInspection, parseOpenCodeInspection } from "./opencode.js";
import type { ExecutionPlan, RunOptions, RunResult, RuntimeEvent, EventType } from "./types.js";

/** Operational values only. Auth and CLI configuration have dedicated typed inputs. */
export function operationalEnvironment(env: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(env)) {
    envName(key, "env key");
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|^HOME$|^USERPROFILE$|^XDG_|^CODEX_|^CLAUDE_|^ANTHROPIC_|^OPENAI_|^DSH_|^DEEPSEEK_|^CURSOR_|^AGENT_CLI_|^OPENCODE_|^AGENTS_HOME$|^GOOGLE_GEMINI_|^AGY_|^PI_|^JS_AGENT_RUNTIME_API_KEY$|^NODE_OPTIONS$|^NODE_PATH$|^NODE_COMPILE_CACHE$|^SHELL$|^ZDOTDIR$|^BASH_ENV$|^ENV$|^LD_|^DYLD_/iu.test(key)) throw new Error(`Protected environment override: ${key}`);
    if (typeof value !== "string" || value.includes("\0")) throw new Error(`Invalid environment value: ${key}`);
  }
  return { ...env };
}
async function newDirectory(directory: string): Promise<void> {
  await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
}
export async function prepareStateDirectories(env: Record<string, string>, stateDir: string): Promise<void> {
  for (const key of ["HOME", "USERPROFILE", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "DSH_HOME", "AGENTS_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "CLAUDE_CODE_TMPDIR", "CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR", "NODE_COMPILE_CACHE", "OPENCODE_CONFIG_DIR", "PI_CODING_AGENT_DIR"]) {
    const directory = env[key];
    if (directory && path.resolve(directory).startsWith(`${path.resolve(stateDir)}${path.sep}`)) await mkdir(directory, { recursive: true, mode: 0o700 });
  }
}
export async function run(input: ExecutionPlan, options: RunOptions = {}): Promise<RunResult> {
  const execution = assertPlan(input), { request } = execution;
  let isNotice: ((id: string) => boolean) | undefined;
  if (request.toolRecovery) {
    const { signal, onEvent } = options;
    isNotice = claimRecoverySession(execution.planHash, signal, onEvent);
    // Keep the checked pair throughout asynchronous execution.
    options = { ...options, signal, onEvent };
  }
  const started = Date.now(), startedAt = new Date(started).toISOString(), redactor = createRedactor();
  const env = operationalEnvironment(options.env), adapter = getAdapter(execution.adapter.id);
  for (const value of Object.values({ ...baseEnvironment(), ...env })) if (/:\/\/[^\s/]+:[^\s/]+@/u.test(value)) redactor.add(value);
  let ownedState = false, logDir: string | undefined, sequence = 0, callbackError = false, parseError: string | null = null, metadataTimedOut = false;
  let sample: ProcessStop | undefined;
  let cleanupFailed = false, runtimeFailed = false;
  let mcpStartupError: string | null = null;
  let acp: AntigravityAcp | undefined;
  let callbackQueue = Promise.resolve();
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(); options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const result: RunResult = { schemaVersion: 1, runtimeVersion: RUNTIME_VERSION, runId: request.runId, planHash: execution.planHash, adapter: execution.adapter, status: "failed", text: "", usage: null, cost: null, sessionId: null, responseModel: null, exitCode: null, signal: null, error: null, startedAt, finishedAt: startedAt, durationMs: 0 };
  function emit(type: EventType, data: unknown): RuntimeEvent {
    const event: RuntimeEvent = redactor.value({ schemaVersion: 1, runId: request.runId, sequence: ++sequence, time: new Date().toISOString(), type, data });
    if (logDir) appendFileSync(path.join(logDir, "events.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    if (options.onEvent) callbackQueue = callbackQueue.then(() => callbackError ? undefined : options.onEvent!(event)).then(() => undefined).catch(() => { callbackError = true; controller.abort(); });
    return event;
  }
  try {
    if (controller.signal.aborted) { result.status = "cancelled"; result.error = "Run cancelled before start"; }
    else {
      const bindings = bindStdio(request, options.trustedStdioMcp), acpTokens: string[] = [];
      const workspace = await realpath(request.workspace), workspaceStat = await lstat(request.workspace);
      if (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()) throw new Error("workspace must be an existing real directory");
      // Native cwd reports resolve parent aliases (for example /var on macOS).
      const runtimeRequest = { ...request, workspace }, parser = adapter.createParser(runtimeRequest);
      if (parser instanceof AntigravityAcp) acp = parser;
      const parent = path.dirname(execution.stateDir); await mkdir(parent, { recursive: true, mode: 0o700 });
      const realState = path.join(await realpath(parent), path.basename(execution.stateDir));
      if (overlaps(realState, workspace)) throw new Error("Resolved stateDir overlaps workspace");
      const backend = request.target.backend;
      const authDirectory = backend.auth === "chatgpt" ? execution.process.env.CODEX_HOME
        : backend.auth === "claude-subscription" || backend.auth === "claude-config" ? execution.process.env.CLAUDE_CONFIG_DIR ?? path.join(execution.process.env.HOME!, ".claude")
        : backend.auth === "pi-config" ? execution.process.env.PI_CODING_AGENT_DIR : undefined;
      if (authDirectory) {
        const resolvedAuth = await realpath(authDirectory).catch((cause: NodeJS.ErrnoException) => { if (cause.code === "ENOENT") return path.resolve(authDirectory); throw cause; });
        if (overlaps(resolvedAuth, workspace) || overlaps(resolvedAuth, realState)) throw new Error("Resolved authentication directory overlaps workspace or temporary state");
      }
      if (options.runDir) {
        const requested = absolute(options.runDir, "runDir");
        const projectLogs = request.target.harness.contextMode === "project";
        const invalidWorkspaceOverlap = (logs: string, cwd: string): boolean => overlaps(logs, cwd) && !(projectLogs && logs.startsWith(`${cwd}${path.sep}`));
        if (invalidWorkspaceOverlap(requested, request.workspace) || overlaps(requested, execution.stateDir)) throw new Error("runDir must not overlap workspace or stateDir");
        await mkdir(path.dirname(requested), { recursive: true, mode: 0o700 });
        const resolvedLogs = path.join(await realpath(path.dirname(requested)), path.basename(requested));
        if (invalidWorkspaceOverlap(resolvedLogs, workspace) || overlaps(resolvedLogs, realState)) throw new Error("Resolved runDir overlaps workspace or stateDir");
        await newDirectory(requested); logDir = requested;
      }
      await newDirectory(execution.stateDir); ownedState = true;
      const processEnv = withMcpNoProxy(request, { ...baseEnvironment(), ...env, ...execution.process.env });
      await prepareStateDirectories(processEnv, execution.stateDir);
      if (adapter.id === "cursor-agent") await assertCursorWorkspace(request.workspace);
      if (builtInIds.has(adapter.id)) {
        const metadataDir = path.join(execution.stateDir, "metadata");
        await mkdir(metadataDir, { mode: 0o700 });
        let checkedAcpHome: string | undefined;
        const invokeMetadata = async (kind: "version" | "login") => {
          const remaining = request.timeoutMs - (Date.now() - started);
          if (remaining <= 0) { metadataTimedOut = true; throw new Error("Task deadline exceeded during CLI checks"); }
          const command = metadataProcess(execution, metadataDir, kind);
          const metadataEnv = { ...baseEnvironment(), ...env, ...command.env };
          await prepareStateDirectories(metadataEnv, execution.stateDir);
          if (kind === "login" && acp) {
            checkedAcpHome = metadataEnv.HOME!;
            await prepareAcpHome(checkedAcpHome, workspace);
          }
          const response = await runProcess({ ...command, env: metadataEnv }, {
            signal: controller.signal, timeoutMs: remaining, maxOutputBytes: 32_768,
            terminationGraceMs: request.terminationGraceMs ?? 500,
          });
          metadataTimedOut ||= response.timedOut;
          return response;
        };
        const version = await invokeMetadata("version");
        if (!processSucceeded(version)) throw new Error("Executable metadata check failed");
        assertCompatibleVersion(execution, version.stdout.trim() || version.stderr.trim());
        if (backend.auth === "claude-subscription" && backend.claudeConfigDir === undefined) {
          if (process.platform !== "darwin") throw new Error("Default Claude subscription isolation requires macOS; use an explicit claudeConfigDir");
          try { await access("/usr/bin/sandbox-exec", constants.X_OK); await access("/bin/bash", constants.X_OK); }
          catch { throw new Error("Default Claude subscription isolation requires executable sandbox-exec and /bin/bash"); }
        }
        if ((request.strictTools && backend.auth === "agy-login") ||
            ["chatgpt", "claude-subscription", "cursor-login"].includes(backend.auth) || (backend.auth === "pi-config" && backend.model !== "configured")) {
          const verdict = loginVerdict(execution, await invokeMetadata("login"));
          if (!verdict.passed) throw new Error(verdict.message);
        }
        if (acp) {
          // Carry forward the verified login, including any refresh during
          // --status. Never reselect an account from the user's HOME here.
          await prepareAcpHome(processEnv.HOME!, workspace, checkedAcpHome);
          if (checkedAcpHome) await rm(checkedAcpHome, { recursive: true, force: true });
        }
      }
      for (const credential of [...(execution.credential ? [execution.credential] : []), ...(execution.mcpCredentials ?? [])]) {
        let key: string | undefined;
        try {
          let timer: NodeJS.Timeout | undefined;
          let abortCredential: (() => void) | undefined;
          try {
            key = await Promise.race([
              Promise.resolve((options.resolveCredential ?? (name => process.env[name]))(credential.ref)),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("credential deadline")), Math.max(1, request.timeoutMs - (Date.now() - started))); }),
              new Promise<never>((_, reject) => { abortCredential = () => reject(new Error("cancelled")); controller.signal.addEventListener("abort", abortCredential, { once: true }); if (controller.signal.aborted) abortCredential(); }),
            ]);
          } finally { if (timer) clearTimeout(timer); if (abortCredential) controller.signal.removeEventListener("abort", abortCredential); }
        } catch { throw new Error("Credential resolution failed or exceeded the task deadline"); }
        if (typeof key !== "string" || !key || key.includes("\0")) throw new Error(`Missing credential: ${credential.ref}`);
        redactor.add(key);
        if (acp) acpTokens.push(key);
        else processEnv[credential.envVar] = key;
      }
      if (logDir) {
        writeFileSync(path.join(logDir, "plan.json"), JSON.stringify(redactor.value(execution), null, 2) + "\n", { mode: 0o600, flag: "wx" });
        for (const file of ["stdout.log", "stderr.log", "events.jsonl"]) writeFileSync(path.join(logDir, file), "", { mode: 0o600, flag: "wx" });
      }
      for (const file of execution.files) { await mkdir(path.dirname(file.path), { recursive: true, mode: 0o700 }); await writeFile(file.path, file.content, { encoding: file.encoding ?? "utf8", mode: file.mode ?? 0o600, flag: "wx" }); }
      emit("started", { adapter: execution.adapter, target: request.target.name });
      const remaining = request.timeoutMs - (Date.now() - started);
      if (remaining <= 0) { result.status = "timed_out"; result.error = "Task deadline exceeded before process start"; }
      else {
        const driver = request.strictTools && interactive(parser) ? parser : undefined;
        const delivered = async () => {
          await callbackQueue;
          controller.signal.throwIfAborted();
        };
        const credential = execution.mcpCredentials?.[0];
        const token = driver && credential ? processEnv[credential.envVar] : undefined;
        if (driver && credential) delete processEnv[credential.envVar];
        if (driver && !token) throw new Error("Missing local tool credential");
        const processResult = await runStdioProcess({ ...execution.process, env: processEnv }, {
          signal: controller.signal, timeoutMs: remaining, maxOutputBytes: request.maxOutputBytes,
          // These CLIs grant managed shells three seconds to close on SIGTERM.
          terminationGraceMs: request.terminationGraceMs ?? (["deepseek-harness", "opencode", "cursor-agent", "antigravity", "pi"].includes(adapter.id) ? 4000 : undefined),
          onLine: (stream, line) => {
            // Interactive replies may carry account metadata. Only its parser's
            // deliberately projected events may leave the protocol boundary.
            if (logDir && !driver && !acp) appendFileSync(path.join(logDir, `${stream}.log`), redactor.text(line) + "\n", { mode: 0o600 });
            if (!line.trim()) return;
            if (stream === "stderr") {
              if (driver || acp) return;
              emit("diagnostic", { stream, text: line });
              // DSH treats custom plugin activation failures as optional. An
              // explicitly requested runtime MCP entry must fail this run.
              const inactiveMcp = adapter.id === "deepseek-harness" ? /^\s*runtime-mcp-(\d+) \(@deepseek-ai\/dsh-mcp-client\):/u.exec(line) : null;
              if (inactiveMcp && Number(inactiveMcp[1]) < (request.mcpServers?.length ?? 0)) {
                mcpStartupError = "An explicitly configured MCP server failed to activate";
                throw new Error(mcpStartupError);
              }
              return;
            }
            try { for (const event of parser.push(driver || acp ? parseToolJson(line) : JSON.parse(line))) emit(event.type, event.data); }
            catch {
              parseError ??= "Agent emitted malformed or unsupported JSON events";
              if (driver || acp) throw new Error(parseError);
              emit("raw", { text: line });
            }
          },
        }, acp ? channel => acp!.start(channel, { bindings, tokens: acpTokens,
          stateDir: execution.stateDir, report: data => emit(request.strictTools ? "raw" : "tool", data), delivered })
          : driver ? channel => driver.connect(toolPort(channel, request.mcpServers![0]!, token!,
            data => emit("raw", data), delivered, isNotice), execution.runtimeVersion) : undefined,
          measured => { sample = measured; });
        let parsed = parser.finish();
        let inspectionTimedOut = false, inspectionCancelled = false, inspectionVerified = false;
        if (adapter.id === "opencode" && processSucceeded(processResult) && !parseError && parsed.sessionId && !controller.signal.aborted) {
          const inspectionBudget = request.timeoutMs - (Date.now() - started);
          if (inspectionBudget <= 0) { inspectionTimedOut = true; parsed.completed = false; parsed.failed = true; parsed.usage = null; parsed.cost = null; parsed.error = "Task deadline exceeded before OpenCode session inspection"; }
          else {
            const inspectionPlan = planOpenCodeInspection(runtimeRequest, execution.stateDir, parsed.sessionId);
            const inspection = await runProcess({ ...inspectionPlan, env: { ...baseEnvironment(), ...env, ...inspectionPlan.env } }, {
              signal: controller.signal, timeoutMs: inspectionBudget, maxOutputBytes: request.maxOutputBytes,
              terminationGraceMs: request.terminationGraceMs ?? 4000,
            });
            inspectionTimedOut = inspection.timedOut; inspectionCancelled = inspection.cancelled;
            const verified = parseOpenCodeInspection(runtimeRequest, processResult, inspection);
            for (const event of verified.events) emit(event.type, event.data);
            inspectionVerified = verified.completed && !verified.failed;
            parsed = verified;
          }
        }
        if (adapter.id === "opencode" && !inspectionVerified) parsed.usage = null;
        const nativeSubscription = backend.auth === "chatgpt" || backend.auth === "claude-subscription";
        Object.assign(result, { text: parsed.text, usage: parseError ? null : parsed.usage, cost: nativeSubscription || parseError ? null : parsed.cost, sessionId: parsed.sessionId, responseModel: parsed.responseModel, exitCode: processResult.exitCode, signal: processResult.signal });
        if (options.signal?.aborted || (processResult.cancelled && !callbackError)) { result.status = "cancelled"; result.error = "Run cancelled"; }
        else if (mcpStartupError) { result.status = "failed"; result.error = mcpStartupError; result.usage = null; result.cost = null; }
        else if (inspectionCancelled && !callbackError) { result.status = "cancelled"; result.error = "Run cancelled during OpenCode session inspection"; }
        else if (processResult.timedOut || inspectionTimedOut) { result.status = "timed_out"; result.error = processResult.error ?? parsed.error; }
        else if (acp && processResult.error === "Interactive agent protocol failed" && parsed.error) result.error = parsed.error;
        else if (processResult.error || processResult.exitCode !== 0 || parseError || parsed.failed || !parsed.completed) result.error = processResult.error ?? parseError ?? parsed.error ?? (processResult.exitCode !== 0 ? `Agent process exited with ${processResult.signal ?? processResult.exitCode}` : "Agent ended without a terminal completion event");
        else { result.status = "completed"; result.error = null; }
      }
    }
  } catch (cause) {
    runtimeFailed = true;
    result.status = options.signal?.aborted ? "cancelled" : metadataTimedOut || Date.now() - started >= request.timeoutMs ? "timed_out" : "failed";
    result.error = cause instanceof Error ? cause.message : "Runtime failed";
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (acp) await acp.dispose().catch(() => { cleanupFailed = true; result.status = "failed"; result.error = "Failed to revoke Antigravity MCP session"; });
    if (ownedState) await rm(execution.stateDir, { recursive: true, force: true }).catch(() => { cleanupFailed = true; result.status = "failed"; result.error = "Failed to clean up temporary runtime state"; });
  }
  // Ordered observers have a bounded drain; a broken observer cannot keep a run alive forever.
  async function drainCallbacks(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([callbackQueue, new Promise<void>(resolve => { timer = setTimeout(() => { callbackError = true; resolve(); }, 5000); })]);
    if (timer) clearTimeout(timer);
  }
  await drainCallbacks();
  if (callbackError) { result.status = "failed"; result.error = "Runtime event observer failed or did not settle"; }
  result.finishedAt = new Date().toISOString(); result.durationMs = Date.now() - started;
  const safe = redactor.value(result);
  try {
    const terminal = emit(safe.status, { status: safe.status, error: safe.error });
    await drainCallbacks();
    if (callbackError) { safe.status = "failed"; safe.error = "Runtime event observer failed or did not settle"; }
    if (logDir) writeFileSync(path.join(logDir, "result.json"), JSON.stringify(safe, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (request.strictTools && sample && safe.status !== "completed") {
      if (cleanupFailed) sample.cleanup = "unconfirmed";
      const cause = cleanupFailed ? "cleanup_failed" : callbackError ? "observer_failed" :
        result.status === "cancelled" ? "cancelled" : result.status === "timed_out" ? "timeout" :
        mcpStartupError ? "transport_failed" : parseError ? "invalid_protocol" :
        runtimeFailed ? "unknown" : sample.cause ?? "unknown";
      finishStop(safe, terminal, options.signal, sample, cause, acp?.unprojectedCalls ?? 0);
    }
  } catch { safe.status = "failed"; safe.error = "Failed to persist runtime result"; }
  return safe;
}
