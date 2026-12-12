// React helpers for running inside Telegram.
//
// 1. Add this line to index.html, inside <head>, BEFORE your app's script:
//      <script src="https://telegram.org/js/telegram-web-app.js"></script>
// 2. Call useTelegram() once in App.tsx.

import { useEffect, useRef } from "react";
import type { TelegramWebApp } from "./telegram-types";

export const ZAK_COLORS = {
  orange: "#F26A1B",
  navy: "#13233F",
  background: "#FFFAF5",
  header: "#FFFFFF",
};

/** The Telegram WebApp object, or null when the page is opened in a normal browser. */
export function getWebApp(): TelegramWebApp | null {
  const app = window.Telegram?.WebApp;
  return app && app.initData ? app : null;
}

/**
 * Prepares the mini app: tells Telegram it's ready, opens it full height and
 * applies ZAK's colors. Returns the WebApp (null outside Telegram, so the app
 * still works in a browser while you develop).
 */
export function useTelegram(): TelegramWebApp | null {
  const app = getWebApp();
  useEffect(() => {
    if (!app) return;
    app.ready();
    app.expand();
    app.setHeaderColor(ZAK_COLORS.header);
    app.setBackgroundColor(ZAK_COLORS.background);
  }, [app]);
  return app;
}

/**
 * Shows Telegram's big bottom button (ZAK orange, navy text) while the
 * component is on screen. Example:
 *   useMainButton(`View cart · ${count} items`, () => navigate("/cart"), count > 0);
 */
export function useMainButton(text: string, onClick: () => void, visible = true): void {
  const handler = useRef(onClick);
  handler.current = onClick;

  useEffect(() => {
    const app = getWebApp();
    if (!app) return;
    const button = app.MainButton;
    const click = () => {
      app.HapticFeedback?.impactOccurred("light");
      handler.current();
    };
    button.setParams({ text, color: ZAK_COLORS.orange, text_color: ZAK_COLORS.navy, is_active: true });
    if (visible) button.show();
    else button.hide();
    button.onClick(click);
    return () => {
      button.offClick(click);
      button.hide();
    };
  }, [text, visible]);
}

/** Shows Telegram's back arrow while the component is on screen. */
export function useBackButton(onBack: () => void): void {
  useEffect(() => {
    const app = getWebApp();
    if (!app) return;
    app.BackButton.onClick(onBack);
    app.BackButton.show();
    return () => {
      app.BackButton.offClick(onBack);
      app.BackButton.hide();
    };
  }, [onBack]);
}
