// End-to-end test against a running Worker in Plaid Sandbox.
// Local:    BASE=http://localhost:8787 PLAID_BASE=http://127.0.0.1:8790 TEST_PASSWORD=... node test/e2e-sandbox.mjs
// It logs in, connects a sandbox bank, runs OAuth like Claude does, calls every MCP tool, and forces ITEM_LOGIN_REQUIRED.
// It never prints access tokens.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:8787";
const PLAID_BASE = process.env.PLAID_BASE ?? (BASE.includes("localhost") ? "http://127.0.0.1:8790" : "https://sandbox.plaid.com");
const PASSWORD = process.env.TEST_PASSWORD;
const devVars = Object.fromEntries(
  (() => { try { return readFileSync(new URL("../.dev.vars", import.meta.url), "utf8"); } catch { return ""; } })()
    .split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
const CLIENT_ID = process.env.PLAID_CLIENT_ID ?? devVars.PLAID_CLIENT_ID;

let failures = 0;
const check = (cond, label, extra) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${extra !== undefined ? "  " + (typeof extra === "string" ? extra : JSON.stringify(extra)) : ""}`);
  if (!cond) failures++;
  return cond;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- cookie jar ----------
const jar = new Map();
function keepCookies(res) {
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const [pair, ...attrs] = c.split(";");
    const name = pair.slice(0, pair.indexOf("="));
    const value = pair.slice(pair.indexOf("=") + 1);
    if (attrs.some((a) => a.trim().toLowerCase() === "max-age=0") || value === "") jar.delete(name);
    else jar.set(name, value);
  }
}
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
async function web(path, init = {}) {
  const res = await fetch(BASE + path, {
    redirect: "manual",
    ...init,
    headers: { Origin: BASE, Cookie: cookieHeader(), ...(init.headers ?? {}) },
  });
  keepCookies(res);
  return res;
}
const api = async (path, body) => {
  const r = await web(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
};
const plaidDirect = async (path, body) => {
  const r = await fetch(PLAID_BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": CLIENT_ID, "PLAID-SECRET": process.env.PLAID_SECRET ?? "proxy-injected" },
    body: JSON.stringify(body),
  });
  return r.json();
};

// ---------- 1. login ----------
const form = (o) => new URLSearchParams(o).toString();
let r = await web("/link");
check(r.status === 302 && r.headers.get("location").includes("/login"), "/link redirects to login when signed out");
r = await web("/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ password: "wrong-password-123", next: "/link" }) });
check(r.status === 401, "wrong password rejected", r.status);
r = await web("/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" }, body: form({ password: PASSWORD, next: "/link" }) });
check(r.status === 403, "cross-site login POST rejected", r.status);
if (process.env.TEST_COOKIE) {
  // Reuse an existing signed-in session ("name=value") instead of the password.
  const c = process.env.TEST_COOKIE;
  jar.set(c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1));
  console.log("SKIP  correct password signs in (using TEST_COOKIE session)");
} else {
  r = await web("/login", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ password: PASSWORD, next: "/link" }) });
  check(r.status === 303, "correct password signs in", r.status);
}
r = await web("/link");
const linkHtml = await r.text();
check(r.status === 200 && /Connected banks/.test(linkHtml), "/link loads when signed in");
check(!/[\u2013\u2014]/.test(linkHtml), "no em or en dashes on /link");

// ---------- 2. Link token + connect a sandbox bank ----------
let lt = await api("/api/link-token", {});
check(lt.status === 200 && lt.json.link_token?.startsWith("link-sandbox-"), "link token created (transactions only)");
const pt = await plaidDirect("/sandbox/public_token/create", {
  institution_id: "ins_109508",
  initial_products: ["transactions"],
  options: { override_username: "user_transactions_dynamic", override_password: "pass_good", transactions: { days_requested: 90 } },
});
check(!!pt.public_token, "sandbox public token created", pt.error_code);
const ex = await api("/api/exchange", { public_token: pt.public_token, institution_id: "ins_109508", institution_name: "First Platypus Bank" });
check(ex.status === 200 && ex.json.item_id, "public token exchanged and stored", ex.json.message ?? ex.json.error);
const ITEM = ex.json.item_id;
check(!JSON.stringify(ex.json).includes("access-"), "exchange response has no access token");

// ---------- 3. OAuth, the way Claude's connector does it ----------
const meta = await (await fetch(BASE + "/.well-known/oauth-authorization-server")).json();
const prm = await (await fetch(BASE + "/.well-known/oauth-protected-resource/mcp")).json();
check(meta.authorization_endpoint && prm.resource === BASE + "/mcp", "OAuth discovery documents");
const reg = await (await fetch(meta.registration_endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ client_name: "E2E test client", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
})).json();
check(!!reg.client_id, "dynamic client registration");
const verifier = randomBytes(32).toString("base64url");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const authQs = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s123", scope: "spending:read", resource: BASE + "/mcp" });

// Signed out: authorize shows the password page.
const savedJar = new Map(jar);
jar.clear();
r = await web("/authorize?" + authQs);
const authLogin = await r.text();
check(r.status === 200 && /type="password"/.test(authLogin), "authorize asks for the password when signed out");
for (const [k, v] of savedJar) jar.set(k, v);

r = await web("/authorize?" + authQs);
const consentHtml = await r.text();
const handle = consentHtml.match(/name="handle" value="([^"]+)"/)?.[1];
check(r.status === 200 && !!handle, "consent page shown when signed in");
r = await web("/authorize", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form({ handle, decision: "approve", scope: "spending:read" }) });
const loc = r.headers.get("location") ?? "";
const code = new URL(loc, BASE).searchParams.get("code");
check(r.status === 302 && !!code && loc.startsWith("https://claude.ai/api/mcp/auth_callback"), "approve redirects back with a code");
const tok = await (await fetch(meta.token_endpoint, {
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: form({ grant_type: "authorization_code", code, redirect_uri: "https://claude.ai/api/mcp/auth_callback", client_id: reg.client_id, code_verifier: verifier, resource: BASE + "/mcp" }),
})).json();
check(!!tok.access_token && !!tok.refresh_token, "token exchange gives access and refresh tokens", tok.error);

// ---------- 4. MCP ----------
let rpcId = 0;
async function mcp(method, params, token = tok.access_token) {
  const res = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  if (res.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5)));
    return { status: res.status, body: data.find((d) => d.id === rpcId) ?? data.at(-1) };
  }
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const tool = async (name, args = {}) => {
  const res = await mcp("tools/call", { name, arguments: args });
  const raw = res.body?.result?.content?.[0]?.text ?? "";
  check(!/access-(sandbox|production)-/.test(raw), `${name}: no access token in output`);
  if (res.body?.result?.isError) return { error: raw };
  return JSON.parse(raw);
};

r = await fetch(BASE + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
check(r.status === 401, "MCP without a token is rejected", r.status);
const bad = await mcp("tools/list", {}, "not-a-real-token");
check(bad.status === 401, "MCP with a bad token is rejected", bad.status);
const init = await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check(init.body?.result?.serverInfo?.name === "claude-big-spender", "MCP initialize", init.body?.error);
const list = await mcp("tools/list", {});
const names = (list.body?.result?.tools ?? []).map((t) => t.name).sort();
check(JSON.stringify(names) === JSON.stringify(["get_transactions", "list_accounts", "refresh_now", "spending_by_category", "sync_status"]), "exactly the five tools", names);
check((list.body?.result?.tools ?? []).every((t) => t.annotations?.readOnlyHint === true), "every tool is marked read-only");
check((list.body?.result?.tools ?? []).filter((t) => ["get_transactions", "spending_by_category"].includes(t.name)).every((t) => /USD/.test(t.description) && /[Pp]ositive means money spent/.test(t.description)), "descriptions say USD and positive = spent");

// Wait for Plaid's first pull.
let txCount = 0;
for (let i = 0; i < 12 && txCount === 0; i++) {
  const ref = await tool("refresh_now");
  const t = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", limit: 5000 });
  txCount = t.count;
  if (txCount === 0) await sleep(5000);
}
check(txCount > 0, "sync stored transactions", txCount);

const accts = await tool("list_accounts");
const inst = accts.institutions.find((i) => i.item_id === ITEM);
check(inst && inst.accounts.length > 0 && inst.status === "healthy" && inst.last_successful_sync, "list_accounts shows the bank, accounts and last sync", inst && { accounts: inst.accounts.length, status: inst.status });
check(inst.accounts.every((a) => "mask" in a && "type" in a && "subtype" in a && "name" in a), "accounts have name, mask, type, subtype");

const all = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", limit: 5000 });
const fields = ["transaction_id", "item_id", "account_id", "account_mask", "date", "authorized_date", "name", "merchant_name", "amount", "pending", "pending_transaction_id", "category_primary", "category_detailed", "payment_channel"];
check(all.transactions.every((t) => fields.every((f) => f in t)), "transactions carry every stored field");
check(all.transactions.every((t, i, a) => i === 0 || a[i - 1].date >= t.date), "sorted newest first");
const dates = all.transactions.map((t) => t.date).sort();
const mid = dates[Math.floor(dates.length / 2)];
const ranged = await tool("get_transactions", { start_date: mid, end_date: mid });
check(ranged.transactions.length === all.transactions.filter((t) => t.date === mid).length && ranged.transactions.length > 0, "date range is inclusive on both ends", { date: mid, n: ranged.transactions.length });
const mask = all.transactions.find((t) => t.account_mask)?.account_mask;
const byMask = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", account_mask: mask, limit: 5000 });
check(byMask.count > 0 && byMask.transactions.every((t) => t.account_mask === mask), "account_mask filter", { mask, n: byMask.count });
const cat = all.transactions.find((t) => t.category_primary)?.category_primary;
const byCat = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", category: cat.toLowerCase(), limit: 5000 });
check(byCat.count === all.transactions.filter((t) => t.category_primary === cat).length && byCat.count > 0, "category filter (primary, case-insensitive)", { cat, n: byCat.count });
const det = all.transactions.find((t) => t.category_detailed)?.category_detailed;
const byDet = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", category: det, limit: 5000 });
check(byDet.count === all.transactions.filter((t) => t.category_detailed === det).length, "category filter (detailed)", { det, n: byDet.count });
const word = all.transactions.find((t) => t.merchant_name)?.merchant_name.split(" ")[0];
const bySearch = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", search: word, limit: 5000 });
check(bySearch.count > 0 && bySearch.transactions.every((t) => `${t.name} ${t.merchant_name}`.toLowerCase().includes(word.toLowerCase())), "search filter", { word, n: bySearch.count });
const posted = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", include_pending: false, limit: 5000 });
const pendingN = all.transactions.filter((t) => t.pending).length;
check(posted.transactions.every((t) => !t.pending) && posted.count === all.count - pendingN, "include_pending=false drops pending", { pending: pendingN });
const lim = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", limit: 3 });
check(lim.count === 3 && lim.truncated === true, "limit");
const badDate = await mcp("tools/call", { name: "get_transactions", arguments: { start_date: "12/01/2026", end_date: "2026-12-31" } });
check(badDate.body?.result?.isError === true || !!badDate.body?.error, "bad date format rejected");

// spending_by_category: recompute from get_transactions and compare.
const start = dates[0], end = dates.at(-1);
const sbc = await tool("spending_by_category", { start_date: start, end_date: end });
const exP = ["TRANSFER_IN", "LOAN_PAYMENTS", "INCOME"];
const exD = ["TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT_SAVINGS", "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"];
const inRange = all.transactions.filter((t) => t.date >= start && t.date <= end);
const expected = inRange.filter((t) => !exP.includes(t.category_primary) && !exD.includes(t.category_detailed)).reduce((s, t) => s + t.amount, 0);
check(Math.abs(sbc.total_net_spending - Math.round(expected * 100) / 100) < 0.011, "spending_by_category total matches transactions", { tool: sbc.total_net_spending, expected: Math.round(expected * 100) / 100 });
check(sbc.categories.every((c) => !exP.includes(c.category)) && sbc.categories.every((c) => c.detailed.every((d) => !exD.includes(d.category))), "excluded categories not in totals");
const excludedPresent = inRange.some((t) => exP.includes(t.category_primary) || exD.includes(t.category_detailed));
check(!excludedPresent || sbc.excluded.length > 0, "lists what it excluded", sbc.excluded.map((e) => e.category_detailed));
check(Array.isArray(sbc.exclusion_rules?.primary_categories), "states the exclusion rules");
const sbcPosted = await tool("spending_by_category", { start_date: start, end_date: end, include_pending: false });
const expectedPosted = inRange.filter((t) => !t.pending && !exP.includes(t.category_primary) && !exD.includes(t.category_detailed)).reduce((s, t) => s + t.amount, 0);
check(Math.abs(sbcPosted.total_net_spending - Math.round(expectedPosted * 100) / 100) < 0.011, "spending_by_category include_pending=false", { tool: sbcPosted.total_net_spending, expected: Math.round(expectedPosted * 100) / 100 });

let st = await tool("sync_status");
let mine = st.items.find((i) => i.item_id === ITEM);
check(mine && mine.needs_reconnect === false && mine.last_error === null && mine.last_successful_sync, "sync_status healthy");

// ---------- 5. Forced ITEM_LOGIN_REQUIRED ----------
const reset = await api("/api/sandbox-reset-login", { item_id: ITEM });
check(reset.status === 200 && /ITEM_LOGIN_REQUIRED/.test(reset.json.message), "sandbox reset_login, then sync sees ITEM_LOGIN_REQUIRED", reset.json.message ?? reset.json.error);
st = await tool("sync_status");
mine = st.items.find((i) => i.item_id === ITEM);
check(mine.needs_reconnect === true && mine.last_error?.code === "ITEM_LOGIN_REQUIRED" && mine.last_error?.at && mine.fix_url === BASE + "/link", "sync_status shows needs_reconnect with code, time and /link", mine);
const still = await tool("get_transactions", { start_date: "2000-01-01", end_date: "2100-01-01", limit: 5000 });
check(still.count === all.count, "stored data still served while broken");
const ref2 = await tool("refresh_now");
check(ref2.items.find((i) => i.item_id === ITEM)?.status === "skipped", "refresh_now skips the broken item");
r = await web("/link");
const linkHtml2 = await r.text();
check(linkHtml2.includes(`data-reconnect="${ITEM}"`) && /Needs reconnect/.test(linkHtml2), "/link shows Reconnect for the broken bank");
const upd = await api("/api/link-token", { item_id: ITEM });
check(upd.status === 200 && upd.json.link_token?.startsWith("link-sandbox-"), "update-mode link token for the same item");

console.log(JSON.stringify({ ITEM, transactions: all.count, pending: pendingN }));
console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
