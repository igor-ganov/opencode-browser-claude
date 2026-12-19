/**
 * Page-side scripts and URL helpers for Outlook on the web.
 * Every script is a self-contained expression evaluated in the mailbox tab and returns JSON.
 */

const DEFAULT_BASE = "https://outlook.office.com/mail/";

/** `login_hint` makes Outlook open the requested account when several are signed in. */
export const mailboxUrl = (address, base = DEFAULT_BASE) => {
  const url = new URL(base);
  if (address) url.searchParams.set("login_hint", address);
  return url.href;
};

const ROW = '[role="listbox"] [role="option"]';

const script = (body) => `(() => { ${body} })()`;

/**
 * Instant check, polled from Node: one long in-page promise would hang when the page redirects
 * (outlook.office.com -> outlook.cloud.microsoft) and destroys its execution context.
 */
export const listReadyScript = () =>
  script(`
    const ready = document.querySelectorAll('${ROW}').length > 0 || /no items|nothing in|all caught up/i.test(document.body.innerText);
    return { ready };
  `);

/**
 * Outlook prefixes a row's aria-label with state words ("Unread Mentioned Pinned <sender> <subject> ...").
 * Only that prefix is inspected, so a sender or subject containing "Unread" cannot flip the flag.
 */
const UNREAD_IN_PAGE = `
    const FLAGS = /^(?:(?:Collapsed|Expanded|Pinned|Replied|Forwarded|Mentioned|Flagged|Draft|Important|Has attachments|Unread)\\s+)+/;
    const isUnread = (row) => /\\bUnread\\b/.test((FLAGS.exec(row.getAttribute('aria-label') || '') || [''])[0]);
`;

/** Rows of the open folder: id, unread flag, and the visible text lines (sender, subject, time?, preview). */
export const listRowsScript = (limit) =>
  script(`${UNREAD_IN_PAGE}
    const leafLines = (row) => [...row.querySelectorAll('span, div')]
      .filter((e) => !e.children.length && e.textContent.trim() && !/avatar/i.test(e.className))
      .map((e) => e.textContent.trim());
    return [...document.querySelectorAll('${ROW}')].slice(0, ${Number(limit)}).map((row) => ({
      id: row.getAttribute('data-convid') || row.id || '',
      unread: isUnread(row),
      lines: leafLines(row),
    }));
  `);

const rowSelector = (id) => `${ROW}[data-convid=${JSON.stringify(String(id))}]`;

/**
 * A message opens by deep link: a trusted click on a row does not select it in a narrow window,
 * and keyboard focus follows aria-activedescendant instead of the row that was focused.
 */
export const messageUrl = (origin, id) => `${origin}/mail/inbox/id/${encodeURIComponent(String(id))}`;

export const originScript = () => "location.origin";

/** Reading pane text of the opened message; ready once it has rendered. */
export const paneScript = () =>
  script(`
    const text = (document.querySelector('[role="main"][aria-label="Reading Pane"]') || { innerText: '' }).innerText;
    return { ready: text.trim().length > 20, text };
  `);

/** The toolbar's Read / Unread toggle: the same control a user clicks. */
export const READ_TOGGLE_SELECTOR = 'button[aria-label="Read / Unread"]';

/** Whether the row is flagged unread right now. */
export const rowUnreadScript = (id) =>
  script(`${UNREAD_IN_PAGE}
    const row = document.querySelector(${JSON.stringify(rowSelector(id))});
    if (!row) return { found: false };
    return { found: true, unread: isUnread(row) };
  `);
