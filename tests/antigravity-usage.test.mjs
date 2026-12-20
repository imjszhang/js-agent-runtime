import test from 'node:test';
import assert from 'node:assert/strict';
import { AntigravityUsage } from '../dist/antigravity-usage.js';

const usage = { inputTokens: 110, outputTokens: 30, totalTokens: 140, cachedReadTokens: 35,
  cachedWriteTokens: 20, thoughtTokens: 11 };
const update = turnUsage => ({ sessionUpdate: 'usage_update', _meta: { antigravity: { turnUsage } } });
const expected = { inputTokens: 110, outputTokens: 30, totalTokens: 140, cachedInputTokens: 35,
  cachedWriteTokens: 20, reasoningTokens: 11 };

test('cache reads, writes and thoughts remain subsets, including explicit zero', () => {
  const turn = new AntigravityUsage();
  assert.deepEqual(turn.finish(usage), expected);
  assert.deepEqual(turn.finish({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: null,
      cachedWriteTokens: null, reasoningTokens: null });
});

test('invalid totals, bounds, types and incomplete terminal counters stay unknown', () => {
  const turn = new AntigravityUsage();
  for (const value of [null, undefined, [], '140', {}, { totalTokens: 140 },
    { ...usage, totalTokens: undefined }, { ...usage, totalTokens: 139 },
    { ...usage, cachedReadTokens: 91 }, { ...usage, thoughtTokens: 31 },
    { inputTokens: 1e12 - 1, outputTokens: 1, totalTokens: 1e12 }]) assert.equal(turn.finish(value), null);
  for (const key of Object.keys(usage)) {
    for (const value of [-1, 0.5, false, '1', Infinity, NaN, 2 ** 53, [], {}])
      assert.equal(turn.finish({ ...usage, [key]: value }), null);
  }
});

test('only overlapping fields corroborate a terminal result, updates never fill a gap', () => {
  const turn = new AntigravityUsage();
  turn.observe(update(usage));
  assert.equal(turn.finish(null), null);
  assert.deepEqual(turn.finish({ ...usage, cachedWriteTokens: undefined }), { ...expected, cachedWriteTokens: null });
  for (const change of [{ cachedReadTokens: 36 }, { cachedWriteTokens: 22 }, { thoughtTokens: 12 },
    { inputTokens: 111, outputTokens: 29 }, { inputTokens: 112, totalTokens: 142 }])
    assert.equal(turn.finish({ ...usage, ...change }), null);
  turn.observe({ ...update({ ...usage, thoughtTokens: 2 }), sessionUpdate: 'other' });
  turn.observe(update(null));
  assert.deepEqual(turn.finish(usage), expected);
});

test('a cached native tool turn normalizes disjoint input once and keeps thought tokens inside output', () => {
  const actual = { inputTokens: 16085, outputTokens: 481, cachedReadTokens: 10906,
    cachedWriteTokens: 0, thoughtTokens: 400, totalTokens: 27472 };
  const turn = new AntigravityUsage();
  turn.observe(update(actual));
  turn.observe(update(actual));
  const measured = turn.finish(actual);
  assert.deepEqual(measured, { inputTokens: 26991, outputTokens: 481, cachedInputTokens: 10906,
    cachedWriteTokens: 0, reasoningTokens: 400, totalTokens: 27472 });
  assert.equal(measured.inputTokens - measured.cachedInputTokens + measured.outputTokens, 16566);
  assert.equal(turn.finish({ ...actual, totalTokens: 27471 }), null);
  assert.equal(turn.finish({ ...actual, cachedWriteTokens: undefined }), null);
  assert.equal(turn.finish({ ...actual, totalTokens: 27872 }), null);
  assert.deepEqual(new AntigravityUsage().finish({ ...usage, inputTokens: 55 }), expected);
  assert.deepEqual(new AntigravityUsage().finish({ ...usage, inputTokens: 0, totalTokens: 85 }),
    { ...expected, inputTokens: 55, totalTokens: 85 });
});
