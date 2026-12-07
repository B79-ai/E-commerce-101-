import { db, shopOf } from "../../_shared/supabase.ts";
import { esc, formatKs, kb, tg } from "../../_shared/telegram.ts";
import { parseNumber } from "../parse.ts";
import type { Handler } from "./types.ts";

// Merchant sends a photo → name → price → stock → preview with Publish / Discard.
//
// FUTURE (AI): after the photo is saved, call an AI vision model to suggest the
// name, description, category and SKU, then jump straight to the "price" step.
// Put that call in a new file (e.g. ../ai/describePhoto.ts) and use it below.

export const addProduct: Handler = {
  name: "addProduct",
  matches: (ctx) =>
    ctx.photoFileId !== null || (ctx.session.flow === "add_product" && !ctx.text.startsWith("/")),
  async handle(ctx) {
    const shop = await shopOf(ctx.user.id);
    if (!shop) {
      await tg.sendMessage(ctx.chatId, "To add products, first open your shop with /sell.");
      return;
    }

    // 1. A new photo always starts a new product.
    if (ctx.photoFileId) {
      const { bytes, path } = await tg.downloadFile(ctx.photoFileId);
      const ext = path.split(".").pop() ?? "jpg";
      const storagePath = `${shop.id}/${crypto.randomUUID()}.${ext}`;
      const { error } = await db().storage.from("products").upload(storagePath, bytes, {
        contentType: ext === "png" ? "image/png" : "image/jpeg",
      });
      if (error) throw error;

      const caption = ctx.text; // merchants can type the name as the photo caption
      const data = { photo_path: storagePath, telegram_file_id: ctx.photoFileId, name: caption || null };
      if (caption) {
        await ctx.setSession("add_product", "price", data);
        await tg.sendMessage(ctx.chatId, `Got it: <b>${esc(caption)}</b>.\nWhat's the price in Ks?`);
      } else {
        await ctx.setSession("add_product", "name", data);
        await tg.sendMessage(ctx.chatId, "Nice photo! What's the product name?");
      }
      return;
    }

    const data = ctx.session.data;

    // 2. Name
    if (ctx.session.step === "name") {
      if (!ctx.text) return void (await tg.sendMessage(ctx.chatId, "Please type the product name."));
      await ctx.setSession("add_product", "price", { ...data, name: ctx.text.slice(0, 120) });
      await tg.sendMessage(ctx.chatId, "What's the price in Ks?");
      return;
    }

    // 3. Price
    if (ctx.session.step === "price") {
      const price = parseNumber(ctx.text);
      if (price === null) return void (await tg.sendMessage(ctx.chatId, "Please send the price as a number, e.g. 25000."));
      await ctx.setSession("add_product", "stock", { ...data, price_ks: price });
      await tg.sendMessage(ctx.chatId, "How many do you have in stock?");
      return;
    }

    // 4. Stock → save as draft and show the preview
    if (ctx.session.step === "stock") {
      const stock = parseNumber(ctx.text);
      if (stock === null) return void (await tg.sendMessage(ctx.chatId, "Please send the stock as a number, e.g. 10."));

      const { data: product, error } = await db()
        .from("products")
        .insert({
          shop_id: shop.id,
          name: String(data.name),
          price_ks: Number(data.price_ks),
          stock,
          photo_path: String(data.photo_path),
          telegram_file_id: String(data.telegram_file_id),
          status: "draft",
        })
        .select("id")
        .single();
      if (error) throw error;
      await ctx.clearSession();

      await tg.sendPhoto(
        ctx.chatId,
        String(data.telegram_file_id),
        `<b>${esc(String(data.name))}</b>\n${formatKs(Number(data.price_ks))} · ${stock} in stock\n\nLooks good?`,
        kb.row(kb.button("✅ Publish", `publish:${product.id}`), kb.button("🗑 Discard", `discard:${product.id}`)),
      );
    }
  },
};
