// After-sale service rules: shop locations, spare parts stock per location, reservations,
// customer location, and everything recorded in the shop ↔ customer chat by the database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { resetDb, TEST_DB } from './helpers.js';

let db;
const rejects = async (sql, params, pattern) => {
  await db.query('SAVEPOINT t');
  try {
    await db.query(sql, params);
    assert.fail(`expected the database to refuse: ${sql}`);
  } catch (err) {
    if (err.code === 'ERR_ASSERTION') throw err;
    if (pattern) assert.match(err.message, pattern);
  } finally {
    await db.query('ROLLBACK TO SAVEPOINT t');
  }
};
const chat = async () => (await db.query(`SELECT body, payload->>'type' AS type FROM chat_messages WHERE thread_id = 1 AND kind = 'event' ORDER BY id`)).rows;
const stock = async (part, loc) => (await db.query('SELECT quantity, reserved FROM spare_part_stock WHERE part_id = $1 AND location_id = $2', [part, loc])).rows[0];

before(async () => {
  await resetDb();
  db = new pg.Client({ connectionString: TEST_DB });
  await db.connect();
  await db.query('BEGIN');
  await db.query(`
    INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status) VALUES
      (1, 'merchant', 'owner1', '+100000001', 'x', 'Owner One', 'active'),
      (2, 'merchant', 'owner2', '+100000002', 'x', 'Owner Two', 'active');
    INSERT INTO merchants (id, account_id, handle, name, pickup_code) VALUES (1, 1, 'luckyphones', 'Lucky Phones', 'pc1'), (2, 2, 'other', 'Other', 'pc2');
    INSERT INTO customers (id, telegram_user_id, full_name, phone) VALUES (1, 1001, 'Aung K.', '+959555014'), (2, 1002, 'Mia T.', '+959555020');
    INSERT INTO products (id, merchant_id, sku, name, price_cents, stock, warranty_days, warranty_covers)
      VALUES (1, 1, 'SPK-1', 'Bluetooth speaker', 85000, 10, 180, '{repair,replace}'), (2, 2, 'X-1', 'Other thing', 1000, 1, 0, '{}');
    INSERT INTO orders (id, merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                        subtotal_cents, delivery_fee_cents, total_cents, created_at)
      VALUES (1, 1, 1, 'Aung K.', '+959555014', '45 Lotus Rd', 'asap', 'cod', 85000, 3000, 88000, now() - interval '60 days');
    INSERT INTO order_items (id, order_id, product_id, product_name, unit_price_cents, quantity, warranty_days, warranty_covers)
      VALUES (1, 1, 1, 'Bluetooth speaker', 85000, 1, 180, '{repair,replace}');
    INSERT INTO shop_locations (id, merchant_id, name, kind, address, latitude, longitude) VALUES
      (1, 1, 'Downtown shop', 'shop', '12 Pearl St', 21.9750, 96.0840),
      (2, 1, 'Warehouse · Pyigyidagun', 'warehouse', 'Plot 7', 21.9300, 96.1100),
      (3, 1, 'Riverside service point', 'service_point', '3 Strand Rd', 21.9900, 96.0600),
      (4, 2, 'Other shop', 'shop', NULL, 21.9700, 96.0800);
    INSERT INTO spare_parts (id, merchant_id, part_no, name, price_cents) VALUES (1, 1, 'SP-CHG-21', 'Charging port board', 15000), (2, 2, 'SP-X', 'Other part', 1);
    INSERT INTO spare_part_stock (part_id, location_id, merchant_id, quantity) VALUES (1, 1, 1, 3), (1, 2, 1, 0), (1, 3, 1, 1);
    INSERT INTO chat_threads (id, kind, merchant_id, customer_id, order_id) VALUES (1, 'merchant_customer', 1, 1, 1), (2, 'merchant_customer', 1, 2, NULL);
    INSERT INTO files (id, customer_id, kind, storage_key, mime_type, size_bytes, sha256) VALUES (1, 1, 'service_video', 'k1', 'video/mp4', 10, 'h');
  `);
});
after(async () => { await db.query('ROLLBACK'); await db.end(); });

test('parts, stock and locations must all belong to the same shop', async () => {
  await rejects('INSERT INTO spare_part_stock (part_id, location_id, merchant_id, quantity) VALUES (1, 4, 1, 5)', [], /foreign key/);
  await rejects('INSERT INTO spare_part_stock (part_id, location_id, merchant_id, quantity) VALUES (2, 1, 1, 5)', [], /foreign key/);
  await rejects('INSERT INTO spare_part_products (part_id, product_id, merchant_id) VALUES (1, 2, 1)', [], /foreign key/);
  await db.query('INSERT INTO spare_part_products (part_id, product_id, merchant_id) VALUES (1, 1, 1)');
});

test('nearest shop location to the customer comes first', async () => {
  const { rows } = await db.query('SELECT location_id, distance_km FROM shop_locations_near(1, 21.9760, 96.0850)');
  assert.deepEqual(rows.map((r) => Number(r.location_id)), [1, 3, 2]);
  assert.ok(Number(rows[0].distance_km) < 1);
});

test('the request records the customer location; the chat must be this shop ↔ this customer', async () => {
  const ins = `INSERT INTO service_requests (id, merchant_id, customer_id, order_id, order_item_id, problem, description, wants,
                 location_source, customer_address_text, customer_latitude, customer_longitude, chat_thread_id)
               VALUES (31, 1, 1, 1, 1, 'not_working', 'Stopped charging after 2 months', 'repair', $1, '45 Lotus Rd', $2, 96.0850, $3)`;
  await rejects(ins, ['gps', null, 1], /service_requests_location_fields/);   // GPS without coordinates
  await rejects(ins, ['gps', 21.9760, 2], /this shop and this customer/);      // someone else's chat
  await db.query(ins, ['gps', 21.9760, 1]);
  const msgs = await chat();
  assert.deepEqual(msgs.map((m) => m.type), ['service.opened', 'service.location', 'service.warranty']);
  assert.match(msgs[0].body, /S-031 opened · not working · wants repair · “Stopped charging/);
  assert.match(msgs[2].body, /✓ in warranty until/);
});

test('reserving a part holds stock; you cannot reserve more than is there', async () => {
  await db.query(`INSERT INTO service_request_parts (request_id, merchant_id, part_id, location_id, created_by) VALUES (31, 1, 1, 3, 1)`);
  assert.deepEqual(await stock(1, 3), { quantity: 1, reserved: 1 });
  await rejects(`INSERT INTO service_request_parts (request_id, merchant_id, part_id, location_id, created_by) VALUES (31, 1, 1, 3, 1)`, [], /spare_part_stock_enough/);
  await rejects(`INSERT INTO service_request_parts (request_id, merchant_id, part_id, location_id, created_by) VALUES (31, 1, 1, 2, 1)`, [], /spare_part_stock_enough/); // warehouse has 0
  await rejects(`INSERT INTO service_request_parts (request_id, merchant_id, part_id, location_id, created_by, status) VALUES (31, 1, 1, 1, 1, 'used')`, [], /reserved first/);
  const { rows: [a] } = await db.query('SELECT available FROM spare_part_availability WHERE part_id = 1 AND location_id = 3');
  assert.equal(a.available, 0);
});

test('using a part takes it out of stock; releasing gives it back; no going back afterwards', async () => {
  const { rows: [r] } = await db.query(`INSERT INTO service_request_parts (request_id, merchant_id, part_id, location_id, created_by) VALUES (31, 1, 1, 1, 1) RETURNING id`);
  assert.deepEqual(await stock(1, 1), { quantity: 3, reserved: 1 });
  await db.query(`UPDATE service_request_parts SET status = 'used' WHERE id = $1`, [r.id]);
  assert.deepEqual(await stock(1, 1), { quantity: 2, reserved: 0 });
  await rejects(`UPDATE service_request_parts SET status = 'released' WHERE id = $1`, [r.id], /already used/);
  await db.query(`UPDATE service_request_parts SET status = 'released' WHERE request_id = 31 AND location_id = 3`);
  assert.deepEqual(await stock(1, 3), { quantity: 1, reserved: 0 });
});

test('photos, assigned location, decision and status all appear in the chat by themselves', async () => {
  await db.query('INSERT INTO service_request_files (request_id, file_id) VALUES (31, 1)');
  await db.query(`UPDATE service_requests SET service_location_id = 1 WHERE id = 31`);
  await db.query(`UPDATE service_requests SET decision = 'repair', decided_at = now(), status = 'in_progress', merchant_message = 'Pickup tomorrow' WHERE id = 31`);
  const types = (await chat()).map((m) => m.type);
  assert.deepEqual(types, ['service.opened', 'service.location', 'service.warranty',
    'service.part_reserved', 'service.part_reserved', 'service.part_used', 'service.part_released',
    'service.file', 'service.location_assigned', 'service.decision', 'service.status']);
  await rejects(`UPDATE service_requests SET service_location_id = 4 WHERE id = 31`, [], /foreign key/);   // another shop's location
});

test('the automatic chat notes are read-only like every other message', async () => {
  await rejects(`UPDATE chat_messages SET body = 'changed' WHERE thread_id = 1 AND kind = 'event'`, [], /cannot be edited/);
  await rejects(`INSERT INTO chat_messages (thread_id, sender_type, kind, body) VALUES (1, 'system', 'event', 'no payload')`, [], /chat_messages_event_payload/);
});
