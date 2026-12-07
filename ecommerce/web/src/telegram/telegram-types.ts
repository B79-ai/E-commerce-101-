// Minimal types for the Telegram Mini App script (https://telegram.org/js/telegram-web-app.js).
// Full reference: https://core.telegram.org/bots/webapps

export type TelegramMainButton = {
  text: string;
  isVisible: boolean;
  setParams(params: {
    text?: string;
    color?: string;
    text_color?: string;
    is_active?: boolean;
    is_visible?: boolean;
  }): TelegramMainButton;
  onClick(cb: () => void): TelegramMainButton;
  offClick(cb: () => void): TelegramMainButton;
  show(): TelegramMainButton;
  hide(): TelegramMainButton;
  showProgress(leaveActive?: boolean): TelegramMainButton;
  hideProgress(): TelegramMainButton;
};

export type TelegramBackButton = {
  onClick(cb: () => void): TelegramBackButton;
  offClick(cb: () => void): TelegramBackButton;
  show(): TelegramBackButton;
  hide(): TelegramBackButton;
};

export type TelegramWebApp = {
  initData: string;
  initDataUnsafe: {
    user?: { id: number; first_name?: string; last_name?: string; username?: string; language_code?: string };
    start_param?: string;
  };
  platform: string;
  colorScheme: "light" | "dark";
  ready(): void;
  expand(): void;
  close(): void;
  setHeaderColor(color: string): void;
  setBackgroundColor(color: string): void;
  MainButton: TelegramMainButton;
  BackButton: TelegramBackButton;
  HapticFeedback?: { impactOccurred(style: "light" | "medium" | "heavy"): void };
  showAlert(message: string, cb?: () => void): void;
};

declare global {
  interface Window {
    Telegram?: { WebApp: TelegramWebApp };
  }
}
