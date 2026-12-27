import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createToolSession, plan, run, runToolSession, validToolTrace, sha256 } from 'js-agent-runtime';
import { simulateCli, targets } from '../examples/inventory/simulator.mjs';

const request = target => ({
  target, runId: 'recovery', workspace: process.cwd(), prompt: 'inventory', timeoutMs: 180000,
  toolRecovery: { readTool: 'retrieve' },
});
const tools = ['apply', 'retrieve'].map(name => ({
  name, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}));
const first = { name: 'apply', id: 'a', args: {} };
const read = { name: 'retrieve', id: 'b', args: {} };
const next = { name: 'apply', id: 'c', args: {} };
const original = { count: 42, nested: ['private-value'] };
const json = JSON.stringify(original);

function exercise(target, scenario, options = {}, onPending) {
  const facts = [], deliveries = [], trace = [], effects = [];
  const output = structuredClone(original);
  const input = request(target);
  if (onPending) input.toolRecovery.onPending = onPending;
  const result = runToolSession(input, {
    tools, serverName: 'counter',
    handle(name) { effects.push(name); return output; },
    onDelivery: e => deliveries.push(e), onReceipt: e => facts.push(e),
    onTrace: e => trace.push(e), ...options,
  }, simulateCli(api => scenario({ ...api, output, effects, deliveries, facts, trace })));
  return { result, facts, deliveries, effects, trace };
}

for (const target of targets) {
  const adapter = target.harness.adapter;
  test(adapter + ' rejects bare, crossed, closed and reused recovery sessions before startup', async t => {
    const input = { ...request(target), strictTools: true, mcpServers: [
      { name: 'counter', url: 'http://127.0.0.1:12345/mcp', bearerTokenRef: 'LOCAL_TOOL_SESSION',
        enabledTools: tools.map(tool => tool.name) },
    ] };
    const execution = plan(input);
    const a = createToolSession(execution, { onDelivery() {} });
    const b = createToolSession(execution, { onDelivery() {} });
    t.after(() => { a.close(); b.close(); });
    let lookups = 0;
    // An invalid protected override is a stop before any I/O, even on a
    // regression. An unbound run must not even reach environment validation.
    const startup = { env: { HOME: 'forbidden' }, resolveCredential() { lookups++; } };
    const matched = { ...startup, signal: a.signal, onEvent: a.event };
    const denied = /unused matching session/;
    await assert.rejects(run(execution, startup), denied);
    await assert.rejects(run(execution, { ...startup, signal: a.signal }), denied);
    await assert.rejects(run(execution, { ...matched, onEvent: b.event }), denied);
    await assert.rejects(run(plan({ ...input, runId: 'different' }), matched), denied);
    b.close();
    await assert.rejects(run(execution, { ...startup, signal: b.signal, onEvent: b.event }), denied);
    await assert.rejects(run(execution, matched), /Protected environment/);
    await assert.rejects(run(execution, matched), denied);
    assert.equal(lookups, 0);
  });

  test(adapter + ' reads the last immutable result, verifies its own completion and releases one queued request', async () => {
    const r = exercise(target, async ({ native, call, output, effects, trace }) => {
      native(first);
      const text = await call(first);
      output.nested.length = 0;
      native(read);
      const copy = await call(read);
      assert.equal(copy, json);
      assert.equal(text, json);
      native(next);
      const held = call(next);
      for (let i = 0; i < 100 && trace.at(-1).phase !== 'queued'; i++) await delay(2);
      assert.equal(trace.at(-1).phase, 'queued');
      assert.deepEqual(effects, ['apply']);
      native(read, copy);
      native(read, copy);
      native(next, await held);
    });
    assert.deepEqual(await r.result, { sessionId: 'offline-session', names: ['apply', 'apply'], reads: 1, recovered: 1 });
    assert.deepEqual(r.effects, ['apply', 'apply']);
    assert.deepEqual(r.facts.map(e => e.phase), ['admitted', 'returned', 'admitted', 'returned', 'link']);
    assert.deepEqual(r.deliveries.map(e => e.phase), ['waiting', 'retrieved', 'waiting', 'retrieval_confirmed', 'waiting']);
    const [a, receipt, b, done] = r.deliveries;
    assert.equal(a.deadlineMs, b.deadlineMs);
    assert.equal(receipt.originalIdHash, a.nativeIdHash);
    assert.equal(receipt.nativeIdHash, b.nativeIdHash);
    assert.notEqual(a.nativeIdHash, b.nativeIdHash);
    assert.notEqual(receipt.rpcIdHash, r.facts[0].rpcIdHash);
    assert.equal(receipt.outputHash, sha256(json));
    assert.deepEqual(done, { ...receipt, phase: 'retrieval_confirmed', recovered: true });
    assert.ok(validToolTrace(r.trace, true));
    assert.doesNotMatch(JSON.stringify(r), /private-value/);
  });

  for (const order of ['before', 'during', 'after']) test(adapter + ' original arrives ' + order + ' reread', async () => {
    const r = exercise(target, async ({ native, call }) => {
      native(first);
      const text = await call(first);
      if (order === 'before') native(first, text);
      native(read);
      const copy = await call(read);
      if (order === 'during') native(first, text);
      native(read, copy);
      if (order === 'after') { native(first, text); native(first, text); }
    });
    const late = order === 'after';
    assert.equal((await r.result).recovered, Number(late));
    assert.equal(r.deliveries.filter(e => e.phase === 'late_completion').length, Number(late));
    assert.equal(r.facts.filter(e => e.phase === 'link').length, Number(!late));
    assert.deepEqual(r.effects, ['apply']);
  });

  test(adapter + ' 20/60/120 second delays stay in one run without a read or extra handler', async t => {
    const now = performance.now.bind(performance);
    let offset = 0;
    t.mock.method(performance, 'now', () => now() + offset);
    for (const ms of [20000, 60000, 120000]) {
      const r = exercise(target, async ({ native, call }) => {
        native(first);
        const text = await call(first);
        offset += ms;
        native(first, text);
      });
      assert.equal((await r.result).reads, 0);
      assert.deepEqual(r.effects, ['apply']);
      assert.equal(r.facts.at(-1).phase, 'link');
      assert.ok(r.trace.find(e => e.phase === 'completed').ms >= ms);
    }
  });

  for (const kind of ['wrong hash', 'conflicting late', 'second read', 'arguments', 'no original', 'read pending at exit']) {
    test(adapter + ' rejects ' + kind, async () => {
      const r = exercise(target, async ({ native, call }) => {
        if (kind === 'no original') return native(read);
        native(first);
        await call(first);
        if (kind === 'arguments') return native({ ...read, args: { id: 'a' } });
        native(read);
        const text = await call(read);
        if (kind === 'read pending at exit') return;
        native(read, kind === 'wrong hash' ? '{}' : text);
        if (kind === 'conflicting late') native(first, '{}');
        if (kind === 'second read') native({ ...read, id: 'd' });
      });
      await assert.rejects(r.result, e => ['return_mismatch', 'invalid_result_read', 'unpaired'].includes(e.detail));
      assert.ok(r.effects.length <= 1);
      assert.ok(r.facts.every(e => e.phase !== 'link'));
    });
  }
}

test('host cutoff emits independent evidence, with no reset by a read', async () => {
  const r = exercise(targets[0], async ({ native, call, signal }) => {
    native(first);
    await call(first);
    native(read);
    await call(read);
    native(next);
    const held = call(next).catch(() => {});
    if (!signal.aborted) await once(signal, 'abort');
    await held;
    native(read, json);
  }, { remainingMs: () => 300, onTrace: undefined });
  await assert.rejects(r.result, e => e.detail === 'completion_unconfirmed');
  const [a, , b, end] = r.deliveries;
  assert.equal(a.deadlineMs, b.deadlineMs);
  assert.equal(end.phase, 'unconfirmed');
  assert.equal(end.reason, 'deadline');
  assert.equal(end.boundary, 'host');
  assert.ok(end.ms >= end.deadlineMs);
  assert.deepEqual(r.effects, ['apply']);
});

test('an overdue native event cannot beat a blocked event loop', async t => {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    const text = await call(first);
    offset += 180001;
    native(first, text);
  });
  await assert.rejects(r.result, e => e.detail === 'completion_unconfirmed');
  assert.equal(r.deliveries.at(-1).boundary, 'run');
  assert.equal(r.facts.length, 2);
});

test('cancellation and failed persistence while confirming a read cannot admit a successor', async () => {
  for (const failure of ['cancel', 'throw', 'async']) {
    const controller = new AbortController();
    const r = exercise(targets[0], async ({ native, call }) => {
      native(first);
      await call(first);
      native(read);
      const text = await call(read);
      native(next);
      const held = call(next).catch(() => {});
      await delay(20);
      native(read, text);
      await held;
    }, { signal: controller.signal, onDelivery(e) {
      if (e.phase !== 'retrieval_confirmed') return;
      if (failure === 'cancel') controller.abort();
      if (failure === 'throw') throw new Error('failed storage');
      if (failure === 'async') return Promise.resolve();
    } });
    await assert.rejects(r.result);
    assert.deepEqual(r.effects, ['apply']);
  }
});

test('recovery requires a strict plan, exact catalog, sync sink and no other deadline mode', async () => {
  const input = request(targets[0]);
  assert.throws(() => plan(input), /requires strict/);
  const options = { tools, serverName: 'counter', handle() {} };
  const never = () => assert.fail('execution forbidden');
  await assert.rejects(runToolSession(input, options, never), /delivery sink/);
  await assert.rejects(runToolSession(input, { ...options, onDelivery() {}, completionTimeoutMs: 1 }, never), /delivery sink/);
  await assert.rejects(runToolSession(input, { ...options, tools: tools.slice(0, 1), onDelivery() {} }, never), /dedicated/);
});

test('a cancelled read cannot arm a new wait after its admission receipt', async () => {
  const controller = new AbortController();
  const phases = [];
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
    native(read);
    await call(read);
  }, { signal: controller.signal, onDelivery(e) {
    phases.push(e.phase);
    if (e.phase === 'retrieved') controller.abort();
  } });
  await assert.rejects(r.result);
  assert.deepEqual(phases, ['waiting', 'retrieved', 'unconfirmed']);
  assert.deepEqual(r.effects, ['apply']);
});

test('revocation during the host clock sample cannot publish a fresh wait', async () => {
  const controller = new AbortController();
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
  }, { signal: controller.signal, remainingMs() { controller.abort(); return 1000; } });
  await assert.rejects(r.result);
  assert.deepEqual(r.deliveries, []);
  assert.deepEqual(r.effects, ['apply']);
});

test('a recovery tool cannot shadow a catalog operation with parameters', async () => {
  let entered = false;
  const bad = { name: 'retrieve', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
  await assert.rejects(runToolSession(request(targets[0]), {
    serverName: 'counter', tools: [tools[0], bad], handle() {}, onDelivery() {},
  }, async () => { entered = true; throw new Error('executor started'); }), /empty|zero-argument/);
  assert.equal(entered, false);
});


for (const stop of ['link', 'retrieval_confirmed']) test('revoke inside ' + stop + ' does not contradict a confirmed receipt', async () => {
  const controller = new AbortController();
  const phases = [];
  function save(e) {
    phases.push(e.phase);
    if (e.phase === stop) controller.abort();
  }
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    const value = await call(first);
    if (stop === 'link') native(first, value);
    else { native(read); native(read, await call(read)); }
  }, { signal: controller.signal, onDelivery: save, onReceipt: save });
  await assert.rejects(r.result);
  assert.equal(phases.at(-1), stop);
  assert.deepEqual(r.effects, ['apply']);
});

test('a rejected clock promise cannot authorize a wait or leak an unhandled rejection', async () => {
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
  }, { remainingMs: async () => { throw new Error('invalid async clock'); } });
  await assert.rejects(r.result, { code: 'agent_receipt_failed' });
  assert.deepEqual(r.deliveries, []);
  await delay(5);
});

const declined = { ...next, id: 'private-skipped' };
const withNotice = (target, scenario, options) => exercise(target, scenario, options, 'request_read');
for (const target of targets) {
  const adapter = target.harness.adapter;
  for (const arrival of ['missing', 'before_rpc', 'before_echo', 'after_echo', 'after_read']) {
    test(adapter + ' pending notice, original ' + arrival, { timeout: 5000 }, async () => {
      const direct = arrival === 'before_rpc';
      const recovered = ['missing', 'after_read'].includes(arrival);
      const r = withNotice(target, async ({ native, call, effects, deliveries }) => {
        native(first);
        const value = await call(first);
        native(declined);
        if (direct) native(first, value);
        const answer = await call(declined);
        if (direct) {
          assert.equal(answer, value);
          native(declined, answer);
          return;
        }
        assert.deepEqual(effects, ['apply']);
        const notice = JSON.parse(answer);
        assert.equal(notice.status, 'not_executed');
        assert.equal(notice.readTool, 'retrieve');
        assert.equal(notice.reason, 'previous_result_unconfirmed');
        assert.doesNotMatch(answer, /private/);
        if (arrival === 'before_echo') native(first, value);
        native(declined, answer);
        native(declined, answer);
        if (arrival === 'after_echo') native(first, value);
        if (arrival !== 'after_echo') {
          native(read);
          const copy = await call(read);
          assert.equal(copy, json);
          native(read, copy);
          if (arrival === 'after_read') native(first, value);
          const windows = deliveries.filter(d => d.phase === 'waiting');
          assert.equal(windows[0].deadlineMs, windows[1].deadlineMs);
        }
        const a = deliveries.find(d => d.phase === 'not_executed');
        const b = deliveries.find(d => d.phase === 'notice_confirmed');
        assert.deepEqual(b, { ...a, phase: 'notice_confirmed' });
        assert.equal(a.originalIdHash, deliveries[0].nativeIdHash);
        assert.equal(a.outputHash, sha256(answer));
        assert.notEqual(a.nativeIdHash, a.originalIdHash);
        assert.deepEqual(effects, ['apply']);
        native(next);
        native(next, await call(next));
      });
      const summary = await r.result;
      assert.equal(summary.notices, Number(!direct));
      assert.equal(summary.recovered, Number(recovered));
      assert.deepEqual(summary.names, ['apply', 'apply']);
      assert.deepEqual(r.effects, summary.names);
      assert.equal(r.facts.filter(f => f.phase === 'admitted').length, 2);
      assert.equal(r.facts.filter(f => f.phase === 'link').length, recovered ? 1 : 2);
      assert.ok(validToolTrace(r.trace, true));
      assert.doesNotMatch(JSON.stringify([r.facts, r.deliveries, r.trace]), /private/);
    });
  }
}

for (const fault of ['changed', 'no_echo', 'repeat', 'another_read', 'lost_read', 'deadline', 'late_direct']) {
  test('never authorize through a pending notice with ' + fault, { timeout: 5000 }, async () => {
    const r = withNotice(targets[0], async ({ native, call, signal }) => {
      native(first);
      const value = await call(first);
      native(declined);
      const notice = await call(declined);
      if (fault === 'changed') return native(declined, value);
      if (fault === 'no_echo') return native(read);
      if (fault === 'late_direct') native(first, value);
      if (['deadline', 'late_direct'].includes(fault)) {
        if (!signal.aborted) await once(signal, 'abort');
        return;
      }
      native(declined, notice);
      if (fault === 'repeat') return native(next);
      native(read);
      const copy = await call(read);
      if (fault === 'lost_read') return native(next);
      native(read, copy);
      native({ ...read, id: 'extra' });
    }, { remainingMs: () => ['deadline', 'late_direct'].includes(fault) ? 180 : 3000 });
    await assert.rejects(r.result, e => e.detail === ({
      changed: 'return_mismatch', no_echo: 'overlap_limit', repeat: 'invalid_result_read',
      another_read: 'invalid_result_read', lost_read: 'invalid_result_read',
      deadline: 'completion_unconfirmed', late_direct: 'notice_unconfirmed',
    })[fault]);
    assert.deepEqual(r.effects, ['apply']);
    assert.equal(r.facts.filter(x => x.phase === 'admitted').length, 1);
  });
}

test('notice receipts are synchronous barriers, including cancellation inside a sink', async () => {
  for (const phase of ['not_executed', 'notice_confirmed']) for (const mode of ['cancel', 'throw', 'async']) {
    const controller = new AbortController();
    const r = withNotice(targets[0], async ({ native, call }) => {
      native(first); await call(first);
      native(declined); native(declined, await call(declined));
      native(read);
    }, { signal: controller.signal, onDelivery(d) {
      if (d.phase !== phase) return;
      if (mode === 'cancel') controller.abort();
      if (mode === 'throw') throw Error('fixture');
      if (mode === 'async') return Promise.resolve();
    } });
    await assert.rejects(r.result);
    assert.deepEqual(r.effects, ['apply']);
    assert.equal(r.trace.filter(t => t.phase === 'started').length, 2);
  }
  const invalid = exercise(targets[0], assert.fail, {}, 'assume_done');
  await assert.rejects(invalid.result, /onPending/);
});

// No business request may be used as a substitute for a recovery read.
// Each adapter uses its own decoder and the real, private HTTP endpoint.
const joint = (target, scenario, options) => exercise(target, scenario, options, 'recover_notice');
const wrapped = {
  status: 'recovered_result',
  skipped: { tool: 'apply', status: 'not_executed', reason: 'previous_result_unconfirmed' },
  previous: original,
};
for (const target of targets) {
  const adapter = target.harness.adapter;
  for (const arrival of ['none', 'original_first', 'before_rpc', 'both_in_flight', 'late', 'reverse_late']) {
    test(adapter + ' binds a read to the original and its pending notice: ' + arrival, async () => {
      let samples = 0;
      const r = joint(target, async ({ native, call, output, effects, deliveries }) => {
        native(first);
        const value = await call(first);
        output.nested[0] = 'not the frozen value';
        native(declined);
        const notice = await call(declined);
        if (arrival === 'original_first') native(first, value);
        native(read);
        if (arrival === 'before_rpc') native(declined, notice);
        const copy = await call(read);
        assert.deepEqual(JSON.parse(copy), wrapped);
        assert.equal(JSON.stringify(JSON.parse(copy).previous), value);
        assert.deepEqual(effects, ['apply']);
        if (arrival === 'both_in_flight') { native(declined, notice); native(first, value); }
        native(read, copy);
        native(read, copy);
        assert.deepEqual(effects, ['apply']);
        const waiting = deliveries.filter(d => d.phase === 'waiting');
        assert.equal(waiting.length, 2);
        assert.equal(waiting[0].deadlineMs, waiting[1].deadlineMs);
        assert.equal(waiting[0].boundary, waiting[1].boundary);
        assert.equal(samples, 1);
        const pending = deliveries.find(d => d.phase === 'not_executed');
        const received = deliveries.find(d => d.phase === 'retrieved');
        const confirmed = deliveries.find(d => d.phase === 'retrieval_confirmed');
        assert.equal(pending.recoveryHash, sha256(copy));
        assert.equal(pending.outputHash, sha256(notice));
        assert.equal(received.outputHash, pending.recoveryHash);
        assert.equal(received.originalOutputHash, sha256(value));
        assert.equal(received.originalIdHash, pending.originalIdHash);
        assert.equal(received.noticeIdHash, pending.nativeIdHash);
        assert.equal(new Set([received.nativeIdHash, received.noticeIdHash, received.originalIdHash]).size, 3);
        assert.deepEqual(confirmed, { ...received, phase: 'retrieval_confirmed',
          recovered: !['original_first', 'both_in_flight'].includes(arrival),
          noticeRecovered: !['before_rpc', 'both_in_flight'].includes(arrival) });
        native(next);
        const fresh = await call(next);
        if (arrival === 'late') { native(first, value); native(declined, notice); native(declined, notice); }
        if (arrival === 'reverse_late') { native(declined, notice); native(first, value); }
        native(next, fresh);
      }, { remainingMs() { samples++; return 30000; } });
      const summary = await r.result;
      assert.equal(summary.notices + summary.recoveredNotices, 1);
      assert.equal(summary.reads, 1);
      assert.equal(summary.lateNotices, Number(arrival.endsWith('late')));
      assert.equal(summary.notices, r.deliveries.filter(d => d.phase === 'notice_confirmed').length);
      assert.equal(summary.lateNotices, r.deliveries.filter(d => d.phase === 'late_notice').length);
      assert.equal(summary.recovered + r.facts.filter(f => f.phase === 'link').length, 2);
      assert.deepEqual(summary.names, ['apply', 'apply']);
      assert.deepEqual(r.effects, summary.names);
      assert.equal(r.facts.filter(f => f.phase === 'admitted').length, 2);
      assert.equal(samples, 2);
      assert.ok(validToolTrace(r.trace, true));
      assert.doesNotMatch(JSON.stringify([r.facts, r.deliveries, r.trace]), /private/);
    });
  }

  test(adapter + ' confirmed notice still uses the plain snapshot in recover_notice', async () => {
    const r = joint(target, async ({ native, call }) => {
      native(first);
      const value = await call(first);
      native(declined);
      native(declined, await call(declined));
      native(read);
      const copy = await call(read);
      assert.equal(copy, value);
      native(read, copy);
    });
    const summary = await r.result;
    assert.equal(summary.notices, 1);
    assert.equal(summary.recoveredNotices, 0);
    assert.equal(summary.recovered, 1);
    assert.deepEqual(r.effects, ['apply']);
  });

  for (const fault of ['ordinary', 'wrong_args', 'read_unconfirmed', 'forged_read', 'changed_notice',
    'changed_original', 'another_read', 'late_conflict', 'lost_read_echo', 'terminal_without_read']) {
    test(adapter + ' rejects unproven joint delivery: ' + fault, async () => {
      const r = joint(target, async ({ native, call }) => {
        native(first);
        const value = await call(first);
        native(declined);
        await call(declined);
        if (fault === 'terminal_without_read') return native(first, value);
        if (fault === 'ordinary') return native(next);
        if (fault === 'wrong_args') return native({ ...read, args: { retry: true } });
        native(read);
        const copy = await call(read);
        if (fault === 'read_unconfirmed') return native(next);
        if (fault === 'lost_read_echo') return;
        if (fault === 'forged_read') return native(read, value);
        if (fault === 'changed_notice') return native(read, copy.replace('not_executed', 'executed'));
        if (fault === 'changed_original') return native(read, copy.replace('42', '43'));
        native(read, copy);
        if (fault === 'late_conflict') return native(declined, value);
        native({ ...read, id: 'extra' });
      });
      await assert.rejects(r.result, error => {
        assert.equal(error.code, 'unverified_agent_tools');
        assert.ok(validToolTrace(error.diagnostic.trace));
        return true;
      });
      if (['ordinary', 'read_unconfirmed'].includes(fault)) assert.ok(r.trace.some(t => t.phase === 'blocked_operation'));
      if (['wrong_args', 'another_read'].includes(fault)) assert.ok(r.trace.some(t => t.phase === 'blocked_read'));
      assert.deepEqual(r.effects, ['apply']);
      assert.equal(r.facts.filter(f => f.phase === 'admitted').length, 1);
    });
  }
}

test('joint recovery never renews authority or crosses a failed delivery barrier', { timeout: 8000 }, async () => {
  for (const scenario of ['deadline', 'throw', 'async', 'cancel']) {
    const controller = new AbortController();
    let clocks = 0;
    const r = joint(targets[0], async ({ native, call, signal }) => {
      native(first); await call(first);
      native(declined); await call(declined);
      native(read);
      const copy = await call(read);
      if (scenario === 'deadline' && !signal.aborted) await once(signal, 'abort');
      native(read, copy);
      native(next);
    }, {
      signal: controller.signal, remainingMs() { clocks++; return scenario === 'deadline' ? 400 : 3000; },
      onDelivery(e) {
        if (e.phase !== 'retrieval_confirmed') return;
        if (scenario === 'cancel') controller.abort();
        if (scenario === 'throw') throw Error('storage unavailable');
        if (scenario === 'async') return Promise.resolve();
      },
    });
    await assert.rejects(r.result, e => scenario !== 'deadline' || e.detail === 'completion_unconfirmed');
    assert.deepEqual(r.effects, ['apply']);
    assert.equal(clocks, 1);
  }
});

for (const target of targets) {
  test(target.harness.adapter + ' reports a confirmed read separately after a later failure', async () => {
    const r = exercise(target, async ({ native, call }) => {
      native(first);
      await call(first);
      native(read);
      native(read, await call(read));
      // Leave the next operation without a completion at terminal.
      native(next);
    });
    await assert.rejects(r.result, e => {
      assert.deepEqual(e.toolFailure, { firstCall:'recovered' });
      return true;
    });
    assert.deepEqual(r.effects, ['apply']);
    assert.ok(!r.facts.some(r=>r.phase==='link'));
  });
}
