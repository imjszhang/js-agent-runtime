import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { plan, probe, run } from '../dist/index.js';
import { prepareAcpHome } from '../dist/antigravity-acp.js';

const options = { skip: process.platform === 'win32' && 'ACP requires POSIX' };
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'strict-agy-login-'));
  const original = process.env.HOME;
  process.env.HOME = join(root, 'user');
  t.after(async () => {
    if (original === undefined) delete process.env.HOME;
    else process.env.HOME = original;
    await rm(root, { recursive: true, force: true });
  });
  const login = join(process.env.HOME, '.gemini', 'antigravity-cli');
  await mkdir(login, { recursive: true });
  const seed = join(login, 'antigravity-oauth-token');
  await writeFile(seed, 'fixture-only', { mode: 0o600 });
  await writeFile(join(login, 'settings.json'), 'private-settings');
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const env = { PATH: root, AUDIT: join(root, 'audit'), VERSION: '1.6.4', STATUS: '0' };
  await writeFile(join(root, 'agy'), `#!/bin/sh
echo "$* $HOME" >> "$AUDIT"
test "$HOME" = "$USERPROFILE" || exit 2
test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = true || exit 7
test -z "$JS_AGENT_RUNTIME_MCP_TOKEN_0$GEMINI_API_KEY" || exit 3
store="$HOME/.gemini/antigravity-cli"
if test "$*" = "--version"; then
  test ! -e "$store/antigravity-oauth-token" || exit 4
  echo "$VERSION"
  exit 0
fi
test "$*" = "login --status" && test "$TMPDIR" = "$HOME/" || exit 5
test -f "$store/antigravity-oauth-token" && test ! -L "$store/antigravity-oauth-token" && test ! -e "$store/settings.json" || exit 6
echo probe-refreshed > "$store/antigravity-oauth-token"
echo 'private-login@example.invalid'
echo 'private-diagnostic' >&2
exit "$STATUS"
`, { mode: 0o700 });
  const request = {
    runId: 'check-login', workspace, prompt: 'not sent', timeoutMs: 10_000, strictTools: true,
    target: { name: 'helium', harness: { adapter: 'antigravity', executable: 'agy', permission: 'read-only' },
      backend: { auth: 'agy-login', model: 'gemini-helium-medium' } },
    mcpServers: [{ name: 'local', enabledTools: ['check'], url: 'http://127.0.0.1:1/mcp', bearerTokenRef: 'PROBE_ONLY' }],
  };
  return { env, request, seed, root, audit: async () => (await readFile(env.AUDIT, 'utf8')).trim().split('\n') };
}

test('strict Antigravity checks the reviewed version before isolated, private login metadata', options, async t => {
  const { env, request, audit, seed } = await fixture(t);
  const execution = plan(request);
  assert.equal((await probe(execution)).ok, true);
  assert.equal(existsSync(env.AUDIT), false);
  for (const status of ['0', '1']) {
    const result = await probe(execution, { checkLogin: true, env: { ...env, STATUS: status } });
    assert.equal(result.ok, status === '0');
    assert.deepEqual(result.checks.map(c => c.status), ['passed', status === '0' ? 'passed' : 'failed']);
    assert.doesNotMatch(JSON.stringify(result), /private-|example\.invalid/);
  }
  const rows = await audit();
  assert.equal(await readFile(seed, 'utf8'), 'fixture-only');
  assert.equal(rows.length, 4);
  for (const [i, line] of rows.entries()) {
    const prefix = i % 2 ? 'login --status ' : '--version ';
    assert.ok(line.startsWith(prefix));
    assert.equal(existsSync(line.slice(prefix.length)), false);
  }
});

test('absent or unsafe ACP logins stop before login, tool credentials and provider startup', options, async t => {
  const { env, request, audit, root, seed } = await fixture(t);
  const other = join(root, 'protected');
  await writeFile(other, 'private-fixture', { mode: 0o600 });
  for (const make of [
    async () => {},
    () => symlink(other, seed),
    () => link(other, seed),
    () => mkdir(seed),
    () => writeFile(seed, '', { mode: 0o600 }),
    async () => { await writeFile(seed, 'private-fixture'); await chmod(seed, 0o644); },
  ]) {
    await rm(seed, { recursive: true, force: true });
    await make();
    const execution = plan(request);
    const login = await probe(execution, { env, checkLogin: true });
    assert.equal(login.ok, false);
    assert.match(login.checks.at(-1).message, /file-based Antigravity login/);
    let resolved = false;
    const result = await run(execution, { env, resolveCredential() { resolved = true; } });
    assert.equal(result.status, 'failed');
    assert.match(result.error, /file-based Antigravity login/);
    assert.doesNotMatch(JSON.stringify([result, login]), /private-fixture|antigravity-oauth-token/);
    assert.equal(resolved, false);
    assert.equal(existsSync(execution.stateDir), false);
    assert.equal(await readFile(other, 'utf8'), 'private-fixture');
  }
  assert.ok((await audit()).every(row => row.startsWith('--version ')));
});

test('an unreviewed Antigravity version blocks strict login only', options, async t => {
  const { env, request, audit } = await fixture(t);
  env.VERSION = '1.6.4-preview';
  const checks = { checkExecutable: true, checkLogin: true, env };
  const result = await probe(plan(request), checks);
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.map(c => c.status), ['failed', 'skipped']);
  const { strictTools, ...ordinary } = request;
  const normal = await probe(plan(ordinary), checks);
  assert.equal(normal.ok, true);
  assert.deepEqual(normal.checks.map(c => c.status), ['passed', 'skipped']);
  assert.equal((await audit()).some(line => line.startsWith('login ')), false);
});

test('concurrent ACP homes isolate both in-place refresh and atomic replacement', options, async t => {
  const { root, request, seed } = await fixture(t);
  const [first, second] = await Promise.all(['first', 'second'].map(async name => {
    const home = join(root, name);
    await mkdir(home, { mode: 0o700 });
    await prepareAcpHome(home, request.workspace);
    return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  }));
  await writeFile(first, 'rotated-A');
  assert.equal(await readFile(second, 'utf8'), 'fixture-only');
  await writeFile(second + '.new', 'rotated-B', { mode: 0o600 });
  await rename(second + '.new', second);
  assert.equal(await readFile(first, 'utf8'), 'rotated-A');
  assert.equal(await readFile(second, 'utf8'), 'rotated-B');
  assert.equal(await readFile(seed, 'utf8'), 'fixture-only');
});

test('login staging refuses redirected directories and overlapping sources', options, async t => {
  const { root, request, seed } = await fixture(t);
  const dest = join(root, 'dest');
  const cache = join(process.env.HOME, '.gemini');
  await mkdir(dest, { mode: 0o700 });
  await symlink(cache, join(dest, '.gemini'));
  await assert.rejects(prepareAcpHome(dest, request.workspace), /file-based Antigravity login/);
  assert.equal(await readFile(seed, 'utf8'), 'fixture-only');
  await rm(join(dest, '.gemini'));
  await assert.rejects(prepareAcpHome(dest, cache), /file-based Antigravity login/);
  await rename(cache, cache + '-moved');
  await symlink(cache + '-moved', cache);
  await assert.rejects(prepareAcpHome(dest, request.workspace), /file-based Antigravity login/);
  assert.equal(existsSync(join(dest, '.gemini')), false);
});

test('strict run repeats Antigravity metadata checks before resolving any MCP token', options, async t => {
  const { env, request, audit } = await fixture(t);
  let resolved = false;
  for (const [version, status, reason] of [['1.6.5', '0', /1\.6\.4/], ['1.6.4', '1', /cached login/]]) {
    const result = await run(plan(request), {
      env: { ...env, VERSION: version, STATUS: status }, resolveCredential() { resolved = true; },
    });
    assert.equal(result.status, 'failed');
    assert.match(result.error, reason);
    assert.doesNotMatch(JSON.stringify(result), /private-|example\.invalid/);
    assert.equal(resolved, false);
  }
  assert.deepEqual((await audit()).map(row => row.split(' ')[0]), ['--version', '--version', 'login']);
});
