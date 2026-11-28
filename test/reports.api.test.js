// Transaction reports for authorities: transaction numbers, frozen report data, printing, QR check, revoking.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startApp, JPEG } from './helpers.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const refuses = async (sql, params, pattern) => {
  await assert.rejects(t.pool.query(sql, params), (err) => { if (pattern) assert.match(err.message, pattern); return true; });
};

before(async () => {
  t = await startApp();
  const q = (sql, p) => t.pool.query(sql, p);
  await fs.writeFile(path.join(t.config.uploadDir, 'licence.jpg'), JPEG);
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'goldenthread', '+959555010', 'x', 'Daw Khin Myo', 'active', now()),
    (2, 'delivery', 'rider214', '+959555021', 'x', 'Kyaw Min', 'active', now()),
    (3, 'staff', 'komin', '+959555022', 'x', 'Ko Min', 'active', now())`);
  await q(`INSERT INTO files (id, account_id, kind, storage_key, mime_type, size_bytes, sha256) VALUES
    (1, 1, 'business_license', 'licence.jpg', 'image/jpeg', ${JPEG.length}, 'h1'),
    (2, 2, 'delivery_proof', 'missing-on-disk.jpg', 'image/jpeg', 10, 'h2')`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, timezone, license_number, license_expiry, license_file_id,
             registration_number, shop_address, shop_latitude, shop_longitude, verification_status, verification_decided_at, owner_id_last4)
           VALUES (1, 1, 'goldenthread', 'Golden Thread Boutique', 'pc1', 'Asia/Yangon', 'LIC-55821', '2027-12-31', 1,
             'REG-104477', '12 Pearl St, Chanayethazan', 21.9750, 96.0840, 'approved', now() - interval '60 days', '4821')`);
  await q(`INSERT INTO delivery_partners (id, account_id, id_number_last4, verification_status) VALUES (1, 2, '7719', 'approved')`);
  await q(`INSERT INTO customers (id, telegram_user_id, telegram_username, full_name, phone) VALUES (1, 5512908714, 'aungk', 'Aung Kyaw', '+959555014')`);
  await q(`INSERT INTO products (id, merchant_id, sku, gtin, name, price_cents, stock, warranty_days) VALUES
    (1, 1, 'GT-SCF-IND-0034', '4901234567894', 'Silk scarf – Indigo', 34000, 10, 7), (2, 1, 'GT-BAG-TOT-0012', NULL, 'Canvas tote bag', 22000, 10, 0)`);
  const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, latitude, longitude,
             delivery_window, payment_method, customer_note, subtotal_cents, delivery_fee_cents, total_cents, status)
           VALUES (1, 1, 'Aung Kyaw', '+959555014', '45 Lotus Rd, Apt 2A', 21.9760, 96.0850, 'asap', 'cod', 'Call before arriving', 56000, 3000, 59000, 'delivered')
           RETURNING id, txn_no, created_at`);
  S.order = o;
  await q(`INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity, warranty_days) VALUES
    ($1, 1, 'Silk scarf – Indigo', 34000, 1, 7), ($1, 2, 'Canvas tote bag', 22000, 1, 0)`, [o.id]);
  await q(`INSERT INTO handbacks (id, merchant_id, delivery_partner_id, cash_due_cents, status, cash_received_cents, confirmed_at, confirmed_by_account_id)
           VALUES (1, 1, 1, 59000, 'confirmed', 59000, now(), 3)`);
  await q(`INSERT INTO deliveries (id, merchant_id, order_id, delivery_partner_id, tracking_code, customer_name, customer_phone, address_text,
             latitude, longitude, goods_description, cod_amount_cents, status, picked_up_at, pickup_latitude, pickup_longitude,
             delivered_at, delivered_latitude, delivered_longitude, proof_photo_file_id, cod_method, cod_collected_cents, handback_id)
           VALUES (2041, 1, $1, 1, 'TRK2041', 'Aung Kyaw', '+959555014', '45 Lotus Rd', 21.9760, 96.0850, '2 items', 59000, 'delivered',
             now() - interval '2 hours', 21.9750, 96.0840, now() - interval '90 minutes', 21.97607, 96.08496, 2, 'cash', 59000, 1)`, [o.id]);
  await q(`INSERT INTO delivery_events (delivery_id, actor, actor_account_id, type, created_at) VALUES
    (2041, 'delivery', 2, 'picked_up', now() - interval '2 hours'), (2041, 'delivery', 2, 'delivered', now() - interval '90 minutes')`);
  await q(`INSERT INTO activity_log (merchant_id, actor_type, actor_account_id, actor_name, category, action, entity_type, entity_id, summary)
           VALUES (1, 'staff', 3, 'Ko Min (Manager)', 'orders', 'order.confirmed', 'order', $1, 'Confirmed order')`, [o.id]);
  // Chats about this transaction (and one that is not about it).
  await q(`INSERT INTO chat_threads (id, kind, merchant_id, customer_id, delivery_partner_id, order_id, delivery_id) VALUES
    (1, 'merchant_customer', 1, 1, NULL, $1, NULL), (2, 'customer_delivery', 1, 1, 1, $1, 2041),
    (3, 'delivery_merchant', 1, NULL, 1, NULL, 2041), (4, 'merchant_customer', 1, 1, NULL, NULL, NULL)`, [o.id]);
  const msg = async (thread, type, sender, body, extra = {}) => (await q(
    `INSERT INTO chat_messages (thread_id, sender_type, sender_account_id, sender_customer_id, kind, body, latitude, longitude, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() - $9::interval) RETURNING id`,
    [thread, type, type === 'customer' ? null : sender, type === 'customer' ? sender : null, extra.kind ?? 'text', body,
      extra.lat ?? null, extra.lng ?? null, extra.ago ?? '3 hours'])).rows[0].id;
  await msg(1, 'customer', 1, 'Gift wrap please', { ago: '4 hours' });
  await msg(1, 'merchant', 1, 'Sure, gift wrap is free', { ago: '230 minutes' });
  await msg(2, 'delivery', 2, 'Picked up, 15 minutes', { ago: '110 minutes' });
  S.badMsg = await msg(2, 'delivery', 2, 'You must pay 5,000 Ks more for waiting', { ago: '95 minutes' });
  await msg(2, 'customer', 1, 'That is not in the order', { ago: '94 minutes' });
  await msg(3, 'delivery', 2, 'At the shop', { kind: 'location', lat: 21.975, lng: 96.084, ago: '2 hours' });
  await msg(4, 'customer', 1, 'Question about another day', { ago: '1 hour' });
  await q(`INSERT INTO chat_reports (thread_id, reporter_type, reporter_customer_id, reason, message_ids) VALUES (2, 'customer', 1, 'abusive', ARRAY[$1::bigint])`, [S.badMsg]);
});
after(async () => { await t.close(); });

test('every order gets a transaction number that never changes', async () => {
  assert.match(S.order.txn_no, /^TXN-\d{4}-\d{2}-\d{6}$/);
  assert.ok(S.order.txn_no.endsWith(String(S.order.id).padStart(6, '0')));
  await refuses('UPDATE orders SET txn_no = $2 WHERE id = $1', [S.order.id, 'TXN-HACKED'], /never change/);
});

test('report data: everything in one snapshot, distance from address worked out, ID numbers last 4 only', async () => {
  const { rows: [{ s }] } = await t.pool.query('SELECT transaction_snapshot($1) AS s', [S.order.id]);
  assert.equal(s.transaction.txn_no, S.order.txn_no);
  assert.equal(s.merchant.license_number, 'LIC-55821');
  assert.equal(s.merchant.registration_number, 'REG-104477');
  assert.equal(s.customer.address, '45 Lotus Rd, Apt 2A');
  assert.deepEqual(s.items.map((i) => [i.sku, i.amount]), [['GT-SCF-IND-0034', 34000], ['GT-BAG-TOT-0012', 22000]]);
  assert.equal(s.delivery.rider_name, 'Kyaw Min');
  assert.equal(s.delivery.rider_id_last4, '7719');
  assert.ok(s.delivery.delivered_m_from_address < 15, `delivered ${s.delivery.delivered_m_from_address} m away`);
  assert.equal(s.delivery.handback.confirmed_by, 'Ko Min');
  assert.deepEqual(s.timeline.map((e) => e.what).sort(), ['Confirmed order', 'delivered', 'picked_up']);
  assert.equal(JSON.stringify(s).includes('id_number_enc'), false);
});

test('report data includes every chat about this transaction, complete, with reported messages marked', async () => {
  const { rows: [{ s }] } = await t.pool.query('SELECT transaction_snapshot($1) AS s', [S.order.id]);
  assert.deepEqual(s.chats.map((c) => [c.kind, c.messages.length, Number(c.reports)]),
    [['merchant_customer', 2, 0], ['customer_delivery', 3, 1], ['delivery_merchant', 1, 0]], 'the chat about another day is not included');
  const cd = s.chats[1];
  assert.deepEqual(cd.messages.map((m) => [m.sender, m.sender_type, m.reported]),
    [['Kyaw Min', 'delivery', false], ['Kyaw Min', 'delivery', true], ['Aung Kyaw', 'customer', false]]);
  assert.equal(s.chats[2].messages[0].kind, 'location');
  assert.equal(s.related.chat_reports, 1);
});

test('admin makes a report for an authority; it is logged in the shop history', async () => {
  assert.equal((await t.call('POST', '/api/admin/reports', { body: { txn_no: S.order.txn_no } })).status, 401);
  const bad = await t.call('POST', '/api/admin/reports', { admin: true, body: { txn_no: S.order.txn_no, prepared_by: 'Admin Aye' } });
  assert.equal(bad.status, 400, 'authority and case reference are required');
  const { report } = ok(await t.call('POST', '/api/admin/reports', { admin: true,
    body: { txn_no: S.order.txn_no.toLowerCase(), authority_name: 'Chanayethazan Police Station', case_reference: 'CASE-2026-118', prepared_by: 'Admin Aye' } }), 201);
  assert.match(report.report_no, /^RPT-\d{4}-\d{4}$/);
  assert.match(report.fingerprint_sha256, /^[0-9a-f]{64}$/);
  assert.match(report.verify_url, new RegExp(`/api/reports/verify/${report.verify_code}$`));
  S.report = report;
  const { rows } = await t.pool.query(`SELECT actor_type, actor_name, summary FROM activity_log WHERE action = 'report.printed'`);
  assert.deepEqual([rows[0].actor_type, rows[0].actor_name], ['admin', 'Admin Aye (admin)']);
  assert.match(rows[0].summary, /CASE-2026-118/);
});

test('printed page: one A4 page with numbers, licence, registration, pictures, map and a real QR', async () => {
  const r = await t.call('GET', `/api/admin/reports/${S.report.report_no}/print`, { admin: true });
  assert.equal(r.status, 200);
  for (const s of [S.order.txn_no, S.report.report_no, 'LIC-55821', 'REG-104477', 'Golden Thread Boutique', 'Aung Kyaw', '45 Lotus Rd',
    'GT-SCF-IND-0034', '59,000 Ks', 'Kyaw Min', '••••7719', 'Chanayethazan Police Station', 'CASE-2026-118', 'size: A4', 'Location plot']) {
    assert.ok(r.text.includes(s), `print page shows ${s}`);
  }
  if (process.env.DUMP_REPORT) await fs.writeFile(process.env.DUMP_REPORT, r.text);   // to look at the page in a browser
  assert.ok(r.text.includes('data:image/jpeg;base64,'), 'licence picture is embedded');
  for (const s of ['7 · Chats about this transaction', 'Annex A · Chat record', 'Gift wrap please', 'You must pay 5,000 Ks more for waiting',
    'Location shared · 21.975', 'Shop ↔ customer', 'Customer ↔ delivery person', 'Delivery person ↔ shop', 'reported 1×', 'End of chat record · 6 messages']) {
    assert.ok(r.text.includes(s), `report shows ${s}`);
  }
  assert.equal(r.text.includes('Question about another day'), false, 'unrelated chat is not printed');
  assert.ok(r.text.includes('no picture'), 'a missing picture is shown as missing, not broken');
  assert.equal(r.text.includes('REVOKED'), false);
});

test('the QR on the paper says genuine — without showing personal data; unknown codes are refused', async () => {
  const v = ok(await t.call('GET', `/api/reports/verify/${S.report.verify_code}`));
  assert.deepEqual([v.genuine, v.status, v.report_no, v.txn_no], [true, 'valid', S.report.report_no, S.order.txn_no]);
  assert.equal(JSON.stringify(v).includes('Aung'), false);
  assert.equal((await t.call('GET', '/api/reports/verify/AAAAAAAAAAAAAAAAAAAAAAAA')).status, 404);
});

test('a printed report is frozen: later edits to the order do not change it; it cannot be edited or deleted', async () => {
  await t.pool.query(`UPDATE orders SET customer_note = 'changed later' WHERE id = $1`, [S.order.id]);
  const { report } = ok(await t.call('GET', `/api/admin/reports/${S.report.report_no}`, { admin: true }));
  assert.equal(report.snapshot.transaction.customer_note, 'Call before arriving');
  await refuses(`UPDATE authority_reports SET snapshot = '{}' WHERE id = $1`, [S.report.id], /cannot be changed/);
  await refuses(`UPDATE authority_reports SET case_reference = 'X' WHERE id = $1`, [S.report.id], /cannot be changed/);
  await refuses('DELETE FROM authority_reports WHERE id = $1', [S.report.id], /cannot be deleted/);
  await refuses(`INSERT INTO authority_reports (report_no, order_id, txn_no, authority_name, case_reference, prepared_by, snapshot, fingerprint_sha256, verify_code)
                 VALUES ('RPT-2026-9999', $1, 'TXN-WRONG', 'Police', 'C1', 'Admin', '{}', repeat('a', 64), 'abcdefghijklmnopqrstuvwx')`, [S.order.id], /does not match/);
});

test('revoking: the QR then says revoked, the printout is stamped, and it can only be revoked once', async () => {
  ok(await t.call('POST', `/api/admin/reports/${S.report.report_no}/revoke`, { admin: true, body: { reason: 'Printed for the wrong case', admin_name: 'Admin Aye' } }));
  const v = ok(await t.call('GET', `/api/reports/verify/${S.report.verify_code}`));
  assert.deepEqual([v.genuine, v.status], [false, 'revoked']);
  assert.equal((await t.call('POST', `/api/admin/reports/${S.report.report_no}/revoke`, { admin: true, body: { reason: 'again', admin_name: 'Admin Aye' } })).status, 409);
  await refuses(`UPDATE authority_reports SET revoke_reason = 'other' WHERE id = $1`, [S.report.id], /cannot be changed/);
  const p = await t.call('GET', `/api/admin/reports/${S.report.report_no}/print`, { admin: true });
  assert.ok(p.text.includes('REVOKED'));
  const list = ok(await t.call('GET', `/api/admin/reports?txn_no=${S.order.txn_no}`, { admin: true }));
  assert.equal(list.reports.length, 1);
  assert.equal(list.reports[0].snapshot, undefined, 'list does not send the full data');
});
