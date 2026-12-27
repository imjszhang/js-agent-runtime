import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// npm is a .cmd launcher on Windows, which execFile cannot start; run npm's own entry point there.
function npm(args, options) {
  if (process.platform !== 'win32') return execFileSync('npm', args, options);
  if (!process.env.npm_execpath) throw new Error('On Windows run this through `npm run test:package`');
  return execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
}
const temp = mkdtempSync(join(tmpdir(), 'js-agent-runtime-package-'));
try {
  const result = npm(['pack', '--json', '--pack-destination', temp], { encoding: 'utf8' });
  const [{ filename }] = JSON.parse(result);
  writeFileSync(join(temp, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, filename)], { cwd: temp, stdio: 'inherit' });
  writeFileSync(join(temp, 'smoke.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { toolSessionTermination, validToolTermination } from 'js-agent-runtime';
import { targets } from './node_modules/js-agent-runtime/examples/inventory/simulator.mjs';
import { plan, probe, run, listAdapters, RUNTIME_VERSION, strictToolCapabilities,
  createToolSession, runToolSession, openToolEndpoint, validToolDetail, validToolTrace, toolArgumentsHash, ToolSessionError } from 'js-agent-runtime';
assert.equal(RUNTIME_VERSION, ${JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version)});
for (const fn of [plan, probe, run, listAdapters, runToolSession, openToolEndpoint, validToolDetail, validToolTrace]) assert.equal(typeof fn, 'function');
assert.equal(toolSessionTermination(new ToolSessionError('agent_failed')), undefined);
assert.equal(validToolTermination({ cause: 'output_limit' }), false);
assert.deepEqual(listAdapters().map(adapter => adapter.id).sort(), ['antigravity', 'claude-code', 'codex', 'cursor-agent', 'deepseek-harness', 'opencode', 'pi']);
assert.ok(JSON.parse(readFileSync(new URL(import.meta.resolve('js-agent-runtime/schema')), 'utf8')));
const acp = plan({
  runId:'acp',workspace:process.cwd(),prompt:'offline',timeoutMs:1000,
  target:{name:'acp',harness:{adapter:'antigravity',permission:'read-only',executable:'agy'},
    backend:{auth:'agy-login',model:'gemini-4-neon-medium'}},
  stdioMcpServers:[{name:'images',enabledTools:['view']}]
});
assert.equal(acp.process.args[0],'acp');
assert.equal(acp.process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
assert.equal(acp.adapter.version, '3');
assert.equal(strictToolCapabilities(acp.request.target).supported,false);
assert.ok(existsSync(new URL('./acp-relay.js',import.meta.resolve('js-agent-runtime'))));
const target = targets.find(t => t.harness.adapter === 'codex');
assert.equal(strictToolCapabilities(target).contract, 1);
assert.equal(strictToolCapabilities({ name: 'dsh', harness: { adapter: 'deepseek-harness', permission: 'read-only', executable: 'dsh' },
  backend: { auth: 'api-key', provider: 'test', protocol: 'anthropic-messages', apiKeyEnv: 'TEST_KEY',
    baseURL: 'https://example.org', model: 'fixed' } }).supported, false);
const execution = plan({runId:'smoke',workspace:process.cwd(),prompt:'offline',timeoutMs:1000,
  target,strictTools:true,mcpServers:[{name:'local',url:'http://127.0.0.1:1/mcp',
    bearerTokenRef:'LOCAL_TOOL',enabledTools:['sample']}]});
assert.ok(execution.process.args.includes('app-server'));
const session = createToolSession(execution);
assert.equal(session.capture(), null);
assert.equal(toolArgumentsHash({a:1,b:2}),toolArgumentsHash({b:2,a:1}));
session.reject();
assert.ok(session.error instanceof ToolSessionError);
assert.deepEqual(session.error.toolFailure, { firstCall: 'unobserved' });
assert.ok(session.signal.aborted);
console.log('Installed tarball imports, strict tool session and schema export passed');
`);
  execFileSync(process.execPath, ['smoke.mjs'], { cwd: temp, stdio: 'inherit' });
  execFileSync(process.execPath, [join('node_modules', 'js-agent-runtime', 'examples', 'inventory', 'offline.mjs')],
    { cwd: temp, stdio: 'inherit', timeout: 30_000 });
  writeFileSync(join(temp, 'smoke.mts'), `
import { plan, run, createToolSession, runToolSession, strictToolCapabilities, type ToolReceipt, type ToolExpiryReceipt, type ToolDeliveryReceipt, type ToolTrace,
  type ToolSessionOptions, type ToolFailure, type AcpToolRejection, ToolSessionError, type RunRequest, type RuntimeEvent } from 'js-agent-runtime';
export function failure(error: unknown): AcpToolRejection | undefined {
  if (!(error instanceof ToolSessionError)) return;
  const progress: ToolFailure | undefined = error.toolFailure;
  return progress?.rejection;
}
const build: (request: RunRequest) => unknown = plan;
export function localImages(request: RunRequest, command: string) {
  const enabledTools = ['view'];
  return run(plan({...request, stdioMcpServers: [{name:'images',enabledTools}]}), {
    trustedStdioMcp: {images: {command,args:[],enabledTools}}
  });
}
import { toolSessionTermination, validToolTermination, type ToolTermination } from 'js-agent-runtime';
export function termination(error: unknown): ToolTermination | undefined {
  const d = toolSessionTermination(error);
  return validToolTermination(d) ? d : undefined;
}
export async function inventory(request: RunRequest) {
  const { runId, workspace, timeoutMs, prompt, target } = request;
  const result = await runToolSession({ runId, workspace, timeoutMs, prompt, target }, {
    serverName: 'inventory',
    tools: [{ name: 'get_inventory', description: 'Read stock.', inputSchema: { type: 'object' } }],
    handle(name, args, sessionId, signal) {
      signal.throwIfAborted();
      return { quantity: 10 };
    }
  });
  const sessionId: string = result.sessionId;
  return result.names;
}
export async function recover(request: RunRequest) {
  const { runId, workspace, timeoutMs, prompt, target } = request;
  if (!strictToolCapabilities(target).recovery) throw Error();
  const outcome = await runToolSession({ runId, workspace, timeoutMs, prompt, target,
    toolRecovery: { readTool: 'retrieve' } }, {
    serverName: 'inventory',
    tools: ['stock', 'retrieve'].map(name => ({ name, inputSchema: { type: 'object' } })),
    handle: () => ({ quantity: 10 }),
    onDelivery(receipt: ToolDeliveryReceipt) {
      if (receipt.phase === 'retrieval_confirmed') { const recovered: boolean = receipt.recovered; }
    }
  });
  const reads: number | undefined = outcome.reads;
}
export function session(request: RunRequest) {
  const options: ToolSessionOptions = {
    onReceipt(receipt: ToolReceipt) { const id: string = receipt.rpcIdHash; },
    onExpired(receipt: ToolExpiryReceipt) { const elapsed: number = receipt.ms - receipt.returnedMs; },
    onTrace(trace: ToolTrace) { const ms: number = trace.ms; }
  };
  if (!strictToolCapabilities(request.target).supported) throw Error();
  const channel = createToolSession(plan({...request, strictTools:true}), options);
  const onEvent: (event: RuntimeEvent) => void = channel.event;
  const ticket: string | null = channel.capture();
  channel.close();
  return {ticket,onEvent};
}
`);
  execFileSync(process.execPath, [resolve('node_modules/typescript/bin/tsc'), '--noEmit', '--module', 'NodeNext', '--target', 'ES2022', '--strict', '--skipLibCheck', 'smoke.mts'], { cwd: temp, stdio: 'inherit' });
  console.log('Installed tarball TypeScript declarations passed');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
