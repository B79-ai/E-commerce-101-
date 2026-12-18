// Transaction history timeline for the merchant: every sale — delivery, takeaway, dine-in, walk-in, wholesale —
// sorted into Ongoing (waiting for the shop), Processing and Done, each with its steps (time + who).
//   GET /api/merchant/transactions?stage=ongoing|processing|done&type=delivery|takeaway|dine_in|walk_in|wholesale
//                                  &from=YYYY-MM-DD&to=YYYY-MM-DD&q=TXN-1047&limit=50&before=<started_at ISO>
//   GET /api/merchant/transactions/:source/:id     one transaction: steps + items
import { Router } from 'express';
import { ah, bad, notFound } from '../errors.js';
import { accountAuth } from '../auth.js';
import { oneOf, paramId } from '../validate.js';
import { merchantContext, need } from '../control.js';

const LABEL = {
  placed: 'Order placed', confirmed: 'Confirmed', preparing: 'Preparing', ready: 'Ready · customer told', served: 'Served',
  out_for_delivery: 'Picked up by delivery', delivered: 'Delivered', delivery_failed: 'Not delivered', picked_up: 'Picked up · code checked',
  paid: 'Paid · table free', credit_paid: 'Credit paid', cancelled: 'Cancelled', returned: 'Returned to shop', sold: 'Sold in shop',
};

// The steps each kind of sale goes through, so the app can show what's next ("Next: Delivered").
function plan(t) {
  const credit = t.payment_method === 'credit' || t.paid_method === 'credit';
  const base = {
    delivery: ['placed', 'confirmed', 'out_for_delivery', 'delivered'],
    wholesale: t.order_type === 'takeaway' ? ['placed', 'preparing', 'ready', 'picked_up'] : ['placed', 'confirmed', 'out_for_delivery', 'delivered'],
    takeaway: ['placed', 'preparing', 'ready', 'picked_up'],
    dine_in: ['placed', 'preparing', 'served', 'paid'],
    walk_in: ['sold'],
  }[t.type];
  return credit && t.type !== 'dine_in' ? [...base, 'credit_paid'] : base;
}

/** Done steps (from the database) + the steps still to come; the current position and progress. */
function timeline(t, steps) {
  const done = steps.map((s) => ({ step: s.step, title: LABEL[s.step] ?? s.step, at: s.at, actor: s.actor, who: s.who, details: s.details, done: true }));
  const seen = new Set(steps.map((s) => s.step));
  const ended = t.outcome === 'cancelled' || t.outcome === 'returned';
  const p = plan(t);
  // A step can be skipped (dine-in "preparing" when the kitchen serves straight away): anything before the
  // furthest step reached counts as passed, so only later steps are still to come.
  const reached = Math.max(-1, ...p.map((s, i) => (seen.has(s) ? i : -1)));
  const todo = ended ? [] : p.slice(reached + 1).filter((s) => !seen.has(s))
    .map((s) => ({ step: s, title: LABEL[s], at: null, actor: null, who: null, done: false }));
  const total = done.length + todo.length;
  return {
    steps: [...done, ...todo],
    now: ended ? LABEL[t.outcome] : todo.length ? `Next: ${todo[0].title}` : (done.at(-1)?.title ?? ''),
    progress: { done: done.length, total },
  };
}

const STEPS_SQL = `
  SELECT s.source, s.ref_id, s.step, s.actor, s.at, s.details,
         COALESCE(ms.display_name, a.full_name, CASE s.actor WHEN 'customer' THEN 'Customer' WHEN 'system' THEN 'Automatic' END) AS who
    FROM transaction_steps s
    LEFT JOIN accounts a ON a.id = s.account_id
    LEFT JOIN merchant_staff ms ON ms.account_id = s.account_id AND ms.merchant_id = s.merchant_id
   WHERE s.merchant_id = $1 AND (s.source, s.ref_id) IN (SELECT * FROM unnest($2::text[], $3::bigint[]))
   ORDER BY s.at, s.id`;

export function merchantTransactionsRouter({ pool }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));

  r.get('/', need('orders', 'view'), ah(async (req, res) => {
    const qy = req.query;
    const stage = oneOf(qy, 'stage', ['all', 'ongoing', 'processing', 'done'], { def: 'all' });
    const type = oneOf(qy, 'type', ['all', 'delivery', 'takeaway', 'dine_in', 'walk_in', 'wholesale'], { def: 'all' });
    for (const k of ['from', 'to']) if (qy[k] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(qy[k]))) throw bad(`${k} must be a date like 2026-11-30`);
    const limit = Math.min(Math.max(parseInt(qy.limit ?? '50', 10) || 50, 1), 200);
    let before = null;
    if (qy.before !== undefined) { before = new Date(String(qy.before)); if (Number.isNaN(before.getTime())) throw bad('before must be a date and time'); }
    const search = qy.q === undefined ? null : String(qy.q).trim().slice(0, 40);
    const m = req.ctx.merchantId;
    // Days are counted in the shop's own time zone.
    const where = `f.merchant_id = $1
      AND ($2::text = 'all' OR f.type = $2)
      AND ($3::date IS NULL OR (f.started_at AT TIME ZONE m.timezone)::date >= $3)
      AND ($4::date IS NULL OR (f.started_at AT TIME ZONE m.timezone)::date <= $4)
      AND ($5::text IS NULL OR f.ref ILIKE '%' || $5 || '%' OR f.who ILIKE '%' || $5 || '%' OR f.pickup_code = upper($5))`;
    const args = [m, type, qy.from ?? null, qy.to ?? null, search || null];
    const { rows: [counts] } = await pool.query(
      `SELECT COUNT(*)::int AS all, COUNT(*) FILTER (WHERE stage = 'ongoing')::int AS ongoing,
              COUNT(*) FILTER (WHERE stage = 'processing')::int AS processing, COUNT(*) FILTER (WHERE stage = 'done')::int AS done
         FROM transaction_feed f JOIN merchants m ON m.id = f.merchant_id WHERE ${where}`, args);
    const { rows } = await pool.query(
      `SELECT f.*, (f.started_at AT TIME ZONE m.timezone)::date AS day FROM transaction_feed f JOIN merchants m ON m.id = f.merchant_id
        WHERE ${where} AND ($6::text = 'all' OR f.stage = $6) AND ($7::timestamptz IS NULL OR f.started_at < $7)
        ORDER BY f.started_at DESC, f.ref_id DESC LIMIT $8`, [...args, stage, before, limit + 1]);
    const page = rows.slice(0, limit);
    const steps = page.length ? (await pool.query(STEPS_SQL, [m, page.map((t) => t.source), page.map((t) => t.ref_id)])).rows : [];
    const by = new Map();
    for (const s of steps) { const k = `${s.source}:${s.ref_id}`; if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
    const items = page.map((t) => ({ ...t, ...timeline(t, by.get(`${t.source}:${t.ref_id}`) ?? []) }));
    // Grouped by day for the timeline screen, with how many and how much each day.
    const days = [];
    for (const t of items) {
      let d = days.at(-1);
      if (!d || d.day !== t.day) days.push(d = { day: t.day, count: 0, total_cents: 0, transactions: [] });
      d.count += 1; if (t.outcome !== 'cancelled' && t.outcome !== 'returned') d.total_cents += t.total_cents;
      d.transactions.push(t);
    }
    res.json({ counts, days, next_before: rows.length > limit ? page.at(-1).started_at : null });
  }));

  r.get('/:source/:id', need('orders', 'view'), ah(async (req, res) => {
    const source = oneOf(req.params, 'source', ['order', 'walk_in'], { required: true });
    const refId = paramId(req.params.id);
    const m = req.ctx.merchantId;
    const { rows: [t] } = await pool.query('SELECT * FROM transaction_feed WHERE merchant_id = $1 AND source = $2 AND ref_id = $3', [m, source, refId]);
    if (!t) throw notFound('Transaction not found');
    const { rows: steps } = await pool.query(STEPS_SQL, [m, [source], [refId]]);
    const { rows: lines } = await pool.query(source === 'order'
      ? 'SELECT product_name AS name, quantity, unit_qty, unit_price_cents, amount_cents FROM order_items WHERE order_id = $1 ORDER BY id'
      : 'SELECT product_name AS name, quantity, unit_qty, unit_price_cents, amount_cents FROM offline_sale_items WHERE sale_id = $1 ORDER BY id', [refId]);
    res.json({ transaction: { ...t, ...timeline(t, steps), items: lines } });
  }));

  return r;
}
