import { config } from "./config.ts";
import { verifyInitData } from "./initData.ts";
import { upsertUser, type ZakUser } from "./supabase.ts";

/**
 * Reads the X-Telegram-Init-Data header sent by the mini app (see web/src/telegram/api.ts),
 * verifies it, and returns the ZAK user. Returns null if it is missing or invalid.
 */
export async function requireTelegramUser(req: Request): Promise<ZakUser | null> {
  const initData = req.headers.get("x-telegram-init-data") ?? "";
  const tgUser = await verifyInitData(initData, config.botToken());
  if (!tgUser) return null;
  return await upsertUser(tgUser);
}
