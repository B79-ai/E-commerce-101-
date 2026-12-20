// Team: the owner invites staff, the invited person sets a password and signs in with the access their role gives.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp } from './helpers.js';
import { createSession } from '../src/auth.js';
import { webhookSecret } from '../src/telegram.js';

let t;
const S = {};
const q = (sql, p) => t.pool.query(sql, p);
const ok = (r, status = 200) => { assert.equal(r.status, status, `${r.status} ${r.text}`); return r.body; };
const team = (method, url = '', body, who = 'owner') => t.call(method, `/api/merchant/team${url}`, { token: S[who], body });
const tokenOf = (url) => url.split('start=join_')[1];
const login = (login, password) => t.call('POST', '/api/accounts/login', { body: { login, password } });

before(async () => {
  t = await startApp();
  await q(`INSERT INTO accounts (id, role, username, phone, password_hash, full_name, status, phone_verified_at) VALUES
    (1, 'merchant', 'goldenthread', '+959555501', 'x', 'Daw Khin', 'active', now()),
    (9, 'merchant', 'othershop', '+959555509', 'x', 'U Other', 'active', now())`);
  await q(`INSERT INTO merchants (id, account_id, handle, name, pickup_code, verification_status, staff_seat_limit) VALUES
    (1, 1, 'goldenthread', 'Golden Thread', 'pc1', 'approved', 3), (9, 9, 'othershop', 'Other', 'pc9', 'approved', 10)`);
  await q(`INSERT INTO merchant_roles (id, merchant_id, name, preset, access, created_by) VALUES
    (1, 1, 'Sales', 'sales', '{"orders":"edit","products":"view"}', 1), (9, 9, 'Theirs', NULL, '{}', 9)`);
  for (const tb of ['accounts', 'merchants', 'merchant_roles']) await q(`SELECT setval(pg_get_serial_sequence('${tb}', 'id'), 100)`);
  S.owner = await createSession(t.pool, 1, 1);
  S.other = await createSession(t.pool, 9, 1);
});
after(async () => { await t.close(); });

test('the owner invites Su Su; the link works once, for 48 hours; she sets a password and signs in', async () => {
  const r = ok(await team('POST', '', { full_name: 'Su Su', phone: '+959777100', username: 'goldenthread_susu', role_id: 1,
    access_override: { walk_in: 'edit' }, via: 'telegram' }), 201);
  assert.deepEqual([r.staff.status, r.staff.role_name, r.staff.username, r.invite.via, r.invite.sent], ['invited', 'Sales', 'goldenthread_susu', 'telegram', false]);
  assert.match(r.invite.url, /^https:\/\/t\.me\/zak_test_bot\?start=join_[A-Za-z0-9_-]{32}$/);
  const hours = (new Date(r.invite.expires_at) - Date.now()) / 3600e3;
  assert.ok(hours > 47.9 && hours <= 48, 'valid for 48 hours');
  S.susu = r.staff;
  const token = tokenOf(r.invite.url);
  const { rows: [st] } = await q('SELECT invite_token_hash FROM merchant_staff WHERE id = $1', [r.staff.id]);
  assert.notEqual(st.invite_token_hash, token, 'only the hash is stored');

  assert.equal((await login('goldenthread_susu', 'anything-at-all')).status, 401, 'no sign-in before the invite is accepted');
  const seen = ok(await t.call('GET', `/api/team/invite/${token}`));
  assert.deepEqual(seen.invite, { shop: 'Golden Thread', name: 'Su Su', role: 'Sales', username: 'goldenthread_susu', expires_at: seen.invite.expires_at });
  assert.equal((await t.call('POST', `/api/team/invite/${token}/accept`, { body: { password: 'short' } })).status, 400);
  const joined = ok(await t.call('POST', `/api/team/invite/${token}/accept`, { body: { password: 'susu-secret-1' } }));
  assert.deepEqual([joined.account.role, joined.account.status, joined.shop, joined.role], ['staff', 'active', 'Golden Thread', 'Sales']);
  assert.equal((await t.call('POST', `/api/team/invite/${token}/accept`, { body: { password: 'again-again-1' } })).status, 404, 'used once');
  assert.equal((await t.call('GET', `/api/team/invite/${token}`)).status, 404);

  // She signs in with the access of her role plus what the owner added (walk-in sales).
  const s = ok(await login('goldenthread_susu', 'susu-secret-1')).token;
  assert.equal((await t.call('GET', '/api/merchant/walk-in', { token: s })).status, 200);
  assert.equal((await t.call('GET', '/api/merchant/transactions', { token: s })).status, 200);
  assert.equal((await t.call('GET', '/api/merchant/team', { token: s })).status, 403, 'only the owner manages the team');
  S.susuToken = s;
  const { rows: log } = await q(`SELECT action, actor_name FROM activity_log WHERE category = 'team' ORDER BY id`);
  assert.deepEqual(log.map((l) => l.action), ['staff.invited', 'staff.joined']);
  assert.equal(log[1].actor_name, 'Su Su (Sales)');
});

test('invite by SMS: the text holds the link; resend makes a new link and the old one stops working', async () => {
  const r = ok(await team('POST', '', { full_name: 'Ko Aung', phone: '+959777200', username: 'goldenthread_aung', role_id: 1, via: 'sms' }), 201);
  assert.equal(r.invite.sent, true);
  const text = t.sms.at(-1);
  assert.equal(text.phone, '+959777200');
  assert.ok(text.message.includes(r.invite.url) && text.message.includes('Golden Thread'));
  const again = ok(await team('POST', `/${r.staff.id}/resend`, {})).invite;
  assert.notEqual(again.url, r.invite.url);
  assert.equal(t.sms.length, 2, 'resent the same way (SMS)');
  assert.equal((await t.call('GET', `/api/team/invite/${tokenOf(r.invite.url)}`)).status, 404);
  assert.equal((await t.call('GET', `/api/team/invite/${tokenOf(again.url)}`)).status, 200);
  assert.equal((await team('POST', `/${S.susu.id}/resend`, {})).status, 409, 'already joined');
  S.aung = r.staff;
});

test('opening the invite in Telegram connects the person’s Telegram and offers "Set my password"', async () => {
  const r = ok(await team('POST', `/${S.aung.id}/resend`, { via: 'telegram' })).invite;
  const res = await fetch(`${t.base}/telegram/webhook`, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': webhookSecret(t.config) },
    body: JSON.stringify({ update_id: 2, message: { message_id: 1, chat: { id: 880001, type: 'private' },
      from: { id: 880001, first_name: 'Aung', language_code: 'my' }, text: `/start join_${tokenOf(r.url)}` } }) });
  assert.equal(res.status, 200);
  const m = t.telegram.sent.at(-1);
  assert.match(m.text, /Golden Thread/);
  assert.match(m.text, /[က-႟]/, 'in Burmese, from his Telegram language');
  assert.equal(m.extra.reply_markup.inline_keyboard[0][0].web_app.url, `https://mini.example?join=${tokenOf(r.url)}`);
  const { rows: [a] } = await q('SELECT telegram_user_id FROM accounts WHERE username = $1', ['goldenthread_aung']);
  assert.equal(Number(a.telegram_user_id), 880001);
});

test('seats, duplicates and checks', async () => {
  const list = ok(await team('GET'));
  assert.deepEqual(list.seats, { used: 2, limit: 3 });
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959777100', username: 'gt_x', role_id: 1 })).status, 409, 'already in the team');
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959777300', username: 'goldenthread_susu', role_id: 1 })).status, 409, 'username taken');
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959555509', username: 'gt_x', role_id: 1 })).status, 409, 'number belongs to another account');
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959777300', username: 'gt_x', role_id: 9 })).status, 400, 'another shop’s role');
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959777300', username: 'gt_x', role_id: 1, access_override: { payouts: 'edit' } })).status, 400);
  assert.equal((await team('POST', '', { full_name: 'X', phone: '+959777300', username: 'gt_x', role_id: 1, access_override: { orders: 'all' } })).status, 400);
  ok(await team('POST', '', { full_name: 'Ma Third', phone: '+959777300', username: 'gt_third', role_id: 1 }), 201);
  const full = await team('POST', '', { full_name: 'Four', phone: '+959777400', username: 'gt_four', role_id: 1 });
  assert.equal(full.status, 409);
  assert.match(full.body.error, /seats/);
  assert.equal(ok(await t.call('GET', '/api/merchant/team', { token: S.other })).staff.length, 0, 'another shop sees none of them');
  assert.equal((await t.call('PATCH', `/api/merchant/team/${S.susu.id}`, { token: S.other, body: { status: 'suspended' } })).status, 404);
});

test('pause signs her out at once; resume; change role; remove frees the seat and can be undone by inviting again', async () => {
  const p = ok(await team('PATCH', `/${S.susu.id}`, { status: 'suspended' })).staff;
  assert.equal(p.status, 'suspended');
  assert.equal((await t.call('GET', '/api/merchant/walk-in', { token: S.susuToken })).status, 401, 'signed out');
  assert.equal((await login('goldenthread_susu', 'susu-secret-1')).status, 200, 'she can still sign in…');
  const s2 = ok(await login('goldenthread_susu', 'susu-secret-1')).token;
  assert.equal((await t.call('GET', '/api/merchant/walk-in', { token: s2 })).status, 403, '…but not use the shop');
  ok(await team('PATCH', `/${S.susu.id}`, { status: 'active', access_override: {} }));
  assert.equal((await t.call('GET', '/api/merchant/walk-in', { token: s2 })).status, 403, 'walk-in access taken away');
  assert.equal((await team('PATCH', `/${S.aung.id}`, { status: 'active' })).status, 409, 'not joined yet');

  ok(await team('DELETE', `/${S.susu.id}`));
  assert.equal((await login('goldenthread_susu', 'susu-secret-1')).status, 403, 'removed: can not sign in');
  assert.deepEqual(ok(await team('GET')).seats, { used: 2, limit: 3 });
  const back = ok(await team('POST', '', { full_name: 'Su Su', phone: '+959777100', username: 'goldenthread_susu2', role_id: 1 }), 201);
  assert.equal(back.staff.id, S.susu.id, 'same person, same history');
  assert.equal((await login('goldenthread_susu2', 'susu-secret-1')).status, 401, 'old password no longer works');
  ok(await t.call('POST', `/api/team/invite/${tokenOf(back.invite.url)}/accept`, { body: { password: 'new-secret-22' } }));
  assert.equal((await login('goldenthread_susu2', 'new-secret-22')).status, 200);
});

test('roles: create a custom role, change it, refuse deleting a role someone has', async () => {
  const role = ok(await team('POST', '/roles', { name: 'Cashier', access: { walk_in: 'edit', orders: 'view' }, refund_limit_cents: 10000 }), 201).role;
  assert.deepEqual([role.name, role.access, role.refund_limit_cents, role.people], ['Cashier', { walk_in: 'edit', orders: 'view' }, 10000, 0]);
  assert.equal((await team('POST', '/roles', { name: 'Cashier', access: {} })).status, 409);
  assert.equal((await team('POST', '/roles', { name: 'Bad', access: { team: 'edit' } })).status, 400, 'team and payouts are never given');
  ok(await team('PATCH', `/${S.aung.id}`, { role_id: role.id }));
  const changed = ok(await team('PATCH', `/roles/${role.id}`, { access: { walk_in: 'view' } })).role;
  assert.deepEqual(changed.access, { walk_in: 'view' });
  const roles = ok(await team('GET', '/roles')).roles;
  assert.deepEqual(roles.map((x) => [x.name, x.people]), [['Sales', 2], ['Cashier', 1]]);
  assert.equal((await team('DELETE', `/roles/${role.id}`)).status, 409);
  const spare = ok(await team('POST', '/roles', { name: 'Spare', access: {} }), 201).role;
  ok(await team('DELETE', `/roles/${spare.id}`));
  assert.equal((await team('DELETE', `/roles/${spare.id}`)).status, 404);
});
