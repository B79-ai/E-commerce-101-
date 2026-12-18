// Café tables end to end: set up tables, real QR cards, guest scans and orders rounds, kitchen, bill, new code.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import { startApp, initData } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const guest = initData({ id: 777001, first_name: 'Thida', last_name: 'W.' });
const guest2 = initData({ id: 777002, first_name: 'Ko', last_name: 'Min' });

before(async () => {
  t = await startApp();
  const q = (sql, p) => t.pool.query(sql, p);
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (901, 'merchant', 'greenleaf', '+959555090', 'x', 'Daw Aye', 'active', now()),
    (902, 'staff', 'waiter1', '+959555091', 'x', 'Ko Waiter', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, verification_status)
           VALUES (90, 901, 'greenleaf', 'Green Leaf Café', 'pc90', 'Café & restaurant', 'approved')`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES (90, 90, 'Waiter', '{"orders":"edit","shop_settings":"none"}', 901)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES (90, 902, 'Ko Waiter', '+959555091', 90, 'active', 901)`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, category, price_cents, stock) VALUES
    (9001, 90, 'CAP', 'Cappuccino', 'Coffee', 5500, 100), (9002, 90, 'CAKE', 'Chocolate cake', 'Dessert', 7000, 2)`);
  S.owner = await createSession(t.pool, 901, 1);
  S.waiter = await createSession(t.pool, 902, 1);
});
after(async () => { await t.close(); });

test('tables need dine-in turned on (owner only)', async () => {
  const r = await t.call('POST', '/api/merchant/tables', { token: S.owner, body: { label: 'T1' } });
  assert.equal(r.status, 409);
  assert.equal((await t.call('PUT', '/api/merchant/tables/dine-in', { token: S.waiter, body: { enabled: true } })).status, 403);
  ok(await t.call('PUT', '/api/merchant/tables/dine-in', { token: S.owner, body: { enabled: true } }));
});

test('merchant adds tables; each gets its own QR code and link; names are unique', async () => {
  S.t5 = ok(await t.call('POST', '/api/merchant/tables', { token: S.owner, body: { label: 'T5', area: 'Window', seats: 4 } }), 201).table;
  S.t7 = ok(await t.call('POST', '/api/merchant/tables', { token: S.owner, body: { label: 'T7', area: 'Outdoor', seats: 6 } }), 201).table;
  assert.match(S.t5.qr_code, /^[A-Za-z0-9_-]{12}$/);
  assert.notEqual(S.t5.qr_code, S.t7.qr_code);
  assert.equal(S.t5.qr_link, `https://t.me/zak_test_bot?startapp=tbl_${S.t5.qr_code}`);
  assert.equal(S.t5.qr_token_hash, undefined, 'hash is not sent');
  assert.equal((await t.call('POST', '/api/merchant/tables', { token: S.owner, body: { label: 'T5' } })).status, 409);
  assert.equal((await t.call('POST', '/api/merchant/tables', { token: S.waiter, body: { label: 'T9' } })).status, 403, 'waiter cannot change set-up');
});

test('QR card is a real, scannable QR code holding the table link', async () => {
  const r = await t.call('GET', `/api/merchant/tables/${S.t5.id}/qr.svg`, { token: S.owner });
  assert.equal(r.status, 200);
  assert.match(r.text, /^<svg/);
  assert.match(r.text, />T5</);
  assert.match(r.text, /Green Leaf Café/);
  // The QR inside must be exactly what the qrcode library makes for this link (high error correction: the logo sits on top).
  const expected = await QRCode.toString(S.t5.qr_link, { type: 'svg', errorCorrectionLevel: 'H', margin: 0 });
  assert.match(r.text, /aria-label="Zak"|viewBox="0 0 512 512"/, 'Zak logo in the middle');
  const pathOf = (svg) => svg.match(/<path[^>]*stroke="#000000"[^>]*d="([^"]+)"/)[1];
  assert.equal(pathOf(r.text), pathOf(expected));
  const sheet = await t.call('GET', '/api/merchant/tables/qr-cards', { token: S.owner });
  assert.equal(sheet.status, 200);
  assert.equal((sheet.text.match(/class="card"/g) || []).length, 2, 'one card per table');
  assert.match(sheet.text, /@page \{ size: A4/);
});

test('guest scans: sees café, table and menu (needs Telegram)', async () => {
  assert.equal((await t.call('GET', `/api/tables/${S.t5.qr_code}`)).status, 401);
  const v = ok(await t.call('GET', `/api/tables/${S.t5.qr_code}`, { tma: guest }));
  assert.equal(v.shop.name, 'Green Leaf Café');
  assert.equal(v.table.label, 'T5');
  assert.deepEqual(v.menu.map((m) => m.name), ['Cappuccino', 'Chocolate cake']);
  assert.equal(v.bill, null);
  assert.equal((await t.call('GET', '/api/tables/not-a-real-code', { tma: guest })).status, 404);
});

test('guest orders rounds; prices come from the menu; both rounds on one bill', async () => {
  const r1 = ok(await t.call('POST', `/api/tables/${S.t5.qr_code}/orders`, { tma: guest,
    body: { items: [{ product_id: 9001, quantity: 2 }, { product_id: 9002, quantity: 1 }], note: 'less sugar', price_cents: 1 } }), 201);
  assert.equal(r1.order.subtotal_cents, 2 * 5500 + 7000);
  const r2 = ok(await t.call('POST', `/api/tables/${S.t5.qr_code}/orders`, { tma: guest2, body: { items: [{ product_id: 9001, quantity: 1 }] } }), 201);
  assert.equal(r2.bill_cents, 18000 + 5500, 'second guest at the same table adds to the same bill');
  S.o1 = r1.order.id; S.o2 = r2.order.id;
  const sold = await t.call('POST', `/api/tables/${S.t5.qr_code}/orders`, { tma: guest, body: { items: [{ product_id: 9002, quantity: 5 }] } });
  assert.equal(sold.status, 409);
  assert.equal(sold.body.sold_out[0].available, 1);
});

test('live tables show the new orders; waiter moves them through the kitchen', async () => {
  let live = ok(await t.call('GET', '/api/merchant/tables/live', { token: S.waiter }));
  const t5 = live.tables.find((x) => x.label === 'T5');
  assert.equal(t5.state, 'new');
  assert.equal(Number(t5.bill_cents), 23500);
  assert.equal(t5.orders.length, 2);
  assert.equal(t5.orders[0].customer_note, 'less sugar');
  for (const o of [S.o1, S.o2]) {
    ok(await t.call('POST', `/api/merchant/tables/orders/${o}/status`, { token: S.waiter, body: { status: 'preparing' } }));
    ok(await t.call('POST', `/api/merchant/tables/orders/${o}/status`, { token: S.waiter, body: { status: 'served' } }));
  }
  assert.equal((await t.call('POST', `/api/merchant/tables/orders/${S.o1}/status`, { token: S.waiter, body: { status: 'preparing' } })).status, 409, 'cannot go back');
  live = ok(await t.call('GET', '/api/merchant/tables/live', { token: S.waiter }));
  assert.equal(live.tables.find((x) => x.label === 'T5').state, 'served');
});

test('call waiter / ask for the bill appear once; bill needs an order', async () => {
  assert.equal((await t.call('POST', `/api/tables/${S.t7.qr_code}/calls`, { tma: guest, body: { kind: 'bill' } })).status, 409);
  ok(await t.call('POST', `/api/tables/${S.t5.qr_code}/calls`, { tma: guest, body: { kind: 'waiter' } }), 201);
  ok(await t.call('POST', `/api/tables/${S.t5.qr_code}/calls`, { tma: guest, body: { kind: 'waiter' } }), 201);
  ok(await t.call('POST', `/api/tables/${S.t5.qr_code}/calls`, { tma: guest, body: { kind: 'bill' } }), 201);
  const live = ok(await t.call('GET', '/api/merchant/tables/live', { token: S.owner }));
  assert.deepEqual(live.calls.map((c) => c.kind).sort(), ['bill', 'waiter']);
  assert.equal(live.tables.find((x) => x.label === 'T5').state, 'bill');
  ok(await t.call('POST', `/api/merchant/tables/calls/${live.calls.find((c) => c.kind === 'waiter').id}/done`, { token: S.waiter }));
});

test('paid: table is free again, calls cleared, payment saved in history', async () => {
  const r = ok(await t.call('POST', `/api/merchant/tables/${S.t5.id}/close`, { token: S.waiter, body: {} }));
  assert.equal(r.paid_cents, 23500);
  const live = ok(await t.call('GET', '/api/merchant/tables/live', { token: S.owner }));
  assert.equal(live.tables.find((x) => x.label === 'T5').state, 'free');
  assert.equal(live.calls.length, 0);
  assert.equal((await t.call('POST', `/api/merchant/tables/${S.t5.id}/close`, { token: S.owner, body: {} })).status, 409);
  const { rows } = await t.pool.query(`SELECT actor_name, summary FROM activity_log WHERE action = 'dine_in.paid'`);
  assert.match(rows[0].summary, /Table T5 paid 23,500 Ks/);
  assert.ok(rows[0].actor_name, 'who took the payment is recorded');
});

test('"Make new code": the old card stops working, the new one works', async () => {
  const old = S.t5.qr_code;
  const fresh = ok(await t.call('POST', `/api/merchant/tables/${S.t5.id}/qr/rotate`, { token: S.owner })).table;
  assert.notEqual(fresh.qr_code, old);
  assert.equal((await t.call('GET', `/api/tables/${old}`, { tma: guest })).status, 404);
  ok(await t.call('GET', `/api/tables/${fresh.qr_code}`, { tma: guest }));
});

test('a table turned off, or another shop’s merchant, cannot be used', async () => {
  ok(await t.call('PATCH', `/api/merchant/tables/${S.t7.id}`, { token: S.owner, body: { active: false } }));
  assert.equal((await t.call('GET', `/api/tables/${S.t7.qr_code}`, { tma: guest })).status, 404);
  await t.pool.query(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at)
                      VALUES (903, 'merchant', 'othershop', '+959555093', 'x', 'Other', 'active', now())`);
  await t.pool.query(`INSERT INTO merchants (id, account_id, handle, name, pickup_code) VALUES (91, 903, 'othershop', 'Other', 'pc91')`);
  const other = await createSession(t.pool, 903, 1);
  assert.equal((await t.call('GET', `/api/merchant/tables/${S.t5.id}/qr.svg`, { token: other })).status, 404);
  assert.equal((await t.call('POST', `/api/merchant/tables/${S.t5.id}/qr/rotate`, { token: other })).status, 404);
});
