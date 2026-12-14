# Handoff: Claude Big Spender Connector

Status as of 2026-12-13 01:00 UTC. Built in the session "Claude Big Spender Connector (Plaid + Cloudflare MCP)"; connections and security checked in "Claude Big Spender Connector: ship patch".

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

## Production connections (5 of 10 used)

Checked live with `list_accounts` and `sync_status` on 2026-12-13. All five healthy, last sync 00:34 UTC, none need a reconnect.

Banks: Bank of America, America First Credit Union, Wealthfront, Elevations Credit Union, Fidelity. Account details come from `list_accounts`; they are not kept in this repo.

Evan connected Wealthfront and Fidelity even though the earlier plan said to skip investment accounts. They use 2 of the 10 slots.

Next: any other card issuer Evan spends from (ask which). 5 slots left. Never use "Connect a bank" for a bank already listed. Use Reconnect (update mode).

## Pending deploy: get_balances (branch `add-balances`, 2026-12-14)

Adds `migrations/0002_balances.sql`, stores cached balances from `/accounts/get` on every sync (included with transactions, no extra Plaid charge), and a `get_balances` tool. Typechecked, bundle dry-run OK, migration and upsert SQL tested locally. Not deployed: the chat session that wrote it can't reach api.cloudflare.com.

Deploy from Evans Cloud Environment, in this order (the migration MUST run first, or every sync fails on the new columns):
1. `git checkout add-balances && npm ci && npm run typecheck`
2. `npm run migrate:remote`
3. `npx wrangler deploy`
4. Call `refresh_now`, then `get_balances` from Claude; every account should show a balance.
5. Merge `add-balances` into `main` and push.

## Then

1. Compare December so far against Rocket Money for the same dates, account by account. Expect differences only from pending vs posted timing.
2. Switch the "Can I afford it" page (https://claude.ai/artifact/7kbzR9ooWi93AGJi3YYpGC, slug 36ad609c-5547-4a5d-979b-a6b2f96cfbd5) to this connector. Today the scheduled task "Nightly spending sync for Can I afford it" (10:47pm Mountain) fills its `sync/latest` doc by reading Rocket Money in Chrome on Evan's Dell or Mac; on 2026-12-13 that data only counted through Dec 7. That task is tied to his computer, so its prompt can't be edited from a cloud session. Plan: a new cloud scheduled task that uses this connector's `get_transactions` every few hours with the same category rules, overrides and log matching, run side by side with the Rocket Money one for a few nights, then turn the old one off with Evan's OK. Evan has not decided yet.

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
