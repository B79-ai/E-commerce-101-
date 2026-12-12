-- Places a customer's cart as one order per shop, in a single transaction:
-- checks every product is published and in stock, copies the current
-- database price (never the browser's), lowers stock and totals each order.
-- Only the server (service role) may call it.

create or replace function public.zak_place_order(
  p_customer uuid,
  p_name text,
  p_phone text,
  p_township text,
  p_payment text,
  p_items jsonb   -- [{"product_id": "...", "qty": 2}, ...] with each product once
)
returns setof uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  it record;
  prod record;
  v_shop uuid;
  v_order uuid;
  v_ids uuid[] := '{}';
begin
  if p_payment not in ('cod', 'mmqr') then
    raise exception 'BAD_PAYMENT';
  end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'EMPTY_CART';
  end if;

  -- 1. Lock and check every product.
  for it in
    select (e->>'product_id')::uuid as pid, (e->>'qty')::int as qty
    from jsonb_array_elements(p_items) e
  loop
    if it.qty is null or it.qty < 1 or it.qty > 99 then
      raise exception 'BAD_QTY';
    end if;
    select * into prod from products where id = it.pid and status = 'published' for update;
    if not found then
      raise exception 'PRODUCT_UNAVAILABLE';
    end if;
    if prod.stock < it.qty then
      raise exception 'OUT_OF_STOCK:%', prod.name;
    end if;
  end loop;

  -- 2. One order per shop.
  for v_shop in
    select distinct p.shop_id
    from products p
    join jsonb_array_elements(p_items) e on p.id = (e->>'product_id')::uuid
  loop
    insert into orders (shop_id, customer_id, customer_name, customer_phone, township, payment_method)
    values (v_shop, p_customer, p_name, p_phone, p_township, p_payment)
    returning id into v_order;

    insert into order_items (order_id, product_id, name, price_ks, qty)
    select v_order, p.id, p.name, p.price_ks, (e->>'qty')::int
    from jsonb_array_elements(p_items) e
    join products p on p.id = (e->>'product_id')::uuid
    where p.shop_id = v_shop;

    update products p
    set stock = p.stock - (e->>'qty')::int
    from jsonb_array_elements(p_items) e
    where p.id = (e->>'product_id')::uuid and p.shop_id = v_shop;

    update orders
    set total_ks = (select coalesce(sum(price_ks * qty), 0) from order_items where order_id = v_order)
    where id = v_order;

    v_ids := v_ids || v_order;
  end loop;

  return query select unnest(v_ids);
end;
$$;

revoke execute on function public.zak_place_order(uuid, text, text, text, text, jsonb) from public, anon, authenticated;
