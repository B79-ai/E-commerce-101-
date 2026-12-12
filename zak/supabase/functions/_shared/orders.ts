import { db } from "./supabase.ts";
import { esc, formatKs, kb, tg, type Keyboard } from "./telegram.ts";

export type OrderWithItems = {
  id: string;
  number: number;
  shop_id: string;
  customer_name: string | null;
  customer_phone: string | null;
  township: string | null;
  payment_method: string;
  total_ks: number;
  status: string;
  order_items: { name: string; qty: number; price_ks: number }[];
  shops: { name: string; owner_id: string } | null;
};

export async function loadOrder(orderId: string): Promise<OrderWithItems | null> {
  const { data, error } = await db()
    .from("orders")
    .select("*, order_items(name, qty, price_ks), shops(name, owner_id)")
    .eq("id", orderId)
    .maybeSingle();
  if (error) throw error;
  return data as OrderWithItems | null;
}

function paymentLine(o: OrderWithItems): string {
  return o.payment_method === "mmqr" ? "MMQR (paid to merchant)" : `COD · collect ${formatKs(o.total_ks)}`;
}

/** Message the merchant sees when a new order arrives. */
export function orderAlertText(o: OrderWithItems): string {
  const items = o.order_items.map((i) => `• ${esc(i.name)} × ${i.qty}`).join("\n");
  return [
    `🛒 <b>New order #${o.number}</b>`,
    items,
    "",
    `👤 ${esc(o.customer_name ?? "-")} · ${esc(o.customer_phone ?? "-")}`,
    `📍 ${esc(o.township ?? "-")}`,
    `💰 ${paymentLine(o)}`,
  ].join("\n");
}

export function orderButtons(o: OrderWithItems): Keyboard {
  return kb.rows(
    [kb.button("🖨 Print label", `print:${o.id}`), kb.button("📦 Mark packed", `packed:${o.id}`)],
  );
}

/**
 * Plain-text delivery label. Today the bot sends it as a message;
 * the ZAK printer app (or POS) can print exactly this text later.
 */
export function labelText(o: OrderWithItems): string {
  const items = o.order_items.map((i) => `${i.qty} x ${i.name}`).join("\n");
  return [
    `ZAK  #${o.number}`,
    `FROM: ${o.shops?.name ?? ""}`,
    `TO:   ${o.customer_name ?? ""}`,
    `TEL:  ${o.customer_phone ?? ""}`,
    `AREA: ${o.township ?? ""}`,
    "------------------------",
    items,
    "------------------------",
    o.payment_method === "mmqr" ? "PAID (MMQR)" : `COD: ${formatKs(o.total_ks)}`,
    `ORDER: ${o.id}`,
  ].join("\n");
}

/** Sends the new-order alert to the shop owner's Telegram. */
export async function sendOrderAlert(o: OrderWithItems): Promise<void> {
  if (!o.shops) throw new Error("Order has no shop");
  const { data: owner, error } = await db()
    .from("users")
    .select("telegram_id")
    .eq("id", o.shops.owner_id)
    .single();
  if (error || !owner) throw new Error("Shop owner not found");
  await tg.sendMessage(owner.telegram_id, orderAlertText(o), orderButtons(o));
}
