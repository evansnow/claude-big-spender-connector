// Minimal Plaid REST client using fetch. Only read-only endpoints are used.
import type { Env } from "./env";

const HOSTS: Record<string, string> = {
  sandbox: "https://sandbox.plaid.com",
  production: "https://production.plaid.com",
};

export function plaidEnv(env: Env): "sandbox" | "production" {
  const e = (env.PLAID_ENV || "").trim();
  if (e !== "sandbox" && e !== "production") throw new Error("PLAID_ENV must be 'sandbox' or 'production'");
  return e;
}

export class PlaidError extends Error {
  constructor(
    public status: number,
    public error_type: string,
    public error_code: string,
    public error_message: string,
    public request_id?: string,
  ) {
    super(`Plaid ${error_code}: ${error_message}`);
  }
}

/**
 * POST to Plaid. Credentials go in headers, never in logs. The body may contain an access_token,
 * so request bodies are never logged or echoed in errors.
 */
export async function plaid<T = any>(env: Env, path: string, body: Record<string, unknown>): Promise<T> {
  const which = plaidEnv(env);
  // Local testing only: PLAID_SANDBOX_BASE_URL (set in .dev.vars, never deployed) can point sandbox calls at a forwarder.
  const base = which === "sandbox" && env.PLAID_SANDBOX_BASE_URL ? env.PLAID_SANDBOX_BASE_URL : HOSTS[which];
  const res = await fetch(base + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "PLAID-CLIENT-ID": env.PLAID_CLIENT_ID,
      "PLAID-SECRET": env.PLAID_SECRET,
      "Plaid-Version": "2020-09-14",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new PlaidError(res.status, "API_ERROR", "NON_JSON_RESPONSE", `HTTP ${res.status} from Plaid`);
  }
  if (!res.ok || json.error_code) {
    throw new PlaidError(
      res.status,
      json.error_type ?? "API_ERROR",
      json.error_code ?? `HTTP_${res.status}`,
      json.error_message ?? "Unknown Plaid error",
      json.request_id,
    );
  }
  return json as T;
}

// Only the transactions product, ever. Nothing that can move money.
export const PRODUCTS = ["transactions"] as const;
