-- Schema for the Telegram shop mini app backend (merchants, delivery partners, customers).
-- Conventions:
--   * money is integer cents
--   * sensitive numbers (payout account, personal ID number) are stored AES-256-GCM encrypted (*_enc) + last 4 digits
--   * passwords are scrypt hashes; OTP codes and session tokens are stored only as SHA-256 hashes

-- ───────────── Accounts (merchant / delivery logins) ─────────────
CREATE TABLE IF NOT EXISTS accounts (
  id                    BIGSERIAL PRIMARY KEY,
  role                  TEXT NOT NULL CHECK (role IN ('merchant', 'delivery', 'staff')), -- staff = merchant sub-account
  username              TEXT NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_]{3,32}$'),
  email                 TEXT UNIQUE CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  phone                 TEXT NOT NULL UNIQUE CHECK (phone ~ '^\+?[0-9]{6,16}$'),
  password_hash         TEXT NOT NULL,
  full_name             TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  address_text          TEXT CHECK (char_length(address_text) <= 500),
  telegram_user_id      BIGINT UNIQUE,
  status                TEXT NOT NULL DEFAULT 'pending_otp' CHECK (status IN ('pending_otp', 'active', 'suspended')),
  phone_verified_at     TIMESTAMPTZ,
  -- GPS captured in the background while the OTP is entered
  signup_latitude       NUMERIC(9, 6) CHECK (signup_latitude BETWEEN -90 AND 90),
  signup_longitude      NUMERIC(9, 6) CHECK (signup_longitude BETWEEN -180 AND 180),
  signup_accuracy_m     INTEGER CHECK (signup_accuracy_m >= 0),
  failed_login_count    INTEGER NOT NULL DEFAULT 0,
  locked_until          TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account_id);

CREATE TABLE IF NOT EXISTS otp_codes (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  consumed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_codes_account ON otp_codes (account_id, created_at DESC);

-- ───────────── Customers (identified by Telegram, no password) ─────────────
CREATE TABLE IF NOT EXISTS customers (
  id                BIGSERIAL PRIMARY KEY,
  telegram_user_id  BIGINT NOT NULL UNIQUE,          -- from verified Telegram initData, never from the request body
  telegram_username TEXT,
  full_name         TEXT NOT NULL CHECK (char_length(full_name) BETWEEN 1 AND 120),
  phone             TEXT CHECK (phone ~ '^\+?[0-9]{6,16}$'),
  phone_source      TEXT CHECK (phone_source IN ('telegram', 'typed')),
  language_code     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS customer_addresses (
  id           BIGSERIAL PRIMARY KEY,
  customer_id  BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  label        TEXT CHECK (char_length(label) <= 40),
  address_text TEXT NOT NULL CHECK (char_length(address_text) BETWEEN 3 AND 500),
  latitude     NUMERIC(9, 6) CHECK (latitude BETWEEN -90 AND 90),
  longitude    NUMERIC(9, 6) CHECK (longitude BETWEEN -180 AND 180),
  is_default   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (customer_id, address_text)
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_addresses_one_default
  ON customer_addresses (customer_id) WHERE is_default;

-- ───────────── Uploaded files (photos, PDFs) ─────────────
CREATE TABLE IF NOT EXISTS files (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT REFERENCES accounts(id) ON DELETE CASCADE,
  customer_id BIGINT REFERENCES customers(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN (
                'profile_photo', 'shop_logo', 'product_photo', 'business_license', 'company_registration',
                'id_card_front', 'id_card_back', 'delivery_proof', 'cod_proof', 'handback_photo', 'return_photo')),
  storage_key TEXT NOT NULL UNIQUE,
  mime_type   TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((account_id IS NULL) <> (customer_id IS NULL))
);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS profile_photo_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL;

-- ───────────── Merchants (shop + business verification) ─────────────
CREATE TABLE IF NOT EXISTS merchants (
  id                        BIGSERIAL PRIMARY KEY,
  account_id                BIGINT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  handle                    TEXT NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9_]{3,32}$'),
  name                      TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  description               TEXT CHECK (char_length(description) <= 1000),
  category                  TEXT CHECK (char_length(category) <= 60),
  logo_file_id              BIGINT REFERENCES files(id) ON DELETE SET NULL,
  delivery_fee_cents        INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  timezone                  TEXT NOT NULL DEFAULT 'UTC',
  is_open                   BOOLEAN NOT NULL DEFAULT TRUE,
  pickup_code               TEXT NOT NULL UNIQUE,     -- shown as a QR code; delivery partners scan it at pickup & handback
  -- verification: OTP (account) + business license photo + shop GPS location + company registration
  license_number            TEXT,
  license_expiry            DATE,
  license_file_id           BIGINT REFERENCES files(id) ON DELETE SET NULL,
  registration_number       TEXT,
  registration_file_id      BIGINT REFERENCES files(id) ON DELETE SET NULL,
  shop_address              TEXT,
  shop_latitude             NUMERIC(9, 6),
  shop_longitude            NUMERIC(9, 6),
  payout_provider           TEXT,
  payout_account_enc        TEXT,
  payout_account_last4      TEXT,
  verification_status       TEXT NOT NULL DEFAULT 'not_submitted'
                            CHECK (verification_status IN ('not_submitted', 'pending', 'approved', 'rejected')),
  verification_note         TEXT,
  verification_submitted_at TIMESTAMPTZ,
  verification_decided_at   TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ───────────── Delivery partners (verification + live location) ─────────────
CREATE TABLE IF NOT EXISTS delivery_partners (
  id                        BIGSERIAL PRIMARY KEY,
  account_id                BIGINT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  -- verification: OTP (account) + (ID card front/back OR company registration) + GPS location
  verification_type         TEXT CHECK (verification_type IN ('id_card', 'company')),
  id_number_enc             TEXT,
  id_number_last4           TEXT,
  id_front_file_id          BIGINT REFERENCES files(id) ON DELETE SET NULL,
  id_back_file_id           BIGINT REFERENCES files(id) ON DELETE SET NULL,
  company_name              TEXT,
  registration_number       TEXT,
  registration_file_id      BIGINT REFERENCES files(id) ON DELETE SET NULL,
  base_address              TEXT,
  base_latitude             NUMERIC(9, 6),
  base_longitude            NUMERIC(9, 6),
  share_live_location       BOOLEAN NOT NULL DEFAULT TRUE,
  last_latitude             NUMERIC(9, 6),
  last_longitude            NUMERIC(9, 6),
  last_location_at          TIMESTAMPTZ,
  verification_status       TEXT NOT NULL DEFAULT 'not_submitted'
                            CHECK (verification_status IN ('not_submitted', 'pending', 'approved', 'rejected')),
  verification_note         TEXT,
  verification_submitted_at TIMESTAMPTZ,
  verification_decided_at   TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ───────────── Products ─────────────
CREATE TABLE IF NOT EXISTS products (
  id            BIGSERIAL PRIMARY KEY,
  merchant_id   BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  sku           TEXT NOT NULL CHECK (sku ~ '^[A-Z0-9-]{2,40}$'),
  sku_source    TEXT NOT NULL DEFAULT 'custom' CHECK (sku_source IN ('detected', 'custom', 'generated')),
  product_code  TEXT,                                 -- the merchant's "identity number"
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  brand         TEXT,
  gtin          TEXT CHECK (gtin ~ '^[0-9]{8,14}$'),
  category      TEXT,
  price_cents   INTEGER NOT NULL CHECK (price_cents >= 0),
  stock         INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  image_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL,
  ai_confidence NUMERIC(4, 3) CHECK (ai_confidence BETWEEN 0 AND 1),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, sku),
  UNIQUE (merchant_id, product_code)
);

-- ───────────── Orders ─────────────
CREATE TABLE IF NOT EXISTS orders (
  id                 BIGSERIAL PRIMARY KEY,
  merchant_id        BIGINT NOT NULL REFERENCES merchants(id),
  customer_id        BIGINT REFERENCES customers(id) ON DELETE SET NULL, -- order history survives account deletion
  status             TEXT NOT NULL DEFAULT 'placed'
                     CHECK (status IN ('placed', 'confirmed', 'out_for_delivery', 'delivered', 'cancelled', 'returned')),
  -- Snapshot of delivery details at checkout (later profile edits must not change past orders)
  contact_name       TEXT NOT NULL,
  contact_phone      TEXT NOT NULL,
  address_text       TEXT NOT NULL,
  latitude           NUMERIC(9, 6),
  longitude          NUMERIC(9, 6),
  delivery_window    TEXT NOT NULL CHECK (delivery_window IN ('asap', 'today_evening', 'tomorrow')),
  payment_method     TEXT NOT NULL CHECK (payment_method IN ('cod', 'prepaid')),
  customer_note      TEXT CHECK (char_length(customer_note) <= 1000), -- shown to merchant AND delivery person
  subtotal_cents     INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  delivery_fee_cents INTEGER NOT NULL CHECK (delivery_fee_cents >= 0),
  total_cents        INTEGER NOT NULL CHECK (total_cents >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_merchant_created ON orders (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_customer_created ON orders (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id               BIGSERIAL PRIMARY KEY,
  order_id         BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id       BIGINT NOT NULL REFERENCES products(id),
  product_name     TEXT NOT NULL,                      -- snapshot
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0), -- taken from products, never from the client
  quantity         INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99)
);
CREATE INDEX IF NOT EXISTS order_items_order ON order_items (order_id);

-- ───────────── Cash / parcel handbacks (delivery partner → merchant) ─────────────
CREATE TABLE IF NOT EXISTS handbacks (
  id                  BIGSERIAL PRIMARY KEY,
  merchant_id         BIGINT NOT NULL REFERENCES merchants(id),
  delivery_partner_id BIGINT NOT NULL REFERENCES delivery_partners(id),
  cash_due_cents      INTEGER NOT NULL CHECK (cash_due_cents >= 0),
  parcels_returned    INTEGER NOT NULL DEFAULT 0 CHECK (parcels_returned >= 0),
  photo_file_id       BIGINT REFERENCES files(id) ON DELETE SET NULL,
  status              TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'disputed')),
  cash_received_cents INTEGER CHECK (cash_received_cents >= 0),
  merchant_note       TEXT CHECK (char_length(merchant_note) <= 1000),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at        TIMESTAMPTZ
);

-- ───────────── Deliveries ─────────────
CREATE TABLE IF NOT EXISTS deliveries (
  id                  BIGSERIAL PRIMARY KEY,
  merchant_id         BIGINT NOT NULL REFERENCES merchants(id),
  order_id            BIGINT UNIQUE REFERENCES orders(id),
  delivery_partner_id BIGINT REFERENCES delivery_partners(id),
  tracking_code       TEXT NOT NULL UNIQUE,
  customer_name       TEXT NOT NULL,
  customer_phone      TEXT NOT NULL,
  address_text        TEXT NOT NULL,
  latitude            NUMERIC(9, 6),
  longitude           NUMERIC(9, 6),
  goods_description   TEXT NOT NULL,
  parcel_count        INTEGER NOT NULL DEFAULT 1 CHECK (parcel_count BETWEEN 1 AND 50),
  cod_amount_cents    INTEGER NOT NULL DEFAULT 0 CHECK (cod_amount_cents >= 0),
  merchant_note       TEXT CHECK (char_length(merchant_note) <= 1000),
  customer_note       TEXT CHECK (char_length(customer_note) <= 1000),
  status              TEXT NOT NULL DEFAULT 'created'
                      CHECK (status IN ('created', 'picked_up', 'out_for_delivery', 'delivered', 'failed', 'returned_to_merchant')),
  failure_reason      TEXT,
  proof_photo_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL,
  proof_comment       TEXT CHECK (char_length(proof_comment) <= 1000),
  cod_method          TEXT CHECK (cod_method IN ('cash', 'transfer', 'wallet')),
  cod_collected_cents INTEGER CHECK (cod_collected_cents >= 0),
  cod_proof_file_id   BIGINT REFERENCES files(id) ON DELETE SET NULL,
  handback_id         BIGINT REFERENCES handbacks(id),
  picked_up_at        TIMESTAMPTZ,
  delivered_at        TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS deliveries_merchant ON deliveries (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS deliveries_partner ON deliveries (delivery_partner_id, status);

CREATE TABLE IF NOT EXISTS delivery_events (
  id               BIGSERIAL PRIMARY KEY,
  delivery_id      BIGINT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  actor            TEXT NOT NULL CHECK (actor IN ('merchant', 'delivery', 'customer', 'system')),
  actor_account_id BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  type             TEXT NOT NULL,
  details          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_events_delivery ON delivery_events (delivery_id, created_at);

CREATE TABLE IF NOT EXISTS delivery_comments (
  id                 BIGSERIAL PRIMARY KEY,
  delivery_id        BIGINT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  author_role        TEXT NOT NULL CHECK (author_role IN ('merchant', 'delivery', 'customer')),
  author_account_id  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  author_customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  body               TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ───────────── Returns from customers ─────────────
CREATE TABLE IF NOT EXISTS returns (
  id            BIGSERIAL PRIMARY KEY,
  order_id      BIGINT NOT NULL REFERENCES orders(id),
  order_item_id BIGINT REFERENCES order_items(id),   -- NULL = whole order
  merchant_id   BIGINT NOT NULL REFERENCES merchants(id),
  customer_id   BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('wrong_size', 'damaged', 'changed_mind', 'not_as_described', 'other')),
  comment       TEXT CHECK (char_length(comment) <= 1000),
  photo_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL,
  refund_cents  INTEGER NOT NULL CHECK (refund_cents >= 0),
  restock       BOOLEAN NOT NULL DEFAULT TRUE,
  status        TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'refunded')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ,
  refunded_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS returns_merchant ON returns (merchant_id, status);

-- ───────────── Outbox of messages for the Telegram bot to send ─────────────
CREATE TABLE IF NOT EXISTS notifications (
  id          BIGSERIAL PRIMARY KEY,
  account_id  BIGINT REFERENCES accounts(id) ON DELETE CASCADE,
  customer_id BIGINT REFERENCES customers(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at     TIMESTAMPTZ,
  CHECK ((account_id IS NULL) <> (customer_id IS NULL))
);
CREATE INDEX IF NOT EXISTS notifications_unsent ON notifications (created_at) WHERE sent_at IS NULL;

-- ───────────── Merchant sub-accounts (staff) ─────────────
-- The owner is merchants.account_id. Each sub-account is its own login (accounts.role = 'staff')
-- linked to the shop here. What they can do comes from their role (role control screen),
-- optionally fine-tuned per person.
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS staff_seat_limit INTEGER NOT NULL DEFAULT 10 CHECK (staff_seat_limit >= 0);

-- Access map: {"orders": "edit", "reports": "view", …}. Only these areas, only none / view / edit.
-- Payouts, team & roles management and closing the shop are not areas: they are owner-only, never grantable.
CREATE OR REPLACE FUNCTION shop_access_is_valid(a JSONB) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(a) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(a) e
     WHERE e.key NOT IN ('reports', 'products', 'orders', 'deliveries', 'returns', 'handback', 'shop_settings')
        OR jsonb_typeof(e.value) <> 'string'
        OR e.value #>> '{}' NOT IN ('none', 'view', 'edit'))
$$;

-- Roles a shop defines: the 4 presets (Manager, Sales, Stock, Delivery coordinator) + any custom roles.
CREATE TABLE IF NOT EXISTS merchant_roles (
  id                 BIGSERIAL PRIMARY KEY,
  merchant_id        BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  preset             TEXT CHECK (preset IN ('manager', 'sales', 'stock', 'delivery_coordinator')), -- NULL = custom role
  access             JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (shop_access_is_valid(access)),
  refund_limit_cents INTEGER NOT NULL DEFAULT 0 CHECK (refund_limit_cents >= 0), -- bigger refunds wait for the owner
  created_by         BIGINT NOT NULL REFERENCES accounts(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, name),
  UNIQUE (id, merchant_id)                                          -- lets staff reference a role of the SAME shop
);

CREATE TABLE IF NOT EXISTS merchant_staff (
  id                BIGSERIAL PRIMARY KEY,
  merchant_id       BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  account_id        BIGINT UNIQUE REFERENCES accounts(id),          -- NULL until the invite is accepted
  display_name      TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  phone             TEXT NOT NULL CHECK (phone ~ '^\+?[0-9]{6,16}$'),
  role_id           BIGINT NOT NULL,
  access_override   JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (shop_access_is_valid(access_override)), -- per-person tweaks
  FOREIGN KEY (role_id, merchant_id) REFERENCES merchant_roles (id, merchant_id), -- a role in use can't be deleted
  status            TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'suspended', 'removed')),
  invite_token_hash TEXT UNIQUE,                                    -- SHA-256 of the t.me/<bot>?start=join_… token
  invite_via        TEXT CHECK (invite_via IN ('telegram', 'sms')),
  invite_expires_at TIMESTAMPTZ,
  invited_by        BIGINT NOT NULL REFERENCES accounts(id),
  last_active_at    TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS merchant_staff_merchant ON merchant_staff (merchant_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS merchant_staff_phone_per_shop ON merchant_staff (merchant_id, phone) WHERE status <> 'removed';

-- Who confirmed / decided (owner or a sub-account).
ALTER TABLE handbacks ADD COLUMN IF NOT EXISTS confirmed_by_account_id BIGINT REFERENCES accounts(id);
ALTER TABLE returns   ADD COLUMN IF NOT EXISTS decided_by_account_id   BIGINT REFERENCES accounts(id);

-- ───────────── Activity history (audit log) ─────────────
-- One row for every change in a shop: who did it, what changed (before → after) and when.
-- Append-only: rows can never be edited or deleted, so the owner can trust the history.
CREATE TABLE IF NOT EXISTS activity_log (
  id                BIGSERIAL PRIMARY KEY,
  merchant_id       BIGINT REFERENCES merchants(id),                -- shops are closed, never hard-deleted
  actor_type        TEXT NOT NULL CHECK (actor_type IN ('owner', 'staff', 'delivery', 'customer', 'admin', 'system')),
  actor_account_id  BIGINT REFERENCES accounts(id),                 -- owner / sub-account / delivery partner
  actor_customer_id BIGINT,                                         -- no FK: customers may delete their profile
  actor_name        TEXT NOT NULL,                                  -- snapshot, e.g. 'Ko Min (Manager)'
  category          TEXT NOT NULL CHECK (category IN ('orders', 'products', 'money', 'deliveries', 'returns', 'team', 'settings', 'account')),
  action            TEXT NOT NULL,                                  -- e.g. 'product.price_changed', 'handback.confirmed'
  entity_type       TEXT,                                           -- 'product', 'order', 'delivery', 'merchant_staff', …
  entity_id         BIGINT,
  summary           TEXT NOT NULL,                                  -- 'Changed price of Silk scarf – Rose'
  changes           JSONB NOT NULL DEFAULT '{}'::jsonb,             -- {"price_cents": {"from": 3400, "to": 3200}}
  ip                INET,
  user_agent        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_log_shop_time     ON activity_log (merchant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS activity_log_shop_actor    ON activity_log (merchant_id, actor_account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS activity_log_shop_category ON activity_log (merchant_id, category, created_at DESC);
CREATE INDEX IF NOT EXISTS activity_log_entity        ON activity_log (entity_type, entity_id);

CREATE OR REPLACE FUNCTION activity_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'activity_log is append-only';
END $$;
DROP TRIGGER IF EXISTS activity_log_no_change ON activity_log;
CREATE TRIGGER activity_log_no_change BEFORE UPDATE OR DELETE ON activity_log
  FOR EACH ROW EXECUTE FUNCTION activity_log_append_only();

-- ───────────── Master Dashboard controls ─────────────
-- Customers can be blocked by the admin (fake orders, abuse).
ALTER TABLE customers ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked'));

-- App-wide on/off switches.
CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY CHECK (key IN ('merchant_signups', 'delivery_signups', 'customer_ordering',
                                             'cash_on_delivery', 'ai_product_scan', 'maintenance_mode')),
  enabled    BOOLEAN NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_settings (key, enabled) VALUES
  ('merchant_signups', TRUE), ('delivery_signups', TRUE), ('customer_ordering', TRUE),
  ('cash_on_delivery', TRUE), ('ai_product_scan', TRUE), ('maintenance_mode', FALSE)
ON CONFLICT (key) DO NOTHING;
