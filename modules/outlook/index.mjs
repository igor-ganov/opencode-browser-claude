/**
 * Outlook on the web sub-module: read mail through the user's signed-in browser session.
 * No OAuth app or token is needed; the account is picked by address (`login_hint`).
 *
 * modules.json:
 *   { "outlook": { "accounts": { "work": "me@corp.com" }, "defaultAccount": "work",
 *                  "baseUrl": "https://outlook.office.com/mail/" } }
 * A tool's `account` argument may be a configured alias or a plain address.
 */
import {
  mailboxUrl, messageUrl, originScript, listRowsScript, listReadyScript, paneScript,
  rowUnreadScript, READ_TOGGLE_SELECTOR,
} from "./pages.mjs";

const LIST_TIMEOUT_MS = 30000;
const POLL_MS = 400;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const EVALUATE_TIMEOUT_MS = 8000;
const SETTLE_MS = 2500;

const withTimeout = (promise, ms) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("evaluate timed out")), ms))]);

/**
 * Re-runs a page check until it satisfies `accept`. An evaluate that fails or hangs because the tab is
 * still navigating (a fresh tab hangs the debugger until it has a URL) counts as "not yet".
 */
const poll = async (browser, tabId, script, accept, timeoutMs, onError = () => {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await withTimeout(browser.evaluate(script, tabId), EVALUATE_TIMEOUT_MS).catch((err) => { onError(err); });
    if (accept(value) || Date.now() > deadline) return value;
    await sleep(POLL_MS);
  }
};

const json = (value) => JSON.stringify(value, undefined, 2);

export const resolveAddress = (config, account) => {
  const accounts = config.accounts || {};
  const chosen = account || config.defaultAccount || Object.keys(accounts)[0];
  return accounts[chosen] || chosen;
};

const parseRow = (row) => {
  const [sender = "", subject = "", ...rest] = row.lines;
  return { id: row.id, unread: row.unread, sender, subject, preview: rest.join(" ").slice(0, 200) };
};

/** One load attempt: the list rendered, or the last page error for the report. */
const awaitList = async (browser, tabId, timeoutMs) => {
  let lastError;
  const ready = await poll(browser, tabId, listReadyScript(), (v) => v?.ready, timeoutMs, (err) => { lastError = err?.message; });
  return { ok: ready?.ready === true, lastError };
};

/**
 * Opens the mailbox in a tab and waits for the message list. The first load after the bridge starts can
 * stall (cold debugger attach), so a failed attempt reloads the tab once before giving up.
 */
const openMailbox = async ({ browser, config }, account) => {
  const address = resolveAddress(config, account);
  const url = mailboxUrl(address, config.baseUrl);
  const timeoutMs = config.loadTimeoutMs ?? LIST_TIMEOUT_MS;
  const { tabId } = JSON.parse(await browser.call("browser_open_tab", { url, active: false }));
  // Tabs in the unfocused agent window are hidden and Outlook draws nothing; older extensions lack this tool.
  await browser.call("browser_keep_visible", { tabId }).catch(() => undefined);
  await sleep(config.settleMs ?? SETTLE_MS);
  let attempt = await awaitList(browser, tabId, timeoutMs);
  if (!attempt.ok) {
    await browser.call("browser_navigate", { url, tabId }).catch(() => undefined);
    attempt = await awaitList(browser, tabId, timeoutMs);
  }
  if (!attempt.ok) {
    await browser.call("browser_close_tab", { tabId });
    throw new Error(`Mailbox ${address || "(default)"} did not load: sign in to Outlook in this browser profile first.${attempt.lastError ? ` (last error: ${attempt.lastError})` : ""}`);
  }
  return { tabId, address };
};

const withMailbox = async (ctx, account, work) => {
  const mailbox = await openMailbox(ctx, account);
  try {
    return await work(mailbox);
  } finally {
    await ctx.browser.call("browser_close_tab", { tabId: mailbox.tabId }).catch(() => undefined);
  }
};

const listUnread = (ctx) => ({ account, limit = 25 }) =>
  withMailbox(ctx, account, async ({ tabId, address }) => {
    const rows = await ctx.browser.evaluate(listRowsScript(Math.min(limit * 4, 200)), tabId);
    const unread = rows.filter((r) => r.unread).slice(0, limit).map(parseRow);
    return json({ account: address, count: unread.length, messages: unread });
  });

const PANE_TIMEOUT_MS = 15000;
const STATE_TIMEOUT_MS = 5000;

/** Opens the message by deep link in the mailbox tab and returns the reading pane text. */
const openMessage = async ({ browser }, tabId, id) => {
  const origin = await poll(browser, tabId, originScript(), Boolean, PANE_TIMEOUT_MS);
  await browser.call("browser_navigate", { url: messageUrl(origin, id), tabId });
  const pane = await poll(browser, tabId, paneScript(), (v) => v?.ready, PANE_TIMEOUT_MS);
  if (!pane?.ready) throw new Error(`Message ${id} did not open; take its id from outlook_list_unread.`);
  return pane.text;
};

const readMessage = (ctx) => ({ account, id }) =>
  withMailbox(ctx, account, async ({ tabId }) => json({ id, text: await openMessage(ctx, tabId, id) }));

/** Sets one message to the wanted state with the toolbar toggle, then verifies it in the list. */
const setOne = async ({ browser }, tabId, id, wantUnread) => {
  const before = await browser.evaluate(rowUnreadScript(id), tabId);
  if (!before?.found) return { id, ok: false, reason: "message not in the visible list" };
  if (before.unread !== wantUnread) await browser.call("browser_click", { selector: READ_TOGGLE_SELECTOR, tabId });
  const after = await poll(browser, tabId, rowUnreadScript(id), (v) => v?.found && v.unread === wantUnread, STATE_TIMEOUT_MS);
  return { id, ok: after?.found === true && after.unread === wantUnread };
};

const setReadState = (ctx, wantUnread) => ({ account, ids }) =>
  withMailbox(ctx, account, async ({ tabId }) => {
    const results = [];
    for (const id of ids) {
      await openMessage(ctx, tabId, id);
      results.push(await setOne(ctx, tabId, id, wantUnread));
    }
    return json({ results });
  });

const accountProp = { type: "string", description: "Configured alias or mailbox address; defaults to the configured default account." };
const idsProp = { type: "array", items: { type: "string" }, description: "Message ids from outlook_list_unread." };

export default {
  description: "Read Outlook mail via the signed-in browser session",
  tools: (ctx) => [
    {
      name: "list_unread",
      description: "List unread messages in the account's inbox view (id, sender, subject, preview).",
      inputSchema: { type: "object", properties: { account: accountProp, limit: { type: "number" } } },
      execute: listUnread(ctx),
    },
    {
      name: "read_message",
      description: "Open a message by id and return the text of the reading pane. Outlook may mark it read after a delay.",
      inputSchema: { type: "object", properties: { account: accountProp, id: { type: "string" } }, required: ["id"] },
      execute: readMessage(ctx),
    },
    {
      name: "mark_read",
      description: "Mark messages as read. Returns per-id ok flags verified against the list.",
      inputSchema: { type: "object", properties: { account: accountProp, ids: idsProp }, required: ["ids"] },
      execute: setReadState(ctx, false),
    },
    {
      name: "mark_unread",
      description: "Mark messages as unread. Returns per-id ok flags verified against the list.",
      inputSchema: { type: "object", properties: { account: accountProp, ids: idsProp }, required: ["ids"] },
      execute: setReadState(ctx, true),
    },
  ],
};
