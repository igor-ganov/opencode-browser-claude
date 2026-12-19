import test from "node:test";
import assert from "node:assert/strict";
import outlook, { resolveAddress } from "./index.mjs";
import { mailboxUrl } from "./pages.mjs";

const fakeBrowser = ({ toggles = true } = {}) => {
  const calls = [];
  const state = { unread: true };
  const rows = [
    { id: "a", unread: true, lines: ["Ann", "Invoice", "Please pay", "10:00"] },
    { id: "b", unread: false, lines: ["Bob", "Hi", "x"] },
    { id: "c", unread: true, lines: ["Cy", "Lunch?", "y"] },
  ];
  return {
    calls,
    call: async (name, args) => {
      calls.push([name, args]);
      if (name === "browser_open_tab") return JSON.stringify({ tabId: 7 });
      if (name === "browser_click" && toggles) state.unread = !state.unread;
      return "ok";
    },
    evaluate: async (expression) => {
      if (expression === "location.origin") return "https://outlook.cloud.microsoft";
      if (expression.includes("Reading Pane")) return { ready: true, text: "Body text" };
      if (expression.includes("role=\"option\"") && expression.includes("no items")) return { ready: true };
      if (expression.includes("isUnread = ") && !expression.includes("leafLines")) return { found: true, unread: state.unread };
      if (expression.includes("leafLines")) return rows;
      return { found: true, unread: state.unread };
    },
  };
};

const tools = (browser, config = {}) =>
  Object.fromEntries(outlook.tools({ browser, config: { settleMs: 0, ...config }, log: () => {} }).map((t) => [t.name, t]));

test("mailboxUrl carries the account address as login_hint", () => {
  assert.equal(mailboxUrl("me@corp.com"), "https://outlook.office.com/mail/?login_hint=me%40corp.com");
  assert.equal(mailboxUrl(undefined), "https://outlook.office.com/mail/");
});

test("resolveAddress maps aliases, falls back to default, accepts raw addresses", () => {
  const config = { accounts: { work: "w@corp.com", home: "h@x.com" }, defaultAccount: "home" };
  assert.equal(resolveAddress(config, "work"), "w@corp.com");
  assert.equal(resolveAddress(config, undefined), "h@x.com");
  assert.equal(resolveAddress(config, "z@y.com"), "z@y.com");
});

test("the mailbox tab is made visible before the list is awaited, and an old extension without the tool is tolerated", async () => {
  const browser = fakeBrowser();
  const original = browser.call;
  browser.call = async (name, args) => { if (name === "browser_keep_visible") throw new Error("Unknown tool"); return original(name, args); };
  await tools(browser).list_unread.execute({});
  assert.ok(browser.calls.some(([n]) => n === "browser_open_tab"));
});

test("list_unread returns only unread rows, parsed, and closes the tab", async () => {
  const browser = fakeBrowser();
  const result = JSON.parse(await tools(browser, { accounts: { work: "w@corp.com" } }).list_unread.execute({ account: "work" }));
  assert.deepEqual(result.messages.map((m) => [m.id, m.sender, m.subject]), [["a", "Ann", "Invoice"], ["c", "Cy", "Lunch?"]]);
  assert.equal(browser.calls[0][1].url, "https://outlook.office.com/mail/?login_hint=w%40corp.com");
  assert.deepEqual(browser.calls.at(-1), ["browser_close_tab", { tabId: 7 }]);
});

test("mark_read opens each message by deep link, toggles only when needed, verifies", async () => {
  const browser = fakeBrowser();
  const result = JSON.parse(await tools(browser).mark_read.execute({ ids: ["a"] }));
  assert.deepEqual(result.results, [{ id: "a", ok: true }]);
  const nav = browser.calls.find(([n]) => n === "browser_navigate")[1];
  assert.equal(nav.url, "https://outlook.cloud.microsoft/mail/inbox/id/a");
  assert.equal(browser.calls.filter(([n]) => n === "browser_click").length, 1);
});

test("mark_unread on an already unread message does not click the toggle", async () => {
  const browser = fakeBrowser();
  const result = JSON.parse(await tools(browser).mark_unread.execute({ ids: ["a"] }));
  assert.deepEqual(result.results, [{ id: "a", ok: true }]);
  assert.equal(browser.calls.filter(([n]) => n === "browser_click").length, 0);
});

test("mark_read reports ok:false when the toggle does not change the row", async () => {
  const result = JSON.parse(await tools(fakeBrowser({ toggles: false })).mark_read.execute({ ids: ["a"] }));
  assert.deepEqual(result.results, [{ id: "a", ok: false }]);
});

test("a mailbox that never loads closes its tab and explains the sign-in", async () => {
  const browser = fakeBrowser();
  browser.evaluate = async () => ({ ready: false });
  await assert.rejects(tools(browser, { loadTimeoutMs: 1, settleMs: 0 }).list_unread.execute({}), /sign in to Outlook/);
  assert.equal(browser.calls.filter(([n]) => n === "browser_navigate").length, 1);
  assert.deepEqual(browser.calls.at(-1), ["browser_close_tab", { tabId: 7 }]);
});

test("read_message returns the reading pane text", async () => {
  const result = JSON.parse(await tools(fakeBrowser()).read_message.execute({ id: "a" }));
  assert.deepEqual(result, { id: "a", text: "Body text" });
});
