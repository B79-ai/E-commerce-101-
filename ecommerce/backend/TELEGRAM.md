# Zak on Telegram

The backend talks to Telegram in three ways:

| Part | What it does | Code |
|---|---|---|
| **Mini app login** | Customers open the shop from Telegram; every request carries `Authorization: tma <initData>`, checked with the bot token | `src/auth.js` |
| **Bot messages** | Everything queued with `notify()` (new orders, deliveries, hand-backs, returns, takeaway codes…) is sent to the person's Telegram in English or Burmese, every 5 seconds | `src/notifier.js` |
| **Bot webhook + account linking** | `/start` welcome with an **Open Zak** button; merchants, staff and delivery people connect their Telegram with a one-time link | `src/routes/telegram.js` |

## Connecting a merchant or delivery account

1. The app calls `POST /api/accounts/telegram/link` (logged in) and gets `{ url }`, for example `https://t.me/zak_bot?start=link_…`.
2. The app opens that link. Telegram opens the bot, which receives `/start link_…`.
3. The bot checks the one-time code (valid once, for 15 minutes) and saves the person's Telegram id. From then on their alerts arrive in that chat.

`GET /api/accounts/telegram` says whether it is connected; `DELETE /api/accounts/telegram` disconnects.

Messages for an account that hasn't connected Telegram are set aside (`last_error = 'Telegram not connected'`), not retried forever. If Telegram says the person blocked the bot, the message is not retried either. Other failures are retried up to 5 times.

## Setup

1. **Create the bot:** in @BotFather send `/newbot`, copy the token. Set its picture with `/setuserpic`.
2. **Fill in `.env`:** `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` (without @), `PUBLIC_BASE_URL` (the server's https address) and, once the mini app is online, `MINI_APP_URL`.
3. **Update the database:** `npm run db:migrate`
4. **Deploy and start the server** (`npm start`). The message sender runs inside it; set `NOTIFIER_INTERVAL_MS=0` to switch it off on extra copies of the server if you like (running several is also safe).
5. **Connect the bot:** `npm run telegram:setup`. This sets the webhook (with a secret Telegram sends back on every call), the `/start` command in English and Burmese, and the **Open Zak** menu button.

Then send `/start` to your bot.

## Hosting note

This backend is a normal always-on Node.js server: it keeps a database connection pool, stores uploads on disk (`UPLOAD_DIR`) and runs the message sender on a timer. Host it on an always-on service (for example Render, Railway, Fly.io or a small VPS) with PostgreSQL (for example Supabase or Neon). Serverless function hosting would stop the timer and lose uploaded files.
