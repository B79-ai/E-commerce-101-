import { db, shopOf } from "../../_shared/supabase.ts";
import { esc, tg } from "../../_shared/telegram.ts";
import type { Handler } from "./types.ts";

// Buttons under the product preview: publish:<id> and discard:<id>.
export const productActions: Handler = {
  name: "productActions",
  matches: (ctx) => /^(publish|discard):/.test(ctx.callbackData ?? ""),
  async handle(ctx) {
    const [action, productId] = (ctx.callbackData ?? "").split(":");
    const shop = await shopOf(ctx.user.id);

    // Only the shop owner can change their products.
    const { data: product } = await db()
      .from("products")
      .select("id, shop_id, name")
      .eq("id", productId)
      .maybeSingle();
    if (!shop || !product || product.shop_id !== shop.id) {
      await tg.answerCallback(ctx.callbackId!, "This product isn't yours.");
      return;
    }

    if (action === "publish") {
      await db().from("products").update({ status: "published" }).eq("id", productId);
      await tg.answerCallback(ctx.callbackId!, "Published!");
      await tg.sendMessage(ctx.chatId, `✅ <b>${esc(product.name)}</b> is now live in your shop.\n📷 Send another photo to add more.`);
    } else {
      await db().from("products").delete().eq("id", productId);
      await tg.answerCallback(ctx.callbackId!, "Discarded");
      await tg.sendMessage(ctx.chatId, "🗑 Discarded. Send a new photo whenever you're ready.");
    }
  },
};
