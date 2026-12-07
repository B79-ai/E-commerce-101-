// Telegram webhook. Telegram POSTs every message and button tap here.
// Deploy:  supabase functions deploy telegram-bot --no-verify-jwt
// (Telegram can't send a Supabase login token, so this function checks
//  Telegram's secret header instead.)

import { config } from "../_shared/config.ts";
import { tg } from "../_shared/telegram.ts";
import { buildCtx, type TelegramUpdate } from "./context.ts";
import { handlers } from "./handlers/index.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ZAK bot is running", { status: 200 });

  // 1. Only accept requests that really come from Telegram.
  if (req.headers.get("x-telegram-bot-api-secret-token") !== config.webhookSecret()) {
    return new Response("Forbidden", { status: 403 });
  }

  const update = (await req.json()) as TelegramUpdate;

  try {
    const ctx = await buildCtx(update);
    if (!ctx) return new Response("ignored");

    // 2. Hand the update to the first feature that wants it.
    const handler = handlers.find((h) => h.matches(ctx))!;
    await handler.handle(ctx);
  } catch (err) {
    // 3. Log the problem, tell the user, and still answer 200 so Telegram
    //    doesn't resend the same update again and again.
    console.error("telegram-bot error", { update_id: update.update_id, error: String(err) });
    const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
    if (chatId) {
      await tg.sendMessage(chatId, "Sorry, something went wrong. Please try again.").catch(() => {});
    }
  }

  return new Response("ok");
});
