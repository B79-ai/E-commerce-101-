// Sends the merchant a Telegram alert when a new order is saved.
// It is called by a Supabase Database Webhook on INSERT into public.orders
// (setup steps in README.md; turn on "Add auth header with service key"). Deploy:
//   supabase functions deploy notify-order --no-verify-jwt
//
// Note: create the order and its order_items first, then the alert reads both.
// If you insert items after the order, call this function yourself instead
// (POST {"record": {"id": "<order id>"}} with the same secret header).

import { config } from "../_shared/config.ts";
import { loadOrder, orderAlertText, orderButtons } from "../_shared/orders.ts";
import { db } from "../_shared/supabase.ts";
import { tg } from "../_shared/telegram.ts";

Deno.serve(async (req) => {
  // Accept either our own secret header or the service role key that Supabase
  // adds to "Supabase Edge Functions" webhooks.
  const secret = config.dbWebhookSecret();
  const bySecret = secret !== null && req.headers.get("x-zak-webhook-secret") === secret;
  const byServiceKey = req.headers.get("authorization") === `Bearer ${config.serviceRoleKey()}`;
  if (!bySecret && !byServiceKey) {
    return new Response("Forbidden", { status: 403 });
  }

  const payload = await req.json();
  const orderId: string | undefined = payload?.record?.id;
  if (!orderId) return new Response("No order id", { status: 400 });

  // Give the order_items a moment to be written when both are inserted together.
  let order = await loadOrder(orderId);
  if (order && order.order_items.length === 0) {
    await new Promise((r) => setTimeout(r, 1500));
    order = await loadOrder(orderId);
  }
  if (!order?.shops) return new Response("Order not found", { status: 404 });

  const { data: owner } = await db()
    .from("users")
    .select("telegram_id")
    .eq("id", order.shops.owner_id)
    .single();
  if (!owner) return new Response("Shop owner not found", { status: 404 });

  await tg.sendMessage(owner.telegram_id, orderAlertText(order), orderButtons(order));
  return new Response("sent");
});
