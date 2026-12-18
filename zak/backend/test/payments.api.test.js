// Sales amount per product split by how it was paid: cash, bank / transfer, credit, not paid yet.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';
import { createSession } from '../src/auth.js';

let t;
const S = {};
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const q = (sql, p) => t.pool.query(sql, p);

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'goldenthread', '+959555001', 'x', 'Daw Khin', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status, dine_in_enabled) VALUES (1, 1, 'goldenthread', 'Golden Thread', 'p1', 'approved', TRUE)`);
  await q(`INSERT INTO customers (id, telegram_user_id, full_name, phone, account_type, business_name, business_township) VALUES
    (1, 1001, 'Aung', '+959555014', 'personal', NULL, NULL), (2, 1002, 'Daw Mya', '+959555017', 'business', 'Mandalay Mini Mart', 'Chanayethazan')`);
  await q(`INSERT INTO products (id, merchant_id, sku, name, price_cents, stock) VALUES (1, 1, 'SCARF', 'Silk scarf', 10000, 500), (2, 1, 'TOTE', 'Canvas tote', 5000, 500)`);
  const order = async (pid, qty, pay, extra = {}) => {
    const { rows: [o] } = await q(`INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, delivery_window, payment_method,
                                     subtotal_cents, delivery_fee_cents, total_cents, status, credit_due_date)
                                   VALUES (1, $1, 'Buyer', '+959', 'Rd', 'asap', $2, $3, 0, $3, 'delivered', $4) RETURNING id`,
    [extra.customer ?? 1, pay, qty * (pid === 1 ? 10000 : 5000), extra.due ?? null]);
    await q('INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)',
      [o.id, pid, pid === 1 ? 'Silk scarf' : 'Canvas tote', pid === 1 ? 10000 : 5000, qty]);
    if (extra.cod !== undefined) {
      await q(`INSERT INTO deliveries (merchant_id, order_id, tracking_code, customer_name, customer_phone, address_text, goods_description, cod_amount_cents, status, cod_method, cod_collected_cents)
               VALUES (1, $1, $2, 'B', '+959', 'Rd', 'x', $3, $4, $5, $6)`,
      [o.id, `T${o.id}`, qty * 10000, extra.cod ? 'delivered' : 'picked_up', extra.cod, extra.cod ? qty * 10000 : null]);
    }
    return o.id;
  };
  await order(1, 2, 'cod', { cod: 'cash' });          // scarf 20,000 cash
  await order(1, 1, 'cod', { cod: 'transfer' });      // scarf 10,000 bank
  await order(1, 3, 'prepaid');                       // scarf 30,000 bank
  S.creditOrder = await order(1, 5, 'credit', { customer: 2, due: '2026-01-01' });   // scarf 50,000 credit, overdue
  await order(1, 1, 'cod', { cod: null });            // scarf 10,000 not collected yet
  // Walk-in: tote 2 × cash, tote 1 × KPay, tote 4 × credit to a named buyer
  const walk = async (no, qty, pay, extra = {}) => {
    const { rows: [s] } = await q(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by, customer_label, credit_due_date)
                                   VALUES (1, $1, 'in_shop', $2, $3, $3, 1, $4, $5) RETURNING id`, [no, pay, qty * 5000, extra.label ?? null, extra.due ?? null]);
    await q(`INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, 2, 'Canvas tote', 5000, $2)`, [s.id, qty]);
    return s.id;
  };
  await walk(1, 2, 'cash');
  await walk(2, 1, 'kpay');
  S.creditWalk = await walk(3, 4, 'credit', { label: 'Ko Zaw (market stall)', due: '2099-12-31' });
  // Dine-in bill paid by bank at the counter
  await q(`INSERT INTO dining_tables (id, merchant_id, label, qr_token_hash, qr_code) VALUES (1, 1, 'T1', 'h', 'tablecode01')`);
  await q(`INSERT INTO dining_sessions (id, merchant_id, table_id, closed_at, paid_cents, paid_method) VALUES (1, 1, 1, NULL, NULL, NULL)`);
  const { rows: [d] } = await q(`INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, payment_method, subtotal_cents, delivery_fee_cents, total_cents, status)
                                 VALUES (1, 1, 'dine_in', 1, 1, 'pay_at_counter', 5000, 0, 5000, 'served') RETURNING id`);
  await q(`INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, 2, 'Canvas tote', 5000, 1)`, [d.id]);
  S.owner = await createSession(t.pool, 1, 1);
});
after(async () => { await t.close(); });

test('the database refuses credit without a due date, and walk-in credit without saying who owes', async () => {
  await assert.rejects(q(`INSERT INTO orders (merchant_id, contact_name, contact_phone, address_text, delivery_window, payment_method, subtotal_cents, delivery_fee_cents, total_cents)
                          VALUES (1, 'X', '+959', 'Rd', 'asap', 'credit', 1, 0, 1)`), /orders_credit_fields/);
  await assert.rejects(q(`INSERT INTO offline_sales (merchant_id, sale_no, channel, payment_method, subtotal_cents, total_cents, recorded_by, credit_due_date)
                          VALUES (1, 99, 'in_shop', 'credit', 1, 1, 1, '2099-01-01')`), /offline_sales_credit_fields/);
});

test('dine-in bill not closed yet counts as not paid; closing it by bank moves it to bank', async () => {
  let inv = ok(await t.call('GET', '/api/merchant/inventory?days=30', { token: S.owner }));
  const tote0 = inv.products.find((p) => p.name === 'Canvas tote');
  assert.equal(tote0.payments.unpaid_cents, 5000);
  ok(await t.call('POST', '/api/merchant/tables/1/close', { token: S.owner, body: { paid_method: 'bank' } }));
  inv = ok(await t.call('GET', '/api/merchant/inventory?days=30', { token: S.owner }));
  assert.equal(inv.products.find((p) => p.name === 'Canvas tote').payments.unpaid_cents, 0);
});

test('each product: sales amount split into cash, bank, credit, not paid yet', async () => {
  const inv = ok(await t.call('GET', '/api/merchant/inventory?days=30', { token: S.owner }));
  const scarf = inv.products.find((p) => p.name === 'Silk scarf');
  const tote = inv.products.find((p) => p.name === 'Canvas tote');
  assert.deepEqual(scarf.payments, { cash_cents: 20000, bank_cents: 40000, credit_cents: 50000, credit_open_cents: 50000, unpaid_cents: 10000, other_cents: 0 });
  assert.equal(scarf.amount_cents, 120000);
  assert.deepEqual(tote.payments, { cash_cents: 10000, bank_cents: 10000, credit_cents: 20000, credit_open_cents: 20000, unpaid_cents: 0, other_cents: 0 });
  assert.deepEqual(inv.totals.payments, { cash_cents: 30000, bank_cents: 50000, credit_cents: 70000, credit_open_cents: 70000, unpaid_cents: 10000, other_cents: 0 });
});

test('credit list: who owes how much, overdue first; settling keeps it as credit but closes it', async () => {
  const c = ok(await t.call('GET', '/api/merchant/inventory/credits', { token: S.owner }));
  assert.deepEqual(c.credits.map((x) => [x.source, x.buyer, x.amount_cents, x.overdue]),
    [['order', 'Mandalay Mini Mart', 50000, true], ['walk_in', 'Ko Zaw (market stall)', 20000, false]]);
  assert.deepEqual([c.total_cents, c.overdue_cents], [70000, 50000]);
  ok(await t.call('POST', `/api/merchant/inventory/credits/order/${S.creditOrder}/settle`, { token: S.owner, body: { method: 'bank' } }));
  assert.equal((await t.call('POST', `/api/merchant/inventory/credits/order/${S.creditOrder}/settle`, { token: S.owner, body: { method: 'bank' } })).status, 404, 'only once');
  const inv = ok(await t.call('GET', '/api/merchant/inventory?days=30', { token: S.owner }));
  const scarf = inv.products.find((p) => p.name === 'Silk scarf');
  assert.deepEqual([scarf.payments.credit_cents, scarf.payments.credit_open_cents], [50000, 0]);
  const after = ok(await t.call('GET', '/api/merchant/inventory/credits', { token: S.owner }));
  assert.deepEqual(after.credits.map((x) => x.buyer), ['Ko Zaw (market stall)']);
  const { rows } = await q(`SELECT summary FROM activity_log WHERE action = 'credit.settled'`);
  assert.match(rows[0].summary, /50,000 Ks paid \(bank\)/);
});
