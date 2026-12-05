// English and Burmese: saved choice, messages in the right language, bot texts, the mini app's word lists.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, initData } from './helpers.js';
import { createSession } from '../src/auth.js';
import { notificationText, notificationTypes, normLang } from '../src/i18n.js';

let t;
const S = {};
const q = (sql, p) => t.pool.query(sql, p);
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const myanmar = /[က-႟]/;

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at)
           VALUES (1, 'merchant', 'goldenthread', '+959555290', 'x', 'Daw Khin', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status) VALUES (1, 1, 'goldenthread', 'Golden Thread', 'pc1', 'approved')`);
  S.owner = await createSession(t.pool, 1, 1);
});
after(async () => { await t.close(); });

test('English stays the default; X-Lang: my gives the Burmese message plus the English one', async () => {
  const en = await t.call('GET', '/api/merchant/transactions/order/999', { token: S.owner });
  assert.deepEqual([en.status, en.body.error, en.body.error_en], [404, 'Transaction not found', undefined]);
  const res = await fetch(`${t.base}/api/merchant/transactions/order/999`, { headers: { authorization: `Bearer ${S.owner}`, 'x-lang': 'my' } });
  const body = await res.json();
  assert.equal(res.status, 404);
  assert.equal(body.error, 'အရောင်းအဝယ်ကို ရှာမတွေ့ပါ');
  assert.equal(body.error_en, 'Transaction not found');
  const anon = await fetch(`${t.base}/api/merchant/me`, { headers: { 'accept-language': 'my-MM,my;q=0.9' } });
  assert.match((await anon.json()).error, myanmar, 'not logged in: language from the phone');
});

test('a merchant saves Burmese once; later answers and bot messages follow it', async () => {
  assert.equal((await t.call('PATCH', '/api/accounts/me', { token: S.owner, body: { language: 'fr' } })).status, 400);
  const me = ok(await t.call('PATCH', '/api/accounts/me', { token: S.owner, body: { language: 'my' } })).account;
  assert.equal(me.language, 'my');
  const r = await t.call('GET', '/api/merchant/transactions/order/999', { token: S.owner });
  assert.match(r.body.error, myanmar, 'saved choice, no header needed');
  await q(`INSERT INTO notifications (account_id, type, payload) VALUES (1, 'order_placed', '{"order_id": 7}')`);
  const { rows: [n] } = await q('SELECT lang FROM notifications ORDER BY id DESC LIMIT 1');
  assert.equal(n.lang, 'my');
});

test('customers: Telegram in Burmese → Burmese; a saved choice wins', async () => {
  const mm = initData({ id: 770001, first_name: 'Aung', language_code: 'my' });
  const en = initData({ id: 770002, first_name: 'Mia', language_code: 'en' });
  ok(await t.call('PUT', '/api/me', { tma: mm, body: { full_name: 'Aung Kyaw' } }));
  ok(await t.call('PUT', '/api/me', { tma: en, body: { full_name: 'Mia T.' } }));
  const lang = async (tg) => {
    await q(`INSERT INTO notifications (customer_id, type, payload) SELECT id, 'takeaway_ready', '{"pickup_code":"A31"}' FROM customers WHERE telegram_user_id = $1`, [tg]);
    return (await q('SELECT lang FROM notifications ORDER BY id DESC LIMIT 1')).rows[0].lang;
  };
  assert.equal(await lang(770001), 'my');
  assert.equal(await lang(770002), 'en');
  ok(await t.call('PUT', '/api/me/language', { tma: en, body: { language: 'my' } }));
  assert.equal(await lang(770002), 'my');
  ok(await t.call('PUT', '/api/me/language', { tma: mm, body: { language: 'en' } }));
  assert.equal(await lang(770001), 'en');
  assert.equal(ok(await t.call('GET', '/api/me', { tma: mm })).customer.language, 'en');
  assert.equal((await t.call('PUT', '/api/me/language', { tma: mm, body: { language: 'burmese' } })).status, 400);
});

test('every bot message has an English and a Burmese text; numbers stay the same', () => {
  for (const type of notificationTypes()) {
    const p = { order_id: 1047, pickup_code: 'A31', total_cents: 59000, table: 'T5', cash_due_cents: 120000 };
    const e = notificationText(type, p, 'en'); const m = notificationText(type, p, 'my');
    assert.ok(e && m && e !== m, type);
    assert.match(m, myanmar, type);
  }
  assert.equal(notificationText('takeaway_ready', { pickup_code: 'A31' }, 'my'), 'သင့်အော်ဒါ A31 အသင့်ဖြစ်ပါပြီ — ကောင်တာတွင် ဤကုဒ်ကို ပြပါ');
  assert.match(notificationText('order_placed', { order_id: 9, total_cents: 59000 }, 'my'), /59,000 Ks/);
  assert.deepEqual(['my', 'my-MM', 'en-US', '', null].map(normLang), ['my', 'my', 'en', null, null]);
});

test('word lists for the mini app: same keys in English and Burmese', async () => {
  const en = ok(await t.call('GET', '/api/i18n/en')); const my = ok(await t.call('GET', '/api/i18n/my'));
  assert.deepEqual(Object.keys(my), Object.keys(en));
  assert.equal(my['login.welcome'], 'Zak မှ ကြိုဆိုပါသည်');
  const untranslated = Object.keys(en).filter((k) => !k.startsWith('_') && my[k] === en[k] && !/^(app\.name|lang\.|p\.sku|pay\.(kpay|wavepay))/.test(k));
  assert.deepEqual(untranslated, []);
  assert.equal((await t.call('GET', '/api/i18n/fr')).status, 404);
});
