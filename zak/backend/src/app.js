import express from 'express';
import { errorHandler, notFound, ah } from './errors.js';
import { langMiddleware } from './i18n.js';
import { makeCipher } from './security.js';
import { accountsRouter } from './routes/accounts.js';
import { merchantRouter } from './routes/merchant.js';
import { deliveryRouter } from './routes/delivery.js';
import { customerRouter } from './routes/customer.js';
import { filesRouter } from './routes/files.js';
import { adminRouter } from './routes/admin.js';
import { merchantTablesRouter, customerTablesRouter } from './routes/tables.js';
import { adminReportsRouter, publicReportsRouter } from './routes/reports.js';
import { adminSalesRouter } from './routes/adminSales.js';
import { merchantInventoryRouter } from './routes/inventory.js';
import { adminLiveRouter } from './routes/adminLive.js';
import { customerTakeawayRouter, merchantTakeawayRouter } from './routes/takeaway.js';
import { merchantTransactionsRouter } from './routes/transactions.js';
import { merchantWalkInRouter } from './routes/walkIn.js';
import { telegramWebhookRouter, telegramLinkRouter } from './routes/telegram.js';
import { makeTelegram } from './telegram.js';
import { makeSmsSender } from './otpSender.js';
import { merchantTeamRouter, teamInviteRouter } from './routes/team.js';

/**
 * @param {object} deps
 * @param {import('pg').Pool} deps.pool
 * @param {object} deps.config  see src/config.js
 * @param {(msg: {phone: string, code: string, accountId: number}) => Promise<void>} deps.sendOtp
 * @param {ReturnType<typeof makeTelegram>} [deps.telegram]  Bot API client (tests pass a fake)
 * @param {(msg: {phone: string, message: string}) => Promise<void>} [deps.sendSms]  text messages (team invites)
 */
export function createApp({ pool, config, sendOtp, telegram = makeTelegram(config.botToken), sendSms = makeSmsSender(config) }) {
  const ctx = { pool, config, sendOtp, sendSms, telegram, cipher: makeCipher(config.dataEncryptionKey) };
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  // CORS for the mini app frontend (served from its own origin).
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && config.allowedOrigins.includes(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        Vary: 'Origin',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE',
      });
      if (req.method === 'OPTIONS') return res.sendStatus(204);
    }
    next();
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(langMiddleware);                                      // English or Burmese (X-Lang / Accept-Language / saved choice)
  // Words for the mini app screens in each language: GET /api/i18n/en, /api/i18n/my
  app.get('/api/i18n/:lang', (req, res) => {
    if (!['en', 'my'].includes(req.params.lang)) return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'public, max-age=3600').sendFile(new URL(`../public/locales/${req.params.lang}.json`, import.meta.url).pathname);
  });
  // ZAK logo, app icon and colours for the mini app and the bot.
  app.use('/assets', express.static(new URL('../public/assets', import.meta.url).pathname, { maxAge: '7d', index: false }));

  app.get('/health', ah(async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  }));

  // Public parcel tracking (the link the merchant shares). Shows no phone numbers.
  app.get('/api/track/:code', ah(async (req, res) => {
    const { rows: [d] } = await pool.query(
      `SELECT d.id, d.status, d.created_at, d.picked_up_at, d.delivered_at, m.name AS shop_name
         FROM deliveries d JOIN merchants m ON m.id = d.merchant_id WHERE d.tracking_code = $1`,
      [String(req.params.code).toUpperCase().slice(0, 16)]);
    if (!d) throw notFound('Unknown tracking code');
    const { rows: events } = await pool.query(
      'SELECT type, created_at FROM delivery_events WHERE delivery_id = $1 ORDER BY id', [d.id]);
    const { id: _id, ...delivery } = d;
    res.json({ delivery, events });
  }));

  app.use('/telegram/webhook', telegramWebhookRouter(ctx));     // the bot: Telegram calls this
  app.use('/api/accounts/telegram', telegramLinkRouter(ctx));    // connect a merchant / delivery account to Telegram
  app.use('/api/accounts', accountsRouter(ctx));
  app.use('/api/merchant/tables', merchantTablesRouter(ctx));   // café & restaurant tables + QR codes
  app.use('/api/merchant/inventory', merchantInventoryRouter(ctx)); // stock control, turnover, ranking
  app.use('/api/merchant/takeaway', merchantTakeawayRouter(ctx));   // café takeaway queue
  app.use('/api/merchant/transactions', merchantTransactionsRouter(ctx)); // history timeline: ongoing → processing → done
  app.use('/api/merchant/walk-in', merchantWalkInRouter(ctx));  // sales in the shop, by phone, at markets
  app.use('/api/merchant/team', merchantTeamRouter(ctx));      // owner: sub-accounts, invites, roles
  app.use('/api/team/invite', teamInviteRouter(ctx));           // the person invited: see the invite, set a password
  app.use('/api/merchant', merchantRouter(ctx));
  app.use('/api/delivery', deliveryRouter(ctx));
  app.use('/api/admin/reports', adminReportsRouter(ctx));        // transaction reports for authorities
  app.use('/api/admin', adminSalesRouter(ctx));                 // sales: volume, transactions, amount
  app.use('/api/admin', adminLiveRouter(ctx));                  // live map + categories
  app.use('/api/admin', adminRouter(ctx));
  app.use('/api', filesRouter(ctx));
  app.use('/api/reports', publicReportsRouter(ctx));             // QR on a printed report: genuine?
  app.use('/api/tables', customerTablesRouter(ctx));            // guests ordering from a table QR
  app.use('/api', customerTakeawayRouter(ctx));                 // takeaway: order ahead, pick up with a code
  app.use('/api', customerRouter(ctx));

  app.use((_req, res) => res.status(404).json({ error: 'Not found' }));
  app.use(errorHandler);
  return app;
}
