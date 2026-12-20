// Team: the shop owner adds sub-accounts (staff), sends them an invite link and decides what each one may do.
// Only the owner can manage the team and roles; this is never given to staff.
//
// Owner   GET    /api/merchant/team                  people, seats used, roles
//         POST   /api/merchant/team                  { full_name, phone, username, role_id, access_override, via: telegram | sms }
//         POST   /api/merchant/team/:id/resend       new invite link (the old one stops working)
//         PATCH  /api/merchant/team/:id              { display_name, role_id, access_override, status: active | suspended }
//         DELETE /api/merchant/team/:id              remove the person from the shop
//         GET    /api/merchant/team/roles            roles with how many people have each
//         POST   /api/merchant/team/roles            { name, access, refund_limit_cents }
//         PATCH  /api/merchant/team/roles/:id        same fields
//         DELETE /api/merchant/team/roles/:id        only when nobody has the role
// Invited GET    /api/team/invite/:token             which shop, which role, the username to sign in with
//         POST   /api/team/invite/:token/accept      { password } → signed in
//
// The invite link is t.me/<bot>?start=join_<token>: valid once, for 48 hours. Only its SHA-256 is stored.
import { Router } from 'express';
import { withTx } from '../db.js';
import { ah, bad, conflict, notFound, HttpError } from '../errors.js';
import { accountAuth, createSession } from '../auth.js';
import { hashPassword, sha256, randomToken } from '../security.js';
import { str, int, oneOf, phone, paramId } from '../validate.js';
import { AREAS, merchantContext, ownerOnly, logActivity, seatCheck } from '../control.js';
import { publicAccount } from './accounts.js';

export const INVITE_TTL_HOURS = 48;
const LEVELS = ['none', 'view', 'edit'];
const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;

/** { orders: 'edit', … } — only known areas and levels. */
function accessMap(o, k, { required = false } = {}) {
  const v = o?.[k];
  if (v === undefined || v === null) {
    if (required) throw bad(`${k} is required`);
    return null;
  }
  if (typeof v !== 'object' || Array.isArray(v)) throw bad(`${k} must be a list of areas and levels`);
  for (const [area, level] of Object.entries(v)) {
    if (!AREAS.includes(area)) throw bad(`${k}: unknown area ${area}`);
    if (!LEVELS.includes(level)) throw bad(`${k}: the level for ${area} must be none, view or edit`);
  }
  return v;
}

export const inviteLink = (config, token) => `https://t.me/${config.botUsername}?start=join_${token}`;

const inviteSms = (shop, link) => `${shop} invited you to its team on Zak. Open this link to set your password (valid ${INVITE_TTL_HOURS} hours): ${link}`;

const STAFF_SQL = `
  SELECT st.id, st.account_id, st.display_name, st.phone, st.status, st.role_id, r.name AS role_name, st.access_override,
         r.access || st.access_override AS access, a.username, st.invite_via, st.invite_expires_at, st.last_active_at,
         (a.telegram_user_id IS NOT NULL) AS telegram_connected, st.created_at
    FROM merchant_staff st JOIN merchant_roles r ON r.id = st.role_id LEFT JOIN accounts a ON a.id = st.account_id`;

/** The invite behind a link, if it is still valid. */
async function findInvite(db, token, { lock = false } = {}) {
  if (!TOKEN.test(String(token))) return null;
  const { rows: [x] } = await db.query(
    `SELECT st.id AS staff_id, st.account_id, st.display_name, st.merchant_id, m.name AS shop, r.name AS role, a.username,
            a.telegram_user_id, st.invite_expires_at AS expires_at
       FROM merchant_staff st JOIN merchants m ON m.id = st.merchant_id JOIN merchant_roles r ON r.id = st.role_id
       JOIN accounts a ON a.id = st.account_id
      WHERE st.invite_token_hash = $1 AND st.status = 'invited' AND st.invite_expires_at > now()
      ${lock ? 'FOR UPDATE OF st, a' : ''}`, [sha256(String(token))]);
  return x ?? null;
}

/** Called by the bot on "/start join_<token>": connect the person's Telegram so their alerts reach them. */
export async function inviteForTelegram(pool, token, tgUserId) {
  return withTx(pool, async (c) => {
    const inv = await findInvite(c, token, { lock: true });
    if (!inv) return null;
    if (inv.telegram_user_id == null) {
      const { rows: [other] } = await c.query('SELECT 1 FROM accounts WHERE telegram_user_id = $1', [tgUserId]);
      if (!other) await c.query('UPDATE accounts SET telegram_user_id = $2, updated_at = now() WHERE id = $1', [inv.account_id, tgUserId]);
    }
    return inv;
  });
}

export function merchantTeamRouter({ pool, config, sendSms }) {
  const r = Router();
  r.use(accountAuth(pool, ['merchant', 'staff']));
  r.use(merchantContext(pool));
  r.use(ownerOnly);
  r.use((req, _res, next) => next(req.ctx.merchantId ? undefined : conflict('Set up your shop first')));

  const roleOfShop = async (db, m, roleId) => {
    const { rows: [role] } = await db.query('SELECT id, name FROM merchant_roles WHERE id = $1 AND merchant_id = $2', [roleId, m]);
    if (!role) throw bad('That role is not in your shop');
    return role;
  };

  /** A new one-time link for an invited person; sends it by SMS when asked. */
  async function issueInvite(c, req, staffId, via, shop, ph) {
    const token = randomToken(24);
    const { rows: [x] } = await c.query(
      `UPDATE merchant_staff SET invite_token_hash = $2, invite_via = $3, invite_expires_at = now() + make_interval(hours => $4), updated_at = now()
        WHERE id = $1 RETURNING invite_expires_at`, [staffId, sha256(token), via, INVITE_TTL_HOURS]);
    const url = inviteLink(config, token);
    return { url, expires_at: x.invite_expires_at, via, send: via === 'sms' ? () => sendSms({ phone: ph, message: inviteSms(shop, url) }) : null };
  }

  // ───── Roles ─────
  r.get('/roles', ah(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT r.id, r.name, r.preset, r.access, r.refund_limit_cents,
              (SELECT COUNT(*) FROM merchant_staff st WHERE st.role_id = r.id AND st.status <> 'removed')::int AS people
         FROM merchant_roles r WHERE r.merchant_id = $1 ORDER BY r.preset IS NULL, r.id`, [req.ctx.merchantId]);
    res.json({ roles: rows });
  }));

  r.post('/roles', ah(async (req, res) => {
    const b = req.body || {};
    const name = str(b, 'name', { required: true, max: 40 });
    const access = accessMap(b, 'access', { required: true });
    const limit = int(b, 'refund_limit_cents', { min: 0, max: 2_000_000_000, def: 0 });
    const { rows: [role] } = await pool.query(
      `INSERT INTO merchant_roles (merchant_id, name, access, refund_limit_cents, created_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (merchant_id, name) DO NOTHING RETURNING id, name, preset, access, refund_limit_cents`,
      [req.ctx.merchantId, name, JSON.stringify(access), limit, req.account.id]);
    if (!role) throw conflict('A role with this name already exists');
    await logActivity(pool, req, { category: 'team', action: 'role.created', entityType: 'merchant_role', entityId: role.id,
      summary: `Created role ${name}`, changes: { access: { to: access } } });
    res.status(201).json({ role: { ...role, people: 0 } });
  }));

  r.patch('/roles/:id', ah(async (req, res) => {
    const b = req.body || {};
    const name = str(b, 'name', { max: 40 });
    const access = accessMap(b, 'access');
    const limit = int(b, 'refund_limit_cents', { min: 0, max: 2_000_000_000 });
    const { rows: [before] } = await pool.query('SELECT * FROM merchant_roles WHERE id = $1 AND merchant_id = $2', [paramId(req.params.id), req.ctx.merchantId]);
    if (!before) throw notFound('Role not found');
    if (name && name !== before.name) {
      const { rows: [same] } = await pool.query('SELECT 1 FROM merchant_roles WHERE merchant_id = $1 AND name = $2', [req.ctx.merchantId, name]);
      if (same) throw conflict('A role with this name already exists');
    }
    const { rows: [role] } = await pool.query(
      `UPDATE merchant_roles SET name = COALESCE($2, name), access = COALESCE($3::jsonb, access),
              refund_limit_cents = COALESCE($4, refund_limit_cents), updated_at = now()
        WHERE id = $1 RETURNING id, name, preset, access, refund_limit_cents`,
      [before.id, name, access ? JSON.stringify(access) : null, limit]);
    await logActivity(pool, req, { category: 'team', action: 'role.updated', entityType: 'merchant_role', entityId: role.id,
      summary: `Changed role ${role.name}`, changes: { access: { from: before.access, to: role.access }, refund_limit_cents: { from: before.refund_limit_cents, to: role.refund_limit_cents } } });
    res.json({ role });
  }));

  r.delete('/roles/:id', ah(async (req, res) => {
    const { rows: [role] } = await pool.query(
      `SELECT r.id, r.name, (SELECT COUNT(*) FROM merchant_staff st WHERE st.role_id = r.id)::int AS used
         FROM merchant_roles r WHERE r.id = $1 AND r.merchant_id = $2`, [paramId(req.params.id), req.ctx.merchantId]);
    if (!role) throw notFound('Role not found');
    // Removed people keep their role in the history, so a role anyone ever had stays.
    if (role.used) throw conflict('Someone has (or had) this role — give them another role first');
    await pool.query('DELETE FROM merchant_roles WHERE id = $1', [role.id]);
    await logActivity(pool, req, { category: 'team', action: 'role.deleted', entityType: 'merchant_role', entityId: role.id, summary: `Deleted role ${role.name}` });
    res.json({ deleted: true });
  }));

  // ───── People ─────
  r.get('/', ah(async (req, res) => {
    const m = req.ctx.merchantId;
    const { rows: people } = await pool.query(`${STAFF_SQL} WHERE st.merchant_id = $1 AND st.status <> 'removed' ORDER BY st.status = 'invited', st.display_name`, [m]);
    const { rows: [shop] } = await pool.query('SELECT staff_seat_limit FROM merchants WHERE id = $1', [m]);
    const staff = people.map((p) => ({ ...p, invite_expired: p.status === 'invited' && new Date(p.invite_expires_at) <= new Date() }));
    res.json({ staff, seats: { used: staff.length, limit: shop.staff_seat_limit } });
  }));

  r.post('/', ah(async (req, res) => {
    const b = req.body || {};
    const fullName = str(b, 'full_name', { required: true, max: 120 });
    const ph = phone(b, 'phone', { required: true });
    const username = str(b, 'username', { required: true, min: 3, max: 32, lower: true, pattern: /^[a-z0-9_]+$/ });
    const roleId = int(b, 'role_id', { required: true, min: 1 });
    const override = accessMap(b, 'access_override') ?? {};
    const via = oneOf(b, 'via', ['telegram', 'sms'], { def: 'telegram' });
    const m = req.ctx.merchantId;

    const out = await withTx(pool, async (c) => {
      const { rows: [shop] } = await c.query('SELECT name, staff_seat_limit FROM merchants WHERE id = $1 FOR UPDATE', [m]);
      const { rows: [{ used }] } = await c.query(`SELECT COUNT(*)::int AS used FROM merchant_staff WHERE merchant_id = $1 AND status <> 'removed'`, [m]);
      seatCheck(used, shop.staff_seat_limit);
      const role = await roleOfShop(c, m, roleId);
      const { rows: [inShop] } = await c.query(`SELECT 1 FROM merchant_staff WHERE merchant_id = $1 AND phone = $2 AND status <> 'removed'`, [m, ph]);
      if (inShop) throw conflict('This person is already in your team');
      // Someone removed from this shop earlier can be invited again: their old sub-account is reused.
      const { rows: [old] } = await c.query(
        `SELECT st.id AS staff_id, a.id AS account_id FROM accounts a JOIN merchant_staff st ON st.account_id = a.id
          WHERE a.phone = $1 AND a.role = 'staff' AND st.merchant_id = $2 AND st.status = 'removed' FOR UPDATE`, [ph, m]);
      let staffId;
      const unusable = `invite$${randomToken(16)}`;   // nobody can log in until they set a password
      if (old) {
        const { rows: [taken] } = await c.query('SELECT 1 FROM accounts WHERE username = $1 AND id <> $2', [username, old.account_id]);
        if (taken) throw conflict('That username is already taken');
        await c.query(`UPDATE accounts SET username = $2, full_name = $3, password_hash = $4, status = 'pending_otp', phone_verified_at = NULL, updated_at = now() WHERE id = $1`,
          [old.account_id, username, fullName, unusable]);
        await c.query('DELETE FROM sessions WHERE account_id = $1', [old.account_id]);
        await c.query(`UPDATE merchant_staff SET display_name = $2, role_id = $3, access_override = $4, status = 'invited', invited_by = $5, updated_at = now() WHERE id = $1`,
          [old.staff_id, fullName, role.id, JSON.stringify(override), req.account.id]);
        staffId = old.staff_id;
      } else {
        const { rows: [acc] } = await c.query(
          `INSERT INTO accounts (role, username, phone, password_hash, full_name) VALUES ('staff', $1, $2, $3, $4) RETURNING id`,
          [username, ph, unusable, fullName]);
        const { rows: [st] } = await c.query(
          `INSERT INTO merchant_staff (merchant_id, account_id, display_name, phone, role_id, access_override, status, invited_by)
           VALUES ($1, $2, $3, $4, $5, $6, 'invited', $7) RETURNING id`,
          [m, acc.id, fullName, ph, role.id, JSON.stringify(override), req.account.id]);
        staffId = st.id;
      }
      const invite = await issueInvite(c, req, staffId, via, shop.name, ph);
      await logActivity(c, req, { category: 'team', action: 'staff.invited', entityType: 'merchant_staff', entityId: staffId,
        summary: `Invited ${fullName} as ${role.name} (${via})`, changes: { access_override: { to: override } } });
      const { rows: [person] } = await c.query(`${STAFF_SQL} WHERE st.id = $1`, [staffId]);
      return { person, invite };
    });
    const { send, ...invite } = out.invite;
    const sent = await deliver(send);
    res.status(201).json({ staff: out.person, invite: { ...invite, sent } });
  }));

  r.post('/:id/resend', ah(async (req, res) => {
    const via = oneOf(req.body || {}, 'via', ['telegram', 'sms']);
    const out = await withTx(pool, async (c) => {
      const { rows: [p] } = await c.query(
        `SELECT st.id, st.phone, st.display_name, st.status, st.invite_via, m.name AS shop FROM merchant_staff st JOIN merchants m ON m.id = st.merchant_id
          WHERE st.id = $1 AND st.merchant_id = $2 FOR UPDATE OF st`, [paramId(req.params.id), req.ctx.merchantId]);
      if (!p || p.status === 'removed') throw notFound('Team member not found');
      if (p.status !== 'invited') throw conflict('This person has already joined');
      const invite = await issueInvite(c, req, p.id, via ?? p.invite_via ?? 'telegram', p.shop, p.phone);
      await logActivity(c, req, { category: 'team', action: 'staff.invite_resent', entityType: 'merchant_staff', entityId: p.id, summary: `New invite link for ${p.display_name}` });
      return invite;
    });
    const { send, ...invite } = out;
    res.json({ invite: { ...invite, sent: await deliver(send) } });
  }));

  r.patch('/:id', ah(async (req, res) => {
    const b = req.body || {};
    const name = str(b, 'display_name', { max: 120 });
    const roleId = int(b, 'role_id', { min: 1 });
    const override = accessMap(b, 'access_override');
    const status = oneOf(b, 'status', ['active', 'suspended']);
    const m = req.ctx.merchantId;
    const person = await withTx(pool, async (c) => {
      const { rows: [before] } = await c.query(`${STAFF_SQL} WHERE st.id = $1 AND st.merchant_id = $2 AND st.status <> 'removed' FOR UPDATE OF st`, [paramId(req.params.id), m]);
      if (!before) throw notFound('Team member not found');
      if (status && before.status === 'invited') throw conflict('This person has not joined yet');
      if (roleId) await roleOfShop(c, m, roleId);
      await c.query(
        `UPDATE merchant_staff SET display_name = COALESCE($2, display_name), role_id = COALESCE($3, role_id),
                access_override = COALESCE($4::jsonb, access_override), status = COALESCE($5, status), updated_at = now() WHERE id = $1`,
        [before.id, name, roleId, override ? JSON.stringify(override) : null, status]);
      // Paused people are signed out at once.
      if (status === 'suspended') await c.query('DELETE FROM sessions WHERE account_id = $1', [before.account_id]);
      const { rows: [after] } = await c.query(`${STAFF_SQL} WHERE st.id = $1`, [before.id]);
      const changes = {};
      for (const k of ['display_name', 'role_name', 'status']) if (before[k] !== after[k]) changes[k] = { from: before[k], to: after[k] };
      if (JSON.stringify(before.access) !== JSON.stringify(after.access)) changes.access = { from: before.access, to: after.access };
      await logActivity(c, req, { category: 'team', action: status === 'suspended' ? 'staff.suspended' : status === 'active' && before.status === 'suspended' ? 'staff.resumed' : 'staff.updated',
        entityType: 'merchant_staff', entityId: before.id, summary: `Changed ${after.display_name}${status && status !== before.status ? ` · ${status}` : ''}`, changes });
      return after;
    });
    res.json({ staff: person });
  }));

  r.delete('/:id', ah(async (req, res) => {
    await withTx(pool, async (c) => {
      const { rows: [p] } = await c.query(
        `SELECT id, account_id, display_name, status FROM merchant_staff WHERE id = $1 AND merchant_id = $2 AND status <> 'removed' FOR UPDATE`,
        [paramId(req.params.id), req.ctx.merchantId]);
      if (!p) throw notFound('Team member not found');
      // Kept (as "removed") so the shop's history still says who did what; they can't sign in any more.
      await c.query(`UPDATE merchant_staff SET status = 'removed', invite_token_hash = NULL, invite_expires_at = NULL, updated_at = now() WHERE id = $1`, [p.id]);
      await c.query(`UPDATE accounts SET status = 'suspended', updated_at = now() WHERE id = $1`, [p.account_id]);
      await c.query('DELETE FROM sessions WHERE account_id = $1', [p.account_id]);
      await logActivity(c, req, { category: 'team', action: 'staff.removed', entityType: 'merchant_staff', entityId: p.id, summary: `Removed ${p.display_name} from the team` });
    });
    res.json({ removed: true });
  }));

  return r;
}

/** Sends the SMS after the invite is saved. A failed SMS is not an error: the owner can share the link. */
async function deliver(send) {
  if (!send) return false;
  try {
    await send();
    return true;
  } catch (err) {
    console.error('[team invite sms]', err.message);
    return false;
  }
}

export function teamInviteRouter({ pool, config }) {
  const r = Router();

  r.get('/:token', ah(async (req, res) => {
    const inv = await findInvite(pool, req.params.token);
    if (!inv) throw notFound('This invite has expired or was already used — ask the shop owner for a new one');
    res.json({ invite: { shop: inv.shop, name: inv.display_name, role: inv.role, username: inv.username, expires_at: inv.expires_at } });
  }));

  r.post('/:token/accept', ah(async (req, res) => {
    const pw = req.body?.password;
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw bad('password must be at least 8 characters');
    const hash = await hashPassword(pw);
    const out = await withTx(pool, async (c) => {
      const inv = await findInvite(c, req.params.token, { lock: true });
      if (!inv) throw new HttpError(404, 'This invite has expired or was already used — ask the shop owner for a new one');
      // The link reached them through the owner (SMS to their number, or shared in Telegram): that confirms the number.
      await c.query(`UPDATE accounts SET password_hash = $2, status = 'active', phone_verified_at = COALESCE(phone_verified_at, now()),
                            failed_login_count = 0, locked_until = NULL, updated_at = now() WHERE id = $1`, [inv.account_id, hash]);
      await c.query(`UPDATE merchant_staff SET status = 'active', invite_token_hash = NULL, invite_expires_at = NULL, updated_at = now() WHERE id = $1`, [inv.staff_id]);
      await logActivity(c, req, { merchantId: inv.merchant_id, actor: { type: 'staff', accountId: inv.account_id, name: `${inv.display_name} (${inv.role})` },
        category: 'team', action: 'staff.joined', entityType: 'merchant_staff', entityId: inv.staff_id, summary: `${inv.display_name} joined the team as ${inv.role}` });
      return inv;
    });
    const token = await createSession(pool, out.account_id, config.sessionTtlDays);
    res.json({ token, account: await publicAccount(pool, out.account_id), shop: out.shop, role: out.role });
  }));

  return r;
}
