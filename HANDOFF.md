# Handoff: Claude Big Spender Connector

Status as of 2026-12-14 06:30 UTC. Built in the session "Claude Big Spender Connector (Plaid + Cloudflare MCP)"; connections and security checked in "Claude Big Spender Connector: ship patch".

## What is live

- Worker `spending-connector` at https://spending-connector.e-aiudi.workers.dev, on Evan's personal Cloudflare account. D1 `spending-connector`, KV `OAUTH_KV`, cron every 4 hours.
- `PLAID_ENV` = **production** (switched 2026-12-13 00:20 UTC, deployed version ffbd9422).
- `get_balances` live since 2026-12-14 06:26 UTC (version 3dfbc7c1). Migration `0002_balances.sql` applied to the remote D1 first, then deployed. After `refresh_now`, all 16 production accounts had a stored balance. Seven leftover sandbox accounts (masks 1000 to 7000, item b1l1...) have none, and `get_balances` hides them because it filters by `PLAID_ENV`.
- Claude custom connector added by Evan, URL `.../mcp`. It works from chat.
- Login password and TOKEN_KEY: in Evan's password manager under "Claude Big Spender Connector". Not stored anywhere else.

## Done when (SPEC.md) status

| Check | Status |
| --- | --- |
| Sandbox: Link, sync, every tool, forced ITEM_LOGIN_REQUIRED shows in sync_status, update mode fixes it | Done. `test/e2e-sandbox.mjs` passed against the live Worker (44 checks), and Evan fixed the forced error with Reconnect in his own browser. Pending to posted replacement checked locally (`test/pending-sandbox.mjs`). |
| Connector shows up in Claude and tools work from a chat | Done 2026-12-13 |
| Production: December transactions match Rocket Money within pending timing | Done 2026-12-12 (Mountain). Dec 1 to 12 matched all 26 transactions the Rocket Money sync had counted, to the cent. Only differences were 3 newer charges Rocket Money hadn't picked up yet. |
| README covers redeploy, rotation, reconnect, 10-connection cap | Done |

## Production connections (5 of 10 used)

Checked live with `list_accounts` and `sync_status` on 2026-12-13. All five healthy, last sync 00:34 UTC, none need a reconnect.

Banks: Bank of America, America First Credit Union, Wealthfront, Elevations Credit Union, Fidelity. Account details come from `list_accounts`; they are not kept in this repo.

Evan connected Wealthfront and Fidelity even though the earlier plan said to skip investment accounts. They use 2 of the 10 slots.

Next: any other card issuer Evan spends from (ask which). 5 slots left. Never use "Connect a bank" for a bank already listed. Use Reconnect (update mode).

## "Can I afford it" page

Switched to this connector on 2026-12-12 (Mountain). The scheduled task "Nightly spending sync for Can I afford it (Big Spender)" (cloud, 10:47pm Mountain, Personal spending connector attached) maps Plaid categories into the page's `sync/latest` doc and notifies Evan only when something is new: a category or the week newly over budget, a bank newly needing a reconnect, or a failed sync. The old Rocket Money Chrome task is turned off, not deleted. Per-transaction overrides live in the page's `settings/overrides` doc; `cat: "ignore"` drops a transaction (used for purchases Abby paid back through Cash App, which isn't connected).

The page opens fine on Evan's iPhone (checked 2026-12-13). It is the tool for the register: it answers instantly, while asking Claude in chat takes several seconds of model time.

## Security check (2026-12-13)

- Every route without a session cookie or OAuth token redirects to `/login` or returns 401/403; none returns data. Fake bearer tokens and cross-site login POSTs are refused.
- `robots.txt` disallows everything and pages carry `noindex`. TLS 1.3.
- Bank logins go through Plaid Link only. Plaid product is transactions only, so nothing here can move money. Access tokens are AES-GCM encrypted in D1.
- Failed logins: 5 per IP per 15 minutes, 20 total per hour. The global cap means a stranger could lock Evan out for up to an hour, but not get in. Evan declined adding Cloudflare Access (emailed code) for now.
- The real exposure is reading, via the connector password or Evan's Claude, Cloudflare or Plaid accounts. Two-factor on those was not checked.
- Speed: `/login` answers in 70 to 200 ms (1.4 KB); an emulated iPhone 15 loads it in about 180 ms.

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
