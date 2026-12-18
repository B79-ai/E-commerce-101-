// Café & restaurant rules: table QR codes, dine-in orders in rounds, one open bill per table, waiter / bill calls.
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
const dineIn = (session, table = 5, merchant = 1) => db.query(
  `INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, payment_method, subtotal_cents, delivery_fee_cents, total_cents, customer_note)
   VALUES ($1, 1, 'dine_in', $2, $3, 'pay_at_counter', 18000, 0, 18000, 'less sugar') RETURNING id`, [merchant, table, session]);
const state = async (table) => (await db.query('SELECT state, bill_cents::int AS bill, waiter_called FROM dining_table_status WHERE table_id = $1', [table])).rows[0];

before(async () => {
  await resetDb();
  db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  await db.query('BEGIN');
  await db.query(`
    INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES
      (1, 'merchant', 'cafe1', '+100000001', 'x', 'Café owner', 'active'),
      (2, 'merchant', 'shop2', '+100000002', 'x', 'Shop owner', 'active');
    INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, dine_in_enabled) VALUES
      (1, 1, 'greenleaf', 'Green Leaf Café', 'pc1', 'Café & restaurant', TRUE),
      (2, 2, 'goldenthread', 'Golden Thread', 'pc2', 'Fashion', FALSE);
    INSERT INTO customers (id, telegram_user_id, full_name) VALUES (1, 1001, 'Guest');
  `);
});
after(async () => { await db.query('ROLLBACK'); await db.end(); });

test('tables need dine-in turned on; labels and QR codes are unique', async () => {
  await rejects(`INSERT INTO dining_tables (merchant_id, label, qr_token_hash) VALUES (2, 'T1', 'h-x')`, [], /turn on dine-in/);
  await db.query(`INSERT INTO dining_tables (id, merchant_id, label, area, seats, qr_token_hash) VALUES
    (5, 1, 'T5', 'Window', 4, 'h5'), (7, 1, 'T7', 'Outdoor', 6, 'h7')`);
  await rejects(`UPDATE dining_tables SET qr_code = 'bad code!' WHERE id = 5`, [], /check/);
  await rejects(`INSERT INTO dining_tables (merchant_id, label, qr_token_hash) VALUES (1, 'T5', 'h-new')`, [], /duplicate/);
  await rejects(`INSERT INTO dining_tables (merchant_id, label, qr_token_hash) VALUES (1, 'T9', 'h5')`, [], /duplicate/);
});

test('"Make new code" replaces the QR; the old code no longer finds the table', async () => {
  await db.query(`UPDATE dining_tables SET qr_token_hash = 'h5-new', qr_rotated_at = now() WHERE id = 5`);
  const { rows } = await db.query(`SELECT id FROM dining_tables WHERE qr_token_hash = 'h5'`);
  assert.equal(rows.length, 0);
});

test('a dine-in order needs a table and an open bill; no address needed', async () => {
  await rejects(`INSERT INTO orders (merchant_id, order_type, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                 VALUES (1, 'dine_in', 'pay_at_counter', 1, 0, 1)`, [], /orders_type_fields/);
  await rejects(`INSERT INTO orders (merchant_id, order_type, payment_method, subtotal_cents, delivery_fee_cents, total_cents, contact_name)
                 VALUES (1, 'delivery', 'cod', 1, 0, 1, 'X')`, [], /orders_type_fields/);   // delivery still needs address etc.
  await db.query(`INSERT INTO dining_sessions (id, merchant_id, table_id) VALUES (1, 1, 5)`);
  await rejects(`INSERT INTO dining_sessions (merchant_id, table_id) VALUES (1, 5)`, [], /duplicate/);      // one open bill per table
  await dineIn(1);
  assert.deepEqual(await state(5), { state: 'new', bill: 18000, waiter_called: false });
  await rejects(`INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                 VALUES (1, 1, 'dine_in', 7, 1, 'pay_at_counter', 1, 0, 1)`, [], /foreign key/);           // session of another table
});

test('rounds add up on one bill; kitchen status shows on the live tables', async () => {
  await db.query(`UPDATE orders SET status = 'preparing' WHERE dining_session_id = 1`);
  await dineIn(1);
  assert.equal((await state(5)).state, 'new');                 // a new round waits for the café
  await db.query(`UPDATE orders SET status = 'served' WHERE dining_session_id = 1`);
  assert.deepEqual(await state(5), { state: 'served', bill: 36000, waiter_called: false });
});

test('call waiter / ask for the bill: one open call of each kind per table', async () => {
  await db.query(`INSERT INTO table_calls (merchant_id, table_id, session_id, kind) VALUES (1, 5, 1, 'waiter')`);
  await rejects(`INSERT INTO table_calls (merchant_id, table_id, session_id, kind) VALUES (1, 5, 1, 'waiter')`, [], /duplicate/);
  await rejects(`INSERT INTO table_calls (merchant_id, table_id, kind) VALUES (1, 7, 'bill')`, [], /check/);   // nothing ordered yet
  assert.equal((await state(5)).waiter_called, true);
  await db.query(`INSERT INTO table_calls (merchant_id, table_id, session_id, kind) VALUES (1, 5, 1, 'bill')`);
  assert.equal((await state(5)).state, 'bill');
});

test('paid bill frees the table; no more rounds on a paid bill', async () => {
  await rejects(`UPDATE dining_sessions SET closed_at = now() WHERE id = 1`, [], /check/);           // must record what was paid
  await db.query(`UPDATE dining_sessions SET closed_at = now(), paid_cents = 36000, closed_by = 1 WHERE id = 1`);
  assert.deepEqual(await state(5), { state: 'free', bill: 0, waiter_called: true });
  await rejects(`INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                 VALUES (1, 1, 'dine_in', 5, 1, 'pay_at_counter', 1, 0, 1)`, [], /already paid/);
  await db.query(`INSERT INTO dining_sessions (id, merchant_id, table_id) VALUES (2, 1, 5)`);         // next guests
});

test('a turned-off table takes no orders', async () => {
  await db.query(`UPDATE dining_tables SET active = FALSE WHERE id = 7`);
  await db.query(`INSERT INTO dining_sessions (id, merchant_id, table_id) VALUES (3, 1, 7)`);
  await rejects(`INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                 VALUES (1, 1, 'dine_in', 7, 3, 'pay_at_counter', 1, 0, 1)`, [], /turned off/);
});
