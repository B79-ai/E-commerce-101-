// Master Dashboard sales: volume, transactions and amount for the whole app and each merchant.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';

let t;
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
// Noon in Yangon on a given day (UTC+6:30)
const at = (day) => `${day}T05:30:00Z`;

before(async () => {
  t = await startApp();
  const q = (sql, p) => t.pool.query(sql, p);
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES
    (1, 'merchant', 'shopa', '+100000001', 'x', 'A', 'active'), (2, 'merchant', 'shopb', '+100000002', 'x', 'B', 'active'), (3, 'merchant', 'shopc', '+100000003', 'x', 'C', 'active')`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, registration_number) VALUES
    (1, 1, 'goldenthread', 'Golden Thread', 'p1', 'Fashion', '=REG-1'), (2, 2, 'greenleaf', 'Green Leaf Café', 'p2', 'Café & restaurant', 'REG-2'), (3, 3, 'quiet', 'Quiet Shop', 'p3', 'Home', 'REG-3')`);
  await q(`INSERT INTO customers (id, telegram_user_id, full_name) VALUES (1, 1001, 'Aung')`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'S1', 'Scarf', 34000, 100), (2, 2, 'C1', 'Coffee', 5000, 100)`);
  const order = async (m, day, items, status = 'delivered', fee = 3000) => {
    const sub = items.reduce((s, [, qty, price]) => s + qty * price, 0);
    const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                                     subtotal_cents, delivery_fee_cents, total_cents, status, created_at)
                                   VALUES ($1, 1, 'Aung', '+959', 'Rd', 'asap', 'cod', $2, $3, $4, $5, $6) RETURNING id`, [m, sub, fee, sub + fee, status, at(day)]);
    for (const [pid, qty, price] of items) await q('INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)', [o.id, pid, 'x', price, qty]);
    return o.id;
  };
  // current period: 2026-11-21 … 2026-11-30
  await order(1, '2026-11-21', [[1, 2, 34000]]);               // 68,000 · 2 items
  await order(1, '2026-11-25', [[1, 1, 34000]]);               // 34,000 · 1 item
  await order(1, '2026-11-25', [[1, 5, 34000]], 'cancelled');  // not counted
  const ret = await order(1, '2026-11-26', [[1, 1, 34000]]);   // counted as a sale; refund shown separately
  await order(2, '2026-11-30', [[2, 4, 5000]], 'delivered', 0); // 20,000 · 4 items
  await order(1, '2026-11-20', [[1, 1, 34000]]);               // previous period
  await q(`INSERT INTO returns (order_id, merchant_id, customer_id, reason, refund_cents, status, refunded_at) VALUES ($1, 1, 1, 'damaged', 34000, 'refunded', $2)`, [ret, at('2026-11-27')]);
  // walk-in sale at Green Leaf: 3 coffees
  const { rows: [s] } = await q(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by, sold_at)
                                 VALUES (2, 1, 'in_shop', 'cash', 15000, 15000, 2, $1) RETURNING id`, [at('2026-11-30')]);
  await q(`INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, 2, 'Coffee', 5000, 3)`, [s.id]);
});
after(async () => { await t.close(); });

test('needs the admin token; dates are checked', async () => {
  assert.equal((await t.call('GET', '/api/admin/sales')).status, 401);
  assert.equal((await t.call('GET', '/api/admin/sales?from=2026-12-01&to=2026-11-01', { admin: true })).status, 400);
  assert.equal((await t.call('GET', '/api/admin/sales?from=nov&to=dec', { admin: true })).status, 400);
  assert.equal((await t.call('GET', '/api/admin/sales?from=2020-01-01&to=2026-11-30', { admin: true })).status, 400, 'range limit');
});

test('totals for the whole app: transactions, volume, amount, walk-in, previous period', async () => {
  const s = ok(await t.call('GET', '/api/admin/sales?from=2026-11-21&to=2026-11-30', { admin: true }));
  assert.deepEqual(
    [s.totals.transactions, s.totals.volume, s.totals.amount, s.totals.walk_in_amount, s.totals.active_merchants, s.totals.delivery_fees],
    [5, 2 + 1 + 1 + 4 + 3, 68000 + 34000 + 34000 + 20000 + 15000, 15000, 2, 9000]);
  assert.equal(s.totals.average_amount, Math.round(171000 / 5));
  assert.equal(s.previous.amount, 34000);
  assert.equal(s.period.previous.from, '2026-11-11');
  assert.equal(s.per_day.length, 10);
  assert.equal(s.per_day.find((d) => d.day === '2026-11-30').amount, 35000);
});

test('each merchant: ranked by amount, app vs walk-in, refunds, share and change', async () => {
  const s = ok(await t.call('GET', '/api/admin/sales?from=2026-11-21&to=2026-11-30', { admin: true }));
  assert.deepEqual(s.merchants.map((m) => [m.rank, m.name]), [[1, 'Golden Thread'], [2, 'Green Leaf Café']]);
  const gt = s.merchants[0]; const gl = s.merchants[1];
  assert.deepEqual([gt.transactions, gt.volume, gt.amount, gt.refunds, gt.refund_amount, gt.previous_amount], [3, 4, 136000, 1, 34000, 34000]);
  assert.equal(gt.change_vs_previous_pct, 300);
  assert.deepEqual([gl.app_transactions, gl.app_amount, gl.walk_in_transactions, gl.walk_in_amount, gl.volume], [1, 20000, 1, 15000, 7]);
  assert.equal(gl.change_vs_previous_pct, null, 'no sales before: no % change');
  assert.equal(Math.round(gt.share_pct + gl.share_pct), 100);
  const one = ok(await t.call('GET', '/api/admin/sales?from=2026-11-21&to=2026-11-30&merchant_id=2', { admin: true }));
  assert.equal(one.totals.amount, 35000);
  assert.equal(one.merchants.length, 1);
});

test('CSV export: one line per merchant plus a total; formulas are made harmless', async () => {
  const r = await t.call('GET', '/api/admin/sales.csv?from=2026-11-21&to=2026-11-30', { admin: true });
  assert.equal(r.status, 200);
  const lines = r.text.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 1 + 2 + 1);
  assert.match(lines[1], /^1,Golden Thread,goldenthread,Fashion,'=REG-1,3,4,136000,/);
  assert.match(lines[3], /ALL MERCHANTS,,,,5,11,171000/);
});
