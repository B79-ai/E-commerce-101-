// Merchant API: shop, verification, products, orders, deliveries, returns, handbacks, daily report.
import { Router } from 'express';
import { withTx, notify, addDeliveryEvent, stockReason, actAs } from '../db.js';
import { ah, bad, conflict, forbidden, notFound } from '../errors.js';
import { accountAuth } from '../auth.js';
import { randomToken, last4 } from '../security.js';
import { str, int, num, oneOf, bool, phone, coords, date, id, paramId } from '../validate.js';
import { assertOwnFile } from './files.js';
import { merchantContext, need, ownerOnly, logActivity, diff, requireSetting, createPresetRoles } from '../control.js';

const newPickupCode = () => randomToken(12);
const newTrackingCode = () => randomToken(6).toUpperCase().replace(/[^A-Z0-9]/g, 'X');

export function publicMerchant(m) {
  if (!m) return m;
  const { payout_account_enc, ...rest } = m; // never send the encrypted blob
  return rest;
}

/** The shop this request acts for: the owner's own shop, or the shop a sub-account belongs to. */
async function loadMerchant(db, req, { lock = false } = {}) {
  const merchantId = req.ctx?.merchantId;
  if (!merchantId) throw conflict('Set up your shop first');
  const { rows: [m] } = await db.query(
    `SELECT * FROM merchants WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [merchantId]);
  if (!m) throw conflict('Set up your shop first');
  return m;
}

const requireApproved = (m) => {
  if (m.verification_status !== 'approved') throw forbidden('Your shop is not verified yet');
};

function validTimezone(tz) {
  if (tz === null) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw bad('timezone must be an IANA name like Asia/Yangon');
  }
}

/** Restore stock for an order's items (cancel / returned parcel). */
async function restockOrder(db, orderId, reason = 'cancelled') {
  await stockReason(db, reason);
  await db.query(
    `UPDATE products p SET stock = p.stock + x.qty, updated_at = now()
       FROM (SELECT product_id, SUM(quantity)::int AS qty FROM order_items WHERE order_id = $1 GROUP BY product_id) x
      WHERE p.id = x.product_id`,
    [orderId],
  );
}

export function merchantRouter({ pool, cipher }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));
  const me = (req) => ({ accountId: req.account.id });

  // Who am I in this shop? The app uses this to show or hide buttons.
  r.get('/me', ah(async (req, res) => {
    res.json({ is_owner: req.ctx.isOwner, merchant_id: req.ctx.merchantId, actor: req.ctx.actorName,
      access: req.ctx.isOwner ? 'all' : req.ctx.access,
      refund_limit_cents: req.ctx.isOwner ? null : req.ctx.refundLimitCents });
  }));

  // ───────────── Shop ─────────────
  r.get('/shop', need('shop_settings', 'view'), ah(async (req, res) => {
    res.json({ shop: publicMerchant(await loadMerchant(pool, req)) });
  }));

  r.put('/shop', ownerOnly, ah(async (req, res) => {
    const b = req.body || {};
    const name = str(b, 'name', { required: true, max: 120 });
    const handle = str(b, 'handle', { required: true, min: 3, max: 32, lower: true, pattern: /^[a-z0-9_]+$/ });
    const description = str(b, 'description', { max: 1000 });
    const category = str(b, 'category', { max: 60 });
    const fee = int(b, 'delivery_fee_cents', { min: 0, max: 10_000_000 });
    const tz = validTimezone(str(b, 'timezone', { max: 64 }));
    const logo = await assertOwnFile(pool, id(b, 'logo_file_id'), me(req), ['shop_logo'], 'logo_file_id');
    const { rows: [m] } = await pool.query(
      `INSERT INTO merchants (account_id, handle, name, description, category, logo_file_id,
                              delivery_fee_cents, timezone, pickup_code)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::int, 0), COALESCE($8::text, 'UTC'), $9)
       ON CONFLICT (account_id) DO UPDATE SET
         handle = EXCLUDED.handle, name = EXCLUDED.name, description = EXCLUDED.description,
         category = EXCLUDED.category, logo_file_id = COALESCE(EXCLUDED.logo_file_id, merchants.logo_file_id),
         delivery_fee_cents = COALESCE($7::int, merchants.delivery_fee_cents),
         timezone = COALESCE($8::text, merchants.timezone), updated_at = now()
       RETURNING *`,
      [req.account.id, handle, name, description, category, logo, fee, tz, newPickupCode()],
    );
    const isNew = !req.ctx.merchantId;
    if (isNew) await createPresetRoles(pool, m.id, req.account.id);
    await logActivity(pool, req, { merchantId: m.id, category: 'settings', action: isNew ? 'shop.created' : 'shop.updated',
      entityType: 'merchant', entityId: m.id, summary: isNew ? `Created shop ${m.name}` : `Updated shop details`,
      changes: { name: { to: name }, handle: { to: handle } } });
    res.json({ shop: publicMerchant(m) });
  }));

  r.patch('/shop/open', need('shop_settings', 'edit'), ah(async (req, res) => {
    const open = bool(req.body, 'is_open');
    if (open === null) throw bad('is_open is required');
    const m0 = await loadMerchant(pool, req);
    const { rows: [m] } = await pool.query(
      'UPDATE merchants SET is_open = $2, updated_at = now() WHERE id = $1 RETURNING *', [m0.id, open]);
    await logActivity(pool, req, { category: 'settings', action: 'shop.open_changed', entityType: 'merchant', entityId: m.id,
      summary: open ? 'Opened the shop' : 'Closed the shop', changes: { is_open: { from: m0.is_open, to: open } } });
    res.json({ shop: publicMerchant(m) });
  }));

  r.post('/shop/pickup-code/rotate', ownerOnly, ah(async (req, res) => {
    const { rows: [m] } = await pool.query(
      'UPDATE merchants SET pickup_code = $2, updated_at = now() WHERE account_id = $1 RETURNING pickup_code',
      [req.account.id, newPickupCode()]);
    if (!m) throw conflict('Set up your shop first');
    res.json(m);
  }));

  // ───────────── Verification: license photo + shop GPS + company registration (+ payout) ─────────────
  r.put('/verification', ownerOnly, ah(async (req, res) => {
    const b = req.body || {};
    const owner = me(req);
    const licenseNumber = str(b, 'license_number', { required: true, max: 60 });
    const licenseExpiry = date(b, 'license_expiry', { required: true });
    if (licenseExpiry <= new Date().toISOString().slice(0, 10)) throw bad('license_expiry must be in the future');
    const licenseFile = await assertOwnFile(pool, id(b, 'license_file_id', { required: true }), owner,
      ['business_license'], 'license_file_id');
    const regNumber = str(b, 'registration_number', { required: true, max: 60 });
    const regFile = await assertOwnFile(pool, id(b, 'registration_file_id', { required: true }), owner,
      ['company_registration'], 'registration_file_id');
    const shopAddress = str(b, 'shop_address', { required: true, max: 500 });
    const { lat, lng } = coords(b, { required: true });
    const payoutProvider = str(b, 'payout_provider', { required: true, max: 60 });
    const payoutAccount = str(b, 'payout_account', { required: true, min: 4, max: 40 });

    const { rows: [m] } = await pool.query(
      `UPDATE merchants SET license_number = $2, license_expiry = $3, license_file_id = $4,
              registration_number = $5, registration_file_id = $6, shop_address = $7,
              shop_latitude = $8, shop_longitude = $9, payout_provider = $10,
              payout_account_enc = $11, payout_account_last4 = $12,
              verification_status = 'pending', verification_note = NULL,
              verification_submitted_at = now(), verification_decided_at = NULL, updated_at = now()
        WHERE account_id = $1 AND verification_status <> 'approved'
        RETURNING *`,
      [req.account.id, licenseNumber, licenseExpiry, licenseFile, regNumber, regFile, shopAddress, lat, lng,
        payoutProvider, cipher.encrypt(payoutAccount), last4(payoutAccount)],
    );
    if (!m) {
      await loadMerchant(pool, req); // throws "set up your shop first" if missing
      throw conflict('Your shop is already verified — contact support to change verified details');
    }
    await logActivity(pool, req, { category: 'account', action: 'verification.submitted', entityType: 'merchant', entityId: m.id,
      summary: 'Sent license, registration, shop location and payout details for review' });
    res.json({ shop: publicMerchant(m) });
  }));

  // ───────────── Products ─────────────
  r.get('/products', need('products', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const { rows } = await pool.query('SELECT * FROM products WHERE merchant_id = $1 ORDER BY created_at DESC', [m.id]);
    res.json({ products: rows });
  }));

  r.post('/products', need('products', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const m = await loadMerchant(pool, req);
    const name = str(b, 'name', { required: true, max: 200 });
    let sku = str(b, 'sku', { min: 2, max: 40, upper: true, pattern: /^[A-Z0-9-]+$/ });
    let skuSource = oneOf(b, 'sku_source', ['detected', 'custom'], { def: 'custom' });
    const productCode = str(b, 'product_code', { max: 40 });
    const price = int(b, 'price_cents', { required: true, min: 0, max: 100_000_000 });
    const stock = int(b, 'stock', { min: 0, max: 1_000_000, def: 0 });
    const brand = str(b, 'brand', { max: 80 });
    const gtin = str(b, 'gtin', { pattern: /^[0-9]{8,14}$/, max: 14 });
    const category = str(b, 'category', { max: 120 });
    const confidence = num(b, 'ai_confidence', { min: 0, max: 1 });
    const image = await assertOwnFile(pool, id(b, 'image_file_id'), me(req), ['product_photo'], 'image_file_id');

    const product = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const generate = !sku;
      if (generate) skuSource = 'generated';
      const prefix = m.handle.replace(/[^a-z0-9]/g, '').slice(0, 3).toUpperCase() || 'SKU';
      const { rows: [{ n }] } = await c.query('SELECT COUNT(*)::int + 1 AS n FROM products WHERE merchant_id = $1', [m.id]);
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (generate) sku = `${prefix}-${String(n + attempt).padStart(4, '0')}`;
        await c.query('SAVEPOINT ins');
        try {
          const { rows: [p] } = await c.query(
            `INSERT INTO products (merchant_id, sku, sku_source, product_code, name, brand, gtin, category,
                                   price_cents, stock, image_file_id, ai_confidence)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
            [m.id, sku, skuSource, productCode, name, brand, gtin, category, price, stock, image, confidence],
          );
          if (!p.product_code) {
            const { rows: [p2] } = await c.query(
              `UPDATE products SET product_code = 'PRD-' || lpad(id::text, 6, '0') WHERE id = $1 RETURNING *`, [p.id]);
            return p2;
          }
          return p;
        } catch (err) {
          await c.query('ROLLBACK TO SAVEPOINT ins');
          if (!(generate && err.code === '23505' && err.constraint === 'products_merchant_id_sku_key')) throw err;
        }
      }
      throw conflict('Could not generate a free SKU, please enter one');
    });
    res.status(201).json({ product });
  }));

  r.patch('/products/:id', need('products', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const m = await loadMerchant(pool, req);
    const productId = paramId(req.params.id);
    const fields = {
      name: str(b, 'name', { max: 200 }),
      price_cents: int(b, 'price_cents', { min: 0, max: 100_000_000 }),
      stock: int(b, 'stock', { min: 0, max: 1_000_000 }),
      active: bool(b, 'active'),
      category: str(b, 'category', { max: 120 }),
      image_file_id: await assertOwnFile(pool, id(b, 'image_file_id'), me(req), ['product_photo'], 'image_file_id'),
    };
    const set = Object.entries(fields).filter(([, v]) => v !== null);
    if (!set.length) throw bad('Nothing to update');
    const { rows: [p] } = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      await stockReason(c, 'count', { accountId: req.account.id, note: 'Edited on the product screen' });
      return c.query(
        `UPDATE products SET ${set.map(([k], i) => `${k} = $${i + 3}`).join(', ')}, updated_at = now()
          WHERE id = $1 AND merchant_id = $2 RETURNING *`,
        [productId, m.id, ...set.map(([, v]) => v)],
      );
    });
    if (!p) throw notFound('Product not found');
    res.json({ product: p });
  }));

  // ───────────── Orders (with the customer's comment) ─────────────
  r.get('/orders', need('orders', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const status = oneOf(req.query, 'status',
      ['placed', 'confirmed', 'out_for_delivery', 'delivered', 'cancelled', 'returned']);
    const { rows } = await pool.query(
      `SELECT o.*, d.id AS delivery_id, d.status AS delivery_status,
              (SELECT json_agg(json_build_object('product_id', i.product_id, 'name', i.product_name,
                       'unit_price_cents', i.unit_price_cents, 'quantity', i.quantity) ORDER BY i.id)
                 FROM order_items i WHERE i.order_id = o.id) AS items
         FROM orders o LEFT JOIN deliveries d ON d.order_id = o.id
        WHERE o.merchant_id = $1 AND ($2::text IS NULL OR o.status = $2)
        ORDER BY o.created_at DESC LIMIT 200`,
      [m.id, status],
    );
    res.json({ orders: rows });
  }));

  r.post('/orders/:id/status', need('orders', 'edit'), ah(async (req, res) => {
    const orderId = paramId(req.params.id);
    const next = oneOf(req.body, 'status', ['confirmed', 'cancelled'], { required: true });
    const order = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const m = await loadMerchant(c, req);
      const { rows: [o] } = await c.query(
        'SELECT * FROM orders WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [orderId, m.id]);
      if (!o) throw notFound('Order not found');
      const allowed = next === 'confirmed' ? ['placed'] : ['placed', 'confirmed'];
      if (!allowed.includes(o.status)) throw conflict(`Order is ${o.status}; it can't become ${next}`);
      if (next === 'cancelled') {
        const { rows: [d] } = await c.query(
          `SELECT 1 FROM deliveries WHERE order_id = $1 AND status <> 'created'`, [orderId]);
        if (d) throw conflict('The parcel has already been picked up');
        await c.query(`DELETE FROM deliveries WHERE order_id = $1 AND status = 'created'`, [orderId]);
        await restockOrder(c, orderId);
      }
      const { rows: [u] } = await c.query(
        'UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING *', [orderId, next]);
      if (u.customer_id) await notify(c, { customerId: u.customer_id, type: `order_${next}`, payload: { order_id: u.id } });
      return u;
    });
    res.json({ order });
  }));

  // ───────────── Deliveries ─────────────
  r.post('/deliveries', need('deliveries', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const orderId = id(b, 'order_id');
    const parcels = int(b, 'parcel_count', { min: 1, max: 50, def: 1 });
    const merchantNote = str(b, 'merchant_note', { max: 1000 });

    const delivery = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const m = await loadMerchant(c, req);
      requireApproved(m);
      let d;
      if (orderId) {
        // Book a delivery for a customer order: copies contact, address, goods, COD amount and the customer's comment.
        const { rows: [o] } = await c.query(
          'SELECT * FROM orders WHERE id = $1 AND merchant_id = $2 FOR UPDATE', [orderId, m.id]);
        if (!o) throw notFound('Order not found');
        if (!['placed', 'confirmed'].includes(o.status)) throw conflict(`Order is ${o.status}`);
        const { rows: items } = await c.query(
          'SELECT product_name, quantity FROM order_items WHERE order_id = $1 ORDER BY id', [orderId]);
        const goods = items.map((i) => `${i.product_name} ×${i.quantity}`).join(', ');
        ({ rows: [d] } = await c.query(
          `INSERT INTO deliveries (merchant_id, order_id, tracking_code, customer_name, customer_phone, address_text,
                                   latitude, longitude, goods_description, parcel_count, cod_amount_cents,
                                   merchant_note, customer_note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
          [m.id, o.id, newTrackingCode(), o.contact_name, o.contact_phone, o.address_text, o.latitude, o.longitude,
            goods, parcels, o.payment_method === 'cod' ? o.total_cents : 0, merchantNote, o.customer_note],
        ));
        if (o.status === 'placed') {
          await c.query(`UPDATE orders SET status = 'confirmed', updated_at = now() WHERE id = $1`, [o.id]);
        }
      } else {
        // Manual delivery: "+ customer details" or "+ scan QR" on the merchant home screen.
        const { lat, lng } = coords(b);
        ({ rows: [d] } = await c.query(
          `INSERT INTO deliveries (merchant_id, tracking_code, customer_name, customer_phone, address_text,
                                   latitude, longitude, goods_description, parcel_count, cod_amount_cents, merchant_note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
          [m.id, newTrackingCode(), str(b, 'customer_name', { required: true, max: 120 }),
            phone(b, 'customer_phone', { required: true }), str(b, 'address_text', { required: true, min: 3, max: 500 }),
            lat, lng, str(b, 'goods_description', { required: true, max: 500 }), parcels,
            int(b, 'cod_amount_cents', { min: 0, max: 100_000_000, def: 0 }), merchantNote],
        ));
      }
      await addDeliveryEvent(c, d.id, { actor: 'merchant', accountId: req.account.id, type: 'created' });
      return d;
    });
    res.status(201).json({ delivery });
  }));

  r.get('/deliveries', need('deliveries', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const filter = oneOf(req.query, 'filter', ['active', 'done', 'all'], { def: 'all' });
    const { rows } = await pool.query(
      `SELECT d.*, a.full_name AS delivery_partner_name, a.phone AS delivery_partner_phone
         FROM deliveries d
         LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
         LEFT JOIN accounts a ON a.id = dp.account_id
        WHERE d.merchant_id = $1
          AND ($2 = 'all'
               OR ($2 = 'active' AND d.status IN ('created', 'picked_up', 'out_for_delivery', 'failed'))
               OR ($2 = 'done' AND d.status IN ('delivered', 'returned_to_merchant')))
        ORDER BY d.created_at DESC LIMIT 200`,
      [m.id, filter],
    );
    res.json({ deliveries: rows });
  }));

  r.get('/deliveries/:id', need('deliveries', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const deliveryId = paramId(req.params.id);
    const { rows: [d] } = await pool.query(
      `SELECT d.*, a.full_name AS delivery_partner_name, a.phone AS delivery_partner_phone
         FROM deliveries d LEFT JOIN delivery_partners dp ON dp.id = d.delivery_partner_id
         LEFT JOIN accounts a ON a.id = dp.account_id
        WHERE d.id = $1 AND d.merchant_id = $2`, [deliveryId, m.id]);
    if (!d) throw notFound('Delivery not found');
    const [{ rows: events }, { rows: comments }] = await Promise.all([
      pool.query('SELECT actor, type, details, created_at FROM delivery_events WHERE delivery_id = $1 ORDER BY id', [d.id]),
      pool.query('SELECT author_role, body, created_at FROM delivery_comments WHERE delivery_id = $1 ORDER BY id', [d.id]),
    ]);
    res.json({ delivery: d, history: events, comments });
  }));

  r.post('/deliveries/:id/comments', need('deliveries', 'edit'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const deliveryId = paramId(req.params.id);
    const body = str(req.body, 'body', { required: true, max: 1000 });
    const { rows: [cm] } = await pool.query(
      `INSERT INTO delivery_comments (delivery_id, author_role, author_account_id, body)
       SELECT id, 'merchant', $3, $4 FROM deliveries WHERE id = $1 AND merchant_id = $2
       RETURNING author_role, body, created_at`,
      [deliveryId, m.id, req.account.id, body]);
    if (!cm) throw notFound('Delivery not found');
    res.status(201).json({ comment: cm });
  }));

  // ───────────── Returns from customers ─────────────
  r.get('/returns', need('returns', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const status = oneOf(req.query, 'status', ['requested', 'approved', 'rejected', 'refunded']);
    const { rows } = await pool.query(
      `SELECT rt.*, o.contact_name AS customer_name, i.product_name, i.quantity
         FROM returns rt JOIN orders o ON o.id = rt.order_id
         LEFT JOIN order_items i ON i.id = rt.order_item_id
        WHERE rt.merchant_id = $1 AND ($2::text IS NULL OR rt.status = $2)
        ORDER BY rt.created_at DESC`, [m.id, status]);
    res.json({ returns: rows });
  }));

  r.post('/returns/:id/decision', need('returns', 'edit'), ah(async (req, res) => {
    const returnId = paramId(req.params.id);
    const decision = oneOf(req.body, 'decision', ['approve', 'reject'], { required: true });
    const restock = bool(req.body, 'restock');
    const m = await loadMerchant(pool, req);
    const { rows: [rt] } = await pool.query(
      `UPDATE returns SET status = $3, restock = COALESCE($4, restock), decided_at = now()
        WHERE id = $1 AND merchant_id = $2 AND status = 'requested' RETURNING *`,
      [returnId, m.id, decision === 'approve' ? 'approved' : 'rejected', restock]);
    if (!rt) throw notFound('No open return with that id');
    if (rt.customer_id) await notify(pool, { customerId: rt.customer_id, type: `return_${rt.status}`, payload: { return_id: rt.id } });
    res.json({ return: rt });
  }));

  r.post('/returns/:id/refund', need('returns', 'edit'), ah(async (req, res) => {
    const returnId = paramId(req.params.id);
    const rt = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const m = await loadMerchant(c, req);
      const { rows: [x] } = await c.query(
        `UPDATE returns SET status = 'refunded', refunded_at = now()
          WHERE id = $1 AND merchant_id = $2 AND status = 'approved' RETURNING *`, [returnId, m.id]);
      if (!x) throw conflict('Only approved returns can be refunded');
      // Staff can only refund up to their role's limit; bigger refunds need the owner.
      if (!req.ctx.isOwner && Number(x.refund_cents ?? 0) > Number(req.ctx.refundLimitCents ?? 0)) {
        throw forbidden(`Refunds above ${Number(req.ctx.refundLimitCents ?? 0).toLocaleString('en-US')} Ks need the shop owner`);
      }
      if (x.restock) {
        if (x.order_item_id) {
          await stockReason(c, 'returned', { accountId: req.account.id });
          await c.query(
            `UPDATE products p SET stock = p.stock + i.quantity, updated_at = now()
               FROM order_items i WHERE i.id = $1 AND p.id = i.product_id`, [x.order_item_id]);
        } else {
          await restockOrder(c, x.order_id, 'returned');
        }
      }
      if (x.customer_id) await notify(c, { customerId: x.customer_id, type: 'return_refunded', payload: { return_id: x.id, refund_cents: x.refund_cents } });
      return x;
    });
    res.json({ return: rt });
  }));

  // ───────────── Cash / parcel handbacks from delivery partners ─────────────
  r.get('/handbacks', need('handback', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const { rows } = await pool.query(
      `SELECT h.*, a.full_name AS delivery_partner_name,
              (SELECT json_agg(json_build_object('delivery_id', d.id, 'status', d.status,
                       'customer_name', d.customer_name, 'cod_collected_cents', d.cod_collected_cents) ORDER BY d.id)
                 FROM deliveries d WHERE d.handback_id = h.id) AS deliveries
         FROM handbacks h JOIN delivery_partners dp ON dp.id = h.delivery_partner_id
         JOIN accounts a ON a.id = dp.account_id
        WHERE h.merchant_id = $1 ORDER BY h.created_at DESC`, [m.id]);
    res.json({ handbacks: rows });
  }));

  // Merchant counts the cash and parcels and confirms → the report is sent to both sides.
  r.post('/handbacks/:id/confirm', need('handback', 'edit'), ah(async (req, res) => {
    const handbackId = paramId(req.params.id);
    const received = int(req.body, 'cash_received_cents', { required: true, min: 0, max: 100_000_000 });
    const note = str(req.body, 'note', { max: 1000 });
    const result = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const m = await loadMerchant(c, req);
      const { rows: [h] } = await c.query(
        `SELECT h.*, dp.account_id AS partner_account_id FROM handbacks h
           JOIN delivery_partners dp ON dp.id = h.delivery_partner_id
          WHERE h.id = $1 AND h.merchant_id = $2 FOR UPDATE OF h`, [handbackId, m.id]);
      if (!h) throw notFound('Handback not found');
      if (h.status !== 'pending') throw conflict('This handback is already confirmed');
      const status = received === h.cash_due_cents ? 'confirmed' : 'disputed';
      const { rows: [u] } = await c.query(
        `UPDATE handbacks SET status = $2, cash_received_cents = $3, merchant_note = $4, confirmed_at = now()
          WHERE id = $1 RETURNING *`, [h.id, status, received, note]);
      // Parcels that couldn't be delivered are now back with the merchant.
      const { rows: returned } = await c.query(
        `UPDATE deliveries SET status = 'returned_to_merchant', updated_at = now()
          WHERE handback_id = $1 AND status = 'failed' RETURNING id, order_id`, [h.id]);
      for (const d of returned) {
        await addDeliveryEvent(c, d.id, { actor: 'merchant', accountId: req.account.id, type: 'returned_to_merchant' });
        if (d.order_id) {
          await c.query(`UPDATE orders SET status = 'returned', updated_at = now() WHERE id = $1`, [d.order_id]);
          await restockOrder(c, d.order_id);
        }
      }
      const { rows: [{ delivered }] } = await c.query(
        `SELECT COUNT(*)::int AS delivered FROM deliveries WHERE handback_id = $1 AND status = 'delivered'`, [h.id]);
      const report = {
        handback_id: h.id, status, delivered, parcels_returned: returned.length,
        cash_due_cents: h.cash_due_cents, cash_received_cents: received,
        difference_cents: received - h.cash_due_cents, note,
      };
      await notify(c, { accountId: req.account.id, type: 'handback_report', payload: report });
      await notify(c, { accountId: h.partner_account_id, type: 'handback_report', payload: report });
      return { handback: u, report };
    });
    res.json(result);
  }));

  // ───────────── End-of-day report ─────────────
  r.get('/reports/daily', need('reports', 'view'), ah(async (req, res) => {
    const m = await loadMerchant(pool, req);
    const tz = m.timezone;
    const day = date(req.query, 'date')
      ?? (await pool.query('SELECT (now() AT TIME ZONE $1)::date::text AS d', [tz])).rows[0].d;
    const params = [m.id, day, tz];
    const inDay = `(o.created_at AT TIME ZONE $3)::date = $2::date`;
    const [totals, byHour, byDay, popular, restock] = await Promise.all([
      pool.query(
        `SELECT COALESCE(SUM(o.subtotal_cents), 0)::bigint AS gross_sales_cents, COUNT(*)::int AS orders,
                (SELECT COALESCE(SUM(refund_cents), 0)::bigint FROM returns
                  WHERE merchant_id = $1 AND status = 'refunded' AND (refunded_at AT TIME ZONE $3)::date = $2::date) AS refunds_cents,
                (SELECT COUNT(*)::int FROM returns
                  WHERE merchant_id = $1 AND status = 'refunded' AND (refunded_at AT TIME ZONE $3)::date = $2::date) AS returns_refunded,
                (SELECT COUNT(*)::int FROM returns WHERE merchant_id = $1 AND status IN ('requested', 'approved')) AS returns_open
           FROM orders o WHERE o.merchant_id = $1 AND o.status <> 'cancelled' AND ${inDay}`, params),
      pool.query(
        `SELECT EXTRACT(HOUR FROM o.created_at AT TIME ZONE $3)::int AS hour,
                SUM(o.subtotal_cents)::bigint AS sales_cents, COUNT(*)::int AS orders
           FROM orders o WHERE o.merchant_id = $1 AND o.status <> 'cancelled' AND ${inDay}
          GROUP BY 1 ORDER BY 1`, params),
      pool.query(
        `SELECT g.d::date::text AS day, COALESCE(SUM(o.subtotal_cents), 0)::bigint AS sales_cents
           FROM generate_series($2::date - 6, $2::date, interval '1 day') AS g(d)
           LEFT JOIN orders o ON o.merchant_id = $1 AND o.status <> 'cancelled'
                             AND (o.created_at AT TIME ZONE $3)::date = g.d::date
          GROUP BY g.d ORDER BY g.d`, params),
      pool.query(
        `SELECT i.product_id, i.product_name AS name, SUM(i.quantity)::int AS units,
                SUM(i.amount_cents)::bigint AS revenue_cents
           FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE o.merchant_id = $1 AND o.status <> 'cancelled' AND ${inDay}
          GROUP BY 1, 2 ORDER BY units DESC, revenue_cents DESC LIMIT 5`, params),
      // Stock-up list: lasts < 3 days at the last 7 days' sales rate; suggest 14 days of stock.
      pool.query(
        `WITH sold AS (
           SELECT i.product_id, SUM(i.quantity)::numeric / 7 AS per_day
             FROM order_items i JOIN orders o ON o.id = i.order_id
            WHERE o.merchant_id = $1 AND o.status <> 'cancelled'
              AND (o.created_at AT TIME ZONE $3)::date BETWEEN $2::date - 6 AND $2::date
            GROUP BY 1)
         SELECT p.id AS product_id, p.name, p.sku, p.stock,
                ROUND(s.per_day, 2)::float AS sold_per_day,
                ROUND(p.stock / s.per_day, 1)::float AS days_left,
                GREATEST(CEIL(s.per_day * 14)::int - p.stock, 1) AS suggested_qty
           FROM products p JOIN sold s ON s.product_id = p.id
          WHERE p.merchant_id = $1 AND p.active AND p.stock < s.per_day * 3
          ORDER BY days_left`, params),
    ]);
    const t = totals.rows[0];
    res.json({
      date: day,
      timezone: tz,
      gross_sales_cents: t.gross_sales_cents,
      refunds_cents: t.refunds_cents,
      net_sales_cents: t.gross_sales_cents - t.refunds_cents,
      orders: t.orders,
      returns_refunded: t.returns_refunded,
      returns_open: t.returns_open,
      sales_by_hour: byHour.rows,
      sales_last_7_days: byDay.rows,
      popular_items: popular.rows,
      stock_up: restock.rows,
    });
  }));

  return r;
}
