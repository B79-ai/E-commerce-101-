// Checkout from the mini app. The customer is identified by Telegram's signed
// initData; prices and totals come from the database, never from the browser.
// Each shop in the cart gets its own order and its own Telegram alert.
//
// Body: {
//   items: [{ product_id, qty }],
//   customer_name, customer_phone, township,
//   payment_method: "cod" | "mmqr"
// }
// Payment always goes straight to the merchant; ZAK only records the method.

import { requireTelegramUser } from "../_shared/auth.ts";
import { json, preflight } from "../_shared/http.ts";
import { loadOrder, sendOrderAlert } from "../_shared/orders.ts";
import { db } from "../_shared/supabase.ts";

const MESSAGES: Record<string, string> = {
  EMPTY_CART: "Your cart is empty.",
  BAD_QTY: "Please choose between 1 and 99 of each item.",
  BAD_PAYMENT: "Please choose cash on delivery or MMQR.",
  PRODUCT_UNAVAILABLE: "Something in your cart is no longer available. Please refresh.",
};

function clean(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  const user = await requireTelegramUser(req);
  if (!user) return json({ error: "Please open ZAK from Telegram to order." }, 401);

  const body = await req.json().catch(() => null);
  if (!body) return json({ error: "Bad request" }, 400);

  const name = clean(body.customer_name, 80);
  const phone = clean(body.customer_phone, 20).replace(/[^\d+]/g, "");
  const township = clean(body.township, 80);
  const payment = body.payment_method === "mmqr" ? "mmqr" : "cod";
  if (!name) return json({ error: "Please enter your name." }, 400);
  if (phone.replace(/\D/g, "").length < 7) return json({ error: "Please enter a valid phone number." }, 400);
  if (!township) return json({ error: "Please enter your township." }, 400);

  // Merge repeated products and keep only well-formed lines.
  const qtyById = new Map<string, number>();
  for (const line of Array.isArray(body.items) ? body.items.slice(0, 50) : []) {
    const id = typeof line?.product_id === "string" ? line.product_id : "";
    const qty = Math.floor(Number(line?.qty));
    if (!/^[0-9a-f-]{36}$/i.test(id) || !Number.isFinite(qty)) continue;
    qtyById.set(id, (qtyById.get(id) ?? 0) + qty);
  }
  const items = [...qtyById].map(([product_id, qty]) => ({ product_id, qty }));
  if (items.length === 0) return json({ error: MESSAGES.EMPTY_CART }, 400);

  const { data: orderIds, error } = await db().rpc("zak_place_order", {
    p_customer: user.id,
    p_name: name,
    p_phone: phone,
    p_township: township,
    p_payment: payment,
    p_items: items,
  });

  if (error) {
    const code = String(error.message ?? "");
    if (code.startsWith("OUT_OF_STOCK:")) {
      return json({ error: `Sorry, not enough stock for ${code.slice("OUT_OF_STOCK:".length)}.` }, 409);
    }
    const known = Object.keys(MESSAGES).find((k) => code.startsWith(k));
    if (known) return json({ error: MESSAGES[known] }, 400);
    console.error("create-order failed", code);
    return json({ error: "Could not place the order. Please try again." }, 500);
  }

  const orders = [];
  for (const id of (orderIds ?? []) as string[]) {
    const order = await loadOrder(id);
    if (!order) continue;
    // The order is saved even if the alert fails; the merchant also sees it in the app.
    await sendOrderAlert(order).catch((e) => console.error("order alert failed", String(e)));
    orders.push({ id: order.id, number: order.number, total_ks: order.total_ks, shop: order.shops?.name ?? "" });
  }

  return json({ orders });
});
