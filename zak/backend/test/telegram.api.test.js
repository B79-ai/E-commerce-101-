// Telegram bot: connecting accounts, the webhook, and sending the notifications outbox.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';
import { deliverNotifications, MAX_ATTEMPTS } from '../src/notifier.js';
import { webhookSecret } from '../src/telegram.js';

let t;
before(async () => { t = await startApp(); });
after(async () => { await t.close(); });

const q = (sql, params) => t.pool.query(sql, params);

async function merchantToken(username = 'tgshop') {
  const phone = `+9591${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
  const s = await t.call('POST', '/api/accounts/signup', {
    body: { role: 'merchant', username, phone, password: 'secret-pass-1', full_name: 'Daw Hla' },
  });
  assert.equal(s.status, 201, s.text);
  const code = t.otps.at(-1).code;
  const v = await t.call('POST', '/api/accounts/verify-otp', { body: { account_id: s.body.account.id, code } });
  assert.equal(v.status, 200, v.text);
  return { token: v.body.token, accountId: s.body.account.id };
}

function webhook(message, { secret = webhookSecret(t.config) } = {}) {
  return fetch(`${t.base}/telegram/webhook`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body: JSON.stringify({ update_id: 1, message }),
  });
}

const msg = (text, from = { id: 777001, first_name: 'Hla', language_code: 'en' }) =>
  ({ message_id: 1, chat: { id: from.id, type: 'private' }, from, text });

test('webhook rejects calls without Telegram\'s secret', async () => {
  const res = await webhook(msg('/start'), { secret: 'wrong' });
  assert.equal(res.status, 403);
});

test('/start replies with a welcome', async () => {
  t.telegram.sent.length = 0;
  const res = await webhook(msg('/start'));
  assert.equal(res.status, 200);
  assert.equal(t.telegram.sent.length, 1);
  assert.match(t.telegram.sent[0].text, /Welcome to Zak/);
});

test('merchant connects Telegram with a one-time link, and receives queued alerts', async () => {
  const { token, accountId } = await merchantToken();

  let st = await t.call('GET', '/api/accounts/telegram', { token });
  assert.deepEqual(st.body, { linked: false });

  const link = await t.call('POST', '/api/accounts/telegram/link', { token });
  assert.equal(link.status, 201, link.text);
  const start = new URL(link.body.url).searchParams.get('start');
  assert.match(start, /^link_[A-Za-z0-9_-]{16,64}$/);

  t.telegram.sent.length = 0;
  await webhook(msg(`/start ${start}`, { id: 555001, first_name: 'Hla', language_code: 'my' }));
  assert.match(t.telegram.sent.at(-1).text, /Connected|ချိတ်ဆက်ပြီး/);
  st = await t.call('GET', '/api/accounts/telegram', { token });
  assert.deepEqual(st.body, { linked: true });

  // The same code cannot be used twice.
  await webhook(msg(`/start ${start}`, { id: 555002, first_name: 'X' }));
  assert.match(t.telegram.sent.at(-1).text, /expired/);

  // A queued alert reaches the merchant's Telegram.
  await q(`INSERT INTO notifications (account_id, type, payload) VALUES ($1, 'order_placed', '{"order_id": 42, "total_cents": 25000}')`, [accountId]);
  t.telegram.sent.length = 0;
  const r = await deliverNotifications({ pool: t.pool, telegram: t.telegram, config: t.config });
  assert.equal(r.sent, 1);
  assert.equal(t.telegram.sent[0].chatId, 555001);
  assert.match(t.telegram.sent[0].text, /#42/);
  const { rows: [n] } = await q(`SELECT sent_at, attempts FROM notifications WHERE payload->>'order_id' = '42'`);
  assert.ok(n.sent_at);

  // Disconnect.
  const d = await t.call('DELETE', '/api/accounts/telegram', { token });
  assert.deepEqual(d.body, { linked: false });
});

test('alerts for people without Telegram are set aside, failures are retried then given up', async () => {
  const { accountId } = await merchantToken('tgshop2');
  await q(`INSERT INTO notifications (account_id, type, payload) VALUES ($1, 'order_placed', '{"order_id": 51}')`, [accountId]);
  let r = await deliverNotifications({ pool: t.pool, telegram: t.telegram, config: t.config });
  assert.equal(r.unlinked, 1);
  const { rows: [n] } = await q(`SELECT sent_at, attempts, last_error FROM notifications WHERE payload->>'order_id' = '51'`);
  assert.equal(n.sent_at, null);
  assert.equal(n.attempts, MAX_ATTEMPTS);

  // Telegram says the person blocked the bot: no more retries.
  await q('UPDATE accounts SET telegram_user_id = 999001 WHERE id = $1', [accountId]);
  await q(`INSERT INTO notifications (account_id, type, payload) VALUES ($1, 'order_placed', '{"order_id": 52}')`, [accountId]);
  t.telegram.failNext = Object.assign(new Error('Forbidden: bot was blocked by the user'), { telegramCode: 403 });
  r = await deliverNotifications({ pool: t.pool, telegram: t.telegram, config: t.config });
  assert.equal(r.failed, 1);
  const { rows: [m] } = await q(`SELECT attempts, last_error FROM notifications WHERE payload->>'order_id' = '52'`);
  assert.equal(m.attempts, MAX_ATTEMPTS);
  assert.match(m.last_error, /blocked/);
});
