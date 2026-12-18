// Walk-in sales: recorded by the owner or staff, stock goes down, prices come from the shop, safe to send twice.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { startApp } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const q = (sql, p) => t.pool.query(sql, p);
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const sell = (body, who = 'owner') => t.call('POST', '/api/merchant/walk-in', { token: S[who], body });
const stock = async (id) => (await q('SELECT stock FROM products WHERE id = $1', [id])).rows[0].stock;

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'goldenthread', '+959555401', 'x', 'Daw Khin', 'active', now()),
    (2, 'staff', 'cashier', '+959555402', 'x', 'Su Su', 'active', now()),
    (3, 'staff', 'looker', '+959555403', 'x', 'Ko Look', 'active', now()),
    (9, 'merchant', 'othershop', '+959555409', 'x', 'U Other', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status, timezone) VALUES
    (1, 1, 'goldenthread', 'Golden Thread', 'pc1', 'approved', 'Asia/Yangon'), (9, 9, 'othershop', 'Other', 'pc9', 'approved', 'Asia/Yangon')`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES
    (1, 1, 'Cashier', '{"walk_in":"edit"}', 1), (2, 1, 'Viewer', '{"walk_in":"view"}', 1)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES
    (1, 2, 'Su Su', '+959555402', 1, 'active', 1), (1, 3, 'Ko Look', '+959555403', 2, 'active', 1)`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock, stock_unit) VALUES
    (1, 1, 'SCARF', 'Silk scarf – Indigo', 34000, 12, 'piece'),
    (2, 1, 'SOCKS', 'Cotton socks, 3-pack', 9500, 20, 'piece'),
    (3, 1, 'RICE', 'Jasmine rice', 5000, 20000, 'g'),
    (4, 9, 'OTHER', 'Not ours', 1000, 50, 'piece')`);
  await q(`INSERT INTO product_units (id, product_id, merchant_id, code, label, base_qty, allow_fraction, step, price_cents, min_qty, for_retail)
           VALUES (1, 3, 1, 'kg', 'Kg', 1000, TRUE, 0.5, 4500, 0.5, TRUE)`);
  S.owner = await createSession(t.pool, 1, 1);
  S.cashier = await createSession(t.pool, 2, 1);
  S.viewer = await createSession(t.pool, 3, 1);
});
after(async () => { await t.close(); });

test('a cashier records a sale: W-001, prices from the shop, discount, stock lowered and written down', async () => {
  const r = ok(await sell({ items: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 1 }], discount_cents: 2000,
    payment_method: 'kpay', price_cents: 1, total_cents: 1 }, 'cashier'), 201);
  const s = r.sale;
  assert.equal(r.duplicate, false);
  assert.deepEqual([s.ref, s.channel, s.payment_method, s.recorded_by_name], ['W-001', 'in_shop', 'kpay', 'Su Su']);
  assert.deepEqual([s.subtotal_cents, s.discount_cents, s.total_cents], [77500, 2000, 75500], 'prices typed by the phone are ignored');
  assert.deepEqual(s.items.map((i) => [i.name, i.quantity, i.unit_price_cents, Number(i.amount_cents)]),
    [['Silk scarf – Indigo', 2, 34000, 68000], ['Cotton socks, 3-pack', 1, 9500, 9500]]);
  assert.deepEqual([await stock(1), await stock(2)], [10, 19]);
  const { rows: mv } = await q(`SELECT product_id, change, reason, note, account_id FROM stock_movements WHERE reason = 'walk_in_sale' ORDER BY product_id`);
  assert.deepEqual(mv.map((m) => [Number(m.product_id), m.change, m.note, Number(m.account_id)]), [[1, -2, 'W-001', 2], [2, -1, 'W-001', 2]]);
  const tl = ok(await t.call('GET', `/api/merchant/transactions/walk_in/${s.id}`, { token: S.owner })).transaction;
  assert.deepEqual([tl.ref, tl.stage, tl.steps[0].who], ['W-001', 'done', 'Su Su'], 'on the transaction timeline, named');
});

test('sold by the kilo: 2.5 kg of rice uses the unit price; steps and stock are checked', async () => {
  const s = ok(await sell({ items: [{ product_id: 3, unit_id: 1, unit_qty: 2.5 }], channel: 'market', payment_method: 'cash' }), 201).sale;
  assert.equal(s.ref, 'W-002');
  assert.deepEqual([s.items[0].quantity, Number(s.items[0].unit_qty), s.items[0].unit_label, s.total_cents], [2500, 2.5, 'Kg', 11250]);
  assert.equal(await stock(3), 17500);
  const step = await sell({ items: [{ product_id: 3, unit_id: 1, unit_qty: 0.3 }] });
  assert.equal(step.status, 400);
  assert.match(step.body.error, /steps/);
  const many = await sell({ items: [{ product_id: 3, unit_id: 1, unit_qty: 18 }, { product_id: 1, quantity: 1 }] });
  assert.equal(many.status, 409);
  assert.deepEqual(many.body.not_enough, [{ product_id: 3, name: 'Jasmine rice', in_stock: 17500, wanted: 18000 }]);
  assert.equal(await stock(1), 10, 'nothing sold when one line can not be');
});

test('sent twice from a weak connection: recorded once', async () => {
  const op = randomUUID();
  const body = { items: [{ product_id: 2, quantity: 3 }], client_op_id: op, channel: 'phone', customer_label: 'Ma Aye' };
  const a = ok(await sell(body), 201);
  const b = ok(await sell(body), 200);
  assert.equal(b.duplicate, true);
  assert.equal(b.sale.id, a.sale.id);
  assert.equal(await stock(2), 16, 'stock lowered once');
});

test('credit needs a buyer and due date; it shows as owed until paid', async () => {
  assert.equal((await sell({ items: [{ product_id: 1, quantity: 1 }], payment_method: 'credit', credit_due_date: '2027-01-15' })).status, 400);
  assert.equal((await sell({ items: [{ product_id: 1, quantity: 1 }], payment_method: 'credit', customer_label: 'U Ba' })).status, 400);
  assert.equal((await sell({ items: [{ product_id: 1, quantity: 1 }], payment_method: 'cash', credit_due_date: '2027-01-15' })).status, 400);
  const s = ok(await sell({ items: [{ product_id: 1, quantity: 1 }], payment_method: 'credit', customer_label: 'U Ba', credit_due_date: '2027-01-15' }), 201).sale;
  assert.equal(s.credit_due_date, '2027-01-15');
  const owed = ok(await t.call('GET', '/api/merchant/inventory/credits', { token: S.owner })).credits;
  assert.deepEqual(owed.map((x) => [x.ref_no, x.buyer, x.amount_cents]), [[s.ref, 'U Ba', 34000]]);
});

test('bad sales are refused clearly', async () => {
  const st = async (body) => (await sell(body)).status;
  assert.equal(await st({ items: [] }), 400);
  assert.equal(await st({ items: [{ product_id: 1, quantity: 0 }] }), 400);
  assert.equal(await st({ items: [{ product_id: 1, quantity: 1 }, { product_id: 1, quantity: 2 }] }), 400);
  assert.equal(await st({ items: [{ product_id: 4, quantity: 1 }] }), 409, 'another shop’s product');
  assert.equal(await st({ items: [{ product_id: 1, quantity: 1 }], discount_cents: 40000 }), 400);
  assert.equal(await st({ items: [{ product_id: 1, quantity: 1 }], channel: 'tiktok' }), 400);
  assert.equal(await st({ items: [{ product_id: 1, quantity: 1 }], client_op_id: 'abc' }), 400);
  assert.equal(await st({ items: [{ product_id: 1, quantity: 1 }], sold_at: new Date(Date.now() + 3600e3).toISOString() }), 400);
  assert.equal(await st({ items: [{ product_id: 2, unit_id: 1, unit_qty: 1 }] }), 400, 'rice unit on socks');
  const res = await fetch(`${t.base}/api/merchant/walk-in`, { method: 'POST',
    headers: { authorization: `Bearer ${S.owner}`, 'content-type': 'application/json', 'x-lang': 'my' },
    body: JSON.stringify({ items: [{ product_id: 1, quantity: 999 }] }) });
  const my = await res.json();
  assert.deepEqual([res.status, my.error, my.error_en], [409, 'လက်ကျန် မလုံလောက်ပါ', 'Not enough in stock'], 'in Burmese too');
});

test('the day list: every sale with who sold it, totals per channel and payment; a sale entered later keeps its time', async () => {
  const yesterday = new Date(Date.now() - 26 * 3600e3);
  ok(await sell({ items: [{ product_id: 2, quantity: 1 }], sold_at: yesterday.toISOString() }), 201);
  const d = ok(await t.call('GET', '/api/merchant/walk-in', { token: S.viewer }));
  assert.deepEqual(d.sales.map((s) => s.ref), ['W-004', 'W-003', 'W-002', 'W-001']);
  assert.deepEqual(d.totals, { count: 4, total_cents: 75500 + 11250 + 28500 + 34000, pieces: 3 + 2.5 + 3 + 1,
    by_channel: { in_shop: 75500 + 34000, market: 11250, phone: 28500 }, by_payment: { kpay: 75500, cash: 11250 + 28500, credit: 34000 } });
  const ydate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yangon' }).format(yesterday);
  assert.deepEqual(ok(await t.call('GET', `/api/merchant/walk-in?day=${ydate}`, { token: S.owner })).sales.map((s) => s.ref), ['W-005']);
  const one = ok(await t.call('GET', `/api/merchant/walk-in/${d.sales[0].id}`, { token: S.owner })).sale;
  assert.equal(one.ref, 'W-004');
  const picker = ok(await t.call('GET', '/api/merchant/walk-in/products?q=rice', { token: S.cashier })).products;
  assert.deepEqual(picker.map((p) => [p.name, p.stock, p.units.map((u) => u.label)]), [['Jasmine rice', 17500, ['Kg']]]);
});

test('who may do what: a viewer can only look; another shop sees nothing', async () => {
  assert.equal((await sell({ items: [{ product_id: 1, quantity: 1 }] }, 'viewer')).status, 403);
  const other = await createSession(t.pool, 9, 9);
  const { rows: [s] } = await q(`SELECT id FROM offline_sales WHERE merchant_id = 1 LIMIT 1`);
  assert.equal((await t.call('GET', `/api/merchant/walk-in/${s.id}`, { token: other })).status, 404);
  assert.equal(ok(await t.call('GET', '/api/merchant/walk-in', { token: other })).sales.length, 0);
});
