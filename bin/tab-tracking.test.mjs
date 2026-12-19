import test from "node:test";
import assert from "node:assert/strict";
import { tabUsedBy } from "./tab-tracking.mjs";

const toolMap = { browser_status: { execute: async () => JSON.stringify({ session: { defaultTabId: 42 } }) } };
const used = tabUsedBy(toolMap);

test("a call that names a tab records that tab; one that does not records the session's default tab", async () => {
  assert.deepEqual(await used("browser_click", { tabId: 5 }), { tabId: 5, waiting: false });
  assert.deepEqual(await used("browser_open_tab", { url: "https://x.test" }), { tabId: 42, waiting: false });
});

test("activating a tab marks it as waiting for the user", async () => {
  assert.deepEqual(await used("browser_activate_tab", { tabId: 9 }), { tabId: 9, waiting: true });
});

test("closing a tab forgets it; listing, status and module tools record nothing", async () => {
  assert.deepEqual(await used("browser_close_tab", { tabId: 9 }), { forget: 9 });
  for (const name of ["browser_get_tabs", "browser_status", "browser_list_claims", "browser_cleanup", "outlook_list_unread"]) {
    assert.deepEqual(await used(name, {}), {}, name);
  }
});
