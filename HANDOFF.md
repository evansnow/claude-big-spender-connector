# Handoff: Claude Big Spender Connector

Status as of 2026-12-13 (from the build session "Claude Big Spender Connector (Plaid + Cloudflare MCP)").

## What is live

- Worker `spending-connector` at https://spending-connector.e-aiudi.workers.dev, on Evan's personal Cloudflare account. D1 `spending-connector`, KV `OAUTH_KV`, cron every 4 hours.
- `PLAID_ENV` = **production** (switched 2026-12-13 00:20 UTC, deployed version ffbd9422).
- Claude custom connector added by Evan, URL `.../mcp`. It works from chat.
- Login password and TOKEN_KEY: in Evan's password manager under "Claude Big Spender Connector". Not stored anywhere else.

## Done when (SPEC.md) status

| Check | Status |
| --- | --- |
| Sandbox: Link, sync, every tool, forced ITEM_LOGIN_REQUIRED shows in sync_status, update mode fixes it | Done. `test/e2e-sandbox.mjs` passed against the live Worker (44 checks), and Evan fixed the forced error with Reconnect in his own browser. Pending to posted replacement checked locally (`test/pending-sandbox.mjs`). |
| Connector shows up in Claude and tools work from a chat | Done 2026-12-13 |
| Production: December transactions match Rocket Money within pending timing | **Not done.** Connect remaining banks first. |
| README covers redeploy, rotation, reconnect, 10-connection cap | Done |

## Production connections (1 of 10 used)

1. Bank of America: checking ••6281 and Travel Rewards Visa ••2026. 295 transactions, 2026-09-14 to 2026-12-12.

Next, one at a time, checking each after it connects:
- America First Credit Union
- Each other card issuer Evan spends from (ask which; he has not said yet)
- Skip Wealthfront and investment accounts.

Never use "Connect a bank" for a bank already listed. Use Reconnect (update mode).

## Then

1. Compare December so far against Rocket Money for the same dates, account by account. Expect differences only from pending vs posted timing.
2. Tell Claude in the budget chat to switch the nightly "Can I afford it" sync to this connector's `get_transactions`, mapped to the page's categories, and run it side by side with Rocket Money for a few nights.

## How the build session deployed (for the next session)

- A Cloudflare API token (Workers Scripts, KV, D1 edit; Account Settings, Memberships, User Details read) is saved as a network secret for api.cloudflare.com on Evan's cloud environment "Evans Cloud Environment". Wrangler works with `CLOUDFLARE_API_TOKEN=proxy-injected` and `CLOUDFLARE_ACCOUNT_ID` set to the account's id (look it up with `curl https://api.cloudflare.com/client/v4/accounts -H 'Authorization: Bearer proxy-injected'`).
- The Plaid **sandbox** secret is a network secret for sandbox.plaid.com on the same environment. The production secret was entered by Evan in the Cloudflare dashboard only.
- Gotcha: editing a secret in the Cloudflare dashboard creates a version but does not deploy it. Use `wrangler versions secret put` then `wrangler versions deploy <id>@100% --yes`, or deploy from the dashboard.
- `.dev.vars` (local only, not in git) needs PLAID_CLIENT_ID, PLAID_SECRET=proxy-injected, PLAID_ENV=sandbox, TOKEN_KEY, LOGIN_PASSWORD_HASH, PUBLIC_URL=http://localhost:8787, PLAID_SANDBOX_BASE_URL=http://127.0.0.1:8790. See README "Testing".

## Choices made beyond the spec

- MCP uses `@modelcontextprotocol/server` 2.4.0's stateless handler instead of the `agents` package (cut the bundle from 792 KB to 275 KB gzipped, no Durable Objects).
- One KV namespace, required by `@cloudflare/workers-oauth-provider`.
- `spending_by_category` keeps cash withdrawals and payments to other people (Zelle, Venmo) as spending; excludes transfers between own accounts.
- Sandbox-only "Simulate login required" button on `/link`.
- `TOKEN_KEY_OLD` supports key rotation without reconnecting banks.
