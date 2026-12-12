// Everything a handler needs about one incoming Telegram update.

import { db, upsertUser, type ZakUser } from "../_shared/supabase.ts";

export type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number };
    from?: { id: number; first_name?: string; username?: string; language_code?: string };
    text?: string;
    caption?: string;
    photo?: { file_id: string; width: number; height: number }[];
  };
  callback_query?: {
    id: string;
    from: { id: number; first_name?: string; username?: string; language_code?: string };
    message?: { message_id: number; chat: { id: number } };
    data?: string;
  };
};

export type Session = { flow: string | null; step: string | null; data: Record<string, unknown> };

export type Ctx = {
  update: TelegramUpdate;
  chatId: number;
  user: ZakUser;
  /** Message text (or photo caption), trimmed. Empty string if none. */
  text: string;
  /** file_id of the largest photo in the message, if the user sent one. */
  photoFileId: string | null;
  /** Button tap data, e.g. "publish:<productId>". */
  callbackData: string | null;
  callbackId: string | null;
  session: Session;
  setSession(flow: string, step: string, data?: Record<string, unknown>): Promise<void>;
  clearSession(): Promise<void>;
};

export async function buildCtx(update: TelegramUpdate): Promise<Ctx | null> {
  const msg = update.message;
  const cb = update.callback_query;
  const from = msg?.from ?? cb?.from;
  const chatId = msg?.chat.id ?? cb?.message?.chat.id;
  if (!from || chatId === undefined) return null; // updates we don't handle (channel posts etc.)

  const user = await upsertUser(from);

  const { data: row } = await db()
    .from("bot_sessions")
    .select("flow, step, data")
    .eq("telegram_id", from.id)
    .maybeSingle();

  const ctx: Ctx = {
    update,
    chatId,
    user,
    text: (msg?.text ?? msg?.caption ?? "").trim(),
    photoFileId: msg?.photo?.length ? msg.photo[msg.photo.length - 1].file_id : null,
    callbackData: cb?.data ?? null,
    callbackId: cb?.id ?? null,
    session: { flow: row?.flow ?? null, step: row?.step ?? null, data: (row?.data as Record<string, unknown>) ?? {} },
    async setSession(flow, step, data = {}) {
      ctx.session = { flow, step, data };
      const { error } = await db()
        .from("bot_sessions")
        .upsert({ telegram_id: from.id, flow, step, data, updated_at: new Date().toISOString() });
      if (error) throw error;
    },
    async clearSession() {
      ctx.session = { flow: null, step: null, data: {} };
      await db().from("bot_sessions").delete().eq("telegram_id", from.id);
    },
  };
  return ctx;
}
