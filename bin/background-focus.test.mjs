/**
 * Loads extension/background.js against a fake Chrome that models window focus and the
 * active tab of every window, then checks that the tools leave the user's UI alone.
 *
 * Focus model (Chrome extension API semantics):
 * - windows.create focuses the new window unless `focused: false` is passed;
 * - windows.update({ focused: true }) focuses a window;
 * - tabs.create without windowId opens in the focused window and, unless `active: false`,
 *   becomes that window's active tab;
 * - tabs.update({ active: true }) switches the window's active tab.
 *
 * The `vivaldi` model adds what was measured in Vivaldi 8.2 on Windows 11 (shell-hook log of
 * HSHELL_FLASH and chrome.windows.onFocusChanged, 2026-11-09):
 * - windows.create activates the new window shortly after it resolves, `focused: false` or not,
 *   and again once the window is shown, which can be after focus was handed back once;
 * - tabs.create into a window that is not the active one activates that window;
 * - tabs.move and tabs.update({ active: true }) never activate a window.
 * When another application has the foreground (`foreground: false`), Windows refuses those
 * activations and flashes the window's taskbar button instead, as it does for
 * windows.update({ focused: true }); windows.update({ drawAttention: false }) does not stop
 * that flash (measured: it ran its full count).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const BACKGROUND = new URL("../extension/background.js", import.meta.url);
const MANIFEST = new URL("../extension/manifest.json", import.meta.url);

const USER_WINDOW = 1;
const USER_TAB = 11;
const USER_OTHER_TAB = 12;

const event = () => {
  const listeners = new Set();
  return {
    addListener: (fn) => { listeners.add(fn); },
    removeListener: (fn) => { listeners.delete(fn); },
    hasListener: (fn) => listeners.has(fn),
    emit: (...args) => [...listeners].forEach((fn) => fn(...args)),
  };
};

const createFakeBrowser = (manifest, { vivaldi = false, foreground = true } = {}) => {
  const windows = new Map([[USER_WINDOW, { id: USER_WINDOW, focused: true, state: "maximized", type: "normal" }]]);
  const tabs = new Map([
    [USER_TAB, { id: USER_TAB, windowId: USER_WINDOW, active: true, url: "https://user.example/", title: "User" }],
    [USER_OTHER_TAB, { id: USER_OTHER_TAB, windowId: USER_WINDOW, active: false, url: "https://other.example/", title: "Other" }],
  ]);
  const session = new Map();
  const flashing = new Set();
  const hiddenTabs = new Set();
  const occludedTabs = new Set();
  const focusChanged = event();
  const calls = [];
  let nextId = 100;

  const record = (api, args) => calls.push({ api, args });
  const copyTab = (tab) => ({ ...tab });
  const copyWindow = (win, populate) =>
    populate ? { ...win, tabs: [...tabs.values()].filter((t) => t.windowId === win.id).map(copyTab) } : { ...win };
  const focusWindow = (id) => windows.forEach((w) => { w.focused = w.id === id; });
  // An activation by the browser itself: focus moves, and outside the foreground it also flashes.
  const activateWindow = (id) => {
    if (!windows.has(id) || focusedWindow()?.id === id) return;
    focusWindow(id);
    if (!foreground) flashing.add(id);
    focusChanged.emit(id);
  };
  const activateLater = (id) => setTimeout(() => activateWindow(id));
  const activateTwiceLater = (id) => setTimeout(() => { activateWindow(id); activateLater(id); });
  const activateTab = (tab) => {
    [...tabs.values()].filter((t) => t.windowId === tab.windowId).forEach((t) => { t.active = t.id === tab.id; });
  };
  const focusedWindow = () => [...windows.values()].find((w) => w.focused);
  const requireTab = (id) => {
    const tab = tabs.get(id);
    if (!tab) throw new Error(`No tab with id: ${id}.`);
    return tab;
  };
  const requireWindow = (id) => {
    const win = windows.get(id);
    if (!win) throw new Error(`No window with id: ${id}.`);
    return win;
  };

  const createTab = ({ windowId, url, active = true }, newWindow = false) => {
    const tab = { id: nextId++, windowId: windowId ?? focusedWindow().id, active: false, url: url ?? "chrome://newtab/", title: "" };
    requireWindow(tab.windowId);
    if (vivaldi && windowId !== undefined && !newWindow) activateLater(tab.windowId);
    tabs.set(tab.id, tab);
    if (active) activateTab(tab);
    return tab;
  };

  const tabUpdated = event();

  const chrome = {
    runtime: {
      getManifest: () => manifest,
      connectNative: () => ({ onMessage: event(), onDisconnect: event(), postMessage() {}, disconnect() {} }),
      onInstalled: event(),
      onStartup: event(),
      lastError: undefined,
    },
    permissions: { contains: async () => true, onAdded: event() },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {}, onClicked: event() },
    alarms: { create() {}, onAlarm: event() },
    storage: {
      session: {
        get: async (key) => (session.has(key) ? { [key]: session.get(key) } : {}),
        set: async (items) => { Object.entries(items).forEach(([k, v]) => session.set(k, v)); },
      },
    },
    windows: {
      WINDOW_ID_CURRENT: -2,
      WINDOW_ID_NONE: -1,
      onRemoved: event(),
      onFocusChanged: focusChanged,
      get: async (id, opts) => copyWindow(requireWindow(id), opts?.populate),
      getAll: async (opts) => [...windows.values()].map((w) => copyWindow(w, opts?.populate)),
      getLastFocused: async (opts) => copyWindow(focusedWindow(), opts?.populate),
      create: async (opts = {}) => {
        record("windows.create", opts);
        const win = { id: nextId++, focused: false, state: opts.state ?? "normal", type: opts.type ?? "normal" };
        windows.set(win.id, win);
        createTab({ windowId: win.id, url: opts.url, active: true }, true);
        if (opts.focused !== false) activateWindow(win.id);
        if (vivaldi) activateTwiceLater(win.id);
        return copyWindow(win, true);
      },
      update: async (id, opts) => {
        record("windows.update", { id, ...opts });
        const win = requireWindow(id);
        if (opts.focused) activateWindow(id);
        if (opts.state) win.state = opts.state;
        return copyWindow(win);
      },
      remove: async (id) => {
        windows.delete(id);
        [...tabs.values()].filter((t) => t.windowId === id).forEach((t) => tabs.delete(t.id));
      },
    },
    tabs: {
      onUpdated: tabUpdated,
      onRemoved: event(),
      query: async (q = {}) =>
        [...tabs.values()]
          .filter((t) => (q.active === undefined ? true : t.active === q.active))
          .filter((t) => (q.currentWindow || q.lastFocusedWindow ? t.windowId === focusedWindow().id : true))
          .filter((t) => (q.windowId === undefined ? true : t.windowId === q.windowId))
          .map(copyTab),
      get: async (id) => copyTab(requireTab(id)),
      create: async (opts) => {
        record("tabs.create", opts);
        return copyTab(createTab(opts));
      },
      update: async (id, opts) => {
        record("tabs.update", { id, ...opts });
        const tab = requireTab(id);
        if (opts.active) activateTab(tab);
        if (opts.url) {
          Object.assign(tab, { url: opts.url, status: "complete" });
          setTimeout(() => tabUpdated.emit(id, { status: "complete" }, copyTab(tab)));
        }
        return copyTab(tab);
      },
      remove: async (id) => { tabs.delete(id); },
      move: async (id, { windowId, index }) => {
        record("tabs.move", { id, windowId, index });
        requireWindow(windowId);
        const tab = requireTab(id);
        const remaining = [...tabs.values()].filter((t) => t.windowId === tab.windowId && t.id !== id);
        if (tab.active && remaining.length) remaining[0].active = true;
        Object.assign(tab, { windowId, active: false });
        return copyTab(tab);
      },
      captureVisibleTab: async () => "data:image/png;base64,AAAA",
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      // A page that is not rendering (background tab, minimised window) never answers
      // Page.captureScreenshot, as measured in Vivaldi 8.2; it reports itself hidden.
      // A window fully covered by another browser window (Chromium's native occlusion on
      // Windows) renders nothing either, but its page still reports itself visible.
      sendCommand: ({ tabId }, method, params) =>
        method === "Page.captureScreenshot"
          ? (hiddenTabs.has(tabId) || occludedTabs.has(tabId) ? new Promise(() => {}) : Promise.resolve({ data: "AAAA" }))
          : method === "Runtime.evaluate" && params?.expression === "document.visibilityState"
            ? Promise.resolve({ result: { value: hiddenTabs.has(tabId) ? "hidden" : "visible" } })
            : Promise.resolve(method === "Runtime.evaluate" ? { result: { value: "v" } } : {}),
      onEvent: event(),
      onDetach: event(),
    },
    scripting: {
      executeScript: async ({ args }) => [{
        result: { ok: true, x: 5, y: 5, from: { x: 1, y: 1 }, to: { x: 9, y: 9 }, selectorUsed: args?.[1]?.selector, value: "v" },
      }],
    },
  };

  const userView = () => ({
    focusedWindowId: focusedWindow()?.id,
    userActiveTabId: [...tabs.values()].find((t) => t.windowId === USER_WINDOW && t.active)?.id,
  });

  return { chrome, calls, tabs, windows, flashing, hiddenTabs, occludedTabs, userView };
};

const loadExtension = async (model) => {
  const [source, manifest] = await Promise.all([readFile(BACKGROUND, "utf8"), readFile(MANIFEST, "utf8").then(JSON.parse)]);
  const browser = createFakeBrowser(manifest, model);
  const context = vm.createContext({ chrome: browser.chrome, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout });
  vm.runInContext(source, context, { filename: "background.js" });
  // Lets activations the fake schedules after a call resolves (Vivaldi) run, and the
  // extension react to them, before the test looks at the browser.
  const tick = () => new Promise((resolve) => setTimeout(resolve));
  const settle = async () => { for (let i = 0; i < 5; i++) await tick(); };
  const executeTool = async (tool, args) => {
    const result = await context.executeTool(tool, args);
    await settle();
    return result;
  };
  return { ...browser, executeTool };
};

// Calls that move the user's UI: focusing a window other than the user's own (handing focus
// back to it is allowed) or creating a window that asks for focus.
const focusStealingCalls = (calls) =>
  calls.filter(({ api, args }) =>
    (api === "windows.update" && args.focused === true && args.id !== USER_WINDOW) ||
    (api === "windows.create" && args.focused !== false));

const isRendering = ({ tabs, windows }, tabId) => {
  const tab = tabs.get(tabId);
  return tab.active && windows.get(tab.windowId).state !== "minimized";
};

// What the user can see is left as it was: same focused window and active tab, and no taskbar
// button flashing beyond `allowedFlashes`.
const assertUserUntouched = (ext, before, what, allowedFlashes = new Set()) => {
  assert.deepEqual(ext.userView(), before, `${what} moved the user's focus or active tab`);
  assert.deepEqual([...ext.flashing].filter((id) => !allowedFlashes.has(id)), [], `${what} made a taskbar button flash`);
};

// Behind another app, Vivaldi's activation of a new window, and the hand-back that keeps
// it from taking the foreground when the browser is in front, flash once per agent window.
const creationFlashes = (ext, tabId) => new Set([ext.tabs.get(tabId).windowId, USER_WINDOW]);

const TOOL_RUNS = (tabId) => [
  ["navigate", { url: "https://agent.example/next", tabId }],
  ["click", { selector: "#go", tabId }],
  ["type", { selector: "#q", text: "hello", tabId }],
  ["drag", { selector: "#a", targetSelector: "#b", tabId }],
  ["press_key", { key: "Enter", selector: "#q", tabId }],
  ["evaluate", { expression: "1", tabId }],
  ["scroll", { y: 100, tabId }],
  ["query", { selector: "body", tabId }],
  ["screenshot", { tabId }],
];

const MODELS = [
  { name: "chrome", model: {} },
  { name: "vivaldi, browser in the foreground", model: { vivaldi: true, foreground: true } },
  { name: "vivaldi, another app in the foreground", model: { vivaldi: true, foreground: false } },
];

for (const { name, model } of MODELS) {
  for (const openArgs of [{ url: "https://agent.example/" }, { url: "https://agent.example/", active: true }, { active: false }]) {
    test(`[${name}] open_tab ${JSON.stringify(openArgs)} and every tool on the agent tab leave the user's window and tab alone`, async () => {
      const ext = await loadExtension(model);
      const before = ext.userView();

      const opened = await ext.executeTool("open_tab", openArgs);
      const allowed = creationFlashes(ext, opened.tabId);
      assertUserUntouched(ext, before, "open_tab", allowed);
      assert.ok(isRendering(ext, opened.tabId), "the agent tab must be the active tab of a non-minimised window");

      const flashedAtCreation = [...ext.flashing];
      ext.flashing.clear();
      for (const [tool, args] of TOOL_RUNS(opened.tabId)) {
        await ext.executeTool(tool, args);
        assertUserUntouched(ext, before, tool);
      }
      assert.ok(flashedAtCreation.length <= 2);
      assert.deepEqual(focusStealingCalls(ext.calls), []);
    });
  }

  test(`[${name}] a second agent tab reuses the agent window, and work on the first brings it forward only inside that window`, async () => {
    const ext = await loadExtension(model);
    const before = ext.userView();
    const first = await ext.executeTool("open_tab", { url: "https://agent.example/1" });
    ext.flashing.clear();
    const second = await ext.executeTool("open_tab", { url: "https://agent.example/2" });

    assert.equal(ext.tabs.get(second.tabId).windowId, ext.tabs.get(first.tabId).windowId);
    assert.ok(isRendering(ext, second.tabId), "the new agent tab must render");
    assert.equal(ext.calls.filter(({ api }) => api === "windows.create").length, 1);
    assertUserUntouched(ext, before, "the second open_tab");

    await ext.executeTool("screenshot", { tabId: first.tabId });
    assert.ok(isRendering(ext, first.tabId), "the screenshot target must render");
    assertUserUntouched(ext, before, "screenshot");
    assert.deepEqual(focusStealingCalls(ext.calls), []);
  });

  test(`[${name}] a closed agent window is replaced by a new unfocused one`, async () => {
    const ext = await loadExtension(model);
    const before = ext.userView();
    const first = await ext.executeTool("open_tab", { url: "https://agent.example/1" });
    const firstWindow = ext.tabs.get(first.tabId).windowId;
    assert.notEqual(firstWindow, USER_WINDOW, "agent tabs must not open in the user's window");
    await ext.chrome.windows.remove(firstWindow);

    ext.flashing.clear();
    const second = await ext.executeTool("open_tab", { url: "https://agent.example/2" });
    assert.ok(isRendering(ext, second.tabId));
    assert.notEqual(ext.tabs.get(second.tabId).windowId, USER_WINDOW);
    assertUserUntouched(ext, before, "open_tab after the agent window closed", creationFlashes(ext, second.tabId));
    assert.deepEqual(focusStealingCalls(ext.calls), []);
  });

  test(`[${name}] tools on a user tab the session claimed never switch that window's active tab`, async () => {
    const ext = await loadExtension(model);
    const before = ext.userView();
    for (const [tool, args] of TOOL_RUNS(USER_OTHER_TAB).filter(([tool]) => tool !== "navigate")) {
      await ext.executeTool(tool, args).catch(() => {});
      assertUserUntouched(ext, before, tool);
    }
    assert.deepEqual(focusStealingCalls(ext.calls), []);
  });
}

test("a screenshot of a page that renders no frames fails at once instead of hanging", { timeout: 2000 }, async () => {
  const ext = await loadExtension();
  ext.hiddenTabs.add(USER_OTHER_TAB);
  await assert.rejects(ext.executeTool("screenshot", { tabId: USER_OTHER_TAB }), /not rendering/);
});

test("a screenshot of a covered window that renders no frames fails after frameTimeoutMs", { timeout: 2000 }, async () => {
  const ext = await loadExtension();
  const opened = await ext.executeTool("open_tab", { url: "https://agent.example/" });
  ext.occludedTabs.add(opened.tabId);
  await assert.rejects(ext.executeTool("screenshot", { tabId: opened.tabId, frameTimeoutMs: 50 }), /no frame/);
});

test("activate_tab is the one tool that still brings a tab and its window to the front", async () => {
  const ext = await loadExtension();
  await ext.executeTool("activate_tab", { tabId: USER_OTHER_TAB });
  assert.deepEqual(ext.userView(), { focusedWindowId: USER_WINDOW, userActiveTabId: USER_OTHER_TAB });
});
