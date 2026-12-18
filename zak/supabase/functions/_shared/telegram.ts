// Small, dependency-free helpers for the Telegram Bot API.
// Docs: https://core.telegram.org/bots/api

import { config } from "./config.ts";

export type InlineButton =
  | { text: string; callback_data: string }
  | { text: string; url: string }
  | { text: string; web_app: { url: string } };

export type Keyboard = { inline_keyboard: InlineButton[][] };

async function call<T = unknown>(method: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${config.botToken()}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) {
    // Never log the token: only the method and Telegram's description.
    throw new Error(`Telegram ${method} failed: ${json.description ?? res.status}`);
  }
  return json.result as T;
}

export const tg = {
  sendMessage: (chatId: number, text: string, keyboard?: Keyboard) =>
    call("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", reply_markup: keyboard }),

  sendPhoto: (chatId: number, photo: string, caption: string, keyboard?: Keyboard) =>
    call("sendPhoto", { chat_id: chatId, photo, caption, parse_mode: "HTML", reply_markup: keyboard }),

  editMessageText: (chatId: number, messageId: number, text: string, keyboard?: Keyboard) =>
    call("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      reply_markup: keyboard,
    }),

  // Always answer button taps, otherwise Telegram shows a loading spinner.
  answerCallback: (callbackQueryId: string, text?: string) =>
    call("answerCallbackQuery", { callback_query_id: callbackQueryId, text }),

  // Downloads a file the user sent (e.g. a product photo).
  async downloadFile(fileId: string): Promise<{ bytes: Uint8Array; path: string }> {
    const file = await call<{ file_path: string }>("getFile", { file_id: fileId });
    const res = await fetch(`https://api.telegram.org/file/bot${config.botToken()}/${file.file_path}`);
    if (!res.ok) throw new Error(`Could not download Telegram file (${res.status})`);
    return { bytes: new Uint8Array(await res.arrayBuffer()), path: file.file_path };
  },
};

// Escapes user text before putting it inside an HTML message.
export function esc(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatKs(amount: number): string {
  return `${amount.toLocaleString("en-US")} Ks`;
}

export const kb = {
  row: (...buttons: InlineButton[]): Keyboard => ({ inline_keyboard: [buttons] }),
  rows: (...rows: InlineButton[][]): Keyboard => ({ inline_keyboard: rows }),
  button: (text: string, callbackData: string): InlineButton => ({ text, callback_data: callbackData }),
  openApp: (text: string, url: string): InlineButton => ({ text, web_app: { url } }),
};
