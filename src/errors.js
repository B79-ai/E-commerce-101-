import { errorText } from './i18n.js';

export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const bad = (message, extra) => new HttpError(400, message, extra);
export const notFound = (what = 'Not found') => new HttpError(404, what);
export const conflict = (message, extra) => new HttpError(409, message, extra);
export const forbidden = (message = 'Not allowed', extra) => new HttpError(403, message, extra);

/** Wrap an async route handler so rejected promises reach the error handler. */
export const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// Friendly messages for unique constraints (Postgres default constraint names).
const UNIQUE_MESSAGES = {
  accounts_username_key: 'That username is already taken',
  accounts_email_key: 'That email is already registered',
  accounts_phone_key: 'That mobile number is already registered',
  accounts_telegram_user_id_key: 'That Telegram account is already linked',
  merchants_handle_key: 'That shop link is already taken',
  merchants_account_id_key: 'You already have a shop',
  products_merchant_id_sku_key: 'That SKU is already used in your shop',
  products_merchant_id_product_code_key: 'That identity number is already used in your shop',
  deliveries_order_id_key: 'A delivery already exists for this order',
};

export function errorHandler(err, req, res, _next) {
  // Messages in the person's language (English or Burmese); error_en is always English for logs and support.
  const lang = req.lang || 'en';
  const json0 = res.json.bind(res);
  res.json = (body) => json0(body && typeof body.error === 'string' && lang !== 'en'
    ? { ...body, error: errorText(body.error, lang), error_en: body.error } : body);
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, ...(err.extra || {}) });
  }
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request is too large' });
  if (err.code === '23505') {
    return res.status(409).json({ error: UNIQUE_MESSAGES[err.constraint] || 'Already exists' });
  }
  if (err.code === '23514' || err.code === '22P02' || err.code === '22003') {
    return res.status(400).json({ error: 'Invalid value' });
  }
  if (err.code === '23503') return res.status(400).json({ error: 'Referenced item does not exist' });
  console.error(err);
  return res.status(500).json({ error: 'Internal server error' });
}
