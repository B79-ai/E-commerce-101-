// Walk-in sales: things sold outside the app — in the shop, by phone, at a market, on Facebook/Viber.
// Recording one lowers stock, counts in the day report and shows on the transaction timeline as W-018.
//   GET  /api/merchant/walk-in/products?q=      what can be sold: price, stock, selling units
//   POST /api/merchant/walk-in                  record a sale
//        { items: [{ product_id, quantity } | { product_id, unit_id, unit_qty }], channel, payment_method,
//          customer_label, discount_cents, credit_due_date, client_op_id, sold_at }
//   GET  /api/merchant/walk-in?day=YYYY-MM-DD   the sales of one day (default today) with totals
//   GET  /api/merchant/walk-in/:id              one sale with its lines
// Prices always come from the database, never from the phone. Amounts are Ks, typed by the merchant.
import { Router } from 'express';
import { withTx, stockReason, actAs } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { accountAuth } from '../auth.js';
import { str, int, num, oneOf, id, date, paramId } from '../validate.js';
import { merchantContext, need, logActivity } from '../control.js';

const CHANNELS = ['in_shop', 'phone', 'market', 'social'];
const PAYMENTS = ['cash', 'kpay', 'wavepay', 'bank_transfer', 'credit', 'other'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ks = (c) => `${Number(c).toLocaleString('en-US')} Ks`;
const refOf = (n) => `W-${String(n).padStart(3, '0')}`;

const SALE_SQL = `
  SELECT s.id, s.sale_no, 'W-' || lpad(s.sale_no::text, 3, '0') AS ref, s.channel, s.customer_label, s.payment_method,
         s.subtotal_cents, s.discount_cents, s.total_cents, s.sold_at, s.created_at, s.client_op_id,
         to_char(s.credit_due_date, 'YYYY-MM-DD') AS credit_due_date, s.credit_settled_at, s.credit_settled_method,
         s.recorded_by, COALESCE(ms.display_name, a.full_name) AS recorded_by_name,
         (SELECT json_agg(json_build_object('product_id', i.product_id, 'name', i.product_name, 'quantity', i.quantity,
                                            'unit_id', i.unit_id, 'unit_qty', i.unit_qty, 'unit_label', u.label,
                                            'unit_price_cents', i.unit_price_cents, 'amount_cents', i.amount_cents) ORDER BY i.id)
            FROM offline_sale_items i LEFT JOIN product_units u ON u.id = i.unit_id WHERE i.sale_id = s.id) AS items
    FROM offline_sales s
    JOIN accounts a ON a.id = s.recorded_by
    LEFT JOIN merchant_staff ms ON ms.account_id = s.recorded_by AND ms.merchant_id = s.merchant_id`;

/** Read and check the sale lines; the same product may appear in pieces and in a unit, but not twice the same way. */
function readLines(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw bad('items must be a list of 1–100 products');
  const lines = [];
  const seen = new Set();
  for (const it of items) {
    const productId = id(it, 'product_id', { required: true });
    const unitId = id(it, 'unit_id');
    const key = `${productId}:${unitId ?? '-'}`;
    if (seen.has(key)) throw bad('The same product is listed twice — add the quantities together');
    seen.add(key);
    if (unitId) lines.push({ productId, unitId, unitQty: num(it, 'unit_qty', { required: true, min: 0.001, max: 1_000_000 }) });
    else lines.push({ productId, unitId: null, quantity: int(it, 'quantity', { required: true, min: 1, max: 100_000 }) });
  }
  return lines;
}

export function merchantWalkInRouter({ pool }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));

  // The product picker on the walk-in screen.
  r.get('/products', need('walk_in', 'view'), ah(async (req, res) => {
    const q = req.query.q === undefined ? null : String(req.query.q).trim().slice(0, 60) || null;
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.sku, p.price_cents, p.stock,
              COALESCE((SELECT json_agg(json_build_object('id', u.id, 'label', u.label, 'code', u.code, 'base_qty', u.base_qty,
                                                         'step', u.step, 'price_cents', u.price_cents) ORDER BY u.base_qty)
                          FROM product_units u WHERE u.product_id = p.id AND u.active), '[]') AS units
         FROM products p
        WHERE p.merchant_id = $1 AND p.active
          AND ($2::text IS NULL OR p.name ILIKE '%' || $2 || '%' OR p.sku = upper($2) OR p.gtin = $2)
        ORDER BY p.stock = 0, p.name LIMIT 200`, [req.ctx.merchantId, q]);
    res.json({ products: rows });
  }));

  r.post('/', need('walk_in', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const lines = readLines(b.items);
    const channel = oneOf(b, 'channel', CHANNELS, { def: 'in_shop' });
    const payment = oneOf(b, 'payment_method', PAYMENTS, { def: 'cash' });
    const customerLabel = str(b, 'customer_label', { max: 120 });
    const discount = int(b, 'discount_cents', { min: 0, max: 2_000_000_000, def: 0 });
    let dueDate = null;
    if (payment === 'credit') {
      dueDate = date(b, 'credit_due_date', { required: true });
      if (!customerLabel) throw bad('A sale on credit needs the buyer’s name or phone');
    } else if (b.credit_due_date !== undefined && b.credit_due_date !== null) {
      throw bad('credit_due_date is only for sales on credit');
    }
    let opId = null;
    if (b.client_op_id !== undefined && b.client_op_id !== null) {
      if (!UUID.test(String(b.client_op_id))) throw bad('client_op_id must be a UUID');
      opId = String(b.client_op_id).toLowerCase();
    }
    // A sale recorded later (no internet in the shop) keeps the time it really happened: up to 30 days back.
    let soldAt = new Date();
    if (b.sold_at !== undefined && b.sold_at !== null) {
      soldAt = new Date(String(b.sold_at));
      if (Number.isNaN(soldAt.getTime())) throw bad('sold_at must be a date and time');
      if (soldAt.getTime() > Date.now() + 5 * 60000) throw bad('sold_at can’t be in the future');
      if (soldAt.getTime() < Date.now() - 30 * 86400000) throw bad('sold_at can be at most 30 days ago');
    }
    const m = req.ctx.merchantId;

    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account.id);   // named on the transaction timeline
      // One sale number at a time per shop (W-018, W-019 …).
      await c.query('SELECT id FROM merchants WHERE id = $1 FOR UPDATE', [m]);
      if (opId) {
        // The phone sent this sale before (weak connection, retry): give back the first one, don't sell twice.
        const { rows: [dup] } = await c.query(`${SALE_SQL} WHERE s.merchant_id = $1 AND s.client_op_id = $2`, [m, opId]);
        if (dup) return { sale: dup, duplicate: true };
      }
      const ids = [...new Set(lines.map((l) => l.productId))];
      const { rows: prods } = await c.query(
        `SELECT id, name, price_cents, stock FROM products WHERE merchant_id = $1 AND id = ANY($2) AND active ORDER BY id FOR UPDATE`, [m, ids]);
      if (prods.length !== ids.length) throw conflict('Some products are not in your shop or are switched off — refresh');
      const byId = new Map(prods.map((p) => [Number(p.id), p]));
      const unitIds = lines.filter((l) => l.unitId).map((l) => l.unitId);
      const { rows: units } = unitIds.length
        ? await c.query('SELECT id, product_id, label, base_qty, step, active FROM product_units WHERE id = ANY($1)', [unitIds]) : { rows: [] };
      const unitById = new Map(units.map((u) => [Number(u.id), u]));

      // Price and stock needed per line; the database's own unit rules (steps, whole stock units) are checked again on insert.
      const need_ = new Map();
      for (const l of lines) {
        const p = byId.get(l.productId);
        if (l.unitId) {
          const u = unitById.get(l.unitId);
          if (!u || Number(u.product_id) !== l.productId) throw bad('That selling unit does not belong to the product');
          if (!u.active) throw conflict('That selling unit is not sold any more');
          // Thousandths, so 2.5 kg and steps of 0.5 are compared without rounding errors.
          const milli = Math.round(l.unitQty * 1000);
          if (Math.abs(milli - l.unitQty * 1000) > 1e-6) throw bad('unit_qty can have at most 3 decimals');
          if (milli % Math.round(Number(u.step) * 1000) !== 0) throw bad('That quantity does not fit the unit’s steps', { unit: u.label, step: Number(u.step) });
          if ((milli * u.base_qty) % 1000 !== 0) throw bad('That quantity is not a whole number of stock units', { unit: u.label });
          l.stockQty = (milli * u.base_qty) / 1000;
          const { rows: [pr] } = await c.query('SELECT unit_price_for($1, $2) AS price', [l.unitId, l.unitQty]);
          l.price = pr.price;
          l.amount = Math.round(l.unitQty * pr.price);
        } else {
          l.stockQty = l.quantity;
          l.price = p.price_cents;
          l.amount = l.quantity * p.price_cents;
        }
        need_.set(l.productId, (need_.get(l.productId) ?? 0) + l.stockQty);
      }
      const short = prods.filter((p) => p.stock < need_.get(Number(p.id)));
      if (short.length) {
        throw conflict('Not enough in stock', { not_enough: short.map((p) => ({ product_id: p.id, name: p.name, in_stock: p.stock, wanted: need_.get(Number(p.id)) })) });
      }
      const subtotal = lines.reduce((s, l) => s + l.amount, 0);
      if (subtotal > 2_000_000_000) throw bad('This sale is too large to record at once');
      if (discount > subtotal) throw bad('The discount is more than the sale');

      const { rows: [{ next }] } = await c.query('SELECT COALESCE(MAX(sale_no), 0) + 1 AS next FROM offline_sales WHERE merchant_id = $1', [m]);
      const { rows: [s] } = await c.query(
        `INSERT INTO offline_sales (merchant_id, sale_no, channel, customer_label, payment_method, subtotal_cents, discount_cents, total_cents,
                                    recorded_by, client_op_id, sold_at, credit_due_date)
         VALUES ($1, $2, $3, $4, $5, $6::int, $7::int, $6::int - $7::int, $8, $9, $10, $11) RETURNING id`,
        [m, next, channel, customerLabel, payment, subtotal, discount, req.account.id, opId, soldAt, dueDate]);
      await stockReason(c, 'walk_in_sale', { accountId: req.account.id, note: refOf(next) });
      for (const l of lines) {
        const p = byId.get(l.productId);
        await c.query(
          `INSERT INTO offline_sale_items (sale_id, product_id, product_name, unit_price_cents, quantity, unit_id, unit_qty)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [s.id, p.id, p.name, l.price, l.stockQty, l.unitId, l.unitId ? l.unitQty : null]);
      }
      for (const [pid, qty] of need_) await c.query('UPDATE products SET stock = stock - $2, updated_at = now() WHERE id = $1', [pid, qty]);
      await logActivity(c, req, { category: 'walk_in', action: 'walk_in.sold', entityType: 'offline_sale', entityId: s.id,
        summary: `Walk-in sale ${refOf(next)} · ${ks(subtotal - discount)} · ${payment}` });
      const { rows: [sale] } = await c.query(`${SALE_SQL} WHERE s.id = $1`, [s.id]);
      return { sale, duplicate: false };
    });
    res.status(out.duplicate ? 200 : 201).json(out);
  }));

  r.get('/', need('walk_in', 'view'), ah(async (req, res) => {
    const day = req.query.day;
    if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(day))) throw bad('day must be a date like 2026-11-30');
    // Days are counted in the shop's own time zone.
    const { rows } = await pool.query(
      `${SALE_SQL} JOIN merchants m ON m.id = s.merchant_id
        WHERE s.merchant_id = $1 AND (s.sold_at AT TIME ZONE m.timezone)::date = COALESCE($2::date, (now() AT TIME ZONE m.timezone)::date)
        ORDER BY s.sold_at DESC, s.id DESC`, [req.ctx.merchantId, day ?? null]);
    const sum = (key) => {
      const o = {};
      for (const x of rows) o[x[key]] = (o[x[key]] ?? 0) + x.total_cents;
      return o;
    };
    res.json({
      sales: rows,
      totals: { count: rows.length, total_cents: rows.reduce((t, x) => t + x.total_cents, 0),
        pieces: rows.reduce((t, x) => t + (x.items || []).reduce((a, i) => a + Number(i.unit_qty ?? i.quantity), 0), 0),
        by_channel: sum('channel'), by_payment: sum('payment_method') },
    });
  }));

  r.get('/:id', need('walk_in', 'view'), ah(async (req, res) => {
    const { rows: [sale] } = await pool.query(`${SALE_SQL} WHERE s.id = $1 AND s.merchant_id = $2`, [paramId(req.params.id), req.ctx.merchantId]);
    if (!sale) throw notFound('Sale not found');
    res.json({ sale });
  }));

  return r;
}
