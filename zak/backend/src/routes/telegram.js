// Telegram: the bot's webhook, and connecting a merchant / delivery account to its Telegram.
//
//   POST /telegram/webhook                 Telegram calls this for every message to the bot
//   GET    /api/accounts/telegram          { linked: true|false }
//   POST   /api/accounts/telegram/link     → { url: "https://t.me/<bot>?start=link_…", expires_at }
//   DELETE /api/accounts/telegram          disconnect (stop receiving alerts in Telegram)
//
// Connecting: the app opens the returned url; Telegram opens the bot and sends
// "/start link_<code>"; the webhook checks the one-time code and saves the person's
// Telegram id on their account. From then on the notifier sends them their alerts.
import { Router } from 'express';
import { withTx } from '../db.js';
import { ah, HttpError } from '../errors.js';
import { accountAuth } from '../auth.js';
import { normLang } from '../i18n.js';
import { sha256, randomToken } from '../security.js';
import { isFromTelegram, openAppMarkup } from '../telegram.js';
import { inviteForTelegram } from './team.js';

const LINK_TTL_MIN = 15;

const TEXT = {
  welcome: {
    en: (name) => `Hi ${name}! Welcome to Zak.\nOpen the shop below. Order updates will arrive here.`,
    my: (name) => `မင်္ဂလာပါ ${name}! Zak မှ ကြိုဆိုပါသည်။\nအောက်တွင် ဆိုင်ကို ဖွင့်ပါ။ အော်ဒါ အခြေအနေများကို ဤနေရာတွင် ပို့ပေးပါမည်။`,
  },
  linked: {
    en: (name) => `Connected! ${name}, your Zak alerts (new orders, deliveries, cash hand-backs) will arrive here.`,
    my: (name) => `ချိတ်ဆက်ပြီးပါပြီ! ${name}၊ Zak အသိပေးချက်များ (အော်ဒါအသစ်၊ ပို့ဆောင်မှု၊ ငွေအပ်နှံမှု) ကို ဤနေရာတွင် ရရှိပါမည်။`,
  },
  expired: {
    en: () => 'This connect link has expired or was already used. Make a new one in the Zak app.',
    my: () => 'ဤချိတ်ဆက်လင့်ခ် သက်တမ်းကုန်သွားပြီ သို့မဟုတ် သုံးပြီးသား ဖြစ်ပါသည်။ Zak app တွင် အသစ်ပြုလုပ်ပါ။',
  },
  taken: {
    en: () => 'This Telegram account is already connected to another Zak account. Disconnect it there first.',
    my: () => 'ဤ Telegram အကောင့်ကို အခြား Zak အကောင့်နှင့် ချိတ်ထားပြီးပါပြီ။ ထိုအကောင့်တွင် အရင်ဖြုတ်ပါ။',
  },
  invited: {
    en: (name, shop, role) => `Hi ${name}! ${shop} invited you to its team on Zak as ${role}.\nTap the button to set your password and start.`,
    my: (name, shop, role) => `မင်္ဂလာပါ ${name}! ${shop} က သင့်ကို Zak တွင် ${role} အဖြစ် အဖွဲ့ဝင်ရန် ဖိတ်ခေါ်ထားပါသည်။\nစကားဝှက်သတ်မှတ်ပြီး စတင်ရန် ခလုတ်ကို နှိပ်ပါ။`,
  },
  inviteExpired: {
    en: () => 'This team invite has expired or was already used. Ask the shop owner for a new one.',
    my: () => 'ဤအဖွဲ့ဝင်ဖိတ်ကြားချက် သက်တမ်းကုန်သွားပြီ သို့မဟုတ် သုံးပြီးသား ဖြစ်ပါသည်။ ဆိုင်ပိုင်ရှင်ထံ အသစ်တောင်းပါ။',
  },
  help: {
    en: () => 'Use the button below to open Zak. Alerts about your orders arrive in this chat.',
    my: () => 'Zak ကို ဖွင့်ရန် အောက်ပါခလုတ်ကို နှိပ်ပါ။ အော်ဒါဆိုင်ရာ အသိပေးချက်များကို ဤချတ်တွင် ရရှိပါမည်။',
  },
};
const say = (key, lang, ...args) => (TEXT[key][lang] ?? TEXT[key].en)(...args);

/** Connects a Telegram user to the account behind a one-time link code. Returns 'linked' | 'expired' | 'taken'. */
export async function linkWithCode(pool, code, tgUserId) {
  return withTx(pool, async (c) => {
    const { rows: [row] } = await c.query(
      `SELECT account_id FROM telegram_link_codes
        WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
          FOR UPDATE`,
      [sha256(code)],
    );
    if (!row) return { status: 'expired' };
    const { rows: [other] } = await c.query(
      'SELECT id FROM accounts WHERE telegram_user_id = $1 AND id <> $2', [tgUserId, row.account_id]);
    if (other) return { status: 'taken' };
    const { rows: [acc] } = await c.query(
      'UPDATE accounts SET telegram_user_id = $2, updated_at = now() WHERE id = $1 RETURNING full_name, language',
      [row.account_id, tgUserId]);
    await c.query('UPDATE telegram_link_codes SET used_at = now() WHERE code_hash = $1', [sha256(code)]);
    return { status: 'linked', account: acc };
  });
}

export function telegramWebhookRouter({ pool, config, telegram }) {
  const r = Router();

  r.post('/', ah(async (req, res) => {
    if (!isFromTelegram(req, config)) throw new HttpError(403, 'Not allowed');
    const msg = req.body?.message;
    const from = msg?.from;
    // Reply 200 to everything else (edits, joins, channel posts) so Telegram does not resend it.
    if (!msg || !from || from.is_bot || typeof msg.text !== 'string') return res.json({ ok: true });

    const lang = normLang(from.language_code) === 'my' ? 'my' : 'en';
    const name = String(from.first_name || 'there').slice(0, 60);
    const [command, param = ''] = msg.text.trim().split(/\s+/, 2);
    const reply = (text, markup) => telegram.sendMessage(msg.chat.id, text, { reply_markup: markup });

    try {
      if (/^\/start(@\w+)?$/i.test(command) && param.startsWith('link_')) {
        const code = param.slice('link_'.length);
        const out = /^[A-Za-z0-9_-]{16,64}$/.test(code)
          ? await linkWithCode(pool, code, from.id)
          : { status: 'expired' };
        const l = out.account?.language ?? lang;
        if (out.status === 'linked') await reply(say('linked', l, out.account.full_name), openAppMarkup(config, l));
        else await reply(say(out.status, lang));
      } else if (/^\/start(@\w+)?$/i.test(command) && param.startsWith('join_')) {
        // A team invite: connect their Telegram (so alerts reach them) and open the "set your password" page.
        const token = param.slice('join_'.length);
        const inv = await inviteForTelegram(pool, token, from.id);
        if (inv && config.miniAppUrl) {
          const url = `${config.miniAppUrl}${config.miniAppUrl.includes('?') ? '&' : '?'}join=${encodeURIComponent(token)}`;
          await reply(say('invited', lang, name, inv.shop, inv.role),
            { inline_keyboard: [[{ text: lang === 'my' ? 'စကားဝှက် သတ်မှတ်ပါ' : 'Set my password', web_app: { url } }]] });
        } else if (inv) {
          await reply(say('invited', lang, name, inv.shop, inv.role));
        } else {
          await reply(say('inviteExpired', lang));
        }
      } else if (/^\/start(@\w+)?$/i.test(command)) {
        await reply(say('welcome', lang, name), openAppMarkup(config, lang));
      } else {
        await reply(say('help', lang), openAppMarkup(config, lang));
      }
    } catch (err) {
      // Log, but still answer 200: a failing reply must not make Telegram resend the update forever.
      console.error('[telegram webhook]', err.message);
    }
    res.json({ ok: true });
  }));

  return r;
}

export function telegramLinkRouter({ pool, config }) {
  const r = Router();
  const auth = accountAuth(pool); // merchants, staff and delivery people

  r.get('/', auth, ah(async (req, res) => {
    const { rows: [a] } = await pool.query('SELECT telegram_user_id FROM accounts WHERE id = $1', [req.account.id]);
    res.json({ linked: a?.telegram_user_id != null });
  }));

  r.post('/link', auth, ah(async (req, res) => {
    const code = randomToken(24); // base64url: allowed in Telegram start parameters
    const { rows: [row] } = await pool.query(
      `INSERT INTO telegram_link_codes (code_hash, account_id, expires_at)
       VALUES ($1, $2, now() + make_interval(mins => $3)) RETURNING expires_at`,
      [sha256(code), req.account.id, LINK_TTL_MIN],
    );
    res.status(201).json({
      url: `https://t.me/${config.botUsername}?start=link_${code}`,
      expires_at: row.expires_at,
    });
  }));

  r.delete('/', auth, ah(async (req, res) => {
    await pool.query('UPDATE accounts SET telegram_user_id = NULL, updated_at = now() WHERE id = $1', [req.account.id]);
    res.json({ linked: false });
  }));

  return r;
}
