#!/usr/bin/env node
/**
 * opencode-browser -> Claude Code MCP bridge
 * ------------------------------------------
 * A zero-dependency MCP (Model Context Protocol) stdio server that exposes the
 * `@different-ai/opencode-browser` plugin's `browser_*` tools to Claude Code.
 *
 * How it works:
 *   Claude Code  <--MCP/stdio-->  THIS SERVER  --(imports)-->  opencode-browser plugin bundle
 *                                                              --(unix socket)--> broker
 *                                                              --> native host --> Chrome/Brave extension
 *
 * The plugin bundle (dist/plugin.js) is reused verbatim: we call its exported
 * `plugin({})` factory to obtain the tool map and invoke `tool.execute(args, {})`
 * exactly like the upstream `tool-test.ts` / CLI do. The broker, native host and
 * browser extension are untouched and shared with any OpenCode sessions.
 *
 * Nothing is ever written to stdout except newline-delimited JSON-RPC messages;
 * all diagnostics go to ~/.opencode-browser/claude-mcp.log.
 */

import {
  readdirSync,
  existsSync,
  statSync,
  appendFileSync,
  readFileSync,
} from "node:fs";
import { join, dirname, delimiter } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EXTENSION_TOOLS, createExtensionTools, discoverBroker } from "./extension-tools.mjs";
import { loadModules, parseModulesConfig, modulesSignature } from "./modules.mjs";
import { createTabJanitor, policyFromEnv } from "./tab-janitor.mjs";
import { CLEANUP_TOOL, janitorBrowser, tabUsedBy, startJanitorTimers } from "./tab-tracking.mjs";

const BRIDGE_VERSION = "1.0.0";
const DEFAULT_PROTOCOL_VERSION = "2025-06-18";

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const LOG_PATH = join(HOME, ".opencode-browser", "claude-mcp.log");

function log(msg) {
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {
    /* logging must never throw */
  }
}

/* ------------------------------------------------------------------ *
 * 1. Locate the installed opencode-browser plugin bundle (dist/plugin.js)
 * ------------------------------------------------------------------ */
function mtimeOrZero(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function listDirSafe(p) {
  try {
    return readdirSync(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

function collectCandidates() {
  const candidates = [];
  const add = (p) => {
    if (p && existsSync(p)) candidates.push(p);
  };

  const INNER = join(
    "node_modules",
    "@different-ai",
    "opencode-browser",
    "dist",
    "plugin.js",
  );

  // opencode package cache:
  //   ~/.cache/opencode/packages/@different-ai/opencode-browser@<ver>/<INNER>
  const ocScope = join(HOME, ".cache", "opencode", "packages", "@different-ai");
  for (const e of listDirSafe(ocScope)) {
    if (e.isDirectory() && e.name.startsWith("opencode-browser@")) {
      add(join(ocScope, e.name, INNER));
    }
  }

  // npx cache: ~/.npm/_npx/<hash>/<INNER>
  const npxRoot = join(HOME, ".npm", "_npx");
  for (const e of listDirSafe(npxRoot)) {
    if (e.isDirectory()) add(join(npxRoot, e.name, INNER));
  }

  // bun cache: ~/.bun/install/cache/@different-ai/opencode-browser@<ver>@@@N/dist/plugin.js
  const bunScope = join(
    HOME,
    ".bun",
    "install",
    "cache",
    "@different-ai",
  );
  for (const e of listDirSafe(bunScope)) {
    if (e.isDirectory() && e.name.startsWith("opencode-browser@")) {
      add(join(bunScope, e.name, "dist", "plugin.js"));
    }
  }

  return candidates;
}

function resolvePluginPath() {
  // 1. Explicit override always wins.
  const override = process.env.OPENCODE_BROWSER_PLUGIN_PATH;
  if (override && existsSync(override)) {
    log(`using plugin from OPENCODE_BROWSER_PLUGIN_PATH=${override}`);
    return override;
  }

  // 2. Newest installed copy from known caches.
  const candidates = collectCandidates();
  if (candidates.length) {
    candidates.sort((a, b) => mtimeOrZero(b) - mtimeOrZero(a));
    log(`resolved plugin (newest of ${candidates.length}) -> ${candidates[0]}`);
    return candidates[0];
  }

  // 3. Vendored fallback shipped next to this server.
  const vendored = join(__dirname, "vendor", "plugin.js");
  if (existsSync(vendored)) {
    log(`using vendored plugin -> ${vendored}`);
    return vendored;
  }

  return null;
}

/* ------------------------------------------------------------------ *
 * 2. Convert the plugin's Zod arg maps into JSON Schema for MCP
 * ------------------------------------------------------------------ */
function unwrap(zt) {
  const WRAPPERS = new Set([
    "optional",
    "default",
    "nullable",
    "nonoptional",
    "readonly",
    "catch",
    "prefault",
  ]);
  let t = zt;
  const seen = new Set();
  while (t && t.def && WRAPPERS.has(t.def.type)) {
    const inner = t.def.innerType ?? t.def.inner ?? null;
    if (!inner || seen.has(inner)) break;
    seen.add(inner);
    t = inner;
  }
  return t;
}

function zodToJsonType(zt) {
  const t = unwrap(zt);
  const base = t && t.def ? t.def.type : undefined;
  switch (base) {
    case "string":
      return { type: "string" };
    case "number":
    case "float":
      return { type: "number" };
    case "int":
    case "bigint":
      return { type: "integer" };
    case "boolean":
      return { type: "boolean" };
    case "array":
      return { type: "array" };
    case "object":
      return { type: "object" };
    default:
      // Safe permissive fallback for unknown/new types.
      return {};
  }
}

function buildInputSchema(args) {
  const properties = {};
  const required = [];
  for (const [key, zt] of Object.entries(args || {})) {
    properties[key] = zodToJsonType(zt);
    let optional = false;
    try {
      optional =
        typeof zt?.isOptional === "function" ? !!zt.isOptional() : false;
    } catch {
      optional = false;
    }
    if (!optional) required.push(key);
  }
  const schema = { type: "object", properties };
  if (required.length) schema.required = required;
  return schema;
}

/* ------------------------------------------------------------------ *
 * 3. Load the plugin and build the tool registry
 * ------------------------------------------------------------------ */
let toolMap = {};
let toolList = [];

async function loadTools() {
  const pluginPath = resolvePluginPath();
  if (!pluginPath) {
    log(
      "FATAL: could not locate @different-ai/opencode-browser dist/plugin.js. " +
        "Install it (`bunx @different-ai/opencode-browser@latest install`) or set " +
        "OPENCODE_BROWSER_PLUGIN_PATH.",
    );
    return;
  }
  try {
    const mod = await import(pathToFileURL(pluginPath).href);
    const plugin = mod.default || mod.plugin || mod;
    const instance = await plugin({});
    toolMap = instance?.tool || {};
    toolList = Object.entries(toolMap).map(([name, def]) => ({
      name,
      description: name === "browser_screenshot"
        ? "Take a screenshot of the specified tab, or the session's default tab. Returns an MCP image."
        : def?.description || "",
      inputSchema: buildInputSchema(def?.args),
    }));
    log(`loaded ${toolList.length} tools from ${pluginPath}`);
    const broker = await loadExtensionTools();
    if (broker) loadJanitor(broker);
    await loadSubModules();
  } catch (err) {
    log(`FATAL: failed to load plugin from ${pluginPath}: ${err?.stack || err}`);
  }
}

// Tools that exist only in this repo's patched extension; skipped when the plugin
// cannot tell us its broker session (they would not share tab ownership otherwise).
async function loadExtensionTools() {
  const broker = await discoverBroker(toolMap);
  if (!broker) {
    log("extension-only tools disabled: plugin did not report sessionId/brokerSocket");
    return undefined;
  }
  toolMap = { ...toolMap, ...createExtensionTools(broker) };
  toolList = [
    ...toolList,
    ...EXTENSION_TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  ];
  log(`added extension-only tools: ${EXTENSION_TOOLS.map((t) => t.name).join(", ")}`);
  return broker;
}

// Tab janitor: records the tabs this session uses and closes agent-window tabs nobody needs
// (see tab-janitor.mjs). Ledgers live in OPENCODE_BROWSER_TAB_LEDGER_DIR or ~/.opencode-browser/tab-ledger.
let janitor;

function loadJanitor(broker) {
  const policy = policyFromEnv(process.env);
  janitor = createTabJanitor({
    dir: process.env.OPENCODE_BROWSER_TAB_LEDGER_DIR || join(HOME, ".opencode-browser", "tab-ledger"),
    pid: process.pid,
    sessionId: broker.sessionId,
    policy,
    browser: janitorBrowser(() => toolMap),
    log,
  });
  const cleanup = async (args) => JSON.stringify(await janitor.sweep({ dryRun: args?.dryRun !== false }), undefined, 2);
  toolMap = { ...toolMap, [CLEANUP_TOOL.name]: { execute: cleanup } };
  toolList = [...toolList, CLEANUP_TOOL];
  startJanitorTimers(janitor, policy, log);
  log(`tab janitor on (session ${broker.sessionId}, idle ${policy.idleMs} ms, orphan ${policy.orphanGraceMs} ms, cap ${policy.maxAgentTabs})`);
}

/** Notes which tab a call used, so the janitor knows the session still needs it. Never throws. */
async function noteTabUse(name, args) {
  if (!janitor) return;
  try {
    const used = await tabUsedBy(toolMap)(name, args);
    if (used.forget !== undefined) await janitor.forget(used.forget);
    if (used.tabId !== undefined) await janitor.record(used.tabId, { waiting: used.waiting });
  } catch (err) {
    log(`tab janitor: recording ${name} failed: ${err?.message || err}`);
  }
}

/** Runs a registered tool and records its tab use, also when the tool fails (it may have opened a tab). */
async function runTool(name, args) {
  try {
    return await toolMap[name].execute(args, {});
  } finally {
    await noteTabUse(name, args);
  }
}

// Sub-modules (bin/../modules/<name>/index.mjs, ~/.opencode-browser/modules/<name>/index.mjs;
// OPENCODE_BROWSER_MODULES_DIR, when set, replaces both) add their own MCP tools on top of the browser tools.
// Per-module settings live in ~/.opencode-browser/modules.json: { "<name>": { "enabled": true, ... } }.
const MODULES_CONFIG_PATH = join(HOME, ".opencode-browser", "modules.json");

const moduleDirs = () => {
  const override = (process.env.OPENCODE_BROWSER_MODULES_DIR || "").split(delimiter).filter(Boolean);
  return override.length ? override : [join(HOME, ".opencode-browser", "modules"), join(__dirname, "..", "modules")];
};

const readModulesConfigText = () => {
  try {
    return readFileSync(MODULES_CONFIG_PATH, "utf8");
  } catch {
    return "{}";
  }
};

// Modules reach the browser only through the registered tools, so they share its tab ownership.
const browserFacade = () => {
  const call = async (name, args = {}) => {
    const tool = toolMap[name];
    if (typeof tool?.execute !== "function") throw new Error(`Browser tool ${name} is unavailable`);
    return runTool(name, args);
  };
  const evaluate = async (expression, tabId) => {
    const text = await call("browser_evaluate", { expression, ...(tabId === undefined ? {} : { tabId }) });
    return text === "undefined" ? undefined : JSON.parse(text);
  };
  return { call, evaluate };
};

// Everything registered before sub-modules; a reload rebuilds the module part on top of it.
let baseToolMap = {};
let baseToolList = [];
let modulesSeen;
let reloading = Promise.resolve();

async function loadSubModules() {
  baseToolMap = toolMap;
  baseToolList = toolList;
  await reloadSubModules();
}

async function reloadSubModules() {
  const configText = readModulesConfigText();
  modulesSeen = modulesSignature(moduleDirs(), configText);
  const tools = await loadModules({
    dirs: moduleDirs(),
    config: parseModulesConfig(configText),
    browser: browserFacade(),
    reservedNames: new Set(Object.keys(baseToolMap)),
    log,
  });
  const previous = JSON.stringify(toolList);
  toolMap = { ...baseToolMap, ...Object.fromEntries(tools.map((t) => [t.name, { execute: t.execute }])) };
  toolList = [...baseToolList, ...tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))];
  if (tools.length) log(`sub-module tools: ${tools.map((t) => t.name).join(", ")}`);
  return previous !== JSON.stringify(toolList);
}

/** Called before each request: edits to a module or modules.json apply without restarting the bridge. */
const refreshSubModules = () => {
  reloading = reloading.then(async () => {
    if (modulesSignature(moduleDirs(), readModulesConfigText()) === modulesSeen) return;
    try {
      if (await reloadSubModules()) send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    } catch (err) {
      log(`module reload failed: ${err?.stack || err}`);
    }
  });
  return reloading;
};

/* ------------------------------------------------------------------ *
 * 4. Minimal MCP (JSON-RPC 2.0 over newline-delimited stdio)
 * ------------------------------------------------------------------ */
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

// The extension runs only while its browser profile is loaded. Closing that
// profile's last window unloads it, which takes the native host down too, so
// the broker's bare "native host offline" gets told what to do about it.
const HOST_OFFLINE_HINT =
  " The browser extension isn't running. Open a browser window in the profile " +
  "that has the OpenCode Browser extension, then retry.";

function errorText(err) {
  const message = err?.message || String(err);
  return /native host offline/.test(message) ? message + HOST_OFFLINE_HINT : message;
}

let inFlight = 0;
let stdinEnded = false;
function maybeExit() {
  if (stdinEnded && inFlight === 0) process.exit(0);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      reply(id, {
        protocolVersion: params?.protocolVersion || DEFAULT_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "opencode-browser", version: BRIDGE_VERSION },
      });
      return;
    }

    case "notifications/initialized":
    case "notifications/cancelled":
      return; // notifications: no response

    case "ping":
      if (!isNotification) reply(id, {});
      return;

    case "tools/list":
      await refreshSubModules();
      reply(id, { tools: toolList });
      return;

    case "tools/call": {
      const name = params?.name;
      const args = params?.arguments || {};
      await refreshSubModules();
      const tool = toolMap[name];
      if (!tool || typeof tool.execute !== "function") {
        // Surface as a tool error (per MCP spec) rather than a protocol error.
        reply(id, {
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
          isError: true,
        });
        return;
      }
      try {
        const result = await runTool(name, args);
        if (name === "browser_screenshot") {
          const image = typeof result === "string"
            ? /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(result)
            : null;
          if (!image) throw new Error("Screenshot did not return a valid image data URL");
          reply(id, {
            content: [{ type: "image", mimeType: image[1], data: image[2] }],
          });
          return;
        }
        const text =
          typeof result === "string"
            ? result
            : JSON.stringify(result ?? null);
        reply(id, { content: [{ type: "text", text }] });
      } catch (err) {
        log(`tool ${name} error: ${err?.stack || err}`);
        reply(id, {
          content: [
            { type: "text", text: `Error: ${errorText(err)}` },
          ],
          isError: true,
        });
      }
      return;
    }

    default:
      if (!isNotification) {
        replyError(id, -32601, `Method not found: ${method}`);
      }
      return;
  }
}

/* ------------------------------------------------------------------ *
 * 5. Wire up stdio
 * ------------------------------------------------------------------ */
async function main() {
  const argv = process.argv.slice(2);

  // Diagnostic CLI modes (do NOT start the MCP server; safe to print to stdout).
  if (argv.includes("--check") || argv.includes("--tools")) {
    const pluginPath = resolvePluginPath();
    if (!pluginPath) {
      console.error(
        "[opencode-browser-claude] FAILED to locate @different-ai/opencode-browser.\n" +
          "  Install it first:  bunx @different-ai/opencode-browser@latest install\n" +
          "  Or set OPENCODE_BROWSER_PLUGIN_PATH to its dist/plugin.js",
      );
      process.exit(1);
    }
    await loadTools();
    if (!toolList.length) {
      console.error(
        `[opencode-browser-claude] Loaded plugin but found no tools (path: ${pluginPath}).`,
      );
      process.exit(1);
    }
    console.log("[opencode-browser-claude] OK");
    console.log(`  bridge version: ${BRIDGE_VERSION}`);
    console.log(`  plugin: ${pluginPath}`);
    console.log(
      `  tools (${toolList.length}): ${toolList.map((t) => t.name).join(", ")}`,
    );
    process.exit(0);
  }

  await loadTools();

  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        log(`could not parse line: ${trimmed.slice(0, 200)}`);
        continue;
      }
      // handle async, but keep ordering best-effort
      inFlight++;
      handleMessage(msg)
        .catch((e) => log(`handler error: ${e?.stack || e}`))
        .finally(() => {
          inFlight--;
          maybeExit();
        });
    }
  });
  // When the client closes stdin, drain any in-flight tool calls before exiting
  // (avoids dropping a response if stdin is half-closed mid-request).
  const onStdinDone = () => {
    stdinEnded = true;
    if (inFlight === 0) {
      process.exit(0);
    } else {
      // Safety net: never hang past the broker's own 60s timeout.
      const t = setTimeout(() => process.exit(0), 65000);
      if (typeof t.unref === "function") t.unref();
    }
  };
  process.stdin.on("end", onStdinDone);
  process.stdin.on("close", onStdinDone);

  log(`bridge v${BRIDGE_VERSION} started (pid ${process.pid})`);
}

main().catch((e) => {
  log(`fatal main error: ${e?.stack || e}`);
  process.exit(1);
});
