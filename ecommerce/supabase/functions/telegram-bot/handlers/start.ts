import { config } from "../../_shared/config.ts";
import { shopOf } from "../../_shared/supabase.ts";
import { esc, kb, tg } from "../../_shared/telegram.ts";
import type { Handler } from "./types.ts";

// /start and /help: welcome message with a button that opens the mini app.
export const start: Handler = {
  name: "start",
  matches: (ctx) => /^\/(start|help)\b/.test(ctx.text),
  async handle(ctx) {
    await ctx.clearSession();
    const shop = await shopOf(ctx.user.id);
    const name = esc(ctx.user.first_name ?? "there");

    const lines = shop
      ? [
        `Welcome back, ${name}! Your shop: <b>${esc(shop.name)}</b>`,
        "",
        "📷 Send me a product photo to add it to your shop.",
        "New orders will arrive here with a Print label button.",
      ]
      : [
        `Hi ${name}, welcome to <b>ZAK</b>.`,
        "",
        "Tap <b>Open ZAK</b> to shop.",
        "Want to sell? Send /sell to open your shop in one minute.",
      ];

    await tg.sendMessage(ctx.chatId, lines.join("\n"), kb.row(kb.openApp("Open ZAK", config.miniAppUrl())));
  },
};
