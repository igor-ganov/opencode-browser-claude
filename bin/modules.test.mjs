import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModules, parseModulesConfig, modulesSignature } from "./modules.mjs";

const writeModule = async (root, name, source) => {
  await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, name, "index.mjs"), source);
};

const withTempDir = async (body) => {
  const dir = await mkdtemp(join(tmpdir(), "browser-modules-"));
  try {
    return await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const echoModule = `export default {
  description: "echo",
  tools: (ctx) => [{
    name: "say",
    description: "Echo the configured greeting",
    inputSchema: { type: "object", properties: { who: { type: "string" } } },
    execute: async (args) => ctx.config.greeting + " " + args.who + " " + (await ctx.browser.call("browser_version", {})),
  }],
};`;

const baseOptions = (dirs, extra = {}) => ({
  dirs,
  config: {},
  browser: { call: async (name) => `called:${name}` },
  reservedNames: new Set(["browser_click"]),
  log: () => {},
  ...extra,
});

test("a module folder contributes tools prefixed with the module name", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "echo", echoModule);
    const tools = await loadModules(baseOptions([dir], { config: { echo: { greeting: "hi" } } }));
    assert.deepEqual(tools.map((t) => t.name), ["echo_say"]);
    assert.equal(tools[0].description, "Echo the configured greeting");
    assert.equal(await tools[0].execute({ who: "bob" }), "hi bob called:browser_version");
  }));

test("a module disabled in config is not loaded", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "echo", echoModule);
    const tools = await loadModules(baseOptions([dir], { config: { echo: { enabled: false } } }));
    assert.deepEqual(tools, []);
  }));

test("a broken module is skipped and logged, healthy modules still load", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "broken", "throw new Error('boom');");
    await writeModule(dir, "echo", echoModule);
    const logs = [];
    const tools = await loadModules(baseOptions([dir], { log: (m) => logs.push(m) }));
    assert.deepEqual(tools.map((t) => t.name), ["echo_say"]);
    assert.ok(logs.some((m) => /broken/.test(m) && /boom/.test(m)));
  }));

test("an earlier directory wins over a later one for the same module name", () =>
  withTempDir(async (dir) => {
    const first = join(dir, "a");
    const second = join(dir, "b");
    await writeModule(first, "echo", echoModule);
    await writeModule(second, "echo", echoModule.replace('"say"', '"other"'));
    const tools = await loadModules(baseOptions([first, second]));
    assert.deepEqual(tools.map((t) => t.name), ["echo_say"]);
  }));

test("a tool whose final name collides with a reserved name is dropped", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "browser", `export default { tools: () => [
      { name: "click", description: "x", inputSchema: { type: "object" }, execute: async () => "x" },
      { name: "fine", description: "x", inputSchema: { type: "object" }, execute: async () => "x" },
    ] };`);
    const tools = await loadModules(baseOptions([dir]));
    assert.deepEqual(tools.map((t) => t.name), ["browser_fine"]);
  }));

test("a tool without execute or with an invalid name is dropped", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "bad", `export default { tools: () => [
      { name: "Bad Name", description: "x", inputSchema: { type: "object" }, execute: async () => "x" },
      { name: "noexec", description: "x", inputSchema: { type: "object" } },
      { name: "ok", description: "x", inputSchema: { type: "object" }, execute: async () => "x" },
    ] };`);
    const tools = await loadModules(baseOptions([dir]));
    assert.deepEqual(tools.map((t) => t.name), ["bad_ok"]);
  }));

test("missing directories are ignored", async () => {
  const tools = await loadModules(baseOptions([join(tmpdir(), "does-not-exist-browser-modules")]));
  assert.deepEqual(tools, []);
});

test("parseModulesConfig tolerates missing and malformed files", () => {
  assert.deepEqual(parseModulesConfig(undefined), {});
  assert.deepEqual(parseModulesConfig("not json"), {});
  assert.deepEqual(parseModulesConfig("[1]"), {});
  assert.deepEqual(parseModulesConfig('{"outlook":{"enabled":true}}'), { outlook: { enabled: true } });
});

test("loading again picks up edits to the module and to files it imports", () =>
  withTempDir(async (dir) => {
    const mod = join(dir, "mods");
    await mkdir(join(mod, "hot"), { recursive: true });
    await writeFile(join(mod, "hot", "helper.mjs"), 'export const word = () => "one";');
    await writeFile(join(mod, "hot", "index.mjs"), `import { word } from "./helper.mjs";
      export default { tools: () => [{ name: "say", description: "d", inputSchema: { type: "object" }, execute: async () => word() }] };`);
    const options = baseOptions([mod], { snapshotRoot: join(dir, "snap") });
    assert.equal(await (await loadModules(options))[0].execute({}), "one");
    await writeFile(join(mod, "hot", "helper.mjs"), 'export const word = () => "two";');
    assert.equal(await (await loadModules(options))[0].execute({}), "two");
  }));

test("modulesSignature changes when any module file or the config changes", () =>
  withTempDir(async (dir) => {
    await writeModule(dir, "echo", echoModule);
    const before = modulesSignature([dir], "{}");
    assert.equal(modulesSignature([dir], "{}"), before);
    assert.notEqual(modulesSignature([dir], '{"echo":{"enabled":false}}'), before);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await writeFile(join(dir, "echo", "extra.mjs"), "export {};");
    assert.notEqual(modulesSignature([dir], "{}"), before);
  }));
