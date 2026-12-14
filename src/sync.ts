// /transactions/sync for each item, applied to D1.
import { type Env, itemAccessToken, nowIso } from "./env";
import { plaid, PlaidError, plaidEnv } from "./plaid";

export interface ItemRow {
  item_id: string;
  plaid_env: string;
  access_token_enc: string;
  institution_id: string | null;
  institution_name: string | null;
  cursor: string | null;
  needs_reconnect: number;
  error_code: string | null;
  error_message: string | null;
  error_at: string | null;
  last_sync_at: string | null;
  last_attempt_at: string | null;
  created_at: string;
}

export interface SyncCounts {
  item_id: string;
  institution: string | null;
  added: number;
  modified: number;
  removed: number;
  status: "ok" | "needs_reconnect" | "error" | "skipped";
  error_code?: string;
  note?: string;
}

// Item errors the user fixes by signing in again through Link update mode.
function isItemError(e: PlaidError): boolean {
  return e.error_type === "ITEM_ERROR";
}

const MAX_RESTARTS = 3;
const MAX_PAGES = 20; // 500 per page; well past 90 days of history for one person

interface SyncPage {
  added: any[];
  modified: any[];
  removed: { transaction_id: string }[];
  accounts: any[];
  next_cursor: string;
  has_more: boolean;
  transactions_update_status?: string;
}

/** Pull every page from the stored cursor. Restarts from the stored cursor on mutation during pagination. */
async function pullAll(env: Env, accessToken: string, startCursor: string | null) {
  for (let attempt = 0; attempt <= MAX_RESTARTS; attempt++) {
    const added: any[] = [];
    const modified: any[] = [];
    const removed: string[] = [];
    let accounts: any[] = [];
    let cursor = startCursor;
    let updateStatus: string | undefined;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const body: Record<string, unknown> = { access_token: accessToken, count: 500 };
        if (cursor) body.cursor = cursor;
        const r = await plaid<SyncPage>(env, "/transactions/sync", body);
        added.push(...r.added);
        modified.push(...r.modified);
        removed.push(...r.removed.map((x) => x.transaction_id));
        accounts = r.accounts ?? accounts;
        updateStatus = r.transactions_update_status;
        cursor = r.next_cursor;
        if (!r.has_more) return { added, modified, removed, accounts, cursor, updateStatus, complete: true };
      }
      // Hit the page cap: save what we have; the next run continues from this cursor.
      return { added, modified, removed, accounts, cursor, updateStatus, complete: false };
    } catch (e) {
      if (e instanceof PlaidError && e.error_code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") continue;
      throw e;
    }
  }
  throw new PlaidError(500, "API_ERROR", "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", "Gave up after repeated restarts");
}

function txnUpsert(env: Env, itemId: string, t: any, maskByAccount: Map<string, string | null>, now: string) {
  return env.DB.prepare(
    `INSERT INTO transactions (transaction_id, item_id, account_id, account_mask, date, authorized_date, name,
       merchant_name, amount, iso_currency_code, pending, pending_transaction_id, pfc_primary, pfc_detailed,
       payment_channel, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
     ON CONFLICT(transaction_id) DO UPDATE SET
       item_id = excluded.item_id, account_id = excluded.account_id, account_mask = excluded.account_mask,
       date = excluded.date, authorized_date = excluded.authorized_date, name = excluded.name,
       merchant_name = excluded.merchant_name, amount = excluded.amount, iso_currency_code = excluded.iso_currency_code,
       pending = excluded.pending, pending_transaction_id = excluded.pending_transaction_id,
       pfc_primary = excluded.pfc_primary, pfc_detailed = excluded.pfc_detailed,
       payment_channel = excluded.payment_channel, updated_at = excluded.updated_at`,
  ).bind(
    t.transaction_id,
    itemId,
    t.account_id,
    maskByAccount.get(t.account_id) ?? null,
    t.date,
    t.authorized_date ?? null,
    t.name ?? null,
    t.merchant_name ?? null,
    t.amount,
    t.iso_currency_code ?? null,
    t.pending ? 1 : 0,
    t.pending_transaction_id ?? null,
    t.personal_finance_category?.primary ?? null,
    t.personal_finance_category?.detailed ?? null,
    t.payment_channel ?? null,
    now,
  );
}

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);

/**
 * Upsert accounts. When an account carries Plaid balances, store them; when it doesn't,
 * keep the balances already stored (so a response without balances never blanks them).
 */
export function accountUpserts(env: Env, itemId: string, accounts: any[], now: string) {
  return accounts.map((a) => {
    const b = a.balances;
    const hasBal = !!b && (num(b.current) !== null || num(b.available) !== null);
    return env.DB.prepare(
      `INSERT INTO accounts (account_id, item_id, name, official_name, mask, type, subtype, updated_at,
         balance_current, balance_available, balance_limit, balance_currency, balance_bank_updated_at, balance_fetched_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
       ON CONFLICT(account_id) DO UPDATE SET item_id = excluded.item_id, name = excluded.name,
         official_name = excluded.official_name, mask = excluded.mask, type = excluded.type,
         subtype = excluded.subtype, updated_at = excluded.updated_at,
         balance_current = CASE WHEN ?15 THEN excluded.balance_current ELSE accounts.balance_current END,
         balance_available = CASE WHEN ?15 THEN excluded.balance_available ELSE accounts.balance_available END,
         balance_limit = CASE WHEN ?15 THEN excluded.balance_limit ELSE accounts.balance_limit END,
         balance_currency = CASE WHEN ?15 THEN excluded.balance_currency ELSE accounts.balance_currency END,
         balance_bank_updated_at = CASE WHEN ?15 THEN excluded.balance_bank_updated_at ELSE accounts.balance_bank_updated_at END,
         balance_fetched_at = CASE WHEN ?15 THEN excluded.balance_fetched_at ELSE accounts.balance_fetched_at END`,
    ).bind(
      a.account_id,
      itemId,
      a.name ?? null,
      a.official_name ?? null,
      a.mask ?? null,
      a.type ?? null,
      a.subtype ?? null,
      now,
      hasBal ? num(b.current) : null,
      hasBal ? num(b.available) : null,
      hasBal ? num(b.limit) : null,
      hasBal ? (b.iso_currency_code ?? b.unofficial_currency_code ?? null) : null,
      hasBal ? (b.last_updated_datetime ?? null) : null,
      hasBal ? now : null,
      hasBal ? 1 : 0,
    );
  });
}

/**
 * Cached balances from /accounts/get. Included with the transactions product at no extra charge;
 * Plaid refreshes them when it refreshes transactions (about daily for most banks).
 * Real-time /accounts/balance/get is billed per call and is deliberately not used.
 * Returns null on any error so a balance problem never fails the transaction sync.
 */
async function cachedAccounts(env: Env, accessToken: string): Promise<any[] | null> {
  try {
    const r = await plaid<{ accounts: any[] }>(env, "/accounts/get", { access_token: accessToken });
    return Array.isArray(r.accounts) ? r.accounts : null;
  } catch {
    return null;
  }
}

export async function syncItem(env: Env, item: ItemRow): Promise<SyncCounts> {
  const base = { item_id: item.item_id, institution: item.institution_name };
  const now = nowIso();
  let pulled;
  let balanceAccounts: any[] | null = null;
  try {
    const accessToken = await itemAccessToken(env, item);
    pulled = await pullAll(env, accessToken, item.cursor);
    balanceAccounts = await cachedAccounts(env, accessToken);
  } catch (e) {
    if (e instanceof PlaidError) {
      const reconnect = isItemError(e);
      await env.DB.prepare(
        `UPDATE items SET needs_reconnect = CASE WHEN ?2 THEN 1 ELSE needs_reconnect END,
           error_code = ?3, error_message = ?4, error_at = ?5, last_attempt_at = ?5 WHERE item_id = ?1`,
      )
        .bind(item.item_id, reconnect ? 1 : 0, e.error_code, e.error_message, now)
        .run();
      return { ...base, added: 0, modified: 0, removed: 0, status: reconnect ? "needs_reconnect" : "error", error_code: e.error_code };
    }
    // Not a Plaid error (bad key, D1 problem). Record a generic code; never include token material.
    await env.DB.prepare(`UPDATE items SET error_code = ?2, error_message = ?3, error_at = ?4, last_attempt_at = ?4 WHERE item_id = ?1`)
      .bind(item.item_id, "INTERNAL_ERROR", e instanceof Error ? e.message.slice(0, 200) : "unknown", now)
      .run();
    return { ...base, added: 0, modified: 0, removed: 0, status: "error", error_code: "INTERNAL_ERROR" };
  }

  const { added, modified, removed, accounts, cursor } = pulled;
  const maskByAccount = new Map<string, string | null>(accounts.map((a: any) => [a.account_id, a.mask ?? null]));
  // Accounts not in this response (normally all are) keep their stored mask.
  const known = await env.DB.prepare(`SELECT account_id, mask FROM accounts WHERE item_id = ?1`).bind(item.item_id).all<{ account_id: string; mask: string | null }>();
  for (const r of known.results) if (!maskByAccount.has(r.account_id)) maskByAccount.set(r.account_id, r.mask);

  // Prefer /accounts/get (has balances); fall back to the accounts in the sync response.
  const acctRows = balanceAccounts && balanceAccounts.length ? balanceAccounts : accounts;
  for (const a of acctRows) if (!maskByAccount.has(a.account_id)) maskByAccount.set(a.account_id, a.mask ?? null);
  const stmts: D1PreparedStatement[] = [...accountUpserts(env, item.item_id, acctRows, now)];
  for (const t of [...added, ...modified]) stmts.push(txnUpsert(env, item.item_id, t, maskByAccount, now));
  // A posted transaction replaces its pending one.
  const replacedPending = [...added, ...modified].filter((t) => !t.pending && t.pending_transaction_id).map((t) => t.pending_transaction_id);
  for (const id of [...removed, ...replacedPending]) {
    stmts.push(env.DB.prepare(`DELETE FROM transactions WHERE transaction_id = ?1 AND item_id = ?2`).bind(id, item.item_id));
  }
  stmts.push(
    env.DB.prepare(
      `UPDATE items SET cursor = ?2, needs_reconnect = 0, error_code = NULL, error_message = NULL, error_at = NULL,
         last_sync_at = ?3, last_attempt_at = ?3 WHERE item_id = ?1`,
    ).bind(item.item_id, cursor, now),
  );
  await env.DB.batch(stmts); // one D1 query, applied atomically

  return {
    ...base,
    added: added.length,
    modified: modified.length,
    removed: removed.length,
    status: "ok",
    note:
      pulled.updateStatus === "NOT_READY"
        ? "Plaid has not finished the first pull for this bank yet; more transactions will arrive on a later sync."
        : pulled.complete
          ? undefined
          : "Large backlog; the rest will arrive on the next sync.",
  };
}

export async function currentItems(env: Env): Promise<ItemRow[]> {
  const r = await env.DB.prepare(`SELECT * FROM items WHERE plaid_env = ?1 ORDER BY created_at`).bind(plaidEnv(env)).all<ItemRow>();
  return r.results;
}

/** Sync every item that is not waiting on a reconnect. Sequential to stay inside per-request limits. */
export async function syncAll(env: Env): Promise<SyncCounts[]> {
  const items = await currentItems(env);
  const out: SyncCounts[] = [];
  for (const item of items) {
    if (item.needs_reconnect) {
      // No Plaid call, but still move its token to the new key during a TOKEN_KEY rotation.
      if (env.TOKEN_KEY_OLD) await itemAccessToken(env, item).catch(() => {});
      out.push({ item_id: item.item_id, institution: item.institution_name, added: 0, modified: 0, removed: 0, status: "skipped", error_code: item.error_code ?? undefined, note: "Needs reconnect at /link" });
      continue;
    }
    out.push(await syncItem(env, item));
  }
  return out;
}
