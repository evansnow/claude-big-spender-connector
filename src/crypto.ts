// Encryption for Plaid access tokens, password checking, and small helpers.

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const keyCache = new Map<string, CryptoKey>();

async function tokenKey(secret: string): Promise<CryptoKey> {
  const cached = keyCache.get(secret);
  if (cached) return cached;
  const raw = b64decode(secret.trim());
  if (raw.length !== 32) throw new Error("TOKEN_KEY must be 32 random bytes, base64 encoded");
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  keyCache.set(secret, key);
  return key;
}

/** AES-GCM encrypt. Output: "v1." + base64(iv) + "." + base64(ciphertext). */
export async function encryptToken(plain: string, secret: string): Promise<string> {
  const key = await tokenKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plain)));
  return `v1.${b64encode(iv)}.${b64encode(ct)}`;
}

/**
 * Decrypt with TOKEN_KEY, falling back to TOKEN_KEY_OLD during a key rotation.
 * usedOld tells the caller to re-encrypt with the new key.
 */
export async function decryptWithRotation(stored: string, key: string, oldKey?: string): Promise<{ plain: string; usedOld: boolean }> {
  try {
    return { plain: await decryptToken(stored, key), usedOld: false };
  } catch (e) {
    if (!oldKey) throw e;
    return { plain: await decryptToken(stored, oldKey), usedOld: true };
  }
}

export async function decryptToken(stored: string, secret: string): Promise<string> {
  const [version, ivB64, ctB64] = stored.split(".");
  if (version !== "v1" || !ivB64 || !ctB64) throw new Error("Unrecognized token format");
  const key = await tokenKey(secret);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64decode(ivB64) }, key, b64decode(ctB64));
  return dec.decode(pt);
}

/** Constant-time comparison of two byte arrays of any length. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i] ?? 0);
  return diff === 0;
}

/**
 * LOGIN_PASSWORD_HASH format: pbkdf2-sha256$<iterations>$<salt base64>$<hash base64>
 * Made by scripts/hash-password.mjs. Workers cap PBKDF2 at 100,000 iterations.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.trim().split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2-sha256") throw new Error("LOGIN_PASSWORD_HASH is malformed");
  const iterations = Number(parts[1]);
  const salt = b64decode(parts[2]);
  const expected = b64decode(parts[3]);
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, baseKey, expected.length * 8),
  );
  return constantTimeEqual(bits, expected);
}

export async function sha256Hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomId(bytes = 32): string {
  return b64encode(crypto.getRandomValues(new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
