// Transaction history timeline: every sale with its steps, sorted into ongoing / processing / done.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, initData } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const q = (sql, p) => t.pool.query(sql, p);
const guest = initData({ id: 990001, first_name: 'Thida', last_name: 'W.' });
const feed = (qs = '') => t.call('GET', `/api/merchant/transactions${qs}`, { token: S.owner });
const all = (body) => body.days.flatMap((d) => d.transactions);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'greenleaf', '+959555190', 'x', 'Daw Aye', 'active', now()), (2, 'staff', 'barista', '+959555191', 'x', 'Ko Barista', 'active', now()),
    (3, 'staff', 'viewer', '+959555192', 'x', 'Ma Hla', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, verification_status, timezone, takeaway_enabled)
           VALUES (1, 1, 'greenleaf', 'Green Leaf Café', 'pc1', 'Café & restaurant', 'approved', 'Asia/Yangon', true)`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES (1, 1, 'Barista', '{"orders":"edit"}', 1), (2, 1, 'Stock only', '{"products":"edit"}', 1)`);
  await q(`INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES
    (1, 2, 'Ko Barista', '+959555191', 1, 'active', 1), (1, 3, 'Ma Hla', '+959555192', 2, 'active', 1)`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'LAT', 'Iced latte', 6500, 50)`);
  S.owner = await createSession(t.pool, 1, 1);
  S.barista = await createSession(t.pool, 2, 1);
  S.viewer = await createSession(t.pool, 3, 1);
});
after(async () => { await t.close(); });

test('a new takeaway is "ongoing"; each step the shop takes is written with who and when', async () => {
  const o = ok(await t.call('POST', '/api/shops/greenleaf/takeaway', { tma: guest, body: { items: [{ product_id: 1, quantity: 2 }] } }), 201).order;
  S.ta = o;
  let f = ok(await feed());
  assert.deepEqual(f.counts, { all: 1, ongoing: 1, processing: 0, done: 0 });
  let x = all(f)[0];
  assert.deepEqual([x.ref, x.type, x.stage, x.who, x.pickup_code], [o.txn_no, 'takeaway', 'ongoing', 'Thida W.', 'A01']);
  assert.equal(x.now, 'Next: Preparing');
  assert.deepEqual(x.steps.map((s) => [s.step, s.done]), [['placed', true], ['preparing', false], ['ready', false], ['picked_up', false]]);
  assert.equal(x.steps[0].who, 'Customer');

  ok(await t.call('POST', `/api/merchant/takeaway/${o.id}/status`, { token: S.barista, body: { status: 'preparing' } }));
  ok(await t.call('POST', `/api/merchant/takeaway/${o.id}/status`, { token: S.barista, body: { status: 'ready' } }));
  x = all(ok(await feed('?stage=processing')))[0];
  assert.equal(x.stage, 'processing');
  assert.deepEqual(x.progress, { done: 3, total: 4 });
  assert.deepEqual(x.steps.slice(1, 3).map((s) => [s.title, s.who]), [['Preparing', 'Ko Barista'], ['Ready · customer told', 'Ko Barista']]);

  ok(await t.call('POST', `/api/merchant/takeaway/${o.id}/status`, { token: S.owner, body: { status: 'picked_up', pickup_code: 'A01', paid_method: 'cash' } }));
  x = all(ok(await feed('?stage=done')))[0];
  assert.deepEqual([x.stage, x.outcome, x.now], ['done', 'completed', 'Picked up · code checked']);
  assert.deepEqual(x.steps.at(-1).details, { paid_method: 'cash' });
  assert.equal(x.steps.at(-1).who, 'Daw Aye');
});

test('delivery on credit (wholesale): stays "processing" after delivery until the credit is paid', async () => {
  const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                                   subtotal_cents, delivery_fee_cents, total_cents, credit_due_date)
                                 VALUES (1, 'Mandalay Mini Mart', '+959777000', 'No. 5, 78th St', 'asap', 'credit', 1405000, 0, 1405000, current_date + 7)
                                 RETURNING id, txn_no`);
  await q(`UPDATE orders SET is_wholesale = true WHERE id = $1`, [o.id]).catch(() => {});   // wholesale needs approval; type falls back to delivery
  let x = all(ok(await feed(`?q=${o.txn_no}`)))[0];
  assert.equal(x.stage, 'ongoing');
  assert.equal(x.steps.at(-1).step, 'credit_paid', 'credit adds a "Credit paid" step at the end');
  await q(`UPDATE orders SET status = 'confirmed' WHERE id = $1`, [o.id]);
  await q(`UPDATE orders SET status = 'out_for_delivery' WHERE id = $1`, [o.id]);
  await q(`UPDATE orders SET status = 'delivered' WHERE id = $1`, [o.id]);
  x = all(ok(await feed(`?q=${o.txn_no}`)))[0];
  assert.deepEqual([x.stage, x.now], ['processing', 'Next: Credit paid']);
  ok(await t.call('POST', `/api/merchant/inventory/credits/order/${o.id}/settle`, { token: S.owner, body: { method: 'bank' } }));
  const one = ok(await t.call('GET', `/api/merchant/transactions/order/${o.id}`, { token: S.owner })).transaction;
  assert.equal(one.stage, 'done');
  assert.deepEqual(one.steps.map((s) => s.step), ['placed', 'confirmed', 'out_for_delivery', 'delivered', 'credit_paid']);
  assert.deepEqual([one.steps.at(-1).who, one.steps.at(-1).details], ['Daw Aye', { method: 'bank' }]);
  assert.equal(one.steps[1].who, 'Automatic', 'changed with no person named');
});

test('walk-in sales and cancelled orders; filters by type, stage, search and day; counts per stage', async () => {
  await q(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by, sold_at)
           VALUES (1, 19, 'in_shop', 'cash', 77500, 77500, 2, now() - interval '10 minutes')`);
  const { rows: [c] } = await q(`INSERT INTO orders (merchant_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                                   subtotal_cents, delivery_fee_cents, total_cents) VALUES (1, 'Ko Zaw', '+959777001', 'X', 'asap', 'cod', 42000, 0, 42000) RETURNING id`);
  await q(`UPDATE orders SET status = 'cancelled' WHERE id = $1`, [c.id]);

  const f = ok(await feed());
  assert.deepEqual(f.counts, { all: 4, ongoing: 0, processing: 0, done: 4 });
  const w = all(ok(await feed('?type=walk_in')));
  assert.deepEqual(w.map((x) => [x.ref, x.who, x.stage, x.now, x.steps[0].who]), [['W-019', 'In shop', 'done', 'Sold in shop', 'Ko Barista']]);
  const cx = all(ok(await feed('?q=Ko%20Zaw')))[0];
  assert.deepEqual([cx.outcome, cx.now, cx.steps.length], ['cancelled', 'Cancelled', 2], 'no steps left to come after a cancel');
  const today = f.days[0];
  assert.equal(today.count, 4);
  assert.equal(today.total_cents, 13000 + 1405000 + 77500, 'cancelled money is not counted in the day total');
  assert.equal(all(ok(await feed('?from=2001-01-01&to=2001-01-02'))).length, 0);
  assert.equal((await feed('?stage=paused')).status, 400);
  assert.equal((await feed('?from=yesterday')).status, 400);
});

test('paging with limit and before; staff without order access cannot see the history', async () => {
  const p1 = ok(await feed('?limit=2'));
  assert.equal(all(p1).length, 2);
  assert.ok(p1.next_before);
  const p2 = ok(await feed(`?limit=2&before=${encodeURIComponent(p1.next_before)}`));
  assert.equal(all(p2).length, 2);
  assert.equal(new Set([...all(p1), ...all(p2)].map((x) => x.ref)).size, 4);
  assert.equal((await t.call('GET', '/api/merchant/transactions', { token: S.viewer })).status, 403);
});

test('the history can not be changed or deleted, even directly in the database', async () => {
  await assert.rejects(q(`UPDATE transaction_steps SET at = now() - interval '1 day'`), /append-only/);
  await assert.rejects(q(`DELETE FROM transaction_steps`), /append-only/);
});
