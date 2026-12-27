# js-agent-runtime

[English](README.md) | 简体中文

**通过 JavaScript 或 TypeScript 调用 Codex、Claude Code、DeepSeek Harness、OpenCode V2、Cursor Agent、Antigravity CLI 和 Pi Agent。**

这是一个 Node.js 库，用统一的 `plan → probe → run` API 执行本机 AI 编程 Agent CLI。选择 Agent 及其支持的认证方式，指定工作区和任务，即可接收结构化事件和经过校验的执行结果。

[npm](https://www.npmjs.com/package/js-agent-runtime) · [快速上手](#快速上手) · [支持的 Agent](#支持的-agent) · [平台支持](#平台支持与验证) · [API 参考](#api) · [变更记录](CHANGELOG.md)

## 为什么使用 js-agent-runtime？

当 Node.js 应用需要调用已安装的编程 Agent 时，可以使用本库，例如开发工具、后台任务执行器、文件生成流程，或用于比较不同 Agent 执行结果的测试工具。

- **七种 Agent，一套执行接口。** 统一接入执行计划、就绪检查、流式事件和最终结果，各适配器负责对应 CLI 的参数及原生输出格式。
- **明确的认证和服务路由。** 使用受支持的 API 端点或已有原生登录。运行时在执行前校验适配器的协议与认证组合。
- **执行控制和记录。** 设置超时，通过 `AbortSignal` 取消，限制输出大小，并按需保存脱敏后的计划、事件和结果。
- **不只依赖退出码判断完成。** 适配器要求原生 CLI 给出任务完成证据；缺失的用量或费用保持未知，不进行推算补全。

Node.js **20+** · **ESM** · **TypeScript 类型声明** · **零生产依赖** · **MIT**

本库负责执行已有 Agent CLI，CLI 的安装和认证需单独完成。任务编排、重试、产物验证和发布由应用负责；权限与沙箱能力取决于选用的 CLI 和平台。

## 支持的 Agent

| Agent Harness | `harness.adapter` | 认证方式 | 配置示例 |
|---|---|---|---|
| **Codex CLI** | `codex` | API Key（Responses 协议）；ChatGPT 登录 | [API](examples/codex-api.json) · [原生登录](examples/native-login.json) |
| **Claude Code** | `claude-code` | API Key（Anthropic Messages 协议）；Claude 订阅；已有用户配置 | [API](examples/claude-api.json) · [用户配置](examples/claude-config.json) |
| **DeepSeek Harness（DSH）** | `deepseek-harness` | API Key（Anthropic Messages 协议） | [API](examples/deepseek-api.json) |
| **OpenCode V2** | `opencode` | API Key（Chat Completions 协议） | [API](examples/opencode-api.json) |
| **Cursor Agent** | `cursor-agent` | Cursor API Key；macOS 原生登录；Windows 原生登录需显式启用 | [API](examples/cursor-api.json) · [原生登录](examples/cursor-login.json) |
| **Antigravity CLI** | `antigravity` | Gemini API Key；已缓存的 Google 登录 | [API](examples/antigravity-api.json) · [Google 登录](examples/antigravity-login.json) |
| **Pi Agent** | `pi` | API Key（Responses / Anthropic Messages / Chat Completions 协议）；已有 Pi 配置（`pi-config`） | [API](examples/pi-api.json) · [用户配置](examples/pi-config.json) |

需要同时选择适配器**及与其兼容的后端**。仅替换适配器名称，并不能让认证、模型 ID 或协议互换。Cursor 使用自身原生服务；不支持 OpenCode V1。Antigravity 不使用 Responses、Messages 或 Chat Completions 字段。具体要求及 CLI 版本约束见[兼容性说明](#兼容性说明)。

其他 Harness 可通过 [`registerAdapter()`](#扩展与快照) 实现受信任的适配器。

## 安装

```sh
npm install js-agent-runtime
```

请单独安装并认证所选 Agent CLI。本包是 ESM 库；将示例保存为 `.mjs`，或在项目中设置 `"type": "module"`。仓库开发环境配置见[开发与分发](#开发与分发)。

源码：[GitHub](https://github.com/imjszhang/js-agent-runtime) ·
[变更记录](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [发布指南](RELEASING.md)

## 快速上手

下面使用**已有 ChatGPT 登录的 Codex CLI**，在新建的临时工作区执行任务。此示例会发起真实模型调用，并要求 Agent 创建文件。

前提条件：Node.js 20+，PATH 中已有安装并登录的 Codex CLI，以及该账号可用的模型。示例默认使用已记录的 macOS 冒烟测试中的 `gpt-6.1-sol`；可通过 `CODEX_MODEL` 选择其他模型。在 Windows 上，可执行文件必须是原生 `.exe`，详见[平台支持](#平台支持与验证)。

保存为 `run-agent.mjs`：

```js
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, probe, run } from 'js-agent-runtime';

const workspace = await mkdtemp(join(tmpdir(), 'agent-demo-'));
const execution = plan({
  runId: randomUUID(),
  workspace,
  prompt: 'Create hello.txt containing "Hello from Codex" in this workspace.',
  target: {
    name: 'local-codex',
    harness: {
      adapter: 'codex',
      executable: 'codex', // Windows 上请使用已安装的原生可执行文件路径。
      permission: 'workspace-write',
    },
    backend: {
      auth: 'chatgpt',
      model: process.env.CODEX_MODEL ?? 'gpt-6.1-sol',
    },
  },
  timeoutMs: 120_000,
});

const readiness = await probe(execution, {
  checkExecutable: true,
  checkLogin: true,
});
if (!readiness.ok) {
  console.error(readiness.checks);
  process.exit(1);
}

const result = await run(execution);
console.log({ status: result.status, text: result.text, workspace });
if (result.status !== 'completed') {
  console.error(result.error);
  process.exitCode = 1;
}
```

```sh
node run-agent.mjs
```

生成的文件会保留在输出的工作区路径中。`completed` 表示通过了适配器的执行检查；仍需按应用要求检查和验证文件。仅通过元数据检查并不能证明远程服务可访问。

API Key、自定义端点、取消、事件回调和持久化记录见 [API 示例](#api)。使用其他 Agent 时，可从[支持列表](#支持的-agent)中的配置示例开始。

## 平台支持与验证

支持能力与真实服务验证是两回事。以下是 **0.2.2** 的已记录验证范围，不代表所有 CLI 版本、服务商、模型或权限模式都可用。

| 平台 | 已验证范围 |
|---|---|
| **macOS** | 五种适配器各通过一次真实 `workspace-write` 调用，包括文件读写和输出校验。 |
| **Linux** | Node 20 / 22 / 24 的自动化测试和安装包检查。此处尚无真实服务调用记录。 |
| **Windows** | Node 22 / 24 的自动化测试和安装包检查；一次 `claude-config` + `bypass` 的 Claude Code 真实调用。Cursor 原生启动集成使用模拟 CLI，shell 测试执行真实 Windows PowerShell。 |

**Cursor Agent 在 Windows 上的真实服务调用尚未验证。** Windows 需要原生可执行文件，而非 `.cmd` / `.bat` 启动器，进程树终止也存在限制。`bypass` 不提供文件系统隔离。选择部署配置前，请阅读 [Windows 说明](#windows)和[真实调用验证记录](#真实调用验证)。

## API

下面展示显式 API 路由、取消、事件处理和可选执行记录。请替换端点、模型和绝对路径；工作区必须已经存在，记录目录必须是尚不存在的新目录。

```js
import { plan, probe, run } from 'js-agent-runtime';

const execution = plan({
  runId: 'article-attempt-001',
  workspace: '/absolute/path/to/staged-workspace',
  prompt: 'Read instructions.md and produce the requested draft here.',
  target: {
    name: 'writer',
    harness: { adapter: 'codex', executable: 'codex', permission: 'workspace-write' },
    backend: {
      auth: 'api-key', provider: 'custom', model: 'your-model',
      protocol: 'responses', baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'CUSTOM_API_KEY',
    },
  },
  timeoutMs: 600_000,
});

// 默认为静态检查。显式执行的元数据命令不会请求模型补全。
const readiness = await probe(execution, { checkExecutable: true });
if (!readiness.ok) throw new Error('Agent is not ready');

const controller = new AbortController();
const result = await run(execution, {
  signal: controller.signal,
  runDir: '/absolute/path/to/new/runtime-record-directory',
  resolveCredential: ref => process.env[ref],
  onEvent: event => { /* 可利用 event.sequence 追加自己的事件记录 */ },
});
// result.status: completed | failed | cancelled | timed_out
```

`plan(request)` 是同步且确定性的函数。它校验类型、协议与认证组合以及路径关系，然后返回可序列化的进程计划和哈希。它不会检查文件或凭据，不会启动进程、写入文件或发起网络请求。如果计划或适配器发生变化，`run` 会拒绝执行；需要变更时应重新调用 `plan`。无效请求会抛出异常，运行期间的执行失败则返回失败结果。

除非 `checkExecutable` 和／或 `checkLogin` 为 true，否则 `probe(plan, options)` 仅做静态检查。元数据检查会执行所选 CLI 的版本或登录状态命令，并限制输出大小和执行时间。原生登录检查只报告判断结果，不返回凭据或原始身份信息。API Key 仅在执行时解析。静态或元数据检查成功，不代表服务商／模型兼容或产物质量合格。

`run(plan, options)` 启动一次非交互执行。凭据来自 `resolveCredential(ref)`，默认读取 `process.env` 中对应名称的变量；运行时从不加载 `.env`。所选 CLI 可能自行加载环境文件，见下文 DeepSeek 说明。运行环境的 `env` 覆盖必须显式提供，不允许覆盖凭据或配置类变量。继承范围仅包括少量操作系统环境变量白名单，以及 HTTP/HTTPS/ALL/NO_PROXY 的八个标准大小写代理变量。包含凭据的代理 URL 会脱敏；可通过运行选项 `env` 显式覆盖标准代理值。原生认证路径应配置在 `backend`，而不是 `env` 中。内置适配器首先在不传入 API 凭据的情况下检查 CLI 版本，再为 ChatGPT、Claude 订阅和 Cursor 登录目标确认原生登录状态。这些检查、凭据解析、任务执行及 OpenCode 会话检查共用 `timeoutMs`；检查失败不会回退到其他认证方式。`plan()` 和静态 `probe()` 始终不会启动进程。

`stateDir` 是工作区外可选的新临时目录，默认使用由运行 ID 和工作区推导出的操作系统临时路径。该目录必须尚不存在，执行结束后会被删除。崩溃可能留下临时状态；重新执行同一计划前，需要显式检查并删除旧状态。运行时不会删除预先存在的状态目录，也不会复制或清理原生认证目录。

`runDir` 是可选的新记录目录，必须尚不存在，且不能与工作区或临时状态目录重叠。目录只包含脱敏后的 `plan.json`、`events.jsonl`、`stdout.log`、`stderr.log` 和 `result.json`，并采用受限文件权限。原生 CLI 的内部日志保留在临时状态中，随后删除。已知凭据值、编码形式和常见敏感字段会在回调或持久化之前脱敏。调用方仍应只在提示词中提供任务需要的数据。凭据解析器抛出的异常会被替换成通用诊断信息。

事件包含 `schemaVersion`、`runId`、`sequence`、`time`、`type` 和 `data`。事件类型包括 `started`、`message`、`tool`、`usage`、`raw`、`diagnostic` 以及最终状态。观察者回调按顺序调用，回调失败会终止本次执行；收尾等待也有时间上限。未知的原生事件类型仍会作为脱敏后的原始事件提供。JSON 格式错误、任务失败的终结事件、非零退出码或缺失终结完成事件，都会使执行失败。仅退出码为零不代表成功。Claude 的部分消息以 message/tool 事件流式提供；子 Agent 的结果不能完成或替换主任务响应，主任务终结结果之后若继续产生主任务输出，也会判为失败。已经观察到输出时，原生零 token 占位值不会被当作完整用量。

超时或取消会终止 POSIX 进程组，等待短暂宽限期后强制结束剩余后代进程。主动脱离进程组的子进程无法由此机制约束。父进程退出处理器也会终止活动进程组。本库不会自动重试、回退服务商、提升权限、恢复原生会话或发布产物。

### 显式 MCP 服务

Codex、Claude Code、DeepSeek Harness、Cursor Agent 和 [Antigravity ACP](#通过-acp-显式挂载工具) 支持为每次运行显式提供 HTTP MCP 服务清单。其他适配器拒绝非空清单。省略或传入 `[]` 保持既有隔离，不会读取全局或项目 MCP 注册文件。

```js
const execution = plan({
  ...request,
  mcpServers: [{
    name: 'comfy-hub',
    url: 'http://hub.lan:8899/mcp/comfyui',
    bearerTokenRef: 'PROJECT_HUB_TOKEN',
    enabledTools: ['server_info', 'list_assets'],
  }],
});
const result = await run(execution, { resolveCredential: ref => credentials[ref] });
```

`bearerTokenRef` 与模型凭据使用同一调用方解析器。`plan()`、`probe()` 不解析凭据，也不连接 MCP；计划仅记录 `mcpCredentials: [{ref, envVar}]`。`run()` 才解析 token、加入脱敏器，通常通过 `JS_AGENT_RUNTIME_MCP_TOKEN_<index>` 交给原生 CLI。Antigravity ACP 与 Codex 严格交互模式将令牌留在宿主侧。命令参数和生成的配置文件只含环境变量引用，不含 token；调用方仍需把凭据源放在模型无法读取的位置。每个显式 MCP 端点的主机名会加入本次子进程的 `NO_PROXY` 和 `no_proxy`，保留已有排除项，不改变全局代理设置。

`enabledTools` 是上游原始工具名称的精确清单；省略表示该显式服务的全部工具，`[]` 表示不启用任何工具。文件权限不会推断 MCP 权限，只读应用必须提供只读工具清单。URL 禁止内嵌凭据、查询参数和片段。Codex 使用原生 Streamable HTTP 与 `enabled_tools`；Claude、DSH 和 Cursor 通过各自原生 MCP 客户端启动本库的 stdio 权限桥，再连接唯一配置的 HTTP 端点。桥同时过滤工具发现和拒绝未允许／不存在的调用，支持 JSON/SSE、会话清理与取消；首版不支持资源、提示模板或服务端主动调用客户端。原生 CLI 可能规范化服务名称中的标点。

Claude 保留严格 MCP 配置和既有文件权限，只在显式启用 MCP 时移除 `--safe-mode`。已审查 CLI 的子进程 scrub 开关也会屏蔽显式 MCP，因此启用 MCP 时将其设为 `0`，改由 POSIX Bash 包装程序移除模型／MCP token 和其他凭据类变量；Windows 暂无等价隔离，规划时拒绝 Claude MCP。DSH 原生子进程环境清理会移除 shell 的凭据类变量，MCP 配置只向桥显式传入对应 token。这些措施防止常规 shell 环境继承；bypass 不构成抵御同用户任意进程检查的操作系统边界。Claude 和 DSH 原生工具超时为 400 秒、桥 HTTP 超时为 390 秒，仍受本次运行总期限约束。临时配置随运行状态清理。运行库检测到自身 DSH MCP 条目的未激活诊断后会终止并判定失败；仅 CLI 元数据探测通过不等于 MCP 已连接。

Cursor 适配器 v6 支持在 `read-only` 和 `workspace-write` 下显式挂载 MCP。参见 [Cursor MCP 示例](examples/cursor-mcp.json)。请提供根目录不含 `.cursor` 的独立工作区。运行时在本次临时目录的 `.cursor/mcp.json` 注册 stdio 桥，启用原生工具发现与调用，按指定服务和工具授权，不使用 `--approve-mcps`。原生调用时限由 CLI 控制。由于 `bypass` 移除了 shell 凭据隔离，显式 MCP 不支持该模式。

Cursor 通过 Node 的 `os.homedir()` 查找 MCP 注册文件，仅设置 `CURSOR_CONFIG_DIR` 不足以隔离。原生登录保留真实 HOME 时，运行时只在任务进程内预加载脚本，让该查询指向临时目录。认证继续使用原 HOME，安装文件与用户配置保持不变。Cursor 仍可能加载账号或团队插件。实测时检查完成的 `tool` 事件及上游返回值，不能只看 CLI 退出码。避免持久化工具返回的临时权限凭据。

### 严格的本机工具会话

用 `runToolSession` 为固定模型启动一个临时鉴权 HTTP 端点。可直接运行[离线库存示例](examples/inventory/README.md)，先执行 `npm run build`，再执行 `node examples/inventory/offline.mjs`。示例模拟原生事件，实际发起本机 HTTP 请求，无需账号或 CLI。

```js
import { runToolSession } from 'js-agent-runtime';

const { sessionId, names } = await runToolSession(
  { runId, workspace, target, prompt, timeoutMs },
  { serverName: 'inventory', tools, handle, signal, onReceipt, onExpired }
);
```

应用提供空工作区、只读权限、原生登录、固定模型和工具目录。每个工具声明名称及对象输入结构。Runtime 负责唯一的本机端点、精确工具名单、临时令牌、运行和计划身份、原生完成校验、取消及清理。应用在 `handle(name, args, sessionId, signal)` 内检查业务参数和权限，返回 JSON 值并核实业务效果。可选第三个参数仅用于注入可信执行器，拥有与 `run` 相同的凭据解析权限。

- `onReceipt` 在执行前收到 `admitted`，回复前收到 `returned`，原生完成匹配后收到 `link`。`onExpired` 独立接收 `{ phase: 'expired', nativeIdHash, returnedMs, ms, traceN }`，无需订阅诊断。持久化必须同步完成。抛错或返回 Promise 等待处理对象会停止会话。
- 本机返回后最多允许下一条已声明的请求等待，核实前一条原生完成后才能执行。`completionTimeoutMs` 默认 15000，范围 1 至 120000 毫秒。从本机返回时刻起算，重放不延时。冲突、到期或取消会关闭入口并等待已准入的回调结束。Runtime 不重试或回滚业务动作。
- `validToolDetail` 与 `validToolTrace` 校验 v1 诊断类别、摘要和相对时间。错误仅附最近 24 条，完整轨迹用第二参数 `true` 并从 1 开始。诊断不能授权重放或恢复，敏感请求勿记录原始事件。
- 严格会话失败时，可选的 `ToolSessionError.toolFailure.firstCall` 单独记录第一个业务调用的进度，不受最近 24 条轨迹的限制。取值包括 `unobserved`（未接收有效开始事件）、`announced`、`rpc`（含未通过匹配的请求）、`admitted`、`returned`、`linked`、`recovered`（取回已获独立确认）。首次确认后仍可能发生后续错误。核验须保留原回执和投递记录。

需要自定义接入时，可单独用 `openToolEndpoint` 处理传输，也可用 `createToolSession(plan, options)` 对接自有服务。端点仅绑定 IPv4 回环地址，串行处理调用，请求体上限默认 1 MiB。可设置 `maxBodyBytes` 和 `integersOnly`。底层会话要求计划显式声明 `strictTools: true` 和一个本机服务。将 `session.event` 和 `session.signal` 传给 `run`，在请求头鉴权后、读取正文前获取 `session.capture()`，验证协议后调用 `session.invoke(ticket, name, args, rpcId, handle)`，将结果原样序列化为一个文本块。已鉴权的操作违规时调用 `session.reject()`，结束时校验 `session.finish(result)` 并始终关闭两个资源。兼容 v1 精简事件。设置 `requireRunIdentity: true` 可与高层接口一样强制核对运行编号、结果计划摘要和原生结束事件。

#### 检查工具会话的中断原因

`runToolSession` 失败后，可用 `toolSessionTermination(error)` 读取运行时确认的冻结记录 `ToolTermination`，也可从对应的 `ToolSessionError.termination` 查看。函数会核对实际失败事件、子进程结果和会话。证据不足或复制了错误或结果对象时返回 `undefined`。存储后可用 `validToolTermination(value)` 检查 JSON 的 v1 字段和取值，结构正确不能证明来源。

- `source` 和 `cause` 区分输出超限、进程退出、信号、协议、传输、服务端及运行时故障。缺少依据时保留未知，模型和标准错误流中的文字不能证明原因。
- `stdoutBytes` 和 `stderrBytes` 统计从主进程实际收到的原始字节，包含已收到但丢弃的超限部分，排除登录检查和独立通道的 MCP 流量。两项之和严格大于 `limitBytes` 才可能判为 `output_limit`。`exit` 和可空的 `exitCode` 单独记录真实退出情况。
- `initialized` 和 `terminal` 表示已核实的原生初始化与结束事件。`outstanding` 统计已观察到但尚未确认或独立取回的调用，含待确认的通知和仍在等许可的 ACP 声明。关闭端点后，`cleanup` 反映子进程关闭和运行时清理情况。仅到达强制关闭期限仍视为未确认。

记录不含工具参数或日志原文，不能证明业务操作是否生效，也不授予重试权限。请独立保留回执并核对业务状态。

#### 可选的原会话结果取回

启用取回时优先使用 `runToolSession`。自建传输时，必须把同一活跃会话的 `signal` 和未经包装的 `event` 原样传给 `run` 的 `signal` 和 `onEvent`，与对应计划一起仅使用一次。未绑定、不匹配或重复使用时在启动前拒绝。受信端点必须将每个调用交给该会话的 `invoke`。

先检查 `strictToolCapabilities(target).recovery`。在本次工具名单明确提供一个独立的空参数工具，专供取回上次结果。Runtime 拦截该工具，调用不会进入业务 `handle`。`runToolSession` 要求取回工具使用简单的空对象定义，不能声明业务参数或组合条件。每次取回都要核对实参为 `{}`。

```js
const read = {
  name: 'retrieve', description: 'Read the previous result once if delivery was uncertain.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }
};
const result = await runToolSession(
  { runId, workspace, target, prompt, timeoutMs, toolRecovery: { readTool: read.name } },
  { serverName: 'inventory', tools: [...tools, read], handle, signal, onReceipt, onDelivery }
);
```

启用后，整段等待受 `timeoutMs` 限制，不再传 `completionTimeoutMs`。可用同步的 `remainingMs()` 在每次业务返回后提供非负整数毫秒数，按授权有效期和收尾所需时间缩短等待。权限变化时用 `signal` 及时撤销。重放、重连、取回均不会延时。应用仍要在执行前核实权限和现场。

内存仅保留最近一次业务返回的 JSON，下一次业务准入或关闭会话时释放。每个结果只允许用新编号取回一次。普通后继可以排队，确认前不执行。队列已占用时，额外请求会失败。取回须由 Agent 主动发起，无请求时等待仍有上限。不能跨进程取回或自动重做业务动作。

`onDelivery` 与 `onReceipt` 均须同步持久化。前者记录等待起点和截止时间 `waiting`、绑定原调用的取回 `retrieved`、独立核验的完成 `retrieval_confirmed`。其中 `recovered: true` 表示此时原完成仍缺失。之后到达的原完成单独核验为 `late_completion`，不补造 `link`。未确认关闭时记录 `unconfirmed` 及原因。结果中的 `names` 仅统计业务调用，另列 `reads` 和 `recovered`。回执不保存明文结果、原始编号和凭据。连接中断、证据冲突、非法取回及落盘失败均停止会话。

#### 在等待期间提示模型取回结果

串行客户端可以设置 `toolRecovery: { readTool: read.name, onPending: "request_read" }`。默认仍允许一条后续请求排队。启用后，下一条合法的普通 RPC 到达时，如果上一份结果仍未确认，Runtime 直接返回含 `status: "not_executed"`、`reason: "previous_result_unconfirmed"`、`readTool` 和提示文字的 JSON。该请求永远不进入 `handle`。指示模型用空参数 `{}` 调用指定工具一次，按取回的原结果重新决策。程序不会重发任何业务操作。

请独立保存 `not_executed` 和 `notice_confirmed` 两条交付回执。它们绑定未执行的请求、提示原文的摘要和上一份结果的身份，仅计入 `notices`，无业务准入和原生关联。原始完成或单独核实的取回才能确认原结果，继续前还要核实提示自身的原生完成。提示和迟到的完成均不延长原期限。恢复证据冲突、重复尝试或缺失都停止会话。

#### 同时取回业务结果和未执行提示

能识别 `RecoveredResult<T>` 的宿主可启用 `toolRecovery: { readTool: read.name, onPending: "recover_notice" }`。普通调用和提示已确认后的取回保持原样。若专用取回开始时提示仍缺确认，同一次取回会同时说明上次业务结果与后继未执行的事实。例如，查到库存后更新请求被拒绝，模型会收到

```json
{"status":"recovered_result","skipped":{"tool":"update","status":"not_executed","reason":"previous_result_unconfirmed"},"previous":{"count":42}}
```

请让模型按 `previous` 重新判断，`skipped` 所指的操作从未执行。禁止自动重放、再次取回。控制回复由会话按调用身份判定，形似控制回复的业务数据不能授权。

提示回执用 `recoveryHash` 预先记录联合回复摘要。联合取回的 `retrieved` 和 `retrieval_confirmed` 额外绑定提示身份 `noticeIdHash` 和原结果摘要 `originalOutputHash`。只有逐字匹配的原生完成才能补足交付证据。`recovered` 与 `noticeRecovered` 分别计数，期间直接收到的确认不重复统计。保留原始缺口，迟到提示单独核实为 `late_notice`，冲突则停止。汇总分列 `notices`、`recoveredNotices` 和 `lateNotices`。

提示未确认时禁止新业务操作。只允许同会话、原期限内一次独立编号的空参数取回，不调用业务函数。取回缺确认、会话退出、并发请求或撤权仍停止。`blocked_read` 和 `blocked_operation` 只用于诊断被拦截的请求类别，不含参数，也不证明交付。

严格端点区分客户端取消（`rpc_cancelled`）、桥关闭和超时、连接丢失（`rpc_disconnected`）、并发（`rpc_concurrent`）、重复编号、已认证的无效请求和处理失败。内置 stdio 桥仅向支持该机制的本机端点发送规定的原因值。单凭断连无法推断触发原因或业务执行结果。

#### 适配器支持范围

`strictToolCapabilities(target)` 只判断静态能力，平台、程序和登录由 `plan`、`probe` 另行检查。CLI 权限不能替代系统隔离。

| 内置适配器 | 显式 MCP | 严格 v1 及待补证据 |
| --- | --- | --- |
| Cursor Agent | 支持 | macOS 和 Windows 原生登录，Windows 需显式允许使用当前用户主目录。模型别名由适配器校验。 |
| Claude Code | 支持 | 订阅登录，仅离线样本验证。默认登录隔离要求 macOS，Linux 需单独指定 `claudeConfigDir`，Windows 无此 MCP 路径。 |
| Codex | 支持 | ChatGPT 原生登录、固定模型。严格 v1 限定 CLI `0.179.0-alpha.5.1` 的隔离 App Server 协议。macOS 上使用原生 CLI 离线验证，登录和模型服务由测试模拟。 |
| DeepSeek Harness | 支持 | 未开放。无头 API 密钥路径缺少原生登录证明，默认内置工具和事件截断也不满足严格契约。 |
| Antigravity CLI | 支持 | 严格 v1 限 POSIX、Google 登录、agy 1.6.4 与 gemini-helium-medium。 |
| OpenCode V2、Pi | 未支持 | 当前 Runtime 没有显式 MCP 路径。 |

扩展须声明 `adapter.mcp`，宿主还需显式授予 `registerAdapter(adapter, { trustedMcp: true })`。严格模式另需 `mcp.strict` 的契约版本 1、原生登录方式、经核准的命令和解码器。放行前必须核实工作区、模型、会话、工具来源、参数及精确返回，排除内置工具并验证冲突样本。包内 JSON Schema 描述内置适配器，扩展注册属于进程内可信代码操作。

#### Codex 与 DeepSeek 验证范围

Codex 目标示例为 `{ name: 'local', harness: { adapter: 'codex', executable: 'codex', permission: 'read-only' }, backend: { auth: 'chatgpt', model: 'gpt-5.4' } }`。普通调用沿用 `exec --json`。严格模式先核验 CLI 版本和登录，再通过 `account/read` 确认账户类型。开始前核对固定模型、提供方、工作区、空历史、只读沙箱和 `isolatedDynamicTools` 标志。每次只允许一个全新的临时线程和一个根回合。版本不符、模型改道、请求审批或出现其他工具都会停止。调用方需信任本机 CLI 及登录目录。

宿主将指定工具注册为动态函数，自己保管令牌并直连本机端点。原生开始事件与调用请求的标识和参数一致才可派发，随后逐字节核对单段成功回显与本地返回。观察者只收到校验过的必要字段，原始 App Server 标准输出和错误流不写入日志。回显能证明 CLI 收到了结果，业务方仍须核实写入效果。

可从源码目录运行以下离线检查。测试使用临时目录和本机模拟服务。

```sh
JS_AGENT_RUNTIME_CODEX_EXECUTABLE=/absolute/path/to/codex npm run test:codex-tools-native
JS_AGENT_RUNTIME_DSH_EXECUTABLE=/absolute/path/to/dsh npm run test:deepseek-tools-native
```

Codex 测试模拟登录和 Responses 服务，检查实际工具清单，并将最大 96 KiB 的本地返回与下一次模型请求对照。DSH `0.3.0-rc.2` 的无头配置关闭原生账户组件。标准 JSON 在 8,192 字符处截短长字符串，大参数可能整体缺失。默认转存还会改写发给模型的文本。**仅测试配置**关闭了内置工具及转存，并在截断前采集原生事件摘要。开放严格模式仍须具备可验证的原生登录、强制工具隔离，并由可信适配器按顺序核对完整参数、返回、模型和会话。


### Windows

`run()` 和带元数据检查的 `probe()` 也支持原生 Windows。Windows 的控制台子进程没有进程组，因此进程约束弱于 POSIX：

- 没有优雅终止阶段。超时、取消、输出超限或父进程退出时，会通过 `taskkill /T /F` 立即结束整个进程树；由于 Windows 很快会复用进程 ID，只在根进程仍运行时执行。这里的进程树依据 Windows 记录的父子关系，不是操作系统强制维护的进程组。
- 根进程退出后仍存活的后代进程不会被终止，也无法被约束。根进程正常退出后，管道会在宽限期结束时关闭；Agent 工具启动的后台进程可能继续运行。
- `harness.executable`（以及扩展适配器计划中的可执行文件）必须是原生可执行文件。规划阶段拒绝 `.cmd` 和 `.bat` 启动器，因为 Windows 必须通过 `cmd.exe` 启动它们，而运行时不会使用 shell。npm 安装的 CLI 通常使用 `.cmd` 垫片，请将目标指向垫片实际启动的原生 `.exe`。
- 路径重叠检查与 Windows 一致，不区分大小写。Windows 上的 Node 不会收到 `SIGTERM`；`exit` 和 `SIGINT` 处理器仍会结束活动进程树。
- Claude Code 的 shell 沙箱在原生 Windows 上不可用，因此使用 `workspace-write` 的 `claude-code` 目标要求沙箱并设置 `failIfUnavailable`，预期会拒绝执行。需要 shell 的任务可通过 `api-key` 或 `claude-config` 显式使用 `bypass`，但不提供文件系统隔离。Claude 默认订阅隔离仍仅支持 macOS。Codex、DeepSeek Harness 和 OpenCode 的沙箱尚未在 Windows 验证。Cursor Agent 可在 `harness.executable` 指向版本目录的 `node.exe` 时运行，不接受 `agent.cmd` 垫片。其 shell 边界是在 PATH 前端放置一个小型 `powershell.exe`，清理凭据类变量，将工具的主目录／应用数据目录重设为临时状态，并禁用配置文件后运行 Windows PowerShell。通过绝对路径启动的 shell 无法被该机制拦截。

## 兼容性说明

[Agent 概览](#支持的-agent)列出了支持的认证方式和示例。以下说明协议、权限和版本要求。

API 后端字段包括 `auth`、`provider`、`model`、`protocol`、`baseURL` 和 `apiKeyEnv`；`reasoningEffort` 支持 Codex 的现有取值、Claude Code API 的 `low`、`high`、`max`（通过 `--effort` 传入），以及 Pi 的 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`（映射为 `--thinking`，其中 `none` → `off`）。Claude 原生模式、DeepSeek、OpenCode 和 Cursor 均不支持该字段。Antigravity 使用自己的后端，接受 `low`、`medium`、`high`、`xhigh` 或 `max`。原生后端不能包含 API 服务商字段。Claude 原生默认认证命名空间保留真实用户 HOME；显式设置 `claudeConfigDir` 会选择该 CLI 命名空间，包括对应 Keychain 行为。凭据由原生 CLI 管理。运行库不解析原生登录文件，Antigravity ACP 使用下文所述的私有副本。认证目录环境变量不会隐式继承，需通过对应后端字段显式提供。Claude 订阅执行要求 CLI 2.1.296 或更新版本，且登录元数据匹配 `claude.ai`／第一方服务。默认命名空间使用受保护的 macOS shell 包装程序，阻止通过绝对路径读取用户启动文件；其他平台需要显式指定 `claudeConfigDir`。Claude 订阅和 ChatGPT 的费用保持为 `null`；原生 token 价格估算不等于订阅账单。

`claude-config` 会有意允许 Claude Code 加载已有的**用户设置**，包括认证和端点配置。默认使用 `--setting-sources user`，保留真实 HOME（自定义 `claudeConfigDir` 时同样如此），且不覆盖 API 凭据或端点。它不会检查、复制、计算哈希或序列化用户设置。`model: 'configured'` 是此认证模式的保留值：省略 `--model`，让 CLI 使用已配置／默认模型；也可以显式指定模型字符串。执行结果中的 `responseModel` 记录原生 init/response 事件报告的模型，规划阶段无法确定。用户设置仍是由 CLI 管理的实时输入，不会被计划哈希冻结。

```js
const localTarget = {
  name: 'local-claude',
  harness: { adapter: 'claude-code', executable: 'claude', permission: 'bypass' },
  backend: { auth: 'claude-config', model: 'configured' },
};
```

对于 `claude-code`，`permission: 'bypass'` 是显式启用项，支持 `api-key` 和 `claude-config`，订阅目标仍会拒绝。它映射为 `--permission-mode bypassPermissions`，关闭 shell 沙箱，不提供文件系统隔离；工作区不会限制 CLI 的读写范围。固定工具集合、禁用 hooks、不持久化会话以及严格 MCP 配置（未显式提供时为空）仍生效。配置模式和 API bypass 模式省略 `--safe-mode`／`--restricted`，API 认证仍保留 `--bare`。在已审查的 Claude Code 版本中，`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` 会将 bypass 重置为默认模式，因此显式 bypass 使用 `0`，放弃该子进程环境清理。运行时不会自动选择 bypass。DeepSeek 和 Cursor 的显式 bypass 映射见下文。

对于 `claude-config`，`probe(plan, {checkLogin:true})` 会询问 CLI 的认证状态，接受 `loggedIn=true` 的判断，不要求 OAuth／服务商标签。结果不会暴露原始身份信息，也不表明端点一定是 Anthropic、凭据可用于远程服务或所选模型兼容；这些都需要真实执行验证。Claude 适配器版本 3 增加 API effort／部分消息支持、显式 API bypass 和订阅 shell 包装程序。Codex 适配器版本 3 增加凭据存储选择和订阅代理隔离。执行旧计划前应重新生成计划。

Codex 原生登录使用固定指向 `https://chatgpt.com/backend-api/codex` 的内部 Responses 服务商，并设置 `requires_openai_auth=true`。它不会覆盖 `openai_base_url` 或提供 API Key，探测与执行共用该路由定义。Codex 适配器版本 2 修复了原生登录执行原先被路由到 API 端点的问题；旧执行计划必须重新生成，既有失败记录保持不变。

自定义端点必须实现适配器实际使用且支持工具调用的协议。Chat Completions 端点不会自动成为 Responses 或 Messages 端点。JSON Schema 可通过 `js-agent-runtime/schema` 获取；实际校验以运行时为准，包括扩展适配器和跨路径约束。

适配器使用 CLI 提供的沙箱／权限控制，本包不实现操作系统容器。只读配置会在适用时移除写入／shell 工具；工作区写入配置保留原生沙箱，并拒绝交互式提权。Codex 禁止向祖先目录推断项目根目录，并将 Git 向上查找的边界设为指定工作区。Claude 的非 bypass API／订阅配置使用 restricted 模式，将文件工具限制在工作目录内；所配置的 shell 沙箱不可用时会拒绝执行。Claude 显式配置／bypass 的例外见上文。

默认禁用项目／用户自定义、自动技能发现和无关集成。显式 `claude-config` 会加载用户设置，但任务期间仍禁用 hooks，MCP 仅允许显式提供的服务。生产环境调用方必须将获准使用的指令及技能材料放入明确的提示词／工作区。本包不会解释某个项目专有的技能目录，也不会启用任意 MCP 服务。Cursor 的原生上下文及远程扩展限制见下文。

CLI 元数据已针对 Codex `0.163.0-alpha.10.2` 和 Claude Code `2.1.296` 检查。命令行参数与原生事件格式对版本敏感；更换 CLI 版本后，应运行探测和受控冒烟测试。测试套件使用模拟 CLI，通过模拟测试并不代表真实服务连接成功或内容已完成。另有一次不调用模型的 Codex 沙箱检查，验证了嵌套临时工作区可以写入自身，但无法写入祖先仓库。

2026-10-19，一次宿主真实集成运行使用 Codex 适配器版本 2、Codex CLI `0.163.0-alpha.10.2`、`gpt-6.1-sol` 和 ChatGPT 原生登录，成功完成执行（退出码 0，用时 206,131 毫秒），生成六个文本文件，随后由宿主生成预览。这只验证了该次原生登录文件生成任务，不代表其他服务商或模型已验证。内容审查和任务验收仍由宿主应用负责。

## 扩展与快照

`registerAdapter({ id, version, validate, plan, createParser, probeArgs?, mcp? })` 注册一个受信任的进程内适配器，并返回注销函数。内置适配器不能被覆盖。扩展自行校验其后端；进程计划仍必须保留请求中的工作区／提示词，生成文件也必须位于临时状态目录内。适配器代码是受信任的可执行代码，不能把用户提供的 JSON 当作适配器。执行期间，`createParser(request?)` 会收到工作目录已经解析的请求，现有零参数解析器仍兼容。自定义适配器不继承内置的版本／登录检查。导出的 `runProcess` 可用于简单的旧系统桥接，不包含业务专有的持久化或评分逻辑。

`snapshotDirectory(root, { exclude?, maxFiles?, maxBytes? })` 返回确定性的文件／哈希／大小／权限清单。它拒绝符号链接和特殊文件，并跳过 `.git`、`node_modules` 和 `.env*`。这是通用的本地文件清单，不是产物验收。`sha256`、`hashObject` 和 `stableStringify` 可用于生成冻结输入清单。

## Agent 专项配置

### Claude Code 原生项目上下文

结合 `auth: 'claude-config'` 设置 `harness.contextMode: 'project'`，并将真实项目根目录作为 `RunRequest.workspace` 传入。默认模式（`snapshot` 或省略）保留原有的受限技能发现行为。项目模式启用原生 `Skill` 工具，移除 `--disable-slash-commands`，并使用 `--setting-sources user,project,local`。Claude 从指定工作目录发现 `.claude/skills` 及其原生指令，按需读取其他项目文件，并不会把整个仓库直接放入提示词。原生内置／用户插件技能也可能可用；该选项并不是只允许项目技能的白名单。

权限选择独立生效：`bypass` 仍映射为 `bypassPermissions`，不提供文件系统隔离。Hooks 保持禁用，MCP 保持严格模式且未显式提供时为空，会话不持久化。原生技能文件以及用户／项目设置仍是实时输入，不会被计划哈希冻结。调用方必须记录来源并控制输出位置。仅项目模式允许在工作区的严格子目录中创建新的 `runDir`；仍禁止与工作区同路径、位于其祖先路径或与状态目录重叠。Agent 可以访问项目内的日志，因此它们是审计记录，不是防篡改证据。

生产宿主可以在最终交付目录外保留冻结的输入快照和暂存区，同时将项目根目录用作 cwd。本公共包不实现项目专有的暂存、审查或发布流程。

### DeepSeek Harness

使用适配器 `deepseek-harness`、已安装的 `dsh` 可执行文件（或其绝对路径），并显式指定 API 后端和模型，见[示例](examples/deepseek-api.json)。集成基于 js-llmlab 的原生适配器，已针对 DSH `0.2.0-rc.2` 验证，并在 macOS（Node 24）上通过回环模拟服务核对了 `0.2.2-rc.5` 与 `0.3.0-rc.2` 的 headless 契约（DSH `0.3.0-rc.2` 声明的 `engines.node` 为 `^24.22.3 || >=26.13.1`）。DeepSeek Harness 适配器版本现为 3（替代 0.3/0.4 的 v1 及 0.2.3/0.2.4 维护版本的 v2），执行旧计划前请重新生成。本库不会自动安装或升级 CLI。端点、服务商名称、模型和凭据引用彼此独立；DSH 内部的 `deepseek-official` 注册名称不会限制目标中的服务商名称。请设置 Messages **根地址**，例如 `https://api.deepseek.com/anthropic`，DSH 会追加 `/v1/messages`。其他服务必须接受 DSH 的工具调用和 DeepSeek 请求扩展；仅通用 Messages 兼容并不足以保证可用。不支持原生账号登录、`model: configured` 或 `reasoningEffort`。

适配器执行 `dsh --profile headless --patch <temporary-config> --json -`，通过 stdin 传入提示词。隔离的 HOME/DSH_HOME 和显式 profile 只加载随 CLI 提供的 base/headless bundle；禁用账号认证、其他模型路由、遥测、插件安装、网页提供方与工具、任务委派、原生目标续跑、共享团队协作、外部 CLI 账号注册以及上游技能下载。Key 仅在运行时解析到 `JS_AGENT_RUNTIME_API_KEY`，不会写入配置文件。DSH 自身可能加载 cwd 中的 `.env`，继承的变量优先；其引导变量不允许在该文件中设置，适配器也固定了端点、模型和凭据变量。运行时不会读取、复制或校验这些文件。如不希望加载项目环境，应使用独立的暂存工作区。

使用 `contextMode: project` 时，将真实项目根目录作为 `workspace`。DSH 加载该根目录及适用子目录中的 `AGENTS.md`／`CLAUDE.md` 和本地覆盖配置；空的 `projectRootMarkers` 列表阻止其向上遍历到父项目。`.agents/skills` 是唯一的原生技能根目录，个人／默认技能根目录被禁用。在默认 `snapshot` 模式下，自动项目指令被禁用，但暂存的 `.agents/skills` 仍可使用。调用方仍需提供选定的规则和任务输入。实时项目文件按需读取，不会被计划哈希冻结。

`read-only` 拒绝文件系统修改并移除 shell 工具。`workspace-write` 使用 DSH 的原生文件系统和 shell 沙箱，允许写入工作区及平台临时目录。`bypass` 显式映射为 `danger-full-access`，不提供文件系统隔离。所有模式均将审批设置为 `never`，不会回退到 bypass。Shell 沙箱可用性依赖平台，失败不会被自动绕过。这些写入权限不限制读取和网络访问。DSH 管理的 shell 默认有 4000 毫秒终止宽限期，可通过 `terminationGraceMs` 覆盖。

成功执行必须具备会话 ID、已完成的 `turn_end`、最终回答和零退出码，且不能有格式错误、重复或终结后追加的终结事件。用量按唯一步骤累加一次，包括缓存读写；不完整用量保持未知。原生输出不报告费用和实际响应模型身份，因此对应字段保持 `null`。

`npm run test:deepseek-native` 使用真实安装的 CLI、模拟 Key 和临时文件，连接本机回环地址上的模拟 Messages 服务，不调用付费服务商。通过 `JS_AGENT_RUNTIME_DSH_EXECUTABLE` 可指定可执行文件。该可选检查独立于可移植测试，不能证明真实服务商／模型可用。

### OpenCode V2

使用 `adapter: 'opencode'`、已安装的 `opencode` 可执行文件，以及 `protocol: 'chat-completions'` 的 API 后端，见[示例](examples/opencode-api.json)。适配器沿用 js-llmlab 对 `@opencode/cli` V2 的集成，已审查版本为 2.0.32，版本检查会拒绝 V1。它运行 `run --standalone --format json` 并启动私有的临时原生服务。HOME、XDG 目录和配置均与宿主隔离，禁用项目配置和自动模型拉取；受信任的本地 shell hook 通过将变量设为 `undefined` 标记来移除继承的凭据。工具权限不等同于操作系统沙箱。仅支持 `read-only` 和 `workspace-write`。

报告成功前，运行时会在相同的隔离状态中执行不带凭据的 `session export --standalone`，核对会话、服务商／模型、工作区、完整提示词、助手消息及原生任务成功终结结果。这可弥补 V2 因竞态而缺失最终流式事件的情况，但不能挽救格式错误的输出、原生错误或无效会话。导出过程共用任务截止时间和输出上限。用量来自导出的累计 token：输入包括缓存读写，输出包括推理。统计不完整或涉及委派时，用量保持未知；`cost` 和 `responseModel` 为 `null`。

### Cursor Agent

使用 `adapter: 'cursor-agent'`、独立安装的 `cursor-agent` 或 `agent` CLI，以及 `{auth: 'cursor-login', model}` 或 `{auth: 'cursor-api-key', model, apiKeyEnv?}`。Cursor 使用自身原生服务，因此拒绝 provider/protocol/baseURL 字段；默认 Key 引用是 `CURSOR_API_KEY`。参见 [API 示例](examples/cursor-api.json)和[原生登录示例](examples/cursor-login.json)。原生登录支持 macOS Keychain（默认保留当前用户 `HOME`，使 `~/Library/Keychains/login.keychain-db` 开箱可用）；在 Windows 上，设置 `useCurrentUserHomeForLogin: true` 后可使用用户配置目录中的凭据文件。API Key 使用隔离的内存凭据存储。本库不执行登录／登出，也不复制凭据。在 Windows 上，`harness.executable` 必须指向版本目录的 `node.exe`，由适配器传入同目录的 `index.js`，不能指向 `agent.cmd`。

已审查的构建为 `2026.07.23-e383d2b`、`2026.10.22-27dcf5f`、`2026.12.04-3564be9`、`2026.12.14-b001b4d`、`2026.12.15-99da7c2` 和 `2026.12.23-045d656`。Cursor 适配器版本现为 8（保留 v6 的显式 MCP 支持），旧计划需要重新生成。版本探测使用原始 CLI、隔离 HOME，且不传 Key 或预加载程序。登录状态确认的是凭据存在，不是订阅使用权限。所有执行都会拒绝工作区根目录中存在 `.cursor` 条目的情况。成功结果要求初始化会话、工作区／认证来源匹配，存在一个成功终结结果，并正常退出。原生用量可能含有生成的零占位值或遗漏重试，init 模型只是显示标签，因此汇总的 `usage`、`cost` 和 `responseModel` 保持 `null`。

标准权限使用明确工具集合并启用原生沙箱。只读权限默认使用 Ask 模式。授权 MCP 工具时使用 Agent 模式执行已授权的 MCP 操作，本地工作区仍然只读，Shell 与编辑工具仍然禁用。POSIX 上受信任的 bash/zsh 包装程序跳过启动文件，移除工具凭据，同时保留标准代理变量。Windows 上将 `powershell.exe` 和 `pwsh.exe` 垫片置于 PATH 前端，清理凭据类变量，将 `HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`HOMEDRIVE` 和 `HOMEPATH` 重设为临时状态，并通过 `-NoProfile` 运行 Windows PowerShell。父级 Cursor 登录进程保留显式选择的用户目录。传入 PowerShell 的参数会保留反斜杠、引号和 Unicode。Node 无法在不借助 shell 的情况下启动 `.cmd` 垫片，因此这里使用原生可执行文件，但仍无法拦截 CLI 通过绝对路径启动的 shell。`permission: 'bypass'` 显式使用 `--force` 并禁用沙箱，保留原生 shell/PATH，不提供文件系统隔离。未显式配置服务时，保留默认拒绝 MCP 的规则。原生账号／团队插件、hooks、托管技能和祖先上下文仍可能被加载。文件读取工具并未统一受 shell 沙箱约束，因此不保证读取仅限工作区。

Cursor 专用的可选 harness 字段：

- `useHttp1ForAgent: true` 选择原生 HTTP/1.1 传输设置。
- `useCurrentUserHomeForLogin` 控制原生登录进程是否保留当前用户的 `HOME`／`USERPROFILE`。在 macOS 上，`cursor-login` 默认按 `true` 处理以开箱访问钥匙串（可显式设为 `false` 以隔离 `HOME`）；在 Windows 上，`cursor-login` 仍要求显式设置 `useCurrentUserHomeForLogin: true`。即使保留真实 `HOME`，`cli-config.json`（通过 `CURSOR_CONFIG_DIR`）、数据／缓存和标准工具 shell 仍保持隔离。由于 Cursor CLI 从 `HOME/.cursor/sandbox.json` 读取用户级沙箱配置，保留真实 `HOME` 时不会加载临时 `stateDir/.cursor/sandbox.json`，而会使用宿主 `~/.cursor/sandbox.json`（若存在）。API Key 和版本探测始终使用隔离 HOME。
- `nativeStallTimeoutMs` 接受 30,000–300,000 毫秒。此兼容性预加载功能需要显式启用，且只在核对入口文件名、完整 bundle SHA-256 和替换锚点后，修改 `2026.07.23-e383d2b` 的默认停滞超时。它不是官方 CLI 选项，不会修改安装文件。如果不匹配（包括 `2026.10.22-27dcf5f`、`2026.12.04-3564be9`、`2026.12.14-b001b4d`、`2026.12.15-99da7c2` 和 `2026.12.23-045d656` bundle），会拒绝执行。预加载程序会在工具运行前移除自身，也不会延长任务总截止时间。

Cursor 在规划 shell 包装程序时捕获启动 PATH；元数据检查和执行都使用该 PATH，因此 `options.env.PATH` 不会替换它。PATH 变化后需要重新生成计划。Cursor、OpenCode 和 Antigravity 与 DeepSeek 一样，默认使用 4,000 毫秒终止宽限期，可通过 `terminationGraceMs` 覆盖。可移植测试使用模拟 CLI 和本地测试数据；真实服务验证单独执行，见下文。

Windows 垫片源码位于 `src/cursor-shell-win.cs`；在 Windows 上使用 `npm run build:cursor-shell:win`（.NET Framework 编译器），或在 macOS/Linux 上使用 `npm run build:cursor-shell:win -- --docker` 重建内嵌可执行文件。Docker 构建使用官方 Mono 镜像，仅挂载临时源码／输出目录。源码变更应与生成的 `src/cursor-shell-win-exe.ts` 一起提交。`npm run check:cursor-shell`（也包含在 `npm run check` 中）校验规范化源码哈希和内嵌二进制哈希；它检查生成快照是否过期，不验证编译是否可复现。Windows 测试通过真实 PowerShell 执行随包提供的垫片，验证参数、禁用配置文件和工具目录隔离。Windows Cursor 的真实服务调用仍未验证。

### Antigravity CLI

使用 `adapter: 'antigravity'`、已安装的 `agy`，以及 `{auth: 'agy-login', model, reasoningEffort?}` 或 `{auth: 'gemini-api-key', model, apiKeyEnv?, baseURL?, reasoningEffort?}`。参见 [API 示例](examples/antigravity-api.json)和 [Google 登录示例](examples/antigravity-login.json)。这是专用后端。`gemini-api-key` 不是 Responses、Messages 或 Chat Completions：本次 settings 把 `modelProvider` 设为 `gemini`，Key 只在执行开始时注入为 `GEMINI_API_KEY`。设置 `baseURL` 时，它会成为 `GOOGLE_GEMINI_BASE_URL`。`agy-login` 复用交互式 `agy` 已经缓存的 Google 登录。严格 ACP 会话在隔离目录用 `agy login --status` 核验登录。其他模式跳过登录探测。

#### 通过 ACP 显式挂载工具

严格 v1 仅允许 POSIX 上的只读 Google 登录、CLI 1.6.4、模型 `gemini-helium-medium` 和单个回环 HTTP 服务，不能附加 stdio。原生会话须核实模型系列、思考档和工作目录。逐条校验原始参数、原文和展示文本，结果取回须另有独立原生确认。大回包可能转为文件链接，此时拒绝确认，禁止读文件，建议业务端分页。

ACP 新工具声明未通过身份或目录检查时，运行时先撤销会话，再发出一条代码为 `acp_tool_rejected` 的 `diagnostic` 事件。`titleValid` 表示标题格式是否匹配。`catalog` 分为标题格式不符而未核验（`unchecked`）、工具已获授权但所属服务尚未向客户端列出（`unlisted`）、授权目录外（`outside`）和已列出且匹配（`match`）。`duplicateId` 和 `priorStage` 记录编号是否重复及此前阶段，新编号的阶段为空。`outstanding` 统计此前尚未收到完成状态的声明，包括等待许可的声明。诊断不含原始编号与工具输入，不能据此授权、重试或推算用量。

严格模式下，被拒的工具帧可附带限值的 `context`。身份或目录拒绝保留原事件字段，其他声明、许可或更新帧校验失败使用 `acp_tool_invalid`。紧随诊断且属于同一次运行的 ACP 失败可通过 `toolFailure.rejection` 读取该摘要。它分别记录阶段、来源类别、标题格式、服务与目录匹配情况、两份参数封装是否一致，以及与已有声明是否一致。证据缺失保留未知。摘要不复制标题、名称、编号、参数或服务报错。任何一项匹配都不能替代完整的授权检查。

适配器 v3 在 `mcpServers` 或 `stdioMcpServers` 非空时运行 `agy acp`。旧版 Antigravity 计划需要重新生成。此路径需要 POSIX、可信的 CLI、`agy-login` 和该账号可用的完整模型 ID。暂存工作区根目录不能有 `.agents`、`.agent` 或 `.gemini`。若传入 `reasoningEffort`，它必须与模型后缀一致。ACP 路径不支持 API Key、`bypass`、项目上下文。两种沙箱权限都在会话设置中禁用原生命令、文件和网页访问，调用方应按任务要求单独授权 MCP 工具。

**ACP 登录存储**。运行库仅为 ACP 子进程和相关元数据检查设置 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true`。OAuth 令牌刷新只写入临时主目录，避免因缺少默认 macOS 钥匙串而请求创建。此开关已在 agy 1.6.4 上核验，升级后需要复测。插件等其他功能仍可能查询钥匙串。

后台任务需要宿主进程的 `~/.gemini/antigravity-cli/antigravity-oauth-token` 中已有文件登录。若登录只存在于钥匙串，可在独立的工作账户主目录中交互执行 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login`，再用同一主目录启动后台宿主。登录目录须在工作区之外。文件不存在、为空、带链接或开放给其他用户时，启动会在解析工具凭据前停止。运行库不会从钥匙串导出登录凭据。

每个会话使用独立副本，文件权限为 `0600`，目录权限为 `0700`。严格模式沿用 `agy login --status` 核验过的副本，包括检查期间的刷新结果。副本随临时状态清理，刷新结果不会写回宿主。源登录过期或撤销后需单独更新。

HTTP 服务沿用[现有请求格式](#显式-mcp-服务)。本地 stdio 服务可参考[请求示例](examples/antigravity-mcp.json)。宿主只在 `run()` 时将名称绑定到可信程序。

```js
const execution = plan({
  ...request,
  stdioMcpServers: [{ name: 'local_work', enabledTools: ['project', 'view'] }],
});
const result = await run(execution, {
  trustedStdioMcp: {
    local_work: {
      command: '/absolute/path/to/python3',
      args: ['-IB', '/absolute/path/to/trusted-server.py'],
      enabledTools: ['project', 'view'],
    },
  },
  onEvent(event) {
    if (event.type === 'tool') console.log(event.data.toolName, event.data.status);
  },
});
```

- 可执行文件和参数由可信宿主代码提供。使用绝对路径，参数中不要带密钥。计划哈希覆盖授权清单，无法验证宿主绑定的程序内容。本地服务拥有宿主权限，在独立目录中以精简环境运行，不继承 Agent 凭据。服务自身负责限制文件、网络和参数。
- 本地工具清单必须非空且在宿主授权范围内。HTTP 和 stdio 服务合计最多 16 个。审批标题只标明工具名，因此同一会话内服务名不可重复，可见工具名也须跨服务唯一。对参数较多的工具，建议在提示词里写清必填字段。
- 运行库关闭默认自定义项和额外点数，为每个服务建立独立的 stdio 通道。HTTP 令牌和本地启动命令均留在宿主侧。每次调用都需单次授权，并与实际 MCP 调用匹配。工具结果保留原生图片等内容块。正常结束、失败、超时或取消时撤销通道并停止本地服务。
- 可通过 `tool` 事件的 `server`、`toolName`、`toolCallId` 和 `status` 检查调用，另行复验业务结果。运行成功要求工具清单激活、已发起的调用完成、收到 `end_turn` 且进程正常退出。指定工具是否实际使用仍须核实。运行日志不保存 ACP 原始报文，模型字段记录会话接受的模型选择。
- 每次运行新建会话，仅发一个请求。通过校验且以 `end_turn` 结束的 `session/prompt` 终态提供 `RunResult.usage`。输入已含缓存读取（`cachedInputTokens`）和写入（`cachedWriteTokens`），输出已含思考（`reasoningTokens`）。可选分项缺失时保留 `null`。原生输入不含缓存时，仅在两项缓存都明确且相加后与原生总量完全一致时计入输入。输出结果保持总数等于归一化输入加输出。最后一份完整的当前轮更新仅用于核对，更新和上下文窗口都不累加。终态计数缺失、冲突或无效时用量保留 `null`，业务结果照常处理。费用保持 `null`。打印模式不变。

#### 打印模式

两份 MCP 清单均为空或省略时，进程为 `agy --output-format stream-json --disable-slash-commands`，再加上 `--model`、可选的 `--effort`，以及指向临时文件的 `--settings`。打印模式从紧跟 `--print` 的参数读取提示词，所以该标志放在最后。计划同时把同一份提示词放在 stdin；当前 `agy` 在打印模式会忽略普通 stdin。超过 100,000 字节的提示词会在执行前被拒绝。`--print-timeout` 跟随 `timeoutMs`。`reasoningEffort` 只能是 `low`、`medium`、`high`、`xhigh` 或 `max`，并且必须与所选模型标识一致。

`read-only` 使用 `--sandbox --mode plan`，并在本次 settings 中拒绝写入、命令、网页和 MCP。`workspace-write` 使用 `--sandbox --mode accept-edits`，允许工作区内的读取和写入，并拒绝网页、MCP 以及对临时状态目录的写入。需要离开沙箱的命令不会被预先批准。headless 模式下，仍需审批的动作会被静默拒绝，进程仍可能以 0 和 `SUCCESS` 结束。`bypass` 传入 `--dangerously-skip-permissions`，不添加本次拒绝规则。它不是文件系统边界。`~/.gemini` 里已有的拒绝规则仍然生效。

打印模式不能把 `~/.gemini` 指到其他目录。用户技能、插件、hooks、MCP 和对话数据都仍在范围内。即使工作区从未被信任，其中的 `.agents/hooks.json` 也可能执行；`--sandbox` 和命令拒绝规则都拦不住这些 hook。打印模式拒绝 `contextMode: 'project'`。计划哈希不能冻结这些由用户 CLI 持有的状态。调用方需要使用自己信任的暂存工作区。打印模式下两种认证都保留真实用户主目录，以便 CLI 找到该状态，并在 Google 登录时使用钥匙串。

成功结果要求一次 `init`、一次 `status` 为 `SUCCESS` 的 `result`、一致的对话 ID、与请求一致的工作目录，以及退出码 0。该结果之后再出现事件会使本次运行失败。用量照录报告的输入、输出、思考和缓存读取计数。`cost` 保持 `null`。`responseModel` 取 `init` 中的模型（如果 CLI 提供）。没有固定 Antigravity CLI 版本。Windows 执行和 Gemini API Key 认证尚未验证。

### Pi Agent

使用 `adapter: 'pi'`、已安装的 `pi` 可执行文件（`@earendil-works/pi-coding-agent`，已针对 `1.10.0` 和 `1.11.0` 审查；Pi 适配器版本现为 2，请重新生成旧计划），以及 `auth: 'api-key'` 或 `{auth: 'pi-config', model, provider?, piAgentDir?, reasoningEffort?}`。参见 [API 示例](examples/pi-api.json)和[用户配置示例](examples/pi-config.json)。

`auth: 'api-key'` 使用隔离的临时 `--agent-dir`（`PI_CODING_AGENT_DIR`），内含生成的 `models.json` 和 `settings.json`，并隔离 `HOME`/`XDG_*`，关闭自动重试（`retry.enabled: false`）、缓存预热（`cacheWarming: 'off'`）及项目自动信任（`defaultProjectTrust: 'never'`）。支持全部三种内置协议（`responses` → `openai-responses`、`anthropic-messages` → `anthropic-messages`、`chat-completions` → `openai-completions`），对 `anthropic-messages` 会剥离末尾 `/v1`（与 Claude Code 一致）。Key 仅在执行时注入 `JS_AGENT_RUNTIME_API_KEY`，在 `models.json` 中以 `$JS_AGENT_RUNTIME_API_KEY` 引用。`reasoningEffort` 支持 `none`（`--thinking off`）、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`，拒绝 `ultra`。

`auth: 'pi-config'` 将 `--agent-dir` 指向 `backend.piAgentDir`（默认 `~/.pi/agent`），不修改、复制或清理该目录，并拒绝与工作区或临时状态目录重叠。可指定显式 `model`（及可选 `provider`），或使用 `model: 'configured'`（不可与 `provider` 同时指定）由 Pi 的代理目录设置决定默认模型。使用显式模型时，`probe({checkLogin:true})` 与 `run()` 预检会以 `PI_OFFLINE=1` 且不传凭据的方式执行 `pi --agent-dir <dir> auth check [--provider <provider>] --model <model> --json --no-refresh`，只返回就绪结论；使用 `model: 'configured'` 时，`probe({checkLogin:true})` 会跳过该检查（因为 `pi auth check` 需要显式 provider 或 model，且运行时不会读取用户配置文件）。用户设置、`auth.json` 与 `models.json` 仍是由 CLI 持有的实时输入，不会被计划哈希冻结。

两种认证均运行 `pi --mode json --no-session --offline --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve`，提示词通过 stdin 传入。非空 `mcpServers` 与 `contextMode: 'project'` 会被拒绝。Pi 默认使用 4,000 毫秒的 `terminationGraceMs`。

Pi **没有内置操作系统或文件系统沙箱**。`read-only` 通过 `--tools read,grep,find,ls` 移除所有写入、编辑和 shell 工具（文件读取仍受操作系统用户权限而非沙箱约束）。`workspace-write` 启用 `read`、`edit`、`write`、`grep`、`find`、`ls` 及平台 shell（POSIX 为 `bash`，Windows 为 `powershell`），并通过 `--no-extensions --extension <stateDir>/pi-runtime/guard.mjs` 仅加载单个运行时生成的扩展：一方面通过 `spawnHook` 从 shell 工具环境中移除凭据类变量（`JS_AGENT_RUNTIME_API_KEY`、`PI_CODING_AGENT_DIR`、`*KEY*`、`*TOKEN*`、`*SECRET*`、`*PASSWORD*`、`*CREDENTIAL*`、`*AUTH*`），另一方面通过 `createWriteToolDefinition`/`createEditToolDefinition` 的自定义 `operations` 直接校验 Pi 解析后的真实目标路径（拦截越界写入／编辑，覆盖 `1.10.0` 的 `@` 前缀路径、`1.11.0` 的字面 `@`／Unicode 空格路径、`edit` 候选拼写、`file://` URL、符号链接与悬空符号链接以及运行时状态／认证目录）。**`bash`/`powershell` 执行的 shell 命令不受操作系统沙箱限制**，仍以当前操作系统用户权限访问文件系统和网络。`bypass` 允许不受限的 `write`/`edit` 与 shell 路径，但仍会清理 shell 工具环境中的凭据类变量。

成功完成要求：与请求工作区匹配的 `session` 头、最终助手消息 `stopReason: "stop"`、`agent_end`（`willRetry: false`）、`agent_settled`（`aborted: false`）、`agent_settled` 后无多余事件，且退出码为 0。由于 `pi --mode json` 在助手 `error`、`aborted`、`length` 或 `deferred` 终止原因下仍可能以退出码 0 退出，非 `stop` 终态都会判定为失败。用量累加已完成的轮次（`inputTokens = input + cacheRead + cacheWrite`，`outputTokens = output`，`cachedInputTokens = cacheRead`，`reasoningTokens = reasoning ?? null`）；若出现有输出却报零 token、工具内嵌套用量或压缩用量导致统计不完整，汇总用量保持 `null`。`cost` 保持 `null`（自定义模型输出合成零费用，目录定价估算不是真实账单）。`responseModel` 记录服务商返回的 `responseModel`，未提供时回退到助手消息的实际 `model`。

`npm run test:pi-native` 使用已安装的 `pi` CLI（通过 `JS_AGENT_RUNTIME_PI_EXECUTABLE` 指定）和假 Key 访问本机回环模拟服务，覆盖 `read-only`、`workspace-write`（含越界写／符号链接拦截与 shell 凭据清理）、`bypass`、三种 API 协议，以及 `pi-config` 登录探测与 `model: 'configured'` 执行，不调用付费服务商也不接触 `~/.pi`。真实付费服务调用与 Windows 执行尚未验证。

## 真实调用验证

`npm run test:live -- --config /absolute/path/to/targets.json --output /absolute/path/to/new-check-directory` 会发起真实模型调用。配置格式为 `{ "targets": [/* Target objects */], "timeoutMs": 180000 }`；输出目录必须尚不存在，其父目录必须已经存在。请提供已安装的可执行文件路径、原生登录，或对应名称的 API Key 环境变量。脚本不会加载 `.env` 或安装 CLI。

每个目标执行一次独立尝试，最多三个目标并发，不自动重试或回退。元数据检查后，原生 Agent 必须读取随机生成的 `input.json`，写出含相同随机值及正确整数和的 `result.json`，并报告最终标记。宿主检查文件内容和原始输入哈希，不执行 Agent 生成的代码。`summary.json` 记录 CLI 版本、认证模式、请求／报告的模型、耗时、工具事件、退出状态、产物哈希和验证结果；每次执行的脱敏运行记录保存在 `logs/`。失败执行也会保留，供诊断使用。此流程独立于可移植的模拟 CLI 测试套件。

2026-10-24，五种内置适配器在 macOS 上各通过一次真实 `workspace-write` 调用，包括工具活动、正确输出文件、输入未改变及零退出码：

| 适配器 | 已安装 CLI 版本 | 已测试的认证和模型 |
|---|---|---|
| Codex | `0.163.0-alpha.11.2` | ChatGPT 登录；请求 `gpt-6.1-sol`，low effort |
| Claude Code | `2.1.296` | `claude-config`，使用配置模型；报告 `claude-opus-5-5` |
| DeepSeek Harness | `0.2.0-rc.2` | DeepSeek API Key；通过 Messages 请求 `deepseek-flash` |
| OpenCode V2 | `2.0.32` | DeepSeek API Key；通过 Chat Completions 请求 `deepseek-flash` |
| Cursor Agent | `2026.07.23-e383d2b` | 原生登录；请求 `auto` |

Cursor 使用了 `useHttp1ForAgent: true`、`useCurrentUserHomeForLogin: true` 和 `nativeStallTimeoutMs: 300000`。该结果只覆盖这些选定的本地配置，其他认证方式和模型不在此次真实调用范围内。

2026-10-24，在原生 Windows（10.0.26100 x64、Node.js 24.22.1）上也通过了一次真实调用：Claude Code `2.1.309`（原生 `claude.exe`），使用 `claude-config`、配置模型（报告为 `claude-opus-5-5`）和 `bypass` 权限。探测通过，Agent 使用了 Glob/Read/Write，输出文件和输入未改变检查均通过，退出码为零。Windows 上未尝试其他适配器的真实调用。

2026-12-01，Antigravity CLI `1.5.20` 在 macOS 上通过了一次真实 `workspace-write` 调用：认证为 `agy-login`，请求模型 `gemini-4-neon-low`，报告的模型与请求一致。Agent 进行了 6 次工具调用，写出的 `result.json` 随机数与整数和均正确，`input.json` 未改变，最终标记匹配，退出码为零。该次 Node 进程继承了标准 `HTTPS_PROXY`。API Key 认证不在此次调用范围内。

## 开发与分发

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm pack
```

Windows 会跳过使用 shebang 脚本作为模拟 CLI 的测试，并注明原因：Windows 无法在不借助 shell 的情况下启动这些脚本。Cursor 执行测试硬链接当前 Node 二进制，并启动同目录的 `index.js`，与 Windows 适配器使用相同入口。`tests/process.test.mjs` 直接使用当前 Node 可执行文件，在各平台覆盖超时、取消、输出上限、后代进程清理及完整扩展适配器执行。

可选的 `npm run test:sandbox` 会在临时模拟仓库中调用已安装的 Codex 沙箱，检查 API 和原生登录计划的只读／工作区写入模式，不请求模型，也不读取凭据。它独立于可移植的模拟测试套件。

可移植测试覆盖严格校验、认证隔离、使用模拟 Agent 的七种内置路由、终结事件解析、脱敏、观察者异常、输出上限、超时／取消和子进程清理、扩展注册、快照以及元数据探测。新增用例覆盖 OpenCode 导出结果核对、Cursor 启动／权限／认证检查、Claude 部分输出和未知用量处理、原生预检截止时间、订阅费用语义、Antigravity 打印模式计划／本次 settings／stream-json 结果，以及 Pi 的 API/配置计划、JSON 流结算语义与扩展隔离／探测校验。配置模式回归验证规划阶段不读取配置、原生设置不变、继承配置模型并记录实际 init 模型值、bypass 参数／清理行为明确、Codex 和 Claude 订阅目标拒绝 bypass，以及原生认证目录不能与工作区重叠。构建产出 `dist/*.js` 和 `dist/*.d.ts`；npm 包仅包含 dist、schema、示例和文档。使用方应固定包版本或经过验证的 tarball，本地源码链接仅用于开发。这些命令不会向注册表发布包。

## 许可证

[MIT](LICENSE) © 2026 imjszhang。
