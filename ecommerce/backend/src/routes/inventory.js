// Merchant inventory: stock control, turnover rate, best → least sold ranking.
//   GET  /api/merchant/inventory?days=30              each product: stock, reorder level, sold, turnover, days left, rank
//   POST /api/merchant/inventory/:productId/adjust     { change: +12, reason: 'received' | 'count' | 'damaged' | 'returned' | 'other', note }
//   GET  /api/merchant/inventory/:productId/movements  stock history (who, why, before → after)
import { Router } from 'express';
import { withTx, stockReason, actAs } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { accountAuth } from '../auth.js';
import { str, int, oneOf, paramId } from '../validate.js';
import { merchantContext, need, logActivity } from '../control.js';

const num = (v) => (v === null || v === undefined ? null : Number(v));

const classify = (turnover, sold) => {
  if (!sold) return 'not_selling';
  if (turnover === null) return 'fast';          // sold everything it had
  if (turnover >= 4) return 'fast';
  if (turnover >= 1) return 'normal';
  return 'slow';
};

export function merchantInventoryRouter({ pool }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));

  r.get('/', need('products', 'view'), ah(async (req, res) => {
    const days = int(req.query.days === undefined ? {} : { days: Number(req.query.days) }, 'days', { min: 1, max: 365, def: 30 });
    const { rows } = await pool.query(
      `SELECT * FROM inventory_report($1, now() - make_interval(days => $2), now())`, [req.ctx.merchantId, days]);
    const { rows: payRows } = await pool.query(
      `SELECT * FROM product_sales_by_payment($1, now() - make_interval(days => $2), now())`, [req.ctx.merchantId, days]);
    const pay = new Map(payRows.map((x) => [String(x.product_id), x]));
    const PAY_KEYS = ['cash_cents', 'bank_cents', 'credit_cents', 'credit_open_cents', 'unpaid_cents', 'other_cents'];
    const products = rows.map((p) => {
      const pp = pay.get(String(p.product_id));
      const out = { ...p, average_stock: num(p.average_stock), turnover: num(p.turnover), days_of_stock: num(p.days_of_stock),
        stock_value_cents: num(p.stock_value_cents), amount_cents: num(p.amount_cents),
        payments: Object.fromEntries(PAY_KEYS.map((k) => [k, pp ? Number(pp[k]) : 0])) };
      out.state = p.stock_now === 0 ? 'out_of_stock' : (p.stock_now <= p.reorder_level ? 'reorder' : 'ok');
      out.speed = classify(out.turnover, p.units_sold);
      return out;
    });
    const sold = products.reduce((s, p) => s + p.units_sold, 0);
    const avgStock = products.reduce((s, p) => s + (p.average_stock ?? 0), 0);
    res.json({
      days,
      totals: {
        items_in_stock: products.reduce((s, p) => s + p.stock_now, 0),
        stock_value_cents: products.reduce((s, p) => s + p.stock_value_cents, 0),
        to_reorder: products.filter((p) => p.state !== 'ok').length,
        units_sold: sold,
        amount_cents: products.reduce((s, p) => s + p.amount_cents, 0),
        turnover: avgStock ? Math.round((sold / avgStock) * 100) / 100 : null,
        payments: Object.fromEntries(PAY_KEYS.map((k) => [k, products.reduce((s, p) => s + p.payments[k], 0)])),
      },
      products,                                                    // already ranked: most sold first
      least_sold: products.filter((p) => p.stock_now > 0 || p.units_sold > 0).slice(-3).reverse(),
    });
  }));

  // Money still owed on credit (who, how much, due date, overdue), oldest due first.
  r.get('/credits', need('reports', 'view'), ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT source, ref_id, ref_no, buyer, amount_cents, sold_at, to_char(due_date, 'YYYY-MM-DD') AS due_date, overdue
         FROM credit_outstanding WHERE merchant_id = $1 ORDER BY due_date, ref_id`, [req.ctx.merchantId]);
    const credits = rows.map((x) => ({ ...x, amount_cents: Number(x.amount_cents) }));
    res.json({ credits, total_cents: credits.reduce((s, x) => s + x.amount_cents, 0),
      overdue_cents: credits.filter((x) => x.overdue).reduce((s, x) => s + x.amount_cents, 0) });
  }));

  // The buyer paid what they owed (in cash or by bank) — the sale stays "credit", marked settled.
  r.post('/credits/:source/:id/settle', need('orders', 'edit'), ah(async (req, res) => {
    const source = oneOf(req.params, 'source', ['order', 'walk_in'], { required: true });
    const method = oneOf(req.body || {}, 'method', ['cash', 'bank'], { required: true });
    const table = source === 'order' ? 'orders' : 'offline_sales';
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [x] } = await c.query(
        `UPDATE ${table} SET credit_settled_at = now(), credit_settled_method = $3
          WHERE id = $1 AND merchant_id = $2 AND payment_method = 'credit' AND credit_settled_at IS NULL
          RETURNING id, total_cents`, [paramId(req.params.id), req.ctx.merchantId, method]);
      if (!x) throw notFound('No open credit with this number');
      await logActivity(c, req, { category: 'money', action: 'credit.settled', entityType: source === 'order' ? 'order' : 'offline_sale', entityId: x.id,
        summary: `Credit of ${Number(x.total_cents).toLocaleString('en-US')} Ks paid (${method})` });
      return x;
    });
    res.json({ settled: { source, id: out.id, method } });
  }));

  r.post('/:productId/adjust', need('products', 'edit'), ah(async (req, res) => {
    const b = req.body || {};
    const change = int(b, 'change', { required: true, min: -1_000_000, max: 1_000_000 });
    if (change === 0) throw bad('change must not be 0');
    const reason = oneOf(b, 'reason', ['received', 'count', 'damaged', 'returned', 'other'], { required: true });
    const note = str(b, 'note', { max: 300 });
    const out = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const { rows: [p0] } = await c.query('SELECT id, name, stock FROM products WHERE id = $1 AND merchant_id = $2 FOR UPDATE',
        [paramId(req.params.productId), req.ctx.merchantId]);
      if (!p0) throw notFound('Product not found');
      if (p0.stock + change < 0) throw conflict(`Only ${p0.stock} in stock — can't remove ${-change}`);
      await stockReason(c, reason, { accountId: req.account.id, note });
      const { rows: [p] } = await c.query('UPDATE products SET stock = stock + $2 WHERE id = $1 RETURNING id, name, stock', [p0.id, change]);
      await logActivity(c, req, { category: 'products', action: 'stock.adjusted', entityType: 'product', entityId: p.id,
        summary: `Stock of ${p.name}: ${p0.stock} → ${p.stock} (${reason})`, changes: { stock: { from: p0.stock, to: p.stock } } });
      return p;
    });
    res.json({ product: out });
  }));

  r.get('/:productId/movements', need('products', 'view'), ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.change, s.stock_after, s.stock_after - s.change AS stock_before, s.reason, s.note, s.created_at, a.full_name AS by_name
         FROM stock_movements s LEFT JOIN accounts a ON a.id = s.account_id
        WHERE s.product_id = $1 AND s.merchant_id = $2 ORDER BY s.id DESC LIMIT 200`,
      [paramId(req.params.productId), req.ctx.merchantId]);
    res.json({ movements: rows });
  }));

  return r;
}
