# ZAK e-commerce

ZAK is a Telegram-first marketplace for Myanmar: merchants sell through a Telegram mini app and a seller bot, couriers deliver, and payments (COD or MMQR) go straight to the merchant.

This folder holds the **serverless Telegram kit** and the **ZAK brand kit** (`brand/`). Run every command below from this `ecommerce/` folder.

> This repository is **public**. Never commit the bot token, Supabase keys or any secret. They go only in Supabase and Vercel settings (see `.env.example`).

Connects the ZAK app to Telegram with no servers to manage:

- **Seller bot:** `/sell` opens a shop. The merchant sends a photo, the bot asks for name, price and stock, then shows Publish / Discard.
- **Order alerts:** when an order is saved, the merchant gets a Telegram message with **Print label** and **Mark packed**.
- **Mini app login:** customers and merchants are logged in automatically with their Telegram account. No passwords.

```
Telegram ──► telegram-bot (Supabase Edge Function) ──► Supabase database + photo storage
Mini app (Vercel) ──► telegram-auth / your functions ──► Supabase
New order in database ──► notify-order ──► Telegram message to the merchant
```

## What's inside

| Folder | What it is |
|---|---|
| `supabase/migrations/` | Database tables: users, shops, products, orders, order_items, bot_sessions |
| `supabase/functions/telegram-bot/` | The bot. Each feature is one file in `handlers/` |
| `supabase/functions/telegram-auth/` | Mini app login |
| `supabase/functions/notify-order/` | New-order alert to the merchant |
| `supabase/functions/_shared/` | Shared helpers (Telegram API, database, login check, order text) |
| `web/src/telegram/` | Copy into your mini app: `useTelegram`, `useMainButton`, `useBackButton`, `callFunction`, `login` |
| `scripts/set-webhook.sh` | Connects the bot to the function |
| `CLAUDE.md` | Rules for Claude Code when adding features later |
| `brand/` | ZAK logo, app icon, colors and numerology rules (`brand/BRAND.md`, `brand/zak-theme.css`) |

## Setup (about 30 minutes, one time)

You need: a Supabase project, a Vercel account, the [Supabase CLI](https://supabase.com/docs/guides/cli), and your bot token from @BotFather. Create every account with **your own email**.

1. **Mini app code:** when you create the mini app (React + Vite) in `web/`, keep `web/src/telegram/` inside its `src/` folder. If your app already exists elsewhere, copy that folder into its `src/`.

2. **Connect your Supabase project:**
   ```bash
   supabase login
   supabase link --project-ref YOUR-PROJECT-REF
   supabase db push
   ```

3. **Save the secrets** (never in code or GitHub):
   ```bash
   supabase secrets set TELEGRAM_BOT_TOKEN=123456:ABC... \
     TELEGRAM_WEBHOOK_SECRET=make-up-a-long-secret \
     DB_WEBHOOK_SECRET=make-up-another-secret \
     MINI_APP_URL=https://zak.vercel.app
   ```

4. **Deploy the three functions:**
   ```bash
   supabase functions deploy telegram-bot --no-verify-jwt
   supabase functions deploy telegram-auth --no-verify-jwt
   supabase functions deploy notify-order --no-verify-jwt
   ```
   (`--no-verify-jwt` is correct here: each function checks its own secret or Telegram's signature instead.)

5. **Connect the bot:**
   ```bash
   TELEGRAM_BOT_TOKEN=123456:ABC... TELEGRAM_WEBHOOK_SECRET=the-same-secret \
   SUPABASE_PROJECT_REF=YOUR-PROJECT-REF ./scripts/set-webhook.sh
   ```

6. **Turn on order alerts:** Supabase dashboard → **Database → Webhooks → Create a new hook**
   - Table: `orders`, Events: **Insert**
   - Type: **Supabase Edge Functions** → `notify-order`
   - HTTP header: `x-zak-webhook-secret` = your `DB_WEBHOOK_SECRET`

7. **Mini app:**
   - In `index.html`, inside `<head>`, add `<script src="https://telegram.org/js/telegram-web-app.js"></script>` before your app's script.
   - In Vercel → Settings → Environment Variables, add `VITE_SUPABASE_URL`.
   - In `App.tsx`, call `useTelegram()` and `login()`. See `web/src/telegram/example-App.tsx`.
   - In @BotFather: `/newapp` (or `/setmenubutton`) with your Vercel address.

## Test it

1. Send `/start` to your bot. You should see the welcome message and an **Open ZAK** button.
2. Send `/sell` and type a shop name.
3. Send a product photo, answer name, price (try `25,000` or `၂၅၀၀၀`) and stock, then tap **Publish**.
4. In Supabase → Table editor, add a row to `orders` for your shop, then rows in `order_items`. The alert arrives in Telegram. Tap **Print label**.
5. Open the mini app from the bot. It should log you in with your Telegram name.

Something wrong? Check the logs at Supabase → Edge Functions → (function) → Logs, then paste the error into Claude Code.

## Use a test bot

Make a second bot (for example "ZAK Test") and a second Supabase project for trying changes. Real merchants then never see a broken feature.
