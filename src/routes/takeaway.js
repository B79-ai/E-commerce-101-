// Takeaway for cafés & restaurants: order ahead, choose a pickup time, show a code (A31) at the counter.
//   Customer  POST /api/shops/:handle/takeaway                 { items, pickup: 'asap' | ISO time, note, payment: 'pay_at_counter' | 'prepaid' }
//   Merchant  PUT  /api/merchant/takeaway/settings              { enabled, prep_minutes }
//             GET  /api/merchant/takeaway?day=YYYY-MM-DD        the queue for a day (default today)
//             POST /api/merchant/takeaway/:id/status            { status: preparing | ready | picked_up | cancelled, pickup_code, paid_method }
import { Router } from 'express';
import { withTx, notify, stockReason, actAs } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { accountAuth, customerAuth } from '../auth.js';
import { str, int, oneOf, bool, id, phone, paramId } from '../validate.js';
import { merchantContext, need, ownerOnly, logActivity } from '../control.js';
import { upsertCustomer } from './customer.js';

const NEXT = { placed: ['preparing', 'cancelled'], confirmed: ['preparing', 'cancelled'], preparing: ['ready', 'cancelled'], ready: ['picked_up'] };

export function customerTakeawayRouter({ pool, config }) {
  const r = Router();
  r.post('/shops/:handle/takeaway', customerAuth(config), ah(async (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 50) throw bad('items must be a list of 1–50 menu items');
    const wanted = new Map();
    for (const it of b.items) {
      const pid = id(it, 'product_id', { required: true });
      wanted.set(pid, (wanted.get(pid) ?? 0) + int(it, 'quantity', { required: true, min: 1, max: 50 }));
    }
    const note = str(b, 'note', { max: 500 });
    const payment = oneOf(b, 'payment', ['pay_at_counter', 'prepaid'], { def: 'pay_at_counter' });
    const ph = phone(b, 'phone');
    const name = str(b, 'name', { max: 120 })
      ?? ([req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(' ').slice(0, 120) || 'Guest');
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [m] } = await c.query(
        `SELECT id, account_id, name, is_open, takeaway_enabled, prep_minutes FROM merchants
          WHERE handle = $1 AND verification_status = 'approved'`, [String(req.params.handle).toLowerCase()]);
      if (!m) throw notFound('Shop not found');
      if (!m.takeaway_enabled) throw conflict('This shop does not take takeaway orders');
      if (!m.is_open) throw conflict('The shop is closed right now');
      // Pickup time: as soon as possible (now + preparation time), or a time at least that far ahead, within 7 days.
      const earliest = Date.now() + m.prep_minutes * 60000;
      let pickupAt;
      if (b.pickup === undefined || b.pickup === 'asap') pickupAt = new Date(earliest);
      else {
        pickupAt = new Date(String(b.pickup));
        if (Number.isNaN(pickupAt.getTime())) throw bad('pickup must be "asap" or a date and time');
        if (pickupAt.getTime() < earliest - 60000) throw bad(`The earliest pickup is in ${m.prep_minutes} minutes`);
        if (pickupAt.getTime() > Date.now() + 7 * 86400000) throw bad('Pickup must be within 7 days');
      }
      const ids = [...wanted.keys()];
      const { rows: items } = await c.query(
        `SELECT id, name, price_cents, stock FROM products
          WHERE merchant_id = $1 AND id = ANY($2) AND active AND sell_to <> 'wholesale' ORDER BY id FOR UPDATE`, [m.id, ids]);
      if (items.length !== ids.length) throw conflict('Some items are no longer on the menu — refresh');
      const short = items.filter((p) => p.stock < wanted.get(p.id));
      if (short.length) throw conflict('Sold out', { sold_out: short.map((p) => ({ product_id: p.id, name: p.name, available: p.stock })) });
      const customer = await upsertCustomer(c, req.tgUser, { fullName: name, phone: ph, phoneSource: ph ? 'typed' : null });
      const subtotal = items.reduce((s, p) => s + p.price_cents * wanted.get(p.id), 0);
      const { rows: [o] } = await c.query(
        `INSERT INTO orders (merchant_id, customer_id, order_type, contact_name, contact_phone, payment_method, customer_note,
                             subtotal_cents, delivery_fee_cents, total_cents, pickup_at)
         VALUES ($1, $2, 'takeaway', $3, $4, $5, $6, $7, 0, $7, $8)
         RETURNING id, txn_no, status, pickup_code, pickup_at, payment_method, total_cents`,
        [m.id, customer.id, name, ph, payment, note, subtotal, pickupAt]);
      await stockReason(c, 'order');
      for (const p of items) {
        await c.query('INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)',
          [o.id, p.id, p.name, p.price_cents, wanted.get(p.id)]);
        await c.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [p.id, wanted.get(p.id)]);
      }
      await notify(c, { accountId: m.account_id, type: 'takeaway_order',
        payload: { order_id: o.id, pickup_code: o.pickup_code, pickup_at: o.pickup_at, total_cents: subtotal, note } });
      return { ...o, shop: m.name, items: items.map((p) => ({ product_id: p.id, name: p.name, quantity: wanted.get(p.id), unit_price_cents: p.price_cents })) };
    });
    res.status(201).json({ order: out });
  }));
  return r;
}

export function merchantTakeawayRouter({ pool }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));

  r.put('/settings', ownerOnly, ah(async (req, res) => {
    const b = req.body || {};
    const enabled = bool(b, 'enabled');
    const prep = int(b, 'prep_minutes', { min: 1, max: 240 });
    const { rows: [m] } = await pool.query(
      `UPDATE merchants SET takeaway_enabled = COALESCE($2, takeaway_enabled), prep_minutes = COALESCE($3, prep_minutes), updated_at = now()
        WHERE id = $1 RETURNING takeaway_enabled, prep_minutes`, [req.ctx.merchantId, enabled, prep]);
    await logActivity(pool, req, { category: 'settings', action: 'shop.takeaway', entityType: 'merchant', entityId: req.ctx.merchantId,
      summary: `Takeaway ${m.takeaway_enabled ? 'on' : 'off'} · ready in ${m.prep_minutes} min` });
    res.json(m);
  }));

  r.get('/', need('orders', 'view'), ah(async (req, res) => {
    const day = req.query.day;
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw bad('day must be a date like 2026-11-30');
    const { rows } = await pool.query(
      `SELECT o.id, o.txn_no, o.pickup_code, o.pickup_at, o.status, o.contact_name, o.contact_phone, o.customer_note,
              o.payment_method, o.counter_paid_method, o.total_cents, o.ready_at, o.picked_up_at,
              json_agg(json_build_object('name', i.product_name, 'quantity', i.quantity) ORDER BY i.id) AS items
         FROM orders o JOIN order_items i ON i.order_id = o.id JOIN merchants m ON m.id = o.merchant_id
        WHERE o.merchant_id = $1 AND o.order_type = 'takeaway'
          AND o.pickup_day = COALESCE($2::date, (now() AT TIME ZONE m.timezone)::date)
        GROUP BY o.id ORDER BY (o.status IN ('picked_up', 'cancelled')), o.pickup_at, o.id`, [req.ctx.merchantId, day ?? null]);
    const count = (st) => rows.filter((o) => o.status === st).length;
    res.json({ orders: rows, counts: { new: count('placed') + count('confirmed'), preparing: count('preparing'), ready: count('ready'), picked_up: count('picked_up') } });
  }));

  r.post('/:id/status', need('orders', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const status = oneOf(b, 'status', ['preparing', 'ready', 'picked_up', 'cancelled'], { required: true });
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [o] } = await c.query(
        `SELECT * FROM orders WHERE id = $1 AND merchant_id = $2 AND order_type = 'takeaway' FOR UPDATE`, [paramId(req.params.id), req.ctx.merchantId]);
      if (!o) throw notFound('Takeaway order not found');
      if (!(NEXT[o.status] || []).includes(status)) throw conflict(`Can't change a ${o.status} order to ${status}`);
      let paid = null;
      if (status === 'picked_up') {
        // The customer shows the code; staff check it before handing over.
        if (String(b.pickup_code || '').toUpperCase() !== o.pickup_code) throw conflict('The pickup code does not match this order');
        if (o.payment_method === 'pay_at_counter') paid = oneOf(b, 'paid_method', ['cash', 'bank', 'credit'], { required: true });
      }
      if (status === 'cancelled') {
        await stockReason(c, 'cancelled', { accountId: req.account.id });
        await c.query(
          `UPDATE products p SET stock = p.stock + x.qty FROM (SELECT product_id, SUM(quantity)::int AS qty FROM order_items WHERE order_id = $1 GROUP BY product_id) x
            WHERE p.id = x.product_id`, [o.id]);
      }
      const { rows: [u] } = await c.query(
        `UPDATE orders SET status = $2, updated_at = now(),
                ready_at = CASE WHEN $2 = 'ready' THEN now() ELSE ready_at END,
                picked_up_at = CASE WHEN $2 = 'picked_up' THEN now() ELSE picked_up_at END,
                counter_paid_method = COALESCE($3, counter_paid_method)
          WHERE id = $1 RETURNING id, status, pickup_code, ready_at, picked_up_at, counter_paid_method`, [o.id, status, paid]);
      if (o.customer_id && (status === 'ready' || status === 'cancelled')) {
        await notify(c, { customerId: o.customer_id, type: status === 'ready' ? 'takeaway_ready' : 'takeaway_cancelled',
          payload: { order_id: o.id, pickup_code: o.pickup_code } });
      }
      await logActivity(c, req, { category: 'orders', action: `takeaway.${status}`, entityType: 'order', entityId: o.id,
        summary: `Takeaway ${o.pickup_code}: ${o.status} → ${status}${paid ? ` · paid ${paid}` : ''}`, changes: { status: { from: o.status, to: status } } });
      return u;
    });
    res.json({ order: out });
  }));

  return r;
}
