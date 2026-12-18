// Café takeaway: order ahead with a pickup time, pickup code per day, kitchen queue, ready message, code check at pickup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, initData } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const guest = initData({ id: 880001, first_name: 'Thida', last_name: 'W.' });
const guest2 = initData({ id: 880002, first_name: 'Ko', last_name: 'Min' });
const q = (sql, p) => t.pool.query(sql, p);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'greenleaf', '+959555090', 'x', 'Daw Aye', 'active', now()), (2, 'staff', 'barista', '+959555091', 'x', 'Ko Barista', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, verification_status, timezone)
           VALUES (1, 1, 'greenleaf', 'Green Leaf Café', 'pc1', 'Café & restaurant', 'approved', 'Asia/Yangon')`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES (1, 1, 'Barista', '{"orders":"edit"}', 1)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES (1, 2, 'Ko Barista', '+959555091', 1, 'active', 1)`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'LAT', 'Iced latte', 6500, 50), (2, 1, 'SAND', 'Club sandwich', 9000, 1)`);
  S.owner = await createSession(t.pool, 1, 1);
  S.barista = await createSession(t.pool, 2, 1);
});
after(async () => { await t.close(); });

const order = (body, who = guest) => t.call('POST', '/api/shops/greenleaf/takeaway', { tma: who, body });

test('takeaway must be turned on by the owner; preparation time sets the earliest pickup', async () => {
  assert.equal((await order({ items: [{ product_id: 1, quantity: 1 }] })).status, 409);
  assert.equal((await t.call('PUT', '/api/merchant/takeaway/settings', { token: S.barista, body: { enabled: true } })).status, 403);
  ok(await t.call('PUT', '/api/merchant/takeaway/settings', { token: S.owner, body: { enabled: true, prep_minutes: 15 } }));
});

test('customer orders ahead: codes A01, A02 for the day; prices from the menu; pickup time checked', async () => {
  const a = ok(await order({ items: [{ product_id: 1, quantity: 2 }, { product_id: 2, quantity: 1 }], note: 'Less ice please', price_cents: 1 }), 201).order;
  assert.equal(a.pickup_code, 'A01');
  assert.equal(Number(a.total_cents), 2 * 6500 + 9000);
  assert.ok(new Date(a.pickup_at).getTime() >= Date.now() + 14 * 60000, 'ASAP = now + 15 minutes');
  const later = new Date(Date.now() + 20 * 60000).toISOString();   // same day as the first order (codes restart daily)
  const b = ok(await order({ items: [{ product_id: 1, quantity: 1 }], pickup: later, payment: 'prepaid' }, guest2), 201).order;
  assert.equal(b.pickup_code, 'A02');
  S.a = a; S.b = b;
  assert.equal((await order({ items: [{ product_id: 1, quantity: 1 }], pickup: new Date(Date.now() + 5 * 60000).toISOString() })).status, 400, 'too soon');
  assert.equal((await order({ items: [{ product_id: 2, quantity: 1 }] })).status, 409, 'sandwich sold out');
  const { rows } = await q(`SELECT n.type, n.payload->>'pickup_code' AS code FROM notifications n WHERE n.account_id = 1 ORDER BY n.id`);
  assert.deepEqual(rows.map((r) => [r.type, r.code]), [['takeaway_order', 'A01'], ['takeaway_order', 'A02']]);
});

test('queue: new → preparing → ready (customer is told) → picked up with the right code and payment', async () => {
  let qd = ok(await t.call('GET', '/api/merchant/takeaway', { token: S.barista }));
  assert.deepEqual(qd.orders.map((o) => [o.pickup_code, o.status]), [['A01', 'placed'], ['A02', 'placed']]);
  assert.equal(qd.orders[0].customer_note, 'Less ice please');
  ok(await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'preparing' } }));
  assert.equal((await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'picked_up', pickup_code: 'A01', paid_method: 'cash' } })).status, 409, 'not ready yet');
  ok(await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'ready' } }));
  const { rows } = await q(`SELECT type, payload->>'pickup_code' AS code FROM notifications WHERE customer_id IS NOT NULL AND type = 'takeaway_ready'`);
  assert.deepEqual(rows.map((r) => r.code), ['A01']);
  assert.equal((await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'picked_up', pickup_code: 'A02', paid_method: 'cash' } })).status, 409, 'wrong code');
  assert.equal((await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'picked_up', pickup_code: 'a01' } })).status, 400, 'pay at counter needs how they paid');
  const done = ok(await t.call('POST', `/api/merchant/takeaway/${S.a.id}/status`, { token: S.barista, body: { status: 'picked_up', pickup_code: 'a01', paid_method: 'bank' } })).order;
  assert.deepEqual([done.status, done.counter_paid_method], ['picked_up', 'bank']);
  qd = ok(await t.call('GET', '/api/merchant/takeaway', { token: S.owner }));
  assert.deepEqual(qd.counts, { new: 1, preparing: 0, ready: 0, picked_up: 1 });
  assert.equal(qd.orders.at(-1).pickup_code, 'A01', 'finished orders go to the end');
});

test('paid at the counter by bank shows as bank in the product payment split', async () => {
  const inv = ok(await t.call('GET', '/api/merchant/inventory?days=1', { token: S.owner }));
  const latte = inv.products.find((p) => p.name === 'Iced latte');
  assert.equal(latte.payments.bank_cents, 2 * 6500 + 6500, 'A01 paid by bank at the counter + A02 paid online');
});

test('cancelling puts the stock back and tells the customer; database refuses a takeaway without a pickup time', async () => {
  ok(await t.call('POST', `/api/merchant/takeaway/${S.b.id}/status`, { token: S.barista, body: { status: 'cancelled' } }));
  const { rows: [p] } = await q('SELECT stock FROM products WHERE id = 1');
  assert.equal(p.stock, 50 - 2);
  const { rows: n } = await q(`SELECT 1 FROM notifications WHERE type = 'takeaway_cancelled'`);
  assert.equal(n.length, 1);
  await assert.rejects(q(`INSERT INTO orders (merchant_id, order_type, contact_name, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                          VALUES (1, 'takeaway', 'X', 'pay_at_counter', 1, 0, 1)`), /pickup time/);
});
