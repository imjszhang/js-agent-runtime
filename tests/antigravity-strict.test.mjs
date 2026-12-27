import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolSessionTermination, validToolTermination } from 'js-agent-runtime';
import test from 'node:test';
import { createToolSession, plan, probe, run, runToolSession, sha256, strictToolCapabilities, toolArgumentsHash, ToolSessionError } from 'js-agent-runtime';

const posix = { skip: process.platform === 'win32' && 'Antigravity ACP requires POSIX', timeout: 20_000 };
const target = {
  name: 'offline', harness: { adapter: 'antigravity', permission: 'read-only', executable: 'agy' },
  backend: { auth: 'agy-login', model: 'gemini-helium-medium' },
};
const tools = [
  { name: 'adjust', inputSchema: { type: 'object', properties: { delta: { type: 'integer' } }, required: ['delta'] } },
  { name: 'recover_result', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
];
const output = { quantity: 8, value: 'private-result-原文' };
const outputHash = sha256(JSON.stringify(output));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'strict-acp-')));
  const previous = process.env.HOME;
  process.env.HOME = join(root, 'user');
  t.after(async () => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    try { assert.equal(await readFile(seed, 'utf8'), 'fixture-only'); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const workspace = join(root, 'workspace'), stateDir = join(root, 'state'), executable = join(root, 'fake-agy.mjs');
  await mkdir(workspace);
  const store = join(process.env.HOME, '.gemini', 'antigravity-cli');
  await mkdir(store, { recursive: true, mode: 0o700 });
  const seed = join(store, 'antigravity-oauth-token');
  await writeFile(seed, 'fixture-only', { mode: 0o600 });
  await writeFile(executable, await readFile(new URL('./support/agy-strict.mjs', import.meta.url)), { mode: 0o700 });
  const request = {
    runId: 'strict-acp', workspace, stateDir, timeoutMs: 10_000, prompt: 'adjust',
    target: { ...target, harness: { ...target.harness, executable } },
    toolRecovery: { readTool: 'recover_result', onPending: 'recover_notice' },
  };
  const steps = async () => (await readFile(join(root, 'steps'), 'utf8')).trim().split('\n');
  const effects = [], facts = [], deliveries = [];
  const exercise = (scenario, overrides = {}, execute = run) => runToolSession({ ...request, prompt: scenario, ...overrides }, {
    serverName: 'player', tools,
    handle(name, args, sessionId) {
      effects.push({ name, args, sessionId });
      return output;
    },
    onReceipt(item) {
      facts.push(item);
      if (item.phase === 'link') writeFileSync(join(root, 'linked'), '');
    },
    onDelivery: item => deliveries.push(item),
  }, (execution, options) => execute(execution, { ...options, env: { ACP_FAULT: scenario } }));
  return { request, steps, effects, facts, deliveries, exercise };
}

for (const [scenario, cause, exit, initialized, terminal, outstanding] of [
  ['after-echo', 'output_limit', 'signal', true, false, 0],
  ['stdout-cap', 'output_limit', 'signal', true, false, 0],
  ['transport-fault', 'transport_failed', 'signal', true, false, 0],
  ['before-init', 'output_limit', 'signal', false, false, 0],
  ['before-echo', 'output_limit', 'signal', true, false, 1],
  ['before-permission', 'output_limit', 'signal', true, false, 1],
  ['after-terminal', 'output_limit', 'signal', true, true, 0],
  ['exit-code', 'process_exit', 'nonzero', false, false, 0],
  ['exit-signal', 'process_signal', 'signal', false, false, 0],
  ['early-zero', 'unknown', 'zero', false, false, 0],
  ['protocol-fault', 'invalid_protocol', 'signal', true, false, 0],
  ['provider-fault', 'provider_failed', 'signal', true, false, 0],
]) test('strict runtime verifies termination at ' + scenario, posix, async t => {
  const { request, exercise, facts, effects } = await fixture(t);
  await assert.rejects(exercise(scenario, { maxOutputBytes: 8192 }), error => {
    assert.equal(error.code, 'agent_failed');
    const d = toolSessionTermination(error);
    assert.ok(d);
    assert.equal(d, error.termination);
    assert.equal(Object.isFrozen(d), true);
    assert.equal(validToolTermination(JSON.parse(JSON.stringify(d))), true);
    assert.equal(toolSessionTermination({ ...error, termination: d }), undefined);
    assert.equal(validToolTermination({ ...d, secret: 'private' }), false);
    assert.equal(validToolTermination({ ...d, source: 'forged' }), false);
    assert.equal(validToolTermination({ ...d, stdoutBytes: -1 }), false);
    assert.equal(validToolTermination({ ...d, exit: 'zero', exitCode: 2 }), false);
    assert.equal(validToolTermination({ ...d, terminal: true, outstanding: 1 }), false);
    assert.equal(validToolTermination({ ...d, cause: 'output_limit', source: 'process', stdoutBytes: 8192, stderrBytes: 0 }), false);
    assert.deepEqual(d, {
      v: 1, cause, source: cause === 'unknown' ? 'unknown' : cause === 'invalid_protocol' ? 'protocol' :
        cause === 'provider_failed' ? 'provider' : cause === 'transport_failed' ? 'transport' : 'process', exit,
      exitCode: exit === 'nonzero' ? 7 : exit === 'zero' ? 0 : null,
      initialized, terminal, outstanding, cleanup: 'complete', limitBytes: 8192,
      stdoutBytes: d.stdoutBytes, stderrBytes: d.stderrBytes,
    });
    assert.ok(d.stdoutBytes > 0);
    if (['stdout-cap', 'before-permission'].includes(scenario)) {
      assert.equal(d.stderrBytes, 0);
      assert.ok(d.stdoutBytes > d.limitBytes);
    } else if (cause === 'output_limit') assert.equal(d.stderrBytes, 12288);
    assert.doesNotMatch(JSON.stringify(d), /fixture|private|adjust|私/);
    return true;
  });
  assert.equal(existsSync(request.stateDir), false);
  assert.equal(effects.length, Number(initialized));
  assert.deepEqual(facts.map(x => x.phase), !initialized ? [] : scenario === 'before-echo'
    ? ['admitted', 'returned'] : ['admitted', 'returned', 'link']);
});

test('a failed cleanup action cannot be hidden by an earlier output limit', posix, async t => {
  const { exercise } = await fixture(t);
  const kill = process.kill.bind(process);
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid < 0 && signal === 'SIGTERM') {
      kill(pid, signal);
      throw Object.assign(new Error('sensitive diagnostic'), { code: 'EPERM' });
    }
    return kill(pid, signal);
  });
  await assert.rejects(exercise('after-echo', { maxOutputBytes: 8192 }), error => {
    const d = toolSessionTermination(error);
    assert.equal(d.cause, 'cleanup_failed');
    assert.equal(d.cleanup, 'unconfirmed');
    assert.ok(d.stdoutBytes + d.stderrBytes > d.limitBytes);
    assert.equal(validToolTermination({ ...d, cleanup: 'complete' }), false);
    return true;
  });
});

test('a copied run result loses termination provenance', posix, async t => {
  const { exercise } = await fixture(t);
  await assert.rejects(exercise('after-echo', { maxOutputBytes: 8192 },
    async (...args) => ({ ...await run(...args) })), error => {
    assert.equal(error.code, 'agent_failed');
    assert.equal(toolSessionTermination(error), undefined);
    return true;
  });
});

test('strict ACP checks the reviewed CLI and its login without a model request', posix, async t => {
  const { request, steps } = await fixture(t);
  const capabilities = strictToolCapabilities(target);
  assert.equal(capabilities.command, 'agy');
  assert.equal(capabilities.supported, true);
  assert.equal(capabilities.contract, 1);
  assert.equal(capabilities.recovery, true);
  const execution = plan({ ...request, strictTools: true, mcpServers: [{
    name: 'player', url: 'http://127.0.0.1:1/mcp', bearerTokenRef: 'LOCAL_TOOL_SESSION',
    enabledTools: tools.map(tool => tool.name),
  }] });
  for (const [fault, expected] of [
    ['none', ['passed', 'passed']], ['login', ['passed', 'failed']], ['version', ['failed', 'skipped']],
  ]) {
    const result = await probe(execution, { checkExecutable: true, checkLogin: true, env: { ACP_FAULT: fault } });
    assert.equal(result.ok, fault === 'none');
    assert.deepEqual(result.checks.map(check => check.status), expected);
    assert.doesNotMatch(JSON.stringify(result), /private-login-identity/);
  }
  assert.deepEqual(await steps(), ['version', 'login', 'version', 'login', 'version']);
});

test('strict ACP links one real loopback call and verifies an independent read without repeating the effect', posix, async t => {
  const { request, steps, effects, facts, deliveries, exercise } = await fixture(t);
  const result = await exercise('success');
  assert.deepEqual(result, {
    sessionId: 'fixture-session', names: ['adjust'], reads: 1, recovered: 0,
    notices: 0, recoveredNotices: 0, lateNotices: 0,
  });
  assert.deepEqual(effects, [{ name: 'adjust', args: { delta: -2 }, sessionId: result.sessionId }]);
  assert.deepEqual(facts.map(item => item.phase), ['admitted', 'returned', 'link']);
  assert.equal(facts[0].argsHash, toolArgumentsHash({ delta: -2 }));
  assert.equal(facts[2].outputHash, outputHash);
  assert.deepEqual(deliveries.map(item => item.phase), ['waiting', 'retrieved', 'waiting', 'retrieval_confirmed']);
  const [original, read, waiting, confirmed] = deliveries;
  assert.equal(original.deadlineMs, waiting.deadlineMs);
  assert.equal(read.originalIdHash, facts[0].nativeIdHash);
  assert.notEqual(read.nativeIdHash, read.originalIdHash);
  assert.notEqual(read.rpcIdHash, facts[0].rpcIdHash);
  assert.equal(read.outputHash, outputHash);
  assert.deepEqual(confirmed, { ...read, phase: 'retrieval_confirmed', recovered: false });
  assert.doesNotMatch(JSON.stringify({ facts, deliveries }), /private-result/);
  assert.deepEqual(await steps(), ['version', 'login', 'session', 'announce-adjust', 'send-adjust', 'echo-adjust',
    'announce-recover_result', 'send-recover_result', 'echo-recover_result', 'close']);
  assert.equal(existsSync(request.stateDir), false);
  assert.deepEqual(await readdir(request.workspace), []);
});

test('strict ACP confirms a lost result and a lost refusal together without repeating the effect', posix, async t => {
  const { steps, effects, facts, deliveries, exercise } = await fixture(t);
  const result = await exercise('joint-recovery');
  assert.deepEqual(result, {
    sessionId: 'fixture-session', names: ['adjust'], reads: 1, recovered: 1,
    notices: 0, recoveredNotices: 1, lateNotices: 0,
  });
  assert.deepEqual(effects, [{ name: 'adjust', args: { delta: -2 }, sessionId: result.sessionId }]);
  assert.deepEqual(facts.map(item => item.phase), ['admitted', 'returned']);
  assert.equal(facts[1].outputHash, outputHash);
  assert.deepEqual(deliveries.map(item => item.phase),
    ['waiting', 'not_executed', 'retrieved', 'waiting', 'retrieval_confirmed']);
  const [original, notice, read, waiting, confirmed] = deliveries;
  assert.equal(original.deadlineMs, waiting.deadlineMs);
  assert.equal(notice.argsHash, toolArgumentsHash({ delta: 5 }));
  assert.equal(read.originalIdHash, facts[0].nativeIdHash);
  assert.equal(read.noticeIdHash, notice.nativeIdHash);
  assert.equal(new Set([read.nativeIdHash, read.originalIdHash, read.noticeIdHash]).size, 3);
  assert.equal(read.originalOutputHash, outputHash);
  assert.equal(read.outputHash, notice.recoveryHash);
  assert.equal(read.outputHash, sha256(JSON.stringify({
    status: 'recovered_result',
    skipped: { tool: 'adjust', status: 'not_executed', reason: 'previous_result_unconfirmed' },
    previous: output,
  })));
  assert.deepEqual(confirmed, { ...read, phase: 'retrieval_confirmed', recovered: true, noticeRecovered: true });
  assert.deepEqual(await steps(), ['version', 'login', 'session', 'announce-adjust', 'send-adjust', 'lost-1',
    'announce-adjust', 'send-adjust', 'lost-2', 'announce-recover_result', 'send-recover_result',
    'echo-recover_result', 'close']);
});

for (const [fault, marker, calls] of [
  ['model', 'session', 0], ['effort', 'session', 0],
  ['wrong-cwd', 'announce-adjust', 0], ['builtin', 'announce-adjust', 0], ['foreign', 'announce-adjust', 0],
  ['permission', 'announce-adjust', 0], ['arguments', 'send-adjust', 0],
  ['result', 'echo-adjust', 1], ['content', 'echo-adjust', 1], ['read-result', 'echo-recover_result', 1],
]) {
  test('strict ACP rejects conflicting evidence: ' + fault, posix, async t => {
    const { request, steps, effects, facts, deliveries, exercise } = await fixture(t);
    await assert.rejects(exercise(fault), error => {
      assert.ok(error instanceof ToolSessionError);
      assert.notEqual(error.code, 'agent_timeout');
      if (fault === 'result') {
        assert.equal(error.code, 'unverified_agent_tools');
        assert.deepEqual(error.toolFailure, { firstCall: 'returned' });
      }
      assert.doesNotMatch(JSON.stringify(error), /private-result|private-login-identity/);
      return true;
    });
    assert.ok((await steps()).includes(marker), 'fixture must reach the injected conflict');
    assert.equal(effects.length, calls);
    const expected = calls ? ['admitted', 'returned'] : [];
    if (fault === 'read-result') expected.push('link');
    assert.deepEqual(facts.map(item => item.phase), expected);
    assert.ok(!deliveries.some(item => item.phase === 'retrieval_confirmed'));
    if (calls) assert.equal(deliveries.at(-1).phase, 'unconfirmed');
    assert.equal(existsSync(request.stateDir), false);
  });
}

for (const [scenario, firstCall, expected] of [
  ['no-title','unobserved',{ title:'missing', source:'mcp', envelope:'match', tool:'match' }],
  ['title-variant','unobserved',{ title:'unexpected', source:'mcp', server:'match', tool:'match' }],
  ['file-tool','unobserved',{ title:'unexpected', source:'file', server:'unknown', envelope:'invalid' }],
  ['outside','unobserved',{ title:'conflict', tool:'match' }],
  ['uncatalogued','unobserved',{ title:'canonical', tool:'outside' }],
  ['duplicate','linked',{ stage:'declaration', duplicateId:true, outstanding:0 }],
  ['builtin','unobserved',{ title:'canonical', source:'command' }],
  ['foreign','unobserved',{ title:'canonical', server:'different' }],
  ['bad-copy','unobserved',{ envelope:'conflict' }],
  ['permission','unobserved',{ stage:'permission', envelope:'match', declaration:'conflict' }],
  ['content','returned',{ stage:'update', source:'mcp', declaration:'match' }],
  ['after-link','linked',{ stage:'declaration', source:'file' }],
]) {
  test('strict ACP rejection reaches the session without private data: '+scenario, posix, async t => {
    const { effects, exercise, facts } = await fixture(t);
    await assert.rejects(exercise(scenario), e => {
      assert.ok(e instanceof ToolSessionError);
      assert.equal(e.code, 'agent_failed');
      assert.equal(e.toolFailure.firstCall, firstCall);
      const reason = e.toolFailure.rejection;
      assert.equal(reason?.stage, expected.stage ?? 'declaration');
      for (const [k,v] of Object.entries(expected)) assert.equal(reason[k],v,k);
      assert.doesNotMatch(JSON.stringify(e), /private-|fixture-|MCP Tool|adjust|Arguments|view_file/);
      return true;
    });
    assert.equal(effects.length, firstCall === 'unobserved' ? 0 : 1);
    assert.equal(facts.filter(x => x.phase==='link').length, firstCall === 'linked' ? 1 : 0);
  });
}

test('unbound, malformed or stale diagnostics are not attributed to a session failure', posix, async t => {
  const { request } = await fixture(t);
  const input = plan({ ...request, strictTools: true, mcpServers: [{
    name:'player', url:'http://127.0.0.1:1/mcp', bearerTokenRef:'LOCAL_TOOL_SESSION',
    enabledTools:tools.map(tool=>tool.name),
  }] });
  const context = {
    stage:'declaration', source:'other', title:'unexpected', server:'unknown',
    tool:'unknown', envelope:'invalid', declaration:'unknown', duplicateId:false, outstanding:0,
  };
  const { runId } = request;
  const diagnostic = c=>({ runId, type:'diagnostic', data:{code:'acp_tool_rejected', context:c} });
  const unfinished = createToolSession(input,{onDelivery:()=>{}});
  unfinished.event(diagnostic(context));
  assert.throws(()=>unfinished.finish({runId,planHash:input.planHash,status:'failed',exitCode:1}), e=>
    e instanceof ToolSessionError && e.code==='agent_failed' && !e.toolFailure?.rejection);
  const error='Antigravity ACP: Unknown or duplicate tool';
  for(const [events,cause=error] of [
    [[]],
    [[{...diagnostic(context),runId:undefined}]],
    [[diagnostic({...context,source:'private-unknown-field'})]],
    [[diagnostic({...context,secret:'private-secret'})]],
    [[diagnostic({...context,outstanding:-1})]],
    [[diagnostic(context),{runId,type:'message',data:{}}]],
    [[diagnostic(context)],'other failure'],
  ]){
    const session = createToolSession(input,{onDelivery:()=>{}});
    for(const item of events) session.event(item);
    session.event({runId,type:'failed',data:{error:cause}});
    assert.deepEqual(session.error.toolFailure,{firstCall:'unobserved'});
    assert.equal(session.capture(),null);
    assert.doesNotMatch(JSON.stringify(session.error),/private-/);
  }
});
