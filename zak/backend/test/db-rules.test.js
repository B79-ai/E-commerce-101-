// Database-level controls: rules the database itself enforces, whatever the API does.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resetDb, TEST_DB } from './helpers.js';

let db;
const rejects = async (sql, params, pattern) => {
  await db.query('SAVEPOINT t');
  try {
    await db.query(sql, params);
    assert.fail(`expected the database to refuse: ${sql}`);
  } catch (err) {
    if (err.code === 'ERR_ASSERTION') throw err;
    if (pattern) assert.match(err.message, pattern);
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT t');
  }
};

before(async () => {
  await resetDb();
  db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  await db.query('BEGIN');
  await db.query(`
    INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
      (1, 'merchant', 'owner1', '+100000001', 'x', 'Owner One', 'active', now()),
      (2, 'merchant', 'owner2', '+100000002', 'x', 'Owner Two', 'active', now()),
      (3, 'staff',    'staff1', '+100000003', 'x', 'Su Su',     'active', now()),
      (4, 'delivery', 'rider1', '+100000004', 'x', 'Rider',     'active', now());
    INSERT INTO merchants (id, account_id, handle, name, pickup_code) VALUES (1, 1, 'shop1', 'Shop 1', 'pc1'), (2, 2, 'shop2', 'Shop 2', 'pc2');
    INSERT INTO merchant_roles (id, merchant_id, name, preset, access, created_by) VALUES
      (1, 1, 'Sales', 'sales', '{"orders":"edit","reports":"view"}', 1),
      (2, 2, 'Sales', 'sales', '{}', 2);
    INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by)
      VALUES (1, 3, 'Su Su', '+100000003', 1, 'active', 1);
    INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'SKU-1', 'Scarf', 3400, 5);
    INSERT INTO activity_log (merchant_id, actor_type, actor_account_id, actor_name, category, action, summary, changes)
      VALUES (1, 'staff', 3, 'Su Su (Sales)', 'products', 'product.price_changed', 'Changed price', '{"price_cents":{"from":3400,"to":3200}}');
  `);
});

after(async () => {
  await db.query('ROLLBACK');
  await db.end();
});

test('activity history cannot be edited or deleted', async () => {
  await rejects(`UPDATE activity_log SET summary = 'x'`, [], /append-only/);
  await rejects(`DELETE FROM activity_log`, [], /append-only/);
});

test('owner-only areas can never be put in a role', async () => {
  for (const area of ['payouts', 'team', 'roles', 'close_shop']) {
    await rejects(`INSERT INTO merchant_roles (merchant_id, name, access, created_by) VALUES (1, $1, $2, 1)`,
      ['Bad ' + area, JSON.stringify({ [area]: 'edit' })], /access_check/);
  }
});

test('only none / view / edit access levels are allowed', async () => {
  await rejects(`INSERT INTO merchant_roles (merchant_id, name, access, created_by) VALUES (1, 'X', '{"orders":"admin"}', 1)`, [], /access_check/);
  await rejects(`INSERT INTO merchant_roles (merchant_id, name, access, created_by) VALUES (1, 'Y', '{"orders":true}', 1)`, [], /access_check/);
  await rejects(`INSERT INTO merchant_roles (merchant_id, name, access, created_by) VALUES (1, 'Z', '["orders"]', 1)`, [], /access_check/);
  await rejects(`UPDATE merchant_staff SET access_override = '{"payouts":"view"}'`, [], /access_override_check/);
});

test('a sub-account can only get a role of its own shop', async () => {
  await rejects(`INSERT INTO merchant_staff (merchant_id, display_name, phone, role_id, invited_by) VALUES (1, 'X', '+100000009', 2, 1)`, [], /foreign key/);
});

test('a role that is in use cannot be deleted', async () => {
  await rejects(`DELETE FROM merchant_roles WHERE id = 1`, [], /foreign key/);
});

test('one sub-account login per person, one phone per shop', async () => {
  await rejects(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, invited_by) VALUES (1, 3, 'Dup', '+100000010', 1, 1)`, [], /duplicate/);
  await rejects(`INSERT INTO merchant_staff (merchant_id, display_name, phone, role_id, invited_by) VALUES (1, 'Dup', '+100000003', 1, 1)`, [], /duplicate/);
});

test('stock and money can never go negative', async () => {
  await rejects(`UPDATE products SET stock = -1 WHERE id = 1`, [], /check/);
  await rejects(`UPDATE products SET price_cents = -5 WHERE id = 1`, [], /check/);
  await rejects(`INSERT INTO merchant_roles (merchant_id, name, refund_limit_cents, created_by) VALUES (1, 'Neg', -1, 1)`, [], /check/);
});

test('usernames, phones and shop links are unique and well-formed', async () => {
  await rejects(`INSERT INTO accounts (role, username, phone, password_hash, full_name) VALUES ('merchant', 'owner1', '+199', 'x', 'D')`, [], /duplicate|check/);
  await rejects(`INSERT INTO accounts (role, username, phone, password_hash, full_name) VALUES ('merchant', 'Bad Name!', '+100000020', 'x', 'D')`, [], /check/);
  await rejects(`INSERT INTO accounts (role, username, phone, password_hash, full_name) VALUES ('merchant', 'okname', 'not-a-phone', 'x', 'D')`, [], /check/);
  await rejects(`INSERT INTO accounts (role, username, phone, password_hash, full_name) VALUES ('admin', 'okname2', '+100000021', 'x', 'D')`, [], /check/);
  await rejects(`INSERT INTO merchants (account_id, handle, name, pickup_code) VALUES (4, 'shop1', 'Dup', 'pc9')`, [], /duplicate/);
});

test('verification and account statuses only take known values', async () => {
  await rejects(`UPDATE merchants SET verification_status = 'maybe' WHERE id = 1`, [], /check/);
  await rejects(`UPDATE accounts SET status = 'deleted' WHERE id = 1`, [], /check/);
  await rejects(`UPDATE merchant_staff SET status = 'boss'`, [], /check/);
});

test('every uploaded file belongs to exactly one owner', async () => {
  await rejects(`INSERT INTO files (account_id, customer_id, kind, storage_key, mime_type, size_bytes, sha256) VALUES (NULL, NULL, 'delivery_proof', 'k1', 'image/jpeg', 10, 'x')`, [], /check/);
});

test('activity log only accepts known actor types and categories', async () => {
  await rejects(`INSERT INTO activity_log (merchant_id, actor_type, actor_name, category, action, summary) VALUES (1, 'hacker', 'x', 'orders', 'a', 's')`, [], /check/);
  await rejects(`INSERT INTO activity_log (merchant_id, actor_type, actor_name, category, action, summary) VALUES (1, 'owner', 'x', 'secrets', 'a', 's')`, [], /check/);
});
