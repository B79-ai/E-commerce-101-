// Test helpers: a fresh database schema, a running app on a random port, and Telegram initData signing.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { createPool } from '../src/db.js';
import { createApp } from '../src/app.js';

export const TEST_DB = process.env.TEST_DATABASE_URL || 'postgres://shop:shop_dev_pw@localhost:5432/shop_test';
export const BOT_TOKEN = '123456:TEST-bot-token';

export async function resetDb() {
  const c = new pg.Client({ connectionString: TEST_DB });
  await c.connect();
  await c.query('SET client_min_messages = warning');
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.query(await fs.readFile(new URL('../db/schema.sql', import.meta.url), 'utf8'));
  await c.end();
}

export async function startApp() {
  await resetDb();
  const uploadDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shop-uploads-'));
  const config = {
    port: 0, databaseUrl: TEST_DB, botToken: BOT_TOKEN, initDataMaxAgeSec: 86400,
    dataEncryptionKey: crypto.randomBytes(32).toString('base64'),
    adminToken: 'admin-token-for-tests-0123456789', uploadDir, sessionTtlDays: 30,
    allowedOrigins: [], trustProxy: false, smsWebhookUrl: '', production: false,
    botUsername: 'zak_test_bot', miniAppUrl: 'https://mini.example', telegramWebhookSecret: '',
  };
  const otps = [];
  const sms = [];
  const pool = createPool(TEST_DB);
  const telegram = fakeTelegram();
  const app = createApp({ pool, config, sendOtp: async (m) => { otps.push(m); }, sendSms: async (m) => { sms.push(m); }, telegram });
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, url, { token, tma, admin, body, raw, type } = {}) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (tma) headers.authorization = `tma ${tma}`;
    if (admin) headers.authorization = `Bearer ${config.adminToken}`;
    let payload;
    if (raw) { payload = raw; headers['content-type'] = type; }
    else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
    const res = await fetch(base + url, { method, headers, body: payload });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  }

  async function close() {
    await new Promise((r) => server.close(r));
    await pool.end();
    await fs.rm(uploadDir, { recursive: true, force: true });
  }
  return { call, otps, sms, pool, config, close, base, telegram };
}

/** Records bot messages instead of calling Telegram. Set `failNext` to an Error to make the next send fail. */
export function fakeTelegram() {
  const sent = [];
  const fake = {
    sent,
    failNext: null,
    async sendMessage(chatId, text, extra = {}) {
      if (fake.failNext) { const e = fake.failNext; fake.failNext = null; throw e; }
      sent.push({ chatId, text, extra });
      return { message_id: sent.length };
    },
    async call() { return true; },
  };
  return fake;
}

/** Build Telegram Mini App initData signed with the test bot token. */
export function initData(user, { authDate = Math.floor(Date.now() / 1000), token = BOT_TOKEN } = {}) {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAH-test', user: JSON.stringify(user) });
  const dcs = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
  return params.toString();
}

export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
