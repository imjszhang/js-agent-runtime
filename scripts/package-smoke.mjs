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
  npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, filename)], { cwd: temp, stdio: 'inherit' });
  writeFileSync(join(temp, 'smoke.mjs'), `
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { plan, probe, run, listAdapters, RUNTIME_VERSION, strictToolCapabilities,
  createToolSession, toolArgumentsHash, ToolSessionError } from 'js-agent-runtime';
assert.equal(RUNTIME_VERSION, ${JSON.stringify(JSON.parse(readFileSync('package.json', 'utf8')).version)});
for (const fn of [plan, probe, run, listAdapters]) assert.equal(typeof fn, 'function');
assert.deepEqual(listAdapters().map(adapter => adapter.id).sort(), ['antigravity', 'claude-code', 'codex', 'cursor-agent', 'deepseek-harness', 'opencode', 'pi']);
assert.ok(JSON.parse(readFileSync(new URL(import.meta.resolve('js-agent-runtime/schema')), 'utf8')));
const target = {name:'offline', harness:{adapter:'claude-code', executable:'claude',permission:'read-only'},
  backend:{auth:'claude-subscription',model:'claude-sonnet-4-6'}};
assert.equal(strictToolCapabilities(target).contract, 1);
const execution = plan({runId:'smoke',workspace:process.cwd(),prompt:'offline',timeoutMs:1000,
  target,strictTools:true,mcpServers:[{name:'local',url:'http://127.0.0.1:1/mcp',
    bearerTokenRef:'LOCAL_TOOL',enabledTools:['sample']}]});
const session = createToolSession(execution);
assert.equal(session.capture(), null);
assert.equal(toolArgumentsHash({a:1,b:2}),toolArgumentsHash({b:2,a:1}));
session.reject();
assert.ok(session.error instanceof ToolSessionError);
assert.ok(session.signal.aborted);
console.log('Installed tarball imports, strict tool session and schema export passed');
`);
  execFileSync('node', ['smoke.mjs'], { cwd: temp, stdio: 'inherit' });
  writeFileSync(join(temp, 'smoke.mts'), `
import { plan, createToolSession, strictToolCapabilities, type ToolReceipt, type ToolTrace,
  type ToolSessionOptions, type RunRequest, type RuntimeEvent } from 'js-agent-runtime';
const build: (request: RunRequest) => unknown = plan;
export function session(request: RunRequest) {
  const options: ToolSessionOptions = {
    onReceipt(receipt: ToolReceipt) { const id: string = receipt.rpcIdHash; },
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
