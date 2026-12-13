// Personal spending connector: one Worker. OAuth-protected MCP at /mcp, password-protected /link, cron sync.
import { AuthorizationError, CimdFetchError, OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { attemptLogin, isLoggedIn, logout } from "./auth";
import { encryptToken } from "./crypto";
import { type Env, itemAccessToken, nowIso } from "./env";
import { consentPage, esc, linkPage, loginPage, oauthReturnPage, page } from "./pages";
import { plaid, PlaidError, plaidEnv, PRODUCTS } from "./plaid";
import { accountUpserts, syncAll, syncItem, type ItemRow } from "./sync";
import { buildMcpServer } from "./tools";

const SCOPE = "spending:read";

function publicUrl(env: Env): string {
  return (env.PUBLIC_URL || "").replace(/\/+$/, "");
}

// ---------- /mcp ----------
const mcpApi = {
  async fetch(request: Request, env: Env) {
    // Stateless Streamable HTTP. The OAuth provider has already checked the bearer token.
    const handler = createMcpHandler(() => buildMcpServer(env, publicUrl(env)));
    return handler.fetch(request);
  },
};

// ---------- helpers ----------
const jsonRes = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** Only same-site paths, to avoid open redirects. */
function safeNext(next: string | null): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return "/link";
  return next;
}

/** POSTs from our own pages only. */
function sameOrigin(req: Request, env: Env): boolean {
  const o = req.headers.get("Origin");
  return !!o && o === new URL(publicUrl(env)).origin;
}

async function itemsWithCounts(env: Env) {
  const r = await env.DB.prepare(
    `SELECT i.*, (SELECT COUNT(*) FROM accounts a WHERE a.item_id = i.item_id) AS account_count
     FROM items i WHERE i.plaid_env = ?1 ORDER BY i.created_at`,
  )
    .bind(plaidEnv(env))
    .all<ItemRow & { account_count: number }>();
  const prod = await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE plaid_env = 'production'`).first<{ n: number }>();
  return { items: r.results, productionUsed: prod?.n ?? 0 };
}

function plaidErrorMessage(e: unknown): string {
  if (e instanceof PlaidError) return `Plaid said ${e.error_code}: ${e.error_message}`;
  return "Something went wrong on the server.";
}

// ---------- browser routes ----------
async function app(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/" ) return Response.redirect(`${publicUrl(env)}/link`, 302);
  if (path === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n");

  if (path === "/login" && request.method === "GET") return loginPage(safeNext(url.searchParams.get("next")));
  if (path === "/login" && request.method === "POST") {
    if (!sameOrigin(request, env)) return new Response("Forbidden", { status: 403 });
    const form = await request.formData();
    const next = safeNext(String(form.get("next") ?? ""));
    const result = await attemptLogin(request, env, String(form.get("password") ?? ""));
    if (!result.ok) {
      return result.reason === "rate_limited"
        ? loginPage(next, "Too many failed attempts. Wait 15 minutes and try again.", 429)
        : loginPage(next, "Wrong password.", 401);
    }
    return new Response(null, { status: 303, headers: { Location: next, "Set-Cookie": result.setCookie, "Cache-Control": "no-store" } });
  }
  if (path === "/logout" && request.method === "POST") {
    if (!sameOrigin(request, env)) return new Response("Forbidden", { status: 403 });
    return new Response(null, { status: 303, headers: { Location: "/login", "Set-Cookie": await logout(request, env) } });
  }

  // Everything below needs a signed-in browser.
  const loggedIn = await isLoggedIn(request, env);

  if (path === "/authorize") return authorize(request, env, loggedIn);

  if (!loggedIn) {
    if (path.startsWith("/api/")) return jsonRes({ error: "Not signed in. Reload the page." }, 401);
    return Response.redirect(`${publicUrl(env)}/login?next=${encodeURIComponent(path + url.search)}`, 302);
  }

  if (path === "/link" && request.method === "GET") return linkPage({ env: plaidEnv(env), ...(await itemsWithCounts(env)) });
  if (path === "/oauth-return" && request.method === "GET") return oauthReturnPage();

  if (path.startsWith("/api/") && request.method === "POST") {
    if (!sameOrigin(request, env)) return jsonRes({ error: "Forbidden" }, 403);
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      if (path === "/api/link-token") return jsonRes(await createLinkToken(env, typeof body.item_id === "string" ? body.item_id : null));
      if (path === "/api/exchange") return jsonRes(await exchange(env, body));
      if (path === "/api/update-done") return jsonRes(await updateDone(env, String(body.item_id ?? "")));
      if (path === "/api/sandbox-reset-login") return jsonRes(await sandboxResetLogin(env, String(body.item_id ?? "")));
    } catch (e) {
      console.error("api error", path, e instanceof PlaidError ? e.error_code : e instanceof Error ? e.message : "unknown");
      return jsonRes({ error: plaidErrorMessage(e) }, 400);
    }
  }
  return page("Not found", "<h1>Not found</h1>", {}, 404);
}

// ---------- Plaid Link ----------
async function createLinkToken(env: Env, itemId: string | null) {
  const origin = publicUrl(env);
  const body: Record<string, unknown> = {
    client_name: "Spending connector",
    user: { client_user_id: "owner" },
    country_codes: ["US"],
    language: "en",
  };
  // OAuth banks (like Bank of America) return here. Must be registered in the Plaid dashboard. Plaid requires HTTPS.
  if (origin.startsWith("https://")) body.redirect_uri = `${origin}/oauth-return`;
  if (itemId) {
    // Update mode on the existing item: never a new connection.
    const item = await env.DB.prepare(`SELECT * FROM items WHERE item_id = ?1 AND plaid_env = ?2`).bind(itemId, plaidEnv(env)).first<ItemRow>();
    if (!item) throw new Error("Unknown bank");
    body.access_token = await itemAccessToken(env, item);
  } else {
    body.products = [...PRODUCTS];
    body.transactions = { days_requested: 90 };
  }
  const r = await plaid<{ link_token: string }>(env, "/link/token/create", body);
  return { link_token: r.link_token };
}

async function exchange(env: Env, body: Record<string, unknown>) {
  const publicToken = String(body.public_token ?? "");
  if (!publicToken) throw new Error("Missing public_token");
  const instName = typeof body.institution_name === "string" ? body.institution_name.slice(0, 200) : null;
  const instId = typeof body.institution_id === "string" ? body.institution_id.slice(0, 100) : null;
  return saveNewItem(env, publicToken, instId, instName);
}

export async function saveNewItem(env: Env, publicToken: string, instId: string | null, instName: string | null) {
  const ex = await plaid<{ access_token: string; item_id: string }>(env, "/item/public_token/exchange", { public_token: publicToken });
  const now = nowIso();
  const dup = instId
    ? await env.DB.prepare(`SELECT COUNT(*) AS n FROM items WHERE plaid_env = ?1 AND institution_id = ?2 AND item_id != ?3`).bind(plaidEnv(env), instId, ex.item_id).first<{ n: number }>()
    : null;
  await env.DB.prepare(
    `INSERT INTO items (item_id, plaid_env, access_token_enc, institution_id, institution_name, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
     ON CONFLICT(item_id) DO UPDATE SET access_token_enc = excluded.access_token_enc`,
  )
    .bind(ex.item_id, plaidEnv(env), await encryptToken(ex.access_token, env.TOKEN_KEY), instId, instName, now)
    .run();
  // Accounts now, so they show even before transactions are ready.
  const accts = await plaid<{ accounts: any[] }>(env, "/accounts/get", { access_token: ex.access_token });
  await env.DB.batch(accountUpserts(env, ex.item_id, accts.accounts, now));
  const item = await env.DB.prepare(`SELECT * FROM items WHERE item_id = ?1`).bind(ex.item_id).first<ItemRow>();
  const s = await syncItem(env, item!);
  let message = `Connected ${instName ?? "bank"}: ${accts.accounts.length} account(s), ${s.added} transaction(s) so far.`;
  if (s.note) message += " " + s.note;
  if (dup && dup.n > 0) message += " Note: this bank was already connected. Next time use Reconnect on the existing one.";
  return { message, item_id: ex.item_id };
}

async function updateDone(env: Env, itemId: string) {
  const item = await env.DB.prepare(`SELECT * FROM items WHERE item_id = ?1 AND plaid_env = ?2`).bind(itemId, plaidEnv(env)).first<ItemRow>();
  if (!item) throw new Error("Unknown bank");
  const s = await syncItem(env, item);
  if (s.status === "ok") return { message: `Reconnected ${item.institution_name ?? "bank"}. Synced ${s.added} new, ${s.modified} changed, ${s.removed} removed.` };
  return { message: `Reconnect finished, but the sync still failed (${s.error_code}). Try Reconnect again.` };
}

/** Sandbox only: force ITEM_LOGIN_REQUIRED so update mode can be tested. */
async function sandboxResetLogin(env: Env, itemId: string) {
  if (plaidEnv(env) !== "sandbox") throw new Error("Only available in Plaid Sandbox");
  const item = await env.DB.prepare(`SELECT * FROM items WHERE item_id = ?1 AND plaid_env = 'sandbox'`).bind(itemId).first<ItemRow>();
  if (!item) throw new Error("Unknown bank");
  await plaid(env, "/sandbox/item/reset_login", { access_token: await itemAccessToken(env, item) });
  const s = await syncItem(env, item);
  return { message: `Sandbox login reset. Sync result: ${s.status}${s.error_code ? " (" + s.error_code + ")" : ""}.` };
}

// ---------- OAuth authorize (login, then consent) ----------
async function authorize(request: Request, env: Env, loggedIn: boolean): Promise<Response> {
  const url = new URL(request.url);
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const authReq = await oauth.parseAuthRequest(request);
      if (!loggedIn) return loginPage(url.pathname + url.search);
      const details = await oauth.describeConsent(authReq);
      const consent = await oauth.beginConsent(authReq);
      return consentPage({ ...details, scope: authReq.scope.length ? authReq.scope : [SCOPE] }, consent.handle, consent.headers);
    }
    if (request.method === "POST") {
      if (!loggedIn) return loginPage("/link", "Your sign-in expired. Start connecting again from Claude.", 401);
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: "owner",
        metadata: {},
        scope: approved.request.scope,
        props: { userId: "owner" },
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return new Response("Method not allowed", { status: 405 });
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const msg = error instanceof AuthorizationError ? error.description : "This app could not be verified.";
      return page("Sign-in problem", `<h1>Sign-in problem</h1><p>${esc(msg)}</p><p>Start again from Claude.</p>`, {}, 400);
    }
    throw error;
  }
}

// ---------- wiring ----------
let provider: OAuthProvider<Env> | null = null;
let providerFor = "";

function getProvider(env: Env): OAuthProvider<Env> {
  const origin = publicUrl(env);
  if (!origin) throw new Error("PUBLIC_URL is not set");
  if (provider && providerFor === origin) return provider;
  provider = new OAuthProvider<Env>({
    apiRoute: "/mcp",
    apiHandler: mcpApi,
    defaultHandler: { fetch: app as any },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    clientIdMetadataDocumentEnabled: true,
    resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "Claude Big Spender Connector" },
  });
  providerFor = origin;
  return provider;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return getProvider(env).fetch(request, env, ctx);
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      syncAll(env).then((r) =>
        console.log("cron sync", JSON.stringify(r.map((x) => ({ institution: x.institution, status: x.status, added: x.added, modified: x.modified, removed: x.removed, error: x.error_code })))),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
