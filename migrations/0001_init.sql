-- Items are never deleted: on Plaid's Trial plan every production connection counts forever.
CREATE TABLE items (
  item_id TEXT PRIMARY KEY,
  plaid_env TEXT NOT NULL,              -- 'sandbox' or 'production'
  access_token_enc TEXT NOT NULL,       -- AES-GCM ciphertext, key in TOKEN_KEY secret
  institution_id TEXT,
  institution_name TEXT,
  cursor TEXT,                          -- /transactions/sync cursor
  needs_reconnect INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  error_at TEXT,
  last_sync_at TEXT,                    -- last successful sync
  last_attempt_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE accounts (
  account_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(item_id),
  name TEXT,
  official_name TEXT,
  mask TEXT,
  type TEXT,
  subtype TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX accounts_item ON accounts(item_id);

CREATE TABLE transactions (
  transaction_id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES items(item_id),
  account_id TEXT NOT NULL,
  account_mask TEXT,
  date TEXT NOT NULL,
  authorized_date TEXT,
  name TEXT,
  merchant_name TEXT,
  amount REAL NOT NULL,                 -- Plaid sign: positive = money out
  iso_currency_code TEXT,
  pending INTEGER NOT NULL,
  pending_transaction_id TEXT,
  pfc_primary TEXT,
  pfc_detailed TEXT,
  payment_channel TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX transactions_date ON transactions(date);
CREATE INDEX transactions_item ON transactions(item_id);
CREATE INDEX transactions_pending_id ON transactions(pending_transaction_id);

-- Browser login sessions for /link and /authorize. Only a SHA-256 of the cookie value is stored.
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

-- Failed login attempts, for rate limiting.
CREATE TABLE login_failures (
  ip TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX login_failures_at ON login_failures(at);
