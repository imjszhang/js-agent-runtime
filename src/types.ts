export type Permission = "read-only" | "workspace-write" | "bypass";
export type Protocol = "responses" | "anthropic-messages" | "chat-completions";
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type ApiBackend = {
  auth: "api-key"; model: string; provider: string; protocol: Protocol;
  baseURL: string; apiKeyEnv: string; reasoningEffort?: ReasoningEffort;
};
export type CodexLoginBackend = { auth: "chatgpt"; model: string; reasoningEffort?: ReasoningEffort; codexHome?: string; credentialsStore?: "auto" | "file" | "keyring" };
export type ClaudeLoginBackend = { auth: "claude-subscription"; model: string; claudeConfigDir?: string };
/** configured deliberately leaves model selection to the CLI's user settings. */
export type ClaudeConfigBackend = { auth: "claude-config"; model: string; claudeConfigDir?: string };
/** Extensions validate their own backend without expanding the built-in auth union. */
export type ExtensionBackend = { auth: string; model: string; [key: string]: unknown };
export type CursorLoginBackend = { auth: "cursor-login"; model: string };
export type CursorApiBackend = { auth: "cursor-api-key"; model: string; apiKeyEnv?: string };
export type AntigravityEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type AntigravityLoginBackend = { auth: "agy-login"; model: string; reasoningEffort?: AntigravityEffort };
export type AntigravityApiBackend = { auth: "gemini-api-key"; model: string; apiKeyEnv?: string; baseURL?: string; reasoningEffort?: AntigravityEffort };
export type PiEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
/** configured deliberately leaves model selection to Pi's agent-directory settings. */
export type PiConfigBackend = { auth: "pi-config"; model: string; provider?: string; piAgentDir?: string; reasoningEffort?: PiEffort };
export type Backend = ApiBackend | CodexLoginBackend | ClaudeLoginBackend | ClaudeConfigBackend | CursorLoginBackend | CursorApiBackend | AntigravityLoginBackend | AntigravityApiBackend | PiConfigBackend;
export type Harness = {
  adapter: string; executable: string; permission: Permission; contextMode?: "snapshot" | "project";
  /** Cursor-only native transport and login compatibility options. */
  useHttp1ForAgent?: boolean; nativeStallTimeoutMs?: number; useCurrentUserHomeForLogin?: boolean;
};
export type Target = { name: string; harness: Harness; backend: Backend | ExtensionBackend };
export type McpServer = { name: string; url: string; bearerTokenRef: string; enabledTools?: string[] };
/** A grant, never an executable supplied by a serialized request. */
export type StdioMcpServer = { name: string; enabledTools: string[] };
/** Host-owned launch configuration and upper bound on the tools available to a run. */
export type TrustedStdioMcp = { command: string; args?: string[]; enabledTools: string[] };
export type RunRequest = {
  runId: string; workspace: string; prompt: string; target: Target; timeoutMs: number;
  maxOutputBytes?: number; terminationGraceMs?: number; stateDir?: string;
  /** Explicit HTTP servers only; never imports user or workspace MCP configuration. */
  mcpServers?: McpServer[];
  /** Named local services bound by the host in run(). Currently Antigravity ACP. */
  stdioMcpServers?: StdioMcpServer[];
  /** Require one loopback server, an explicit tool list and no built-in tools. */
  strictTools?: true;
  /** Reserve a zero-argument, session-local read of the last frozen tool result. */
  toolRecovery?: {
    readTool: string;
    /** Return a non-execution notice instead of holding a successor RPC. */
    onPending?: "request_read" | "recover_notice";
  };
};
export type PlannedFile = { path: string; content: string; mode?: 0o600 | 0o700; encoding?: "utf8" | "latin1" };
export type ProcessPlan = { executable: string; args: string[]; cwd: string; stdin: string; env: Record<string, string> };
export type AdapterPlan = {
  process: ProcessPlan; files: PlannedFile[];
  credential?: { ref: string; envVar: string };
  mcpCredentials?: Array<{ ref: string; envVar: string }>;
};
export type ExecutionPlan = AdapterPlan & {
  schemaVersion: 1; runtimeVersion: string; adapter: { id: string; version: string };
  request: RunRequest; stateDir: string; planHash: string;
};
export type Usage = {
  inputTokens: number; outputTokens: number; totalTokens: number;
  cachedInputTokens: number | null; reasoningTokens: number | null;
  /** Optional cache writes already included in input. Omission is not zero. */
  cachedWriteTokens?: number | null;
};
export type EventType = "started" | "message" | "tool" | "usage" | "raw" | "diagnostic" | "completed" | "failed" | "cancelled" | "timed_out";
export type RuntimeEvent = { schemaVersion: 1; runId: string; sequence: number; time: string; type: EventType; data: unknown };
export type ParsedOutput = {
  completed: boolean; failed: boolean; text: string; usage: Usage | null;
  cost: { total: number; currency: string } | null;
  sessionId: string | null; responseModel: string | null; error: string | null;
};
export type OutputParser = {
  push(value: unknown): Array<{ type: EventType; data: unknown }>;
  finish(): ParsedOutput;
};
/** Evidence produced by a strict adapter after checking its native session and provider. */
export type NativeToolCall =
  | { phase: "started"; id: string; name: string; argsHash: string }
  | { phase: "completed"; id: string; name?: string; argsHash?: string; outputHash: string };
export type ToolObservation = NativeToolCall | { phase: "init"; session: string } |
  { phase: "discovery" | "retry" | "terminal" };

export type StrictToolAdapter = {
  contract: 1;
  /** Can verify a second, independent native completion for a result read. */
  recovery?: true;
  command: string;
  nativeAuth: string;
  isPinnedModel?(model: string): boolean;
  acceptsServer?(name: string): boolean;
  /** Check native identity, model, workspace, session, tool origin and result encoding. */
  decode(request: RunRequest, event: Pick<RuntimeEvent, "type" | "data">, session?: string): ToolObservation[];
};
export type McpAdapter = {
  validate?(target: Target): void;
  strict?: StrictToolAdapter;
};

/** Registration is a trusted-code operation. Adapter output is checked before execution. */
export type Adapter = {
  id: string; version: string;
  validate(target: Target): void;
  plan(request: RunRequest, context: { stateDir: string }): AdapterPlan;
  createParser(request?: RunRequest): OutputParser;
  probeArgs?: string[];
  /** Extensions require a separate trustedMcp opt-in at registration. */
  mcp?: McpAdapter;
};
export type RunStatus = "completed" | "failed" | "cancelled" | "timed_out";
export type RunResult = {
  schemaVersion: 1; runtimeVersion: string; runId: string; planHash: string;
  adapter: { id: string; version: string }; status: RunStatus;
  text: string; usage: Usage | null; cost: ParsedOutput["cost"];
  sessionId: string | null; responseModel: string | null;
  exitCode: number | null; signal: string | null; error: string | null;
  startedAt: string; finishedAt: string; durationMs: number;
};
export type RunOptions = {
  signal?: AbortSignal;
  onEvent?: (event: RuntimeEvent) => void | Promise<void>;
  resolveCredential?: (ref: string) => string | undefined | Promise<string | undefined>;
  /** Trusted host code only. Never populate this map from user or project configuration. */
  trustedStdioMcp?: Record<string, TrustedStdioMcp>;
  /** New directory only. Contains runtime records, never application business files. */
  runDir?: string;
  /** Explicit operational environment. Credential and agent configuration overrides are rejected. */
  env?: Record<string, string>;
};
export type ProbeOptions = { checkExecutable?: boolean; checkLogin?: boolean; timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal };
export type ProbeResult = {
  schemaVersion: 1; adapter: string; executable: string;
  checks: Array<{ name: string; status: "passed" | "failed" | "unknown" | "skipped"; message: string }>;
  ok: boolean;
};
export type SnapshotFile = { path: string; sha256: string; size: number; mode: number };
export type Snapshot = { schemaVersion: 1; sha256: string; files: SnapshotFile[] };
