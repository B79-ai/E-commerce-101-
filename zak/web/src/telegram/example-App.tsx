// Example of wiring the helpers into your App.tsx. Copy what you need.

import { useEffect, useState } from "react";
import { login, type ZakSession } from "./api";
import { useMainButton, useTelegram } from "./useTelegram";

export default function App() {
  const telegram = useTelegram();
  const [session, setSession] = useState<ZakSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cartCount] = useState(2);

  useEffect(() => {
    if (!telegram) return; // opened in a normal browser: skip login while developing
    login().then(setSession).catch((e) => setError(e.message));
  }, [telegram]);

  useMainButton(`View cart · ${cartCount} items`, () => alert("Open the cart screen"), cartCount > 0);

  if (error) return <p role="alert">{error}</p>;
  if (telegram && !session) return <p>Loading…</p>;

  return (
    <main>
      <h1>Hi {session?.user.first_name ?? "there"}</h1>
      {session?.shop && <p>Your shop: {session.shop.name}</p>}
    </main>
  );
}
