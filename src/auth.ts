// Browser login for /link and the OAuth /authorize step: one password, rate limited.
import { randomId, sha256Hex, verifyPassword } from "./crypto";
import type { Env } from "./env";

const COOKIE = "__Host-sc_session";
const SESSION_TTL_S = 12 * 60 * 60; // 12 hours
// Rate limits on failed logins.
const PER_IP_WINDOW_S = 15 * 60;
const PER_IP_MAX = 5;
const GLOBAL_WINDOW_S = 60 * 60;
const GLOBAL_MAX = 20;

function clientIp(req: Request): string {
  return req.headers.get("CF-Connecting-IP") ?? "unknown";
}

export async function isLoggedIn(req: Request, env: Env): Promise<boolean> {
  const cookie = req.headers.get("Cookie") ?? "";
  const m = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  if (!m) return false;
  const row = await env.DB.prepare(`SELECT expires_at FROM sessions WHERE id_hash = ?1`).bind(await sha256Hex(m[1])).first<{ expires_at: number }>();
  return !!row && row.expires_at > Date.now() / 1000;
}

export type LoginResult = { ok: true; setCookie: string } | { ok: false; reason: "bad_password" | "rate_limited" };

export async function attemptLogin(req: Request, env: Env, password: string): Promise<LoginResult> {
  const now = Math.floor(Date.now() / 1000);
  const ip = clientIp(req);
  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM login_failures WHERE ip = ?1 AND at > ?2) AS ip_fails,
       (SELECT COUNT(*) FROM login_failures WHERE at > ?3) AS all_fails`,
  )
    .bind(ip, now - PER_IP_WINDOW_S, now - GLOBAL_WINDOW_S)
    .first<{ ip_fails: number; all_fails: number }>();
  if (!counts || counts.ip_fails >= PER_IP_MAX || counts.all_fails >= GLOBAL_MAX) return { ok: false, reason: "rate_limited" };

  const good = password.length > 0 && password.length <= 1024 && (await verifyPassword(password, env.LOGIN_PASSWORD_HASH));
  if (!good) {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO login_failures (ip, at) VALUES (?1, ?2)`).bind(ip, now),
      env.DB.prepare(`DELETE FROM login_failures WHERE at < ?1`).bind(now - 24 * 60 * 60),
    ]);
    return { ok: false, reason: "bad_password" };
  }
  const sid = randomId();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO sessions (id_hash, expires_at) VALUES (?1, ?2)`).bind(await sha256Hex(sid), now + SESSION_TTL_S),
    env.DB.prepare(`DELETE FROM sessions WHERE expires_at < ?1`).bind(now),
  ]);
  return { ok: true, setCookie: `${COOKIE}=${sid}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL_S}` };
}

export async function logout(req: Request, env: Env): Promise<string> {
  const m = (req.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)`));
  if (m) await env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ?1`).bind(await sha256Hex(m[1])).run();
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}
