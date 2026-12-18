// Master Dashboard: sales volume, transactions and amount — whole app and each merchant.
//   GET /api/admin/sales?from=2026-11-01&to=2026-11-30[&merchant_id=…]   → totals, previous period, each merchant, per day
//   GET /api/admin/sales.csv?from=…&to=…                                  → one line per merchant (for Excel)
// Dates are whole days in the app's time zone (Asia/Yangon by default); "to" is included.
import { Router } from 'express';
import { ah, bad } from '../errors.js';
import { adminAuth } from '../auth.js';
import { id } from '../validate.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 400;

function range(q) {
  const today = new Date().toISOString().slice(0, 10);
  const to = q.to ?? today;
  const from = q.from ?? new Date(Date.parse(`${to}T00:00:00Z`) - 29 * 86400000).toISOString().slice(0, 10);
  if (!DAY.test(from) || !DAY.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw bad('from and to must be dates like 2026-11-30');
  }
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  if (days < 1) throw bad('from must be on or before to');
  if (days > MAX_DAYS) throw bad(`At most ${MAX_DAYS} days at a time`);
  const prevTo = new Date(Date.parse(from) - 86400000).toISOString().slice(0, 10);
  const prevFrom = new Date(Date.parse(from) - days * 86400000).toISOString().slice(0, 10);
  return { from, to, days, prevFrom, prevTo };
}

// Sums for one period. $1 from, $2 to (dates), $3 time zone, $4 merchant id or null.
const IN_RANGE = `(t.sold_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date AND ($4::bigint IS NULL OR t.merchant_id = $4)`;

async function totals(db, from, to, tz, merchantId) {
  const { rows: [r] } = await db.query(
    `SELECT COUNT(*)::int AS transactions, COALESCE(SUM(units), 0)::numeric AS volume, COALESCE(SUM(amount_cents), 0)::bigint AS amount,
            COALESCE(SUM(fee_cents), 0)::bigint AS delivery_fees, COUNT(DISTINCT merchant_id)::int AS active_merchants,
            COALESCE(SUM(amount_cents) FILTER (WHERE channel = 'walk_in'), 0)::bigint AS walk_in_amount
       FROM sales_transactions t WHERE ${IN_RANGE}`, [from, to, tz, merchantId]);
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)]));
}

export async function salesSummary(db, { from, to, prevFrom, prevTo, days }, tz, merchantId = null) {
  const current = await totals(db, from, to, tz, merchantId);
  const previous = await totals(db, prevFrom, prevTo, tz, merchantId);
  const { rows: merchants } = await db.query(
    `WITH s AS (
       SELECT t.merchant_id,
              COUNT(*)::int AS transactions, SUM(t.units)::numeric AS volume, SUM(t.amount_cents)::bigint AS amount,
              COUNT(*) FILTER (WHERE t.channel = 'app')::int AS app_transactions,
              COALESCE(SUM(t.amount_cents) FILTER (WHERE t.channel = 'app'), 0)::bigint AS app_amount,
              COUNT(*) FILTER (WHERE t.channel = 'walk_in')::int AS walk_in_transactions,
              COALESCE(SUM(t.amount_cents) FILTER (WHERE t.channel = 'walk_in'), 0)::bigint AS walk_in_amount,
              COALESCE(SUM(t.amount_cents) FILTER (WHERE t.is_wholesale), 0)::bigint AS wholesale_amount
         FROM sales_transactions t WHERE ${IN_RANGE} GROUP BY t.merchant_id),
     p AS (
       SELECT t.merchant_id, SUM(t.amount_cents)::bigint AS amount
         FROM sales_transactions t
        WHERE (t.sold_at AT TIME ZONE $3)::date BETWEEN $5::date AND $6::date AND ($4::bigint IS NULL OR t.merchant_id = $4)
        GROUP BY t.merchant_id),
     r AS (
       SELECT merchant_id, COUNT(*)::int AS refunds, SUM(refund_cents)::bigint AS refund_amount
         FROM returns WHERE status = 'refunded' AND (refunded_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        GROUP BY merchant_id),
     c AS (
       SELECT d.merchant_id, SUM(d.cod_collected_cents)::bigint AS cod_collected
         FROM deliveries d WHERE d.cod_collected_cents IS NOT NULL AND (d.delivered_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        GROUP BY d.merchant_id)
     SELECT m.id AS merchant_id, m.name, m.handle, m.category, m.registration_number,
            s.transactions, s.volume, s.amount, s.app_transactions, s.app_amount, s.walk_in_transactions, s.walk_in_amount,
            s.wholesale_amount, COALESCE(p.amount, 0)::bigint AS previous_amount,
            COALESCE(r.refunds, 0) AS refunds, COALESCE(r.refund_amount, 0)::bigint AS refund_amount,
            COALESCE(c.cod_collected, 0)::bigint AS cod_collected
       FROM s JOIN merchants m ON m.id = s.merchant_id
       LEFT JOIN p ON p.merchant_id = s.merchant_id LEFT JOIN r ON r.merchant_id = s.merchant_id LEFT JOIN c ON c.merchant_id = s.merchant_id
      ORDER BY s.amount DESC, m.id`,
    [from, to, tz, merchantId, prevFrom, prevTo]);
  const { rows: perDay } = await db.query(
    `SELECT to_char(g.day, 'YYYY-MM-DD') AS day,
            COUNT(t.ref_id)::int AS transactions, COALESCE(SUM(t.units), 0)::numeric AS volume, COALESCE(SUM(t.amount_cents), 0)::bigint AS amount,
            COALESCE(SUM(t.amount_cents) FILTER (WHERE t.channel = 'walk_in'), 0)::bigint AS walk_in_amount
       FROM generate_series($1::date, $2::date, interval '1 day') AS g(day)
       LEFT JOIN sales_transactions t ON (t.sold_at AT TIME ZONE $3)::date = g.day::date AND ($4::bigint IS NULL OR t.merchant_id = $4)
      GROUP BY g.day ORDER BY g.day`, [from, to, tz, merchantId]);
  const num = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && k !== 'handle' && k !== 'registration_number' ? Number(v) : v]));
  const total = current.amount;
  return {
    period: { from, to, days, previous: { from: prevFrom, to: prevTo }, time_zone: tz, currency: 'MMK' },
    totals: { ...current, average_amount: current.transactions ? Math.round(current.amount / current.transactions) : 0,
      change_vs_previous_pct: previous.amount ? Math.round((current.amount / previous.amount - 1) * 1000) / 10 : null },
    previous,
    merchants: merchants.map(num).map((m, i) => ({ rank: i + 1, ...m,
      average_amount: m.transactions ? Math.round(m.amount / m.transactions) : 0,
      share_pct: total ? Math.round((m.amount / total) * 1000) / 10 : 0,
      change_vs_previous_pct: m.previous_amount ? Math.round((m.amount / m.previous_amount - 1) * 1000) / 10 : null })),
    per_day: perDay.map(num),
  };
}

const csvCell = (v) => {
  const s = String(v ?? '');
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;                 // stop spreadsheet formulas
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function adminSalesRouter({ pool, config }) {
  const r = Router();
  r.use(adminAuth(config));
  const tz = config.reportTimezone || 'Asia/Yangon';

  r.get('/sales', ah(async (req, res) => {
    const raw = req.query.merchant_id;
    const merchantId = raw === undefined ? null : id({ merchant_id: /^\d+$/.test(raw) ? Number(raw) : raw }, 'merchant_id');
    res.json(await salesSummary(pool, range(req.query), tz, merchantId));
  }));

  r.get('/sales.csv', ah(async (req, res) => {
    const p = range(req.query);
    const s = await salesSummary(pool, p, tz);
    const head = ['Rank', 'Merchant', 'Handle', 'Category', 'Company reg. no.', 'Transactions', 'Volume (items)', 'Amount (Ks)',
      'Average (Ks)', 'App transactions', 'App amount (Ks)', 'Walk-in transactions', 'Walk-in amount (Ks)', 'Wholesale amount (Ks)',
      'Cash on delivery collected (Ks)', 'Refunds', 'Refund amount (Ks)', 'Share %', 'Previous period amount (Ks)', 'Change %'];
    const lines = s.merchants.map((m) => [m.rank, m.name, m.handle, m.category, m.registration_number, m.transactions, m.volume, m.amount,
      m.average_amount, m.app_transactions, m.app_amount, m.walk_in_transactions, m.walk_in_amount, m.wholesale_amount,
      m.cod_collected, m.refunds, m.refund_amount, m.share_pct, m.previous_amount, m.change_vs_previous_pct ?? '']);
    lines.push(['', 'ALL MERCHANTS', '', '', '', s.totals.transactions, s.totals.volume, s.totals.amount, s.totals.average_amount,
      '', '', '', s.totals.walk_in_amount, '', '', '', '', 100, s.previous.amount, s.totals.change_vs_previous_pct ?? '']);
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="sales_${p.from}_${p.to}.csv"` });
    res.send('﻿' + [head, ...lines].map((l) => l.map(csvCell).join(',')).join('\r\n') + '\r\n');
  }));

  return r;
}
