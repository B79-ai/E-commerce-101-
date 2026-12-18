import { db, shopOf } from "../../_shared/supabase.ts";
import { esc, tg } from "../../_shared/telegram.ts";
import type { Handler } from "./types.ts";

// /sell → asks for a shop name → creates the shop and makes the user a merchant.
export const openShop: Handler = {
  name: "openShop",
  matches: (ctx) => ctx.text.startsWith("/sell") || ctx.session.flow === "open_shop",
  async handle(ctx) {
    if (ctx.text.startsWith("/sell")) {
      const existing = await shopOf(ctx.user.id);
      if (existing) {
        await tg.sendMessage(ctx.chatId, `You already have a shop: <b>${esc(existing.name)}</b>. Send a product photo to add products.`);
        return;
      }
      await ctx.setSession("open_shop", "name");
      await tg.sendMessage(ctx.chatId, "Great! What is your shop's name?");
      return;
    }

    // Step: waiting for the shop name.
    const name = ctx.text.slice(0, 80);
    if (!name || name.startsWith("/")) {
      await tg.sendMessage(ctx.chatId, "Please type your shop's name.");
      return;
    }

    const { error } = await db().from("shops").insert({ owner_id: ctx.user.id, name });
    if (error) throw error;
    if (ctx.user.role === "customer") {
      await db().from("users").update({ role: "merchant" }).eq("id", ctx.user.id);
    }
    await ctx.clearSession();
    await tg.sendMessage(
      ctx.chatId,
      `✅ <b>${esc(name)}</b> is open!\n\n📷 Now send me a photo of your first product.`,
    );
  },
};
