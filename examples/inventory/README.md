# Offline inventory example

Run from the repository root with Node.js 20 or newer.

```sh
npm run build
node examples/inventory/offline.mjs
node --test tests/inventory.test.mjs
```

An installed consumer can run `node node_modules/js-agent-runtime/examples/inventory/offline.mjs`.

`inventory.mjs` defines three tools and checks stock limits. `offline.mjs` passes them to the public `runToolSession` API. Each run reads ten units, removes two, and checks that eight remain after one change. The application verifies the receipts for each tool in order.

`simulator.mjs` replaces the CLI via the trusted third argument. It emits native events and makes real, authenticated MCP requests to the temporary loopback endpoint. The example exercises Codex on every platform, Claude Code on POSIX and Cursor Agent on macOS and Windows. No CLI, account, API key or model call is needed. These checks do not verify a live provider.

The tests replay native events, change arguments or replies, and withhold confirmation while another write waits. A failed session may already have changed inventory. The runtime cannot roll that change back. A production application should keep durable operation IDs and reconcile uncertain writes before starting another session.
