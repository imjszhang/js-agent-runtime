import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runToolSession, toolSessionTermination } from 'js-agent-runtime';

// Only the provider CLI is simulated. The runtime must launch the executable,
// parse its stdout, and supply a working stdio bridge with a private credential.
const cli = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const fixture = name => fileURLToPath(new URL(name, import.meta.url));
const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const mark = phase => appendFileSync(fixture('steps'), phase + '\n');
if (args.includes('--version')) {
  mark('version');
  console.log('2.1.296 (Claude Code)');
  process.exit(0);
}
const configDirectory = process.env.CLAUDE_CONFIG_DIR;
assert.equal(configDirectory, fixture('profile'));
if (args.includes('status')) {
  assert.deepEqual(JSON.parse(flag('--mcp-config')).mcpServers, {});
  mark('login');
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', configDirectory }));
  process.exit(0);
}
assert.equal(await text(process.stdin), 'Remove two units.');
assert.equal(flag('--tools'), '');
assert.equal(flag('--allowedTools'), 'mcp__stock__adjust');
const server = JSON.parse(flag('--mcp-config')).mcpServers.stock;
assert.equal(server.type, 'stdio');
assert.equal(basename(server.args[0]), 'mcp-stdio.js');
const { url, tokenEnv } = JSON.parse(server.args[1]);
const endpoint = new URL(url);
assert.equal(endpoint.hostname, '127.0.0.1');
assert.ok(process.env[tokenEnv]);
assert.equal(server.env[tokenEnv], '$' + '{' + tokenEnv + '}');
writeFileSync(fixture('port'), endpoint.port);
const bridge = spawn(server.command, server.args, {
  env: { [tokenEnv]: process.env[tokenEnv], NODE_USE_ENV_PROXY: server.env.NODE_USE_ENV_PROXY },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const closed = once(bridge, 'close');
const lines = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
async function rpc(method, id, params) {
  bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  if (id === undefined) return;
  const reply = JSON.parse((await lines.next()).value);
  assert.equal(reply.id, id);
  assert.ok(reply.result);
  return reply.result;
}
const model = flag('--model');
const emit = data => console.log(JSON.stringify({ ...data, session_id: 'test-session' }));
try {
  await rpc('initialize', 1, { protocolVersion: '2025-06-18' });
  await rpc('notifications/initialized');
  assert.deepEqual((await rpc('tools/list', 2)).tools.map(t => t.name), ['adjust']);
  emit({ type: 'system', subtype: 'init', cwd: process.cwd(), model });
  const input = { delta: -2 };
  emit({ type: 'assistant', message: { model, content: [
    { type: 'tool_use', name: 'mcp__stock__adjust', id: 'change', input },
  ] } });
  // stdout and HTTP are independent streams. Wait for actual observation.
  while (!existsSync(fixture('announced'))) await delay(5);
  const { content } = await rpc('tools/call', 3, { name: 'adjust', arguments: input });
  assert.deepEqual(JSON.parse(content[0].text), { quantity: 8 });
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'change', content }] } });
  if (existsSync(fixture('oversize'))) {
    while (!existsSync(fixture('linked'))) await delay(5);
    process.once('SIGTERM', async () => {
      await closed; // Reap the bridge before terminating this process group.
      process.kill(process.pid, 'SIGTERM');
    });
    process.stderr.write('x'.repeat(4096));
    await new Promise(() => {});
  }
  emit({ type: 'result', subtype: 'success', result: 'Done', is_error: false });
} finally {
  bridge.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  mark('bridge closed');
}
`;

for (const oversized of [false, true]) test(oversized
  ? 'stream-json tool sessions also report a verified process output limit'
  : 'runToolSession launches a CLI subprocess and the configured MCP bridge, then releases both',
  { skip: process.platform === 'win32' && 'Claude MCP requires POSIX', timeout: 20_000 }, async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'tool-process-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const workspace = join(root, 'workspace'), stateDir = join(root, 'state');
    const claudeConfigDir = join(root, 'profile'), executable = join(root, 'fake-claude.mjs');
    mkdirSync(workspace);
    mkdirSync(claudeConfigDir);
    writeFileSync(executable, cli, { mode: 0o700 });

    const calls = [], phases = [];
    if (oversized) writeFileSync(join(root, 'oversize'), '');
    const task = runToolSession({
      ...(oversized && { maxOutputBytes: 2048 }),
      runId: 'tool-process', workspace, stateDir, timeoutMs: 10_000, prompt: 'Remove two units.',
      target: {
        name: 'offline', harness: { adapter: 'claude-code', permission: 'read-only', executable },
        backend: { auth: 'claude-subscription', model: 'claude-sonnet-4-6', claudeConfigDir },
      },
    }, {
      serverName: 'stock',
      tools: [{ name: 'adjust', inputSchema: { type: 'object', properties: { delta: { type: 'integer' } } } }],
      handle(name, args, sessionId) {
        calls.push({ name, args, sessionId });
        return { quantity: 10 + args.delta };
      },
      onReceipt(receipt) {
        phases.push(receipt.phase);
        if (receipt.phase === 'link') writeFileSync(join(root, 'linked'), '');
      },
      onTrace(point) {
        if (point.phase === 'started') writeFileSync(join(root, 'announced'), '');
      },
    });

    if (oversized) await assert.rejects(task, error => {
      const d = toolSessionTermination(error);
      assert.equal(d.cause, 'output_limit');
      assert.equal(d.initialized, true);
      assert.equal(d.outstanding, 0);
      assert.equal(d.terminal, false);
      assert.equal(d.cleanup, 'complete');
      assert.equal(d.stderrBytes, 4096);
      return true;
    });
    else assert.deepEqual(await task, { sessionId: 'test-session', names: ['adjust'] });
    assert.deepEqual(calls, [{ name: 'adjust', args: { delta: -2 }, sessionId: 'test-session' }]);
    assert.deepEqual(phases, ['admitted', 'returned', 'link']);
    if (!oversized) assert.equal(readFileSync(join(root, 'steps'), 'utf8'), 'version\nlogin\nbridge closed\n');
    assert.equal(existsSync(stateDir), false);
    assert.deepEqual(readdirSync(claudeConfigDir), []);
    assert.deepEqual(readdirSync(workspace), []);
    const socket = connect(Number(readFileSync(join(root, 'port'), 'utf8')), '127.0.0.1');
    try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }); }
    finally { socket.destroy(); }
  });
