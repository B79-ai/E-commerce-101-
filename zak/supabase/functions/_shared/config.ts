// All settings in one place. Values come from Supabase secrets
// (supabase secrets set NAME=value), never from the code.

function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Missing secret: ${name}. Set it with: supabase secrets set ${name}=...`);
  return value;
}

export const config = {
  botToken: () => required("TELEGRAM_BOT_TOKEN"),
  webhookSecret: () => required("TELEGRAM_WEBHOOK_SECRET"),
  // Optional shared secret for the database webhook that calls notify-order.
  // Without it, notify-order accepts the service role key (Supabase adds it
  // when the webhook type is "Supabase Edge Functions").
  dbWebhookSecret: () => Deno.env.get("DB_WEBHOOK_SECRET") ?? null,
  // Public address of the mini app, e.g. https://zak.vercel.app.
  // Optional: until the mini app is online, the bot works without the button.
  miniAppUrl: () => Deno.env.get("MINI_APP_URL") || null,
  // Set automatically by Supabase inside Edge Functions.
  supabaseUrl: () => required("SUPABASE_URL"),
  serviceRoleKey: () => required("SUPABASE_SERVICE_ROLE_KEY"),
};

// ZAK brand colors (see BRAND.md).
export const brand = {
  orange: "#F26A1B",
  navy: "#13233F",
  background: "#FFFAF5",
  header: "#FFFFFF",
};
