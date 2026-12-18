// Sign up / OTP (+ background GPS) / log in for merchants and delivery partners.
import { Router } from 'express';
import { LANGS } from '../i18n.js';
import { withTx } from '../db.js';
import { ah, bad, HttpError, forbidden, conflict } from '../errors.js';
import { accountAuth, createSession } from '../auth.js';
import { hashPassword, verifyPassword, sha256, otpCode, safeEqual } from '../security.js';
import { str, int, oneOf, phone, email, coords, id } from '../validate.js';
import { assertOwnFile } from './files.js';

const OTP_TTL_MIN = 10;
const OTP_MAX_ATTEMPTS = 5;
const OTP_RESEND_SEC = 60;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MIN = 15;

let dummyHash; // used to keep "unknown user" as slow as "wrong password"
const getDummyHash = async () => (dummyHash ??= await hashPassword('not-a-real-password'));

const otpHash = (accountId, code) => sha256(`${accountId}:${code}`);

async function issueOtp(db, accountId) {
  const code = otpCode();
  const { rows: [o] } = await db.query(
    `INSERT INTO otp_codes (account_id, code_hash, expires_at)
     VALUES ($1, $2, now() + make_interval(mins => $3)) RETURNING expires_at`,
    [accountId, otpHash(accountId, code), OTP_TTL_MIN],
  );
  return { code, expiresAt: o.expires_at };
}

export async function publicAccount(db, accountId) {
  const { rows: [a] } = await db.query(
    `SELECT a.id, a.role, a.username, a.email, a.phone, a.full_name, a.address_text, a.status,
            a.phone_verified_at, a.profile_photo_file_id, a.language, a.created_at,
            m.id AS merchant_id, m.handle AS shop_handle, m.verification_status AS shop_verification_status,
            dp.id AS delivery_partner_id, dp.verification_status AS delivery_verification_status
       FROM accounts a
       LEFT JOIN merchants m ON m.account_id = a.id
       LEFT JOIN delivery_partners dp ON dp.account_id = a.id
      WHERE a.id = $1`,
    [accountId],
  );
  return a;
}

function password(body) {
  const p = body?.password;
  if (typeof p !== 'string' || p.length < 8 || p.length > 200) throw bad('password must be at least 8 characters');
  return p;
}

export function accountsRouter({ pool, config, sendOtp }) {
  const r = Router();

  r.post('/signup', ah(async (req, res) => {
    const b = req.body || {};
    const role = oneOf(b, 'role', ['merchant', 'delivery'], { required: true });
    const username = str(b, 'username', { required: true, min: 3, max: 32, lower: true, pattern: /^[a-z0-9_]+$/ });
    const em = email(b, 'email');
    const ph = phone(b, 'phone', { required: true });
    const pw = password(b);
    const fullName = str(b, 'full_name', { required: true, max: 120 });
    const address = str(b, 'address_text', { max: 500 });
    const hash = await hashPassword(pw);

    const { account, otp } = await withTx(pool, async (c) => {
      const { rows: [account] } = await c.query(
        `INSERT INTO accounts (role, username, email, phone, password_hash, full_name, address_text)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, role, username, email, phone, full_name, status`,
        [role, username, em, ph, hash, fullName, address],
      );
      return { account, otp: await issueOtp(c, account.id) };
    });
    await sendOtp({ phone: ph, code: otp.code, accountId: account.id });
    res.status(201).json({ account, otp_expires_at: otp.expiresAt });
  }));

  // Verify the 6-digit code. The app sends the GPS fix it took in the background at the same time.
  r.post('/verify-otp', ah(async (req, res) => {
    const b = req.body || {};
    const accountId = id(b, 'account_id', { required: true });
    const code = str(b, 'code', { required: true, min: 6, max: 6, pattern: /^\d{6}$/ });
    const { lat, lng } = coords(b);
    const accuracy = int(b, 'location_accuracy_m', { min: 0, max: 100000 });

    const outcome = await withTx(pool, async (c) => {
      const { rows: [acc] } = await c.query('SELECT id, phone_verified_at FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
      if (!acc) return { error: bad('Wrong code') };
      if (acc.phone_verified_at) return { error: conflict('Already verified — please log in') };
      const { rows: [otp] } = await c.query(
        `SELECT id, code_hash, attempts, expires_at < now() AS expired FROM otp_codes
          WHERE account_id = $1 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [accountId],
      );
      if (!otp || otp.expired) return { error: bad('This code has expired — request a new one') };
      if (otp.attempts >= OTP_MAX_ATTEMPTS) return { error: new HttpError(429, 'Too many wrong codes — request a new one') };
      if (!safeEqual(otpHash(accountId, code), otp.code_hash)) {
        await c.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1', [otp.id]); // committed
        return { error: bad('Wrong code', { attempts_left: OTP_MAX_ATTEMPTS - otp.attempts - 1 }) };
      }
      await c.query('UPDATE otp_codes SET consumed_at = now() WHERE id = $1', [otp.id]);
      await c.query(
        `UPDATE accounts SET phone_verified_at = now(), status = 'active',
                signup_latitude = $2, signup_longitude = $3, signup_accuracy_m = $4, updated_at = now()
          WHERE id = $1`,
        [accountId, lat, lng, accuracy],
      );
      const token = await createSession(c, accountId, config.sessionTtlDays);
      return { token, account: await publicAccount(c, accountId) };
    });
    if (outcome.error) throw outcome.error;
    res.json(outcome);
  }));

  r.post('/resend-otp', ah(async (req, res) => {
    const accountId = id(req.body, 'account_id', { required: true });
    const sent = await withTx(pool, async (c) => {
      const { rows: [acc] } = await c.query(
        'SELECT id, phone, phone_verified_at FROM accounts WHERE id = $1 FOR UPDATE', [accountId]);
      if (!acc || acc.phone_verified_at) return null;
      const { rows: [recent] } = await c.query(
        `SELECT 1 FROM otp_codes WHERE account_id = $1 AND created_at > now() - make_interval(secs => $2)`,
        [accountId, OTP_RESEND_SEC]);
      if (recent) throw new HttpError(429, `Wait ${OTP_RESEND_SEC} seconds before requesting another code`);
      await c.query('UPDATE otp_codes SET consumed_at = now() WHERE account_id = $1 AND consumed_at IS NULL', [accountId]);
      return { phone: acc.phone, otp: await issueOtp(c, accountId) };
    });
    if (sent) await sendOtp({ phone: sent.phone, code: sent.otp.code, accountId });
    res.json({ ok: true }); // same answer whether or not the account exists
  }));

  // Log in with username, email or mobile number + password.
  r.post('/login', ah(async (req, res) => {
    const login = str(req.body, 'login', { required: true, max: 254 });
    const pw = typeof req.body?.password === 'string' ? req.body.password : '';
    const { rows: [acc] } = await pool.query(
      `SELECT id, password_hash, status, phone_verified_at, locked_until > now() AS locked
         FROM accounts WHERE username = $1 OR email = $1 OR phone = $2 LIMIT 1`,
      [login.toLowerCase(), login.replace(/[\s().-]/g, '')],
    );
    if (!acc) {
      await verifyPassword(pw, await getDummyHash());
      throw new HttpError(401, 'Wrong login or password');
    }
    if (acc.locked) throw new HttpError(429, 'Too many failed attempts — try again in a few minutes');
    if (!(await verifyPassword(pw, acc.password_hash))) {
      await pool.query(
        `UPDATE accounts SET
           locked_until = CASE WHEN failed_login_count + 1 >= $2 THEN now() + make_interval(mins => $3) ELSE locked_until END,
           failed_login_count = CASE WHEN failed_login_count + 1 >= $2 THEN 0 ELSE failed_login_count + 1 END
         WHERE id = $1`,
        [acc.id, LOGIN_MAX_FAILS, LOGIN_LOCK_MIN],
      );
      throw new HttpError(401, 'Wrong login or password');
    }
    if (acc.status === 'suspended') throw forbidden('This account is suspended');
    if (!acc.phone_verified_at) throw forbidden('Verify your mobile number first', { account_id: acc.id, needs_otp: true });
    await pool.query('UPDATE accounts SET failed_login_count = 0, locked_until = NULL WHERE id = $1', [acc.id]);
    const token = await createSession(pool, acc.id, config.sessionTtlDays);
    res.json({ token, account: await publicAccount(pool, acc.id) });
  }));

  r.post('/logout', accountAuth(pool), ah(async (req, res) => {
    await pool.query('DELETE FROM sessions WHERE token_hash = $1', [req.sessionHash]);
    res.json({ ok: true });
  }));

  r.get('/me', accountAuth(pool), ah(async (req, res) => {
    res.json({ account: await publicAccount(pool, req.account.id) });
  }));

  r.patch('/me', accountAuth(pool), ah(async (req, res) => {
    const b = req.body || {};
    const fullName = str(b, 'full_name', { max: 120 });
    const address = str(b, 'address_text', { max: 500 });
    const photo = await assertOwnFile(pool, id(b, 'profile_photo_file_id'), { accountId: req.account.id },
      ['profile_photo'], 'profile_photo_file_id');
    const language = oneOf(b, 'language', LANGS);                 // English or Burmese
    await pool.query(
      `UPDATE accounts SET full_name = COALESCE($2, full_name), address_text = COALESCE($3, address_text),
              profile_photo_file_id = COALESCE($4, profile_photo_file_id), language = COALESCE($5, language), updated_at = now() WHERE id = $1`,
      [req.account.id, fullName, address, photo, language],
    );
    res.json({ account: await publicAccount(pool, req.account.id) });
  }));

  return r;
}
