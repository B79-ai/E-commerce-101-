import crypto from 'node:crypto';
import { HttpError, forbidden } from './errors.js';
import { sha256, randomToken, safeEqual } from './security.js';
import { refineLang } from './i18n.js';

// ───────────── Customers: Telegram Mini App initData ─────────────
// https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
export function verifyInitData(initData, botToken, maxAgeSec, nowMs = Date.now()) {
  if (!initData || typeof initData !== 'string') return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expected = crypto.createHmac('sha256', secret).update(dataCheckString).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return null;
  const authDate = Number(params.get('auth_date'));
  if (!authDate || nowMs / 1000 - authDate > maxAgeSec) return null;
  let user;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    return null;
  }
  if (!user || !Number.isSafeInteger(user.id)) return null;
  return user;
}

/** Header: `Authorization: tma <window.Telegram.WebApp.initData>` → req.tgUser */
export function customerAuth(config) {
  return (req, _res, next) => {
    const m = /^tma\s+(.+)$/i.exec(req.get('authorization') || '');
    const user = m && verifyInitData(m[1], config.botToken, config.initDataMaxAgeSec);
    if (!user) return next(new HttpError(401, 'Open the shop from Telegram to continue'));
    req.tgUser = user;
    refineLang(req, null, user.language_code);   // the mini app sends X-Lang with the customer's saved choice
    next();
  };
}

// ───────────── Merchants & delivery partners: session tokens ─────────────
export async function createSession(db, accountId, ttlDays) {
  const token = randomToken(32);
  await db.query(
    `INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1, $2, now() + make_interval(days => $3))`,
    [sha256(token), accountId, ttlDays],
  );
  return token;
}

/** Header: `Authorization: Bearer <token>` → req.account. Requires a verified mobile number. */
export function accountAuth(pool, roles) {
  return async (req, _res, next) => {
    try {
      const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
      if (!m) throw new HttpError(401, 'Please log in');
      const tokenHash = sha256(m[1]);
      const { rows: [acc] } = await pool.query(
        `SELECT a.id, a.role, a.username, a.full_name, a.phone, a.status, a.phone_verified_at, a.language
           FROM sessions s JOIN accounts a ON a.id = s.account_id
          WHERE s.token_hash = $1 AND s.expires_at > now()`,
        [tokenHash],
      );
      if (!acc) throw new HttpError(401, 'Your session has expired, please log in again');
      if (acc.status === 'suspended') throw forbidden('This account is suspended');
      if (!acc.phone_verified_at) throw forbidden('Verify your mobile number first');
      if (roles && !roles.includes(acc.role)) throw forbidden(`Only ${roles.join(' / ')} accounts can do this`);
      req.account = acc;
      req.sessionHash = tokenHash;
      refineLang(req, acc.language);
      next();
    } catch (err) {
      next(err);
    }
  };
}

/** Header: `Authorization: Bearer <ADMIN_TOKEN>` for the verification review endpoints. */
export function adminAuth(config) {
  return (req, _res, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
    if (!config.adminToken || !m || !safeEqual(m[1], config.adminToken)) {
      return next(new HttpError(401, 'Admin token required'));
    }
    next();
  };
}
