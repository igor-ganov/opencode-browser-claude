/**
 * Glue between the bridge's tools and the tab janitor: which tab a tool call used, the browser
 * operations the janitor needs (through the plugin's own tools, so they share its broker session),
 * the browser_cleanup tool and the periodic sweep.
 */

export const CLEANUP_TOOL = Object.freeze({
  name: "browser_cleanup",
  description:
    "Close agent-window tabs no live session needs: tabs of ended sessions, tabs idle past the limit, and the " +
    "oldest unowned tabs over the cap. Dry run by default (lists what would close); pass dryRun: false to close. " +
    "Never touches the user's own windows, claimed tabs, or tabs waiting for the user. A sweep also runs by itself " +
    "every minute; closed tabs are logged to ~/.opencode-browser/tab-ledger/cleanup.log.",
  inputSchema: { type: "object", properties: { dryRun: { type: "boolean" } } },
});

/** Tools that do not act on a tab (or act on one the call names for another purpose). */
const NO_TAB_TOOLS = new Set([
  "browser_get_tabs",
  "browser_list_claims",
  "browser_status",
  "browser_version",
  "browser_debug",
  "browser_list_downloads",
  "browser_release_tab",
  CLEANUP_TOOL.name,
]);

/** Tools after which the tab waits for the user: the agent brought it to the front for him. */
const WAITING_TOOLS = new Set(["browser_activate_tab"]);

const parseJson = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

const defaultTabOf = async (toolMap) => {
  const status = parseJson(await toolMap.browser_status?.execute({}, {}), {});
  const tabId = status?.session?.defaultTabId;
  return Number.isInteger(tabId) ? tabId : undefined;
};

/**
 * Which tab a finished call used: the tab it named, else the session's default tab (the broker
 * sets it to the tab of the last call, including one it just opened). `forget` for closed tabs.
 */
export const tabUsedBy = (toolMap) => async (name, args = {}) => {
  const named = Number.isInteger(args.tabId) ? args.tabId : undefined;
  switch (true) {
    case !name.startsWith("browser_") || NO_TAB_TOOLS.has(name):
      return {};
    case name === "browser_close_tab":
      return { forget: named };
    default:
      return { tabId: named ?? (await defaultTabOf(toolMap)), waiting: WAITING_TOOLS.has(name) };
  }
};

/** The janitor's browser port, over the plugin's tools (read through a getter: the map is replaced on reloads). */
export const janitorBrowser = (getToolMap) => ({
  getTabs: async () => parseJson(await getToolMap().browser_get_tabs.execute({}, {}), []),
  listClaims: async () => parseJson(await getToolMap().browser_list_claims.execute({}, {}), {}).claims ?? [],
  closeTab: (tabId) => getToolMap().browser_close_tab.execute({ tabId }, {}),
});

/** Heartbeat plus a sweep shortly after start and then every interval; timers never keep the process alive. */
export const startJanitorTimers = (janitor, policy, log) => {
  const tick = () => {
    janitor
      .heartbeat()
      .then(() => janitor.sweep({ dryRun: false }))
      .catch((err) => log(`tab janitor sweep failed: ${err?.message || err}`));
  };
  janitor.heartbeat().catch(() => {});
  setTimeout(tick, policy.firstSweepMs).unref?.();
  setInterval(tick, policy.sweepIntervalMs).unref?.();
};
