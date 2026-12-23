import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, access, rm, symlink, link, realpath } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { plan, run, probe, runProcess } from '../dist/index.js';
import { baseEnvironment } from '../dist/process.js';
import { createCursorParser } from '../dist/cursor-parser.js';
import { CURSOR_AGENT_VERSION, CURSOR_AGENT_VERSIONS, assertCursorAgentVersion, cursorEnvironment, cursorVersionProcess, cursorLoginProcess, parseCursorAccountStatus, assertCursorWorkspace } from '../dist/cursor.js';
import { planCursorShell } from '../dist/cursor-shell.js';
import { planCursorLauncher } from '../dist/cursor-launcher.js';
import { planCursorRuntime } from '../dist/cursor-runtime.js';
const posixSkip = process.platform === 'win32' && 'requires POSIX bash';
const windowsShell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const secret = 'cursor-test-secret-never-persist';
function request(harness = {}, backend = {}) {
  return { runId: 'cursor-test', workspace: path.resolve('/tmp/cursor-workspace'), prompt: 'Create the draft.\nPreserve Chinese: 中文。', timeoutMs: 10_000,
    target: { name: 'native-cursor', harness: { adapter: 'cursor-agent', executable: 'cursor-agent', permission: 'workspace-write', ...harness },
      backend: { auth: 'cursor-api-key', model: 'auto', ...backend } } };
}
const init = (r = request(), source = 'env') => ({ type: 'system', subtype: 'init', session_id: 'ses_cursor', cwd: r.workspace, apiKeySource: source, model: 'display label' });
const final = { type: 'result', subtype: 'success', is_error: false, session_id: 'ses_cursor', result: 'Completed exactly.', usage: { input_tokens: 0, output_tokens: 0 } };
function parsed(events, r = request()) { const parser = createCursorParser(r); const emitted = events.flatMap(event => parser.push(event)); return { ...parser.finish(), events: emitted }; }
const config = (p, suffix) => JSON.parse(p.files.find(file => file.path.endsWith(suffix)).content);

test('Cursor plan is deterministic, native, isolated and credential-free', () => {
  const r = request({ useHttp1ForAgent: true, nativeStallTimeoutMs: 120_000 }), p = plan(r);
  assert.deepEqual(plan(r), p);
  assert.deepEqual(p.credential, { ref: 'CURSOR_API_KEY', envVar: 'CURSOR_API_KEY' });
  assert.equal(p.process.env.CURSOR_API_KEY, undefined);
  assert.equal(p.process.env.HOME, p.stateDir); assert.equal(p.process.env.AGENT_CLI_CREDENTIAL_STORE, 'memory');
  assert.equal(p.process.env.NODE_USE_ENV_PROXY, '1');
  assert.equal(p.process.executable, process.platform === 'win32' ? r.target.harness.executable : '/bin/bash');
  assert.equal(p.process.cwd, r.workspace); assert.equal(p.process.stdin, r.prompt);
  assert.ok(p.process.args.includes('--trust')); assert.ok(p.process.args.includes('--disable-project-configs'));
  assert.equal(p.process.args[p.process.args.indexOf('--sandbox') + 1], 'enabled');
  const settings = config(p, 'cli-config.json'); assert.deepEqual(settings.network, { useHttp1ForAgent: true });
  assert.deepEqual(settings.permissions.allow, [`Read(${r.workspace}/**)`, `Write(${r.workspace}/**)`]);
  assert.ok(settings.permissions.deny.includes('Mcp(*:*)')); assert.ok(!settings.permissions.allow.includes('Shell(*)'));
  assert.deepEqual(config(p, 'compatibility.json').nativeStallTimeoutMs, 120_000);
  assert.equal(config(p, 'sandbox.json').type, 'workspace_readwrite');
  assert.match(p.process.env.NODE_OPTIONS, /cursor-runtime(?:\/|\\\\)preload\.cjs/);
  assert.equal(plan(request({}, { apiKeyEnv: 'SELECTED_CURSOR_KEY' })).credential.ref, 'SELECTED_CURSOR_KEY');
});

test('Cursor permission levels are explicit and HTTP transport remains opt-in', () => {
  const ro = plan(request({ permission: 'read-only' }));
  assert.equal(ro.process.args[ro.process.args.indexOf('--mode') + 1], 'ask');
  assert.equal(config(ro, 'sandbox.json').type, 'workspace_readonly');
  assert.equal(config(ro, 'cli-config.json').network, undefined);
  assert.equal(ro.process.env.NODE_OPTIONS, undefined);
  const full = plan(request({ permission: 'bypass' }));
  assert.equal(full.process.args[full.process.args.indexOf('--sandbox') + 1], 'disabled');
  assert.ok(full.process.args.includes('--force')); assert.ok(!full.process.args.includes('--allowed-tools'));
  assert.equal(full.process.env.SHELL, process.platform === 'win32' ? windowsShell : '/bin/bash');
  assert.equal(full.process.env.PATH, process.env.PATH ?? (process.platform === 'win32' ? '' : '/usr/bin:/bin'));
  assert.deepEqual(config(full, 'cli-config.json').permissions, { allow: ['Read(*)', 'Write(*)', 'Shell(*)', 'WebFetch(*)'], deny: ['Mcp(*:*)'] });
  assert.equal(config(full, 'sandbox.json').type, 'insecure_none');
});

const mcpServer = { name: 'game', url: 'https://game.invalid/mcp', bearerTokenRef: 'GAME_TOKEN', enabledTools: ['read_game', 'list-games'] };

test('Cursor omitted and empty MCP lists retain the native deny policy on all permission levels', () => {
  for (const permission of ['read-only', 'workspace-write', 'bypass']) {
    const r = request({ permission });
    const absent = plan(r), empty = plan({ ...r, mcpServers: [] });
    assert.deepEqual(empty.process, absent.process);
    assert.deepEqual(empty.files, absent.files);
    assert.equal(empty.mcpCredentials, undefined);
    assert.ok(!empty.files.some(file => path.basename(file.path) === 'mcp.json'));
    assert.ok(config(empty, 'cli-config.json').permissions.deny.includes('Mcp(*:*)'));
    assert.ok(!empty.process.args.join(' ').includes('mcp_tool_call'));
  }
  assert.throws(() => plan({ ...request({ permission: 'bypass' }), mcpServers: [mcpServer] }), /Cursor MCP/);
  const none = plan({ ...request({ permission: 'read-only' }), mcpServers: [{ ...mcpServer, enabledTools: [] }] });
  assert.ok(config(none, 'cli-config.json').permissions.deny.includes('Mcp(*:*)'));
  assert.ok(!none.process.args.join(' ').includes('mcp_tool_call'));
  assert.equal(none.process.args[none.process.args.indexOf('--mode') + 1], 'ask');
});

test('Cursor MCP bridges only the requested servers, preserving literal, empty and omitted tool policies', () => {
  const servers = [
    mcpServer,
    { name: 'empty', url: 'https://empty.invalid/mcp', bearerTokenRef: 'EMPTY_TOKEN', enabledTools: [] },
    { name: 'all', url: 'https://all.invalid/mcp', bearerTokenRef: 'ALL_TOKEN' },
  ];
  for (const permission of ['read-only', 'workspace-write']) {
    const r = { ...request({ permission }), mcpServers: servers }, p = plan(r), { args } = p.process;
    assert.deepEqual(plan(r), p);
    assert.ok(args.includes('--disable-project-configs'));
    assert.ok(!args.includes('--approve-mcps') && !args.includes('--force'));
    assert.equal(args[args.indexOf('--sandbox') + 1], 'enabled');
    const tools = args[args.indexOf('--allowed-tools') + 1].split(',');
    assert.ok(tools.includes('mcp_tool_call'));
    assert.equal(args.includes('--mode'), false);
    if (permission === 'read-only') {
      assert.equal(config(p, 'sandbox.json').type, 'workspace_readonly');
      assert.ok(config(p, 'cli-config.json').permissions.deny.includes('Write(' + r.workspace + '/**)'));
      assert.ok(!tools.some(tool => /shell|edit|delete|write/.test(tool)));
    }
    assert.equal(tools.includes('shell_tool_call'), permission === 'workspace-write');
    const { allow, deny } = config(p, 'cli-config.json').permissions;
    assert.deepEqual(allow.filter(s => s.startsWith('Mcp(')).sort(), ['Mcp(all:*)', 'Mcp(game:list-games)', 'Mcp(game:read_game)']);
    assert.ok(!deny.includes('Mcp(*:*)') && deny.includes('WebFetch(*)'));
    const file = p.files.find(f => f.path === path.join(p.stateDir, '.cursor', 'mcp.json'));
    const { mcpServers } = JSON.parse(file.content);
    assert.deepEqual(Object.keys(mcpServers), servers.map(s => s.name));
    for (const [i, server] of servers.entries()) {
      const entry = mcpServers[server.name], tokenEnv = 'JS_AGENT_RUNTIME_MCP_TOKEN_' + i;
      assert.equal(entry.command, process.execPath);
      assert.equal(path.basename(entry.args[0]), 'mcp-stdio.js');
      assert.deepEqual(JSON.parse(entry.args[1]), { url: server.url, tokenEnv,
        ...(server.enabledTools === undefined ? {} : { enabledTools: server.enabledTools }) });
      assert.equal(entry.env.NODE_USE_ENV_PROXY, '0');
      assert.equal(entry.env[tokenEnv], '${env:' + tokenEnv + '}');
      assert.deepEqual(Object.keys(entry.env).filter(k => k.includes('TOKEN')), [tokenEnv]);
      assert.deepEqual(p.mcpCredentials[i], { ref: server.bearerTokenRef, envVar: tokenEnv });
      assert.equal(p.process.env[tokenEnv], undefined);
    }
  }
});

test('Cursor login MCP preload keeps the pending stall preload until entry validation', { skip: process.platform !== 'darwin' }, () => {
  const r = request({ nativeStallTimeoutMs: 120_000 }, { auth: 'cursor-login' });
  const p = plan({ ...r, mcpServers: [mcpServer] });
  const mcp = p.files.find(f => path.basename(f.path) === 'mcp-home.cjs');
  const env = { ...p.process.env }, nodeOs = {};
  const modules = { 'node:os': nodeOs, 'node:path': path, 'node:module': { syncBuiltinESMExports() {} } };
  runInNewContext(mcp.content, { process: { env }, require: name => modules[name] });
  assert.equal(nodeOs.homedir(), p.stateDir);
  assert.equal(env.NODE_OPTIONS, planCursorRuntime(p.stateDir, 120_000).env.NODE_OPTIONS);
});

test('Cursor rejects provider routing, foreign auth/options, path patterns and unsupported versions', () => {
  for (const backend of [{ auth: 'api-key' }, { auth: 'claude-subscription' }, { provider: 'deepseek' }, { protocol: 'responses' }, { baseURL: 'https://api.example' }, { reasoningEffort: 'high' }, { apiKeyEnv: 'bad-name' }, { model: 'configured' }]) assert.throws(() => plan(request({}, backend)));
  for (const nativeStallTimeoutMs of [29_999, 300_001, 30_000.5, NaN]) assert.throws(() => plan(request({ nativeStallTimeoutMs })));
  assert.throws(() => plan({ ...request(), workspace: '/tmp/pattern[workspace]' }), /pattern/);
  assert.deepEqual([...CURSOR_AGENT_VERSIONS], ['2026.07.23-e383d2b', '2026.10.22-27dcf5f', '2026.12.04-3564be9', '2026.12.14-b001b4d', '2026.12.15-99da7c2', '2026.12.23-045d656']);
  assert.doesNotThrow(() => assertCursorAgentVersion(`${CURSOR_AGENT_VERSION}\n`));
  assert.doesNotThrow(() => assertCursorAgentVersion("2026.12.04-3564be9"));
  assert.doesNotThrow(() => assertCursorAgentVersion('2026.12.14-b001b4d\n'));
  assert.doesNotThrow(() => assertCursorAgentVersion('2026.12.15-99da7c2\n'));
  assert.doesNotThrow(() => assertCursorAgentVersion('2026.12.23-045d656\n'));
  assert.doesNotThrow(() => assertCursorAgentVersion(`${CURSOR_AGENT_VERSIONS[1]}\n`));
  assert.throws(() => assertCursorAgentVersion('2026.07.24-other'), /reviewed version/);
  const other = request(); other.target.harness.adapter = 'codex'; other.target.harness.useHttp1ForAgent = true;
  assert.throws(() => plan(other));
});

test('Cursor metadata plans avoid launcher, preload and API credentials', () => {
  const r = request({ nativeStallTimeoutMs: 300_000, useCurrentUserHomeForLogin: true });
  const p = plan(r); assert.equal(p.process.env.HOME, p.stateDir, 'API-key mode stays isolated on macOS and Linux even with the login-only flag');
  const version = cursorVersionProcess(r, '/tmp/cursor-probe');
  assert.equal(version.executable, 'cursor-agent'); assert.equal(version.env.NODE_OPTIONS, undefined);
  assert.equal(version.env.HOME, path.resolve('/tmp/cursor-probe')); assert.equal(version.env.CURSOR_API_KEY, undefined);
  assert.equal(version.env.AGENT_CLI_CREDENTIAL_STORE, 'memory'); assert.equal(version.stdin, '');
  if (process.platform === 'win32') {
    assert.throws(() => plan(request({}, { auth: 'cursor-login' })), /useCurrentUserHomeForLogin/);
    const login = request({ useCurrentUserHomeForLogin: true }, { auth: 'cursor-login' });
    const planned = plan(login);
    assert.equal(planned.process.env.USERPROFILE, os.homedir());
    assert.equal(planned.process.env.APPDATA, process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'));
    assert.equal(planned.process.env.CURSOR_CONFIG_DIR, path.join(planned.stateDir, '.cursor'));
    assert.equal(planned.credential, undefined);
  } else if (process.platform !== 'darwin') {
    assert.throws(() => plan(request({}, { auth: 'cursor-login' })), /cursor-api-key/);
    assert.throws(() => cursorEnvironment('/tmp/cursor-probe', 'cursor-login', true), /cursor-api-key/);
  }
});

test('Windows Cursor launches node.exe with the sibling index.js', { skip: process.platform !== 'win32' }, () => {
  const executable = 'C:\\agent\\node.exe';
  const r = request({ executable });
  const planned = plan(r);
  assert.equal(planned.process.executable, executable);
  assert.equal(planned.process.args[0], 'C:\\agent\\index.js');
  assert.equal(cursorVersionProcess(r, planned.stateDir).args[0], 'C:\\agent\\index.js');
  const shell = planCursorShell(planned.stateDir);
  assert.equal(shell.files.some(file => file.path.endsWith(`${path.sep}powershell.exe`)), true);
  assert.equal(shell.env.SHELL, undefined);
});

test('Cursor login defaults to current HOME on macOS, allows explicit opt-out and reports safe metadata', { skip: process.platform !== 'darwin' }, () => {
  const r = request({}, { auth: 'cursor-login' });
  const p = plan(r), metadata = cursorLoginProcess(r, '/tmp/cursor-account'), version = cursorVersionProcess(r, '/tmp/cursor-version');
  assert.equal(p.adapter.version, '8');
  assert.equal(p.process.env.HOME, os.homedir()); assert.equal(p.process.env.USERPROFILE, os.homedir());
  assert.equal(metadata.env.HOME, os.homedir()); assert.equal(metadata.env.USERPROFILE, os.homedir());
  assert.equal(version.env.HOME, path.resolve('/tmp/cursor-version'));
  assert.equal(p.process.env.CURSOR_CONFIG_DIR, path.join(p.stateDir, '.cursor')); assert.equal(p.credential, undefined);
  assert.equal(cursorEnvironment('/tmp/cursor-account', 'cursor-login').HOME, os.homedir());
  assert.equal(cursorEnvironment('/tmp/cursor-account', 'cursor-login', false).HOME, '/tmp/cursor-account');
  assert.equal(plan(request({ useCurrentUserHomeForLogin: false }, { auth: 'cursor-login' })).process.env.HOME, plan(request({ useCurrentUserHomeForLogin: false }, { auth: 'cursor-login' })).stateDir);
  assert.equal(cursorEnvironment('/tmp/cursor-account', 'cursor-api-key').HOME, '/tmp/cursor-account');
  const status = parseCursorAccountStatus(JSON.stringify({ status: 'authenticated', isAuthenticated: true, hasAccessToken: true, hasRefreshToken: true, email: 'hidden@example.com', accessToken: 'never-return', dpopKeyProtection: 'hardware', dpopKeyProvider: 'darwin-enclave' }));
  assert.deepEqual(status, { auth: 'cursor-login', credentialPresent: true, verified: false });
  assert.equal(JSON.stringify(status).includes('hidden'), false);
  assert.equal(JSON.stringify(status).includes('dpop'), false);
  assert.equal(parseCursorAccountStatus(JSON.stringify({ status: 'partially-authenticated', isAuthenticated: false, hasAccessToken: true, hasRefreshToken: false })).credentialPresent, false);
  assert.throws(() => parseCursorAccountStatus(JSON.stringify({ status: 'authenticated', isAuthenticated: false, hasAccessToken: true, hasRefreshToken: true })), /inconsistent/);
  assert.throws(() => parseCursorAccountStatus(JSON.stringify({ status: 'error', message: 'Status check error: keychain locked' })), /invalid login metadata/);
});

test('Cursor output uses terminal result and leaves unknown usage, cost and model null', () => {
  const r = parsed([
    init(),
    { type: 'user', session_id: 'ses_cursor', message: { role: 'user', content: [{ type: 'text', text: 'prompt' }] } },
    { type: 'thinking', subtype: 'delta', session_id: 'ses_cursor', text: 'plan' },
    { type: 'thinking', subtype: 'completed', session_id: 'ses_cursor' },
    { type: 'assistant', session_id: 'ses_cursor', message: { content: 'duplicate partial' } },
    { type: 'assistant', session_id: 'ses_cursor', message: { content: 'duplicate partial' } },
    { type: 'tool_call', subtype: 'started', session_id: 'ses_cursor', tool_call: {} },
    { type: 'tool_call', subtype: 'completed', session_id: 'ses_cursor', tool_call: {} },
    { ...final, usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 64, cacheWriteTokens: 0, reasoningTokens: 12 } },
  ]);
  assert.equal(r.completed, true); assert.equal(r.failed, false); assert.equal(r.text, final.result);
  assert.equal(r.usage, null); assert.equal(r.cost, null); assert.equal(r.responseModel, null); assert.equal(r.sessionId, 'ses_cursor');
  assert.equal(r.events.filter(e => e.type === 'message').length, 2);
  assert.equal(r.events.filter(e => e.type === 'tool').length, 2);
  assert.equal(r.events.filter(e => e.type === 'usage').length, 1);
});

test('Cursor requires consistent initialization and terminal proof, and rejects all later events', () => {
  for (const events of [[], [init()], [final], [init(), init(), final], [init(), { ...final, is_error: true }], [init(), { ...final, is_error: true, result: '' }], [init(), { ...final, subtype: 'failure' }],
    [init(), { ...final, session_id: 'other' }], [{ ...init(), cwd: '/other' }, final], [{ ...init(), apiKeySource: 'login' }, final], [{ ...init(), apiKeySource: 'file' }, final],
    [null, init(), final], [init(), final, final], [init(), final, { type: 'future' }], [init(), { type: 'error', message: 'bad' }, final], [init(), { type: 'error', message: '' }, final]]) {
    const r = parsed(events); assert.equal(r.completed, false, JSON.stringify(events)); assert.equal(r.failed, true); assert.ok(r.error && r.error.trim().length > 0, JSON.stringify(events));
  }
});

async function fixture(t, auth = 'cursor-api-key') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-cursor-')); t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const workspace = path.join(root, 'workspace');
  const windows = process.platform === 'win32';
  const executable = path.join(root, windows ? 'node.exe' : 'cursor-agent');
  const logic = path.join(root, windows ? 'index.js' : 'native.mjs');
  await mkdir(workspace);
  if (windows) await link(process.execPath, executable);
  else await writeFile(executable, `#!/usr/bin/env bash\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${logic.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 });
  const toolCheck = windows
    ? `const command='[Console]::Out.Write($(if ($null -eq $env:CURSOR_API_KEY) {\"unset\"} else {$env:CURSOR_API_KEY})+\"|\"+$env:HOME)';
const exts=['',...(process.env.PATHEXT||'.COM;.EXE;.BAT;.CMD').split(';')];
let shell='powershell', found=false;
for (const dir of (process.env.PATH||'').split(path.delimiter)) { if (found) break; for (const ext of exts) { const candidate=path.join(dir,'powershell'+ext); if (fs.existsSync(candidate)) { shell=candidate; found=true; break; } } }
const tool=shell.toLowerCase().endsWith('.cmd')
  ? cp.spawnSync(process.execPath,[path.join(path.dirname(shell),'powershell-shim.js'),'-NoProfile','-Command',command],{encoding:'utf8'})
  : cp.spawnSync(shell,['-NoProfile','-Command',command],{encoding:'utf8'});
if(!args.includes('--force')) {
  assert.equal(tool.status,0,tool.stderr);
  const [credential,toolHome,...extra]=tool.stdout.split('|');
  assert.equal(credential,'unset',tool.stderr);assert.deepEqual(extra,[]);
  assert.equal(fs.realpathSync.native(toolHome),fs.realpathSync.native(path.dirname(process.env.XDG_CONFIG_HOME)));
}
else {assert.equal(args[args.indexOf('--sandbox')+1],'disabled');assert.equal(args.includes('--allowed-tools'),false);assert.equal(String(process.env.SHELL).toLowerCase().endsWith('powershell.exe'),true);assert.equal(tool.stdout,process.env.CURSOR_API_KEY+'|'+process.env.HOME, tool.stderr);}`
    : `const tool=cp.spawnSync('bash',['-c','printf "%s|%s|%s" "'+ '$' + '{CURSOR_API_KEY-unset}" "'+ '$' + '{NODE_OPTIONS-unset}" "'+ '$' + 'HOME"'],{encoding:'utf8'});
if(!args.includes('--force'))assert.equal(tool.stdout,'unset|unset|'+process.env.XDG_CONFIG_HOME.replace(/\\/\\.config$/,''));
else {assert.equal(args[args.indexOf('--sandbox')+1],'disabled');assert.equal(args.includes('--allowed-tools'),false);assert.equal(process.env.SHELL,'/bin/bash');assert.equal(tool.stdout,process.env.CURSOR_API_KEY+'|unset|'+process.env.HOME);}`;
  await writeFile(logic, `import fs from 'node:fs'; import path from 'node:path'; import assert from 'node:assert/strict'; import cp from 'node:child_process';
import { homedir } from 'node:os';
const args=process.argv.slice(2), mode=process.env.FAKE_SCENARIO;
if (args.includes('--version') || args.includes('status')) {
  assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  assert.equal(fs.existsSync(path.join(process.env.CURSOR_CONFIG_DIR, 'mcp.json')), false);
}
const tip='Tip: You can start the Cursor CLI with \`agent\` (same as \`cursor-agent\`).';
if(mode==='stderr-tip') process.stderr.write(tip+'\\n');
if(args.includes('--version')) { assert.equal(process.env.CURSOR_API_KEY,undefined); assert.equal(process.env.NODE_OPTIONS,undefined); assert.equal(process.env.AGENT_CLI_CREDENTIAL_STORE,'memory'); if(mode==='stdout-tip') console.log(tip); console.log(mode==='version'?'unreviewed':(process.env.FAKE_VERSION || ${JSON.stringify(CURSOR_AGENT_VERSION)})); process.exit(0); }
if(args.includes('status')) { assert.equal(process.env.CURSOR_API_KEY,undefined); if(mode==='stdout-tip-login') console.log(tip); console.log(JSON.stringify({status:mode==='absent'?'unauthenticated':'authenticated',isAuthenticated:mode!=='absent',hasAccessToken:mode!=='absent',hasRefreshToken:mode!=='absent',email:'must-not-emit@example.com'})); process.exit(0); }
assert.ok(args.includes('--trust')); assert.equal(process.env.UNRELATED_TOKEN,undefined);
let input=''; for await(const chunk of process.stdin)input+=chunk;
fs.writeFileSync('artifact.txt',input);
if(process.env.AGENT_CLI_CREDENTIAL_STORE==='memory')assert.ok(process.env.CURSOR_API_KEY);
${toolCheck}
const emit=e=>console.log(JSON.stringify(e));
emit({type:'system',subtype:'init',session_id:'ses_cursor',cwd:mode==='workspace'?'/wrong':process.cwd(),apiKeySource:process.env.AGENT_CLI_CREDENTIAL_STORE==='default'?'login':'env',permissionMode:'default'});
if (mode === 'mcp') {
  const token = process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0;
  assert.ok(token);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  const configDir = path.join(homedir(), '.cursor');
  assert.equal(fs.realpathSync(configDir), fs.realpathSync(process.env.CURSOR_CONFIG_DIR));
  if (process.env.AGENT_CLI_CREDENTIAL_STORE === 'default') assert.notEqual(homedir(), process.env.HOME);
  const config = fs.readFileSync(path.join(configDir, 'mcp.json'), 'utf8');
  assert.ok(!config.includes(token) && !args.join(' ').includes(token));
  assert.deepEqual(Object.keys(JSON.parse(config).mcpServers), ['game']);
  emit({type:'tool_call',subtype:'completed',session_id:'ses_cursor',tool_call:{text:token}});
}
if(mode==='hang')setInterval(()=>{},1000);else{
 if(mode==='malformed')console.log('not JSON'); if(mode==='error')emit({type:'error',message:'failure '+process.env.CURSOR_API_KEY});
 if(mode!=='missing')emit({type:'result',subtype:'success',is_error:false,session_id:'ses_cursor',request_id:'req_cursor',result:'done '+(process.env.CURSOR_API_KEY??''),usage:{input_tokens:99}});
 if(mode==='nonzero')process.exitCode=1;
}
`);
  const r = request({}, { auth }); Object.assign(r, { workspace, stateDir: path.join(root, 'state') }); r.target.harness.executable = executable;
  return { root, request: r, options: { runDir: path.join(root, 'logs'), resolveCredential: ref => { assert.equal(ref, 'CURSOR_API_KEY'); return secret; } } };
}

test('Cursor executes through native launcher, scrubs tool credentials and persists only redacted output', async t => {
  const f = await fixture(t), events = [];
  const r = await run(plan(f.request), { ...f.options, onEvent: event => { events.push(event); } });
  assert.equal(r.status, 'completed', `${r.error}\n${await readFile(path.join(f.options.runDir, 'stderr.log'), 'utf8')}`); assert.equal(r.usage, null); assert.equal(r.cost, null);
  assert.equal(await readFile(path.join(f.request.workspace, 'artifact.txt'), 'utf8'), f.request.prompt);
  const logs = await Promise.all((await readdir(f.options.runDir)).map(file => readFile(path.join(f.options.runDir, file), 'utf8')));
  assert.equal(logs.join('\n').includes(secret), false); assert.equal(JSON.stringify(events).includes(secret), false);
  await assert.rejects(access(f.request.stateDir));
});

for (const auth of ['cursor-api-key', 'cursor-login']) {
  test('Cursor MCP stays in the task home and skips metadata with ' + auth,
    { skip: auth === 'cursor-login' && process.platform !== 'darwin' }, async t => {
      const f = await fixture(t, auth), events = [], refs = [];
      f.request.mcpServers = [mcpServer];
      const p = plan(f.request), env = { FAKE_SCENARIO: 'mcp' };
      if (auth === 'cursor-login') assert.equal(p.process.env.HOME, os.homedir());
      const checked = await probe(p, { checkExecutable: true, checkLogin: true, env });
      assert.ok(checked.ok, JSON.stringify(checked.checks));
      await assert.rejects(access(p.stateDir));
      const token = 'test-private-mcp-game-token';
      const result = await run(p, { runDir: f.options.runDir, env, onEvent: event => events.push(event),
        resolveCredential(ref) { refs.push(ref); return ref === 'GAME_TOKEN' ? token : f.options.resolveCredential(ref); } });
      assert.equal(result.status, 'completed', result.error);
      assert.deepEqual(refs, auth === 'cursor-login' ? ['GAME_TOKEN'] : ['CURSOR_API_KEY', 'GAME_TOKEN']);
      assert.ok(events.some(event => event.type === 'tool'));
      const logs = await Promise.all((await readdir(f.options.runDir)).map(file => readFile(path.join(f.options.runDir, file), 'utf8')));
      assert.equal(JSON.stringify({ events, logs, result }).includes(token), false);
      await assert.rejects(access(p.stateDir));
      await assert.rejects(access(path.join(p.request.workspace, '.cursor')));
    });
}

test('Cursor explicit bypass executes with native shell and disabled sandbox', async t => {
  const f = await fixture(t); f.request.target.harness.permission = 'bypass';
  const r = await run(plan(f.request), f.options);
  assert.equal(r.status, 'completed', r.error); assert.equal(r.text.includes(secret), false);
  assert.equal(await readFile(path.join(f.request.workspace, 'artifact.txt'), 'utf8'), f.request.prompt);
  await assert.rejects(access(f.request.stateDir));
});

test('Cursor accepts all reviewed builds including 2026.12.14-b001b4d, 2026.12.15-99da7c2 and 2026.12.23-045d656 across probe and run', async t => {
  for (const version of CURSOR_AGENT_VERSIONS) {
    const f = await fixture(t);
    const execution = plan(f.request);
    assert.equal(execution.adapter.version, '8');
    const probed = await probe(execution, { checkExecutable: true, env: { FAKE_VERSION: version } });
    assert.equal(probed.ok, true, `${version}: ${JSON.stringify(probed)}`);
    assert.equal(probed.checks[0].message, version);
    const ran = await run(execution, { ...f.options, env: { FAKE_VERSION: version } });
    assert.equal(ran.status, 'completed', `${version}: ${ran.error}`);
    assert.equal(ran.sessionId, 'ses_cursor');
    assert.equal(ran.usage, null);
    assert.equal(ran.cost, null);
  }
  const f = await fixture(t);
  for (const key of ['CURSOR_API_KEY_FILE', 'CURSOR_LOGIN_SHELL', 'CURSOR_USER_DATA_DIR', 'CURSOR_CLI_DPOP_KEY', 'CURSOR_CREDENTIAL_HANDOFF_FD', 'CURSOR_LLM_GATEWAY_API_KEY_HELPER', 'GROK_BUILD_API_KEY_FILE']) {
    await assert.rejects(probe(plan(f.request), { checkExecutable: true, env: { [key]: 'blocked' } }), /Protected environment override/);
  }
});

test('Cursor preflight rejects unreviewed versions and .cursor input before native task execution', async t => {
  for (const scenario of ['version', 'config']) {
    const f = await fixture(t);
    if (scenario === 'config') await writeFile(path.join(f.request.workspace, '.cursor'), 'user input preserved');
    const r = await run(plan(f.request), { ...f.options, env: { FAKE_SCENARIO: scenario } });
    assert.equal(r.status, 'failed'); await assert.rejects(access(path.join(f.request.workspace, 'artifact.txt')));
    if (scenario === 'config') assert.equal(await readFile(path.join(f.request.workspace, '.cursor'), 'utf8'), 'user input preserved');
  }
});

test('Cursor metadata probe uses original CLI without running a task or resolving credentials', async t => {
  const f = await fixture(t);
  const r = await probe(plan(f.request), { checkExecutable: true, checkLogin: true });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.checks[1].status, 'skipped');
  await assert.rejects(access(path.join(f.request.workspace, 'artifact.txt')));
  const wrong = await probe(plan(f.request), { checkExecutable: true, env: { FAKE_SCENARIO: 'version' } }); assert.equal(wrong.ok, false);
});

test('Cursor metadata and execution select the same CLI when an operational PATH differs', { skip: posixSkip }, async t => {
  const f = await fixture(t), originalPath = process.env.PATH;
  t.after(() => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; });
  process.env.PATH = `${f.root}${path.delimiter}${originalPath ?? '/usr/bin:/bin'}`;
  f.request.target.harness.executable = 'cursor-agent';
  const replacement = path.join(f.root, 'replacement'); await mkdir(replacement);
  await writeFile(path.join(replacement, 'cursor-agent'), '#!/bin/bash\nexit 91\n', { mode: 0o700 });
  const execution = plan(f.request), env = { PATH: replacement + path.delimiter + (originalPath ?? '/usr/bin:/bin') };
  assert.equal((await probe(execution, { checkExecutable: true, env })).ok, true);
  const result = await run(execution, { ...f.options, env });
  assert.equal(result.status, 'completed', result.error);
});

test('Cursor native login is checked before execution and incomplete login never falls back to API key', { skip: process.platform === 'linux' }, async t => {
  const f = await fixture(t, 'cursor-login');
  if (process.platform === 'win32') f.request.target.harness.useCurrentUserHomeForLogin = true;
  const r = await run(plan(f.request), { ...f.options, resolveCredential: () => { throw new Error('must not resolve'); }, env: { FAKE_SCENARIO: 'absent' } });
  assert.equal(r.status, 'failed'); await assert.rejects(access(path.join(f.request.workspace, 'artifact.txt')));
  assert.equal(JSON.stringify(r).includes('must-not-emit'), false);
  if (process.platform === 'darwin') {
    assert.equal(r.error, 'Native Cursor did not confirm complete login credentials');
    const isolated = await fixture(t, 'cursor-login');
    isolated.request.target.harness.useCurrentUserHomeForLogin = false;
    const p = await probe(plan(isolated.request), { checkExecutable: true, checkLogin: true, env: { FAKE_SCENARIO: 'absent' } });
    assert.equal(p.ok, false);
    assert.match(p.checks[1].message, /useCurrentUserHomeForLogin/);
  }
});

test('Cursor tolerates stderr CLI tip notices, fails closed on stdout preambles, and accepts the agent command alias', async t => {
  const f = await fixture(t, process.platform === 'linux' ? 'cursor-api-key' : 'cursor-login');
  if (process.platform === 'win32') f.request.target.harness.useCurrentUserHomeForLogin = true;
  if (process.platform !== 'win32') {
    const alias = path.join(f.root, 'agent');
    await symlink(f.request.target.harness.executable, alias);
    f.request.target.harness.executable = alias;
  }
  const execution = plan(f.request);
  const probed = await probe(execution, { checkExecutable: true, checkLogin: true, env: { FAKE_SCENARIO: 'stderr-tip' } });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.checks[0].message, CURSOR_AGENT_VERSION);
  const events = [];
  const ran = await run(execution, { ...f.options, env: { FAKE_SCENARIO: 'stderr-tip' }, onEvent: event => { events.push(event); } });
  assert.equal(ran.status, 'completed', ran.error);
  assert.ok(events.some(event => event.type === 'diagnostic' && String(event.data?.text ?? '').includes('Tip:')));
  const badVersion = await probe(execution, { checkExecutable: true, env: { FAKE_SCENARIO: 'stdout-tip' } });
  assert.equal(badVersion.ok, false);
  if (process.platform !== 'linux') {
    const badLogin = await probe(execution, { checkExecutable: true, checkLogin: true, env: { FAKE_SCENARIO: 'stdout-tip-login' } });
    assert.equal(badLogin.ok, false);
    assert.equal(badLogin.checks[1].status, 'failed');
  }
});

test('Windows native login retains host authentication directories but isolates the tool shell', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t, 'cursor-login');
  f.request.target.harness.useCurrentUserHomeForLogin = true;
  const execution = plan(f.request);
  assert.equal(execution.process.env.HOME, os.homedir());
  assert.equal(execution.process.env.USERPROFILE, os.homedir());
  assert.equal(execution.process.env.APPDATA, process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'));
  const result = await run(execution, { ...f.options, resolveCredential: () => { throw new Error('native login must not resolve an API key'); } });
  assert.equal(result.status, 'completed', `${result.error}\n${await readFile(path.join(f.options.runDir, 'stderr.log'), 'utf8')}`);
  assert.equal(await readFile(path.join(f.request.workspace, 'artifact.txt'), 'utf8'), f.request.prompt);
  await assert.rejects(access(f.request.stateDir));
});

test('Cursor malformed streams, bad metadata and nonzero exits cannot produce success', async t => {
  for (const scenario of ['malformed', 'error', 'missing', 'workspace', 'nonzero']) {
    const f = await fixture(t), r = await run(plan(f.request), { ...f.options, env: { FAKE_SCENARIO: scenario } });
    assert.equal(r.status, 'failed', scenario); assert.ok(r.error); assert.equal(JSON.stringify(r).includes(secret), false);
  }
});

test('Cursor cancellation and timeout use the shared process lifecycle', async t => {
  for (const cancel of [false, true]) {
    const f = await fixture(t), controller = new AbortController();
    const pending = run(plan({ ...f.request, timeoutMs: cancel ? 5000 : 500, terminationGraceMs: 30 }), { ...f.options, signal: controller.signal, env: { FAKE_SCENARIO: 'hang' } });
    const timer = cancel ? setTimeout(() => controller.abort(), 300) : undefined;
    const r = await pending; clearTimeout(timer); assert.equal(r.status, cancel ? 'cancelled' : 'timed_out'); await assert.rejects(access(f.request.stateDir));
  }
});

test('Cursor root .cursor checks include dangling links and do not read their target', { skip: posixSkip }, async t => {
  const f = await fixture(t); await symlink(path.join(f.root, 'missing'), path.join(f.request.workspace, '.cursor'));
  await assert.rejects(assertCursorWorkspace(f.request.workspace), /\.cursor/);
});

async function windowsShimFixture(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cursor-shell-regression-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(root, 'isolated shell home'), shell = planCursorShell(home);
  for (const file of shell.files) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.content, { encoding: file.encoding ?? 'utf8', mode: file.mode });
  }
  return { root, home, shell };
}

// Exercise the shipped EXE and the real Windows PowerShell parser, not a JS copy
// of the quoting algorithm. Omitting -NoProfile here also verifies the shim adds it.
// Load the test serializer from PSHOME: unqualified discovery scans all modules
// installed on the runner and can stall before reaching the built-in Utility module.
const loadWindowsTestJson = "Import-Module ($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1')";
test('Windows Cursor shell preserves command arguments and disables profiles', { skip: process.platform !== 'win32' }, async t => {
  const f = await windowsShimFixture(t);
  const values = [
    '', 'plain', 'C:\\work with spaces\\file.txt', 'C:\\work with spaces\\',
    '\\\\server\\share with spaces\\', 'embedded "quotes"', 'slash before \\"quote"',
    'many \\\\"quotes"', '中文 路径\\文件.txt', "apostrophe ' and double \"quotes\"",
  ];
  const literal = value => "'" + value.replaceAll("'", "''") + "'";
  const command = [
    loadWindowsTestJson,
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$values = @(${values.map(literal).join(', ')})`,
    "$result = @{ values = $values; digitsMatch = ('123' -match '^\\d+$'); arguments = [Environment]::GetCommandLineArgs() }",
    '[Console]::Out.Write(($result | ConvertTo-Json -Compress -Depth 4))',
  ].join('; ') + '; # quoted argument ends with a backslash \\';
  for (const file of f.shell.files) {
    const result = await runProcess({ executable: file.path, args: ['-Command', command], cwd: f.root, stdin: '',
      env: { ...baseEnvironment(), ...f.shell.env, SystemRoot: process.env.SystemRoot } }, { timeoutMs: 15000 });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    const actual = JSON.parse(result.stdout);
    assert.deepEqual(actual.values, values);
    assert.equal(actual.digitsMatch, true);
    assert.equal(actual.arguments[1].toLowerCase(), '-noprofile');
    assert.deepEqual(actual.arguments.slice(2), ['-Command', command]);
  }
});

test('Windows Cursor shell forwards standalone argv including empty and trailing-backslash arguments', { skip: process.platform !== 'win32' }, async t => {
  const f = await windowsShimFixture(t), script = path.join(f.root, 'inspect args.ps1');
  await writeFile(script, [
    loadWindowsTestJson,
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '[Console]::Out.Write((@([Environment]::GetCommandLineArgs()) | ConvertTo-Json -Compress))',
    '',
  ].join('\n'));
  const values = [
    '', 'plain', 'C:\\work\\file.txt', 'C:\\work\\', 'C:\\work with spaces\\file.txt',
    '\\\\server\\share\\', '\\\\server\\share with spaces\\', 'embedded "quotes"',
    'slash before \\"quote"', 'many \\\\"quotes"', '中文 路径\\文件.txt', 'C:\\final space\\',
  ];
  for (const file of f.shell.files) {
    for (const flags of [[], ['-NoProfile']]) {
      // Keep this temporary, unsigned test script independent of machine policy.
      // The explicit -NoProfile case also covers callers that already pass it.
      const args = [...flags, '-ExecutionPolicy', 'Bypass', '-File', script, ...values];
      const result = await runProcess({ executable: file.path, args, cwd: f.root, stdin: '',
        env: { ...baseEnvironment(), ...f.shell.env, SystemRoot: process.env.SystemRoot } }, { timeoutMs: 15000 });
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      const actual = JSON.parse(result.stdout);
      assert.equal(actual[1].toLowerCase(), '-noprofile');
      assert.deepEqual(actual.slice(2), args);
    }
  }
});

test('Windows Cursor shell isolates host directories and removes credentials while keeping proxies', { skip: process.platform !== 'win32' }, async t => {
  const f = await windowsShimFixture(t);
  const inheritedHome = path.join(f.root, 'host home'), inheritedAppData = path.join(inheritedHome, 'AppData');
  const command = [
    loadWindowsTestJson,
    '$result = @{}',
    "foreach ($name in @('HOME','USERPROFILE','APPDATA','LOCALAPPDATA','HOMEDRIVE','HOMEPATH','HTTP_PROXY','https_proxy','CURSOR_API_KEY','JS_AGENT_RUNTIME_MCP_TOKEN_0','CUSTOM_PROXY','NODE_OPTIONS','NODE_PATH','BASH_ENV','ENV')) { $result[$name] = [Environment]::GetEnvironmentVariable($name) }",
    '[Console]::Out.Write(($result | ConvertTo-Json -Compress))',
  ].join('; ');
  for (const file of f.shell.files) {
    const result = await runProcess({ executable: file.path, args: ['-Command', command], cwd: f.root, stdin: '',
      env: { ...baseEnvironment(), ...f.shell.env, SystemRoot: process.env.SystemRoot,
        HOME: inheritedHome, USERPROFILE: inheritedHome, APPDATA: path.join(inheritedAppData, 'Roaming'), LOCALAPPDATA: path.join(inheritedAppData, 'Local'),
        HOMEDRIVE: 'Z:', HOMEPATH: '\\host-profile', HTTP_PROXY: 'http://standard', https_proxy: 'http://lowercase',
        CURSOR_API_KEY: 'private', JS_AGENT_RUNTIME_MCP_TOKEN_0: 'private-mcp', CUSTOM_PROXY: 'custom', NODE_OPTIONS: 'bad-option', NODE_PATH: 'host-modules', BASH_ENV: 'host-startup', ENV: 'host-env' },
    }, { timeoutMs: 15000 });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    const actual = JSON.parse(result.stdout), root = path.parse(f.home).root;
    assert.equal(actual.HOME, f.home); assert.equal(actual.USERPROFILE, f.home);
    assert.equal(actual.APPDATA, path.join(f.home, 'AppData', 'Roaming'));
    assert.equal(actual.LOCALAPPDATA, path.join(f.home, 'AppData', 'Local'));
    assert.equal(actual.HOMEDRIVE, root.replace(/[\\/]+$/, ''));
    assert.equal(actual.HOMEPATH, path.sep + path.relative(root, f.home));
    assert.equal(actual.HTTP_PROXY, 'http://standard'); assert.equal(actual.https_proxy, 'http://lowercase');
    for (const name of ['CURSOR_API_KEY', 'JS_AGENT_RUNTIME_MCP_TOKEN_0', 'CUSTOM_PROXY', 'NODE_OPTIONS', 'NODE_PATH', 'BASH_ENV', 'ENV']) assert.equal(actual[name], null, name);
  }
});

test('Cursor shell preserves standard proxies, skips rc files and removes credentials', { skip: posixSkip }, async t => {
  const f = await fixture(t), home = path.join(f.root, "shell 'quoted"), shell = planCursorShell(home);
  for (const file of shell.files) { await mkdir(path.dirname(file.path), { recursive: true }); await writeFile(file.path, file.content, { mode: file.mode }); }
  const rc = path.join(f.root, 'rc'); await writeFile(rc, 'exit 88\n');
  for (const flag of ['-c', '-ilc']) {
    const result = await runProcess({ executable: shell.env.SHELL, args: [flag, 'printf "%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s" "$HTTP_PROXY" "$https_proxy" "${CURSOR_API_KEY-unset}" "${CURSOR_API_KEY_FILE-unset}" "${CURSOR_CLI_DPOP_KEY-unset}" "${CURSOR_CREDENTIAL_HANDOFF_FD-unset}" "${CURSOR_LLM_GATEWAY_API_KEY_HELPER-unset}" "${GROK_BUILD_API_KEY_FILE-unset}" "${JS_AGENT_RUNTIME_MCP_TOKEN_0-unset}" "${CUSTOM_PROXY-unset}" "$HOME"'], cwd: f.root, stdin: '',
      env: { ...shell.env, HTTP_PROXY: 'http://standard', https_proxy: 'http://lowercase', CURSOR_API_KEY: 'private', CURSOR_API_KEY_FILE: '/tmp/private-key-file', CURSOR_CLI_DPOP_KEY: 'private-dpop', CURSOR_CREDENTIAL_HANDOFF_FD: '99', CURSOR_LLM_GATEWAY_API_KEY_HELPER: '/tmp/helper', GROK_BUILD_API_KEY_FILE: '/tmp/grok-key', JS_AGENT_RUNTIME_MCP_TOKEN_0: 'private-mcp', CUSTOM_PROXY: 'custom', BASH_ENV: rc, NODE_OPTIONS: 'bad-option' } }, { timeoutMs: 3000 });
    assert.equal(result.exitCode, 0, `${flag}: ${result.stderr}`); assert.equal(result.stdout, `http://standard|http://lowercase|unset|unset|unset|unset|unset|unset|unset|unset|${home}`, flag);
  }
});

const ANCHOR = 'const n=null!==(t=be(null==e?void 0:e.failTimeoutMs))&&void 0!==t?t:3e4,r=be(null==e?void 0:e.advisoryTimeoutMs)';
const PINNED_HASH = '39a3fbb76b3382d2ffa82f6a158f292ae4fe0ba06162795dcbbacde325ca9853';
const SOURCE = `function timeout(e){let t;const be=v=>v;${ANCHOR};return [n,r];}const unrelated=3e4;`;
function runtimeFixture(options = {}) {
  const p = planCursorRuntime('/tmp/cursor runtime', 120_000), source = options.source ?? SOURCE;
  const original = () => {}, module = { _extensions: { '.js': original } }, process = { argv: ['node', options.entry ?? '/native/index.js'], env: { NODE_OPTIONS: options.nodeOptions ?? p.env.NODE_OPTIONS } };
  let compiled;
  const fs = { realpathSync: filename => path.resolve(filename), readFileSync: () => Buffer.from(source) };
  const hash = { createHash: algorithm => { assert.equal(algorithm, 'sha256'); return { update: bytes => { assert.deepEqual(bytes, Buffer.from(source)); return { digest: () => options.digest ?? PINNED_HASH }; } }; } };
  return { p, module, original, process, compiled: () => compiled,
    install: () => runInNewContext(p.files[0].content, { process, require: name => ({ 'node:fs': fs, 'node:path': path, 'node:crypto': hash, 'node:module': module })[name] }),
    load: () => module._extensions['.js']({ _compile: value => { assert.equal(module._extensions['.js'], original); assert.equal(process.env.NODE_OPTIONS?.includes(p.env.NODE_OPTIONS) ?? false, false); compiled = value; } }, '/native/index.js') };
}
test('Cursor stall preload changes only pinned source and removes itself before native imports/children', () => {
  const f = runtimeFixture(); f.install(); f.load(); assert.equal(f.compiled(), SOURCE.replace(':3e4,r=be', ':120000,r=be'));
  assert.equal(f.module._extensions['.js'], f.original); assert.equal(f.process.env.NODE_OPTIONS, undefined);
  assert.equal(f.p.compatibility.version, CURSOR_AGENT_VERSION); assert.equal(f.p.compatibility.sourceSha256, PINNED_HASH);
});
test('Cursor stall preload fails closed for altered bundles, wrong entry and ambiguous anchors/options', () => {
  for (const options of [{ digest: crypto.createHash('sha256').update(SOURCE).digest('hex') }, { source: 'other' }, { source: `${SOURCE}\n${ANCHOR}` }, { nodeOptions: '--trace-warnings' }]) {
    const f = runtimeFixture(options); f.install(); assert.throws(() => f.load()); assert.equal(f.compiled(), undefined); assert.equal(f.module._extensions['.js'], f.original);
  }
  const wrong = runtimeFixture({ entry: '/native/wrong.js' }); assert.throws(() => wrong.install(), /entry point/);
  const p = planCursorRuntime('/tmp/cursor runtime', 120_000), duplicate = runtimeFixture({ nodeOptions: `${p.env.NODE_OPTIONS} ${p.env.NODE_OPTIONS}` }); duplicate.install(); assert.throws(() => duplicate.load(), /removed safely/);
});

test('Cursor launchers reject nonexistent executables and shell builtins', { skip: posixSkip }, async t => {
  const f = await fixture(t);
  for (const [name, code] of [['missing-js-agent-runtime-cursor', 127], ['printf', 126]]) {
    const p = planCursorLauncher(path.join(f.root, name), name);
    for (const file of p.files) { await mkdir(path.dirname(file.path), { recursive: true }); await writeFile(file.path, file.content, { mode: file.mode }); }
    const r = await runProcess({ executable: p.executable, args: p.args, cwd: f.root, stdin: '', env: { PATH: '/usr/bin:/bin' } }, { timeoutMs: 3000 }); assert.equal(r.exitCode, code);
  }
});
