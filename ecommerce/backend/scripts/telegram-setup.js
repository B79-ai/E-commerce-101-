// Connects the Telegram bot to this server. Run once after deploying, and again if
// PUBLIC_BASE_URL or MINI_APP_URL change.   Usage: npm run telegram:setup
//
// Needs in .env: TELEGRAM_BOT_TOKEN and PUBLIC_BASE_URL (the server's https address).
// Optional: MINI_APP_URL (adds the "Open Zak" menu button), TELEGRAM_WEBHOOK_SECRET.
import { makeTelegram, webhookSecret } from '../src/telegram.js';

const botToken = process.env.TELEGRAM_BOT_TOKEN;
const base = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const miniAppUrl = process.env.MINI_APP_URL || '';
if (!botToken || !/^https:\/\//.test(base)) {
  console.error('Set TELEGRAM_BOT_TOKEN and PUBLIC_BASE_URL (https://…) in .env first');
  process.exit(1);
}

const tg = makeTelegram(botToken);
const secret = webhookSecret({ botToken, telegramWebhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET });

await tg.call('setWebhook', {
  url: `${base}/telegram/webhook`,
  secret_token: secret,
  allowed_updates: ['message'],
});
console.log(`✓ Webhook: ${base}/telegram/webhook`);

await tg.call('setMyCommands', { commands: [{ command: 'start', description: 'Open Zak' }] });
await tg.call('setMyCommands', { commands: [{ command: 'start', description: 'Zak ကို ဖွင့်ပါ' }], language_code: 'my' });
console.log('✓ Commands: /start (English and Burmese)');

if (miniAppUrl) {
  await tg.call('setChatMenuButton', {
    menu_button: { type: 'web_app', text: 'Open Zak', web_app: { url: miniAppUrl } },
  });
  console.log(`✓ Menu button opens ${miniAppUrl}`);
} else {
  console.log('• MINI_APP_URL not set: no menu button yet (run again once the mini app is online)');
}

const me = await tg.call('getMe');
console.log(`\nDone. Open https://t.me/${me.username} and send /start.`);
