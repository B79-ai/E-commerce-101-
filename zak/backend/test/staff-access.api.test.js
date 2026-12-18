// Sub-accounts only reach what their role allows (shop functions, money, refunds).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const q = (sql, p) => t.pool.query(sql, p);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'owner', '+959555301', 'x', 'Daw Khin', 'active', now()),
    (2, 'staff', 'stock', '+959555302', 'x', 'Ko Stock', 'active', now()),
    (3, 'staff', 'sales', '+959555303', 'x', 'Ma Sales', 'active', now()),
    (4, 'staff', 'manager', '+959555304', 'x', 'U Manager', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status) VALUES (1, 1, 'shop', 'Shop', 'pc1', 'approved')`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, refund_limit_cents, created_by) VALUES
    (1, 1, 'Stock', '{"products":"edit","orders":"view"}', 0, 1),
    (2, 1, 'Sales', '{"products":"view","orders":"edit","returns":"view"}', 0, 1),
    (3, 1, 'Manager', '{"products":"edit","orders":"edit","returns":"edit","handback":"edit","deliveries":"edit","reports":"edit"}', 20000, 1)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES
    (1, 2, 'Ko Stock', '+959555302', 1, 'active', 1), (1, 3, 'Ma Sales', '+959555303', 2, 'active', 1), (1, 4, 'U Manager', '+959555304', 3, 'active', 1)`);
  for (const [k, id] of [['owner', 1], ['stock', 2], ['sales', 3], ['manager', 4]]) S[k] = await createSession(t.pool, id, 1);
});
after(async () => { await t.close(); });

const st = async (who, method, url, body) => (await t.call(method, `/api/merchant${url}`, { token: S[who], body })).status;

test('each role reaches only its own areas', async () => {
  assert.equal(await st('stock', 'GET', '/products'), 200);
  assert.equal(await st('stock', 'GET', '/handbacks'), 403, 'stock staff can not see cash hand-backs');
  assert.equal(await st('stock', 'GET', '/deliveries'), 403);
  assert.equal(await st('stock', 'GET', '/reports/daily'), 403);
  assert.equal(await st('stock', 'POST', '/orders/1/status', { status: 'confirmed' }), 403, 'view only on orders');
  assert.equal(await st('sales', 'POST', '/products', { name: 'X', price_cents: 1000, stock: 1 }), 403, 'sales can not add products');
  assert.equal(await st('sales', 'GET', '/returns'), 200);
  assert.equal(await st('sales', 'POST', '/returns/1/refund'), 403, 'sales can not refund');
  assert.equal(await st('sales', 'POST', '/handbacks/1/confirm', { cash_received_cents: 0 }), 403);
  assert.equal(await st('manager', 'GET', '/handbacks'), 200);
  assert.equal(await st('owner', 'GET', '/handbacks'), 200);
});

test('refunds above the role limit need the owner', async () => {
  await q(`INSERT INTO customers (id, telegram_user_id, full_name) VALUES (1, 5001, 'Aung')`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'SHIRT', 'Shirt', 45000, 5)`);
  const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
       subtotal_cents, delivery_fee_cents, total_cents, status) VALUES (1, 1, 'Aung', '+959777', 'X', 'asap', 'prepaid', 45000, 0, 45000, 'delivered') RETURNING id`);
  const { rows: cols } = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'returns'`);
  const has = new Set(cols.map((c) => c.column_name));
  const extra = has.has('reason') ? ", reason" : '';
  const { rows: [rt] } = await q(`INSERT INTO returns (merchant_id, order_id, customer_id, status, refund_cents${extra})
                                  VALUES (1, $1, 1, 'approved', 45000${extra ? ", 'damaged'" : ''}) RETURNING id`, [o.id]);
  assert.equal(await st('manager', 'POST', `/returns/${rt.id}/refund`), 403, '45,000 Ks is above the 20,000 Ks limit');
  const { rows: [still] } = await q('SELECT status FROM returns WHERE id = $1', [rt.id]);
  assert.equal(still.status, 'approved', 'nothing changed');
  assert.equal(await st('owner', 'POST', `/returns/${rt.id}/refund`), 200);
});
