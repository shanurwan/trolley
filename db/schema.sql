-- Trolley durable ledger schema (PostgreSQL 16+)
-- tenant_id is present on every table from day 1 for clean OSS -> SaaS evolution.

CREATE TABLE IF NOT EXISTS quotes (
  id                TEXT PRIMARY KEY,
  purchase_id       TEXT NOT NULL,
  tenant_id         TEXT NOT NULL,
  merchant_domain   TEXT NOT NULL,
  product_url       TEXT NOT NULL,
  basket_hash       TEXT NOT NULL,
  currency          TEXT NOT NULL,
  subtotal_cents    INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  shipping_cents    INTEGER CHECK (shipping_cents IS NULL OR shipping_cents >= 0),
  tax_cents         INTEGER CHECK (tax_cents IS NULL OR tax_cents >= 0),
  discount_cents    INTEGER NOT NULL CHECK (discount_cents >= 0),
  total_cents       INTEGER NOT NULL CHECK (total_cents >= 0),
  basket_json       JSONB NOT NULL,
  guard_report_json JSONB NOT NULL,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_quotes_tenant_created ON quotes (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  quote_id          TEXT NOT NULL REFERENCES quotes(id),
  basket_hash       TEXT NOT NULL,
  max_total_cents   INTEGER NOT NULL CHECK (max_total_cents >= 0),
  approved_by       TEXT NOT NULL,
  channel           TEXT NOT NULL,
  expires_at        TIMESTAMPTZ NOT NULL,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_approvals_quote ON approvals (quote_id);

CREATE TABLE IF NOT EXISTS payment_attempts (
  id                 TEXT PRIMARY KEY,
  purchase_id        TEXT NOT NULL,
  tenant_id          TEXT NOT NULL,
  quote_id           TEXT NOT NULL REFERENCES quotes(id),
  approval_id        TEXT NOT NULL REFERENCES approvals(id),
  product_key        TEXT,
  status             TEXT NOT NULL CHECK (status IN ('pending', 'waiting_for_shopper', 'succeeded', 'failed_safe', 'ambiguous', 'blocked')),
  provider           TEXT NOT NULL,
  amount_cents       INTEGER NOT NULL CHECK (amount_cents >= 0),
  currency           TEXT NOT NULL,
  merchant_order_id  TEXT,
  failure_code       TEXT,
  error_message      TEXT,
  telemetry_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent upgrade path for databases initialized before product_key existed.
ALTER TABLE payment_attempts ADD COLUMN IF NOT EXISTS product_key TEXT;

CREATE INDEX IF NOT EXISTS idx_payment_attempts_tenant_product_active
  ON payment_attempts (tenant_id, product_key, created_at DESC)
  WHERE product_key IS NOT NULL AND status IN ('pending', 'waiting_for_shopper', 'ambiguous');

-- Hard at-most-once payment invariant enforced at the database layer:
-- At most one active, paused-for-shopper, succeeded, or ambiguous attempt may exist per purchase_id
-- (even across re-quotes of the same purchase intent).
-- Only a verified 'failed_safe' or 'blocked' attempt (where no money moved) allows a retry.
CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_attempts_one_non_safe_per_purchase
  ON payment_attempts (purchase_id)
  WHERE status IN ('pending', 'waiting_for_shopper', 'succeeded', 'ambiguous');

CREATE TABLE IF NOT EXISTS price_watches (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL,
  product_url          TEXT NOT NULL,
  target_total_cents   INTEGER NOT NULL CHECK (target_total_cents > 0),
  currency             TEXT NOT NULL,
  shipping_country     TEXT NOT NULL,
  last_landed_cents    INTEGER,
  baseline_landed_cents INTEGER,
  active               BOOLEAN NOT NULL DEFAULT TRUE,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS watch_observations (
  id               BIGSERIAL PRIMARY KEY,
  watch_id         TEXT NOT NULL REFERENCES price_watches(id),
  subtotal_cents   INTEGER NOT NULL,
  shipping_cents   INTEGER NOT NULL,
  tax_cents        INTEGER NOT NULL,
  discount_cents   INTEGER NOT NULL,
  landed_cents     INTEGER NOT NULL,
  claimed_msrp_cents INTEGER,
  coupon_code      TEXT,
  observed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
