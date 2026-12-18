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

-- ═════════════════════════════════════════════════════════════════════════════
-- v2 · Everything designed after the first version: Ks currency, selling areas,
-- availability, shop invite links, delivery companies, walk-in sales, wholesale (B2B),
-- invoices, in-app chat + reports, after-sale service (warranty), offline sync,
-- online status, and report views (popular products, low stock, app vs walk-in).
-- Every statement below can run again safely.
-- ═════════════════════════════════════════════════════════════════════════════

-- ───────────── Money & currency ─────────────
-- Prices are typed in by the merchant; the app never converts currencies (no exchange rates).
-- Money columns ending in _cents hold whole units of the shop's currency. For Ks (MMK, no minor unit)
-- 34000 means 34,000 Ks.
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'MMK' CHECK (currency ~ '^[A-Z]{3}$');

-- ───────────── Widened lists (new roles, file kinds, history categories, switches) ─────────────
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_role_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_role_check
  CHECK (role IN ('merchant', 'delivery', 'staff', 'fleet_owner'));      -- fleet_owner = delivery company owner

ALTER TABLE files DROP CONSTRAINT IF EXISTS files_kind_check;
ALTER TABLE files ADD CONSTRAINT files_kind_check CHECK (kind IN (
  'profile_photo', 'shop_logo', 'product_photo', 'business_license', 'company_registration',
  'id_card_front', 'id_card_back', 'delivery_proof', 'cod_proof', 'handback_photo', 'return_photo',
  'buyer_business_license', 'fleet_license', 'fleet_registration', 'fleet_owner_id',
  'chat_photo', 'service_photo', 'service_video', 'invoice_pdf'));

ALTER TABLE activity_log DROP CONSTRAINT IF EXISTS activity_log_category_check;
ALTER TABLE activity_log ADD CONSTRAINT activity_log_category_check CHECK (category IN (
  'orders', 'products', 'money', 'deliveries', 'returns', 'team', 'settings', 'account',
  'areas', 'wholesale', 'walk_in', 'service', 'chat', 'fleet', 'sync'));

ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_key_check;
ALTER TABLE app_settings ADD CONSTRAINT app_settings_key_check CHECK (key IN (
  'merchant_signups', 'delivery_signups', 'customer_ordering', 'cash_on_delivery', 'ai_product_scan',
  'maintenance_mode', 'wholesale', 'in_app_chat', 'walk_in_sales', 'offline_mode', 'fleet_signups'));
INSERT INTO app_settings (key, enabled) VALUES
  ('wholesale', TRUE), ('in_app_chat', TRUE), ('walk_in_sales', TRUE), ('offline_mode', TRUE), ('fleet_signups', TRUE)
ON CONFLICT (key) DO NOTHING;

-- Sub-account roles can now also be given wholesale, walk-in sales and after-sale service.
CREATE OR REPLACE FUNCTION shop_access_is_valid(a JSONB) RETURNS BOOLEAN LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(a) = 'object' AND NOT EXISTS (
    SELECT 1 FROM jsonb_each(a) e
     WHERE e.key NOT IN ('reports', 'products', 'orders', 'deliveries', 'returns', 'handback', 'shop_settings',
                         'wholesale', 'walk_in', 'service')
        OR jsonb_typeof(e.value) <> 'string'
        OR e.value #>> '{}' NOT IN ('none', 'view', 'edit'))
$$;

-- Wholesale orders need big quantities.
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_quantity_check;
ALTER TABLE order_items ADD CONSTRAINT order_items_quantity_check CHECK (quantity BETWEEN 1 AND 100000);

-- ───────────── Shop online / offline status ─────────────
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS is_open_changed_at TIMESTAMPTZ;      -- is_open = "Online · taking orders"
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS away_message TEXT CHECK (char_length(away_message) <= 200);

-- ───────────── Selling areas (where a shop delivers) ─────────────
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS area_mode TEXT NOT NULL DEFAULT 'areas' CHECK (area_mode IN ('areas', 'distance'));
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS max_distance_km NUMERIC(5, 1) CHECK (max_distance_km > 0);
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS distance_base_fee_cents INTEGER CHECK (distance_base_fee_cents >= 0);
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS distance_fee_per_km_cents INTEGER CHECK (distance_fee_per_km_cents >= 0);

CREATE TABLE IF NOT EXISTS merchant_areas (
  id                 BIGSERIAL PRIMARY KEY,
  merchant_id        BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),    -- township / area name
  enabled            BOOLEAN NOT NULL DEFAULT TRUE,
  delivery_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (delivery_fee_cents >= 0),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, name),
  UNIQUE (id, merchant_id)
);

-- ───────────── Products: availability, areas, low stock, wholesale, warranty ─────────────
-- products.active = the "Available to customers" ON/OFF switch.
CREATE UNIQUE INDEX IF NOT EXISTS products_id_merchant ON products (id, merchant_id);
ALTER TABLE products ADD COLUMN IF NOT EXISTS area_scope TEXT NOT NULL DEFAULT 'all' CHECK (area_scope IN ('all', 'some'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS low_stock_threshold INTEGER NOT NULL DEFAULT 3 CHECK (low_stock_threshold >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS sell_to TEXT NOT NULL DEFAULT 'retail' CHECK (sell_to IN ('retail', 'wholesale', 'both'));
ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price_cents INTEGER CHECK (wholesale_price_cents >= 0);
ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_moq INTEGER CHECK (wholesale_moq >= 1);   -- minimum order quantity
ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_days INTEGER NOT NULL DEFAULT 0 CHECK (warranty_days BETWEEN 0 AND 3650); -- 0 = no warranty
ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_covers TEXT[] NOT NULL DEFAULT '{}'
  CHECK (warranty_covers <@ ARRAY['repair', 'replace', 'refund']::TEXT[]);
ALTER TABLE products ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;    -- bumps on every change (offline conflicts)
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_wholesale_fields;
ALTER TABLE products ADD CONSTRAINT products_wholesale_fields CHECK (
  sell_to = 'retail' OR (wholesale_price_cents IS NOT NULL AND wholesale_moq IS NOT NULL));
ALTER TABLE products DROP CONSTRAINT IF EXISTS products_warranty_fields;
ALTER TABLE products ADD CONSTRAINT products_warranty_fields CHECK (warranty_days > 0 OR warranty_covers = '{}');

-- Products limited to some of the shop's areas (only when area_scope = 'some'). Both sides must be the same shop.
CREATE TABLE IF NOT EXISTS product_areas (
  product_id  BIGINT NOT NULL,
  area_id     BIGINT NOT NULL,
  merchant_id BIGINT NOT NULL,
  PRIMARY KEY (product_id, area_id),
  FOREIGN KEY (product_id, merchant_id) REFERENCES products (id, merchant_id) ON DELETE CASCADE,
  FOREIGN KEY (area_id, merchant_id) REFERENCES merchant_areas (id, merchant_id) ON DELETE CASCADE
);

-- Bulk tiers: e.g. 50+ pcs = 28,000 Ks, 100+ pcs = 26,000 Ks. Each tier must be more pieces AND cheaper.
CREATE TABLE IF NOT EXISTS product_price_tiers (
  id               BIGSERIAL PRIMARY KEY,
  product_id       BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  min_qty          INTEGER NOT NULL CHECK (min_qty >= 2),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  UNIQUE (product_id, min_qty)
);

CREATE OR REPLACE FUNCTION check_price_tiers() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p products%ROWTYPE; prev_q INTEGER; prev_p INTEGER; t RECORD; pid BIGINT;
BEGIN
  IF TG_TABLE_NAME = 'products' THEN pid := NEW.id; ELSE pid := NEW.product_id; END IF;
  SELECT * INTO p FROM products WHERE id = pid;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM product_price_tiers WHERE product_id = p.id) AND p.sell_to = 'retail' THEN
    RAISE EXCEPTION 'bulk tiers need wholesale selling (sell_to wholesale or both)';
  END IF;
  prev_q := p.wholesale_moq; prev_p := p.wholesale_price_cents;
  FOR t IN SELECT min_qty, unit_price_cents FROM product_price_tiers WHERE product_id = p.id ORDER BY min_qty LOOP
    IF t.min_qty <= prev_q OR t.unit_price_cents >= prev_p THEN
      RAISE EXCEPTION 'tier %+ pcs must be more pieces and cheaper than the level above (%+ pcs at %)', t.min_qty, prev_q, prev_p;
    END IF;
    prev_q := t.min_qty; prev_p := t.unit_price_cents;
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS product_price_tiers_valid ON product_price_tiers;
CREATE CONSTRAINT TRIGGER product_price_tiers_valid AFTER INSERT OR UPDATE ON product_price_tiers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_price_tiers();
DROP TRIGGER IF EXISTS products_tiers_still_valid ON products;
CREATE CONSTRAINT TRIGGER products_tiers_still_valid AFTER UPDATE ON products
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_price_tiers();

CREATE OR REPLACE FUNCTION bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.*) IS DISTINCT FROM ROW(OLD.*) THEN NEW.version := OLD.version + 1; NEW.updated_at := now(); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS products_bump_version ON products;
CREATE TRIGGER products_bump_version BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION bump_version();

-- ───────────── Share my shop: QR codes / links ─────────────
CREATE TABLE IF NOT EXISTS shop_invites (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  audience    TEXT NOT NULL CHECK (audience IN ('customer', 'delivery', 'wholesale_buyer')),
  token_hash  TEXT NOT NULL UNIQUE,                      -- SHA-256 of the t.me/<bot>?start=… token
  auto_approve BOOLEAN NOT NULL DEFAULT FALSE,           -- wholesale invite links approve the buyer at once
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  uses        INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0),
  expires_at  TIMESTAMPTZ,
  created_by  BIGINT NOT NULL REFERENCES accounts(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at  TIMESTAMPTZ                                -- "Make new link" revokes the old one
);
CREATE UNIQUE INDEX IF NOT EXISTS shop_invites_one_active ON shop_invites (merchant_id, audience) WHERE active;

CREATE TABLE IF NOT EXISTS merchant_customers (          -- customers who opened the shop from its QR / link
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  invite_id   BIGINT REFERENCES shop_invites(id) ON DELETE SET NULL,
  joined_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, customer_id)
);

-- ───────────── Delivery companies (fleet owners) ─────────────
CREATE TABLE IF NOT EXISTS delivery_companies (
  id                        BIGSERIAL PRIMARY KEY,
  owner_account_id          BIGINT NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  name                      TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  phone                     TEXT NOT NULL CHECK (phone ~ '^\+?[0-9]{6,16}$'),
  -- same checks as merchants: OTP (account) + licence photo + company registration + owner ID + depot GPS
  license_file_id           BIGINT REFERENCES files(id) ON DELETE SET NULL,
  registration_number       TEXT,
  registration_file_id      BIGINT REFERENCES files(id) ON DELETE SET NULL,
  owner_id_file_id          BIGINT REFERENCES files(id) ON DELETE SET NULL,
  depot_address             TEXT,
  depot_latitude            NUMERIC(9, 6) CHECK (depot_latitude BETWEEN -90 AND 90),
  depot_longitude           NUMERIC(9, 6) CHECK (depot_longitude BETWEEN -180 AND 180),
  join_code                 TEXT NOT NULL UNIQUE,         -- riders scan it to ask to join
  verification_status       TEXT NOT NULL DEFAULT 'not_submitted'
                            CHECK (verification_status IN ('not_submitted', 'pending', 'approved', 'rejected')),
  verification_note         TEXT,
  verification_submitted_at TIMESTAMPTZ,
  verification_decided_at   TIMESTAMPTZ,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (verification_status IN ('not_submitted', 'rejected')
         OR (license_file_id IS NOT NULL AND registration_file_id IS NOT NULL AND owner_id_file_id IS NOT NULL
             AND depot_latitude IS NOT NULL AND depot_longitude IS NOT NULL))
);

ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS company_id BIGINT REFERENCES delivery_companies(id) ON DELETE SET NULL;
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS company_status TEXT
  CHECK (company_status IN ('requested', 'active', 'off', 'removed'));          -- OFF = turned off by the company owner
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS is_online BOOLEAN NOT NULL DEFAULT FALSE;   -- "I'm online" switch
ALTER TABLE delivery_partners ADD COLUMN IF NOT EXISTS online_changed_at TIMESTAMPTZ;
ALTER TABLE delivery_partners DROP CONSTRAINT IF EXISTS delivery_partners_company_pair;
ALTER TABLE delivery_partners ADD CONSTRAINT delivery_partners_company_pair CHECK ((company_id IS NULL) = (company_status IS NULL));
CREATE INDEX IF NOT EXISTS delivery_partners_company ON delivery_partners (company_id, company_status);

-- Delivery people working for a shop (joined with the shop's delivery QR, approved by the merchant).
CREATE TABLE IF NOT EXISTS merchant_delivery_partners (
  merchant_id         BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  delivery_partner_id BIGINT NOT NULL REFERENCES delivery_partners(id) ON DELETE CASCADE,
  status              TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'approved', 'rejected', 'removed')),
  invite_id           BIGINT REFERENCES shop_invites(id) ON DELETE SET NULL,
  decided_by          BIGINT REFERENCES accounts(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at          TIMESTAMPTZ,
  PRIMARY KEY (merchant_id, delivery_partner_id)
);

-- ───────────── Walk-in (offline) sales ─────────────
CREATE TABLE IF NOT EXISTS offline_sales (
  id             BIGSERIAL PRIMARY KEY,
  merchant_id    BIGINT NOT NULL REFERENCES merchants(id),
  sale_no        INTEGER NOT NULL CHECK (sale_no >= 1),            -- shown as W-018
  channel        TEXT NOT NULL CHECK (channel IN ('in_shop', 'phone', 'market', 'social')),
  customer_label TEXT CHECK (char_length(customer_label) <= 120),  -- optional name or phone
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'kpay', 'wavepay', 'other')),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  total_cents    INTEGER NOT NULL CHECK (total_cents >= 0),
  recorded_by    BIGINT NOT NULL REFERENCES accounts(id),          -- owner or sub-account
  client_op_id   UUID,                                             -- set when recorded offline; stops double saving
  sold_at        TIMESTAMPTZ NOT NULL DEFAULT now(),               -- when it happened (may be before sync)
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, sale_no),
  UNIQUE (merchant_id, client_op_id),
  CHECK (discount_cents <= subtotal_cents AND total_cents = subtotal_cents - discount_cents)
);
CREATE INDEX IF NOT EXISTS offline_sales_merchant_time ON offline_sales (merchant_id, sold_at DESC);

CREATE TABLE IF NOT EXISTS offline_sale_items (
  id               BIGSERIAL PRIMARY KEY,
  sale_id          BIGINT NOT NULL REFERENCES offline_sales(id) ON DELETE CASCADE,
  product_id       BIGINT NOT NULL REFERENCES products(id),
  product_name     TEXT NOT NULL,
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  quantity         INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 100000)
);
CREATE INDEX IF NOT EXISTS offline_sale_items_sale ON offline_sale_items (sale_id);

-- Selling units: unit_qty = what the buyer ordered in the selling unit (e.g. 2.5 kg, 3 dozen); NULL = plain pieces.
-- quantity is always in stock units (pieces / grams / ml); unit_price_cents is the price of one selling unit.
ALTER TABLE offline_sale_items ADD COLUMN IF NOT EXISTS unit_qty NUMERIC(12, 3) CHECK (unit_qty > 0);
ALTER TABLE offline_sale_items ADD COLUMN IF NOT EXISTS amount_cents BIGINT
  GENERATED ALWAYS AS (round(COALESCE(unit_qty, quantity) * unit_price_cents)::bigint) STORED;

-- ───────────── Wholesale (B2B) ─────────────
ALTER TABLE customers ADD COLUMN IF NOT EXISTS account_type TEXT NOT NULL DEFAULT 'personal' CHECK (account_type IN ('personal', 'business'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS business_name TEXT CHECK (char_length(business_name) BETWEEN 1 AND 120);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS business_township TEXT CHECK (char_length(business_township) BETWEEN 1 AND 80);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS business_license_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL; -- optional
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_business_fields;
ALTER TABLE customers ADD CONSTRAINT customers_business_fields CHECK (
  account_type = 'personal' OR (business_name IS NOT NULL AND business_township IS NOT NULL AND phone IS NOT NULL));

-- Each shop approves each business buyer on its own. Only approved buyers see wholesale prices.
CREATE TABLE IF NOT EXISTS wholesale_access (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  customer_id BIGINT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  status      TEXT NOT NULL CHECK (status IN ('requested', 'invited', 'approved', 'rejected', 'revoked')),
  source      TEXT NOT NULL CHECK (source IN ('buyer_request', 'merchant_invite', 'invite_link')),
  buyer_note  TEXT CHECK (char_length(buyer_note) <= 500),
  decided_by  BIGINT REFERENCES accounts(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at  TIMESTAMPTZ,
  UNIQUE (merchant_id, customer_id)
);
CREATE INDEX IF NOT EXISTS wholesale_access_shop ON wholesale_access (merchant_id, status);

CREATE OR REPLACE FUNCTION wholesale_access_business_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND account_type = 'business') THEN
    RAISE EXCEPTION 'only business buyers can get wholesale access';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wholesale_access_business ON wholesale_access;
CREATE TRIGGER wholesale_access_business BEFORE INSERT OR UPDATE ON wholesale_access
  FOR EACH ROW EXECUTE FUNCTION wholesale_access_business_only();

ALTER TABLE orders ADD COLUMN IF NOT EXISTS is_wholesale BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reordered_from_order_id BIGINT REFERENCES orders(id) ON DELETE SET NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS client_op_id UUID;          -- order drafted offline; stops double orders
ALTER TABLE orders ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
CREATE UNIQUE INDEX IF NOT EXISTS orders_customer_client_op ON orders (customer_id, client_op_id) WHERE client_op_id IS NOT NULL;
DROP TRIGGER IF EXISTS orders_bump_version ON orders;
CREATE TRIGGER orders_bump_version BEFORE UPDATE ON orders FOR EACH ROW EXECUTE FUNCTION bump_version();

-- Wholesale orders only from buyers this shop approved.
CREATE OR REPLACE FUNCTION wholesale_order_needs_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.is_wholesale AND NOT EXISTS (
      SELECT 1 FROM wholesale_access
       WHERE merchant_id = NEW.merchant_id AND customer_id = NEW.customer_id AND status = 'approved') THEN
    RAISE EXCEPTION 'this buyer is not approved for wholesale by this shop';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_wholesale_access ON orders;
CREATE TRIGGER orders_wholesale_access BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION wholesale_order_needs_access();


-- Selling units: unit_qty = what the buyer ordered in the selling unit (e.g. 2.5 kg, 3 dozen); NULL = plain pieces.
-- quantity is always in stock units (pieces / grams / ml); unit_price_cents is the price of one selling unit.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_qty NUMERIC(12, 3) CHECK (unit_qty > 0);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS amount_cents BIGINT
  GENERATED ALWAYS AS (round(COALESCE(unit_qty, quantity) * unit_price_cents)::bigint) STORED;

-- Snapshot on each order line: which price was used and the warranty at the time of sale.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS price_kind TEXT NOT NULL DEFAULT 'retail' CHECK (price_kind IN ('retail', 'wholesale', 'tier'));
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS tier_min_qty INTEGER CHECK (tier_min_qty >= 2);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS retail_unit_price_cents INTEGER CHECK (retail_unit_price_cents >= 0);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS warranty_days INTEGER NOT NULL DEFAULT 0 CHECK (warranty_days BETWEEN 0 AND 3650);
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS warranty_covers TEXT[] NOT NULL DEFAULT '{}'
  CHECK (warranty_covers <@ ARRAY['repair', 'replace', 'refund']::TEXT[]);
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_tier_fields;
ALTER TABLE order_items ADD CONSTRAINT order_items_tier_fields CHECK ((price_kind = 'tier') = (tier_min_qty IS NOT NULL));

-- Invoice PDF for business buyers (business name + order number). Numbers count up per shop.
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS invoice_prefix TEXT NOT NULL DEFAULT 'INV' CHECK (invoice_prefix ~ '^[A-Z0-9-]{1,16}$');
CREATE TABLE IF NOT EXISTS invoices (
  id                   BIGSERIAL PRIMARY KEY,
  merchant_id          BIGINT NOT NULL REFERENCES merchants(id),
  order_id             BIGINT NOT NULL UNIQUE REFERENCES orders(id),
  invoice_no           TEXT NOT NULL,                        -- e.g. INV-GT-2026-0042
  seller_name          TEXT NOT NULL,                        -- snapshots: an invoice never changes after issue
  seller_address       TEXT,
  seller_registration  TEXT,
  buyer_business_name  TEXT NOT NULL,
  buyer_township       TEXT,
  buyer_phone          TEXT,
  subtotal_cents       INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  delivery_fee_cents   INTEGER NOT NULL CHECK (delivery_fee_cents >= 0),
  total_cents          INTEGER NOT NULL CHECK (total_cents >= 0),
  currency             TEXT NOT NULL DEFAULT 'MMK',
  payment_label        TEXT NOT NULL,                        -- 'Cash on delivery', 'Paid · transfer'
  pdf_file_id          BIGINT REFERENCES files(id) ON DELETE SET NULL,
  issued_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, invoice_no)
);

-- ───────────── In-app chat (merchant ↔ customer, customer ↔ delivery, delivery ↔ merchant) ─────────────
CREATE TABLE IF NOT EXISTS chat_threads (
  id                  BIGSERIAL PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('merchant_customer', 'customer_delivery', 'delivery_merchant')),
  merchant_id         BIGINT NOT NULL REFERENCES merchants(id),
  customer_id         BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  delivery_partner_id BIGINT REFERENCES delivery_partners(id) ON DELETE SET NULL,
  order_id            BIGINT REFERENCES orders(id),
  delivery_id         BIGINT REFERENCES deliveries(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_message_at     TIMESTAMPTZ,
  UNIQUE NULLS NOT DISTINCT (kind, merchant_id, customer_id, delivery_partner_id, order_id, delivery_id),
  CHECK (CASE kind
    WHEN 'merchant_customer' THEN delivery_partner_id IS NULL
    WHEN 'customer_delivery' THEN delivery_id IS NOT NULL
    ELSE customer_id IS NULL AND delivery_id IS NOT NULL END)
);
CREATE INDEX IF NOT EXISTS chat_threads_customer ON chat_threads (customer_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS chat_threads_partner  ON chat_threads (delivery_partner_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS chat_threads_merchant ON chat_threads (merchant_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id                 BIGSERIAL PRIMARY KEY,
  thread_id          BIGINT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  sender_type        TEXT NOT NULL CHECK (sender_type IN ('merchant', 'customer', 'delivery', 'system')),
  sender_account_id  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,   -- owner, sub-account or rider
  sender_customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  kind               TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'photo', 'location', 'system')),
  body               TEXT CHECK (char_length(body) <= 2000),
  file_id            BIGINT REFERENCES files(id) ON DELETE SET NULL,
  latitude           NUMERIC(9, 6),
  longitude          NUMERIC(9, 6),
  client_op_id       UUID,                                                -- written offline; sent once
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (thread_id, client_op_id),
  CHECK (kind <> 'text' OR body IS NOT NULL),
  CHECK (kind <> 'location' OR (latitude IS NOT NULL AND longitude IS NOT NULL)),
  CHECK ((sender_type = 'system') = (kind = 'system'))
);
CREATE INDEX IF NOT EXISTS chat_messages_thread ON chat_messages (thread_id, created_at);

-- Only the people in the thread can write in it.
CREATE OR REPLACE FUNCTION chat_sender_in_thread() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t chat_threads%ROWTYPE;
BEGIN
  SELECT * INTO t FROM chat_threads WHERE id = NEW.thread_id;
  IF NEW.sender_type = 'system' THEN RETURN NEW; END IF;
  IF NEW.sender_type = 'customer' THEN
    IF t.kind = 'delivery_merchant' OR NEW.sender_customer_id IS DISTINCT FROM t.customer_id OR NEW.sender_account_id IS NOT NULL THEN
      RAISE EXCEPTION 'this customer is not in the chat';
    END IF;
  ELSIF NEW.sender_type = 'delivery' THEN
    IF t.kind = 'merchant_customer' OR NEW.sender_customer_id IS NOT NULL OR NOT EXISTS (
        SELECT 1 FROM delivery_partners WHERE id = t.delivery_partner_id AND account_id = NEW.sender_account_id) THEN
      RAISE EXCEPTION 'this delivery person is not in the chat';
    END IF;
  ELSE -- merchant: the shop owner or an active sub-account of the shop
    IF t.kind = 'customer_delivery' OR NEW.sender_customer_id IS NOT NULL OR NOT (
         EXISTS (SELECT 1 FROM merchants WHERE id = t.merchant_id AND account_id = NEW.sender_account_id)
      OR EXISTS (SELECT 1 FROM merchant_staff WHERE merchant_id = t.merchant_id AND account_id = NEW.sender_account_id AND status = 'active')) THEN
      RAISE EXCEPTION 'this account is not part of the shop in this chat';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS chat_messages_sender ON chat_messages;
CREATE TRIGGER chat_messages_sender BEFORE INSERT ON chat_messages FOR EACH ROW EXECUTE FUNCTION chat_sender_in_thread();

-- Messages are evidence for reports: they can't be edited. (Only a sender link may be cleared when a profile is deleted.)
CREATE OR REPLACE FUNCTION chat_messages_no_edit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.body IS DISTINCT FROM OLD.body OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.thread_id IS DISTINCT FROM OLD.thread_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.sender_type IS DISTINCT FROM OLD.sender_type
     OR (NEW.sender_account_id IS DISTINCT FROM OLD.sender_account_id AND NEW.sender_account_id IS NOT NULL)
     OR (NEW.sender_customer_id IS DISTINCT FROM OLD.sender_customer_id AND NEW.sender_customer_id IS NOT NULL) THEN
    RAISE EXCEPTION 'chat messages cannot be edited';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS chat_messages_immutable ON chat_messages;
CREATE TRIGGER chat_messages_immutable BEFORE UPDATE ON chat_messages FOR EACH ROW EXECUTE FUNCTION chat_messages_no_edit();

CREATE OR REPLACE FUNCTION touch_chat_thread() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE chat_threads SET last_message_at = NEW.created_at WHERE id = NEW.thread_id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS chat_messages_touch ON chat_messages;
CREATE TRIGGER chat_messages_touch AFTER INSERT ON chat_messages FOR EACH ROW EXECUTE FUNCTION touch_chat_thread();

-- Reported chats. The Master Dashboard may open a chat only when it has a report.
CREATE TABLE IF NOT EXISTS chat_reports (
  id                   BIGSERIAL PRIMARY KEY,
  thread_id            BIGINT NOT NULL REFERENCES chat_threads(id),
  reporter_type        TEXT NOT NULL CHECK (reporter_type IN ('merchant', 'customer', 'delivery')),
  reporter_account_id  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  reporter_customer_id BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  reason               TEXT NOT NULL CHECK (reason IN ('abusive', 'pay_outside_app', 'dispute', 'spam', 'other')),
  message_ids          BIGINT[] NOT NULL DEFAULT '{}',          -- the messages that were flagged
  comment              TEXT CHECK (char_length(comment) <= 1000),
  status               TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  action               TEXT CHECK (action IN ('none', 'warn', 'account_off', 'ask_refund')),
  admin_note           TEXT CHECK (char_length(admin_note) <= 1000),
  resolved_at          TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((status = 'resolved') = (action IS NOT NULL AND resolved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS chat_reports_open ON chat_reports (status, created_at DESC);
CREATE OR REPLACE VIEW admin_reportable_threads AS              -- the only threads the admin API may read
  SELECT DISTINCT thread_id FROM chat_reports;

-- ───────────── After-sale service (warranty claims, repairs) ─────────────
CREATE TABLE IF NOT EXISTS service_requests (
  id                 BIGSERIAL PRIMARY KEY,                    -- shown as S-031
  merchant_id        BIGINT NOT NULL REFERENCES merchants(id),
  customer_id        BIGINT REFERENCES customers(id) ON DELETE SET NULL,
  order_id           BIGINT NOT NULL REFERENCES orders(id),
  order_item_id      BIGINT NOT NULL REFERENCES order_items(id),
  problem            TEXT NOT NULL CHECK (problem IN ('not_working', 'damaged', 'missing_part', 'wrong_item', 'other')),
  description        TEXT CHECK (char_length(description) <= 2000),
  wants              TEXT NOT NULL CHECK (wants IN ('repair', 'replace', 'refund', 'paid_repair', 'advice', 'other')),
  in_warranty        BOOLEAN NOT NULL DEFAULT FALSE,           -- worked out by the database, see trigger below
  warranty_until     DATE,
  status             TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'waiting_customer', 'done', 'rejected')),
  decision           TEXT CHECK (decision IN ('repair', 'replace', 'refund', 'paid_repair', 'advice', 'reject')),
  merchant_message   TEXT CHECK (char_length(merchant_message) <= 2000),
  pickup_delivery_id BIGINT REFERENCES deliveries(id),          -- delivery person collects the item
  decided_by         BIGINT REFERENCES accounts(id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at         TIMESTAMPTZ,
  closed_at          TIMESTAMPTZ,
  -- free repair / replace / refund only while the warranty is valid
  CHECK (in_warranty OR decision IS NULL OR decision IN ('paid_repair', 'advice', 'reject')),
  CHECK ((decision IS NULL) = (decided_at IS NULL)),
  CHECK (status <> 'rejected' OR decision = 'reject')
);
CREATE INDEX IF NOT EXISTS service_requests_shop ON service_requests (merchant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS service_requests_customer ON service_requests (customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS service_request_files (
  request_id BIGINT NOT NULL REFERENCES service_requests(id) ON DELETE CASCADE,
  file_id    BIGINT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  PRIMARY KEY (request_id, file_id)
);

-- Warranty is checked by the database from the order line (bought date + warranty days at the time of sale),
-- never taken from the request. The item must belong to the order, and the order to the shop.
CREATE OR REPLACE FUNCTION service_request_warranty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oi order_items%ROWTYPE; o orders%ROWTYPE;
BEGIN
  SELECT * INTO oi FROM order_items WHERE id = NEW.order_item_id;
  SELECT * INTO o FROM orders WHERE id = NEW.order_id;
  IF oi.order_id IS DISTINCT FROM NEW.order_id OR o.merchant_id IS DISTINCT FROM NEW.merchant_id THEN
    RAISE EXCEPTION 'the item is not part of this order from this shop';
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.warranty_until := CASE WHEN oi.warranty_days > 0 THEN (o.created_at::date + oi.warranty_days) END;
    NEW.in_warranty := oi.warranty_days > 0 AND NEW.created_at::date <= o.created_at::date + oi.warranty_days;
  ELSE
    NEW.warranty_until := OLD.warranty_until;   -- can't be changed afterwards
    NEW.in_warranty := OLD.in_warranty;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS service_requests_warranty ON service_requests;
CREATE TRIGGER service_requests_warranty BEFORE INSERT OR UPDATE ON service_requests
  FOR EACH ROW EXECUTE FUNCTION service_request_warranty();

-- ───────────── Offline mode: changes made without internet, sent later ─────────────
-- Every change made offline gets a UUID on the phone. The server applies it once; a second copy is a duplicate.
-- If the same thing was changed by someone else meanwhile (product.version moved on), it's a conflict the user resolves.
CREATE TABLE IF NOT EXISTS sync_operations (
  id                BIGSERIAL PRIMARY KEY,
  actor_account_id  BIGINT REFERENCES accounts(id) ON DELETE CASCADE,
  actor_customer_id BIGINT REFERENCES customers(id) ON DELETE CASCADE,
  device_id         TEXT NOT NULL CHECK (char_length(device_id) BETWEEN 1 AND 100),
  client_op_id      UUID NOT NULL,
  op_type           TEXT NOT NULL CHECK (op_type IN (
                      'offline_sale.create', 'order.confirm', 'order.create', 'product.update_stock', 'product.update_price',
                      'product.create', 'delivery.delivered', 'delivery.failed', 'delivery.cod_collected', 'chat.message')),
  entity_id         BIGINT,
  base_version      INTEGER,                         -- version the phone saw before the change
  payload           JSONB NOT NULL,
  client_created_at TIMESTAMPTZ NOT NULL,            -- when it was done on the phone
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  status            TEXT NOT NULL CHECK (status IN ('applied', 'conflict', 'rejected', 'resolved')),
  result            JSONB NOT NULL DEFAULT '{}'::jsonb,
  conflict          JSONB,                           -- {"field":"stock","mine":12,"theirs":8,"by":"Su Su"}
  resolution        TEXT CHECK (resolution IN ('mine', 'theirs')),
  resolved_at       TIMESTAMPTZ,
  CHECK ((actor_account_id IS NULL) <> (actor_customer_id IS NULL)),
  CHECK ((status = 'conflict') = (conflict IS NOT NULL AND resolution IS NULL)
         OR status = 'resolved'),
  CHECK ((status = 'resolved') = (resolution IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS sync_operations_once
  ON sync_operations (COALESCE(actor_account_id, 0), COALESCE(actor_customer_id, 0), client_op_id);
CREATE INDEX IF NOT EXISTS sync_operations_open_conflicts ON sync_operations (actor_account_id) WHERE status = 'conflict';

-- ───────────── Report views ─────────────
-- Low stock with red indicator on the merchant home.
CREATE OR REPLACE VIEW low_stock_products AS
  SELECT p.merchant_id, p.id AS product_id, p.name, p.stock, p.low_stock_threshold, (p.stock = 0) AS out_of_stock
    FROM products p
   WHERE p.active AND p.stock <= p.low_stock_threshold;

-- Units sold per product per day, from app orders AND walk-in sales (for "Most popular").
CREATE OR REPLACE VIEW product_sales_daily AS
  SELECT o.merchant_id, oi.product_id, oi.product_name,
         (o.created_at AT TIME ZONE m.timezone)::date AS day, 'app'::text AS source,
         SUM(oi.quantity)::int AS units, SUM(oi.amount_cents)::bigint AS revenue_cents
    FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN merchants m ON m.id = o.merchant_id
   WHERE o.status NOT IN ('cancelled', 'returned')
   GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT s.merchant_id, si.product_id, si.product_name,
         (s.sold_at AT TIME ZONE m.timezone)::date, 'walk_in',
         SUM(si.quantity)::int, SUM(si.amount_cents)::bigint
    FROM offline_sale_items si JOIN offline_sales s ON s.id = si.sale_id JOIN merchants m ON m.id = s.merchant_id
   GROUP BY 1, 2, 3, 4;

-- Day report: app orders vs walk-in sales.
CREATE OR REPLACE VIEW merchant_sales_daily AS
  SELECT merchant_id, day,
         SUM(total) FILTER (WHERE source = 'app')::bigint     AS app_cents,
         COUNT(*)   FILTER (WHERE source = 'app')::int        AS app_orders,
         SUM(total) FILTER (WHERE source = 'walk_in')::bigint AS walk_in_cents,
         COUNT(*)   FILTER (WHERE source = 'walk_in')::int    AS walk_in_sales
    FROM (
      SELECT o.merchant_id, (o.created_at AT TIME ZONE m.timezone)::date AS day, 'app' AS source, o.subtotal_cents AS total
        FROM orders o JOIN merchants m ON m.id = o.merchant_id WHERE o.status NOT IN ('cancelled', 'returned')
      UNION ALL
      SELECT s.merchant_id, (s.sold_at AT TIME ZONE m.timezone)::date, 'walk_in', s.total_cents
        FROM offline_sales s JOIN merchants m ON m.id = s.merchant_id
    ) x
   GROUP BY merchant_id, day;

-- ═════════════════════════════════════════════════════════════════════════════
-- v3 · After-sale service: shop locations, spare parts stock per location,
-- part reservations, customer location on each request, and everything about a
-- request recorded in the shop ↔ customer chat automatically.
-- ═════════════════════════════════════════════════════════════════════════════

-- Places the shop keeps stock / repairs things: the shop itself, warehouses, service points.
CREATE TABLE IF NOT EXISTS shop_locations (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  kind        TEXT NOT NULL CHECK (kind IN ('shop', 'warehouse', 'service_point')),
  address     TEXT CHECK (char_length(address) <= 300),
  latitude    NUMERIC(9, 6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude   NUMERIC(9, 6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  does_repairs BOOLEAN NOT NULL DEFAULT TRUE,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, name),
  UNIQUE (id, merchant_id)
);

CREATE TABLE IF NOT EXISTS spare_parts (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  part_no     TEXT NOT NULL CHECK (part_no ~ '^[A-Z0-9-]{2,40}$'),     -- e.g. SP-CHG-21
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  price_cents INTEGER CHECK (price_cents >= 0),                         -- charged on paid repairs (typed by merchant)
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, part_no),
  UNIQUE (id, merchant_id)
);

-- Which products a part fits (same shop only).
CREATE TABLE IF NOT EXISTS spare_part_products (
  part_id     BIGINT NOT NULL,
  product_id  BIGINT NOT NULL,
  merchant_id BIGINT NOT NULL,
  PRIMARY KEY (part_id, product_id),
  FOREIGN KEY (part_id, merchant_id) REFERENCES spare_parts (id, merchant_id) ON DELETE CASCADE,
  FOREIGN KEY (product_id, merchant_id) REFERENCES products (id, merchant_id) ON DELETE CASCADE
);

-- Stock of each part at each location. Reserved parts are held for a service request and can't be used twice.
CREATE TABLE IF NOT EXISTS spare_part_stock (
  part_id     BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  merchant_id BIGINT NOT NULL,
  quantity    INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  reserved    INTEGER NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (part_id, location_id),
  FOREIGN KEY (part_id, merchant_id) REFERENCES spare_parts (id, merchant_id) ON DELETE CASCADE,
  FOREIGN KEY (location_id, merchant_id) REFERENCES shop_locations (id, merchant_id) ON DELETE CASCADE,
  CONSTRAINT spare_part_stock_enough CHECK (reserved <= quantity)
);

-- Service requests: where the customer is, which shop location handles it, and the chat it is recorded in.
CREATE UNIQUE INDEX IF NOT EXISTS service_requests_id_merchant ON service_requests (id, merchant_id);
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS location_source TEXT CHECK (location_source IN ('gps', 'saved_address'));
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS customer_address_text TEXT CHECK (char_length(customer_address_text) <= 500);
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS customer_latitude NUMERIC(9, 6) CHECK (customer_latitude BETWEEN -90 AND 90);
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS customer_longitude NUMERIC(9, 6) CHECK (customer_longitude BETWEEN -180 AND 180);
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS service_location_id BIGINT;
ALTER TABLE service_requests ADD COLUMN IF NOT EXISTS chat_thread_id BIGINT REFERENCES chat_threads(id);
ALTER TABLE service_requests DROP CONSTRAINT IF EXISTS service_requests_location_same_shop;
ALTER TABLE service_requests ADD CONSTRAINT service_requests_location_same_shop
  FOREIGN KEY (service_location_id, merchant_id) REFERENCES shop_locations (id, merchant_id);
ALTER TABLE service_requests DROP CONSTRAINT IF EXISTS service_requests_location_fields;
ALTER TABLE service_requests ADD CONSTRAINT service_requests_location_fields CHECK (
  (location_source IS NULL AND customer_latitude IS NULL AND customer_longitude IS NULL)
  OR (location_source IS NOT NULL AND customer_latitude IS NOT NULL AND customer_longitude IS NOT NULL));

-- The chat must be the shop ↔ customer chat of this shop and this customer.
CREATE OR REPLACE FUNCTION service_request_chat_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.chat_thread_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM chat_threads WHERE id = NEW.chat_thread_id AND kind = 'merchant_customer'
         AND merchant_id = NEW.merchant_id AND customer_id IS NOT DISTINCT FROM NEW.customer_id) THEN
    RAISE EXCEPTION 'the chat must be between this shop and this customer';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS service_requests_chat ON service_requests;
CREATE TRIGGER service_requests_chat BEFORE INSERT OR UPDATE OF chat_thread_id ON service_requests
  FOR EACH ROW EXECUTE FUNCTION service_request_chat_matches();

-- Parts held / used for a request. All four (request, part, location, stock row) must be the same shop.
CREATE TABLE IF NOT EXISTS service_request_parts (
  id          BIGSERIAL PRIMARY KEY,
  request_id  BIGINT NOT NULL,
  merchant_id BIGINT NOT NULL,
  part_id     BIGINT NOT NULL,
  location_id BIGINT NOT NULL,
  quantity    INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 100),
  status      TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'used', 'released')),
  created_by  BIGINT NOT NULL REFERENCES accounts(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (request_id, merchant_id) REFERENCES service_requests (id, merchant_id) ON DELETE CASCADE,
  FOREIGN KEY (part_id, location_id) REFERENCES spare_part_stock (part_id, location_id),
  FOREIGN KEY (part_id, merchant_id) REFERENCES spare_parts (id, merchant_id),
  FOREIGN KEY (location_id, merchant_id) REFERENCES shop_locations (id, merchant_id)
);
CREATE INDEX IF NOT EXISTS service_request_parts_request ON service_request_parts (request_id);

-- Reserving holds stock; using takes it out; releasing gives it back. Nothing else is allowed.
CREATE OR REPLACE FUNCTION service_parts_move_stock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'reserved' THEN RAISE EXCEPTION 'a part must be reserved first'; END IF;
    UPDATE spare_part_stock SET reserved = reserved + NEW.quantity, updated_at = now()
     WHERE part_id = NEW.part_id AND location_id = NEW.location_id;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status <> 'reserved' THEN RAISE EXCEPTION 'this part is already %', OLD.status; END IF;
    IF NEW.quantity <> OLD.quantity OR NEW.part_id <> OLD.part_id OR NEW.location_id <> OLD.location_id THEN
      RAISE EXCEPTION 'change the status only';
    END IF;
    UPDATE spare_part_stock
       SET reserved = reserved - OLD.quantity,
           quantity = quantity - CASE WHEN NEW.status = 'used' THEN OLD.quantity ELSE 0 END,
           updated_at = now()
     WHERE part_id = OLD.part_id AND location_id = OLD.location_id;
    NEW.updated_at := now();
  ELSIF NEW.quantity <> OLD.quantity OR NEW.part_id <> OLD.part_id OR NEW.location_id <> OLD.location_id THEN
    RAISE EXCEPTION 'release the part and reserve again instead of editing it';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS service_request_parts_stock ON service_request_parts;
CREATE TRIGGER service_request_parts_stock BEFORE INSERT OR UPDATE ON service_request_parts
  FOR EACH ROW EXECUTE FUNCTION service_parts_move_stock();

-- Where each part is available right now (for the "stock at each location" list).
CREATE OR REPLACE VIEW spare_part_availability AS
  SELECT s.merchant_id, s.part_id, p.part_no, p.name AS part_name, s.location_id, l.name AS location_name, l.kind,
         l.latitude, l.longitude, s.quantity, s.reserved, (s.quantity - s.reserved) AS available
    FROM spare_part_stock s JOIN spare_parts p ON p.id = s.part_id JOIN shop_locations l ON l.id = s.location_id
   WHERE p.active AND l.active;

-- Shop locations sorted by distance from the customer (km, straight line).
CREATE OR REPLACE FUNCTION shop_locations_near(p_merchant BIGINT, p_lat NUMERIC, p_lng NUMERIC)
RETURNS TABLE (location_id BIGINT, name TEXT, kind TEXT, distance_km NUMERIC) LANGUAGE sql STABLE AS $$
  SELECT l.id, l.name, l.kind,
         round((6371 * 2 * asin(sqrt(
           power(sin(radians(l.latitude - p_lat) / 2), 2) +
           cos(radians(p_lat)) * cos(radians(l.latitude)) * power(sin(radians(l.longitude - p_lng) / 2), 2))))::numeric, 1)
    FROM shop_locations l
   WHERE l.merchant_id = p_merchant AND l.active
   ORDER BY 4, l.id
$$;

-- ───────────── Everything about a service request is written into the chat ─────────────
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS payload JSONB;      -- structured details of an 'event' message
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_kind_check;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_kind_check CHECK (kind IN ('text', 'photo', 'location', 'system', 'event'));
DO $$ DECLARE r RECORD; BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'chat_messages'::regclass AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%sender_type = ''system''%' AND conname <> 'chat_messages_system_sender' LOOP
    EXECUTE format('ALTER TABLE chat_messages DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_system_sender;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_system_sender CHECK ((sender_type = 'system') = (kind IN ('system', 'event')));
ALTER TABLE chat_messages DROP CONSTRAINT IF EXISTS chat_messages_event_payload;
ALTER TABLE chat_messages ADD CONSTRAINT chat_messages_event_payload CHECK (kind <> 'event' OR (payload IS NOT NULL AND body IS NOT NULL));

CREATE OR REPLACE FUNCTION service_chat_note(p_thread BIGINT, p_body TEXT, p_payload JSONB) RETURNS VOID LANGUAGE sql AS $$
  INSERT INTO chat_messages (thread_id, sender_type, kind, body, payload)
  SELECT p_thread, 'system', 'event', left(p_body, 2000), p_payload WHERE p_thread IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION service_request_to_chat() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ref TEXT := 'S-' || lpad(NEW.id::text, 3, '0'); loc TEXT;
BEGIN
  IF NEW.chat_thread_id IS NULL THEN RETURN NULL; END IF;
  IF TG_OP = 'INSERT' OR OLD.chat_thread_id IS NULL THEN
    PERFORM service_chat_note(NEW.chat_thread_id, 'Service request ' || ref || ' opened · ' || replace(NEW.problem, '_', ' ')
      || ' · wants ' || replace(NEW.wants, '_', ' ') || COALESCE(' · “' || left(NEW.description, 300) || '”', ''),
      jsonb_build_object('type', 'service.opened', 'request_id', NEW.id, 'problem', NEW.problem, 'wants', NEW.wants));
    IF NEW.location_source IS NOT NULL THEN
      PERFORM service_chat_note(NEW.chat_thread_id, 'Customer location (' || replace(NEW.location_source, '_', ' ') || '): '
        || COALESCE(NEW.customer_address_text, NEW.customer_latitude || ', ' || NEW.customer_longitude),
        jsonb_build_object('type', 'service.location', 'request_id', NEW.id, 'lat', NEW.customer_latitude, 'lng', NEW.customer_longitude));
    END IF;
    PERFORM service_chat_note(NEW.chat_thread_id, CASE WHEN NEW.in_warranty
        THEN 'Warranty checked: ✓ in warranty until ' || to_char(NEW.warranty_until, 'DD Mon YYYY')
        ELSE 'Warranty checked: ✕ not in warranty' || COALESCE(' (ended ' || to_char(NEW.warranty_until, 'DD Mon YYYY') || ')', '') END,
      jsonb_build_object('type', 'service.warranty', 'request_id', NEW.id, 'in_warranty', NEW.in_warranty, 'until', NEW.warranty_until));
    RETURN NULL;
  END IF;
  IF NEW.service_location_id IS DISTINCT FROM OLD.service_location_id AND NEW.service_location_id IS NOT NULL THEN
    SELECT name INTO loc FROM shop_locations WHERE id = NEW.service_location_id;
    PERFORM service_chat_note(NEW.chat_thread_id, ref || ' will be handled at ' || loc,
      jsonb_build_object('type', 'service.location_assigned', 'request_id', NEW.id, 'location_id', NEW.service_location_id));
  END IF;
  IF NEW.decision IS DISTINCT FROM OLD.decision AND NEW.decision IS NOT NULL THEN
    PERFORM service_chat_note(NEW.chat_thread_id, 'Shop decision on ' || ref || ': ' || replace(NEW.decision, '_', ' ')
      || COALESCE(' · “' || left(NEW.merchant_message, 300) || '”', ''),
      jsonb_build_object('type', 'service.decision', 'request_id', NEW.id, 'decision', NEW.decision));
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM service_chat_note(NEW.chat_thread_id, ref || ' status: ' || replace(NEW.status, '_', ' '),
      jsonb_build_object('type', 'service.status', 'request_id', NEW.id, 'status', NEW.status));
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS service_requests_to_chat ON service_requests;
CREATE TRIGGER service_requests_to_chat AFTER INSERT OR UPDATE ON service_requests
  FOR EACH ROW EXECUTE FUNCTION service_request_to_chat();

CREATE OR REPLACE FUNCTION service_part_to_chat() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t BIGINT; pn TEXT; ln TEXT; verb TEXT;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
  SELECT chat_thread_id INTO t FROM service_requests WHERE id = NEW.request_id;
  SELECT name INTO pn FROM spare_parts WHERE id = NEW.part_id;
  SELECT name INTO ln FROM shop_locations WHERE id = NEW.location_id;
  verb := CASE NEW.status WHEN 'reserved' THEN 'Reserved' WHEN 'used' THEN 'Used' ELSE 'Released' END;
  PERFORM service_chat_note(t, 'Spare part: ' || verb || ' ' || NEW.quantity || ' × ' || pn || ' at ' || ln,
    jsonb_build_object('type', 'service.part_' || NEW.status, 'request_id', NEW.request_id, 'part_id', NEW.part_id,
                       'location_id', NEW.location_id, 'quantity', NEW.quantity));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS service_request_parts_to_chat ON service_request_parts;
CREATE TRIGGER service_request_parts_to_chat AFTER INSERT OR UPDATE ON service_request_parts
  FOR EACH ROW EXECUTE FUNCTION service_part_to_chat();

CREATE OR REPLACE FUNCTION service_file_to_chat() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE t BIGINT; k TEXT;
BEGIN
  SELECT chat_thread_id INTO t FROM service_requests WHERE id = NEW.request_id;
  SELECT kind INTO k FROM files WHERE id = NEW.file_id;
  PERFORM service_chat_note(t, CASE WHEN k = 'service_video' THEN 'Video added to the request' ELSE 'Photo added to the request' END,
    jsonb_build_object('type', 'service.file', 'request_id', NEW.request_id, 'file_id', NEW.file_id));
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS service_request_files_to_chat ON service_request_files;
CREATE TRIGGER service_request_files_to_chat AFTER INSERT ON service_request_files
  FOR EACH ROW EXECUTE FUNCTION service_file_to_chat();

-- ═════════════════════════════════════════════════════════════════════════════
-- v4 · Café & restaurant: tables with QR codes, dine-in orders in rounds,
-- table sessions (one open bill per table), call waiter / ask for the bill.
-- ═════════════════════════════════════════════════════════════════════════════

ALTER TABLE merchants ADD COLUMN IF NOT EXISTS dine_in_enabled BOOLEAN NOT NULL DEFAULT FALSE;  -- turned on for Café & restaurant

CREATE TABLE IF NOT EXISTS dining_tables (
  id            BIGSERIAL PRIMARY KEY,
  merchant_id   BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  label         TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 20),   -- 'T5', 'Garden 2'
  area          TEXT CHECK (char_length(area) <= 40),                         -- Indoor / Window / Outdoor
  seats         INTEGER NOT NULL DEFAULT 4 CHECK (seats BETWEEN 1 AND 50),
  qr_token_hash TEXT NOT NULL UNIQUE,            -- SHA-256 of the t.me/<bot>?start=tbl_… code printed on the card
  qr_rotated_at TIMESTAMPTZ NOT NULL DEFAULT now(),   -- "Make new code" replaces the hash; the old card stops working
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (merchant_id, label),
  UNIQUE (id, merchant_id)
);

CREATE OR REPLACE FUNCTION dining_tables_need_dine_in() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM merchants WHERE id = NEW.merchant_id AND dine_in_enabled) THEN
    RAISE EXCEPTION 'turn on dine-in for this shop before adding tables';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dining_tables_dine_in ON dining_tables;
CREATE TRIGGER dining_tables_dine_in BEFORE INSERT ON dining_tables FOR EACH ROW EXECUTE FUNCTION dining_tables_need_dine_in();

-- A table is "taken" from the first order until the bill is paid. Only one open session per table.
CREATE TABLE IF NOT EXISTS dining_sessions (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL,
  table_id    BIGINT NOT NULL,
  opened_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  bill_requested_at TIMESTAMPTZ,
  closed_at   TIMESTAMPTZ,                          -- "Paid · free table"
  paid_cents  INTEGER CHECK (paid_cents >= 0),
  closed_by   BIGINT REFERENCES accounts(id),
  FOREIGN KEY (table_id, merchant_id) REFERENCES dining_tables (id, merchant_id),
  UNIQUE (id, table_id),
  CHECK ((closed_at IS NULL) = (paid_cents IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS dining_sessions_one_open ON dining_sessions (table_id) WHERE closed_at IS NULL;

-- Orders can now be delivery, dine-in (at a table) or takeaway.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'delivery' CHECK (order_type IN ('delivery', 'dine_in', 'takeaway'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS table_id BIGINT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS dining_session_id BIGINT;
ALTER TABLE orders ALTER COLUMN contact_name DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN contact_phone DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN address_text DROP NOT NULL;
ALTER TABLE orders ALTER COLUMN delivery_window DROP NOT NULL;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_table_same_shop;
ALTER TABLE orders ADD CONSTRAINT orders_table_same_shop FOREIGN KEY (table_id, merchant_id) REFERENCES dining_tables (id, merchant_id);
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_session_same_table;
ALTER TABLE orders ADD CONSTRAINT orders_session_same_table FOREIGN KEY (dining_session_id, table_id) REFERENCES dining_sessions (id, table_id);
-- Takeaway: order ahead, pick up at the counter with a short code (A31) on the chosen day and time.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_day DATE;                       -- in the shop's time zone; codes restart each day
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_code TEXT CHECK (pickup_code ~ '^[A-Z][0-9]{2,4}$');
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ready_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS counter_paid_method TEXT CHECK (counter_paid_method IN ('cash', 'bank', 'credit'));
CREATE UNIQUE INDEX IF NOT EXISTS orders_pickup_code_per_day ON orders (merchant_id, pickup_day, pickup_code) WHERE pickup_code IS NOT NULL;
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_type_fields;
ALTER TABLE orders ADD CONSTRAINT orders_type_fields CHECK (CASE order_type
  WHEN 'delivery' THEN contact_name IS NOT NULL AND contact_phone IS NOT NULL AND address_text IS NOT NULL
                       AND delivery_window IS NOT NULL AND table_id IS NULL AND pickup_at IS NULL
  WHEN 'dine_in'  THEN table_id IS NOT NULL AND dining_session_id IS NOT NULL AND NOT is_wholesale AND pickup_at IS NULL
  ELSE table_id IS NULL AND contact_name IS NOT NULL AND pickup_at IS NOT NULL AND pickup_code IS NOT NULL END);
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN
  ('placed', 'confirmed', 'preparing', 'ready', 'served', 'picked_up', 'out_for_delivery', 'delivered', 'cancelled', 'returned'));
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_picked_up_fields;
ALTER TABLE orders ADD CONSTRAINT orders_picked_up_fields CHECK ((status = 'picked_up') = (picked_up_at IS NOT NULL)
  AND (status <> 'picked_up' OR payment_method <> 'pay_at_counter' OR counter_paid_method IS NOT NULL));   -- counter orders record how they paid
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'prepaid', 'pay_at_counter'));
CREATE INDEX IF NOT EXISTS orders_dining_session ON orders (dining_session_id);

-- New rounds can't be added to a bill that is already paid.
CREATE OR REPLACE FUNCTION orders_open_session_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.dining_session_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM dining_sessions WHERE id = NEW.dining_session_id AND closed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'this table’s bill is already paid; start a new session';
  END IF;
  IF NEW.order_type = 'dine_in' AND EXISTS (SELECT 1 FROM dining_tables WHERE id = NEW.table_id AND NOT active) THEN
    RAISE EXCEPTION 'this table is turned off';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_dining_open ON orders;
CREATE TRIGGER orders_dining_open BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION orders_open_session_only();

-- "Call waiter" and "Ask for the bill" from the table.
CREATE TABLE IF NOT EXISTS table_calls (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL,
  table_id    BIGINT NOT NULL,
  session_id  BIGINT REFERENCES dining_sessions(id),
  kind        TEXT NOT NULL CHECK (kind IN ('waiter', 'bill')),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  done_at     TIMESTAMPTZ,
  done_by     BIGINT REFERENCES accounts(id),
  FOREIGN KEY (table_id, merchant_id) REFERENCES dining_tables (id, merchant_id),
  CHECK ((status = 'done') = (done_at IS NOT NULL)),
  CHECK (kind <> 'bill' OR session_id IS NOT NULL)            -- a bill needs something ordered
);
CREATE UNIQUE INDEX IF NOT EXISTS table_calls_one_open ON table_calls (table_id, kind) WHERE status = 'open';

-- Live tables screen: status of every table with its open bill.
CREATE OR REPLACE VIEW dining_table_status AS
  SELECT t.merchant_id, t.id AS table_id, t.label, t.area, t.seats, s.id AS session_id, s.opened_at,
         COALESCE(SUM(o.subtotal_cents) FILTER (WHERE o.status <> 'cancelled'), 0)::bigint AS bill_cents,
         CASE WHEN s.id IS NULL THEN 'free'
              WHEN s.bill_requested_at IS NOT NULL OR EXISTS (SELECT 1 FROM table_calls c WHERE c.table_id = t.id AND c.kind = 'bill' AND c.status = 'open') THEN 'bill'
              WHEN bool_or(o.status = 'placed') THEN 'new'
              WHEN bool_or(o.status IN ('confirmed', 'preparing', 'ready')) THEN 'preparing'
              ELSE 'served' END AS state,
         EXISTS (SELECT 1 FROM table_calls c WHERE c.table_id = t.id AND c.kind = 'waiter' AND c.status = 'open') AS waiter_called
    FROM dining_tables t
    LEFT JOIN dining_sessions s ON s.table_id = t.id AND s.closed_at IS NULL
    LEFT JOIN orders o ON o.dining_session_id = s.id
   WHERE t.active
   GROUP BY t.merchant_id, t.id, t.label, t.area, t.seats, s.id, s.opened_at, s.bill_requested_at;

-- Table QR codes are printed on the table for everyone to see, so the code itself is kept (to reprint the card);
-- "Make new code" replaces it and the old card stops working.
ALTER TABLE dining_tables ADD COLUMN IF NOT EXISTS qr_code TEXT UNIQUE CHECK (qr_code ~ '^[A-Za-z0-9_-]{8,40}$');


-- ═════════════════════════════════════════════════════════════════════════════
-- v9 · Selling units for wholesale: piece, dozen, pack, box / carton, bag / sack, kg, litre.
-- Stock is kept in whole stock units: pieces for countable goods, grams for weight, millilitres for volume.
-- Each selling unit says how many stock units it is (dozen = 12 pcs, kg = 1000 g, box = 24 pcs…),
-- its price, minimum order and step (e.g. 0.5 kg), and has its own bulk tiers.
-- ═════════════════════════════════════════════════════════════════════════════
ALTER TABLE products ADD COLUMN IF NOT EXISTS stock_unit TEXT NOT NULL DEFAULT 'piece' CHECK (stock_unit IN ('piece', 'g', 'ml'));

CREATE TABLE IF NOT EXISTS product_units (
  id             BIGSERIAL PRIMARY KEY,
  product_id     BIGINT NOT NULL,
  merchant_id    BIGINT NOT NULL,
  code           TEXT NOT NULL CHECK (code IN ('piece', 'dozen', 'pack', 'box', 'carton', 'bag', 'sack', 'kg', 'g', 'litre', 'ml')),
  label          TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),     -- "Dozen", "Box of 24", "Sack 50 kg", "Kg"
  base_qty       INTEGER NOT NULL CHECK (base_qty >= 1),                        -- stock units in one selling unit
  allow_fraction BOOLEAN NOT NULL DEFAULT FALSE,                               -- 2.5 kg yes, 2.5 dozen no
  step           NUMERIC(10, 3) NOT NULL DEFAULT 1 CHECK (step > 0),            -- order in steps of e.g. 0.5 kg
  price_cents    INTEGER NOT NULL CHECK (price_cents >= 0),                     -- price of ONE selling unit, typed by the merchant
  min_qty        NUMERIC(12, 3) NOT NULL DEFAULT 1 CHECK (min_qty > 0),         -- minimum order in this unit (MOQ)
  for_retail     BOOLEAN NOT NULL DEFAULT FALSE,
  for_wholesale  BOOLEAN NOT NULL DEFAULT TRUE,
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (product_id, merchant_id) REFERENCES products (id, merchant_id) ON DELETE CASCADE,
  UNIQUE (product_id, label),
  UNIQUE (id, product_id),
  CHECK (allow_fraction OR step = trunc(step)),
  CHECK (mod(min_qty, step) = 0),                                               -- MOQ is a whole number of steps
  CHECK (code <> 'dozen' OR base_qty = 12),
  CHECK (code NOT IN ('piece', 'g', 'ml') OR base_qty = 1),
  CHECK (code NOT IN ('kg', 'litre') OR base_qty = 1000),
  CHECK (NOT allow_fraction OR code IN ('kg', 'litre', 'g', 'ml', 'bag', 'sack'))
);

-- The unit must fit how the product's stock is counted (kg needs stock in grams, dozen needs pieces…).
CREATE OR REPLACE FUNCTION product_unit_fits_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE su TEXT;
BEGIN
  SELECT stock_unit INTO su FROM products WHERE id = NEW.product_id;
  IF (NEW.code IN ('kg', 'g') AND su <> 'g') OR (NEW.code IN ('litre', 'ml') AND su <> 'ml')
     OR (NEW.code IN ('piece', 'dozen', 'pack', 'box', 'carton') AND su <> 'piece') THEN
    RAISE EXCEPTION 'unit % does not fit a product whose stock is counted in %', NEW.code, su;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS product_units_fit ON product_units;
CREATE TRIGGER product_units_fit BEFORE INSERT OR UPDATE ON product_units FOR EACH ROW EXECUTE FUNCTION product_unit_fits_stock();

-- Bulk tiers per selling unit: 5+ dozen = 312,000 Ks / dozen, 25+ kg = 4,200 Ks / kg … more and cheaper each time.
CREATE TABLE IF NOT EXISTS product_unit_tiers (
  id          BIGSERIAL PRIMARY KEY,
  unit_id     BIGINT NOT NULL REFERENCES product_units(id) ON DELETE CASCADE,
  min_qty     NUMERIC(12, 3) NOT NULL CHECK (min_qty > 0),
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  UNIQUE (unit_id, min_qty)
);
CREATE OR REPLACE FUNCTION check_unit_tiers() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE u product_units%ROWTYPE; prev_q NUMERIC; prev_p INTEGER; t RECORD; uid BIGINT;
BEGIN
  IF TG_TABLE_NAME = 'product_units' THEN uid := NEW.id; ELSE uid := NEW.unit_id; END IF;
  SELECT * INTO u FROM product_units WHERE id = uid;
  IF NOT FOUND THEN RETURN NULL; END IF;
  prev_q := u.min_qty; prev_p := u.price_cents;
  FOR t IN SELECT min_qty, price_cents FROM product_unit_tiers WHERE unit_id = uid ORDER BY min_qty LOOP
    IF t.min_qty <= prev_q OR t.price_cents >= prev_p THEN
      RAISE EXCEPTION 'tier % % must be a bigger quantity and cheaper than the level above (% at %)', t.min_qty, u.code, prev_q, prev_p;
    END IF;
    IF mod(t.min_qty, u.step) <> 0 THEN RAISE EXCEPTION 'tier % % is not a whole number of % steps', t.min_qty, u.code, u.step; END IF;
    prev_q := t.min_qty; prev_p := t.price_cents;
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS product_unit_tiers_valid ON product_unit_tiers;
CREATE CONSTRAINT TRIGGER product_unit_tiers_valid AFTER INSERT OR UPDATE ON product_unit_tiers
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_unit_tiers();
DROP TRIGGER IF EXISTS product_units_tiers_still_valid ON product_units;
CREATE CONSTRAINT TRIGGER product_units_tiers_still_valid AFTER UPDATE ON product_units
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_unit_tiers();

-- Lines sold in a unit: the database works out the stock quantity (3 dozen → 36 pcs, 2.5 kg → 2500 g)
-- and refuses quantities that don't fit the unit's step or are below the minimum order on wholesale orders.
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_id BIGINT;
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_unit_of_product;
ALTER TABLE order_items ADD CONSTRAINT order_items_unit_of_product FOREIGN KEY (unit_id, product_id) REFERENCES product_units (id, product_id);
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_unit_pair;
ALTER TABLE order_items ADD CONSTRAINT order_items_unit_pair CHECK ((unit_id IS NULL) = (unit_qty IS NULL));
ALTER TABLE offline_sale_items ADD COLUMN IF NOT EXISTS unit_id BIGINT;
ALTER TABLE offline_sale_items DROP CONSTRAINT IF EXISTS offline_sale_items_unit_of_product;
ALTER TABLE offline_sale_items ADD CONSTRAINT offline_sale_items_unit_of_product FOREIGN KEY (unit_id, product_id) REFERENCES product_units (id, product_id);
ALTER TABLE offline_sale_items DROP CONSTRAINT IF EXISTS offline_sale_items_unit_pair;
ALTER TABLE offline_sale_items ADD CONSTRAINT offline_sale_items_unit_pair CHECK ((unit_id IS NULL) = (unit_qty IS NULL));
ALTER TABLE order_items DROP CONSTRAINT IF EXISTS order_items_quantity_check;
ALTER TABLE order_items ADD CONSTRAINT order_items_quantity_check CHECK (quantity BETWEEN 1 AND 100000000);       -- up to 100 tonnes in grams
ALTER TABLE offline_sale_items DROP CONSTRAINT IF EXISTS offline_sale_items_quantity_check;
ALTER TABLE offline_sale_items ADD CONSTRAINT offline_sale_items_quantity_check CHECK (quantity BETWEEN 1 AND 100000000);

CREATE OR REPLACE FUNCTION sale_line_in_unit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE u product_units%ROWTYPE; stock_qty NUMERIC; wholesale BOOLEAN := FALSE;
BEGIN
  IF NEW.unit_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.unit_qty IS NULL THEN RAISE EXCEPTION 'unit_qty is required when a selling unit is given'; END IF;
  SELECT * INTO u FROM product_units WHERE id = NEW.unit_id;
  IF NOT u.active THEN RAISE EXCEPTION '% is not sold any more', u.label; END IF;
  IF mod(NEW.unit_qty, u.step) <> 0 THEN
    RAISE EXCEPTION '% % is not allowed — order in steps of % %', NEW.unit_qty, u.label, u.step, u.code;
  END IF;
  stock_qty := NEW.unit_qty * u.base_qty;
  IF stock_qty <> trunc(stock_qty) THEN RAISE EXCEPTION '% % is not a whole number of stock units', NEW.unit_qty, u.label; END IF;
  NEW.quantity := stock_qty::int;                                   -- stock moves in stock units
  IF TG_TABLE_NAME = 'order_items' THEN
    SELECT is_wholesale INTO wholesale FROM orders WHERE id = NEW.order_id;
  END IF;
  IF wholesale AND NEW.unit_qty < u.min_qty THEN
    RAISE EXCEPTION 'minimum order for % is % %', u.label, u.min_qty, u.code;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS order_items_unit ON order_items;
CREATE TRIGGER order_items_unit BEFORE INSERT OR UPDATE OF unit_id, unit_qty ON order_items FOR EACH ROW EXECUTE FUNCTION sale_line_in_unit();
DROP TRIGGER IF EXISTS offline_sale_items_unit ON offline_sale_items;
CREATE TRIGGER offline_sale_items_unit BEFORE INSERT OR UPDATE OF unit_id, unit_qty ON offline_sale_items FOR EACH ROW EXECUTE FUNCTION sale_line_in_unit();

-- Price of a quantity in a unit, after bulk tiers (what the cart and checkout charge).
CREATE OR REPLACE FUNCTION unit_price_for(p_unit BIGINT, p_qty NUMERIC) RETURNS INTEGER LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT price_cents FROM product_unit_tiers WHERE unit_id = p_unit AND min_qty <= p_qty ORDER BY min_qty DESC LIMIT 1),
                  (SELECT price_cents FROM product_units WHERE id = p_unit))
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- v5 · Transaction report for authorities: one printed page per transaction.
-- Transaction numbers, GPS + photo at pickup and delivery, and a record of every
-- report printed (frozen copy of the data, fingerprint, QR code to check it is genuine).
-- ═════════════════════════════════════════════════════════════════════════════

-- Pictures used on the report.
ALTER TABLE files DROP CONSTRAINT IF EXISTS files_kind_check;
ALTER TABLE files ADD CONSTRAINT files_kind_check CHECK (kind IN (
  'profile_photo', 'selfie', 'shop_logo', 'shop_photo', 'product_photo', 'business_license', 'company_registration',
  'id_card_front', 'id_card_back', 'pickup_photo', 'delivery_proof', 'cod_proof', 'handback_photo', 'return_photo',
  'buyer_business_license', 'fleet_license', 'fleet_registration', 'fleet_owner_id',
  'chat_photo', 'service_photo', 'service_video', 'invoice_pdf', 'report_pdf'));
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS selfie_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL;   -- photo taken at sign-up
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS shop_photo_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL;
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS owner_id_number_enc TEXT;      -- encrypted; the report shows the last 4 only
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS owner_id_last4 TEXT CHECK (owner_id_last4 ~ '^[0-9A-Za-z]{1,4}$');
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS owner_id_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL;

-- Where and when the parcel was picked up and delivered (from the rider's phone GPS).
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pickup_latitude NUMERIC(9, 6) CHECK (pickup_latitude BETWEEN -90 AND 90);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pickup_longitude NUMERIC(9, 6) CHECK (pickup_longitude BETWEEN -180 AND 180);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS pickup_photo_file_id BIGINT REFERENCES files(id) ON DELETE SET NULL;
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS delivered_latitude NUMERIC(9, 6) CHECK (delivered_latitude BETWEEN -90 AND 90);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS delivered_longitude NUMERIC(9, 6) CHECK (delivered_longitude BETWEEN -180 AND 180);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS delivered_accuracy_m INTEGER CHECK (delivered_accuracy_m >= 0);
ALTER TABLE deliveries ADD COLUMN IF NOT EXISTS route_km NUMERIC(6, 2) CHECK (route_km >= 0);

-- Straight-line distance in metres (used for "delivered 8 m from the address").
CREATE OR REPLACE FUNCTION gps_distance_m(lat1 NUMERIC, lng1 NUMERIC, lat2 NUMERIC, lng2 NUMERIC) RETURNS INTEGER
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN lat1 IS NULL OR lng1 IS NULL OR lat2 IS NULL OR lng2 IS NULL THEN NULL ELSE
    round(6371000 * 2 * asin(sqrt(power(sin(radians(lat2 - lat1) / 2), 2)
      + cos(radians(lat1)) * cos(radians(lat2)) * power(sin(radians(lng2 - lng1) / 2), 2))))::int END
$$;

-- Every order gets a transaction number, e.g. TXN-2026-11-001042 (month it was placed + order id).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS txn_no TEXT UNIQUE;
CREATE OR REPLACE FUNCTION orders_txn_no() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.txn_no := 'TXN-' || to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM') || '-' || lpad(NEW.id::text, 6, '0');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_set_txn_no ON orders;
CREATE TRIGGER orders_set_txn_no BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION orders_txn_no();
CREATE OR REPLACE FUNCTION orders_txn_no_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.txn_no IS DISTINCT FROM OLD.txn_no AND OLD.txn_no IS NOT NULL THEN RAISE EXCEPTION 'transaction numbers never change'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_txn_no_fixed ON orders;
CREATE TRIGGER orders_txn_no_fixed BEFORE UPDATE OF txn_no ON orders FOR EACH ROW EXECUTE FUNCTION orders_txn_no_fixed();
UPDATE orders SET txn_no = 'TXN-' || to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') || '-' || lpad(id::text, 6, '0') WHERE txn_no IS NULL;

-- History categories: printing a report for an authority is recorded too.
ALTER TABLE activity_log DROP CONSTRAINT IF EXISTS activity_log_category_check;
ALTER TABLE activity_log ADD CONSTRAINT activity_log_category_check CHECK (category IN (
  'orders', 'products', 'money', 'deliveries', 'returns', 'team', 'settings', 'account',
  'areas', 'wholesale', 'walk_in', 'service', 'chat', 'fleet', 'sync', 'reports'));

-- Everything the one-page report shows, collected from the records in one call.
-- ID numbers are never included in full (last 4 only); file ids point to the pictures.
CREATE OR REPLACE FUNCTION transaction_snapshot(p_order_id BIGINT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'transaction', jsonb_build_object('txn_no', o.txn_no, 'order_id', o.id, 'order_type', o.order_type,
        'is_wholesale', o.is_wholesale, 'status', o.status, 'placed_at', o.created_at, 'currency', m.currency,
        'timezone', m.timezone, 'payment_method', o.payment_method, 'subtotal', o.subtotal_cents, 'delivery_fee', o.delivery_fee_cents,
        'total', o.total_cents, 'customer_note', o.customer_note),
    'merchant', jsonb_build_object('id', m.id, 'name', m.name, 'handle', m.handle, 'owner_name', ma.full_name,
        'owner_phone', ma.phone, 'owner_id_last4', m.owner_id_last4,
        'license_number', m.license_number, 'license_expiry', m.license_expiry, 'registration_number', m.registration_number,
        'verification_status', m.verification_status, 'verified_at', m.verification_decided_at,
        'address', m.shop_address, 'latitude', m.shop_latitude, 'longitude', m.shop_longitude,
        'photos', jsonb_build_object('shop', m.shop_photo_file_id, 'owner_selfie', ma.selfie_file_id, 'owner_id_card', m.owner_id_file_id,
                                     'license', m.license_file_id, 'registration', m.registration_file_id)),
    'customer', jsonb_build_object('id', c.id, 'name', COALESCE(o.contact_name, c.full_name), 'phone', COALESCE(o.contact_phone, c.phone),
        'telegram_user_id', c.telegram_user_id, 'telegram_username', c.telegram_username, 'account_type', c.account_type,
        'business_name', c.business_name, 'customer_since', c.created_at,
        'address', o.address_text, 'latitude', o.latitude, 'longitude', o.longitude,
        'table', (SELECT label FROM dining_tables WHERE id = o.table_id)),
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('product_id', i.product_id, 'name', i.product_name, 'sku', p.sku, 'barcode', p.gtin,
        'quantity', COALESCE(i.unit_qty, i.quantity), 'unit', COALESCE((SELECT u.label FROM product_units u WHERE u.id = i.unit_id), 'pc'),
        'stock_quantity', i.quantity, 'unit_price', i.unit_price_cents, 'amount', i.amount_cents, 'price_kind', i.price_kind,
        'warranty_days', i.warranty_days, 'photo', p.image_file_id) ORDER BY i.id)
        FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = o.id), '[]'::jsonb),
    'delivery', (SELECT jsonb_build_object('delivery_id', d.id, 'tracking_code', d.tracking_code, 'status', d.status,
        'rider_name', ra.full_name, 'rider_phone', ra.phone, 'rider_id_last4', dp.id_number_last4,
        'rider_verified_at', dp.verification_decided_at, 'company', dc.name, 'company_registration', dc.registration_number,
        'picked_up_at', d.picked_up_at, 'pickup_latitude', d.pickup_latitude, 'pickup_longitude', d.pickup_longitude,
        'delivered_at', d.delivered_at, 'delivered_latitude', d.delivered_latitude, 'delivered_longitude', d.delivered_longitude,
        'delivered_m_from_address', gps_distance_m(d.delivered_latitude, d.delivered_longitude, o.latitude, o.longitude),
        'route_km', d.route_km, 'cod_amount', d.cod_amount_cents, 'cod_collected', d.cod_collected_cents, 'cod_method', d.cod_method,
        'handback', (SELECT jsonb_build_object('status', h.status, 'cash_received', h.cash_received_cents, 'confirmed_at', h.confirmed_at,
                       'confirmed_by', (SELECT full_name FROM accounts WHERE id = h.confirmed_by_account_id))
                     FROM handbacks h WHERE h.id = d.handback_id),
        'photos', jsonb_build_object('rider_selfie', ra.selfie_file_id, 'rider_id_card', dp.id_front_file_id,
                     'pickup', d.pickup_photo_file_id, 'proof_of_delivery', d.proof_photo_file_id, 'cash', d.cod_proof_file_id))
      FROM deliveries d
      LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
      LEFT JOIN accounts ra ON ra.id = dp.account_id
      LEFT JOIN delivery_companies dc ON dc.id = dp.company_id
     WHERE d.order_id = o.id),
    'timeline', COALESCE((SELECT jsonb_agg(e ORDER BY e->>'at') FROM (
        SELECT jsonb_build_object('at', a.created_at, 'what', a.summary, 'who', a.actor_name, 'source', 'activity') AS e
          FROM activity_log a WHERE a.entity_type = 'order' AND a.entity_id = o.id
        UNION ALL
        SELECT jsonb_build_object('at', de.created_at, 'what', de.type, 'who', COALESCE(ea.full_name, de.actor), 'source', 'delivery',
                                  'details', de.details)
          FROM delivery_events de JOIN deliveries d2 ON d2.id = de.delivery_id LEFT JOIN accounts ea ON ea.id = de.actor_account_id
         WHERE d2.order_id = o.id) t), '[]'::jsonb),
    -- Every chat about this transaction (shop ↔ customer, customer ↔ rider, rider ↔ shop), complete, oldest first.
    'chats', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'thread_id', th.id, 'kind', th.kind, 'started_at', th.created_at,
        'reports', (SELECT count(*) FROM chat_reports cr WHERE cr.thread_id = th.id),
        'messages', COALESCE((SELECT jsonb_agg(jsonb_build_object(
            'at', cm.created_at, 'sender_type', cm.sender_type,
            'sender', CASE WHEN cm.sender_type = 'system' THEN 'App' ELSE COALESCE(sa.full_name, sc.full_name, '(deleted profile)') END,
            'kind', cm.kind, 'body', cm.body, 'file_id', cm.file_id, 'latitude', cm.latitude, 'longitude', cm.longitude,
            'reported', EXISTS (SELECT 1 FROM chat_reports cr WHERE cr.thread_id = th.id AND cm.id = ANY (cr.message_ids)))
            ORDER BY cm.created_at, cm.id)
          FROM chat_messages cm LEFT JOIN accounts sa ON sa.id = cm.sender_account_id LEFT JOIN customers sc ON sc.id = cm.sender_customer_id
         WHERE cm.thread_id = th.id), '[]'::jsonb)) ORDER BY th.id)
      FROM chat_threads th
     WHERE th.order_id = o.id OR th.delivery_id IN (SELECT id FROM deliveries WHERE order_id = o.id)), '[]'::jsonb),
    'related', jsonb_build_object(
        'returns', (SELECT count(*) FROM returns WHERE order_id = o.id),
        'service_requests', (SELECT count(*) FROM service_requests WHERE order_id = o.id),
        'chat_reports', (SELECT count(*) FROM chat_reports r JOIN chat_threads t ON t.id = r.thread_id
                          WHERE t.order_id = o.id OR t.delivery_id IN (SELECT id FROM deliveries WHERE order_id = o.id)))
  )
  FROM orders o
  JOIN merchants m ON m.id = o.merchant_id
  JOIN accounts ma ON ma.id = m.account_id
  LEFT JOIN customers c ON c.id = o.customer_id
  WHERE o.id = p_order_id
$$;

-- Every report printed for an authority. The data is frozen at print time and can never be changed;
-- the QR on the paper holds a code that opens a check page (genuine? revoked?).
CREATE TABLE IF NOT EXISTS authority_reports (
  id                 BIGSERIAL PRIMARY KEY,
  report_no          TEXT NOT NULL UNIQUE,                       -- RPT-2026-0317
  order_id           BIGINT NOT NULL REFERENCES orders(id),
  txn_no             TEXT NOT NULL,
  authority_name     TEXT NOT NULL CHECK (char_length(authority_name) BETWEEN 2 AND 200),   -- who asked
  case_reference     TEXT NOT NULL CHECK (char_length(case_reference) BETWEEN 1 AND 100),
  request_note       TEXT CHECK (char_length(request_note) <= 1000),
  prepared_by        TEXT NOT NULL CHECK (char_length(prepared_by) BETWEEN 2 AND 120),       -- admin who printed it
  snapshot           JSONB NOT NULL,                             -- exactly what was printed
  fingerprint_sha256 TEXT NOT NULL CHECK (fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  verify_code        TEXT NOT NULL UNIQUE CHECK (verify_code ~ '^[A-Za-z0-9_-]{16,40}$'), -- printed in the QR; only says genuine / revoked
  pdf_file_id        BIGINT REFERENCES files(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at         TIMESTAMPTZ,                                -- e.g. printed for the wrong case
  revoke_reason      TEXT CHECK (char_length(revoke_reason) <= 500),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS authority_reports_order ON authority_reports (order_id, created_at DESC);
CREATE SEQUENCE IF NOT EXISTS authority_report_seq;          -- RPT-<year>-<number>

CREATE OR REPLACE FUNCTION authority_reports_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'printed reports cannot be deleted (revoke instead)'; END IF;
  IF NEW.snapshot IS DISTINCT FROM OLD.snapshot OR NEW.fingerprint_sha256 IS DISTINCT FROM OLD.fingerprint_sha256
     OR NEW.report_no IS DISTINCT FROM OLD.report_no OR NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.txn_no IS DISTINCT FROM OLD.txn_no
     OR NEW.authority_name IS DISTINCT FROM OLD.authority_name OR NEW.case_reference IS DISTINCT FROM OLD.case_reference
     OR NEW.prepared_by IS DISTINCT FROM OLD.prepared_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.verify_code IS DISTINCT FROM OLD.verify_code
     OR (OLD.revoked_at IS NOT NULL AND (NEW.revoked_at IS DISTINCT FROM OLD.revoked_at OR NEW.revoke_reason IS DISTINCT FROM OLD.revoke_reason)) THEN
    RAISE EXCEPTION 'a printed report cannot be changed (only revoked once, or its PDF attached)';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS authority_reports_no_change ON authority_reports;
CREATE TRIGGER authority_reports_no_change BEFORE UPDATE OR DELETE ON authority_reports
  FOR EACH ROW EXECUTE FUNCTION authority_reports_frozen();
-- The report's transaction number must match its order.
CREATE OR REPLACE FUNCTION authority_reports_txn_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM orders WHERE id = NEW.order_id AND txn_no = NEW.txn_no) THEN
    RAISE EXCEPTION 'transaction number does not match the order';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS authority_reports_txn ON authority_reports;
CREATE TRIGGER authority_reports_txn BEFORE INSERT ON authority_reports FOR EACH ROW EXECUTE FUNCTION authority_reports_txn_matches();

-- ═════════════════════════════════════════════════════════════════════════════
-- v6 · Master Dashboard sales: volume, transactions and amount — whole app and each merchant.
-- One row per finished sale, from app orders and walk-in sales together.
-- Cancelled and returned orders are left out; refunds are reported separately.
-- ═════════════════════════════════════════════════════════════════════════════
DROP VIEW IF EXISTS sales_transactions;              -- volume became a decimal (kg); recreate
CREATE VIEW sales_transactions AS
  SELECT o.merchant_id, 'app'::text AS channel, o.order_type, o.is_wholesale, o.id AS ref_id, o.txn_no, o.created_at AS sold_at,
         o.subtotal_cents AS amount_cents, o.delivery_fee_cents AS fee_cents, o.payment_method,
         COALESCE((SELECT SUM(COALESCE(unit_qty, quantity)) FROM order_items i WHERE i.order_id = o.id), 0)::numeric AS units
    FROM orders o
   WHERE o.status NOT IN ('cancelled', 'returned')
  UNION ALL
  SELECT s.merchant_id, 'walk_in', 'walk_in', FALSE, s.id, 'W-' || lpad(s.sale_no::text, 3, '0'), s.sold_at,
         s.total_cents, 0, s.payment_method,
         COALESCE((SELECT SUM(COALESCE(unit_qty, quantity)) FROM offline_sale_items i WHERE i.sale_id = s.id), 0)::numeric
    FROM offline_sales s;
CREATE INDEX IF NOT EXISTS orders_created ON orders (created_at);
CREATE INDEX IF NOT EXISTS offline_sales_time ON offline_sales (sold_at);

-- ═════════════════════════════════════════════════════════════════════════════
-- v7 · Inventory control: every stock change is written down by the database
-- (who, why, before → after). Used for adjustments, stock at any past date and turnover.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS stock_movements (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id) ON DELETE CASCADE,
  product_id  BIGINT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  change      INTEGER NOT NULL CHECK (change <> 0),
  stock_after INTEGER NOT NULL CHECK (stock_after >= 0),
  reason      TEXT NOT NULL CHECK (reason IN ('initial', 'order', 'table_order', 'walk_in_sale', 'cancelled', 'returned',
                                               'received', 'count', 'damaged', 'other')),
  note        TEXT CHECK (char_length(note) <= 300),
  account_id  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,         -- who made it (NULL = customer order / system)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS stock_movements_product ON stock_movements (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS stock_movements_shop ON stock_movements (merchant_id, created_at DESC);

-- The app says why the stock changes with:  SELECT set_config('app.stock_reason', 'received', true)
-- (and optionally app.stock_note / app.account_id). Without it the change is still recorded, as 'other'.
CREATE OR REPLACE FUNCTION record_stock_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r TEXT := NULLIF(current_setting('app.stock_reason', true), '');
        acc TEXT := NULLIF(current_setting('app.account_id', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stock = 0 THEN RETURN NULL; END IF;
    INSERT INTO stock_movements (merchant_id, product_id, change, stock_after, reason, account_id)
    VALUES (NEW.merchant_id, NEW.id, NEW.stock, NEW.stock, 'initial', acc::bigint);
  ELSIF NEW.stock IS DISTINCT FROM OLD.stock THEN
    INSERT INTO stock_movements (merchant_id, product_id, change, stock_after, reason, note, account_id)
    VALUES (NEW.merchant_id, NEW.id, NEW.stock - OLD.stock, NEW.stock, COALESCE(r, 'other'),
            NULLIF(current_setting('app.stock_note', true), ''), acc::bigint);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS products_stock_movement ON products;
CREATE TRIGGER products_stock_movement AFTER INSERT OR UPDATE OF stock ON products
  FOR EACH ROW EXECUTE FUNCTION record_stock_movement();

-- History can't be edited.
CREATE OR REPLACE FUNCTION stock_movements_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM products WHERE id = OLD.product_id) THEN RETURN OLD; END IF;  -- product deleted
  RAISE EXCEPTION 'stock history cannot be changed';
END $$;
DROP TRIGGER IF EXISTS stock_movements_no_change ON stock_movements;
CREATE TRIGGER stock_movements_no_change BEFORE UPDATE OR DELETE ON stock_movements
  FOR EACH ROW EXECUTE FUNCTION stock_movements_append_only();

-- Inventory per product for a period: sold (app + walk-in), stock at start and now, average stock, turnover, days left, rank.
-- Stock at the start = stock now − all changes since the start (from stock_movements).
CREATE OR REPLACE FUNCTION inventory_report(p_merchant BIGINT, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS TABLE (product_id BIGINT, name TEXT, sku TEXT, price_cents INTEGER, stock_now INTEGER, reorder_level INTEGER,
               stock_start INTEGER, stock_end INTEGER, average_stock NUMERIC, units_sold INTEGER, amount_cents BIGINT,
               turnover NUMERIC, days_of_stock NUMERIC, stock_value_cents BIGINT, rank_units INTEGER, rank_amount INTEGER)
LANGUAGE sql STABLE AS $$
  WITH sold AS (
    SELECT i.product_id, SUM(i.quantity)::int AS units, SUM(i.amount_cents)::bigint AS amount
      FROM order_items i JOIN orders o ON o.id = i.order_id
     WHERE o.merchant_id = p_merchant AND o.status NOT IN ('cancelled', 'returned') AND o.created_at >= p_from AND o.created_at < p_to
     GROUP BY i.product_id
    UNION ALL
    SELECT i.product_id, SUM(i.quantity)::int, SUM(i.amount_cents)::bigint
      FROM offline_sale_items i JOIN offline_sales s ON s.id = i.sale_id
     WHERE s.merchant_id = p_merchant AND s.sold_at >= p_from AND s.sold_at < p_to
     GROUP BY i.product_id),
  s AS (SELECT product_id, SUM(units)::int AS units, SUM(amount)::bigint AS amount FROM sold GROUP BY product_id),
  mv AS (
    SELECT product_id,
           COALESCE(SUM(change) FILTER (WHERE created_at >= p_from), 0)::int AS since_from,
           COALESCE(SUM(change) FILTER (WHERE created_at >= p_to), 0)::int AS since_to
      FROM stock_movements WHERE merchant_id = p_merchant GROUP BY product_id),
  base AS (
    SELECT p.id, p.name, p.sku, p.price_cents, p.stock, p.low_stock_threshold,
           GREATEST(p.stock - COALESCE(mv.since_from, 0), 0) AS st_start,
           GREATEST(p.stock - COALESCE(mv.since_to, 0), 0) AS st_end,
           COALESCE(s.units, 0) AS units, COALESCE(s.amount, 0) AS amount
      FROM products p LEFT JOIN mv ON mv.product_id = p.id LEFT JOIN s ON s.product_id = p.id
     WHERE p.merchant_id = p_merchant AND (p.active OR s.units > 0))
  SELECT id, name, sku, price_cents, stock, low_stock_threshold, st_start, st_end,
         round((st_start + st_end) / 2.0, 1),
         units, amount,
         CASE WHEN (st_start + st_end) = 0 THEN NULL ELSE round(units / ((st_start + st_end) / 2.0), 2) END,
         CASE WHEN units = 0 THEN NULL
              ELSE round(stock / (units / GREATEST(EXTRACT(EPOCH FROM (p_to - p_from)) / 86400, 1)), 1) END,
         (stock::bigint * price_cents),
         (RANK() OVER (ORDER BY units DESC))::int,
         (RANK() OVER (ORDER BY amount DESC))::int
    FROM base
   ORDER BY units DESC, amount DESC, name
$$;

-- ═════════════════════════════════════════════════════════════════════════════
-- v8 · How each sale was paid: cash, bank / transfer, credit (pay later) or not paid yet.
-- ═════════════════════════════════════════════════════════════════════════════
-- Credit = the buyer pays later. We only record what is owed; the money goes straight to the merchant.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
ALTER TABLE orders ADD CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('cod', 'prepaid', 'pay_at_counter', 'credit'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS credit_due_date DATE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS credit_settled_at TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS credit_settled_method TEXT CHECK (credit_settled_method IN ('cash', 'bank'));
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_credit_fields;
ALTER TABLE orders ADD CONSTRAINT orders_credit_fields CHECK (
  (payment_method = 'credit' AND credit_due_date IS NOT NULL) OR (payment_method <> 'credit' AND credit_due_date IS NULL AND credit_settled_at IS NULL));
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_credit_settled_pair;
ALTER TABLE orders ADD CONSTRAINT orders_credit_settled_pair CHECK ((credit_settled_at IS NULL) = (credit_settled_method IS NULL));

ALTER TABLE offline_sales DROP CONSTRAINT IF EXISTS offline_sales_payment_method_check;
ALTER TABLE offline_sales ADD CONSTRAINT offline_sales_payment_method_check
  CHECK (payment_method IN ('cash', 'kpay', 'wavepay', 'bank_transfer', 'credit', 'other'));
ALTER TABLE offline_sales ADD COLUMN IF NOT EXISTS credit_due_date DATE;
ALTER TABLE offline_sales ADD COLUMN IF NOT EXISTS credit_settled_at TIMESTAMPTZ;
ALTER TABLE offline_sales ADD COLUMN IF NOT EXISTS credit_settled_method TEXT CHECK (credit_settled_method IN ('cash', 'bank'));
ALTER TABLE offline_sales DROP CONSTRAINT IF EXISTS offline_sales_credit_fields;
ALTER TABLE offline_sales ADD CONSTRAINT offline_sales_credit_fields CHECK (
  (payment_method = 'credit' AND credit_due_date IS NOT NULL AND customer_label IS NOT NULL)    -- credit needs to know who owes
  OR (payment_method <> 'credit' AND credit_due_date IS NULL AND credit_settled_at IS NULL));
ALTER TABLE offline_sales DROP CONSTRAINT IF EXISTS offline_sales_credit_settled_pair;
ALTER TABLE offline_sales ADD CONSTRAINT offline_sales_credit_settled_pair CHECK ((credit_settled_at IS NULL) = (credit_settled_method IS NULL));

-- A dine-in bill records how it was paid at the counter.
ALTER TABLE dining_sessions ADD COLUMN IF NOT EXISTS paid_method TEXT CHECK (paid_method IN ('cash', 'bank', 'credit'));

-- Every product line sold, with how it was paid:
--   cash   = cash on delivery collected in cash, walk-in cash, dine-in paid in cash
--   bank   = paid online, KPay / WavePay / bank transfer, cash-on-delivery paid by transfer or wallet
--   credit = buyer pays later (credit_open = not settled yet)
--   unpaid = cash on delivery not collected yet, or a dine-in bill still open
--   other  = walk-in sale marked "other"
CREATE OR REPLACE VIEW product_sales_lines AS
  SELECT o.merchant_id, i.product_id, i.product_name, o.created_at AS sold_at, i.quantity, i.amount_cents,
         CASE o.payment_method
           WHEN 'credit' THEN 'credit'
           WHEN 'prepaid' THEN 'bank'
           WHEN 'cod' THEN CASE d.cod_method WHEN 'cash' THEN 'cash' WHEN 'transfer' THEN 'bank' WHEN 'wallet' THEN 'bank' ELSE 'unpaid' END
           ELSE COALESCE(ds.paid_method, o.counter_paid_method, 'unpaid') END AS pay_type,
         (o.payment_method = 'credit' AND o.credit_settled_at IS NULL) AS credit_open,
         'app'::text AS channel, o.id AS ref_id
    FROM order_items i JOIN orders o ON o.id = i.order_id
    LEFT JOIN deliveries d ON d.order_id = o.id
    LEFT JOIN dining_sessions ds ON ds.id = o.dining_session_id
   WHERE o.status NOT IN ('cancelled', 'returned')
  UNION ALL
  SELECT s.merchant_id, i.product_id, i.product_name, s.sold_at, i.quantity, i.amount_cents,
         CASE s.payment_method WHEN 'cash' THEN 'cash' WHEN 'credit' THEN 'credit' WHEN 'other' THEN 'other' ELSE 'bank' END,
         (s.payment_method = 'credit' AND s.credit_settled_at IS NULL), 'walk_in', s.id
    FROM offline_sale_items i JOIN offline_sales s ON s.id = i.sale_id;

-- Sales amount of each product split by payment type, for a period.
CREATE OR REPLACE FUNCTION product_sales_by_payment(p_merchant BIGINT, p_from TIMESTAMPTZ, p_to TIMESTAMPTZ)
RETURNS TABLE (product_id BIGINT, amount_cents BIGINT, cash_cents BIGINT, bank_cents BIGINT, credit_cents BIGINT,
               credit_open_cents BIGINT, unpaid_cents BIGINT, other_cents BIGINT)
LANGUAGE sql STABLE AS $$
  SELECT product_id, SUM(amount_cents)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'cash'), 0)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'bank'), 0)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'credit'), 0)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'credit' AND credit_open), 0)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'unpaid'), 0)::bigint,
         COALESCE(SUM(amount_cents) FILTER (WHERE pay_type = 'other'), 0)::bigint
    FROM product_sales_lines
   WHERE merchant_id = p_merchant AND sold_at >= p_from AND sold_at < p_to
   GROUP BY product_id
$$;

-- Money still owed on credit, per buyer (orders and walk-in sales).
CREATE OR REPLACE VIEW credit_outstanding AS
  SELECT o.merchant_id, 'order'::text AS source, o.id AS ref_id, o.txn_no AS ref_no,
         COALESCE(c.business_name, o.contact_name, c.full_name) AS buyer, o.total_cents AS amount_cents,
         o.created_at AS sold_at, o.credit_due_date AS due_date, (o.credit_due_date < current_date) AS overdue
    FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
   WHERE o.payment_method = 'credit' AND o.credit_settled_at IS NULL AND o.status NOT IN ('cancelled', 'returned')
  UNION ALL
  SELECT s.merchant_id, 'walk_in', s.id, 'W-' || lpad(s.sale_no::text, 3, '0'), s.customer_label, s.total_cents,
         s.sold_at, s.credit_due_date, (s.credit_due_date < current_date)
    FROM offline_sales s
   WHERE s.payment_method = 'credit' AND s.credit_settled_at IS NULL;

-- ═════════════════════════════════════════════════════════════════════════════
-- v10 · Takeaway for cafés & restaurants: order ahead, pickup time, pickup code (A31) per shop per day.
-- ═════════════════════════════════════════════════════════════════════════════
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS takeaway_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS prep_minutes INTEGER NOT NULL DEFAULT 15 CHECK (prep_minutes BETWEEN 1 AND 240);

-- The database gives each takeaway its pickup day (shop time zone) and the next free code that day: A01, A02 … A99, B01 …
CREATE OR REPLACE FUNCTION takeaway_pickup_code() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE tz TEXT; n INTEGER;
BEGIN
  IF NEW.order_type <> 'takeaway' THEN RETURN NEW; END IF;
  IF NEW.pickup_at IS NULL THEN RAISE EXCEPTION 'takeaway orders need a pickup time'; END IF;
  SELECT timezone INTO tz FROM merchants WHERE id = NEW.merchant_id;
  NEW.pickup_day := (NEW.pickup_at AT TIME ZONE tz)::date;
  IF NEW.pickup_code IS NULL THEN
    PERFORM pg_advisory_xact_lock(NEW.merchant_id);                 -- two orders at the same moment get different codes
    SELECT COUNT(*) INTO n FROM orders WHERE merchant_id = NEW.merchant_id AND pickup_day = NEW.pickup_day AND pickup_code IS NOT NULL;
    NEW.pickup_code := chr(65 + (n / 99) % 26) || lpad(((n % 99) + 1)::text, 2, '0');
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_takeaway_code ON orders;
CREATE TRIGGER orders_takeaway_code BEFORE INSERT ON orders FOR EACH ROW EXECUTE FUNCTION takeaway_pickup_code();
CREATE INDEX IF NOT EXISTS orders_takeaway_queue ON orders (merchant_id, pickup_day, status) WHERE order_type = 'takeaway';

-- ═════════════════════════════════════════════════════════════════════════════
-- v11 · Transaction history timeline: every sale (delivery, takeaway, dine-in, walk-in, wholesale)
-- with its steps in order and its stage — ongoing (waiting for the shop), processing, done.
-- The steps are written by the database itself when a status changes, so the app can't skip or forge one.
-- Who did a step: the app sets  set_config('app.account_id', <id>, true)  in the same transaction.
-- ═════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS transaction_steps (
  id          BIGSERIAL PRIMARY KEY,
  merchant_id BIGINT NOT NULL REFERENCES merchants(id),
  source      TEXT NOT NULL CHECK (source IN ('order', 'walk_in')),
  ref_id      BIGINT NOT NULL,                                     -- orders.id or offline_sales.id
  step        TEXT NOT NULL CHECK (step IN ('placed', 'confirmed', 'preparing', 'ready', 'served', 'out_for_delivery',
                'delivered', 'delivery_failed', 'picked_up', 'paid',
                'credit_paid', 'cancelled', 'returned', 'sold')),
  actor       TEXT NOT NULL CHECK (actor IN ('customer', 'shop', 'delivery', 'system')),
  account_id  BIGINT REFERENCES accounts(id) ON DELETE SET NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS transaction_steps_ref ON transaction_steps (source, ref_id, at, id);
CREATE INDEX IF NOT EXISTS transaction_steps_merchant ON transaction_steps (merchant_id, at DESC);

-- History can't be rewritten.
CREATE OR REPLACE FUNCTION transaction_steps_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'transaction history is append-only'; END $$;
DROP TRIGGER IF EXISTS transaction_steps_no_change ON transaction_steps;
CREATE TRIGGER transaction_steps_no_change BEFORE UPDATE OR DELETE ON transaction_steps
  FOR EACH ROW EXECUTE FUNCTION transaction_steps_append_only();

CREATE OR REPLACE FUNCTION txn_actor_account() RETURNS BIGINT LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.account_id', true), '')::bigint $$;

CREATE OR REPLACE FUNCTION txn_step(m BIGINT, src TEXT, ref BIGINT, st TEXT, who TEXT, acc BIGINT, det JSONB DEFAULT '{}'::jsonb)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO transaction_steps (merchant_id, source, ref_id, step, actor, account_id, details) VALUES (m, src, ref, st, who, acc, det) $$;

-- Orders: placed, every status change, credit paid.
CREATE OR REPLACE FUNCTION orders_txn_steps() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE acc BIGINT := txn_actor_account();
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.status IN ('out_for_delivery', 'delivered') AND acc IS NULL THEN   -- the rider carrying it
    SELECT dp.account_id INTO acc FROM deliveries d JOIN delivery_partners dp ON dp.id = d.delivery_partner_id WHERE d.order_id = NEW.id;
  END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM txn_step(NEW.merchant_id, 'order', NEW.id, 'placed', CASE WHEN NEW.customer_id IS NOT NULL OR acc IS NULL THEN 'customer' ELSE 'shop' END,
                     acc, jsonb_build_object('payment', NEW.payment_method, 'total_cents', NEW.total_cents));
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status <> 'placed' THEN
    PERFORM txn_step(NEW.merchant_id, 'order', NEW.id, NEW.status,
      CASE WHEN NEW.status IN ('out_for_delivery', 'delivered') THEN 'delivery' WHEN acc IS NULL THEN 'system' ELSE 'shop' END,
      acc, CASE WHEN NEW.status = 'picked_up' THEN jsonb_build_object('paid_method', NEW.counter_paid_method) ELSE '{}'::jsonb END);
  END IF;
  IF NEW.credit_settled_at IS NOT NULL AND OLD.credit_settled_at IS NULL THEN
    PERFORM txn_step(NEW.merchant_id, 'order', NEW.id, 'credit_paid', 'shop', acc, jsonb_build_object('method', NEW.credit_settled_method));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS orders_txn_steps ON orders;
CREATE TRIGGER orders_txn_steps AFTER INSERT OR UPDATE OF status, credit_settled_at ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_txn_steps();

-- Parcels: a failed delivery attempt goes on the order's timeline (picked up / delivered / returned are order statuses).
CREATE OR REPLACE FUNCTION deliveries_txn_steps() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rider BIGINT;
BEGIN
  IF NEW.order_id IS NULL OR NEW.status <> 'failed' OR OLD.status = 'failed' THEN RETURN NEW; END IF;
  SELECT account_id INTO rider FROM delivery_partners WHERE id = NEW.delivery_partner_id;
  PERFORM txn_step(NEW.merchant_id, 'order', NEW.order_id, 'delivery_failed', 'delivery', COALESCE(txn_actor_account(), rider),
                   jsonb_build_object('reason', NEW.failure_reason));
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS deliveries_txn_steps ON deliveries;
CREATE TRIGGER deliveries_txn_steps AFTER UPDATE OF status ON deliveries FOR EACH ROW EXECUTE FUNCTION deliveries_txn_steps();

-- Dine-in: "Paid · table free" finishes every round on that bill.
CREATE OR REPLACE FUNCTION dining_sessions_txn_steps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.closed_at IS NOT NULL AND OLD.closed_at IS NULL THEN
    INSERT INTO transaction_steps (merchant_id, source, ref_id, step, actor, account_id, details)
    SELECT o.merchant_id, 'order', o.id, 'paid', 'shop', COALESCE(txn_actor_account(), NEW.closed_by), jsonb_build_object('paid_method', NEW.paid_method)
      FROM orders o WHERE o.dining_session_id = NEW.id AND o.status <> 'cancelled';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS dining_sessions_txn_steps ON dining_sessions;
CREATE TRIGGER dining_sessions_txn_steps AFTER UPDATE OF closed_at ON dining_sessions FOR EACH ROW EXECUTE FUNCTION dining_sessions_txn_steps();

-- Walk-in sales: sold; credit paid later.
CREATE OR REPLACE FUNCTION offline_sales_txn_steps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO transaction_steps (merchant_id, source, ref_id, step, actor, account_id, details, at)
    VALUES (NEW.merchant_id, 'walk_in', NEW.id, 'sold', 'shop', NEW.recorded_by,
            jsonb_build_object('payment', NEW.payment_method, 'channel', NEW.channel), NEW.sold_at);   -- sold offline: the real time
  ELSIF NEW.credit_settled_at IS NOT NULL AND OLD.credit_settled_at IS NULL THEN
    PERFORM txn_step(NEW.merchant_id, 'walk_in', NEW.id, 'credit_paid', 'shop', txn_actor_account(), jsonb_build_object('method', NEW.credit_settled_method));
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS offline_sales_txn_steps ON offline_sales;
CREATE TRIGGER offline_sales_txn_steps AFTER INSERT OR UPDATE OF credit_settled_at ON offline_sales
  FOR EACH ROW EXECUTE FUNCTION offline_sales_txn_steps();

-- Sales made before this version get a starting history from the times already stored (runs once per sale).
INSERT INTO transaction_steps (merchant_id, source, ref_id, step, actor, details, at)
SELECT o.merchant_id, 'order', o.id, x.step, x.actor, '{"from":"backfill"}'::jsonb, x.at
  FROM orders o
  CROSS JOIN LATERAL (VALUES ('placed', 'customer', o.created_at),
                             (CASE WHEN o.status = 'placed' THEN NULL ELSE o.status END, 'system', COALESCE(o.picked_up_at, o.updated_at))) x(step, actor, at)
 WHERE x.step IS NOT NULL AND NOT EXISTS (SELECT 1 FROM transaction_steps t WHERE t.source = 'order' AND t.ref_id = o.id);
INSERT INTO transaction_steps (merchant_id, source, ref_id, step, actor, account_id, details, at)
SELECT s.merchant_id, 'walk_in', s.id, 'sold', 'shop', s.recorded_by, '{"from":"backfill"}'::jsonb, s.sold_at
  FROM offline_sales s WHERE NOT EXISTS (SELECT 1 FROM transaction_steps t WHERE t.source = 'walk_in' AND t.ref_id = s.id);

-- One row per sale with its stage. Done = finished (delivered, picked up, paid, sold) and nothing owed, or cancelled / returned.
CREATE OR REPLACE VIEW transaction_feed AS
  SELECT o.merchant_id, 'order'::text AS source, o.id AS ref_id,
         COALESCE(o.txn_no, '#' || o.id) AS ref,
         CASE WHEN o.is_wholesale THEN 'wholesale' ELSE o.order_type END AS type,
         o.order_type, o.is_wholesale, o.status,
         COALESCE(o.contact_name, dt.label) AS who,
         o.pickup_code, dt.label AS table_label,
         o.total_cents, o.payment_method,
         COALESCE(ds.paid_method, o.counter_paid_method, o.credit_settled_method) AS paid_method,
         o.credit_due_date, o.created_at AS started_at,
         CASE
           WHEN o.status IN ('cancelled', 'returned') THEN 'done'
           WHEN (o.status IN ('delivered', 'picked_up') OR (o.order_type = 'dine_in' AND ds.closed_at IS NOT NULL))
                AND NOT (o.payment_method = 'credit' AND o.credit_settled_at IS NULL) THEN 'done'
           WHEN o.status = 'placed' THEN 'ongoing'
           ELSE 'processing' END AS stage,
         CASE WHEN o.status IN ('cancelled', 'returned') THEN o.status
              WHEN o.status IN ('delivered', 'picked_up') OR ds.closed_at IS NOT NULL THEN 'completed' ELSE NULL END AS outcome
    FROM orders o
    LEFT JOIN dining_sessions ds ON ds.id = o.dining_session_id
    LEFT JOIN dining_tables dt ON dt.id = o.table_id
  UNION ALL
  SELECT s.merchant_id, 'walk_in', s.id, 'W-' || lpad(s.sale_no::text, 3, '0'), 'walk_in', 'walk_in', FALSE, 'sold',
         COALESCE(s.customer_label, 'In shop'), NULL, NULL, s.total_cents, s.payment_method, s.credit_settled_method,
         s.credit_due_date, s.sold_at,
         CASE WHEN s.payment_method = 'credit' AND s.credit_settled_at IS NULL THEN 'processing' ELSE 'done' END,
         CASE WHEN s.payment_method = 'credit' AND s.credit_settled_at IS NULL THEN NULL ELSE 'completed' END
    FROM offline_sales s;

-- ═════════════════════════════════════════════════════════════════════════════
-- v12 · Two base languages: English (en) and Burmese (my, Myanmar Unicode).
-- Each person's choice is saved; NULL means "not chosen yet" (customers then follow Telegram's language).
-- Every bot message is stamped with the language to send it in.
-- ═════════════════════════════════════════════════════════════════════════════
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS language TEXT CHECK (language IN ('en', 'my'));
ALTER TABLE customers ADD COLUMN IF NOT EXISTS language TEXT CHECK (language IN ('en', 'my'));
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS lang TEXT NOT NULL DEFAULT 'en' CHECK (lang IN ('en', 'my'));

CREATE OR REPLACE FUNCTION person_language(acc BIGINT, cust BIGINT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT language FROM accounts WHERE id = acc),
    (SELECT COALESCE(c.language, CASE WHEN lower(c.language_code) LIKE 'my%' THEN 'my' END) FROM customers c WHERE c.id = cust),
    'en') $$;

CREATE OR REPLACE FUNCTION notifications_lang() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.lang := person_language(NEW.account_id, NEW.customer_id);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS notifications_lang ON notifications;
CREATE TRIGGER notifications_lang BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION notifications_lang();

-- ═════════════════════════════════════════════════════════════════════════════
-- Telegram bot: delivering the notifications outbox, and linking merchant /
-- delivery accounts to their Telegram so they receive it.
-- ═════════════════════════════════════════════════════════════════════════════
-- Delivery bookkeeping for the bot worker (src/notifier.js). A row stays unsent
-- (sent_at IS NULL) when it could not be delivered; last_error says why.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS last_error TEXT;

-- One-time codes for t.me/<bot>?start=link_<code>. Only the hash is stored; a code
-- works once and for 15 minutes, and connects accounts.telegram_user_id.
CREATE TABLE IF NOT EXISTS telegram_link_codes (
  code_hash   TEXT PRIMARY KEY,
  account_id  BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS telegram_link_codes_account ON telegram_link_codes (account_id);
