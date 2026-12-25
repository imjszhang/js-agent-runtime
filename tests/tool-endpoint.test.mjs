import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { request } from "node:http";
import test from "node:test";
import { openToolEndpoint } from "../dist/tool-endpoint.js";

const catalog = () => [{ name: "measure", description: "Sample a quantity",
  inputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"] } }];
const protocolVersion = "2025-06-18";
const rpc = (id, method, params) => ({ jsonrpc: "2.0", method, id, params });
const init = rpc(0, "initialize", { protocolVersion });
const call = (id, args = { value: 1 }, name = "measure") => rpc(id, "tools/call", { name, arguments: args });

async function fixture(t, options = {}) {
  const endpoint = await openToolEndpoint({ tools: catalog(), handle: (_, args) => args, ...options });
  t.after(endpoint.close);
  const headers = { authorization: "Bearer " + endpoint.token, "content-type": "application/json" };
  function send(body, extra = {}, method = "POST") {
    return new Promise((resolve, reject) => {
      const req = request(endpoint.url, { method, headers: { ...headers, ...extra }, agent: false }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, session: res.headers["mcp-session-id"],
          text: Buffer.concat(chunks).toString() }));
      });
      req.on("error", reject);
      req.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  }
  async function connect() {
    const first = await send(init);
    assert.equal(first.status, 200);
    assert.ok(first.session);
    Object.assign(headers, { "mcp-session-id": first.session, "mcp-protocol-version": protocolVersion });
    assert.equal((await send(rpc(undefined, "notifications/initialized"))).status, 202);
    return JSON.parse(first.text).result;
  }
  return { endpoint, headers, send, connect };
}

test("generic schemas are snapshotted, fractional arguments work and server identity is configurable", async t => {
  const tools = catalog();
  const { send, connect, endpoint } = await fixture(t, { tools, serverName: "sensor" });
  tools[0].name = "other";
  tools[0].inputSchema.properties.value.type = "integer";
  assert.equal(new URL(endpoint.url).hostname, "127.0.0.1");
  assert.equal((await connect()).serverInfo.name, "sensor");
  assert.deepEqual(JSON.parse((await send(rpc(1, "tools/list"))).text).result.tools, catalog());
  const args = { value: 1.25, note: "x:y" };
  const response = JSON.parse((await send(call("sample", args))).text);
  assert.deepEqual(JSON.parse(response.result.content[0].text), args);
  assert.equal((await send(call(2, {}, "other"))).status, 403);
  assert.equal((await send(undefined, {}, "DELETE")).status, 204);
  assert.equal((await send(call(3))).status, 404);
});

test("invalid catalog, body limit or cancelled signal never starts a server", async () => {
  const options = { tools: catalog(), handle: () => true };
  await assert.rejects(openToolEndpoint({ ...options, tools: [...catalog(), ...catalog()] }), /catalog/);
  await assert.rejects(openToolEndpoint({ ...options, maxBodyBytes: 0 }), TypeError);
  await assert.rejects(openToolEndpoint({ ...options, signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("unauthenticated requests never revoke the valid session, invalid authenticated calls do", async t => {
  let rejected = 0, admitted = 0;
  const { send, connect } = await fixture(t, { reject: () => rejected++, handle: () => ++admitted });
  assert.equal((await send(init, { host: "localhost" })).status, 403);
  assert.equal((await send(init, { origin: "https://example.invalid" })).status, 403);
  assert.equal((await send(init, { authorization: "Bearer invalid" })).status, 401);
  assert.equal((await send(undefined, {}, "GET")).status, 405);
  assert.equal((await connect()).serverInfo.name, "js-agent-runtime");
  assert.equal((await send(call(1), { "mcp-session-id": "invalid" })).status, 404);
  assert.equal((await send(call(1), { "mcp-protocol-version": "invalid" })).status, 404);
  assert.equal(rejected, 0);
  assert.equal((await send(call(1, {}, "missing"))).status, 403);
  await assert.rejects(send(call(2)));
  assert.equal(rejected, 1);
  assert.equal(admitted, 0);
});

test("invalid JSON, ambiguous keys, invalid IDs and opt-in integer and body limits fail before dispatch", async t => {
  let admitted = 0;
  const { connect, send } = await fixture(t, { integersOnly: true, maxBodyBytes: 256, handle: () => ++admitted });
  await connect();
  const duplicate = JSON.stringify(call(1)).replace('"value":1', '"value":1,"\\u0076alue":2');
  for (const body of [duplicate, Buffer.from([255]), [], null, call(1.5), call(1, { value: 1.5 }),
    call(2, { value: Number.MAX_SAFE_INTEGER + 1 }), call(3, null), call(4, [])]) {
    assert.equal((await send(body)).status, 400);
  }
  assert.equal((await send(call(5, { note: "a".repeat(256) }))).status, 413);
  assert.equal(admitted, 0);
  assert.equal((await send(call(6))).status, 200);
  assert.equal(admitted, 1);
});

test("slow POST retains the ticket observed when the headers arrived", { timeout: 5000 }, async t => {
  let ticket = null, started, captured;
  const ready = new Promise(resolve => started = resolve);
  const { connect, endpoint, headers } = await fixture(t, {
    capture: () => { if (ticket) started(); return ticket; },
    handle: (name, args, id, key) => { captured = [name, args, id, key]; return true; }
  });
  await connect();
  ticket = "first";
  const req = request(endpoint.url, { headers, method: "POST", agent: false });
  const response = once(req, "response");
  req.flushHeaders();
  await ready;
  ticket = "later";
  req.end(JSON.stringify(call("request")));
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(captured, ["measure", { value: 1 }, "request", "first"]);
});

test("parallel calls and replays cannot run, abort drains admitted work", { timeout: 5000 }, async t => {
  let started, finish, count = 0;
  const controller = new AbortController();
  const ready = new Promise(resolve => started = resolve);
  const gate = new Promise(resolve => finish = resolve);
  const { send, connect, endpoint } = await fixture(t, { signal: controller.signal,
    handle: async () => { count++; started(); await gate; return true; } });
  await connect();
  const pending = send(call(1)).catch(() => null);
  await ready;
  try {
    for (const id of [1, 2]) assert.equal((await send(call(id))).status, 409);
    controller.abort();
    let closed = false;
    endpoint.close().then(() => { closed = true; });
    await assert.rejects(send(call(3)));
    assert.equal(closed, false);
  } finally { finish(); }
  await Promise.all([pending, endpoint.close(), endpoint.close()]);
  assert.equal(count, 1);
});

test("exceptions and transport credentials never appear in tool results", async t => {
  const { connect, send, endpoint, headers } = await fixture(t, { handle: (_, args, id) => {
    if (id === 1) throw Error("sensitive");
    return id === 2 ? endpoint.token : headers["mcp-session-id"];
  } });
  await connect();
  for (const id of [1, 2, 3]) {
    const { text } = await send(call(id));
    assert.deepEqual(JSON.parse(text).result, { isError: true, content: [{ type: "text", text: "Tool failed" }] });
    assert.equal((await send(call(id))).status, 409);
  }
});

test("a lost reply revokes a strict session even while the tool is waiting", { timeout: 5000 }, async t => {
  let started, finish, revoke;
  const ready = new Promise(resolve => started = resolve);
  const gate = new Promise(resolve => finish = resolve);
  const revoked = new Promise(resolve => revoke = resolve);
  const { endpoint, headers, connect, send } = await fixture(t, {
    handle: async () => { started(); await gate; return true; },
    reject: reason => { revoke(reason); throw Error("an observer cannot prevent shutdown"); }
  });
  await connect();
  const req = request(endpoint.url, { method: "POST", headers, agent: false });
  req.on("error", () => {});
  req.end(JSON.stringify(call(1)));
  await ready;
  try {
    req.destroy();
    assert.equal(await revoked, "rpc_disconnected");
    await assert.rejects(send(call(2)));
  } finally { finish(); }
  await endpoint.close();
});

for (const kind of ["rpc_concurrent", "rpc_invalid", "rpc_cancelled", "bridge_timeout", "bridge_closed", "id_conflict"]) {
  test("authenticated stop reports only " + kind, { timeout: 5000 }, async t => {
    let entered, release, count = 0;
    const reasons = [];
    const started = new Promise(resolve => entered = resolve);
    const gate = new Promise(resolve => release = resolve);
    const { send, connect } = await fixture(t, {
      handle: () => { count++; entered(); return gate; },
      reject: reason => reasons.push(reason),
    });
    await connect();
    const pending = send(call(1)).catch(() => {});
    try {
      await started;
      const cancel = (requestId, reason) => rpc(undefined, "notifications/cancelled", { requestId, reason });
      assert.equal((await send(cancel(2, "stale"))).status, 202);
      assert.deepEqual(reasons, []);
      if (kind === "rpc_invalid") await send("bad body");
      else if (kind === "rpc_concurrent") await send(call(2));
      else if (kind === "id_conflict") await send(call(1));
      else if (kind === "bridge_closed") await send(undefined, {}, "DELETE");
      else await send(cancel(1, kind === "rpc_cancelled" ? "private-client-message" : kind));
      assert.equal(count, 1);
      assert.deepEqual(reasons, [kind]);
    } finally { release(true); await pending; }
  });
}

for (const stop of ["cancel", "eof"]) {
  test("real stdio bridge preserves " + stop + " while a local call is in flight", { timeout: 10000 }, async t => {
    let enter, revoke, release;
    const started = new Promise(resolve => enter = resolve);
    const rejected = new Promise(resolve => revoke = resolve);
    const gate = new Promise(resolve => release = resolve);
    const endpoint = await openToolEndpoint({
      tools: catalog(), handle: () => { enter(); return gate; }, reject: revoke,
    });
    const tokenEnv = "JS_AGENT_RUNTIME_MCP_TOKEN_0";
    const bridge = spawn(process.execPath, [fileURLToPath(new URL("../dist/mcp-stdio.js", import.meta.url)),
      JSON.stringify({ url: endpoint.url, tokenEnv, enabledTools: ["measure"] })],
      { env: { [tokenEnv]: endpoint.token, NODE_USE_ENV_PROXY: "0" } });
    const closed = once(bridge, "close");
    const out = createInterface({ input: bridge.stdout })[Symbol.asyncIterator]();
    const write = message => bridge.stdin.write(JSON.stringify(message) + "\n");
    t.after(async () => { release(true); bridge.stdin.end(); await endpoint.close(); await closed; });
    write(init);
    assert.ok(JSON.parse((await out.next()).value).result);
    write(rpc(undefined, "notifications/initialized"));
    write(call(1));
    await started;
    if (stop === "cancel") write(rpc(undefined, "notifications/cancelled", { requestId: 1, reason: "private" }));
    else bridge.stdin.end();
    assert.equal(await rejected, stop === "cancel" ? "rpc_cancelled" : "bridge_closed");
  });
}
