// Mini app login. The mini app sends Telegram.WebApp.initData; this function
// checks Telegram's signature and returns the ZAK user and their shop.
// Deploy:  supabase functions deploy telegram-auth --no-verify-jwt
//
// Every other function the mini app calls should verify initData the same way
// (see requireTelegramUser in ../_shared/auth.ts). Never trust a user id sent
// by the browser on its own.

import { requireTelegramUser } from "../_shared/auth.ts";
import { json, preflight } from "../_shared/http.ts";
import { shopOf } from "../_shared/supabase.ts";

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const user = await requireTelegramUser(req);
  if (!user) return json({ error: "Not opened from Telegram, or the login expired. Close and reopen the app." }, 401);

  const shop = await shopOf(user.id);
  return json({ user, shop });
});
