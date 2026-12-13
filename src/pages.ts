// HTML pages. Plain text only, no em or en dashes in anything shown.
import type { ItemRow } from "./sync";

/** "2026-12-12 23:13 UTC" from an ISO time. */
export const when = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "never");

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `
  body{font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;max-width:720px;margin:40px auto;padding:0 16px;color:#1d1d1f}
  h1{font-size:24px;margin:0 0 16px} .muted{color:#6e6e73;font-size:14px}
  input[type=password]{font:inherit;padding:8px 10px;width:100%;max-width:320px;box-sizing:border-box;border:1px solid #c7c7cc;border-radius:8px}
  button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid #0a66c2;background:#0a66c2;color:#fff;cursor:pointer}
  button.secondary{background:#fff;color:#0a66c2} button:disabled{opacity:.5;cursor:default}
  table{border-collapse:collapse;width:100%;margin:16px 0} td,th{text-align:left;padding:8px;border-bottom:1px solid #e5e5ea;vertical-align:top}
  .ok{color:#1a7f37} .bad{color:#b42318} .box{border:1px solid #e5e5ea;border-radius:10px;padding:14px 16px;margin:16px 0}
  .err{color:#b42318}`;

export function page(title: string, body: string, extraHeaders: Record<string, string> = {}, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      ...extraHeaders,
    },
  });
}

export function loginPage(next: string, error?: string, status = 200): Response {
  return page(
    "Sign in",
    `<h1>Sign in</h1>
<p class="muted">Personal spending connector</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post" action="/login">
  <input type="hidden" name="next" value="${esc(next)}">
  <p><input type="password" name="password" autocomplete="current-password" autofocus required aria-label="Password"></p>
  <p><button type="submit">Sign in</button></p>
</form>`,
    {},
    status,
  );
}

export function consentPage(d: { clientName: string; clientDomain?: string; redirectHost: string; redirectIsLoopback?: boolean; scope: string[] }, handle: string, headers: Headers): Response {
  const origin = d.clientDomain ? `Published by <strong>${esc(d.clientDomain)}</strong>.` : "This app registered itself, so its name is not verified.";
  const h: Record<string, string> = {};
  headers.forEach((v, k) => (h[k] = v));
  return page(
    "Allow access",
    `<h1>Allow ${esc(d.clientName)} to read your spending data?</h1>
<p>${origin} Access will be sent to <strong>${esc(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? "<p class=\"err\"><strong>This sends access to an app on your computer.</strong> Continue only if you just started signing in from it.</p>" : ""}
<p class="muted">Read-only: accounts, transactions, category totals and sync status. Nothing here can move money.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${esc(handle)}">
  ${d.scope.map((s) => `<input type="hidden" name="scope" value="${esc(s)}">`).join("")}
  <p><button name="decision" value="approve">Allow</button> <button class="secondary" name="decision" value="deny">Deny</button></p>
</form>`,
    h,
  );
}

export function linkPage(opts: { env: string; items: (ItemRow & { account_count: number })[]; productionUsed: number; message?: string }): Response {
  const isProd = opts.env === "production";
  const rows = opts.items
    .map((i) => {
      const status = i.needs_reconnect
        ? `<span class="bad">Needs reconnect</span><br><span class="muted">${esc(i.error_code)} at ${esc(when(i.error_at))}</span>`
        : i.error_code
          ? `<span class="bad">Last sync failed</span><br><span class="muted">${esc(i.error_code)} at ${esc(when(i.error_at))}</span>`
          : `<span class="ok">Connected</span>`;
      let action = i.needs_reconnect || i.error_code ? `<button class="secondary" data-reconnect="${esc(i.item_id)}">Reconnect</button>` : "";
      if (!isProd && !i.needs_reconnect) action += ` <button class="secondary" data-reset="${esc(i.item_id)}" title="Sandbox only">Simulate login required</button>`;
      return `<tr><td>${esc(i.institution_name ?? "Unknown bank")}<br><span class="muted">${i.account_count} account(s)</span></td>
<td>${status}</td><td class="muted">${esc(when(i.last_sync_at))}</td><td>${action}</td></tr>`;
    })
    .join("");
  const counter = isProd
    ? `<p><strong>${opts.productionUsed} of 10 connections used.</strong> <span class="muted">On Plaid's Trial plan every production connection counts forever, even if removed. Reconnecting a bank below does not use a new one.</span></p>`
    : `<p><strong>Plaid Sandbox.</strong> ${opts.items.length} sandbox connection(s). <span class="muted">Sandbox connections are free and do not count toward the 10. Production has used ${opts.productionUsed} of 10.</span> Test login: <code>user_good</code> / <code>pass_good</code>.</p>`;
  return page(
    "Connect banks",
    `<h1>Connected banks</h1>
${counter}
${opts.message ? `<p class="box">${esc(opts.message)}</p>` : ""}
<table><thead><tr><th>Bank</th><th>Status</th><th>Last sync</th><th></th></tr></thead><tbody>${rows || `<tr><td colspan="4" class="muted">No banks connected yet.</td></tr>`}</tbody></table>
<div class="box">
  <p><strong>Connect a new bank</strong></p>
  ${
    isProd
      ? `<p class="muted">This uses 1 of your 10 production connections, permanently. If a bank above is already listed, use its Reconnect button instead.</p>
  <p><label><input type="checkbox" id="confirm"> I understand this uses a connection slot</label></p>`
      : ""
  }
  <p><button id="connect" ${isProd ? "disabled" : ""}>Connect a bank</button></p>
</div>
<p id="status" class="muted"></p>
<form method="post" action="/logout"><button class="secondary">Sign out</button></form>
<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
<script>
${LINK_JS}
const confirmBox = document.getElementById('confirm');
const connectBtn = document.getElementById('connect');
if (confirmBox) confirmBox.addEventListener('change', () => { connectBtn.disabled = !confirmBox.checked; });
connectBtn.addEventListener('click', () => startLink(null));
document.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
  try { say('Resetting sandbox login...'); const r = await post('/api/sandbox-reset-login', { item_id: b.dataset.reset }); say(r.message); setTimeout(() => location.reload(), 1500); } catch (e) { say('Error: ' + e.message); }
}));
document.querySelectorAll('[data-reconnect]').forEach((b) => b.addEventListener('click', () => startLink(b.dataset.reconnect)));
</script>`,
    { "Content-Security-Policy": CSP },
  );
}

export function oauthReturnPage(): Response {
  return page(
    "Finishing connection",
    `<h1>Finishing connection</h1><p id="status" class="muted">Returning from your bank...</p>
<p><a href="/link">Back to connected banks</a></p>
<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>
<script>
${LINK_JS}
resumeOAuth();
</script>`,
    { "Content-Security-Policy": CSP },
  );
}

const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.plaid.com; frame-src https://cdn.plaid.com; connect-src 'self' https://*.plaid.com; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'";

// Shared browser code for Plaid Link. Stores only the short-lived link_token in sessionStorage for the OAuth return.
const LINK_JS = `
const statusEl = document.getElementById('status');
function say(t) { statusEl.textContent = t; }
async function post(path, body) {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || ('Request failed: ' + r.status));
  return j;
}
function openLink(token, itemId, receivedRedirectUri) {
  const handler = Plaid.create({
    token,
    receivedRedirectUri: receivedRedirectUri || undefined,
    onSuccess: async (public_token, metadata) => {
      sessionStorage.removeItem('plaid_link');
      try {
        if (itemId) {
          say('Reconnected. Syncing...');
          const r = await post('/api/update-done', { item_id: itemId });
          say(r.message);
        } else {
          say('Connected. Saving and running the first sync...');
          const r = await post('/api/exchange', {
            public_token,
            institution_id: metadata && metadata.institution ? metadata.institution.institution_id : null,
            institution_name: metadata && metadata.institution ? metadata.institution.name : null,
          });
          say(r.message);
        }
        setTimeout(() => { window.location.href = '/link'; }, 1500);
      } catch (e) { say('Error: ' + e.message); }
    },
    onExit: (err) => {
      if (!receivedRedirectUri) sessionStorage.removeItem('plaid_link');
      if (err) say('Link closed: ' + (err.display_message || err.error_message || err.error_code));
    },
  });
  handler.open();
}
async function startLink(itemId) {
  try {
    say('Opening Plaid...');
    const r = await post('/api/link-token', { item_id: itemId });
    sessionStorage.setItem('plaid_link', JSON.stringify({ token: r.link_token, itemId }));
    openLink(r.link_token, itemId, null);
  } catch (e) { say('Error: ' + e.message); }
}
function resumeOAuth() {
  const saved = JSON.parse(sessionStorage.getItem('plaid_link') || 'null');
  if (!saved) { say('This page was opened without a connection in progress. Go back and start again.'); return; }
  openLink(saved.token, saved.itemId, window.location.href);
}
`;
