/**
 * Tools implemented only in this repo's patched extension (not in the upstream plugin bundle).
 *
 * The upstream plugin hard-codes its tool list, so these tools talk to the broker directly.
 * Requests carry the plugin's own sessionId (read from its public `browser_version` tool) so
 * tab ownership is shared with every other `browser_*` tool. This client never sends `hello`,
 * so closing its socket never releases the plugin's tab claims.
 */
import { createConnection } from "node:net";

const REQUEST_TIMEOUT_MS = 60000;

export const EXTENSION_TOOLS = [
  {
    name: "browser_drag",
    extensionTool: "drag",
    description:
      "Drag an element onto another element with real (trusted) mouse input. Handles HTML5 drag-and-drop " +
      "(react-dnd, native draggable) and pointer-based drag libraries. `targetPosition` picks where on the " +
      "target to drop: top (insert before), center, or bottom (insert after).",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        targetSelector: { type: "string" },
        index: { type: "number" },
        targetIndex: { type: "number" },
        targetPosition: { type: "string", enum: ["top", "center", "bottom"] },
        tabId: { type: "number" },
        timeoutMs: { type: "number" },
      },
      required: ["selector", "targetSelector"],
    },
  },
  {
    name: "browser_activate_tab",
    extensionTool: "activate_tab",
    description:
      "Bring a tab to the front and focus its window. This takes the user's focus: the only tool " +
      "that does. Tabs from browser_open_tab live in an unfocused agent window and need no " +
      "activation; use this only for a tab in the user's own windows that must render, or when a " +
      "screenshot reports that the agent window renders no frame.",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "number" } },
      required: ["tabId"],
    },
  },
  {
    name: "browser_keep_visible",
    extensionTool: "keep_visible",
    description:
      "Make a background tab render as a focused, visible page without taking the user's focus (CDP focus " +
      "emulation, kept until the tab closes). Pages in the unfocused agent window report visibilityState " +
      "'hidden' and many apps (Outlook, React lists) draw nothing until they are visible.",
    inputSchema: {
      type: "object",
      properties: { tabId: { type: "number" } },
      required: ["tabId"],
    },
  },
  {
    name: "browser_evaluate",
    extensionTool: "evaluate",
    description:
      "Evaluate a JavaScript expression in the page's main world (CDP Runtime.evaluate) and return its " +
      "JSON-serialisable value. Promises are awaited. Needs no rendered frame, so it works on background or " +
      "minimised windows where trusted clicks and screenshots stall; use it to call el.click(), dispatch " +
      "pointer events, or read state the DOM text does not show.",
    inputSchema: {
      type: "object",
      properties: {
        expression: { type: "string" },
        tabId: { type: "number" },
      },
      required: ["expression"],
    },
  },
  {
    name: "browser_press_key",
    extensionTool: "press_key",
    description:
      "Press a key with real (trusted) keyboard input. When `selector` is given the element is focused first, " +
      "so Enter/Space activates a button or menu item. `key` is a DOM key name: Enter, Escape, Tab, Space, " +
      "ArrowDown, ArrowUp, Backspace, Delete, or a single character.",
    inputSchema: {
      type: "object",
      properties: {
        key: { type: "string" },
        selector: { type: "string" },
        index: { type: "number" },
        tabId: { type: "number" },
        timeoutMs: { type: "number" },
      },
      required: ["key"],
    },
  },
];

const parseSessionId = (text) => {
  try {
    const sessionId = JSON.parse(text)?.sessionId;
    return typeof sessionId === "string" && sessionId ? sessionId : undefined;
  } catch {
    return undefined;
  }
};

const parseBrokerSocket = (text) => /^brokerSocket:\s*(.+)$/m.exec(String(text))?.[1]?.trim() || undefined;

/** Reads the plugin's sessionId and broker socket from its public tools; undefined if unavailable. */
export const discoverBroker = async (toolMap) => {
  const version = toolMap.browser_version;
  const debug = toolMap.browser_debug;
  if (typeof version?.execute !== "function" || typeof debug?.execute !== "function") return undefined;
  const [sessionId, socketPath] = await Promise.all([
    version.execute({}, {}).then(parseSessionId, () => undefined),
    debug.execute({}, {}).then(parseBrokerSocket, () => undefined),
  ]);
  return sessionId && socketPath ? { sessionId, socketPath } : undefined;
};

const connect = (socketPath) =>
  new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });

/** One request/response round-trip over a short-lived broker connection. */
const brokerToolRequest = async ({ sessionId, socketPath }, tool, args) => {
  const socket = await connect(socketPath);
  const id = 1;
  try {
    return await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("Timed out waiting for broker response")), REQUEST_TIMEOUT_MS);
      socket.setEncoding("utf8").on("data", (chunk) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop();
        const response = lines
          .filter(Boolean)
          .map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
          .find((msg) => msg?.type === "response" && msg.id === id);
        if (!response) return;
        clearTimeout(timer);
        response.ok ? resolve(response.data) : reject(new Error(response.error));
      });
      socket.once("error", (err) => { clearTimeout(timer); reject(err); });
      socket.write(JSON.stringify({ type: "request", id, op: "tool", tool, args, sessionId }) + "\n");
    });
  } finally {
    socket.destroy();
  }
};

const resultText = (data, fallback) =>
  typeof data?.content === "string" ? data.content : typeof data === "string" ? data : fallback;

/** Builds `{ name: { execute } }` entries for the extension-only tools, bound to the plugin's broker session. */
export const createExtensionTools = (broker) =>
  Object.fromEntries(
    EXTENSION_TOOLS.map((def) => [
      def.name,
      {
        execute: async (args) => resultText(await brokerToolRequest(broker, def.extensionTool, args), `${def.name} done`),
      },
    ]),
  );
