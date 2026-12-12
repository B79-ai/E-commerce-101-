// Master Dashboard: live map (merchants, delivery people, customers by GPS) and categories ranked by popularity.
//   GET /api/admin/map?hours=1          points for the map
//   GET /api/admin/categories?hours=1   categories on the platform, most popular first, plus top products
// Customer points never carry a name or exact address: they are rounded to ~100 m and counted.
import { Router } from 'express';
import { ah } from '../errors.js';
import { adminAuth } from '../auth.js';
import { int } from '../validate.js';

const hoursOf = (q) => int(q.hours === undefined ? {} : { hours: Number(q.hours) }, 'hours', { min: 1, max: 24 * 30, def: 1 });
const n = (v) => (v === null || v === undefined ? null : Number(v));

export function adminLiveRouter({ pool, config }) {
  const r = Router();
  r.use(adminAuth(config));

  r.get('/map', ah(async (req, res) => {
    const hours = hoursOf(req.query);
    const { rows: merchants } = await pool.query(
      `SELECT m.id, m.name, COALESCE(m.category, 'Other') AS category, m.shop_latitude AS latitude, m.shop_longitude AS longitude,
              m.is_open AS online,
              (SELECT COUNT(*) FROM sales_transactions t WHERE t.merchant_id = m.id AND t.sold_at >= now() - make_interval(hours => $1))::int AS sales
         FROM merchants m
        WHERE m.verification_status = 'approved' AND m.shop_latitude IS NOT NULL AND m.shop_longitude IS NOT NULL
        ORDER BY m.id`, [hours]);
    // Only riders who share live location and sent a position in the last 2 hours.
    const { rows: riders } = await pool.query(
      `SELECT dp.id, a.full_name AS name, dp.last_latitude AS latitude, dp.last_longitude AS longitude, dp.last_location_at,
              dp.is_online AS online,
              (SELECT d.id FROM deliveries d WHERE d.delivery_partner_id = dp.id AND d.status IN ('picked_up', 'out_for_delivery') ORDER BY d.id LIMIT 1) AS active_delivery_id
         FROM delivery_partners dp JOIN accounts a ON a.id = dp.account_id
        WHERE dp.share_live_location AND dp.last_latitude IS NOT NULL AND dp.last_location_at >= now() - interval '2 hours'
        ORDER BY dp.id`);
    const { rows: customers } = await pool.query(
      `SELECT round(o.latitude, 3) AS latitude, round(o.longitude, 3) AS longitude, COUNT(*)::int AS orders,
              mode() WITHIN GROUP (ORDER BY COALESCE(m.category, 'Other')) AS top_category
         FROM orders o JOIN merchants m ON m.id = o.merchant_id
        WHERE o.latitude IS NOT NULL AND o.created_at >= now() - make_interval(hours => $1) AND o.status <> 'cancelled'
        GROUP BY 1, 2 ORDER BY orders DESC LIMIT 2000`, [hours]);
    res.json({
      hours,
      merchants: merchants.map((m) => ({ ...m, latitude: n(m.latitude), longitude: n(m.longitude) })),
      delivery_people: riders.map((d) => ({ ...d, latitude: n(d.latitude), longitude: n(d.longitude),
        state: d.active_delivery_id ? 'on_delivery' : (d.online ? 'free' : 'offline') })),
      customer_areas: customers.map((c) => ({ ...c, latitude: n(c.latitude), longitude: n(c.longitude) })),
      counts: {
        merchants_online: merchants.filter((m) => m.online).length,
        delivery_on_duty: riders.filter((d) => d.online || d.active_delivery_id).length,
        delivery_on_delivery: riders.filter((d) => d.active_delivery_id).length,
        customer_orders: customers.reduce((s, c) => s + c.orders, 0),
      },
    });
  }));

  r.get('/categories', ah(async (req, res) => {
    const hours = hoursOf(req.query);
    const { rows } = await pool.query(
      `WITH m AS (SELECT id, COALESCE(category, 'Other') AS category FROM merchants WHERE verification_status = 'approved'),
       sold AS (
         SELECT m.category, COUNT(*)::int AS transactions, COALESCE(SUM(t.units), 0)::int AS units, COALESCE(SUM(t.amount_cents), 0)::bigint AS amount
           FROM sales_transactions t JOIN m ON m.id = t.merchant_id
          WHERE t.sold_at >= now() - make_interval(hours => $1) GROUP BY m.category),
       offer AS (
         SELECT m.category, COUNT(DISTINCT m.id)::int AS merchants, COUNT(p.id) FILTER (WHERE p.active)::int AS products
           FROM m LEFT JOIN products p ON p.merchant_id = m.id GROUP BY m.category),
       service AS (
         SELECT m.category, COUNT(*)::int AS service_requests
           FROM service_requests s JOIN m ON m.id = s.merchant_id
          WHERE s.created_at >= now() - make_interval(hours => $1) GROUP BY m.category)
       SELECT o.category, o.merchants, o.products, COALESCE(s.transactions, 0) AS transactions, COALESCE(s.units, 0) AS units,
              COALESCE(s.amount, 0)::bigint AS amount, COALESCE(v.service_requests, 0) AS service_requests
         FROM offer o LEFT JOIN sold s ON s.category = o.category LEFT JOIN service v ON v.category = o.category
        ORDER BY transactions DESC, amount DESC, o.category`, [hours]);
    const total = rows.reduce((s, c) => s + c.transactions, 0);
    const categories = rows.map((c, i) => ({ rank: i + 1, ...c, amount: Number(c.amount),
      share_pct: total ? Math.round((c.transactions / total) * 1000) / 10 : 0 }));
    const { rows: top } = await pool.query(
      `SELECT x.product_id, x.product_name AS name, m.name AS shop, COALESCE(m.category, 'Other') AS category, SUM(x.quantity)::int AS units
         FROM (SELECT i.product_id, i.product_name, i.quantity, o.merchant_id, o.created_at AS at
                 FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status NOT IN ('cancelled', 'returned')
               UNION ALL
               SELECT i.product_id, i.product_name, i.quantity, s.merchant_id, s.sold_at
                 FROM offline_sale_items i JOIN offline_sales s ON s.id = i.sale_id) x
         JOIN merchants m ON m.id = x.merchant_id
        WHERE x.at >= now() - make_interval(hours => $1)
        GROUP BY x.product_id, x.product_name, m.name, m.category ORDER BY units DESC, name LIMIT 10`, [hours]);
    res.json({ hours, most_popular: categories.find((c) => c.transactions > 0) ?? null, categories, top_products: top });
  }));

  return r;
}
