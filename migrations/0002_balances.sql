-- Account balances as Plaid last reported them (cached, from /accounts/get on each sync).
-- Plaid sign conventions: depository current/available = money in the account;
-- credit current = amount owed, available = credit left; loan current = principal owed;
-- investment current = total value.
ALTER TABLE accounts ADD COLUMN balance_current REAL;
ALTER TABLE accounts ADD COLUMN balance_available REAL;
ALTER TABLE accounts ADD COLUMN balance_limit REAL;
ALTER TABLE accounts ADD COLUMN balance_currency TEXT;
ALTER TABLE accounts ADD COLUMN balance_bank_updated_at TEXT;  -- Plaid's last_updated_datetime, when the bank provides it
ALTER TABLE accounts ADD COLUMN balance_fetched_at TEXT;       -- when this connector last received a balance
