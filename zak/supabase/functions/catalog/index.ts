// Public product list for the mini app: published products with shop names
// and photo addresses. No login needed (it only shows public information).
// Body (optional): { "q": "longyi", "shop_id": "...", "product_id": "..." }

import { config } from "../_shared/config.ts";
import { json, preflight } from "../_shared/http.ts";
import { db } from "../_shared/supabase.ts";

export type CatalogProduct = {
  id: string;
  name: string;
  description: string | null;
  price_ks: number;
  stock: number;
  photo_url: string | null;
  shop: { id: string; name: string } | null;
};

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const q = typeof body.q === "string" ? body.q.trim().slice(0, 60) : "";

  let query = db()
    .from("products")
    .select("id, name, description, price_ks, stock, photo_path, shops(id, name)")
    .eq("status", "published")
    .order("created_at", { ascending: false })
    .limit(100);

  if (typeof body.shop_id === "string") query = query.eq("shop_id", body.shop_id);
  if (typeof body.product_id === "string") query = query.eq("id", body.product_id);
  // Escape the characters ilike treats specially, then search the name.
  if (q) query = query.ilike("name", `%${q.replace(/[\\%_,()]/g, " ")}%`);

  const { data, error } = await query;
  if (error) return json({ error: "Could not load products" }, 500);

  const photoBase = `${config.supabaseUrl()}/storage/v1/object/public/products/`;
  const products: CatalogProduct[] = (data ?? []).map((p: Record<string, any>) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    price_ks: p.price_ks,
    stock: p.stock,
    photo_url: p.photo_path ? photoBase + p.photo_path : null,
    shop: p.shops ? { id: p.shops.id, name: p.shops.name } : null,
  }));

  return json({ products });
});
