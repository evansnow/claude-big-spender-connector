// Local sandbox test: when a pending transaction posts, the posted one replaces it.
// Uses Plaid's user_transactions_dynamic test user and /transactions/refresh, which posts pending transactions.
// Reads the local D1 database and .dev.vars TOKEN_KEY directly (test harness only; nothing like this exists in the Worker).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { webcrypto as crypto } from "node:crypto";

const BASE = process.env.BASE ?? "http://localhost:8787";
const PLAID_BASE = process.env.PLAID_BASE ?? "http://127.0.0.1:8790";
const dev = Object.fromEntries(readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (c, label, extra) => { console.log(`${c ? "PASS" : "FAIL"}  ${label}${extra !== undefined ? "  " + JSON.stringify(extra) : ""}`); if (!c) failures++; };

const sql = (q) => JSON.parse(execFileSync("npx", ["wrangler", "d1", "execute", "spending-connector", "--local", "--json", "--command", q], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))[0].results;

let cookie = "";
async function post(path, body, type = "json") {
  const r = await fetch(BASE + path, { method: "POST", redirect: "manual", headers: { Origin: BASE, Cookie: cookie, "Content-Type": type === "json" ? "application/json" : "application/x-www-form-urlencoded" }, body: type === "json" ? JSON.stringify(body) : new URLSearchParams(body) });
  const sc = r.headers.getSetCookie?.()[0];
  if (sc) cookie = sc.split(";")[0];
  return type === "json" ? r.json() : r;
}
const plaid = async (path, body) => (await fetch(PLAID_BASE + path, { method: "POST", headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": dev.PLAID_CLIENT_ID, "PLAID-SECRET": "proxy-injected" }, body: JSON.stringify(body) })).json();

async function decrypt(stored) {
  const [, iv, ct] = stored.split(".");
  const key = await crypto.subtle.importKey("raw", Buffer.from(dev.TOKEN_KEY, "base64"), "AES-GCM", false, ["decrypt"]);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(iv, "base64") }, key, Buffer.from(ct, "base64")));
}

await post("/login", { password: process.env.TEST_PASSWORD, next: "/link" }, "form");
const pt = await plaid("/sandbox/public_token/create", { institution_id: "ins_109508", initial_products: ["transactions"], options: { override_username: "user_transactions_dynamic", override_password: "pass_good" } });
const ex = await post("/api/exchange", { public_token: pt.public_token, institution_id: "ins_109508", institution_name: "Pending test bank" });
const ITEM = ex.item_id;
check(!!ITEM, "connected dynamic test user");

let pend = [];
for (let i = 0; i < 12; i++) {
  await post("/api/update-done", { item_id: ITEM });
  pend = sql(`SELECT transaction_id FROM transactions WHERE item_id='${ITEM}' AND pending=1`);
  if (pend.length) break;
  await sleep(5000);
}
check(pend.length > 0, "has pending transactions before refresh", pend.length);
const before = sql(`SELECT COUNT(*) AS n FROM transactions WHERE item_id='${ITEM}'`)[0].n;

const item = sql(`SELECT access_token_enc FROM items WHERE item_id='${ITEM}'`)[0];
const accessToken = await decrypt(item.access_token_enc);

// In Sandbox the first refresh sometimes changes nothing, so refresh again on each try.
let replaced = [];
for (let i = 0; i < 6; i++) {
  const rf = await plaid("/transactions/refresh", { access_token: accessToken });
  check(!rf.error_code, "/transactions/refresh accepted", rf.error_code);
  await sleep(40000);
  const s = await post("/api/update-done", { item_id: ITEM });
  replaced = sql(`SELECT t.transaction_id, t.pending_transaction_id FROM transactions t WHERE t.item_id='${ITEM}' AND t.pending=0 AND t.pending_transaction_id IN (${pend.map((p) => `'${p.transaction_id}'`).join(",")})`);
  if (replaced.length) { console.log("  sync:", s.message); break; }
}
check(replaced.length > 0, "posted transactions arrived that point at the old pending ones", replaced.length);
const leftover = sql(`SELECT COUNT(*) AS n FROM transactions p WHERE p.item_id='${ITEM}' AND p.pending=1 AND EXISTS (SELECT 1 FROM transactions t WHERE t.pending=0 AND t.pending_transaction_id = p.transaction_id)`)[0].n;
check(leftover === 0, "no pending row survives once its posted version exists", leftover);
console.log(JSON.stringify({ before, after: sql(`SELECT COUNT(*) AS n FROM transactions WHERE item_id='${ITEM}'`)[0].n, pendingBefore: pend.length, replaced: replaced.length }));
console.log(failures ? `${failures} failed` : "All checks passed");
process.exit(failures ? 1 : 0);
