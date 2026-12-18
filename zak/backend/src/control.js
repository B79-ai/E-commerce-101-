// Access control for merchant owners and sub-accounts, app-wide switches, and the activity history.
import { HttpError, forbidden, conflict } from './errors.js';

export const AREAS = ['reports', 'products', 'orders', 'deliveries', 'returns', 'handback', 'shop_settings', 'wholesale', 'walk_in', 'service'];
const RANK = { none: 0, view: 1, edit: 2 };

/**
 * After accountAuth: works out which shop this person acts for and what they may do.
 * Owner  → full access to their own shop.
 * Staff  → the role's access map, overridden per person, only while the sub-account is active.
 * Sets req.ctx = { merchantId, isOwner, access, refundLimitCents, actorType, actorName }.
 */
export function merchantContext(pool) {
  return async (req, _res, next) => {
    try {
      const a = req.account;
      if (a.role === 'merchant') {
        const { rows: [m] } = await pool.query('SELECT id FROM merchants WHERE account_id = $1', [a.id]);
        req.ctx = { merchantId: m?.id ?? null, isOwner: true, access: null, refundLimitCents: Infinity,
          actorType: 'owner', actorName: `${a.full_name} (Owner)` };
        return next();
      }
      // Sub-account
      const { rows: [s] } = await pool.query(
        `SELECT st.merchant_id, st.status, st.access_override, r.name AS role_name, r.access, r.refund_limit_cents
           FROM merchant_staff st JOIN merchant_roles r ON r.id = st.role_id
          WHERE st.account_id = $1`, [a.id]);
      if (!s) throw forbidden('This sub-account is not linked to a shop');
      if (s.status !== 'active') throw forbidden('Your access to this shop is turned off — ask the shop owner');
      await pool.query('UPDATE merchant_staff SET last_active_at = now() WHERE account_id = $1', [a.id]);
      req.ctx = { merchantId: s.merchant_id, isOwner: false, access: { ...s.access, ...s.access_override },
        refundLimitCents: s.refund_limit_cents, actorType: 'staff', actorName: `${a.full_name} (${s.role_name})` };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Route guard: the owner always passes; a sub-account needs at least `level` on `area`. */
export function need(area, level = 'view') {
  if (!AREAS.includes(area)) throw new Error(`unknown area ${area}`);
  return (req, _res, next) => {
    if (req.ctx?.isOwner) return next();
    const have = RANK[req.ctx?.access?.[area] ?? 'none'] ?? 0;
    if (have < RANK[level]) return next(forbidden(`Your role can’t ${level === 'edit' ? 'change' : 'see'} ${area.replace('_', ' ')}`));
    next();
  };
}

/** Route guard: payouts, verification, team & roles — owner only, never grantable. */
export function ownerOnly(req, _res, next) {
  if (!req.ctx?.isOwner) return next(forbidden('Only the shop owner can do this'));
  next();
}

/** Write one row to the append-only activity history. `actor` defaults to the request's actor. */
export async function logActivity(db, req, { merchantId, actor, category, action, entityType = null, entityId = null, summary, changes = {} }) {
  const who = actor ?? {
    type: req.ctx?.actorType ?? (req.account?.role === 'delivery' ? 'delivery' : 'system'),
    accountId: req.account?.id ?? null,
    name: req.ctx?.actorName ?? req.account?.full_name ?? 'System',
  };
  await db.query(
    `INSERT INTO activity_log (merchant_id, actor_type, actor_account_id, actor_customer_id, actor_name, category,
                               action, entity_type, entity_id, summary, changes, ip, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [merchantId ?? req.ctx?.merchantId ?? null, who.type, who.accountId ?? null, who.customerId ?? null, who.name,
      category, action, entityType, entityId, summary, changes, req.ip || null, (req.get?.('user-agent') || '').slice(0, 300) || null],
  );
}

/** {"price_cents": {"from": 3400, "to": 3200}} for every field that really changed. */
export function diff(before, after, fields) {
  const out = {};
  for (const f of fields) {
    if (after[f] !== undefined && after[f] !== null && String(before[f]) !== String(after[f])) out[f] = { from: before[f], to: after[f] };
  }
  return out;
}

// ───────────── App-wide switches (Master Dashboard) ─────────────
export async function settings(db) {
  const { rows } = await db.query('SELECT key, enabled FROM app_settings');
  return Object.fromEntries(rows.map((r) => [r.key, r.enabled]));
}

export async function requireSetting(db, key, message) {
  const s = await settings(db);
  if (s[key] === false) throw new HttpError(503, message);
}

/** Maintenance mode: everything except health, admin and the settings lookup answers 503. */
export function maintenanceGate(pool) {
  return async (req, res, next) => {
    try {
      if (req.path === '/health' || req.path.startsWith('/api/admin')) return next();
      const { rows: [m] } = await pool.query(`SELECT enabled FROM app_settings WHERE key = 'maintenance_mode'`);
      if (m?.enabled) return res.status(503).json({ error: 'We’ll be back soon — the app is under maintenance', maintenance: true });
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function seatCheck(used, limit) {
  if (used >= limit) throw conflict(`All ${limit} sub-account seats are used — turn someone off or ask for more seats`);
}

/** The 4 preset roles every new shop starts with (they can be edited on the Role control screen). */
export const PRESET_ROLES = [
  { preset: 'manager', name: 'Manager', refund: 100000,
    access: { reports: 'edit', products: 'edit', orders: 'edit', deliveries: 'edit', returns: 'edit', handback: 'edit', shop_settings: 'view' } },
  { preset: 'sales', name: 'Sales', refund: 0,
    access: { reports: 'view', products: 'view', orders: 'edit', deliveries: 'view', returns: 'view', handback: 'none', shop_settings: 'none' } },
  { preset: 'stock', name: 'Stock', refund: 0,
    access: { reports: 'view', products: 'edit', orders: 'view', deliveries: 'none', returns: 'view', handback: 'none', shop_settings: 'none' } },
  { preset: 'delivery_coordinator', name: 'Delivery coordinator', refund: 0,
    access: { reports: 'none', products: 'view', orders: 'view', deliveries: 'edit', returns: 'none', handback: 'edit', shop_settings: 'none' } },
];

export async function createPresetRoles(db, merchantId, createdBy) {
  for (const r of PRESET_ROLES) {
    await db.query(
      `INSERT INTO merchant_roles (merchant_id, name, preset, access, refund_limit_cents, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (merchant_id, name) DO NOTHING`,
      [merchantId, r.name, r.preset, JSON.stringify(r.access), r.refund, createdBy],
    );
  }
}
