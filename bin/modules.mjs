/**
 * Sub-module loader: extra MCP tool sets that ride on the browser tools.
 *
 * A module is a folder `<dir>/<name>/index.mjs` whose default export is
 *   { description?: string, tools: (ctx) => Tool[] | Promise<Tool[]> }
 * where Tool = { name, description, inputSchema, execute(args) -> string }.
 *
 * `ctx` = { name, config, browser, log }:
 *   - config: this module's section of modules.json
 *   - browser.call(toolName, args): runs any browser_* tool (same tab ownership as the agent)
 *   - browser.evaluate(expression, tabId?): runs JS in a page, returns the parsed JSON value
 *
 * Exposed tool names are `<module>_<tool>`. A module that fails to load is logged and skipped.
 */
import { readdirSync, existsSync, statSync, cpSync, rmSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

export const parseModulesConfig = (text) => {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
};

const moduleFolders = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, "index.mjs")))
      .map((entry) => ({ name: entry.name, entry: join(dir, entry.name, "index.mjs") }));
  } catch {
    return [];
  }
};

/** First directory wins when several define the same module name. */
const discover = (dirs) => [...new Map(dirs.flatMap(moduleFolders).reverse().map((m) => [m.name, m])).values()].reverse();

/** Every file under a directory as "path:mtime:size", so any edit changes the signature. */
const fileStamps = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return fileStamps(path);
    const { mtimeMs, size } = statSync(path);
    return [`${path}:${mtimeMs}:${size}`];
  });

/** Changes whenever a module file or the modules config changes; lets the server reload without a restart. */
export const modulesSignature = (dirs, configText) =>
  createHash("sha1")
    .update(discover(dirs).flatMap(({ entry }) => fileStamps(join(entry, ".."))).join("\n"))
    .update(String(configText))
    .digest("hex");

const isEnabled = (config, name) => config[name]?.enabled !== false;

const validTool = (tool, finalName, reserved, log) => {
  const problem =
    !TOOL_NAME.test(finalName) ? "invalid name"
    : typeof tool.execute !== "function" ? "missing execute"
    : reserved.has(finalName) ? "name already taken"
    : undefined;
  if (problem) log(`module tool ${finalName} dropped: ${problem}`);
  return !problem;
};

const toExposed = (moduleName, tool) => ({
  name: `${moduleName}_${tool.name}`,
  description: tool.description || "",
  inputSchema: tool.inputSchema || { type: "object", properties: {} },
  execute: typeof tool.execute === "function" ? (args) => tool.execute(args) : undefined,
});

let loadCounter = 0;

/** Copies the module folder to a fresh directory so every import (index and helpers) is evaluated anew. */
const snapshot = (entry, name, snapshotRoot) => {
  const target = join(snapshotRoot, `${process.pid}-${++loadCounter}-${name}`);
  mkdirSync(snapshotRoot, { recursive: true });
  cpSync(join(entry, ".."), target, { recursive: true });
  return { target, entry: join(target, "index.mjs") };
};

const loadOne = async ({ name, entry }, { config, browser, log, snapshotRoot }) => {
  const copy = snapshot(entry, name, snapshotRoot);
  const mod = (await import(pathToFileURL(copy.entry).href)).default;
  if (typeof mod?.tools !== "function") throw new Error("default export must have a tools(ctx) function");
  const tools = await mod.tools({ name, config: config[name] || {}, browser, log });
  return tools.map((tool) => toExposed(name, tool));
};

const loadSafely = async (folder, options) => {
  try {
    return await loadOne(folder, options);
  } catch (err) {
    options.log(`module ${folder.name} failed to load: ${err?.message || err}`);
    return [];
  }
};

/** Drops this process's snapshots from earlier loads; their code is no longer referenced. */
const pruneSnapshots = (snapshotRoot, keepFrom) => {
  try {
    for (const name of readdirSync(snapshotRoot)) {
      const [pid, counter] = name.split("-");
      if (Number(pid) === process.pid && Number(counter) < keepFrom) rmSync(join(snapshotRoot, name), { recursive: true, force: true });
    }
  } catch {
    /* best effort */
  }
};

export const loadModules = async ({ dirs, config, browser, reservedNames, log, snapshotRoot = join(tmpdir(), "opencode-browser-modules") }) => {
  const firstOfThisLoad = loadCounter + 1;
  const taken = new Set(reservedNames);
  const loaded = [];
  for (const folder of discover(dirs).filter((m) => isEnabled(config, m.name))) {
    for (const tool of await loadSafely(folder, { config, browser, log, snapshotRoot })) {
      if (!validTool(tool, tool.name, taken, log)) continue;
      taken.add(tool.name);
      loaded.push(tool);
    }
  }
  pruneSnapshots(snapshotRoot, firstOfThisLoad);
  return loaded;
};
