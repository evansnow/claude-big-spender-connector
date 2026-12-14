# Claude Big Spender Connector

Project name for finding this later. Cloudflare Worker name: `spending-connector`, live at https://spending-connector.e-aiudi.workers.dev (password manager entry: "Claude Big Spender Connector").

A small, read-only service that pulls bank and card transactions from Plaid into Cloudflare D1 and serves them to Claude as a custom connector (MCP over Streamable HTTP at `/mcp`, with OAuth). One user. Runs on free plans.

- **Cloudflare Worker** (TypeScript) with a **D1** database for banks, accounts, transactions and sync cursors.
- **One KV namespace** (`OAUTH_KV`), required by `@cloudflare/workers-oauth-provider` for OAuth clients, grants and tokens. It stores tokens only as hashes.
- **Plaid** via plain `fetch`. Only the `transactions` product. Nothing in this code can move money.

## Pages and endpoints

| Path | What it is |
| --- | --- |
| `/link` | Connected banks, status, "X of 10 connections used", Connect and Reconnect buttons. Needs the password. |
| `/oauth-return` | Where OAuth banks (Bank of America and others) send you back to finish Plaid Link. Register this exact URL in Plaid. |
| `/login`, `/logout` | Password sign-in. 5 failed tries from one IP locks that IP for 15 minutes; 20 failed tries in an hour locks everyone for the rest of that hour. |
| `/authorize`, `/token`, `/register`, `/.well-known/*` | OAuth for Claude. `/authorize` asks for the password, then shows an Allow / Deny page. |
| `/mcp` | The MCP endpoint. Needs a Bearer token from the OAuth flow. |

A Cron Trigger syncs every 4 hours (`0 */4 * * *`, UTC).

## MCP tools (all read-only)

Amounts are USD. Positive means money spent, negative means money in (Plaid's sign).

| Tool | Input | Returns |
| --- | --- | --- |
| `list_accounts` | none | Each bank and its accounts: name, mask, type, subtype, status, last successful sync |
| `get_balances` | none | Each account's current, available and limit balance, plus totals (cash, cash available, credit card owed, loans owed, investments, net). Cached from Plaid `/accounts/get` on every sync (no extra Plaid charge); banks update Plaid about daily. Real-time `/accounts/balance/get` is billed per call and not used. |
| `get_transactions` | `start_date`, `end_date` (YYYY-MM-DD, inclusive), optional `account_mask`, `category`, `search`, `include_pending` (default true), `limit` (default 500, max 5000) | Transactions newest first with every stored field. `truncated: true` means there were more than `limit`. |
| `spending_by_category` | `start_date`, `end_date`, optional `include_pending` | Spent, refunds and net per Plaid primary and detailed category. Excludes `TRANSFER_IN`, `LOAN_PAYMENTS` (includes credit card payments), `INCOME`, and transfers to my own accounts (`TRANSFER_OUT_ACCOUNT_TRANSFER`, `TRANSFER_OUT_SAVINGS`, `TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS`). Lists what it excluded. Cash withdrawals and payments to other people stay in. |
| `sync_status` | none | Per bank: last sync, last error, `needs_reconnect`, and the `/link` URL to fix it |
| `refresh_now` | none | Syncs every healthy bank now; returns counts added, modified, removed |

When a pending transaction posts, the posted one replaces it (Plaid removes the pending one, and anything whose `pending_transaction_id` points at a stored pending row also removes it).

## Secrets and settings

Set secrets with `npx wrangler secret put NAME`. Never put them in `wrangler.jsonc` or in git.

| Name | Kind | What |
| --- | --- | --- |
| `PLAID_CLIENT_ID` | secret | From Plaid dashboard, Developers, Keys |
| `PLAID_SECRET` | secret | The sandbox secret while testing, then the production secret |
| `PLAID_ENV` | secret | `sandbox` or `production` |
| `TOKEN_KEY` | secret | 32 random bytes, base64. Encrypts Plaid access tokens (AES-GCM). Make one with `node scripts/new-token-key.mjs`. |
| `LOGIN_PASSWORD_HASH` | secret | Made by `node scripts/hash-password.mjs` (PBKDF2-SHA256, salted). |
| `PUBLIC_URL` | plain var in `wrangler.jsonc` | The Worker's URL, like `https://spending-connector.YOURNAME.workers.dev`, no trailing slash |
| `TOKEN_KEY_OLD` | secret, only during a key rotation | See "Rotate the token key" |

Plaid access tokens are only ever in D1 encrypted. No endpoint or tool returns them and nothing logs them.

## First-time setup

1. `npm ci`
2. `npx wrangler login`
3. Create the database and KV namespace, then paste the two ids they print into `wrangler.jsonc`:
   ```bash
   npx wrangler d1 create spending-connector
   ```
   ```bash
   npx wrangler kv namespace create OAUTH_KV
   ```
4. `npm run migrate:remote`
5. `npx wrangler deploy`. Note the `workers.dev` URL it prints, put it in `PUBLIC_URL` in `wrangler.jsonc`, and deploy again.
6. Set the secrets (each command asks for the value):
   ```bash
   npx wrangler secret put PLAID_CLIENT_ID
   ```
   ```bash
   npx wrangler secret put PLAID_SECRET
   ```
   ```bash
   printf sandbox | npx wrangler secret put PLAID_ENV
   ```
   ```bash
   node scripts/new-token-key.mjs | npx wrangler secret put TOKEN_KEY
   ```
   ```bash
   node scripts/hash-password.mjs | npx wrangler secret put LOGIN_PASSWORD_HASH
   ```
7. In the Plaid dashboard, under Developers, API, Allowed redirect URIs, add `https://YOUR-WORKER-URL/oauth-return`.
8. Open `https://YOUR-WORKER-URL/link`, sign in, and connect a sandbox bank (`user_good` / `pass_good`).
9. In Claude: Settings, Connectors, Add custom connector, URL `https://YOUR-WORKER-URL/mcp`. Sign in with the password and click Allow.

## Redeploy

After changing code:

```bash
npm ci
```
```bash
npm run typecheck
```
```bash
npx wrangler deploy
```

If a new file was added under `migrations/`, run `npm run migrate:remote` before deploying. Data and secrets are kept across deploys.

## Rotate the password

```bash
node scripts/hash-password.mjs | npx wrangler secret put LOGIN_PASSWORD_HASH
```

The new password works right away. Browser sessions already signed in to `/link` stay signed in for up to 12 hours. Claude's connector keeps working because it uses its own OAuth token, not the password. To also cut off Claude, remove and re-add the connector in Claude.

## Rotate the token key

The token key encrypts every stored Plaid access token, so it must be swapped in two steps or the banks become unreadable.

1. Copy the current key to `TOKEN_KEY_OLD`. Cloudflare will not show secret values, so you need the old value from where you saved it. If you do not have it, do not rotate: the only way back would be reconnecting each bank.
   ```bash
   npx wrangler secret put TOKEN_KEY_OLD
   ```
2. Set a new key:
   ```bash
   node scripts/new-token-key.mjs | npx wrangler secret put TOKEN_KEY
   ```
3. Run `refresh_now` from Claude (or wait for the next 4-hour sync). Each sync reads with the old key and saves the token again under the new one, including banks waiting on a reconnect.
4. Check `sync_status` shows no errors, then remove the old key:
   ```bash
   npx wrangler secret delete TOKEN_KEY_OLD
   ```

## Reconnect a bank

When a bank's login expires, `sync_status` shows `needs_reconnect: true` with the error code (usually `ITEM_LOGIN_REQUIRED`), and the stored data keeps being served. To fix it, open `/link` and click **Reconnect** next to that bank. That opens Plaid Link in **update mode** on the same connection, so it never uses a new slot. After you sign in at the bank the Worker syncs right away.

Never use "Connect a bank" for a bank that is already listed. That makes a second connection and uses a slot.

## The 10-connection cap

Plaid's free Trial plan allows 10 production connections (Plaid calls them Items). Every production connection counts **forever**: removing one does not give the slot back. So:

- Test everything in Sandbox first. Sandbox connections are free, unlimited, and do not count.
- The `/link` page shows "X of 10 connections used" in production and makes you tick a box before connecting a new bank.
- There is no "remove connection" button, on purpose. Connections are never deleted from D1 either, so the count stays honest.
- One login at a bank usually covers all its accounts (checking and cards at Bank of America come in one connection). Connect only banks you spend from. Skip investment accounts.

## Switch from Sandbox to production

Only after every Sandbox check passes.

```bash
npx wrangler secret put PLAID_SECRET
```
(paste the **production** secret)

```bash
printf production | npx wrangler secret put PLAID_ENV
```

Sandbox banks stay in D1 but are hidden: pages and tools only show banks from the current `PLAID_ENV`. Make sure `https://YOUR-WORKER-URL/oauth-return` is also allowed for production in the Plaid dashboard.

## Testing (Sandbox)

`test/e2e-sandbox.mjs` signs in, connects a sandbox bank, runs the OAuth flow the way Claude does, calls every tool and checks the results against each other, forces `ITEM_LOGIN_REQUIRED` with `/sandbox/item/reset_login`, and checks `/link` offers Reconnect in update mode. Against a deployed Worker in Sandbox:

```bash
BASE=https://YOUR-WORKER-URL TEST_PASSWORD='your password' PLAID_CLIENT_ID=... PLAID_SECRET='sandbox secret' node test/e2e-sandbox.mjs
```

It connects one more sandbox bank each run (free in Sandbox). The `/link` page in Sandbox also has a "Simulate login required" button per bank, to try Reconnect by hand. It does nothing in production.

For local runs, `.dev.vars` holds the settings, and `test/sandbox-forwarder.mjs` exists only because the local Workers runtime in the build container could not use that container's proxy. Neither is deployed.

## Free plan limits that shaped the code

- 10 ms CPU per request and 50 outside calls per request. A sync applies each bank's changes as a single D1 batch (one call), and banks sync one after another.
- 100,000 requests a day and 5 Cron Triggers per account: this uses 1.
