// Customer API (Telegram Mini App): browse/search a shop, saved details & addresses, place orders, returns.
import { Router } from 'express';
import { LANGS } from '../i18n.js';
import { withTx, notify, stockReason } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { customerAuth } from '../auth.js';
import { str, int, oneOf, bool, phone, coords, id, paramId } from '../validate.js';
import { assertOwnFile } from './files.js';

async function findCustomer(db, tgUser) {
  const { rows: [c] } = await db.query('SELECT * FROM customers WHERE telegram_user_id = $1', [tgUser.id]);
  return c ?? null;
}

async function requireCustomer(db, tgUser) {
  const c = await findCustomer(db, tgUser);
  if (!c) throw notFound('No saved details yet');
  return c;
}

/** Insert or update the customer for this Telegram user; returns the row. */
export async function upsertCustomer(db, tgUser, { fullName, phone: ph, phoneSource }) {
  const { rows: [c] } = await db.query(
    `INSERT INTO customers (telegram_user_id, telegram_username, full_name, phone, phone_source, language_code)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (telegram_user_id) DO UPDATE SET
       telegram_username = EXCLUDED.telegram_username,
       full_name = COALESCE(EXCLUDED.full_name, customers.full_name),
       phone = COALESCE(EXCLUDED.phone, customers.phone),
       phone_source = CASE WHEN EXCLUDED.phone IS NULL THEN customers.phone_source ELSE EXCLUDED.phone_source END,
       language_code = EXCLUDED.language_code,
       updated_at = now()
     RETURNING *`,
    [tgUser.id, tgUser.username ?? null, fullName, ph, ph ? phoneSource : null, tgUser.language_code ?? null],
  );
  return c;
}

async function profile(db, customer) {
  const { rows: addresses } = await db.query(
    `SELECT id, label, address_text, latitude, longitude, is_default, last_used_at
       FROM customer_addresses WHERE customer_id = $1 ORDER BY is_default DESC, last_used_at DESC`, [customer.id]);
  const { telegram_user_id, ...rest } = customer;
  return { customer: rest, addresses };
}

async function orderWithItems(db, orderId, customerId) {
  const { rows: [o] } = await db.query(
    `SELECT o.*, m.name AS shop_name, m.handle AS shop_handle, d.tracking_code, d.status AS delivery_status,
            (SELECT json_agg(json_build_object('id', i.id, 'product_id', i.product_id, 'name', i.product_name,
                     'unit_price_cents', i.unit_price_cents, 'quantity', i.quantity) ORDER BY i.id)
               FROM order_items i WHERE i.order_id = o.id) AS items
       FROM orders o JOIN merchants m ON m.id = o.merchant_id
       LEFT JOIN deliveries d ON d.order_id = o.id
      WHERE o.id = $1 AND o.customer_id = $2`, [orderId, customerId]);
  return o ?? null;
}

export function customerRouter({ pool, config }) {
  const r = Router();
  const auth = customerAuth(config);

  // ───────────── Shop page + search (public within the mini app) ─────────────
  async function openShop(handle) {
    const { rows: [m] } = await pool.query(
      `SELECT id, handle, name, description, category, logo_file_id, delivery_fee_cents, is_open
         FROM merchants WHERE handle = $1 AND verification_status = 'approved'`, [String(handle).toLowerCase()]);
    if (!m) throw notFound('Shop not found');
    return m;
  }

  r.get('/shops/:handle', auth, ah(async (req, res) => {
    const { id: _id, ...shop } = await openShop(req.params.handle);
    res.json({ shop });
  }));

  r.get('/shops/:handle/products', auth, ah(async (req, res) => {
    const m = await openShop(req.params.handle);
    const q = str(req.query, 'q', { max: 100 });
    const category = str(req.query, 'category', { max: 120 });
    const { rows } = await pool.query(
      `SELECT id, name, brand, category, price_cents, image_file_id, stock > 0 AS in_stock,
              CASE WHEN stock BETWEEN 1 AND 3 THEN stock END AS only_left
         FROM products
        WHERE merchant_id = $1 AND active
          AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR brand ILIKE '%' || $2 || '%' OR category ILIKE '%' || $2 || '%')
          AND ($3::text IS NULL OR category = $3)
        ORDER BY stock = 0, name LIMIT 200`,
      [m.id, q && q.replace(/[\\%_]/g, '\\$&'), category]);
    res.json({ products: rows });
  }));

  // ───────────── Saved customer details ─────────────
  r.get('/me', auth, ah(async (req, res) => {
    const c = await findCustomer(pool, req.tgUser);
    if (!c) {
      // Nothing saved yet: give the app what Telegram already told us, to pre-fill the checkout form.
      return res.status(404).json({
        error: 'No saved details yet',
        prefill: { full_name: [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(' ') || null },
      });
    }
    res.json(await profile(pool, c));
  }));

  r.put('/me', auth, ah(async (req, res) => {
    const b = req.body || {};
    const c = await upsertCustomer(pool, req.tgUser, {
      fullName: str(b, 'full_name', { required: true, max: 120 }),
      phone: phone(b, 'phone'),
      phoneSource: oneOf(b, 'phone_source', ['telegram', 'typed'], { def: 'typed' }),
    });
    res.json(await profile(pool, c));
  }));

  // English or Burmese for this customer (bot messages and the mini app). Saved even before the first order.
  r.put('/me/language', auth, ah(async (req, res) => {
    const language = oneOf(req.body || {}, 'language', LANGS, { required: true });
    const c = (await findCustomer(pool, req.tgUser)) ?? await upsertCustomer(pool, req.tgUser, {
      fullName: [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(' ').slice(0, 120) || 'Customer' });
    await pool.query('UPDATE customers SET language = $2, updated_at = now() WHERE id = $1', [c.id, language]);
    res.json({ language });
  }));

  r.delete('/me', auth, ah(async (req, res) => {
    // Deletes the profile, addresses and uploads. Orders keep their delivery snapshot (needed by the shop) but lose the link.
    const { rowCount } = await pool.query('DELETE FROM customers WHERE telegram_user_id = $1', [req.tgUser.id]);
    res.json({ deleted: rowCount === 1 });
  }));

  r.delete('/me/addresses/:id', auth, ah(async (req, res) => {
    const c = await requireCustomer(pool, req.tgUser);
    const { rowCount } = await pool.query(
      'DELETE FROM customer_addresses WHERE id = $1 AND customer_id = $2', [paramId(req.params.id), c.id]);
    if (!rowCount) throw notFound('Address not found');
    res.json({ deleted: true });
  }));

  // ───────────── Checkout ─────────────
  r.post('/orders', auth, ah(async (req, res) => {
    const b = req.body || {};
    const handle = str(b, 'shop', { required: true, max: 32, lower: true });
    if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 50) throw bad('items must be a list of 1–50 products');
    const wanted = new Map();
    for (const it of b.items) {
      const pid = id(it, 'product_id', { required: true });
      const qty = int(it, 'quantity', { required: true, min: 1, max: 99 });
      wanted.set(pid, (wanted.get(pid) ?? 0) + qty);
    }
    for (const q of wanted.values()) if (q > 99) throw bad('quantity can be at most 99 per product');
    const contact = b.contact || {};
    const fullName = str(contact, 'full_name', { required: true, max: 120 });
    const ph = phone(contact, 'phone', { required: true });
    const phoneSource = oneOf(contact, 'phone_source', ['telegram', 'typed'], { def: 'typed' });
    const addr = b.address || {};
    const addressId = id(addr, 'address_id');
    const newAddress = addressId ? null : {
      text: str(addr, 'address_text', { required: true, min: 3, max: 500 }),
      label: str(addr, 'label', { max: 40 }),
      ...coords(addr),
      save: bool(addr, 'save', { def: true }),
    };
    const deliveryWindow = oneOf(b, 'delivery_window', ['asap', 'today_evening', 'tomorrow'], { required: true });
    const payment = oneOf(b, 'payment_method', ['cod', 'prepaid'], { required: true });
    const note = str(b, 'note', { max: 1000 });

    const order = await withTx(pool, async (c) => {
      const { rows: [m] } = await c.query(
        `SELECT id, account_id, delivery_fee_cents, is_open FROM merchants
          WHERE handle = $1 AND verification_status = 'approved'`, [handle]);
      if (!m) throw notFound('Shop not found');
      if (!m.is_open) throw conflict('This shop is closed right now');

      // Prices and stock come from the database (locked), never from the client.
      const ids = [...wanted.keys()];
      const { rows: products } = await c.query(
        `SELECT id, name, price_cents, stock FROM products
          WHERE merchant_id = $1 AND id = ANY($2) AND active ORDER BY id FOR UPDATE`, [m.id, ids]);
      if (products.length !== ids.length) throw conflict('Some items are no longer available — refresh the shop');
      const short = products.filter((p) => p.stock < wanted.get(p.id));
      if (short.length) {
        throw conflict('Not enough stock', { out_of_stock: short.map((p) => ({ product_id: p.id, name: p.name, available: p.stock })) });
      }

      // Save / update the customer's details.
      const customer = await upsertCustomer(c, req.tgUser, { fullName, phone: ph, phoneSource });
      let address;
      if (addressId) {
        ({ rows: [address] } = await c.query(
          `UPDATE customer_addresses SET last_used_at = now() WHERE id = $1 AND customer_id = $2
           RETURNING address_text, latitude, longitude`, [addressId, customer.id]));
        if (!address) throw bad('address_id is not one of your saved addresses');
      } else if (newAddress.save) {
        const { rows: [{ has_default: hasDefault }] } = await c.query(
          'SELECT EXISTS (SELECT 1 FROM customer_addresses WHERE customer_id = $1 AND is_default) AS has_default', [customer.id]);
        ({ rows: [address] } = await c.query(
          `INSERT INTO customer_addresses (customer_id, label, address_text, latitude, longitude, is_default)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (customer_id, address_text) DO UPDATE SET
             label = COALESCE(EXCLUDED.label, customer_addresses.label),
             latitude = COALESCE(EXCLUDED.latitude, customer_addresses.latitude),
             longitude = COALESCE(EXCLUDED.longitude, customer_addresses.longitude),
             last_used_at = now()
           RETURNING address_text, latitude, longitude`,
          [customer.id, newAddress.label, newAddress.text, newAddress.lat, newAddress.lng, !hasDefault]));
      } else {
        address = { address_text: newAddress.text, latitude: newAddress.lat, longitude: newAddress.lng };
      }

      await stockReason(c, 'order');
      const subtotal = products.reduce((s, p) => s + p.price_cents * wanted.get(p.id), 0);
      const { rows: [o] } = await c.query(
        `INSERT INTO orders (merchant_id, customer_id, contact_name, contact_phone, address_text, latitude, longitude,
                             delivery_window, payment_method, customer_note, subtotal_cents, delivery_fee_cents, total_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [m.id, customer.id, fullName, ph, address.address_text, address.latitude, address.longitude,
          deliveryWindow, payment, note, subtotal, m.delivery_fee_cents, subtotal + m.delivery_fee_cents]);
      for (const p of products) {
        await c.query(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity) VALUES ($1, $2, $3, $4, $5)`,
          [o.id, p.id, p.name, p.price_cents, wanted.get(p.id)]);
        await c.query('UPDATE products SET stock = stock - $2, updated_at = now() WHERE id = $1', [p.id, wanted.get(p.id)]);
      }
      await notify(c, { accountId: m.account_id, type: 'order_placed',
        payload: { order_id: o.id, total_cents: subtotal + m.delivery_fee_cents, customer_note: note } });
      return orderWithItems(c, o.id, customer.id);
    });
    res.status(201).json({ order });
  }));

  r.get('/me/orders', auth, ah(async (req, res) => {
    const c = await findCustomer(pool, req.tgUser);
    if (!c) return res.json({ orders: [] });
    const { rows } = await pool.query(
      `SELECT o.id, o.status, o.total_cents, o.created_at, m.name AS shop_name
         FROM orders o JOIN merchants m ON m.id = o.merchant_id
        WHERE o.customer_id = $1 ORDER BY o.created_at DESC LIMIT 100`, [c.id]);
    res.json({ orders: rows });
  }));

  r.get('/orders/:id', auth, ah(async (req, res) => {
    const c = await requireCustomer(pool, req.tgUser);
    const o = await orderWithItems(pool, paramId(req.params.id), c.id);
    if (!o) throw notFound('Order not found');
    res.json({ order: o });
  }));

  // ───────────── Returns ─────────────
  r.post('/orders/:id/returns', auth, ah(async (req, res) => {
    const b = req.body || {};
    const c = await requireCustomer(pool, req.tgUser);
    const orderId = paramId(req.params.id);
    const itemId = id(b, 'order_item_id');
    const reason = oneOf(b, 'reason', ['wrong_size', 'damaged', 'changed_mind', 'not_as_described', 'other'], { required: true });
    const comment = str(b, 'comment', { max: 1000 });
    const photo = await assertOwnFile(pool, id(b, 'photo_file_id'), { customerId: c.id }, ['return_photo'], 'photo_file_id');
    const rt = await withTx(pool, async (tx) => {
      const { rows: [o] } = await tx.query(
        `SELECT o.id, o.merchant_id, o.status, o.subtotal_cents, m.account_id AS merchant_account_id
           FROM orders o JOIN merchants m ON m.id = o.merchant_id
          WHERE o.id = $1 AND o.customer_id = $2 FOR UPDATE OF o`, [orderId, c.id]);
      if (!o) throw notFound('Order not found');
      if (o.status !== 'delivered') throw conflict('Only delivered orders can be returned');
      let refund = o.subtotal_cents;
      if (itemId) {
        const { rows: [i] } = await tx.query(
          'SELECT unit_price_cents * quantity AS amount FROM order_items WHERE id = $1 AND order_id = $2', [itemId, o.id]);
        if (!i) throw bad('order_item_id is not part of this order');
        refund = i.amount;
      }
      const { rows: [open] } = await tx.query(
        `SELECT 1 FROM returns WHERE order_id = $1 AND status <> 'rejected'
            AND (order_item_id IS NULL OR $2::bigint IS NULL OR order_item_id = $2)`, [o.id, itemId]);
      if (open) throw conflict('A return for this is already in progress');
      const { rows: [x] } = await tx.query(
        `INSERT INTO returns (order_id, order_item_id, merchant_id, customer_id, reason, comment, photo_file_id, refund_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [o.id, itemId, o.merchant_id, c.id, reason, comment, photo, refund]);
      await notify(tx, { accountId: o.merchant_account_id, type: 'return_requested', payload: { return_id: x.id, order_id: o.id, reason } });
      return x;
    });
    res.status(201).json({ return: rt });
  }));

  return r;
}
