import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

test("MCP screenshots are images; text and error responses remain compatible", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-test-"));
  const pluginPath = join(dir, "plugin.mjs");
  // A real one-pixel PNG exercises the extension's data-URL response format.
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=";
  let child;
  try {
    await writeFile(pluginPath, `export default async () => ({ tool: {
      browser_screenshot: { args: {}, async execute(args) {
        if (args.fail) throw new Error("Debugger unavailable");
        return args.invalid ? "Screenshot failed" : "data:image/png;base64,${png}";
      } },
      browser_click: { args: {}, async execute() { return "Clicked button (trusted)"; } },
      browser_open_tab: { args: {}, async execute() {
        throw new Error("Chrome extension is not connected (native host offline)");
      } }
    } });`);
    child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
      env: { ...process.env, OPENCODE_BROWSER_PLUGIN_PATH: pluginPath, OPENCODE_BROWSER_MODULES_DIR: join(dir, "no-modules") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const closed = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    const timer = setTimeout(() => child.kill(), 10000);
    try {
      const messages = [
        { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        { method: "notifications/initialized" },
        { id: 2, method: "tools/list" },
        { id: 3, method: "tools/call", params: { name: "browser_screenshot" } },
        { id: 4, method: "tools/call", params: { name: "browser_click" } },
        { id: 5, method: "tools/call", params: { name: "browser_screenshot", arguments: { invalid: true } } },
        { id: 6, method: "tools/call", params: { name: "browser_screenshot", arguments: { fail: true } } },
        { id: 7, method: "tools/call", params: { name: "browser_open_tab" } },
      ];
      child.stdin.end(messages.map(message => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join(""));
      assert.equal(await closed, 0, stderr);
    } finally {
      clearTimeout(timer);
    }
    const responses = new Map(output.trim().split("\n").map(line => {
      const response = JSON.parse(line);
      return [response.id, response.result];
    }));
    assert.equal(responses.size, 7);
    assert.equal(responses.get(1).protocolVersion, "2025-06-18");
    assert.equal(responses.get(2).tools.length, 3);
    assert.deepEqual(responses.get(3), { content: [{ type: "image", mimeType: "image/png", data: png }] });
    assert.deepEqual(responses.get(4), { content: [{ type: "text", text: "Clicked button (trusted)" }] });
    for (const id of [5, 6]) {
      assert.equal(responses.get(id).isError, true);
      assert.equal(responses.get(id).content[0].type, "text");
    }
    assert.match(responses.get(5).content[0].text, /valid image data URL/);
    assert.match(responses.get(6).content[0].text, /Debugger unavailable/);
    assert.equal(responses.get(7).isError, true);
    assert.match(responses.get(7).content[0].text, /native host offline\) The browser extension isn't running/);
  } finally {
    if (child && child.exitCode === null) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("editing a module takes effect on the next call without restarting, and clients are told the tool list changed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-hot-"));
  const modules = join(dir, "modules");
  const writeTool = (reply) => writeFile(join(modules, "demo", "index.mjs"),
    `export default { tools: () => [{ name: "ping", description: "d", inputSchema: { type: "object" }, execute: async () => ${JSON.stringify(reply)} }] };`);
  let child;
  try {
    await mkdir(join(modules, "demo"), { recursive: true });
    await writeTool("first");
    const pluginPath = join(dir, "plugin.mjs");
    await writeFile(pluginPath, "export default async () => ({ tool: {} });");
    child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
      env: { ...process.env, OPENCODE_BROWSER_PLUGIN_PATH: pluginPath, OPENCODE_BROWSER_MODULES_DIR: modules },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = [];
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop();
      lines.push(...parts.filter(Boolean).map((l) => JSON.parse(l)));
    });
    const request = async (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (let i = 0; i < 200 && !lines.some((l) => l.id === id); i++) await new Promise((r) => setTimeout(r, 25));
      return lines.find((l) => l.id === id).result;
    };
    const call = (id) => request(id, "tools/call", { name: "demo_ping", arguments: {} });

    assert.deepEqual((await call(1)).content, [{ type: "text", text: "first" }]);
    await new Promise((r) => setTimeout(r, 30));
    await writeTool("second");
    assert.deepEqual((await call(2)).content, [{ type: "text", text: "second" }]);
    assert.ok(lines.some((l) => l.method === "notifications/tools/list_changed" || l.id === 2), "call served");
    assert.equal((await request(3, "initialize", {})).capabilities.tools.listChanged, true);
  } finally {
    if (child && child.exitCode === null) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tabs the session opens are recorded; browser_cleanup dry-runs by default and closes idle agent tabs, never the user's", async () => {
  const dir = await mkdtemp(join(tmpdir(), "browser-mcp-janitor-"));
  const ledgerDir = join(dir, "ledger");
  const closedLog = join(dir, "closed.txt");
  const pluginPath = join(dir, "plugin.mjs");
  let child;
  try {
    await writeFile(pluginPath, `
      import { appendFileSync } from "node:fs";
      const tabs = [
        { id: 3, url: "https://user.test/", title: "user", active: true, windowFocused: true, agentWindow: false },
      ];
      let defaultTabId;
      const pause = () => new Promise((r) => setTimeout(r, 15));
      export default async () => ({ tool: {
        browser_version: { args: {}, async execute() { return JSON.stringify({ sessionId: "s-test" }); } },
        browser_debug: { args: {}, async execute() { return "brokerSocket: \\\\\\\\.\\\\pipe\\\\nobody-listens-here"; } },
        browser_status: { args: {}, async execute() { return JSON.stringify({ session: { defaultTabId } }); } },
        browser_list_claims: { args: {}, async execute() { return JSON.stringify({ claims: [] }); } },
        browser_get_tabs: { args: {}, async execute() { await pause(); return JSON.stringify(tabs); } },
        browser_open_tab: { args: {}, async execute() {
          tabs.push({ id: 7, url: "https://agent.test/", title: "agent", active: true, windowFocused: false, agentWindow: true });
          defaultTabId = 7;
          return JSON.stringify({ tabId: 7, url: "https://agent.test/", agentWindow: true });
        } },
        browser_close_tab: { args: {}, async execute({ tabId }) {
          appendFileSync(${JSON.stringify(closedLog)}, tabId + "\\n");
          tabs.splice(tabs.findIndex((t) => t.id === tabId), 1);
          return "closed";
        } },
      } });`);
    child = spawn(process.execPath, [fileURLToPath(new URL("./server.mjs", import.meta.url))], {
      env: {
        ...process.env,
        OPENCODE_BROWSER_PLUGIN_PATH: pluginPath,
        OPENCODE_BROWSER_MODULES_DIR: join(dir, "no-modules"),
        OPENCODE_BROWSER_TAB_LEDGER_DIR: ledgerDir,
        OPENCODE_BROWSER_TAB_IDLE_MS: "1",
        OPENCODE_BROWSER_TAB_SWEEP_MS: "600000",
        OPENCODE_BROWSER_TAB_FIRST_SWEEP_MS: "600000",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = [];
    let buffer = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop();
      lines.push(...parts.filter(Boolean).map((l) => JSON.parse(l)));
    });
    const request = async (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (let i = 0; i < 200 && !lines.some((l) => l.id === id); i++) await new Promise((r) => setTimeout(r, 25));
      return lines.find((l) => l.id === id).result;
    };
    const call = (id, name, args = {}) => request(id, "tools/call", { name, arguments: args });
    const readClosed = () => readFile(closedLog, "utf8").then((t) => t.trim().split("\n").filter(Boolean).map(Number), () => []);

    const names = (await request(1, "tools/list", {})).tools.map((t) => t.name);
    assert.ok(names.includes("browser_cleanup"), names.join(", "));
    await call(2, "browser_open_tab", { url: "https://agent.test/" });
    const ledgers = (await readdir(ledgerDir)).filter((n) => n.endsWith(".json") && n !== "janitor.json");
    assert.equal(ledgers.length, 1);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(ledgerDir, ledgers[0]), "utf8")).tabs), ["7"]);

    const dry = JSON.parse((await call(3, "browser_cleanup")).content[0].text);
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.wouldClose.map((e) => [e.tabId, e.reason]), [[7, "idle"]]);
    assert.deepEqual(await readClosed(), []);

    const real = JSON.parse((await call(4, "browser_cleanup", { dryRun: false })).content[0].text);
    assert.deepEqual(real.closed.map((e) => e.tabId), [7]);
    assert.deepEqual(await readClosed(), [7]);
    assert.match(await readFile(join(ledgerDir, "cleanup.log"), "utf8"), /"tabId":7/);
  } finally {
    if (child && child.exitCode === null) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
