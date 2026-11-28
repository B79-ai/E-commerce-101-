// Selling units for wholesale (kg, dozen, box…): the database checks units, steps, minimum order and tiers,
// works out stock quantities, and every report uses quantity-in-unit × price-per-unit.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resetDb, TEST_DB } from './helpers.js';

let db;
const rejects = async (sql, params, pattern) => {
  await db.query('SAVEPOINT t');
  try {
    await db.query(sql, params);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');
    assert.fail(`expected the database to refuse: ${sql}`);
  } catch (err) {
    if (err.code === 'ERR_ASSERTION') throw err;
    if (pattern) assert.match(err.message, pattern);
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT t');
  }
};
const ok = async (sql, params) => {
  const r = await db.query(sql, params);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  await db.query('SET CONSTRAINTS ALL DEFERRED');
  return r;
};
const order = async (wholesale) => (await db.query(
  `INSERT INTO orders (merchant_id, customer_id, is_wholesale, contact_name, contact_phone, address_text, delivery_window, payment_method,
                       subtotal_cents, delivery_fee_cents, total_cents)
   VALUES (1, 2, $1, 'Daw Mya', '+959555017', 'Shop', 'tomorrow', 'cod', 0, 0, 0) RETURNING id`, [wholesale])).rows[0].id;

before(async () => {
  await resetDb();
  db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  await db.query('BEGIN');
  await db.query(`
    INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES (1, 'merchant', 'owner1', '+100000001', 'x', 'Owner', 'active');
    INSERT INTO merchants (id, account_id, handle, name, pickup_code) VALUES (1, 1, 'shop1', 'Shop 1', 'pc1');
    INSERT INTO customers (id, telegram_user_id, full_name, phone) VALUES (1, 1001, 'Aung', '+959555014');
    INSERT INTO customers (id, telegram_user_id, full_name, phone, account_type, business_name, business_township)
      VALUES (2, 1002, 'Daw Mya', '+959555017', 'business', 'Mandalay Mini Mart', 'Chanayethazan');
    INSERT INTO wholesale_access (merchant_id, customer_id, status, source) VALUES (1, 2, 'approved', 'buyer_request');
    INSERT INTO products (id, merchant_id, sku, name, price_cents, stock, stock_unit) VALUES
      (1, 1, 'SCARF', 'Silk scarf', 34000, 500, 'piece'),
      (2, 1, 'RICE', 'Jasmine rice', 5000, 200000, 'g');            -- 200 kg in grams; retail price per kg
  `);
  await db.query('SET CONSTRAINTS ALL DEFERRED');
});
after(async () => { await db.query('ROLLBACK'); await db.end(); });

test('units must fit how the stock is counted and follow the standard sizes', async () => {
  await ok(`INSERT INTO product_units (id, product_id, merchant_id, code, label, base_qty, price_cents, min_qty) VALUES
    (1, 1, 1, 'dozen', 'Dozen', 12, 330000, 2), (2, 1, 1, 'box', 'Box of 24', 24, 600000, 1)`);
  await ok(`INSERT INTO product_units (id, product_id, merchant_id, code, label, base_qty, allow_fraction, step, price_cents, min_qty)
            VALUES (3, 2, 1, 'kg', 'Kg', 1000, TRUE, 0.5, 4500, 5), (4, 2, 1, 'sack', 'Sack 50 kg', 50000, FALSE, 1, 210000, 1)`);
  await rejects(`INSERT INTO product_units (product_id, merchant_id, code, label, base_qty, price_cents) VALUES (1, 1, 'kg', 'Kg', 1000, 1)`, [], /does not fit/);
  await rejects(`INSERT INTO product_units (product_id, merchant_id, code, label, base_qty, price_cents) VALUES (2, 1, 'dozen', 'Dozen', 12, 1)`, [], /does not fit/);
  await rejects(`INSERT INTO product_units (product_id, merchant_id, code, label, base_qty, price_cents) VALUES (1, 1, 'dozen', 'Baker''s dozen', 13, 1)`, [], /check/);
  await rejects(`INSERT INTO product_units (product_id, merchant_id, code, label, base_qty, allow_fraction, step, price_cents) VALUES (1, 1, 'box', 'Half box', 24, TRUE, 0.5, 1)`, [], /check/);
  await rejects(`INSERT INTO product_units (product_id, merchant_id, code, label, base_qty, allow_fraction, step, price_cents, min_qty) VALUES (2, 1, 'kg', 'Kg loose', 1000, TRUE, 0.5, 1, 5.2)`, [], /check/);
});

test('bulk tiers per unit: bigger and cheaper each time, in whole steps; price picked by quantity', async () => {
  await ok(`INSERT INTO product_unit_tiers (unit_id, min_qty, price_cents) VALUES (1, 5, 312000), (1, 10, 300000), (3, 25, 4200), (3, 50, 4000)`);
  await rejects(`INSERT INTO product_unit_tiers (unit_id, min_qty, price_cents) VALUES (1, 20, 305000)`, [], /cheaper/);
  await rejects(`INSERT INTO product_unit_tiers (unit_id, min_qty, price_cents) VALUES (3, 30.2, 4100)`, [], /steps/);
  const price = async (u, q) => (await db.query('SELECT unit_price_for($1, $2) AS p', [u, q])).rows[0].p;
  assert.deepEqual([await price(1, 2), await price(1, 5), await price(1, 12), await price(3, 12.5), await price(3, 60)], [330000, 312000, 300000, 4500, 4000]);
});

test('a line in dozens or kg: the database works out stock units; the amount is quantity × unit price', async () => {
  const o = await order(true);
  const { rows: [a] } = await ok(`INSERT INTO order_items (order_id, product_id, product_name, unit_id, unit_qty, unit_price_cents, quantity)
                                   VALUES ($1, 1, 'Silk scarf', 1, 3, 330000, 1) RETURNING quantity, amount_cents`, [o]);
  assert.deepEqual([a.quantity, Number(a.amount_cents)], [36, 990000]);
  const { rows: [b] } = await ok(`INSERT INTO order_items (order_id, product_id, product_name, unit_id, unit_qty, unit_price_cents, quantity)
                                   VALUES ($1, 2, 'Jasmine rice', 3, 12.5, 4500, 1) RETURNING quantity, amount_cents`, [o]);
  assert.deepEqual([b.quantity, Number(b.amount_cents)], [12500, 56250]);
  const { rows: [c] } = await ok(`INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity)
                                   VALUES ($1, 1, 'Silk scarf', 34000, 2) RETURNING amount_cents`, [o]);
  assert.equal(Number(c.amount_cents), 68000, 'plain pieces still work as before');
});

test('wrong steps, fractions of a dozen, and wholesale orders below the minimum are refused', async () => {
  const w = await order(true);
  const line = `INSERT INTO order_items (order_id, product_id, product_name, unit_id, unit_qty, unit_price_cents, quantity) VALUES ($1, $2, 'x', $3, $4, 1, 1)`;
  await rejects(line, [w, 2, 3, 7.3], /steps of 0.500 kg/);
  await rejects(line, [w, 1, 1, 2.5], /steps of 1/);
  await rejects(line, [w, 2, 3, 4.5], /minimum order for Kg is 5/);
  await rejects(line, [w, 1, 3, 5], /foreign key/);                    // rice's kg unit on the scarf
  const retail = await order(false);
  await ok(line, [retail, 2, 3, 1.5]);                                 // minimum applies to wholesale orders only
  await rejects(`INSERT INTO order_items (order_id, product_id, product_name, unit_id, unit_price_cents, quantity) VALUES ($1, 1, 'x', 1, 1, 1)`, [w], /unit_qty is required/);
});

test('reports add up money and volume in the units buyers ordered', async () => {
  const { rows: [r] } = await db.query(`SELECT SUM(units) AS units FROM sales_transactions WHERE merchant_id = 1 AND channel = 'app'`);
  assert.equal(Number(r.units), 3 + 12.5 + 2 + 1.5, 'volume: 3 dozen + 12.5 kg + 2 pcs + 1.5 kg — not 36 pieces and 14,000 grams');
  const { rows: [sc] } = await db.query(`SELECT amount_cents FROM product_sales_by_payment(1, now() - interval '1 day', now() + interval '1 day') WHERE product_id = 1`);
  assert.equal(Number(sc.amount_cents), 990000 + 68000);
  const { rows: [p] } = await db.query(`SELECT amount_cents FROM product_sales_by_payment(1, now() - interval '1 day', now() + interval '1 day') WHERE product_id = 2`);
  assert.equal(Number(p.amount_cents), 56250 + Math.round(1.5 * 1), '12.5 kg × 4,500 + the 1.5 kg test line priced at 1 Ks/kg');
});

test('walk-in sales can use units too', async () => {
  const { rows: [s] } = await db.query(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by)
                                        VALUES (1, 1, 'market', 'cash', 9000, 9000, 1) RETURNING id`);
  const { rows: [i] } = await ok(`INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_id, unit_qty, unit_price_cents, quantity)
                                   VALUES ($1, 2, 'Jasmine rice', 3, 2, 4500, 1) RETURNING quantity, amount_cents`, [s.id]);
  assert.deepEqual([i.quantity, Number(i.amount_cents)], [2000, 9000]);
});
