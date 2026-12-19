/**
 * Tab janitor: closes agent-window tabs that no live session needs any more.
 *
 * Every bridge process keeps a ledger of the tabs its session used (one file per process,
 * written only by that process, with a heartbeat). A sweep, run by whichever bridge process
 * holds the lock, reads all ledgers plus the browser's tabs and the broker's claims and closes
 * agent-window tabs that are:
 *   - owned by a session that ended (pid gone or heartbeat stale) and idle past the orphan grace;
 *   - idle past the idle limit, whoever owns them;
 *   - unrecorded (opened before the janitor, or by another client) and idle past the idle limit;
 *   - over the cap: the oldest idle tabs without a live owner go first.
 * Never touched: tabs outside the agent window, tabs a session claims, the active tab of the
 * focused window, and tabs waiting for the owner (activated for him) until the waiting limit.
 */
import { appendFileSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MIN = 60 * 1000;

export const DEFAULT_POLICY = Object.freeze({
  idleMs: 30 * MIN,
  orphanGraceMs: 10 * MIN,
  waitingMs: 4 * 60 * MIN,
  maxAgentTabs: 15,
  capMinIdleMs: 2 * MIN,
  staleHeartbeatMs: 3 * MIN,
  sweepIntervalMs: 1 * MIN,
  firstSweepMs: 10 * 1000,
});

const ENV_KEYS = Object.freeze({
  idleMs: "OPENCODE_BROWSER_TAB_IDLE_MS",
  orphanGraceMs: "OPENCODE_BROWSER_TAB_ORPHAN_MS",
  waitingMs: "OPENCODE_BROWSER_TAB_WAITING_MS",
  maxAgentTabs: "OPENCODE_BROWSER_TAB_MAX",
  capMinIdleMs: "OPENCODE_BROWSER_TAB_CAP_MIN_IDLE_MS",
  staleHeartbeatMs: "OPENCODE_BROWSER_TAB_STALE_MS",
  sweepIntervalMs: "OPENCODE_BROWSER_TAB_SWEEP_MS",
  firstSweepMs: "OPENCODE_BROWSER_TAB_FIRST_SWEEP_MS",
});

const numberOr = (fallback) => (raw) => {
  const value = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(value) && value >= 0 ? value : fallback;
};

export const policyFromEnv = (env) =>
  Object.fromEntries(Object.entries(DEFAULT_POLICY).map(([key, fallback]) => [key, numberOr(fallback)(env[ENV_KEYS[key]])]));

/* ------------------------------ planning (pure) ------------------------------ */

/** The most recent ledger entry for each tab, with its owner's liveness. */
const ownership = (ledgers) => {
  const byTab = new Map();
  for (const { alive, sessionId, tabs } of ledgers) {
    for (const [id, entry] of Object.entries(tabs)) {
      const tabId = Number(id);
      const current = byTab.get(tabId);
      if (!current || entry.lastUsedAt > current.lastUsedAt) byTab.set(tabId, { ...entry, alive, sessionId });
    }
  }
  return byTab;
};

/** Last activity: the owner's last tool call or a url change; an unrecorded tab counts from first sight. */
const lastActivityOf = (now, owner, seen) =>
  owner
    ? Math.max(owner.lastUsedAt, seen?.changedAt ?? 0)
    : seen?.changedAt ?? seen?.firstAt ?? now;

const describe = (now, owners, seen, claimed) => (tab) => {
  const owner = owners.get(tab.id);
  const lastActivity = lastActivityOf(now, owner, seen[tab.id]);
  return {
    tab,
    idleMs: now - lastActivity,
    lastActivity,
    owned: owner !== undefined,
    ownerAlive: owner?.alive === true,
    waiting: owner?.waiting === true,
    protected: claimed.has(tab.id) || (tab.active && tab.windowFocused),
  };
};

const reasonFor = (policy) => (item) => {
  switch (true) {
    case item.protected:
      return undefined;
    case item.waiting:
      return item.idleMs > policy.waitingMs ? "waiting-expired" : undefined;
    case item.idleMs > policy.idleMs:
      return item.owned ? "idle" : "unowned";
    case item.owned && !item.ownerAlive && item.idleMs > policy.orphanGraceMs:
      return "owner-gone";
    default:
      return undefined;
  }
};

const capVictims = (policy, kept) => {
  const excess = kept.length - policy.maxAgentTabs;
  return excess <= 0
    ? []
    : kept
        .filter((item) => !item.protected && !item.waiting && !item.ownerAlive && item.idleMs >= policy.capMinIdleMs)
        .sort((a, b) => a.lastActivity - b.lastActivity)
        .slice(0, excess);
};

const entryOf = (reason) => (item) => ({
  tabId: item.tab.id,
  url: item.tab.url,
  title: item.tab.title,
  reason,
  idleMinutes: Math.round(item.idleMs / MIN),
});

/**
 * Decides which tabs to close. `seen[tabId] = { firstAt, url, changedAt? }` is the janitor's own
 * record of when it first saw a tab and when its url last changed; `ledgers` are the sessions' records.
 */
export const planCleanup = ({ now, policy, tabs, claims, ledgers, seen }) => {
  const claimed = new Set(claims.map((claim) => claim.tabId));
  const items = tabs.filter((tab) => tab.agentWindow).map(describe(now, ownership(ledgers), seen, claimed));
  const reason = reasonFor(policy);
  const due = items.flatMap((item) => {
    const why = reason(item);
    return why ? [entryOf(why)(item)] : [];
  });
  const dueIds = new Set(due.map((entry) => entry.tabId));
  const kept = items.filter((item) => !dueIds.has(item.tab.id));
  return [...due, ...capVictims(policy, kept).map(entryOf("cap"))];
};

/* ------------------------------ state on disk ------------------------------ */

const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
};

const writeJson = (path, value) => {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, path);
};

const JANITOR_FILE = "janitor.json";
const LOCK_FILE = "janitor.lock";
const LOG_FILE = "cleanup.log";
const LOCK_STALE_MS = 2 * MIN;

const isLedgerFile = (name) => name.endsWith(".json") && name !== JANITOR_FILE;

const defaultIsPidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
};

const createExclusive = (path) => {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    return false;
  }
};

const lockAge = (path) => {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

/** One sweep at a time across processes; a lock left by a crashed sweep expires. */
const tryLock = (path) => {
  if (createExclusive(path)) return true;
  if (lockAge(path) <= LOCK_STALE_MS) return false;
  rmSync(path, { force: true });
  return createExclusive(path);
};

/** Updates the janitor's first-seen/url record: new tabs and url changes restart the clock. */
const nextSeen = (previous, tabs, now) =>
  Object.fromEntries(
    tabs
      .filter((tab) => tab.agentWindow)
      .map((tab) => {
        const before = previous[tab.id];
        const entry = !before ? { firstAt: now, url: tab.url } : before.url === tab.url ? before : { ...before, url: tab.url, changedAt: now };
        return [tab.id, entry];
      }),
  );

/**
 * @param {{ dir: string, pid: number, sessionId: string, policy: typeof DEFAULT_POLICY,
 *   browser: { getTabs: () => Promise<object[]>, listClaims: () => Promise<object[]>, closeTab: (tabId: number) => Promise<unknown> },
 *   now?: () => number, isPidAlive?: (pid: number) => boolean, log?: (line: string) => void }} deps
 */
export const createTabJanitor = ({ dir, pid, sessionId, policy, browser, now = Date.now, isPidAlive = defaultIsPidAlive, log = () => {} }) => {
  mkdirSync(dir, { recursive: true });
  const ledgerPath = join(dir, `${pid}-${sessionId}.json`);
  const state = { pid, sessionId, startedAt: now(), heartbeatAt: now(), tabs: {} };

  const save = () => {
    state.heartbeatAt = now();
    writeJson(ledgerPath, state);
  };

  const record = async (tabId, { waiting = false } = {}) => {
    if (!Number.isInteger(tabId)) return;
    const before = state.tabs[tabId];
    state.tabs[tabId] = { lastUsedAt: now(), waiting: waiting || before?.waiting === true };
    save();
  };

  const forget = async (tabId) => {
    delete state.tabs[tabId];
    save();
  };

  const readLedgers = () =>
    readdirSync(dir)
      .filter(isLedgerFile)
      .map((name) => ({ path: join(dir, name), data: readJson(join(dir, name), undefined) }))
      .filter(({ data }) => data && typeof data.tabs === "object")
      .map(({ path, data }) => ({
        path,
        data,
        alive: data.pid === pid ? true : now() - data.heartbeatAt < policy.staleHeartbeatMs && isPidAlive(data.pid),
        sessionId: data.sessionId,
        tabs: data.tabs,
      }));

  /** Drops vanished tabs from ended sessions' ledgers and deletes ledgers left empty. */
  const pruneLedgers = (ledgers, presentIds) => {
    for (const ledger of ledgers.filter((item) => !item.alive)) {
      const tabs = Object.fromEntries(Object.entries(ledger.tabs).filter(([id]) => presentIds.has(Number(id))));
      if (Object.keys(tabs).length === 0) rmSync(ledger.path, { force: true });
      else writeJson(ledger.path, { ...ledger.data, tabs });
    }
    const ownTabs = Object.keys(state.tabs).filter((id) => !presentIds.has(Number(id)));
    ownTabs.forEach((id) => delete state.tabs[id]);
    save();
  };

  const closeAll = async (entries) => {
    const closed = [];
    for (const entry of entries) {
      try {
        await browser.closeTab(entry.tabId);
        closed.push(entry);
        appendFileSync(join(dir, LOG_FILE), JSON.stringify({ at: new Date(now()).toISOString(), by: `${pid}-${sessionId}`, ...entry }) + "\n");
      } catch (err) {
        log(`tab janitor: closing tab ${entry.tabId} failed: ${err?.message || err}`);
      }
    }
    return closed;
  };

  const inspect = async (seenBase) => {
    const [tabs, claims] = await Promise.all([browser.getTabs(), browser.listClaims()]);
    const ledgers = readLedgers();
    const seen = nextSeen(seenBase, tabs, now());
    const plan = planCleanup({ now: now(), policy, tabs, claims, ledgers, seen });
    return { tabs, ledgers, seen, plan };
  };

  const summary = (tabs) => ({ agentTabs: tabs.filter((tab) => tab.agentWindow).length, maxAgentTabs: policy.maxAgentTabs });

  const dryRun = async () => {
    const { tabs, plan } = await inspect(readJson(join(dir, JANITOR_FILE), {}).seen ?? {});
    return { dryRun: true, ...summary(tabs), wouldClose: plan };
  };

  const realRun = async () => {
    const lockPath = join(dir, LOCK_FILE);
    if (!tryLock(lockPath)) return { dryRun: false, skipped: "another sweep is running", closed: [] };
    try {
      const { tabs, ledgers, seen, plan } = await inspect(readJson(join(dir, JANITOR_FILE), {}).seen ?? {});
      const closed = await closeAll(plan);
      const closedIds = new Set(closed.map((entry) => entry.tabId));
      const presentIds = new Set(tabs.map((tab) => tab.id).filter((id) => !closedIds.has(id)));
      pruneLedgers(ledgers, presentIds);
      writeJson(join(dir, JANITOR_FILE), { seen: Object.fromEntries(Object.entries(seen).filter(([id]) => presentIds.has(Number(id)))) });
      if (closed.length) log(`tab janitor closed ${closed.length} tab(s): ${closed.map((e) => `${e.tabId} (${e.reason})`).join(", ")}`);
      return { dryRun: false, ...summary(tabs), closed };
    } finally {
      rmSync(lockPath, { force: true });
    }
  };

  const sweep = ({ dryRun: dry = true } = {}) => (dry ? dryRun() : realRun());

  return { record, forget, heartbeat: async () => save(), sweep, ledgerPath };
};
