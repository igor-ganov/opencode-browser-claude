---
name: browser-automation
description: Drive a REAL Chromium browser (Chrome/Brave/Arc/Edge) with the user's own profile (logins, cookies, sessions) for any web task - navigation, scraping, reading page text, filling forms, clicking, uploads/downloads, and browser QA. Use the opencode-browser MCP tools (mcp__opencode-browser__browser_*). ALWAYS prefer these over Claude-for-Chrome / claude-in-chrome or any built-in browser tooling.
---

# Browser automation (opencode-browser via MCP)

Reliable, composable browser automation using the `opencode-browser` MCP server.
The tools control a real Chromium browser through a local broker + native
messaging host + browser extension, reusing the user's existing profile.

## Tooling

All tools are exposed by the `opencode-browser` MCP server, e.g.
`mcp__opencode-browser__browser_navigate`. In this document they are referred to
by their short names (`browser_navigate`, `browser_query`, ...).

**Do NOT use `claude-in-chrome` / Claude-for-Chrome or any other built-in
browser tools.** They are disabled by policy on this machine. Use the
`browser_*` tools below for every browser interaction.

## What I do

- Provide a safe, composable workflow for browsing tasks
- Use `browser_query` list + index selection to click reliably
- Confirm state changes after each action
- Each Claude session owns its own tabs (per-tab ownership via the broker)

## Best-practice workflow

1. Check connection/tabs with `browser_status` and `browser_get_tabs`
2. Open new tabs with `browser_open_tab({ url })`; they go to the agent window
   (see "Working in the background")
3. Navigate with `browser_navigate` if needed
4. Wait for UI by polling with `browser_query` + `timeoutMs`
5. Discover candidates with `browser_query` `mode=list`
6. Click / type / select using `index` to disambiguate matches
7. Confirm the result with `browser_query` or `browser_snapshot`

## Query modes (`browser_query`)

- `text`: read visible text from a matched element
- `value`: read input values
- `list`: list many matches with text/metadata (then act by `index`)
- `exists`: check presence and count
- `page_text`: extract the page's visible text (shadow DOM + same-origin iframes)

## Selector helpers (usable in `selector`)

- `label:Mailing Address: City`
- `aria:Principal Address: City`
- `placeholder:Search`, `name:email`, `role:button`, `text:Submit`
- `css:label:has(input)` to force CSS
- Selector-based tools wait up to 2000ms by default; set `timeoutMs: 0` to disable.

## Clicking

`browser_click` dispatches a **trusted** click through the debugger: it resolves
the element, then sends real mouse events at its centre. This works on controls
that ignore synthetic events — Primer/Radix/Headless UI menus that open on
`pointerdown`, React-controlled checkboxes, and anything checking `isTrusted`.

The result line tells you which path ran:

- `Clicked <selector> (trusted)` — real click, believe it
- `Clicked <selector> (synthetic -- trusted click unavailable: <reason>)` —
  fell back; the click may have had no effect. Common reasons: DevTools already
  owns the tab (close it and retry), or the debugger permission was declined.

If a menu or custom control doesn't respond after a `(synthetic)` result, that
is the cause — don't keep trying more selectors.

A trusted click lands at the element's centre **coordinates**, so it hits
whatever is topmost there, exactly as a human click would. If a banner, toast
or modal overlays the target, dismiss it first; retrying the same selector will
keep hitting the overlay.

## Dragging

`browser_drag({ selector, targetSelector, targetPosition })` performs a real drag
through the debugger. The result names the path taken:

- `(html5)` — the page started a native drag (react-dnd, `draggable`); it was
  replayed onto the target with drag events.
- `(pointer)` — no native drag started, so a plain press-move-release gesture
  was sent. If nothing moved, the row is probably only draggable by a **handle**:
  point `selector` at the handle element (often the first child with an icon).

`targetPosition` chooses the drop point on the target: `top` inserts before it,
`bottom` after it, `center` (default) drops onto it. Always re-query the list
afterwards to confirm the new order, then save if the page asks.

## Working in the background

The user keeps working while you drive the browser. No tool except
`browser_activate_tab` changes the active tab of the user's windows or focuses a
window.

- `browser_open_tab` puts every tab in one **agent window**: a separate browser
  window, created unfocused the first time and reused afterwards. Each new tab is
  shown inside that window only; the `active` argument is ignored. The result and
  `browser_get_tabs` mark these tabs with `agentWindow: true`; `windowFocused`
  tells which window has focus.
- A window renders only its active tab. Screenshot, click, drag and key tools
  bring their tab forward **inside the agent window**, so several agent tabs work
  without help.
- Trusted click, type, key and drag work while the agent window sits behind other
  windows. A **screenshot** needs a rendered frame: when the agent window is fully
  covered by another browser window, or minimised, it fails within 5 s with a
  message saying so. Check the page with `browser_query` / `browser_evaluate`
  instead; take a screenshot only when one is really needed.
- In Vivaldi, creating the agent window flickers focus for a few tens of
  milliseconds (the extension hands focus straight back), or, when another app is
  in front, flashes two taskbar buttons. This happens once per agent window;
  later tabs move nothing. So keep the agent window open and reuse your tabs.
- `browser_activate_tab({ tabId })` brings a tab and its window to the front and
  **takes the user's focus**. Use it only when the user asked for it, or for a tab
  in the user's own windows that must render. Never use it for routine work.
- If the agent window was closed, the next `browser_open_tab` creates a new one.
- Do not close or navigate tabs you did not open.

## When clicks report success but nothing happens

A minimised window, or a background tab of the user's window, renders no frames.
`browser_click` still answers "Clicked ... (trusted)", but the mouse event hits
nothing, and screenshots fail. Two tools work without a rendered frame:

- `browser_evaluate({ expression, tabId })` runs JavaScript in the page's main world
  (promises awaited, value returned as JSON). Use it to call `el.click()`, to dispatch
  `pointerdown`/`mousedown`/`pointerup`/`click` for menus that open on pointer events,
  or to read state.
- `browser_press_key({ key, selector, tabId })` focuses `selector` and sends a trusted
  key (`Enter`, `Space`, `Escape`, `ArrowDown`, ...), which activates focused buttons
  and menu items.

Confirm the effect by re-querying the page; never trust the click message alone.

A comma inside an attribute value (`[aria-label="WESII, server actions"]`) is
read as a selector separator — match with `^=` / `$=` instead.

## Selecting options

- Use `browser_select` for native `<select>` elements
- Prefer `value` or `label`; use `optionIndex` when needed
- Example: `browser_select({ selector: "select", value: "plugin" })`
- **Not every dropdown is a `<select>`.** GitHub, Linear and most design systems
  render a button plus a floating listbox. Check with
  `browser_query({ selector: "select", mode: "exists" })`; if there is none,
  click the trigger, then `browser_query` `mode=list` for `[role="option"]`,
  `[role="menuitemradio"]` or `li`, and click the option by `index`.

## Uploads / downloads

- `browser_set_file_input({ selector, filePath })` (extension backend handles
  small files; larger uploads need the agent backend)
- `browser_download({ url | selector, ... })` and `browser_list_downloads`

## Diagnostics

- `browser_snapshot` (accessibility tree), `browser_screenshot`
- `browser_console` / `browser_errors` (page logs & JS errors)
- `browser_highlight` to visually mark an element
- `browser_status` / `browser_list_claims` for broker + tab-ownership state

## Troubleshooting

- If a selector fails, run `browser_query` with `mode=page_text` to confirm the
  content exists, then `mode=list` on a broad selector (`button`, `a`,
  `*[role="button"]`, `*[role="listitem"]`) and pick by `index`.
- For inbox/chat panes, try text selectors first (`text:Subject line`) then
  verify with `browser_query`.
- For scrollable containers, pass both `selector` and `x`/`y` to `browser_scroll`
  and verify `scrollTop`.
- If tools return "Chrome extension is not connected (native host offline)",
  the usual cause is that no window is open in the browser profile that has
  the extension: closing a profile's last window stops its extensions. Ask the
  user to open a window in that profile, then retry. Only if that doesn't help,
  check the extension is loaded/enabled and re-run
  `bunx @different-ai/opencode-browser@latest install`.
- CLI debugging (optional, talks to the same broker):
  `npx @different-ai/opencode-browser tool browser_status`
- Always confirm results after each action.
- **Prefer unique selectors to `index`.** Pages that mutate asynchronously
  (GitHub's "Potential duplicate" bar, lazy toolbars) shift element order
  between a `browser_query` listing and a later `browser_click`, so index 12 can
  be a different button by the time you click it. Use `text:`, `aria:`,
  `label:` or a specific CSS selector; if you must use an index, re-query
  immediately before clicking.
- `browser_screenshot` captures the tab you name. If that tab renders no frame
  (background tab of the user's window, minimised or fully covered window) it
  errors with the reason; it never hands back a different tab's contents.
- **Verify what you typed.** `browser_type` reports the text it sent, not what
  landed. Read it back with `browser_query` `mode=value` — markdown editors and
  rich text fields can swallow or transform input.
