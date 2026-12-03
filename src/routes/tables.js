// Café & restaurant: tables with QR codes (merchant) and ordering from the table (guest).
//
// Merchant  /api/merchant/tables …   set up tables, print QR cards, live tables, kitchen status, close the bill
// Guest     /api/tables/:code …      open the menu from the table QR, order rounds, call waiter, ask for the bill
import { Router } from 'express';
import QRCode from 'qrcode';
import { withTx, notify, stockReason, actAs } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { accountAuth, customerAuth } from '../auth.js';
import { randomToken, sha256 } from '../security.js';
import { str, int, oneOf, bool, id, paramId } from '../validate.js';
import { merchantContext, need, ownerOnly, logActivity } from '../control.js';
import { upsertCustomer } from './customer.js';
import { MARK_PATHS } from '../brand.js';

const CODE_RE = /^[A-Za-z0-9_-]{8,40}$/;
const newCode = () => randomToken(9);                       // 12 url-safe characters
const ks = (v) => `${Number(v).toLocaleString('en-US')} Ks`;
const xml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

/** The link inside the QR: opens the shop's Mini App in Telegram with this table filled in. */
export const tableLink = (config, code) => `https://t.me/${config.botUsername || 'your_bot'}?startapp=tbl_${code}`;

/** One printable card (SVG, 600 × 840): shop name, table name, QR code, short instruction. */
export async function tableCardSvg(config, { shopName, label, area, code }) {
  const qr = await QRCode.toString(tableLink(config, code), { type: 'svg', errorCorrectionLevel: 'M', margin: 0 });
  const inner = qr.replace('<svg ', '<svg x="130" y="262" width="340" height="340" ');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="840" viewBox="0 0 600 840" role="img" aria-label="QR code for table ${xml(label)}">
<rect x="4" y="4" width="592" height="832" rx="36" fill="#FFFFFF" stroke="#111827" stroke-width="4"/>
<text x="300" y="96" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="34" font-weight="600" fill="#374151">${xml(shopName)}</text>
<text x="300" y="180" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="84" font-weight="800" fill="#111827">${xml(label)}</text>
${area ? `<text x="300" y="216" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="24" fill="#5B6270">${xml(area)}</text>` : ''}
${inner}
<text x="300" y="680" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="34" font-weight="700" fill="#111827">Scan to see the menu &amp; order</text>
<text x="300" y="724" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="24" fill="#5B6270">Open with your phone camera or Telegram</text>
<svg x="40" y="762" width="44" height="44" viewBox="0 0 512 512">${MARK_PATHS}</svg>
<text x="94" y="792" font-family="Inter, Arial, sans-serif" font-size="22" font-weight="800" fill="#13233F">Zak</text>
<text x="560" y="790" text-anchor="end" font-family="Inter, Arial, sans-serif" font-size="18" fill="#9AA1AE">Table code ${xml(code)}</text>
</svg>`;
}

async function shopOf(db, req) {
  const { rows: [m] } = await db.query('SELECT * FROM merchants WHERE id = $1', [req.ctx?.merchantId]);
  if (!m) throw conflict('Set up your shop first');
  return m;
}

async function tableOf(db, merchantId, tableId) {
  const { rows: [t] } = await db.query('SELECT * FROM dining_tables WHERE id = $1 AND merchant_id = $2', [tableId, merchantId]);
  if (!t) throw notFound('Table not found');
  return t;
}

const publicTable = ({ qr_token_hash, ...t }, config) => ({ ...t, qr_link: t.qr_code ? tableLink(config, t.qr_code) : null });

// Kitchen flow for dine-in orders.
const NEXT = { placed: ['confirmed', 'preparing', 'cancelled'], confirmed: ['preparing', 'cancelled'], preparing: ['ready', 'served'], ready: ['served'] };

export function merchantTablesRouter({ pool, config }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));

  // Turn dine-in on/off for the shop (Café & restaurant).
  r.put('/dine-in', ownerOnly, ah(async (req, res) => {
    const enabled = bool(req.body || {}, 'enabled');
    if (enabled === null) throw bad('enabled must be true or false');
    const { rows: [m] } = await pool.query('UPDATE merchants SET dine_in_enabled = $2, updated_at = now() WHERE id = $1 RETURNING dine_in_enabled', [req.ctx.merchantId, enabled]);
    await logActivity(pool, req, { category: 'settings', action: 'shop.dine_in', entityType: 'merchant', entityId: req.ctx.merchantId,
      summary: enabled ? 'Turned on dine-in (table QR ordering)' : 'Turned off dine-in', changes: { dine_in_enabled: { to: enabled } } });
    res.json(m);
  }));

  // Set-up list (all tables, with the link inside each QR).
  r.get('/', need('shop_settings', 'view'), ah(async (req, res) => {
    const { rows } = await pool.query('SELECT * FROM dining_tables WHERE merchant_id = $1 ORDER BY active DESC, label', [req.ctx.merchantId]);
    res.json({ tables: rows.map((t) => publicTable(t, config)) });
  }));

  r.post('/', need('shop_settings', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const label = str(b, 'label', { required: true, max: 20 });
    const area = str(b, 'area', { max: 40 });
    const seats = int(b, 'seats', { min: 1, max: 50, def: 4 });
    const m = await shopOf(pool, req);
    if (!m.dine_in_enabled) throw conflict('Turn on dine-in for your shop first');
    const code = newCode();
    let t;
    try {
      ({ rows: [t] } = await pool.query(
        `INSERT INTO dining_tables (merchant_id, label, area, seats, qr_code, qr_token_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [m.id, label, area, seats, code, sha256(code)]));
    } catch (err) {
      if (err.code === '23505') throw conflict(`There is already a table called ${label}`);
      throw err;
    }
    await logActivity(pool, req, { category: 'settings', action: 'table.created', entityType: 'dining_table', entityId: t.id, summary: `Added table ${label}` });
    res.status(201).json({ table: publicTable(t, config) });
  }));

  r.patch('/:id', need('shop_settings', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const before = await tableOf(pool, req.ctx.merchantId, paramId(req.params.id));
    const label = str(b, 'label', { max: 20 });
    const area = b.area === null ? null : str(b, 'area', { max: 40 });
    const seats = int(b, 'seats', { min: 1, max: 50 });
    const active = bool(b, 'active');
    let t;
    try {
      ({ rows: [t] } = await pool.query(
        `UPDATE dining_tables SET label = COALESCE($2, label), area = CASE WHEN $6 THEN $3 ELSE area END,
                seats = COALESCE($4, seats), active = COALESCE($5, active) WHERE id = $1 RETURNING *`,
        [before.id, label, area, seats, active, 'area' in b]));
    } catch (err) {
      if (err.code === '23505') throw conflict(`There is already a table called ${label}`);
      throw err;
    }
    await logActivity(pool, req, { category: 'settings', action: 'table.updated', entityType: 'dining_table', entityId: t.id, summary: `Changed table ${t.label}` });
    res.json({ table: publicTable(t, config) });
  }));

  // "Make new code": the printed card stops working, a new one must be printed.
  r.post('/:id/qr/rotate', need('shop_settings', 'edit'), ah(async (req, res) => {
    const t0 = await tableOf(pool, req.ctx.merchantId, paramId(req.params.id));
    const code = newCode();
    const { rows: [t] } = await pool.query(
      'UPDATE dining_tables SET qr_code = $2, qr_token_hash = $3, qr_rotated_at = now() WHERE id = $1 RETURNING *', [t0.id, code, sha256(code)]);
    await logActivity(pool, req, { category: 'settings', action: 'table.qr_rotated', entityType: 'dining_table', entityId: t.id, summary: `Made a new QR code for table ${t.label}` });
    res.json({ table: publicTable(t, config) });
  }));

  // One card as an SVG image (download / share / print).
  r.get('/:id/qr.svg', need('shop_settings', 'view'), ah(async (req, res) => {
    const m = await shopOf(pool, req);
    const t = await tableOf(pool, m.id, paramId(req.params.id));
    if (!t.qr_code) throw conflict('This table has no QR code yet — make a new code');
    const svg = await tableCardSvg(config, { shopName: m.name, label: t.label, area: t.area, code: t.qr_code });
    res.set({ 'Content-Type': 'image/svg+xml; charset=utf-8', 'Content-Disposition': `inline; filename="table-${t.label.replace(/[^A-Za-z0-9_-]/g, '_')}.svg"`, 'Cache-Control': 'no-store' });
    res.send(svg);
  }));

  // All cards on A4 pages, 4 per page: open, then Print → "Save as PDF" or a printer.
  r.get('/qr-cards', need('shop_settings', 'view'), ah(async (req, res) => {
    const m = await shopOf(pool, req);
    const { rows } = await pool.query('SELECT * FROM dining_tables WHERE merchant_id = $1 AND active AND qr_code IS NOT NULL ORDER BY label', [m.id]);
    if (!rows.length) throw conflict('Add a table first');
    const cards = await Promise.all(rows.map((t) => tableCardSvg(config, { shopName: m.name, label: t.label, area: t.area, code: t.qr_code })));
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${xml(m.name)} · table QR cards</title>
<style>
@page { size: A4; margin: 12mm; }
body { margin: 0; font-family: Arial, sans-serif; }
.sheet { display: grid; grid-template-columns: 1fr 1fr; gap: 10mm; }
.card { break-inside: avoid; } .card svg { width: 100%; height: auto; display: block; }
.hint { margin: 0 0 8mm; color: #374151; font-size: 12pt; } @media print { .hint { display: none; } }
</style></head><body>
<p class="hint">${rows.length} table cards. Print this page (or “Save as PDF”), cut along the borders and place one card on each table.</p>
<div class="sheet">${cards.map((c) => `<div class="card">${c}</div>`).join('\n')}</div>
</body></html>`);
  }));

  // Live tables: state of every table, the open bill with its items, open waiter / bill calls.
  r.get('/live', need('orders', 'view'), ah(async (req, res) => {
    const mid = req.ctx.merchantId;
    const { rows: tables } = await pool.query('SELECT * FROM dining_table_status WHERE merchant_id = $1 ORDER BY label', [mid]);
    const { rows: orders } = await pool.query(
      `SELECT o.id, o.table_id, o.dining_session_id, o.status, o.customer_note, o.subtotal_cents, o.created_at,
              json_agg(json_build_object('name', i.product_name, 'quantity', i.quantity, 'unit_price_cents', i.unit_price_cents) ORDER BY i.id) AS items
         FROM orders o JOIN order_items i ON i.order_id = o.id
         JOIN dining_sessions s ON s.id = o.dining_session_id AND s.closed_at IS NULL
        WHERE o.merchant_id = $1 AND o.order_type = 'dine_in' AND o.status <> 'cancelled'
        GROUP BY o.id ORDER BY o.id`, [mid]);
    const { rows: calls } = await pool.query(
      `SELECT c.id, c.kind, c.created_at, t.label, t.id AS table_id FROM table_calls c JOIN dining_tables t ON t.id = c.table_id
        WHERE c.merchant_id = $1 AND c.status = 'open' ORDER BY c.created_at`, [mid]);
    res.json({ tables: tables.map((t) => ({ ...t, orders: orders.filter((o) => String(o.table_id) === String(t.table_id)) })), calls });
  }));

  // Kitchen status of a dine-in order: placed → (confirmed) → preparing → ready → served, or cancelled.
  r.post('/orders/:orderId/status', need('orders', 'edit'), ah(async (req, res) => {
    const status = oneOf(req.body || {}, 'status', ['confirmed', 'preparing', 'ready', 'served', 'cancelled'], { required: true });
    const o = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [o0] } = await c.query(
        `SELECT * FROM orders WHERE id = $1 AND merchant_id = $2 AND order_type = 'dine_in' FOR UPDATE`, [paramId(req.params.orderId), req.ctx.merchantId]);
      if (!o0) throw notFound('Order not found');
      if (!(NEXT[o0.status] || []).includes(status)) throw conflict(`Can't change a ${o0.status} order to ${status}`);
      if (status === 'cancelled') {
        await stockReason(c, 'cancelled', { accountId: req.account.id });
        await c.query(
          `UPDATE products p SET stock = p.stock + x.qty FROM (SELECT product_id, SUM(quantity)::int AS qty FROM order_items WHERE order_id = $1 GROUP BY product_id) x
            WHERE p.id = x.product_id`, [o0.id]);
      }
      const { rows: [o1] } = await c.query('UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING id, status, table_id', [o0.id, status]);
      await logActivity(c, req, { category: 'orders', action: `dine_in.${status}`, entityType: 'order', entityId: o0.id,
        summary: `Table order #${o0.id}: ${o0.status} → ${status}`, changes: { status: { from: o0.status, to: status } } });
      return o1;
    });
    res.json({ order: o });
  }));

  // "Paid · free table": closes the open bill and clears its calls. The amount paid is recorded.
  r.post('/:id/close', need('orders', 'edit'), ah(async (req, res) => {
    const t = await tableOf(pool, req.ctx.merchantId, paramId(req.params.id));
    const paid = int(req.body || {}, 'paid_cents', { min: 0, max: 1_000_000_000 });
    const method = oneOf(req.body || {}, 'paid_method', ['cash', 'bank', 'credit'], { def: 'cash' });   // how the bill was paid
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [s] } = await c.query('SELECT * FROM dining_sessions WHERE table_id = $1 AND closed_at IS NULL FOR UPDATE', [t.id]);
      if (!s) throw conflict('This table has no open bill');
      const { rows: [{ bill, waiting }] } = await c.query(
        `SELECT COALESCE(SUM(subtotal_cents) FILTER (WHERE status <> 'cancelled'), 0)::int AS bill,
                COUNT(*) FILTER (WHERE status IN ('placed', 'confirmed'))::int AS waiting
           FROM orders WHERE dining_session_id = $1`, [s.id]);
      if (waiting) throw conflict('Some rounds are not confirmed yet — confirm or cancel them first');
      const amount = paid ?? bill;
      await c.query('UPDATE dining_sessions SET closed_at = now(), paid_cents = $2, closed_by = $3, paid_method = $4 WHERE id = $1', [s.id, amount, req.account.id, method]);
      await c.query(`UPDATE table_calls SET status = 'done', done_at = now(), done_by = $2 WHERE table_id = $1 AND status = 'open'`, [t.id, req.account.id]);
      await logActivity(c, req, { category: 'money', action: 'dine_in.paid', entityType: 'dining_table', entityId: t.id,
        summary: `Table ${t.label} paid ${ks(amount)} by ${method} (bill ${ks(bill)})`, changes: { bill_cents: { to: bill }, paid_cents: { to: amount }, paid_method: { to: method } } });
      return { session_id: s.id, bill_cents: bill, paid_cents: amount, paid_method: method };
    });
    res.json(out);
  }));

  r.post('/calls/:callId/done', need('orders', 'edit'), ah(async (req, res) => {
    const { rows: [call] } = await pool.query(
      `UPDATE table_calls SET status = 'done', done_at = now(), done_by = $3 WHERE id = $1 AND merchant_id = $2 AND status = 'open' RETURNING id, kind, status`,
      [paramId(req.params.callId), req.ctx.merchantId, req.account.id]);
    if (!call) throw notFound('No open call with this id');
    res.json({ call });
  }));

  return r;
}

/** Find an active table (and its shop) from the code in the QR. */
async function tableByCode(db, code, { lock = false } = {}) {
  if (!CODE_RE.test(code)) throw notFound('This table QR is not valid');
  const { rows: [t] } = await db.query(
    `SELECT t.*, m.name AS shop_name, m.handle AS shop_handle, m.is_open, m.dine_in_enabled, m.verification_status, m.account_id AS owner_account_id
       FROM dining_tables t JOIN merchants m ON m.id = t.merchant_id
      WHERE t.qr_token_hash = $1 ${lock ? 'FOR UPDATE OF t' : ''}`, [sha256(code)]);
  if (!t || !t.active || !t.dine_in_enabled || t.verification_status !== 'approved') {
    throw notFound('This table QR is not in use any more — ask the staff for help');
  }
  return t;
}

export function customerTablesRouter({ pool, config }) {
  const r = Router();
  const auth = customerAuth(config);
  const code = (req) => String(req.params.code || '');

  // What the guest sees after scanning: café, table, menu, and the table's open bill.
  r.get('/:code', auth, ah(async (req, res) => {
    const t = await tableByCode(pool, code(req));
    const { rows: menu } = await pool.query(
      `SELECT id, name, category, price_cents, (stock > 0) AS available, image_file_id FROM products
        WHERE merchant_id = $1 AND active AND sell_to <> 'wholesale' ORDER BY category NULLS LAST, name`, [t.merchant_id]);
    const { rows: [bill] } = await pool.query(
      `SELECT s.id AS session_id, COALESCE(SUM(o.subtotal_cents) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS bill_cents, COUNT(o.id)::int AS rounds
         FROM dining_sessions s LEFT JOIN orders o ON o.dining_session_id = s.id
        WHERE s.table_id = $1 AND s.closed_at IS NULL GROUP BY s.id`, [t.id]);
    res.json({ shop: { name: t.shop_name, handle: t.shop_handle, is_open: t.is_open },
      table: { label: t.label, area: t.area, seats: t.seats }, menu, bill: bill ?? null });
  }));

  // Order a round. Prices and stock come from the database. The first round opens the table's bill.
  r.post('/:code/orders', auth, ah(async (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 50) throw bad('items must be a list of 1–50 menu items');
    const wanted = new Map();
    for (const it of b.items) {
      const pid = id(it, 'product_id', { required: true });
      wanted.set(pid, (wanted.get(pid) ?? 0) + int(it, 'quantity', { required: true, min: 1, max: 50 }));
    }
    const note = str(b, 'note', { max: 500 });
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const t = await tableByCode(c, code(req), { lock: true });     // locking the table: two guests ordering at once share one bill
      if (!t.is_open) throw conflict('The café is closed right now');
      const ids = [...wanted.keys()];
      const { rows: items } = await c.query(
        `SELECT id, name, price_cents, stock, warranty_days, warranty_covers FROM products
          WHERE merchant_id = $1 AND id = ANY($2) AND active AND sell_to <> 'wholesale' ORDER BY id FOR UPDATE`, [t.merchant_id, ids]);
      if (items.length !== ids.length) throw conflict('Some items are no longer on the menu — refresh');
      const short = items.filter((p) => p.stock < wanted.get(p.id));
      if (short.length) throw conflict('Sold out', { sold_out: short.map((p) => ({ product_id: p.id, name: p.name, available: p.stock })) });

      const name = [req.tgUser.first_name, req.tgUser.last_name].filter(Boolean).join(' ').slice(0, 120) || 'Guest';
      const customer = await upsertCustomer(c, req.tgUser, { fullName: name, phone: null, phoneSource: null });
      let { rows: [s] } = await c.query('SELECT id FROM dining_sessions WHERE table_id = $1 AND closed_at IS NULL', [t.id]);
      if (!s) ({ rows: [s] } = await c.query('INSERT INTO dining_sessions (merchant_id, table_id) VALUES ($1, $2) RETURNING id', [t.merchant_id, t.id]));

      await stockReason(c, 'table_order');
      const subtotal = items.reduce((sum, p) => sum + p.price_cents * wanted.get(p.id), 0);
      const { rows: [o] } = await c.query(
        `INSERT INTO orders (merchant_id, customer_id, order_type, table_id, dining_session_id, contact_name, payment_method,
                             customer_note, subtotal_cents, delivery_fee_cents, total_cents)
         VALUES ($1, $2, 'dine_in', $3, $4, $5, 'pay_at_counter', $6, $7, 0, $7) RETURNING id, status, created_at`,
        [t.merchant_id, customer.id, t.id, s.id, name, note, subtotal]);
      for (const p of items) {
        await c.query(
          `INSERT INTO order_items (order_id, product_id, product_name, unit_price_cents, quantity, warranty_days, warranty_covers)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`, [o.id, p.id, p.name, p.price_cents, wanted.get(p.id), p.warranty_days, p.warranty_covers]);
        await c.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [p.id, wanted.get(p.id)]);
      }
      const { rows: [{ bill }] } = await c.query(
        `SELECT COALESCE(SUM(subtotal_cents) FILTER (WHERE status <> 'cancelled'), 0)::int AS bill FROM orders WHERE dining_session_id = $1`, [s.id]);
      await notify(c, { accountId: t.owner_account_id, type: 'table_order',
        payload: { table: t.label, order_id: o.id, total_cents: subtotal, note } });
      return { order: { ...o, table: t.label, subtotal_cents: subtotal,
        items: items.map((p) => ({ product_id: p.id, name: p.name, quantity: wanted.get(p.id), unit_price_cents: p.price_cents })) },
        bill_cents: bill };
    });
    res.status(201).json(out);
  }));

  // "Call waiter" / "Ask for the bill". Pressing again while the call is open changes nothing.
  r.post('/:code/calls', auth, ah(async (req, res) => {
    const kind = oneOf(req.body || {}, 'kind', ['waiter', 'bill'], { required: true });
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const t = await tableByCode(c, code(req), { lock: true });
      const { rows: [s] } = await c.query('SELECT id FROM dining_sessions WHERE table_id = $1 AND closed_at IS NULL', [t.id]);
      if (kind === 'bill' && !s) throw conflict('Nothing ordered at this table yet');
      await c.query(
        `INSERT INTO table_calls (merchant_id, table_id, session_id, kind) VALUES ($1, $2, $3, $4)
         ON CONFLICT (table_id, kind) WHERE status = 'open' DO NOTHING`, [t.merchant_id, t.id, s?.id ?? null, kind]);
      if (kind === 'bill') await c.query('UPDATE dining_sessions SET bill_requested_at = COALESCE(bill_requested_at, now()) WHERE id = $1', [s.id]);
      await notify(c, { accountId: t.owner_account_id, type: kind === 'bill' ? 'table_bill' : 'table_waiter', payload: { table: t.label } });
      return { table: t.label, kind, status: 'open' };
    });
    res.status(201).json({ call: out });
  }));

  return r;
}
