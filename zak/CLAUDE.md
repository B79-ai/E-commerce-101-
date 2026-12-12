# ZAK: rules for Claude Code

ZAK is a Telegram-first marketplace for Myanmar: merchants sell through a Telegram mini app and a seller bot, couriers deliver, and payments (COD or MMQR) go straight to the merchant.

The owner is not a programmer. Explain every change in plain language before making it, keep changes small, and say how to test them.

## Architecture (serverless)

- **Mini app:** React + Vite + TypeScript on Vercel. Telegram helpers in `src/telegram/`.
- **Backend:** Supabase Edge Functions (Deno + TypeScript) in `supabase/functions/`, Postgres database, Storage bucket `products` for photos.
- **Bot:** one webhook function, `telegram-bot`. Features are handlers in `telegram-bot/handlers/`, listed in `handlers/index.ts`. The first handler whose `matches()` is true runs.
- **Multi-step bot conversations** use `ctx.setSession(flow, step, data)` / `ctx.clearSession()` (table `bot_sessions`).
- **Shared code** goes in `supabase/functions/_shared/`. Database tables change only through new files in `supabase/migrations/` (never edit an old migration).

## How to add things

- **New bot feature:** create `telegram-bot/handlers/<name>.ts` exporting a `Handler`, add it to `handlers/index.ts` in the right place (button taps → commands → conversations → `fallback` last).
- **New API for the mini app:** create `supabase/functions/<name>/index.ts`, start with `preflight(req)` and `requireTelegramUser(req)`, return with `json()`. Call it from the app with `callFunction("<name>", body)`.
- **New table or column:** new migration file, with Row Level Security enabled.

## Security rules (never break these)

1. The bot token, service role key and webhook secrets live only in Supabase/Vercel secrets. Never in the mini app, never in Git.
2. Never trust a user id, role, price or total sent by the browser. Identify users with `requireTelegramUser(req)` and recalculate prices on the server.
3. Before changing a product or order, check it belongs to the user's shop.
4. Escape user text with `esc()` before putting it in an HTML Telegram message.
5. **ZAK never holds customers' money.** Payments go directly to the merchant's KBZPay/Wave (MMQR) or as COD cash; ZAK only records them. Do not build anything that collects money into a ZAK account (it needs a Central Bank licence).

## Brand (see brand/BRAND.md)

Sunrise Orange `#F26A1B` for main actions (navy text `#13233F` on it, never white), navy for text, warm white `#FFFAF5` background. Spacing 10/20/40/80, radius 10, buttons 46 px. All text must work in Burmese; accept Burmese digits in number inputs (`parseNumber`).

## Planned next features (in this order)

1. Customer cart screens in the mini app (server side is done: `catalog` lists products, `create-order` places orders via the `zak_place_order` SQL function and alerts the merchant; call them with `getProducts()` / `placeOrder()` from `src/telegram/api.ts`).
2. Rider role: pickups list, scan, delivered/returned, COD collected.
3. Wholesale (B2B): approved wholesale buyers, wholesale price, minimum quantity, price tiers.
4. AI photo → name, description, category, SKU (hook point marked in `handlers/addProduct.ts`).
5. Printer app / POS receiving label jobs (hook point in `handlers/orderActions.ts`).
