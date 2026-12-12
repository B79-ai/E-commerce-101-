import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { config } from "./config.ts";

let client: SupabaseClient | null = null;

// Server-side admin client. Uses the service role key, so it must only ever
// run inside Edge Functions, never in the mini app.
export function db(): SupabaseClient {
  if (!client) {
    client = createClient(config.supabaseUrl(), config.serviceRoleKey(), {
      auth: { persistSession: false },
    });
  }
  return client;
}

export type ZakUser = {
  id: string;
  telegram_id: number;
  first_name: string | null;
  username: string | null;
  language: string | null;
  role: "customer" | "merchant" | "supplier" | "rider" | "admin";
};

// Finds the ZAK user for a Telegram account, creating it on first contact.
export async function upsertUser(tg: {
  id: number;
  first_name?: string;
  username?: string;
  language_code?: string;
}): Promise<ZakUser> {
  const { data, error } = await db()
    .from("users")
    .upsert(
      {
        telegram_id: tg.id,
        first_name: tg.first_name ?? null,
        username: tg.username ?? null,
        language: tg.language_code ?? null,
      },
      { onConflict: "telegram_id" },
    )
    .select()
    .single();
  if (error) throw error;
  return data as ZakUser;
}

export async function shopOf(userId: string): Promise<{ id: string; name: string } | null> {
  const { data, error } = await db().from("shops").select("id, name").eq("owner_id", userId).maybeSingle();
  if (error) throw error;
  return data;
}
