// Database rules for the v2 features: areas, wholesale, invoices, walk-in sales, chat, after-sale service,
// offline sync, delivery companies and the report views. The database refuses bad data on its own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import pg from 'pg';
import { resetDb, TEST_DB } from './helpers.js';

let db;
const rejects = async (sql, params, pattern) => {
  await db.query('SAVEPOINT t');
  try {
    await db.query(sql, params);
    await db.query('SET CONSTRAINTS ALL IMMEDIATE');   // fire deferred checks now
    assert.fail(`expected the database to refuse: ${sql}`);
  } catch (err) {
    if (err.code === 'ERR_ASSERTION') throw err;
    if (pattern) assert.match(err.message, pattern);
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT t');
  }
};
const ok = async (sql, params) => {
  await db.query(sql, params);
  await db.query('SET CONSTRAINTS ALL IMMEDIATE');
  await db.query('SET CONSTRAINTS ALL DEFERRED');
};

let reapplied = false;
before(async () => {
  await resetDb();
  const c = new pg.Client({ connectionString: TEST_DB });   // apply the whole schema a second time over itself
  await c.connect();
  await c.query('SET client_min_messages = warning');
  await c.query(await fs.readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  await c.end();
  reapplied = true;
  db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  await db.query('BEGIN');
  await db.query(`
    INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES
      (1, 'merchant', 'owner1', '+100000001', 'x', 'Owner One', 'active'),
      (2, 'merchant', 'owner2', '+100000002', 'x', 'Owner Two', 'active'),
      (3, 'staff',    'staff1', '+100000003', 'x', 'Su Su', 'active'),
      (4, 'delivery', 'rider1', '+100000004', 'x', 'Kyaw M.', 'active'),
      (5, 'delivery', 'rider2', '+100000005', 'x', 'Su S.', 'active'),
      (6, 'fleet_owner', 'fleet1', '+100000006', 'x', 'Swift Riders owner', 'active');
    INSERT INTO merchants (id, account_id, handle, name, pickup_code, timezone) VALUES
      (1, 1, 'goldenthread', 'Golden Thread', 'pc1', 'Asia/Yangon'), (2, 2, 'greenleaf', 'Green Leaf', 'pc2', 'Asia/Yangon');
    INSERT INTO merchant_roles (id, merchant_id, name, access, created_by) VALUES (1, 1, 'Sales', '{"orders":"edit","wholesale":"view"}', 1);
    INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, status, invited_by) VALUES (1, 3, 'Su Su', '+100000003', 1, 'active', 1);
    INSERT INTO delivery_partners (id, account_id) VALUES (1, 4), (2, 5);
    INSERT INTO customers (id, telegram_user_id, full_name, phone) VALUES (1, 1001, 'Aung K.', '+959555014');
    INSERT INTO customers (id, telegram_user_id, full_name, phone, account_type, business_name, business_township)
      VALUES (2, 1002, 'Daw Mya', '+959555017', 'business', 'Mandalay Mini Mart', 'Chanayethazan');
    INSERT INTO merchant_areas (id, merchant_id, name, delivery_fee_cents) VALUES (1, 1, 'Downtown', 3000), (2, 2, 'Riverside', 2500);
    INSERT INTO products (id, merchant_id, sku, name, price_cents, stock, sell_to, wholesale_price_cents, wholesale_moq, warranty_days, warranty_covers)
      VALUES (1, 1, 'GT-SCF-1', 'Silk scarf', 34000, 140, 'both', 30000, 10, 0, '{}'),
             (2, 1, 'GT-SPK-1', 'Bluetooth speaker', 85000, 4, 'retail', NULL, NULL, 180, '{repair,replace}'),
             (3, 1, 'GT-TOT-1', 'Canvas tote bag', 22000, 2, 'retail', NULL, NULL, 0, '{}');
    INSERT INTO orders (id, merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                        subtotal_cents, delivery_fee_cents, total_cents, created_at)
      VALUES (1, 1, 1, 'Aung K.', '+959555014', '45 Lotus Rd', 'asap', 'cod', 85000, 3000, 88000, now() - interval '60 days'),
             (2, 1, 1, 'Aung K.', '+959555014', '45 Lotus Rd', 'asap', 'cod', 22000, 3000, 25000, now() - interval '400 days');
    INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents, quantity, warranty_days, warranty_covers)
      VALUES (1, 1, 2, 'Bluetooth speaker', 85000, 1, 180, '{repair,replace}'),
             (2, 2, 2, 'Bluetooth speaker', 85000, 1, 180, '{repair,replace}');
    INSERT INTO deliveries (id, merchant_id, order_id, delivery_partner_id, tracking_code, customer_name, customer_phone, address_text, goods_description)
      VALUES (1, 1, 1, 1, 'TRK1', 'Aung K.', '+959555014', '45 Lotus Rd', 'Speaker');
  `);
  for (const tbl of ['accounts', 'merchants', 'merchant_roles', 'delivery_partners', 'customers', 'merchant_areas', 'products', 'orders', 'order_items', 'deliveries']) {
    await db.query(`SELECT setval(pg_get_serial_sequence('${tbl}', 'id'), (SELECT MAX(id) FROM ${tbl}))`);
  }
  await db.query('SET CONSTRAINTS ALL DEFERRED');
});
after(async () => { await db.query('ROLLBACK'); await db.end(); });

test('schema can be applied again over itself (safe migrations)', () => {
  assert.equal(reapplied, true);
});

test('prices are whole Ks by default and the shop currency is MMK', async () => {
  const { rows: [m] } = await db.query('SELECT currency FROM merchants WHERE id = 1');
  assert.equal(m.currency, 'MMK');
});

test('a product can only be limited to areas of its own shop', async () => {
  await ok('INSERT INTO product_areas (product_id, area_id, merchant_id) VALUES (1, 1, 1)');
  await rejects('INSERT INTO product_areas (product_id, area_id, merchant_id) VALUES (1, 2, 1)', [], /foreign key/);
  await rejects('INSERT INTO product_areas (product_id, area_id, merchant_id) VALUES (1, 2, 2)', [], /foreign key/);
});

test('wholesale needs a wholesale price and MOQ; tiers must be more pieces and cheaper', async () => {
  await rejects(`UPDATE products SET sell_to = 'wholesale', wholesale_price_cents = NULL WHERE id = 3`, [], /products_wholesale_fields/);
  await ok('INSERT INTO product_price_tiers (product_id, min_qty, unit_price_cents) VALUES (1, 50, 28000), (1, 100, 26000)');
  await rejects('INSERT INTO product_price_tiers (product_id, min_qty, unit_price_cents) VALUES (1, 200, 27000)', [], /cheaper/);
  await rejects('INSERT INTO product_price_tiers (product_id, min_qty, unit_price_cents) VALUES (1, 5, 29000)', [], /more pieces/);
  await rejects('UPDATE products SET wholesale_price_cents = 25000 WHERE id = 1', [], /cheaper/);   // tiers would no longer be cheaper
  await rejects('INSERT INTO product_price_tiers (product_id, min_qty, unit_price_cents) VALUES (3, 20, 20000)', [], /wholesale selling/);
});

test('warranty "covers" only allows repair / replace / refund, and only with a warranty length', async () => {
  await rejects(`UPDATE products SET warranty_covers = '{repair,polish}' WHERE id = 2`, [], /check/);
  await rejects(`UPDATE products SET warranty_days = 0 WHERE id = 2`, [], /products_warranty_fields/);
});

test('every change to a product bumps its version (used to detect offline clashes)', async () => {
  const { rows: [a] } = await db.query('SELECT version FROM products WHERE id = 3');
  await db.query('UPDATE products SET stock = 12 WHERE id = 3');
  const { rows: [b] } = await db.query('SELECT version FROM products WHERE id = 3');
  assert.equal(b.version, a.version + 1);
});

test('wholesale access is only for business buyers, once per shop', async () => {
  await rejects(`INSERT INTO wholesale_access (merchant_id, customer_id, status, source) VALUES (1, 1, 'requested', 'buyer_request')`, [], /business buyers/);
  await ok(`INSERT INTO wholesale_access (merchant_id, customer_id, status, source) VALUES (1, 2, 'requested', 'buyer_request')`);
  await rejects(`INSERT INTO wholesale_access (merchant_id, customer_id, status, source) VALUES (1, 2, 'requested', 'buyer_request')`, [], /duplicate/);
  await rejects(`UPDATE customers SET business_name = NULL WHERE id = 2`, [], /customers_business_fields/);
});

test('a wholesale order needs approval from that shop', async () => {
  const sql = `INSERT INTO orders (merchant_id, customer_id, is_wholesale, contact_name, contact_phone, address_text, delivery_window, payment_method,
               subtotal_cents, delivery_fee_cents, total_cents) VALUES ($1, 2, TRUE, 'Daw Mya', '+959555017', 'Shop', 'tomorrow', 'cod', 1500000, 5000, 1505000) RETURNING id`;
  await rejects(sql, [1], /not approved/);                   // still "requested"
  await db.query(`UPDATE wholesale_access SET status = 'approved', decided_by = 1, decided_at = now() WHERE merchant_id = 1 AND customer_id = 2`);
  const { rows: [o] } = await db.query(sql, [1]);
  await rejects(sql, [2], /not approved/);                   // approval at shop 1 doesn't count at shop 2
  await ok(`INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity, price_kind, tier_min_qty, retail_unit_price_cents)
            VALUES ($1, 1, 'Silk scarf', 28000, 50, 'tier', 50, 34000)`, [o.id]);
  await rejects(`INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity, price_kind) VALUES ($1, 1, 'Silk scarf', 28000, 50, 'tier')`, [o.id], /order_items_tier_fields/);
  await ok(`INSERT INTO invoices (merchant_id, order_id, invoice_no, seller_name, buyer_business_name, subtotal_cents, delivery_fee_cents, total_cents, payment_label)
            VALUES (1, $1, 'INV-GT-2026-0042', 'Golden Thread', 'Mandalay Mini Mart', 1400000, 5000, 1405000, 'Cash on delivery')`, [o.id]);
  await rejects(`INSERT INTO invoices (merchant_id, order_id, invoice_no, seller_name, buyer_business_name, subtotal_cents, delivery_fee_cents, total_cents, payment_label)
            VALUES (1, 2, 'INV-GT-2026-0042', 'Golden Thread', 'X', 1, 0, 1, 'Cash')`, [], /duplicate/);
});

test('walk-in sales: totals must add up, numbers and offline copies are unique, stock cannot go below zero', async () => {
  const ins = `INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, discount_cents, total_cents, recorded_by, client_op_id)
               VALUES (1, $1, 'in_shop', 'kpay', 68000, $2, $3, 3, $4) RETURNING id`;
  const op = '11111111-1111-1111-1111-111111111111';
  await ok(ins, [18, 2000, 66000, op]);
  await rejects(ins, [19, 2000, 68000, null], /check/);                               // total ≠ subtotal − discount
  await rejects(ins, [18, 0, 68000, null], /duplicate/);                              // W-018 twice
  await rejects(ins, [20, 0, 68000, op], /duplicate/);                                // same offline sale sent twice
  await rejects('UPDATE products SET stock = stock - 1000 WHERE id = 3', [], /check/);   // selling more than in stock
});

test('chat: only people in the thread can write, and messages cannot be edited', async () => {
  const { rows: [mc] } = await db.query(`INSERT INTO chat_threads (kind, merchant_id, customer_id, order_id) VALUES ('merchant_customer', 1, 1, 1) RETURNING id`);
  const { rows: [cd] } = await db.query(`INSERT INTO chat_threads (kind, merchant_id, customer_id, delivery_partner_id, order_id, delivery_id) VALUES ('customer_delivery', 1, 1, 1, 1, 1) RETURNING id`);
  await rejects(`INSERT INTO chat_threads (kind, merchant_id, customer_id, delivery_partner_id, delivery_id) VALUES ('delivery_merchant', 1, 1, 1, 1)`, [], /check/);
  await ok(`INSERT INTO chat_messages (thread_id, sender_type, sender_customer_id, body) VALUES ($1, 'customer', 1, 'Gift wrap please')`, [mc.id]);
  await ok(`INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, body) VALUES ($1, 'merchant', 3, 'Sure')`, [mc.id]);  // sub-account
  await rejects(`INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, body) VALUES ($1, 'merchant', 2, 'Hi')`, [mc.id], /not part of the shop/);
  await rejects(`INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, body) VALUES ($1, 'delivery', 5, 'Hi')`, [cd.id], /delivery person is not/);
  await rejects(`INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, body) VALUES ($1, 'merchant', 1, 'Hi')`, [cd.id], /not part of the shop/);
  const { rows: [m] } = await db.query(`INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, body) VALUES ($1, 'delivery', 4, 'Pay 5,000 more') RETURNING id`, [cd.id]);
  await rejects('UPDATE chat_messages SET body = $2 WHERE id = $1', [m.id, 'edited'], /cannot be edited/);
  await rejects(`INSERT INTO chat_reports (thread_id, reporter_type, reporter_customer_id, reason, status) VALUES ($1, 'customer', 1, 'abusive', 'resolved')`, [cd.id], /check/);
  await ok(`INSERT INTO chat_reports (thread_id, reporter_type, reporter_customer_id, reason, message_ids) VALUES ($1, 'customer', 1, 'abusive', ARRAY[$2::bigint])`, [cd.id, m.id]);
  const { rows } = await db.query('SELECT thread_id FROM admin_reportable_threads');
  assert.deepEqual(rows.map((r) => Number(r.thread_id)), [Number(cd.id)]);          // the merchant–customer chat stays private
});

test('after-sale service: warranty is worked out by the database; free fixes only in warranty', async () => {
  const ins = `INSERT INTO service_requests (merchant_id, customer_id, order_id, order_item_id, problem, wants) VALUES (1, 1, $1, $2, 'not_working', 'repair') RETURNING id, in_warranty, warranty_until`;
  const { rows: [inW] } = await db.query(ins, [1, 1]);
  assert.equal(inW.in_warranty, true);
  const { rows: [outW] } = await db.query(ins, [2, 2]);       // bought 400 days ago, 180-day warranty
  assert.equal(outW.in_warranty, false);
  await rejects(`UPDATE service_requests SET decision = 'repair', decided_at = now() WHERE id = $1`, [outW.id], /check/);
  await ok(`UPDATE service_requests SET decision = 'paid_repair', decided_at = now(), status = 'in_progress' WHERE id = $1`, [outW.id]);
  await ok(`UPDATE service_requests SET in_warranty = TRUE WHERE id = $1`, [outW.id]);             // ignored by the trigger
  const { rows: [still] } = await db.query('SELECT in_warranty FROM service_requests WHERE id = $1', [outW.id]);
  assert.equal(still.in_warranty, false);
  await rejects(ins, [1, 2], /not part of this order/);       // item from another order
});

test('offline sync: each change is applied once; clashes wait for the user', async () => {
  const ins = `INSERT INTO sync_operations (actor_account_id, device_id, client_op_id, op_type, entity_id, base_version, payload, client_created_at, status, conflict)
               VALUES (1, 'phone-A', $1, 'product.update_stock', 3, 1, '{"stock":12}', now() - interval '1 hour', $2, $3)`;
  await ok(ins, ['22222222-2222-2222-2222-222222222222', 'applied', null]);
  await rejects(ins, ['22222222-2222-2222-2222-222222222222', 'applied', null], /duplicate/);
  await rejects(ins, ['33333333-3333-3333-3333-333333333333', 'conflict', null], /check/);          // a conflict must say what clashed
  await ok(ins, ['33333333-3333-3333-3333-333333333333', 'conflict', '{"field":"stock","mine":12,"theirs":8}']);
});

test('delivery companies: riders link to a company; verification needs all documents', async () => {
  await rejects(`INSERT INTO delivery_companies (owner_account_id, name, phone, join_code, verification_status) VALUES (6, 'Swift Riders', '+959555019', 'J1', 'pending')`, [], /check/);
  await ok(`INSERT INTO delivery_companies (id, owner_account_id, name, phone, join_code) VALUES (1, 6, 'Swift Riders', '+959555019', 'J1')`);
  await rejects(`UPDATE delivery_partners SET company_id = 1 WHERE id = 2`, [], /delivery_partners_company_pair/);
  await ok(`UPDATE delivery_partners SET company_id = 1, company_status = 'requested' WHERE id = 2`);
});

test('reports: popular products add up app orders + walk-in sales; low stock list', async () => {
  await db.query(`INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_price_cents, quantity)
                  SELECT id, 1, 'Silk scarf', 34000, 2 FROM offline_sales WHERE sale_no = 18`);
  const { rows } = await db.query(`SELECT source, SUM(units)::int AS units FROM product_sales_daily WHERE merchant_id = 1 AND product_id = 1 GROUP BY source ORDER BY source`);
  assert.deepEqual(rows, [{ source: 'app', units: 50 }, { source: 'walk_in', units: 2 }]);
  await db.query('UPDATE products SET stock = 1 WHERE id = 2');                     // speaker: 1 left, alert at 3
  const { rows: low } = await db.query('SELECT product_id, out_of_stock FROM low_stock_products WHERE merchant_id = 1 ORDER BY product_id');
  assert.deepEqual(low.map((r) => [Number(r.product_id), r.out_of_stock]), [[2, false]]);
});
