// Merchant inventory: stock history recorded by the database, adjustments, turnover rate, best → least sold ranking.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const q = (sql, p) => t.pool.query(sql, p);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'goldenthread', '+959555001', 'x', 'Daw Khin', 'active', now()),
    (2, 'staff', 'susu', '+959555002', 'x', 'Su Su', 'active', now()),
    (3, 'merchant', 'other', '+959555003', 'x', 'Other', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status) VALUES
    (1, 1, 'goldenthread', 'Golden Thread', 'p1', 'approved'), (2, 3, 'other', 'Other', 'p2', 'approved')`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES (1, 1, 'Sales', '{"products":"view","orders":"edit"}', 1)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES (1, 2, 'Su Su', '+959555002', 1, 'active', 1)`);
  // Products created 60 days ago with their first stock.
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock, low_stock_threshold) VALUES
    (1, 1, 'SCARF', 'Silk scarf', 34000, 50, 5), (2, 1, 'HAT', 'Bucket hat', 15000, 10, 3), (3, 1, 'TOTE', 'Canvas tote', 22000, 4, 3),
    (4, 2, 'XX-1', 'Other shop item', 1000, 5, 1)`);
  await q('ALTER TABLE stock_movements DISABLE TRIGGER stock_movements_no_change');   // test set-up only: backdate history
  await q(`UPDATE stock_movements SET created_at = now() - interval '60 days'`);
  await q('ALTER TABLE stock_movements ENABLE TRIGGER stock_movements_no_change');
  await q(`INSERT INTO customers (id, telegram_user_id, full_name) VALUES (1, 1001, 'Aung')`);
  // Last 30 days: 30 scarves sold in app orders, 4 totes (2 in the app, 2 walk-in).
  const sell = async (pid, qty, price) => {
    const c = await t.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.stock_reason', 'order', true)`);
      const { rows: [o] } = await c.query(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                                             subtotal_cents, delivery_fee_cents, total_cents, status, created_at)
                                           VALUES (1, 1, 'Aung', '+959', 'Rd', 'asap', 'cod', $1, 0, $1, 'delivered', now() - interval '10 days') RETURNING id`, [qty * price]);
      await c.query('INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)', [o.id, pid, 'x', price, qty]);
      await c.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [pid, qty]);
      await c.query('COMMIT');
    } finally { c.release(); }
  };
  await sell(1, 30, 34000);
  await sell(3, 2, 22000);
  const { rows: [s] } = await q(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by)
                                 VALUES (1, 1, 'in_shop', 'cash', 44000, 44000, 1) RETURNING id`);
  await q(`INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, 3, 'Canvas tote', 22000, 2)`, [s.id]);
  const c = await t.pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('app.stock_reason', 'walk_in_sale', true)`);
    await c.query('UPDATE products SET stock = stock - 2 WHERE id = 3');
    await c.query('COMMIT');
  } finally { c.release(); }
  S.owner = await createSession(t.pool, 1, 1);
  S.staff = await createSession(t.pool, 2, 1);
  S.other = await createSession(t.pool, 3, 1);
});
after(async () => { await t.close(); });

test('the database writes down every stock change with its reason', async () => {
  const { rows } = await q(`SELECT reason, change, stock_after FROM stock_movements WHERE product_id = 1 ORDER BY id`);
  assert.deepEqual(rows.map((r) => [r.reason, r.change, r.stock_after]), [['initial', 50, 50], ['order', -30, 20]]);
  await assert.rejects(q(`UPDATE stock_movements SET change = 1 WHERE product_id = 1`), /cannot be changed/);
  await assert.rejects(q(`DELETE FROM stock_movements WHERE product_id = 1`), /cannot be changed/);
});

test('inventory: stock state, turnover rate, days left, ranked most → least sold', async () => {
  const inv = ok(await t.call('GET', '/api/merchant/inventory?days=30', { token: S.owner }));
  assert.deepEqual(inv.products.map((p) => [p.name, p.units_sold, p.rank_units]), [['Silk scarf', 30, 1], ['Canvas tote', 4, 2], ['Bucket hat', 0, 3]]);
  const scarf = inv.products[0]; const tote = inv.products[1]; const hat = inv.products[2];
  // Scarf: 50 at the start, 20 now → average 35; 30 sold → turnover 0.86; 20 left ÷ 1 a day → 20 days
  assert.deepEqual([scarf.stock_start, scarf.stock_end, scarf.average_stock, scarf.turnover, scarf.days_of_stock], [50, 20, 35, 0.86, 20]);
  assert.equal(scarf.speed, 'slow');
  assert.equal(scarf.amount_cents, 30 * 34000);
  assert.deepEqual([tote.stock_now, tote.state, tote.units_sold], [0, 'out_of_stock', 4]);
  assert.equal(tote.turnover, 2, '4 sold ÷ average of 4 and 0');
  assert.deepEqual([hat.state, hat.speed, hat.turnover, hat.days_of_stock], ['ok', 'not_selling', 0, null]);
  assert.deepEqual(inv.least_sold.map((p) => p.name), ['Bucket hat', 'Canvas tote', 'Silk scarf']);
  assert.deepEqual([inv.totals.items_in_stock, inv.totals.to_reorder, inv.totals.units_sold], [30, 1, 34]);
  assert.equal(inv.totals.stock_value_cents, 20 * 34000 + 10 * 15000);
  assert.equal(inv.products.some((p) => p.name === 'Other shop item'), false);
});

test('adjust stock with a reason; history shows who did it; cannot go below zero', async () => {
  const r = ok(await t.call('POST', '/api/merchant/inventory/3/adjust', { token: S.owner, body: { change: 12, reason: 'received', note: 'Supplier invoice 77' } }));
  assert.equal(r.product.stock, 12);
  assert.equal((await t.call('POST', '/api/merchant/inventory/3/adjust', { token: S.owner, body: { change: -13, reason: 'damaged' } })).status, 409);
  assert.equal((await t.call('POST', '/api/merchant/inventory/3/adjust', { token: S.owner, body: { change: 1, reason: 'stolen' } })).status, 400);
  const h = ok(await t.call('GET', '/api/merchant/inventory/3/movements', { token: S.owner }));
  assert.deepEqual([h.movements[0].reason, h.movements[0].stock_before, h.movements[0].stock_after, h.movements[0].by_name, h.movements[0].note],
    ['received', 0, 12, 'Daw Khin', 'Supplier invoice 77']);
  assert.deepEqual(h.movements.map((m) => m.reason), ['received', 'walk_in_sale', 'order', 'initial']);
  const { rows } = await q(`SELECT summary FROM activity_log WHERE action = 'stock.adjusted'`);
  assert.match(rows[0].summary, /Canvas tote: 0 → 12 \(received\)/);
});

test('editing stock on the product screen is recorded as a count by that person', async () => {
  ok(await t.call('PATCH', '/api/merchant/products/2', { token: S.owner, body: { stock: 8 } }));
  const h = ok(await t.call('GET', '/api/merchant/inventory/2/movements', { token: S.owner }));
  assert.deepEqual([h.movements[0].reason, h.movements[0].change, h.movements[0].by_name], ['count', -2, 'Daw Khin']);
});

test('roles: view-only staff can see but not adjust; other shops see nothing', async () => {
  ok(await t.call('GET', '/api/merchant/inventory', { token: S.staff }));
  assert.equal((await t.call('POST', '/api/merchant/inventory/1/adjust', { token: S.staff, body: { change: 1, reason: 'count' } })).status, 403);
  assert.equal((await t.call('POST', '/api/merchant/inventory/1/adjust', { token: S.other, body: { change: 1, reason: 'count' } })).status, 404);
  assert.deepEqual(ok(await t.call('GET', '/api/merchant/inventory/1/movements', { token: S.other })).movements, []);
});
