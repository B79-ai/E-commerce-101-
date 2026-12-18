// End-to-end API test: one shop's whole life, run in order against a real database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, initData, JPEG, PDF } from './helpers.js';

let t; // { call, otps, pool, close }
const S = {}; // shared state between steps

before(async () => { t = await startApp(); });
after(async () => { await t.close(); });

const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const upload = async (token, kind, buf = JPEG, type = 'image/jpeg') =>
  ok(await t.call('POST', `/api/files?kind=${kind}`, { token, raw: buf, type }), 201).file.id;

async function signupAndVerify(role, username, phone) {
  const r = ok(await t.call('POST', '/api/accounts/signup', { body: { role, username, phone, password: 'secret-pass-1', full_name: username } }), 201);
  const code = t.otps.at(-1).code;
  const v = ok(await t.call('POST', '/api/accounts/verify-otp', { body: { account_id: r.account.id, code, latitude: 16.8, longitude: 96.15, location_accuracy_m: 15 } }));
  return { id: r.account.id, token: v.token };
}

test('health check', async () => {
  ok(await t.call('GET', '/health'));
});

test('sign up: wrong OTP is refused and counted, right OTP verifies and stores GPS', async () => {
  const r = ok(await t.call('POST', '/api/accounts/signup', { body: { role: 'merchant', username: 'GoldenThread', phone: '+95 9 555 0001', email: 'Shop@Example.com', password: 'secret-pass-1', full_name: 'Owner' } }), 201);
  assert.equal(r.account.username, 'goldenthread');
  assert.equal(r.account.phone, '+959555 0001'.replace(/\s/g, ''));
  const bad = await t.call('POST', '/api/accounts/verify-otp', { body: { account_id: r.account.id, code: '000000' } });
  const code = t.otps.at(-1).code;
  if (code !== '000000') {
    assert.equal(bad.status, 400);
    assert.equal(bad.body.attempts_left, 4);
  }
  const before = await t.call('POST', '/api/accounts/login', { body: { login: 'goldenthread', password: 'secret-pass-1' } });
  assert.equal(before.status, 403, 'cannot log in before OTP');
  const v = ok(await t.call('POST', '/api/accounts/verify-otp', { body: { account_id: r.account.id, code, latitude: 16.8, longitude: 96.15 } }));
  assert.ok(v.token);
  const { rows: [a] } = await t.pool.query('SELECT signup_latitude, password_hash FROM accounts WHERE id = $1', [r.account.id]);
  assert.equal(a.signup_latitude, 16.8);
  assert.match(a.password_hash, /^scrypt\$/, 'password stored hashed');
  S.owner = { id: r.account.id, token: v.token };
});

test('sign up: duplicate username / phone are refused with a clear message', async () => {
  const r = await t.call('POST', '/api/accounts/signup', { body: { role: 'merchant', username: 'goldenthread', phone: '+959555000999', password: 'secret-pass-1', full_name: 'X' } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /username/i);
});

test('log in with username, email or phone; wrong password locks after 5 tries', async () => {
  for (const login of ['goldenthread', 'shop@example.com', '+959 555 0001']) {
    ok(await t.call('POST', '/api/accounts/login', { body: { login, password: 'secret-pass-1' } }));
  }
  ok(await t.call('POST', '/api/accounts/signup', { body: { role: 'merchant', username: 'locktest', phone: '+959555000777', password: 'secret-pass-1', full_name: 'L' } }), 201);
  await t.pool.query(`UPDATE accounts SET phone_verified_at = now(), status = 'active' WHERE username = 'locktest'`);
  for (let i = 0; i < 5; i += 1) assert.equal((await t.call('POST', '/api/accounts/login', { body: { login: 'locktest', password: 'wrong' } })).status, 401);
  assert.equal((await t.call('POST', '/api/accounts/login', { body: { login: 'locktest', password: 'secret-pass-1' } })).status, 429, 'locked even with the right password');
});

test('routes are protected by role', async () => {
  assert.equal((await t.call('GET', '/api/merchant/shop')).status, 401);
  assert.equal((await t.call('GET', '/api/merchant/shop', { token: 'not-a-token' })).status, 401);
  assert.equal((await t.call('GET', '/api/admin/verifications', { token: S.owner.token })).status, 401, 'merchant token is not admin');
  S.rider = await signupAndVerify('delivery', 'rider214', '+959555000214');
  assert.equal((await t.call('GET', '/api/merchant/shop', { token: S.rider.token })).status, 403, 'delivery cannot use merchant API');
  assert.equal((await t.call('GET', '/api/delivery/me', { token: S.owner.token })).status, 403, 'merchant cannot use delivery API');
});

test('merchant: shop setup and verification (license + registration + GPS + payout)', async () => {
  const shop = ok(await t.call('PUT', '/api/merchant/shop', { token: S.owner.token, body: { name: 'Golden Thread Boutique', handle: 'goldenthread', delivery_fee_cents: 300 } })).shop;
  assert.ok(shop.pickup_code);
  S.pickup = shop.pickup_code;
  const lic = await upload(S.owner.token, 'business_license');
  const reg = await upload(S.owner.token, 'company_registration', PDF, 'application/pdf');
  // A file uploaded as the wrong kind is refused
  const wrong = await t.call('PUT', '/api/merchant/verification', { token: S.owner.token, body: {
    license_number: 'BL-1', license_expiry: '2030-01-01', license_file_id: reg, registration_number: 'R-1', registration_file_id: reg,
    shop_address: '12 Pearl St', latitude: 16.8, longitude: 96.15, payout_provider: 'Bank', payout_account: '1234567890' } });
  assert.equal(wrong.status, 400);
  // Fake file content is refused
  const fake = await t.call('POST', '/api/files?kind=business_license', { token: S.owner.token, raw: Buffer.from('not an image'), type: 'image/jpeg' });
  assert.equal(fake.status, 400);
  const v = ok(await t.call('PUT', '/api/merchant/verification', { token: S.owner.token, body: {
    license_number: 'BL-1', license_expiry: '2030-01-01', license_file_id: lic, registration_number: 'R-1', registration_file_id: reg,
    shop_address: '12 Pearl St', latitude: 16.8, longitude: 96.15, payout_provider: 'Bank', payout_account: '1234 5678 90' } }));
  assert.equal(v.shop.verification_status, 'pending');
  assert.equal(v.shop.payout_account_last4, '7890');
  assert.equal(v.shop.payout_account_enc, undefined, 'encrypted payout never sent to the app');
  const { rows: [m] } = await t.pool.query('SELECT payout_account_enc FROM merchants WHERE handle = $1', ['goldenthread']);
  assert.ok(!m.payout_account_enc.includes('1234'), 'payout account stored encrypted');
});

test('admin: review shows decrypted details; approve unlocks the shop', async () => {
  const q = ok(await t.call('GET', '/api/admin/verifications', { admin: true }));
  const m = q.merchants.find((x) => x.handle === 'goldenthread');
  assert.equal(m.payout_account, '1234 5678 90');
  ok(await t.call('POST', `/api/admin/merchants/${m.id}/verification`, { admin: true, body: { decision: 'approve' } }));
  assert.equal((await t.call('POST', `/api/admin/merchants/${m.id}/verification`, { admin: true, body: { decision: 'approve' } })).status, 404, 'cannot decide twice');
});

test('delivery: verification with ID card, admin approval', async () => {
  const front = await upload(S.rider.token, 'id_card_front');
  const back = await upload(S.rider.token, 'id_card_back');
  const p = ok(await t.call('PUT', '/api/delivery/verification', { token: S.rider.token, body: {
    verification_type: 'id_card', id_number: '12/ABC(N)123456', id_front_file_id: front, id_back_file_id: back,
    base_address: '7 Station Rd', latitude: 16.81, longitude: 96.16 } })).partner;
  assert.equal(p.id_number_last4, '3456');
  assert.equal(p.id_number_enc, undefined);
  assert.equal((await t.call('POST', '/api/delivery/pickup/scan', { token: S.rider.token, body: { pickup_code: S.pickup } })).status, 403, 'not approved yet');
  ok(await t.call('POST', `/api/admin/delivery-partners/${p.id}/verification`, { admin: true, body: { decision: 'approve' } }));
});

test('products: custom SKU, generated SKU + identity number, duplicate SKU refused', async () => {
  const a = ok(await t.call('POST', '/api/merchant/products', { token: S.owner.token, body: { name: 'Silk scarf', sku: 'gt-scf-1', price_cents: 3400, stock: 5 } }), 201).product;
  assert.equal(a.sku, 'GT-SCF-1');
  assert.match(a.product_code, /^PRD-\d{6}$/);
  const b = ok(await t.call('POST', '/api/merchant/products', { token: S.owner.token, body: { name: 'Tote bag', price_cents: 2200, stock: 2 } }), 201).product;
  assert.equal(b.sku_source, 'generated');
  assert.match(b.sku, /^GOL-\d{4}$/);
  assert.equal((await t.call('POST', '/api/merchant/products', { token: S.owner.token, body: { name: 'Dup', sku: 'GT-SCF-1', price_cents: 1 } })).status, 409);
  S.scarf = a; S.tote = b;
});

test('customer: browse & search, bad Telegram signature refused', async () => {
  S.tg = initData({ id: 777001, first_name: 'Aung', username: 'aungk' });
  const r = ok(await t.call('GET', '/api/shops/goldenthread/products?q=scarf', { tma: S.tg }));
  assert.deepEqual(r.products.map((p) => p.name), ['Silk scarf']);
  assert.equal((await t.call('GET', '/api/shops/goldenthread/products', { tma: S.tg.replace(/hash=[0-9a-f]+/, 'hash=' + '0'.repeat(64)) })).status, 401);
  assert.equal((await t.call('GET', '/api/shops/goldenthread/products', { tma: initData({ id: 1 }, { authDate: 1000 }) })).status, 401, 'old initData refused');
  const me = await t.call('GET', '/api/me', { tma: S.tg });
  assert.equal(me.status, 404);
  assert.equal(me.body.prefill.full_name, 'Aung');
});

test('customer: order saves details, prices come from the database, stock goes down', async () => {
  const o = ok(await t.call('POST', '/api/orders', { tma: S.tg, body: {
    shop: 'goldenthread',
    items: [{ product_id: S.scarf.id, quantity: 1, price_cents: 1 }, { product_id: S.tote.id, quantity: 1 }],
    contact: { full_name: 'Aung K.', phone: '+959555014200', phone_source: 'telegram' },
    address: { address_text: '45 Lotus Rd', latitude: 16.82, longitude: 96.17 },
    delivery_window: 'today_evening', payment_method: 'cod', note: 'Call before arriving' } }), 201).order;
  assert.equal(o.subtotal_cents, 5600, 'client price ignored');
  assert.equal(o.total_cents, 5900);
  assert.equal(o.customer_note, 'Call before arriving');
  const me = ok(await t.call('GET', '/api/me', { tma: S.tg }));
  assert.equal(me.customer.phone, '+959555014200');
  assert.equal(me.addresses.length, 1);
  assert.equal(me.addresses[0].is_default, true);
  const { rows } = await t.pool.query('SELECT name, stock FROM products ORDER BY id');
  assert.deepEqual(rows.map((r) => r.stock), [4, 1]);
  S.order = o;
  // Too many: refused, nothing changes
  const tooMany = await t.call('POST', '/api/orders', { tma: S.tg, body: { shop: 'goldenthread', items: [{ product_id: S.tote.id, quantity: 5 }],
    contact: { full_name: 'Aung K.', phone: '+959555014200' }, address: { address_id: me.addresses[0].id }, delivery_window: 'asap', payment_method: 'cod' } });
  assert.equal(tooMany.status, 409);
  assert.equal(tooMany.body.out_of_stock[0].available, 1);
});

test('merchant sees the order with the comment; books delivery with COD amount', async () => {
  const orders = ok(await t.call('GET', '/api/merchant/orders', { token: S.owner.token })).orders;
  assert.equal(orders[0].customer_note, 'Call before arriving');
  const d = ok(await t.call('POST', '/api/merchant/deliveries', { token: S.owner.token, body: { order_id: S.order.id, merchant_note: 'Fragile' } }), 201).delivery;
  assert.equal(d.cod_amount_cents, 5900);
  assert.equal(d.customer_note, 'Call before arriving');
  assert.equal((await t.call('POST', '/api/merchant/deliveries', { token: S.owner.token, body: { order_id: S.order.id } })).status, 409, 'one delivery per order');
  S.delivery = d;
  // a second, manual delivery that will fail
  S.delivery2 = ok(await t.call('POST', '/api/merchant/deliveries', { token: S.owner.token, body: {
    customer_name: 'Ko Zaw', customer_phone: '+959555000300', address_text: '30 Bridge St', goods_description: 'Socks', cod_amount_cents: 4200 } }), 201).delivery;
});

test('public tracking link shows status but no phone numbers', async () => {
  const r = ok(await t.call('GET', `/api/track/${S.delivery.tracking_code}`));
  assert.equal(r.delivery.status, 'created');
  assert.ok(!JSON.stringify(r).includes('5550142'));
});

test('delivery: scan merchant QR → list; pick up; double pickup refused', async () => {
  const scan = ok(await t.call('POST', '/api/delivery/pickup/scan', { token: S.rider.token, body: { pickup_code: S.pickup } }));
  assert.equal(scan.deliveries.length, 2);
  assert.equal(scan.cod_total_cents, 5900 + 4200);
  assert.equal((await t.call('POST', '/api/delivery/pickup/scan', { token: S.rider.token, body: { pickup_code: 'wrong' } })).status, 404);
  ok(await t.call('POST', '/api/delivery/pickup/confirm', { token: S.rider.token, body: { pickup_code: S.pickup, delivery_ids: [S.delivery.id, S.delivery2.id] } }));
  assert.equal((await t.call('POST', '/api/delivery/pickup/confirm', { token: S.rider.token, body: { pickup_code: S.pickup, delivery_ids: [S.delivery.id] } })).status, 409);
});

test('delivery: completing needs photo proof AND exact COD with proof', async () => {
  const proof = await upload(S.rider.token, 'delivery_proof');
  const codProof = await upload(S.rider.token, 'cod_proof');
  const noCod = await t.call('POST', `/api/delivery/deliveries/${S.delivery.id}/complete`, { token: S.rider.token, body: { proof_photo_file_id: proof } });
  assert.equal(noCod.status, 400);
  const wrongAmount = await t.call('POST', `/api/delivery/deliveries/${S.delivery.id}/complete`, { token: S.rider.token, body: {
    proof_photo_file_id: proof, cod_method: 'cash', cod_collected_cents: 5000, cod_proof_file_id: codProof } });
  assert.equal(wrongAmount.status, 400);
  const d = ok(await t.call('POST', `/api/delivery/deliveries/${S.delivery.id}/complete`, { token: S.rider.token, body: {
    proof_photo_file_id: proof, proof_comment: 'Handed over', cod_method: 'cash', cod_collected_cents: 5900, cod_proof_file_id: codProof } })).delivery;
  assert.equal(d.status, 'delivered');
  const { rows: [o] } = await t.pool.query('SELECT status FROM orders WHERE id = $1', [S.order.id]);
  assert.equal(o.status, 'delivered');
  ok(await t.call('POST', `/api/delivery/deliveries/${S.delivery2.id}/fail`, { token: S.rider.token, body: { reason: 'Not home, 3 calls' } }));
  // merchant can open the proof photo; another merchant cannot
  assert.equal((await t.call('GET', `/api/files/${proof}`, { token: S.owner.token })).status, 200);
  const other = await signupAndVerify('merchant', 'othershop', '+959555000888');
  assert.equal((await t.call('GET', `/api/files/${proof}`, { token: other.token })).status, 404);
});

test('hand back: cash due is calculated; merchant confirms; report is queued for both', async () => {
  const h = ok(await t.call('POST', '/api/delivery/handbacks', { token: S.rider.token, body: { pickup_code: S.pickup } }), 201);
  assert.equal(h.handback.cash_due_cents, 5900);
  assert.equal(h.handback.parcels_returned, 1);
  const c = ok(await t.call('POST', `/api/merchant/handbacks/${h.handback.id}/confirm`, { token: S.owner.token, body: { cash_received_cents: 5900 } }));
  assert.equal(c.report.status, 'confirmed');
  const { rows } = await t.pool.query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'handback_report'`);
  assert.equal(rows[0].n, 2);
  const { rows: [d2] } = await t.pool.query('SELECT status FROM deliveries WHERE id = $1', [S.delivery2.id]);
  assert.equal(d2.status, 'returned_to_merchant');
  assert.equal((await t.call('POST', `/api/merchant/handbacks/${h.handback.id}/confirm`, { token: S.owner.token, body: { cash_received_cents: 5900 } })).status, 409);
});

test('returns: request → approve → refund puts stock back', async () => {
  const r = ok(await t.call('POST', `/api/orders/${S.order.id}/returns`, { tma: S.tg, body: { reason: 'wrong_size', comment: 'Too small' } }), 201).return;
  assert.equal(r.refund_cents, 5600);
  assert.equal((await t.call('POST', `/api/orders/${S.order.id}/returns`, { tma: S.tg, body: { reason: 'other' } })).status, 409, 'one return at a time');
  ok(await t.call('POST', `/api/merchant/returns/${r.id}/decision`, { token: S.owner.token, body: { decision: 'approve' } }));
  ok(await t.call('POST', `/api/merchant/returns/${r.id}/refund`, { token: S.owner.token }));
  const { rows } = await t.pool.query('SELECT stock FROM products ORDER BY id');
  assert.deepEqual(rows.map((x) => x.stock), [5, 2]);
});

test('end-of-day report adds up', async () => {
  const r = ok(await t.call('GET', '/api/merchant/reports/daily', { token: S.owner.token }));
  assert.equal(r.gross_sales_cents, 5600);
  assert.equal(r.refunds_cents, 5600);
  assert.equal(r.net_sales_cents, 0);
  assert.equal(r.orders, 1);
  assert.equal(r.sales_last_7_days.length, 7);
  assert.equal(r.popular_items.length, 2);
});

test('another customer cannot see or return someone else’s order', async () => {
  const other = initData({ id: 777002, first_name: 'Mia' });
  ok(await t.call('PUT', '/api/me', { tma: other, body: { full_name: 'Mia' } }));
  assert.equal((await t.call('GET', `/api/orders/${S.order.id}`, { tma: other })).status, 404);
  assert.equal((await t.call('POST', `/api/orders/${S.order.id}/returns`, { tma: other, body: { reason: 'other' } })).status, 404);
});

test('customer can delete their data; the shop keeps the order record', async () => {
  ok(await t.call('DELETE', '/api/me', { tma: S.tg }));
  const { rows: [o] } = await t.pool.query('SELECT customer_id, contact_name FROM orders WHERE id = $1', [S.order.id]);
  assert.equal(o.customer_id, null);
  assert.equal(o.contact_name, 'Aung K.');
});

test('log out ends the session', async () => {
  ok(await t.call('POST', '/api/accounts/logout', { token: S.owner.token }));
  assert.equal((await t.call('GET', '/api/merchant/shop', { token: S.owner.token })).status, 401);
});
