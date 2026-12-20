// Optional native contract test. Only the Responses service and login are fake.
// Never run against the user's CODEX_HOME or use a real model credential.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { runToolSession, plan, probe, run } from 'js-agent-runtime';
import { createInventory } from '../examples/inventory/inventory.mjs';

const fakeKey = 'native-test-local-only';
const model = 'gpt-5.4';
const provider = 'js_agent_runtime_chatgpt';
const names = ['get_inventory', 'adjust_inventory', 'get_result'];
const wire = names.map(name => 'js_inventory__' + name);

// Exercise the real pinned binary. This fixture alone answers the account
// checks. The runtime has no environment switch to skip native verification.
async function fixture([root, binary, base, ...args]) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.ok(process.env.HOME.startsWith(root + '/'));
  assert.ok(process.env.CODEX_HOME.startsWith(root + '/'));
  assert.ok(!process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0);
  if (args.includes('login')) {
    assert.ok(args.includes('status'));
    console.log('Logged in using ChatGPT');
    return;
  }
  const app = args.includes('app-server');
  if (app) {
    assert.ok(!args.includes('exec'));
    assert.ok(args.includes('mcp_servers={}'));
    assert.ok(!args.join(' ').includes('/mcp'));
    // Keep the provider identifier and use an entirely local Responses endpoint.
    for (const name of ['base_url', 'model_catalog_url', 'requires_openai_auth']) {
      const index = args.findIndex(arg => arg.startsWith('model_providers.' + provider + '.' + name + '='));
      assert.equal(args[index - 1], '-c');
      args.splice(index - 1, 2);
    }
    for (const [key, value] of Object.entries({ base_url: base, env_key: 'LOCAL_TEST_KEY', requires_openai_auth: false }))
      args.push('-c', 'model_providers.' + provider + '.' + key + '=' + JSON.stringify(value));
    args.push('-c', 'chatgpt_base_url="' + base + '/"');
  } else if (!args.includes('--version')) {
    assert.ok(args.includes('exec') && args.some(arg => arg.includes(base)));
  }
  const env = { ...process.env, LOCAL_TEST_KEY: fakeKey };
  for (const key of Object.keys(env)) if (/proxy/i.test(key)) delete env[key];
  const proc = spawn(binary, args, { env, stdio: app ? ['pipe', 'pipe', 'inherit'] : 'inherit' });
  const done = once(proc, 'close');
  if (app) {
    // Keep the child's stdout blocking. Writing our mock account reply to
    // a shared descriptor can put it in nonblocking mode on macOS.
    if (existsSync(join(root, 'lose-reply'))) {
      // Suppress exactly one notification after a successful business call.
      // The App Server and both subsequent delivery paths remain native.
      createInterface({ input: proc.stdout }).on('line', line => {
        const event = JSON.parse(line), item = event.params?.item;
        if (event.method === 'item/completed' && item?.type === 'dynamicToolCall' && item.tool === wire[1]) {
          writeFileSync(join(root, 'dropped'), '1', { flag: 'wx' });
        } else process.stdout.write(line + '\n');
      });
    } else proc.stdout.pipe(process.stdout, { end: false });
    const input = createInterface({ input: process.stdin });
    proc.on('exit', () => { input.close(); process.stdin.pause(); });
    for await (const line of input) {
      const packet = JSON.parse(line);
      if (packet.method === 'account/read') {
        console.log(JSON.stringify({ method: 'account/updated', params: { authMode: 'chatgpt', planType: null, reason: null } }));
        console.log(JSON.stringify({ id: packet.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } }));
      } else proc.stdin.write(line + '\n');
    }
    proc.stdin.end();
  }
  const [code] = await done;
  assert.equal(code, 0);
}

async function exercise() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'strict-codex-')));
  const workspace = join(root, 'workspace'), codexHome = join(root, 'test-login'), executable = join(root, 'codex');
  const binary = process.env.JS_AGENT_RUNTIME_CODEX_EXECUTABLE ?? 'codex';
  const sizes = [8193, 65536, 98304];
  const sample = size => ({ text: 'x'.repeat(size - 11) });
  let round, index, errors = [], observed;
  const http = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/responses');
      assert.equal(req.headers.authorization, 'Bearer ' + fakeKey);
      const data = JSON.parse(await text(req));
      assert.equal(data.model, model);
      assert.ok(index <= 3);
      if (round) {
        assert.deepEqual(data.tools.map(t => [t.type, t.name]), wire.map(name => ['function', name]));
        assert.ok(!JSON.stringify(data).includes('UNTRUSTED_LOCAL_INSTRUCTIONS'));
        if (index > 0) {
          const prior = data.input.at(-1);
          assert.equal(prior.type, 'function_call_output');
          assert.equal(prior.call_id, 'call_' + (index - 1));
          const output = Array.isArray(prior.output) ? prior.output[0].text : prior.output;
          const expected = round === 4 ? sample(sizes[index - 1])
            : index === 1 ? { quantity: 10 } : { quantity: 8, changes: 1 };
          assert.ok(output === JSON.stringify(expected), 'the next model input must contain the exact tool result');
        }
      } else observed = data.tools.map(t => t.name ?? t.type);
      const response = { id: 'resp_' + index, object: 'response', model, output: [], status: 'in_progress' };
      const item = round && index < wire.length ? {
        type: 'function_call', id: 'fc_' + index, call_id: 'call_' + index, name: wire[index],
        arguments: JSON.stringify(index === 1 ? { delta: -2 } : {}), status: 'completed',
      } : { id: 'msg_done', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }], status: 'completed' };
      let sequence = 0;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      function emit(type, fields) {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, sequence_number: sequence++, ...fields }) + '\n\n');
      }
      emit('response.created', { response });
      emit('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
      emit('response.output_item.done', { output_index: 0, item });
      emit('response.completed', { response: { ...response, status: 'completed', output: [item],
        usage: { input_tokens: 10, output_tokens: 20, total_tokens: 30 } } });
      index++;
      res.end();
    } catch (e) { errors.push(e); res.writeHead(400); res.end('{}'); }
  });
  try {
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const url = 'http://127.0.0.1:' + http.address().port + '/v1';
    mkdirSync(workspace);
    mkdirSync(codexHome);
    writeFileSync(join(workspace, 'AGENTS.md'), 'UNTRUSTED_LOCAL_INSTRUCTIONS');
    writeFileSync(join(codexHome, 'AGENTS.md'), 'UNTRUSTED_LOCAL_INSTRUCTIONS');
    const marker = join(root, 'unexpected-start');
    writeFileSync(join(codexHome, 'config.toml'),
      'notify = ["/usr/bin/touch", ' + JSON.stringify(marker) + ']\n[mcp_servers.unrelated]\ncommand = "/usr/bin/touch"\nargs = [' + JSON.stringify(marker) + ']\n');
    mkdirSync(join(workspace, '.codex'));
    writeFileSync(join(workspace, '.codex', 'config.toml'), 'developer_instructions = "UNTRUSTED_LOCAL_INSTRUCTIONS"\n');
    const quote = x => "'" + x.replaceAll("'", "'\\''") + "'";
    const command = [process.execPath, process.argv[1], '--fixture', root, binary, url].map(quote).join(' ');
    writeFileSync(executable, '#!/bin/sh\nexec ' + command + ' "$@"\n', { mode: 0o700 });
    const harness = { adapter: 'codex', executable, permission: 'read-only' };
    const request = { runId: 'inventory', workspace, stateDir: join(root, 'state'), prompt: 'Check stock, remove two units and confirm.', timeoutMs: 15000 };
    // An empty file-only profile must be rejected by the real CLI, before
    // any credential or model access. No keychain or real login is involved.
    const empty = plan({ ...request, strictTools: true, target: { name: 'empty-login',
      harness: { ...harness, executable: binary }, backend: { auth: 'chatgpt', model, codexHome, credentialsStore: 'file' } },
      mcpServers: [{ name: 'inventory', enabledTools: names, url: 'http://127.0.0.1:1/mcp', bearerTokenRef: 'LOCAL' }] });
    const login = await probe(empty, { checkLogin: true });
    assert.deepEqual(login.checks.map(c => [c.name, c.status]), [['executable', 'passed'], ['login', 'failed']]);
    let resolved = false;
    const denied = await run(empty, { resolveCredential() { resolved = true; } });
    assert.equal(denied.status, 'failed');
    assert.ok(!resolved && index === undefined && !existsSync(marker));
    // Control: a successful exec turn cannot prove model and workspace identity.
    const events = [];
    index = round = 0;
    const control = await run(plan({ ...request, target: { name: 'control', harness, backend: {
      auth: 'api-key', model, provider: 'test', apiKeyEnv: 'LOCAL_TEST_KEY', protocol: 'responses', baseURL: url,
    } } }), { resolveCredential: () => fakeKey, onEvent: e => { if (e.type === 'raw') events.push(e.data); } });
    assert.ifError(errors[0]);
    assert.equal(control.status, 'completed', control.error);
    const start = events.find(e => e.type === 'thread.started');
    assert.ok(start && !start.model && !start.cwd);
    console.log('exec control: thread start lacks model/cwd, native tool count', observed.length);
    for (round = 1; round <= 5; round++) {
      index = 0;
      const receipts = [], trace = [], delivery = [];
      const recover = round === 5;
      if (recover) writeFileSync(join(root, 'lose-reply'), '1');
      const { tools, handle, snapshot } = createInventory();
      const target = { name: 'codex', harness, backend: { auth: 'chatgpt', model, codexHome } };
      const recovery = recover ? { toolRecovery: { readTool: names[2] } } : {};
      const result = await runToolSession({ ...request, target, ...recovery }, { serverName: 'inventory', tools,
        ...(recover && { onDelivery: event => delivery.push(event) }),
        handle(name, args) {
          if (recover) assert.notEqual(name, names[2]);
          const reply = handle(name, args);
          return round === 4 ? sample(sizes[names.indexOf(name)]) : reply;
        },
        onReceipt: receipt => receipts.push(receipt.phase), onTrace: point => trace.push(point.phase),
      }).catch(error => { throw errors[0] ?? error; });
      assert.ifError(errors[0]);
      assert.equal(index, 4);
      assert.ok(!existsSync(marker), 'an inherited MCP command was started');
      assert.deepEqual(snapshot(), { quantity: 8, changes: 1 });
      assert.ok(!existsSync(request.stateDir));
      if (recover) {
        assert.ok(existsSync(join(root, 'dropped')));
        assert.deepEqual(result.names, names.slice(0, 2));
        assert.equal(result.reads, 1);
        assert.equal(result.recovered, 1);
        assert.deepEqual(receipts, ['admitted', 'returned', 'link', 'admitted', 'returned']);
        assert.deepEqual(delivery.map(e => e.phase), ['waiting', 'waiting', 'retrieved', 'waiting', 'retrieval_confirmed']);
        assert.equal(delivery[2].originalIdHash, delivery[1].nativeIdHash);
        assert.equal(delivery[4].outputHash, delivery[2].outputHash);
        assert.equal(delivery[4].recovered, true);
        console.log('isolated App Server lost notification: verified one recovery, one mutation');
        continue;
      }
      assert.deepEqual(result.names, names);
      assert.deepEqual(receipts, names.flatMap(() => ['admitted', 'returned', 'link']));
      assert.deepEqual(trace, ['runtime_started', 'initialized',
        ...names.flatMap(() => ['started', 'rpc', 'admitted', 'returned', 'completed']), 'terminal']);
      console.log('isolated App Server', round, snapshot(), 'receipts', receipts.length,
        round === 4 ? 'verified sizes ' + sizes.join('/') : '');
    }
  } finally { http.close(); http.closeAllConnections(); rmSync(root, { recursive: true, force: true }); }
}

if (process.argv[2] === '--fixture') await fixture(process.argv.slice(3));
else await exercise();
