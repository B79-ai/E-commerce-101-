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
  // Shared secret for the database webhook that calls notify-order.
  dbWebhookSecret: () => required("DB_WEBHOOK_SECRET"),
  // Public address of the mini app, e.g. https://zak.vercel.app
  miniAppUrl: () => required("MINI_APP_URL"),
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
