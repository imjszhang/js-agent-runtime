import path from "node:path";
import { mcpBridgeArgs, mcpTokenEnv } from "./mcp.js";
import type { McpServer, PlannedFile } from "./types.js";

/**
 * The CLI reads user MCP definitions via os.homedir(), ignoring CURSOR_CONFIG_DIR.
 * Native macOS login needs the real HOME for Keychain. Keep HOME for login, but
 * point Node's user-config lookup at private state for this invocation only.
 * Metadata probes never receive this preload or the generated registration.
 */
function isolatedHome(home: string, previousOptions?: string): PlannedFile {
  const preload = path.join(home, "cursor-runtime", "mcp-home.cjs");
  const content = [
    '"use strict";',
    'const os = require("node:os");',
    'const path = require("node:path");',
    `const home = ${JSON.stringify(home)};`,
    'if (process.env.CURSOR_CONFIG_DIR !== path.join(home, ".cursor")) throw new Error("Unexpected Cursor MCP config directory");',
    'os.homedir = () => home;',
    'require("node:module").syncBuiltinESMExports();',
    // Other runtime preloads may precede this one, but children need neither.
    previousOptions ? `process.env.NODE_OPTIONS = ${JSON.stringify(previousOptions)};` : 'delete process.env.NODE_OPTIONS;',
    '',
  ].join("\n");
  return { path: preload, content };
}

export function planCursorMcp(servers: McpServer[], home: string, env: Record<string, string>): {
  files: PlannedFile[]; allow: string[];
} {
  const files: PlannedFile[] = [], allow: string[] = [];
  if (!servers.length) return { files, allow };
  if (env.HOME !== home) {
    const preload = isolatedHome(home, env.NODE_OPTIONS);
    files.push(preload);
    env.NODE_OPTIONS = [env.NODE_OPTIONS, `--require=${JSON.stringify(preload.path)}`].filter(Boolean).join(" ");
  }
  const mcpServers = Object.fromEntries(servers.map((server, index) => {
    const token = mcpTokenEnv(index);
    for (const tool of server.enabledTools ?? ["*"]) allow.push(`Mcp(${server.name}:${tool})`);
    return [server.name, {
      command: process.execPath, args: mcpBridgeArgs(server, index),
      env: { [token]: `\${env:${token}}`, NODE_USE_ENV_PROXY: "0" },
    }];
  }));
  files.push({ path: path.join(home, ".cursor", "mcp.json"), content: JSON.stringify({ mcpServers }, null, 2) + "\n" });
  return { files, allow };
}
