import { loadOrder, labelText } from "../../_shared/orders.ts";
import { db, shopOf } from "../../_shared/supabase.ts";
import { esc, tg } from "../../_shared/telegram.ts";
import type { Handler } from "./types.ts";

// Buttons under a new-order alert: print:<orderId> and packed:<orderId>.
export const orderActions: Handler = {
  name: "orderActions",
  matches: (ctx) => /^(print|packed):/.test(ctx.callbackData ?? ""),
  async handle(ctx) {
    const [action, orderId] = (ctx.callbackData ?? "").split(":");
    const [shop, order] = await Promise.all([shopOf(ctx.user.id), loadOrder(orderId)]);

    if (!shop || !order || order.shop_id !== shop.id) {
      await tg.answerCallback(ctx.callbackId!, "This order isn't yours.");
      return;
    }

    if (action === "print") {
      await db().from("orders").update({ label_printed_at: new Date().toISOString() }).eq("id", orderId);
      await tg.answerCallback(ctx.callbackId!, "Label ready");
      // FUTURE: send this job to the ZAK printer app / POS instead of (or as well as) the chat.
      await tg.sendMessage(ctx.chatId, `<pre>${esc(labelText(order))}</pre>`);
      return;
    }

    if (action === "packed") {
      await db().from("orders").update({ status: "packed" }).eq("id", orderId);
      await tg.answerCallback(ctx.callbackId!, "Marked as packed");
      await tg.sendMessage(ctx.chatId, `📦 Order #${order.number} is packed and ready for the rider.`);
    }
  },
};
