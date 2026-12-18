import { tg } from "../../_shared/telegram.ts";
import type { Handler } from "./types.ts";

// Last in the list: anything no other handler understood.
export const fallback: Handler = {
  name: "fallback",
  matches: () => true,
  async handle(ctx) {
    if (ctx.callbackId) {
      await tg.answerCallback(ctx.callbackId, "That button has expired.");
      return;
    }
    await tg.sendMessage(
      ctx.chatId,
      "I didn't understand that.\n📷 Send a product photo to add a product, /sell to open a shop, or /start for the menu.",
    );
  },
};
