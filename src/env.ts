import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export interface Env {
  DB: D1Database;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  PLAID_CLIENT_ID: string;
  PLAID_SECRET: string;
  PLAID_ENV: string;
  TOKEN_KEY: string;
  /** Only during a key rotation (see README). */
  TOKEN_KEY_OLD?: string;
  LOGIN_PASSWORD_HASH: string;
  PUBLIC_URL: string;
  /** Local testing only. Never set in production. */
  PLAID_SANDBOX_BASE_URL?: string;
}

export const nowIso = () => new Date().toISOString();

import { decryptWithRotation, encryptToken } from "./crypto";

/** Decrypt an item's access token; if it was under the old key, store it again under the new one. */
export async function itemAccessToken(env: Env, item: { item_id: string; access_token_enc: string }): Promise<string> {
  const { plain, usedOld } = await decryptWithRotation(item.access_token_enc, env.TOKEN_KEY, env.TOKEN_KEY_OLD);
  if (usedOld) {
    await env.DB.prepare(`UPDATE items SET access_token_enc = ?2 WHERE item_id = ?1`).bind(item.item_id, await encryptToken(plain, env.TOKEN_KEY)).run();
  }
  return plain;
}
