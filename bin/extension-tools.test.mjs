import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SESSION = "plugin-session-42";

const socketPathFor = (dir) =>
  process.platform === "win32"
    ? `\\\\.\\pipe\\obc-test-${process.pid}-${Date.now()}`
    : join(dir, "broker.sock");

// A stand-in for the opencode-browser broker: records every request and answers like the extension.
const startFakeBroker = (socketPath) => {
  const requests = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.filter(Boolean).map((line) => JSON.parse(line)).forEach((msg) => {
        requests.push(msg);
        const data = msg.tool === "drag" && msg.args.selector === "#missing"
          ? undefined
          : { tabId: 7, content: `Dragged ${msg.args.selector} -> ${msg.args.targetSelector} (html5)` };
        socket.write(JSON.stringify(
          data === undefined
            ? { type: "response", id: msg.id, ok: false, error: "Element not found for selectors: #missing" }
            : { type: "response", id: msg.id, ok: true, data },
        ) + "\n");
      });
    });
  });
  return new Promise((resolve) => server.listen(socketPath, () => resolve({ server, requests })));
};

const runServer = async (pluginPath, messages) => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
    env: { ...process.env, OPENCODE_BROWSER_PLUGIN_PATH: pluginPath, OPENCODE_BROWSER_MODULES_DIR: join(dirname(pluginPath), "no-modules") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const closed = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  child.stdin.end(messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n").join(""));
  const timer = setTimeout(() => child.kill(), 10000);
  const code = await closed.finally(() => clearTimeout(timer));
  assert.equal(code, 0, stderr);
  return new Map(output.trim().split("\n").map((line) => JSON.parse(line)).map((r) => [r.id, r.result]));
};

test("browser_drag is exposed and forwarded to the extension under the plugin's session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-drag-"));
  const socketPath = socketPathFor(dir);
  const { server, requests } = await startFakeBroker(socketPath);
  try {
    const pluginPath = join(dir, "plugin.mjs");
    await writeFile(pluginPath, `export default async () => ({ tool: {
      browser_version: { args: {}, async execute() { return JSON.stringify({ sessionId: ${JSON.stringify(SESSION)} }); } },
      browser_debug: { args: {}, async execute() { return ["loaded: true", "brokerSocket: " + ${JSON.stringify(socketPath)}].join("\\n"); } }
    } });`);

    const responses = await runServer(pluginPath, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "browser_drag", arguments: { selector: "#a", targetSelector: "#b", targetPosition: "top", tabId: 7 } } },
      { id: 4, method: "tools/call", params: { name: "browser_drag", arguments: { selector: "#missing", targetSelector: "#b" } } },
      { id: 5, method: "tools/call", params: { name: "browser_activate_tab", arguments: { tabId: 7 } } },
    ]);

    const activate = responses.get(2).tools.find((t) => t.name === "browser_activate_tab");
    assert.ok(activate, "browser_activate_tab is listed");
    assert.deepEqual(activate.inputSchema.required, ["tabId"]);
    assert.equal(requests.find((r) => r.tool === "activate_tab")?.sessionId, SESSION);
    assert.equal(responses.get(5).isError, undefined);

    const drag = responses.get(2).tools.find((t) => t.name === "browser_drag");
    assert.ok(drag, "browser_drag is listed");
    assert.deepEqual(drag.inputSchema.required, ["selector", "targetSelector"]);

    assert.deepEqual(responses.get(3), { content: [{ type: "text", text: "Dragged #a -> #b (html5)" }] });
    assert.equal(responses.get(4).isError, true);
    assert.match(responses.get(4).content[0].text, /Element not found/);

    assert.deepEqual(requests[0], {
      type: "request", id: requests[0].id, op: "tool", tool: "drag", sessionId: SESSION,
      args: { selector: "#a", targetSelector: "#b", targetPosition: "top", tabId: 7 },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser_evaluate and browser_press_key are exposed and forwarded under the plugin's session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-eval-"));
  const socketPath = socketPathFor(dir);
  const { server, requests } = await startFakeBroker(socketPath);
  try {
    const pluginPath = join(dir, "plugin.mjs");
    await writeFile(pluginPath, `export default async () => ({ tool: {
      browser_version: { args: {}, async execute() { return JSON.stringify({ sessionId: ${JSON.stringify(SESSION)} }); } },
      browser_debug: { args: {}, async execute() { return ["loaded: true", "brokerSocket: " + ${JSON.stringify(socketPath)}].join("\\n"); } }
    } });`);

    const responses = await runServer(pluginPath, [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "browser_evaluate", arguments: { expression: "document.title", tabId: 7 } } },
      { id: 4, method: "tools/call", params: { name: "browser_press_key", arguments: { key: "Enter", selector: "#ok", tabId: 7 } } },
      { id: 5, method: "tools/call", params: { name: "browser_keep_visible", arguments: { tabId: 7 } } },
    ]);

    const tools = responses.get(2).tools;
    assert.deepEqual(tools.find((t) => t.name === "browser_evaluate")?.inputSchema.required, ["expression"]);
    assert.deepEqual(tools.find((t) => t.name === "browser_press_key")?.inputSchema.required, ["key"]);

    assert.deepEqual(
      requests.map(({ tool, args, sessionId }) => ({ tool, args, sessionId })),
      [
        { tool: "evaluate", args: { expression: "document.title", tabId: 7 }, sessionId: SESSION },
        { tool: "press_key", args: { key: "Enter", selector: "#ok", tabId: 7 }, sessionId: SESSION },
        { tool: "keep_visible", args: { tabId: 7 }, sessionId: SESSION },
      ],
    );
    assert.equal(responses.get(3).isError, undefined);
    assert.equal(responses.get(4).isError, undefined);
    assert.deepEqual(tools.find((t) => t.name === "browser_keep_visible")?.inputSchema.required, ["tabId"]);
    assert.equal(responses.get(5).isError, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test("browser_drag is not offered when the plugin cannot report its session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-drag-"));
  try {
    const pluginPath = join(dir, "plugin.mjs");
    await writeFile(pluginPath, `export default async () => ({ tool: {
      browser_click: { args: {}, async execute() { return "ok"; } }
    } });`);
    const responses = await runServer(pluginPath, [{ id: 1, method: "tools/list" }]);
    assert.deepEqual(responses.get(1).tools.map((t) => t.name), ["browser_click"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
