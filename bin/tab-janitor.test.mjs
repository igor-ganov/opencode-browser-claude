import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planCleanup, createTabJanitor, policyFromEnv, DEFAULT_POLICY } from "./tab-janitor.mjs";

const MIN = 60 * 1000;
const NOW = 1_000_000_000_000;
const policy = { ...DEFAULT_POLICY };

const agentTab = (id, extra = {}) => ({ id, url: `https://example.test/${id}`, title: `Tab ${id}`, agentWindow: true, active: false, windowFocused: false, ...extra });
const userTab = (id) => ({ ...agentTab(id), agentWindow: false });
const ledger = (alive, tabs) => ({ alive, sessionId: alive ? "live" : "dead", tabs });
const plan = (input) => planCleanup({ now: NOW, policy, claims: [], ledgers: [], seen: {}, ...input });
const closedIds = (input) => plan(input).map((entry) => entry.tabId).sort((a, b) => a - b);

test("tabs in the user's own windows are never closed, however idle and unowned", () => {
  assert.deepEqual(closedIds({ tabs: [userTab(1), userTab(2)], seen: { 1: { firstAt: NOW - 999 * MIN }, 2: { firstAt: NOW - 999 * MIN } } }), []);
});

test("a tab a session claims is never closed", () => {
  const tabs = [agentTab(5)];
  const ledgers = [ledger(false, { 5: { lastUsedAt: NOW - 999 * MIN } })];
  assert.deepEqual(closedIds({ tabs, ledgers, claims: [{ tabId: 5, sessionId: "other" }] }), []);
});

test("a tab whose owning session ended closes after the orphan grace, not before", () => {
  const tabs = [agentTab(1), agentTab(2)];
  const ledgers = [ledger(false, { 1: { lastUsedAt: NOW - policy.orphanGraceMs - MIN }, 2: { lastUsedAt: NOW - MIN } })];
  assert.deepEqual(plan({ tabs, ledgers }).map(({ tabId, reason }) => ({ tabId, reason })), [{ tabId: 1, reason: "owner-gone" }]);
});

test("a live session's tab closes only once idle past the idle limit", () => {
  const tabs = [agentTab(1), agentTab(2)];
  const ledgers = [ledger(true, { 1: { lastUsedAt: NOW - policy.idleMs - MIN }, 2: { lastUsedAt: NOW - policy.orphanGraceMs - MIN } })];
  assert.deepEqual(plan({ tabs, ledgers }).map(({ tabId, reason }) => ({ tabId, reason })), [{ tabId: 1, reason: "idle" }]);
});

test("a tab waiting for the owner survives its session and the idle limit until the waiting limit", () => {
  const tabs = [agentTab(1), agentTab(2)];
  const ledgers = [ledger(false, {
    1: { lastUsedAt: NOW - policy.idleMs - 60 * MIN, waiting: true },
    2: { lastUsedAt: NOW - policy.waitingMs - MIN, waiting: true },
  })];
  assert.deepEqual(plan({ tabs, ledgers }).map(({ tabId, reason }) => ({ tabId, reason })), [{ tabId: 2, reason: "waiting-expired" }]);
});

test("an agent-window tab nobody recorded closes after the idle limit; the tab the owner is looking at stays", () => {
  const old = { firstAt: NOW - policy.idleMs - MIN };
  const tabs = [agentTab(1), agentTab(2), agentTab(3, { active: true, windowFocused: true })];
  const seen = { 1: old, 2: { firstAt: NOW - MIN }, 3: old };
  assert.deepEqual(plan({ tabs, seen }).map(({ tabId, reason }) => ({ tabId, reason })), [{ tabId: 1, reason: "unowned" }]);
});

test("over the cap, the oldest idle unowned tabs close first; live-owned and fresh tabs are kept", () => {
  const max = policy.maxAgentTabs;
  const liveTabs = Object.fromEntries(Array.from({ length: max }, (_, i) => [100 + i, { lastUsedAt: NOW - MIN }]));
  const unowned = [1, 2, 3, 4, 5];
  const seen = Object.fromEntries(unowned.map((id) => [id, { firstAt: NOW - (10 - id) * MIN }]));
  const fresh = agentTab(9);
  const tabs = [...Object.keys(liveTabs).map((id) => agentTab(Number(id))), ...unowned.map((id) => agentTab(id)), fresh];
  const result = plan({ tabs, ledgers: [ledger(true, liveTabs)], seen: { ...seen, 9: { firstAt: NOW } } });
  // max + 5 unowned + 1 fresh: 6 over the cap, but only the 5 idle unowned may go, oldest first.
  assert.deepEqual(result.map(({ tabId, reason }) => ({ tabId, reason })), unowned.map((tabId) => ({ tabId, reason: "cap" })));
});

test("policyFromEnv reads overrides and keeps defaults for missing or invalid values", () => {
  const read = policyFromEnv({ OPENCODE_BROWSER_TAB_IDLE_MS: "1000", OPENCODE_BROWSER_TAB_MAX: "x" });
  assert.equal(read.idleMs, 1000);
  assert.equal(read.maxAgentTabs, DEFAULT_POLICY.maxAgentTabs);
});

/* ---------------- janitor against a fake browser ---------------- */

const fakeBrowser = (tabs, claims = []) => {
  const closed = [];
  return {
    closed,
    tabs,
    getTabs: async () => tabs.filter((tab) => !closed.includes(tab.id)),
    listClaims: async () => claims,
    closeTab: async (tabId) => { closed.push(tabId); },
  };
};

const withDir = async (run) => {
  const dir = await mkdtemp(join(tmpdir(), "tab-janitor-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("tabs of a session whose process ended are closed by another session's sweep; the user's window is untouched", () =>
  withDir(async (dir) => {
    let clock = NOW;
    const now = () => clock;
    const browser = fakeBrowser([agentTab(11), agentTab(12), userTab(13)]);
    const deadPid = 999_999;
    const owner = createTabJanitor({ dir, pid: deadPid, sessionId: "a", policy, browser, now, isPidAlive: () => false, log: () => {} });
    await owner.record(11);
    await owner.record(12);
    await owner.record(13);
    clock += policy.orphanGraceMs + MIN;
    const sweeper = createTabJanitor({ dir, pid: process.pid, sessionId: "b", policy, browser, now, isPidAlive: (pid) => pid !== deadPid, log: () => {} });
    const report = await sweeper.sweep({ dryRun: false });
    assert.deepEqual(browser.closed.sort(), [11, 12]);
    assert.deepEqual(report.closed.map((entry) => entry.reason), ["owner-gone", "owner-gone"]);
    const lines = (await readFile(join(dir, "cleanup.log"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.tabId).sort(), [11, 12]);
    // The dead owner's ledger keeps only the tab that still exists (13, in the user's window).
    await sweeper.sweep({ dryRun: false });
    assert.deepEqual(browser.closed.sort(), [11, 12]);
  }));

test("a dry run reports what would close and closes nothing", () =>
  withDir(async (dir) => {
    let clock = NOW;
    const browser = fakeBrowser([agentTab(21)]);
    const owner = createTabJanitor({ dir, pid: 1, sessionId: "a", policy, browser, now: () => clock, isPidAlive: () => false, log: () => {} });
    await owner.record(21);
    clock += policy.orphanGraceMs + MIN;
    const sweeper = createTabJanitor({ dir, pid: 2, sessionId: "b", policy, browser, now: () => clock, isPidAlive: (pid) => pid === 2, log: () => {} });
    const report = await sweeper.sweep({ dryRun: true });
    assert.deepEqual(report.wouldClose.map((entry) => entry.tabId), [21]);
    assert.deepEqual(browser.closed, []);
    assert.equal((await readdir(dir)).includes("cleanup.log"), false);
  }));

test("a live owner's heartbeat keeps its tabs; a stale heartbeat counts as an ended session even if the pid was reused", () =>
  withDir(async (dir) => {
    let clock = NOW;
    const browser = fakeBrowser([agentTab(31)]);
    const owner = createTabJanitor({ dir, pid: 7, sessionId: "a", policy, browser, now: () => clock, isPidAlive: () => true, log: () => {} });
    await owner.record(31);
    clock += policy.orphanGraceMs + MIN;
    await owner.heartbeat();
    const sweeper = createTabJanitor({ dir, pid: 8, sessionId: "b", policy, browser, now: () => clock, isPidAlive: () => true, log: () => {} });
    assert.deepEqual((await sweeper.sweep({ dryRun: false })).closed, []);
    clock += policy.staleHeartbeatMs + MIN;
    assert.deepEqual((await sweeper.sweep({ dryRun: false })).closed.map((entry) => entry.tabId), [31]);
  }));

test("a url change counts as activity on an unrecorded tab", () =>
  withDir(async (dir) => {
    let clock = NOW;
    const tab = agentTab(41);
    const browser = fakeBrowser([tab]);
    const sweeper = createTabJanitor({ dir, pid: 2, sessionId: "b", policy, browser, now: () => clock, isPidAlive: () => true, log: () => {} });
    await sweeper.sweep({ dryRun: false });
    clock += policy.idleMs - MIN;
    tab.url = "https://example.test/navigated";
    await sweeper.sweep({ dryRun: false });
    clock += 2 * MIN;
    assert.deepEqual((await sweeper.sweep({ dryRun: false })).closed, []);
    clock += policy.idleMs;
    assert.deepEqual((await sweeper.sweep({ dryRun: false })).closed.map((entry) => entry.reason), ["unowned"]);
  }));

test("a tab the session closed itself leaves its ledger", () =>
  withDir(async (dir) => {
    const browser = fakeBrowser([agentTab(51)]);
    const owner = createTabJanitor({ dir, pid: 3, sessionId: "a", policy, browser, now: () => NOW, isPidAlive: () => true, log: () => {} });
    await owner.record(51);
    await owner.forget(51);
    const files = (await readdir(dir)).filter((name) => name.endsWith(".json") && name !== "janitor.json");
    const saved = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
    assert.deepEqual(saved.tabs, {});
  }));
