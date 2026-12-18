// Master Dashboard live map and categories.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';

let t;
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const q = (sql, p) => t.pool.query(sql, p);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES
    (1, 'merchant', 'cafe', '+100000001', 'x', 'A', 'active'), (2, 'merchant', 'fashion', '+100000002', 'x', 'B', 'active'),
    (3, 'merchant', 'pending', '+100000003', 'x', 'C', 'active'), (4, 'delivery', 'rider1', '+100000004', 'x', 'Kyaw Min', 'active'),
    (5, 'delivery', 'rider2', '+100000005', 'x', 'Hidden Rider', 'active'), (6, 'delivery', 'rider3', '+100000006', 'x', 'Old Position', 'active')`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, category, verification_status, shop_latitude, shop_longitude, is_open) VALUES
    (1, 1, 'greenleaf', 'Green Leaf Café', 'p1', 'Café & restaurant', 'approved', 21.9800, 96.0900, TRUE),
    (2, 2, 'goldenthread', 'Golden Thread', 'p2', 'Fashion', 'approved', 21.9750, 96.0840, FALSE),
    (3, 3, 'notyet', 'Not Approved', 'p3', 'Fashion', 'pending', 21.9700, 96.0800, TRUE)`);
  await q(`INSERT INTO delivery_partners (id, account_id, verification_status, is_online, share_live_location, last_latitude, last_longitude, last_location_at) VALUES
    (1, 4, 'approved', TRUE, TRUE, 21.9761, 96.0849, now() - interval '1 minute'),
    (2, 5, 'approved', TRUE, FALSE, 21.9, 96.1, now()),
    (3, 6, 'approved', TRUE, TRUE, 21.9, 96.1, now() - interval '5 hours')`);
  await q(`INSERT INTO customers (id, telegram_user_id, full_name) VALUES (1, 1001, 'Aung Kyaw'), (2, 1002, 'Mia')`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'LAT', 'Iced latte', 6500, 100), (2, 2, 'SCF', 'Silk scarf', 34000, 10)`);
  const order = async (m, cust, lat, lng, pid, qty, price, ago = '10 minutes') => {
    const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, latitude, longitude,
                                     delivery_window, payment_method, subtotal_cents, delivery_fee_cents, total_cents, status, created_at)
                                   VALUES ($1, $2, 'X', '+959', '45 Lotus Rd', $3, $4, 'asap', 'cod', $5, 0, $5, 'placed', now() - $6::interval) RETURNING id`,
    [m, cust, lat, lng, qty * price, ago]);
    await q('INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)', [o.id, pid, pid === 1 ? 'Iced latte' : 'Silk scarf', price, qty]);
  };
  await order(1, 1, 21.97612, 96.08493, 1, 2, 6500);
  await order(1, 2, 21.97638, 96.08471, 1, 1, 6500);      // same ~100 m square as the first
  await order(2, 1, 21.9900, 96.1000, 2, 1, 34000);
  await order(2, 1, 21.9900, 96.1000, 2, 5, 34000, '3 days');  // outside the 1-hour window
  await q(`INSERT INTO deliveries (merchant_id, delivery_partner_id, tracking_code, customer_name, customer_phone, address_text, goods_description, status)
           VALUES (1, 1, 'T1', 'X', '+959', 'Rd', 'Latte', 'picked_up')`);
});
after(async () => { await t.close(); });

test('map: approved shops, riders sharing a recent position, customer areas without names', async () => {
  assert.equal((await t.call('GET', '/api/admin/map')).status, 401);
  const m = ok(await t.call('GET', '/api/admin/map?hours=1', { admin: true }));
  assert.deepEqual(m.merchants.map((x) => [x.name, x.online, x.sales]), [['Green Leaf Café', true, 2], ['Golden Thread', false, 1]]);
  assert.deepEqual(m.delivery_people.map((d) => [d.name, d.state]), [['Kyaw Min', 'on_delivery']], 'hidden and old positions are left out');
  assert.equal(m.customer_areas.length, 2);
  assert.deepEqual([m.customer_areas[0].latitude, m.customer_areas[0].longitude, m.customer_areas[0].orders, m.customer_areas[0].top_category],
    [21.976, 96.085, 2, 'Café & restaurant']);
  assert.equal(JSON.stringify(m.customer_areas).includes('Aung'), false);
  assert.equal(JSON.stringify(m.customer_areas).includes('Lotus'), false);
  assert.deepEqual(m.counts, { merchants_online: 1, delivery_on_duty: 1, delivery_on_delivery: 1, customer_orders: 3 });
});

test('categories: most popular first; offer counts; top products; window changes the ranking', async () => {
  const c = ok(await t.call('GET', '/api/admin/categories?hours=1', { admin: true }));
  assert.deepEqual(c.categories.map((x) => [x.rank, x.category, x.merchants, x.products, x.transactions, x.units]),
    [[1, 'Café & restaurant', 1, 1, 2, 3], [2, 'Fashion', 1, 1, 1, 1]]);
  assert.equal(c.most_popular.category, 'Café & restaurant');
  assert.equal(c.categories[0].share_pct, 66.7);
  assert.deepEqual(c.top_products.map((p) => [p.name, p.units]), [['Iced latte', 3], ['Silk scarf', 1]]);
  const week = ok(await t.call('GET', '/api/admin/categories?hours=168', { admin: true }));
  assert.equal(week.most_popular.category, 'Fashion', 'same number of sales (2 each) → higher amount wins');
  assert.equal(week.categories.find((x) => x.category === 'Fashion').units, 6);
  assert.equal((await t.call('GET', '/api/admin/categories?hours=0', { admin: true })).status, 400);
});
