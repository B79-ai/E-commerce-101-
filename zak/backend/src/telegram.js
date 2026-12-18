// Telegram Bot API: sending messages, and checking that webhook calls really come from Telegram.
import { sha256, safeEqual } from './security.js';

/**
 * Small Bot API client. `fetchImpl` is replaceable so tests never call Telegram.
 * Errors carry `telegramCode` (Telegram's error_code, e.g. 403 = the person blocked the bot)
 * and `retryAfter` (seconds, when Telegram asks us to slow down).
 */
export function makeTelegram(botToken, fetchImpl = globalThis.fetch) {
  async function call(method, body = {}) {
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) {
      // Never put the token in the message: only the method and Telegram's description.
      const err = new Error(`Telegram ${method} failed: ${json.description || `HTTP ${res.status}`}`);
      err.telegramCode = json.error_code ?? res.status;
      err.retryAfter = json.parameters?.retry_after ?? null;
      throw err;
    }
    return json.result;
  }
  return {
    call,
    sendMessage: (chatId, text, extra = {}) => call('sendMessage', { chat_id: chatId, text, ...extra }),
  };
}

/** The secret Telegram sends with every webhook call. Derived from the bot token unless set. */
export function webhookSecret(config) {
  return config.telegramWebhookSecret || sha256(`zak-webhook:${config.botToken}`);
}

export function isFromTelegram(req, config) {
  return safeEqual(req.get('x-telegram-bot-api-secret-token') || '', webhookSecret(config));
}

/** "Open Zak" button under a message, when the mini app address is configured. */
export function openAppMarkup(config, lang) {
  if (!config.miniAppUrl) return undefined;
  const text = lang === 'my' ? 'Zak ကို ဖွင့်ပါ' : 'Open Zak';
  return { inline_keyboard: [[{ text, web_app: { url: config.miniAppUrl } }]] };
}
