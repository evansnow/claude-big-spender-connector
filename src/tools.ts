// Read-only MCP tools over the D1 data.
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { plaidEnv } from "./plaid";
import { currentItems, syncAll } from "./sync";

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const AMOUNT_NOTE = "Amounts are USD. Positive means money spent (out of the account); negative means money in (refunds, deposits).";

// Excluded from spending_by_category.
const EXCLUDED_PRIMARY = ["TRANSFER_IN", "LOAN_PAYMENTS", "INCOME"];
const EXCLUDED_DETAILED = [
  // Transfers to my own accounts.
  "TRANSFER_OUT_ACCOUNT_TRANSFER",
  "TRANSFER_OUT_SAVINGS",
  "TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS",
  // Credit card payments (also covered by LOAN_PAYMENTS, listed for clarity).
  "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT",
];

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

export async function listAccounts(env: Env) {
  const items = await currentItems(env);
  const accounts = await env.DB.prepare(
    `SELECT a.* FROM accounts a JOIN items i ON i.item_id = a.item_id WHERE i.plaid_env = ?1 ORDER BY a.name`,
  )
    .bind(plaidEnv(env))
    .all<any>();
  return {
    plaid_environment: plaidEnv(env),
    institutions: items.map((i) => ({
      institution: i.institution_name,
      item_id: i.item_id,
      status: i.needs_reconnect ? "needs_reconnect" : i.error_code ? "error" : "healthy",
      last_successful_sync: i.last_sync_at,
      accounts: accounts.results
        .filter((a) => a.item_id === i.item_id)
        .map((a) => ({ account_id: a.account_id, name: a.name, official_name: a.official_name, mask: a.mask, type: a.type, subtype: a.subtype })),
    })),
  };
}

export async function getBalances(env: Env) {
  const items = await currentItems(env);
  const rows = await env.DB.prepare(
    `SELECT a.* FROM accounts a JOIN items i ON i.item_id = a.item_id WHERE i.plaid_env = ?1 ORDER BY a.type, a.name`,
  )
    .bind(plaidEnv(env))
    .all<any>();
  const round = (x: number) => Math.round(x * 100) / 100;
  const instByItem = new Map(items.map((i) => [i.item_id, i]));
  const totals = { cash: 0, cash_available: 0, credit_card_owed: 0, loans_owed: 0, investments: 0 };
  const accounts = rows.results.map((a) => {
    const cur = a.balance_current as number | null;
    const avail = a.balance_available as number | null;
    if (cur !== null || avail !== null) {
      if (a.type === "depository") {
        totals.cash += cur ?? avail ?? 0;
        totals.cash_available += avail ?? cur ?? 0;
      } else if (a.type === "credit") totals.credit_card_owed += cur ?? 0;
      else if (a.type === "loan") totals.loans_owed += cur ?? 0;
      else if (a.type === "investment") totals.investments += cur ?? 0;
    }
    const inst = instByItem.get(a.item_id);
    return {
      institution: inst?.institution_name ?? null,
      name: a.name,
      mask: a.mask,
      type: a.type,
      subtype: a.subtype,
      current: cur,
      available: avail,
      limit: a.balance_limit,
      currency: a.balance_currency,
      bank_updated_at: a.balance_bank_updated_at,
      fetched_at: a.balance_fetched_at,
      connection: inst?.needs_reconnect ? "needs_reconnect" : "healthy",
    };
  });
  const missing = accounts.filter((a) => a.current === null && a.available === null).map((a) => `${a.institution} ${a.name} (${a.mask})`);
  return {
    plaid_environment: plaidEnv(env),
    note: "Cached balances from Plaid, refreshed on each sync (every 4 hours, or refresh_now). Banks update Plaid about once a day, so a balance can trail recent pending charges. Credit 'current' is the amount owed; loan 'current' is principal owed; investment 'current' is total value.",
    totals: {
      cash: round(totals.cash),
      cash_available: round(totals.cash_available),
      credit_card_owed: round(totals.credit_card_owed),
      loans_owed: round(totals.loans_owed),
      investments: round(totals.investments),
      net: round(totals.cash + totals.investments - totals.credit_card_owed - totals.loans_owed),
    },
    accounts,
    accounts_without_balance: missing,
  };
}

export interface TxnQuery {
  start_date: string;
  end_date: string;
  account_mask?: string;
  category?: string;
  search?: string;
  include_pending?: boolean;
  limit?: number;
}

export async function getTransactions(env: Env, q: TxnQuery) {
  const where = ["i.plaid_env = ?", "t.date >= ?", "t.date <= ?"];
  const args: unknown[] = [plaidEnv(env), q.start_date, q.end_date];
  if (q.account_mask) {
    where.push("t.account_mask = ?");
    args.push(q.account_mask);
  }
  if (q.category) {
    where.push("(upper(t.pfc_primary) = upper(?) OR upper(t.pfc_detailed) = upper(?))");
    args.push(q.category, q.category);
  }
  if (q.search) {
    where.push("(t.name LIKE ? ESCAPE '\\' OR t.merchant_name LIKE ? ESCAPE '\\')");
    const pat = `%${q.search.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    args.push(pat, pat);
  }
  if (q.include_pending === false) where.push("t.pending = 0");
  const limit = Math.min(Math.max(q.limit ?? 500, 1), 5000);
  args.push(limit);
  const r = await env.DB.prepare(
    `SELECT t.transaction_id, t.item_id, i.institution_name AS institution, t.account_id, a.name AS account_name,
       t.account_mask, t.date, t.authorized_date, t.name, t.merchant_name, t.amount, t.iso_currency_code,
       t.pending, t.pending_transaction_id, t.pfc_primary AS category_primary, t.pfc_detailed AS category_detailed,
       t.payment_channel
     FROM transactions t JOIN items i ON i.item_id = t.item_id LEFT JOIN accounts a ON a.account_id = t.account_id
     WHERE ${where.join(" AND ")}
     ORDER BY t.date DESC, COALESCE(t.authorized_date, t.date) DESC, t.transaction_id
     LIMIT ?`,
  )
    .bind(...args)
    .all<any>();
  const rows = r.results.map((t) => ({ ...t, pending: !!t.pending }));
  return { count: rows.length, limit, truncated: rows.length === limit, transactions: rows };
}

export async function spendingByCategory(env: Env, q: { start_date: string; end_date: string; include_pending?: boolean }) {
  const pendingClause = q.include_pending === false ? "AND t.pending = 0" : "";
  const r = await env.DB.prepare(
    `SELECT COALESCE(t.pfc_primary, 'UNCATEGORIZED') AS primary_cat, COALESCE(t.pfc_detailed, 'UNCATEGORIZED') AS detailed_cat,
       SUM(CASE WHEN t.amount > 0 THEN t.amount ELSE 0 END) AS spent,
       SUM(CASE WHEN t.amount < 0 THEN -t.amount ELSE 0 END) AS refunds,
       COUNT(*) AS n
     FROM transactions t JOIN items i ON i.item_id = t.item_id
     WHERE i.plaid_env = ?1 AND t.date >= ?2 AND t.date <= ?3 ${pendingClause}
     GROUP BY 1, 2`,
  )
    .bind(plaidEnv(env), q.start_date, q.end_date)
    .all<{ primary_cat: string; detailed_cat: string; spent: number; refunds: number; n: number }>();

  const round = (x: number) => Math.round(x * 100) / 100;
  const primaries = new Map<string, { category: string; spent: number; refunds: number; net: number; count: number; detailed: any[] }>();
  const excluded: any[] = [];
  let total = 0;
  for (const row of r.results) {
    const isExcluded = EXCLUDED_PRIMARY.includes(row.primary_cat) || EXCLUDED_DETAILED.includes(row.detailed_cat);
    const net = row.spent - row.refunds;
    if (isExcluded) {
      excluded.push({ category_primary: row.primary_cat, category_detailed: row.detailed_cat, money_out: round(row.spent), money_in: round(row.refunds), count: row.n });
      continue;
    }
    let p = primaries.get(row.primary_cat);
    if (!p) primaries.set(row.primary_cat, (p = { category: row.primary_cat, spent: 0, refunds: 0, net: 0, count: 0, detailed: [] }));
    p.spent += row.spent;
    p.refunds += row.refunds;
    p.net += net;
    p.count += row.n;
    p.detailed.push({ category: row.detailed_cat, spent: round(row.spent), refunds: round(row.refunds), net: round(net), count: row.n });
    total += net;
  }
  const categories = [...primaries.values()]
    .map((p) => ({ ...p, spent: round(p.spent), refunds: round(p.refunds), net: round(p.net), detailed: p.detailed.sort((a, b) => b.net - a.net) }))
    .sort((a, b) => b.net - a.net);
  return {
    start_date: q.start_date,
    end_date: q.end_date,
    include_pending: q.include_pending !== false,
    currency: "USD",
    total_net_spending: round(total),
    categories,
    exclusion_rules: {
      primary_categories: EXCLUDED_PRIMARY,
      detailed_categories: EXCLUDED_DETAILED,
    },
    excluded: excluded.sort((a, b) => b.money_out + b.money_in - (a.money_out + a.money_in)),
  };
}

export async function syncStatus(env: Env, origin: string) {
  const items = await currentItems(env);
  return {
    plaid_environment: plaidEnv(env),
    items: items.map((i) => ({
      institution: i.institution_name,
      item_id: i.item_id,
      needs_reconnect: !!i.needs_reconnect,
      last_successful_sync: i.last_sync_at,
      last_attempt: i.last_attempt_at,
      last_error: i.error_code ? { code: i.error_code, message: i.error_message, at: i.error_at } : null,
      fix_url: i.needs_reconnect ? `${origin}/link` : null,
    })),
    link_url: `${origin}/link`,
  };
}

export function buildMcpServer(env: Env, origin: string): McpServer {
  const server = new McpServer({ name: "claude-big-spender", title: "Claude Big Spender Connector", version: "1.0.0" });
  const ro = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    "list_accounts",
    {
      description: "List each connected bank (institution) and its accounts: name, mask (last 4), type/subtype, connection status and last successful sync.",
      inputSchema: z.object({}),
      annotations: { ...ro, title: "List accounts" },
    },
    async () => json(await listAccounts(env)),
  );

  server.registerTool(
    "get_balances",
    {
      description:
        "Current balance of every connected account (checking, savings, credit cards, loans, investments), with totals: cash, cash available, credit card owed, loans owed, investments and net. Cached from Plaid on each sync; each account shows when it was fetched and, if the bank says, when the bank last updated it. Credit card 'current' is the amount owed and 'available' is credit left; loan 'current' is principal owed; investment 'current' is total value.",
      inputSchema: z.object({}),
      annotations: { ...ro, title: "Get balances" },
    },
    async () => json(await getBalances(env)),
  );

  server.registerTool(
    "get_transactions",
    {
      description: `Bank and card transactions between start_date and end_date (inclusive, calendar dates as the bank reports them), newest first. ${AMOUNT_NOTE} Filter by account_mask (last 4 digits), category (Plaid personal finance category, primary like FOOD_AND_DRINK or detailed like FOOD_AND_DRINK_GROCERIES), or search text in the merchant or description. Pending transactions are included unless include_pending is false; when a pending one posts, the posted one replaces it.`,
      inputSchema: z.object({
        start_date: DATE.describe("First date, YYYY-MM-DD, inclusive"),
        end_date: DATE.describe("Last date, YYYY-MM-DD, inclusive"),
        account_mask: z.string().optional().describe("Last 4 digits of the account"),
        category: z.string().optional().describe("Plaid primary or detailed category"),
        search: z.string().optional().describe("Text to find in merchant name or description"),
        include_pending: z.boolean().optional().default(true),
        limit: z.number().int().min(1).max(5000).optional().default(500),
      }),
      annotations: { ...ro, title: "Get transactions" },
    },
    async (args) => json(await getTransactions(env, args)),
  );

  server.registerTool(
    "spending_by_category",
    {
      description: `Spending totals by Plaid primary and detailed category between start_date and end_date (inclusive). ${AMOUNT_NOTE} Each category shows money spent, refunds, and net (spent minus refunds). Excludes transfers in, transfers between my own accounts, loan payments, income and credit card payments, and lists what it excluded.`,
      inputSchema: z.object({
        start_date: DATE.describe("First date, YYYY-MM-DD, inclusive"),
        end_date: DATE.describe("Last date, YYYY-MM-DD, inclusive"),
        include_pending: z.boolean().optional().default(true),
      }),
      annotations: { ...ro, title: "Spending by category" },
    },
    async (args) => json(await spendingByCategory(env, args)),
  );

  server.registerTool(
    "sync_status",
    {
      description: "For each connected bank: last successful sync, last error, whether it needs a reconnect, and the page to fix it.",
      inputSchema: z.object({}),
      annotations: { ...ro, title: "Sync status" },
    },
    async () => json(await syncStatus(env, origin)),
  );

  server.registerTool(
    "refresh_now",
    {
      description: "Pull the latest transactions from Plaid now for every bank that does not need a reconnect, and return how many transactions were added, modified and removed. Reads from the bank only; never changes anything at the bank.",
      inputSchema: z.object({}),
      annotations: { ...ro, idempotentHint: true, openWorldHint: true, title: "Refresh now" },
    },
    async () => {
      const results = await syncAll(env);
      const sum = (k: "added" | "modified" | "removed") => results.reduce((s, r) => s + r[k], 0);
      return json({ added: sum("added"), modified: sum("modified"), removed: sum("removed"), items: results });
    },
  );

  return server;
}
