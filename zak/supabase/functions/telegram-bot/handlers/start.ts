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
    const appUrlLine = config.miniAppUrl() ? "Tap <b>Open ZAK</b> to shop." : "The ZAK shop opens soon.";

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
        appUrlLine,
        "Want to sell? Send /sell to open your shop in one minute.",
      ];

    const appUrl = config.miniAppUrl();
    await tg.sendMessage(ctx.chatId, lines.join("\n"), appUrl ? kb.row(kb.openApp("Open ZAK", appUrl)) : undefined);
  },
};
