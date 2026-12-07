// Calls ZAK's serverless functions from the mini app, proving who the user is
// with Telegram's signed initData. Set VITE_SUPABASE_URL in .env (see .env.example).

import { getWebApp } from "./useTelegram";

const FUNCTIONS_URL = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** POST to a Supabase Edge Function, e.g. callFunction("create-order", { items }). */
export async function callFunction<T>(name: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${FUNCTIONS_URL}/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-init-data": getWebApp()?.initData ?? "",
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export type ZakSession = {
  user: { id: string; telegram_id: number; first_name: string | null; role: string };
  shop: { id: string; name: string } | null;
};

/** Logs in with Telegram. Call once when the app opens. */
export function login(): Promise<ZakSession> {
  return callFunction<ZakSession>("telegram-auth");
}
