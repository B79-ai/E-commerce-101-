-- ZAK Telegram kit: core tables.
-- Run with: supabase db push   (or paste into Supabase → SQL Editor)

-- Everyone who opens the bot or mini app. One row per Telegram account.
create table if not exists public.users (
  id            uuid primary key default gen_random_uuid(),
  telegram_id   bigint unique not null,
  first_name    text,
  username      text,
  language      text,
  -- customer | merchant | supplier | rider | admin
  role          text not null default 'customer',
  created_at    timestamptz not null default now()
);

-- A merchant's shop. A user can own one shop for now.
create table if not exists public.shops (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references public.users(id) on delete cascade,
  name        text not null,
  created_at  timestamptz not null default now(),
  unique (owner_id)
);

create table if not exists public.products (
  id                uuid primary key default gen_random_uuid(),
  shop_id           uuid not null references public.shops(id) on delete cascade,
  name              text not null,
  description       text,
  price_ks          integer not null check (price_ks >= 0),
  stock             integer not null default 0 check (stock >= 0),
  photo_path        text,          -- path in the "products" storage bucket
  telegram_file_id  text,          -- lets the bot resend the photo without re-uploading
  -- draft | published | hidden
  status            text not null default 'draft',
  created_at        timestamptz not null default now()
);

create table if not exists public.orders (
  id              uuid primary key default gen_random_uuid(),
  number          bigint generated always as identity,
  shop_id         uuid not null references public.shops(id),
  customer_id     uuid references public.users(id),
  customer_name   text,
  customer_phone  text,
  township        text,
  -- cod | mmqr  (money always goes straight to the merchant; ZAK only records it)
  payment_method  text not null default 'cod',
  total_ks        integer not null default 0,
  -- new | packed | picked_up | delivered | returned | cancelled
  status          text not null default 'new',
  label_printed_at timestamptz,
  created_at      timestamptz not null default now()
);

create table if not exists public.order_items (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references public.orders(id) on delete cascade,
  product_id  uuid references public.products(id),
  name        text not null,
  price_ks    integer not null,
  qty         integer not null check (qty > 0)
);

-- Remembers where each person is in a multi-step bot conversation
-- (for example "waiting for the price of the photo I just sent").
create table if not exists public.bot_sessions (
  telegram_id  bigint primary key,
  flow         text,             -- e.g. 'add_product', 'open_shop'
  step         text,             -- e.g. 'name', 'price', 'stock'
  data         jsonb not null default '{}'::jsonb,
  updated_at   timestamptz not null default now()
);

create index if not exists products_shop_status_idx on public.products (shop_id, status);
create index if not exists orders_shop_status_idx on public.orders (shop_id, status);

-- Row Level Security: on for every table. The serverless functions use the
-- service role key (server side only), so they are not blocked. Anyone using
-- the public anon key can only read published products.
alter table public.users        enable row level security;
alter table public.shops        enable row level security;
alter table public.products     enable row level security;
alter table public.orders       enable row level security;
alter table public.order_items  enable row level security;
alter table public.bot_sessions enable row level security;

drop policy if exists "Published products are public" on public.products;
create policy "Published products are public"
  on public.products for select
  using (status = 'published');

drop policy if exists "Shops are public" on public.shops;
create policy "Shops are public"
  on public.shops for select
  using (true);

-- Public bucket for product photos (read-only to the public; writes happen server side).
insert into storage.buckets (id, name, public)
values ('products', 'products', true)
on conflict (id) do nothing;
