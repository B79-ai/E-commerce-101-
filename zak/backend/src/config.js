export function loadConfig(env = process.env) {
  const config = {
    port: Number(env.PORT || 3000),
    databaseUrl: env.DATABASE_URL,
    botToken: env.TELEGRAM_BOT_TOKEN,
    botUsername: (env.TELEGRAM_BOT_USERNAME || 'your_bot').replace(/^@/, ''), // for t.me links printed on table QR cards
    initDataMaxAgeSec: Number(env.INIT_DATA_MAX_AGE_SEC || 86400),
    dataEncryptionKey: env.DATA_ENCRYPTION_KEY,
    adminToken: env.ADMIN_TOKEN || '',
    uploadDir: env.UPLOAD_DIR || './uploads',
    sessionTtlDays: Number(env.SESSION_TTL_DAYS || 30),
    allowedOrigins: (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === '1',
    smsWebhookUrl: env.SMS_WEBHOOK_URL || '',
    appName: env.APP_NAME || 'Zak',   // shown on printed reports and messages
    reportTimezone: env.REPORT_TIMEZONE || 'Asia/Yangon',   // days in the Master Dashboard sales figures
    publicBaseUrl: env.PUBLIC_BASE_URL || '',   // e.g. https://api.example.com — used in the QR on printed reports
    miniAppUrl: env.MINI_APP_URL || '',            // e.g. https://zak.vercel.app — "Open Zak" button in bot messages
    telegramWebhookSecret: env.TELEGRAM_WEBHOOK_SECRET || '', // optional; derived from the bot token when empty
    notifierIntervalMs: Number(env.NOTIFIER_INTERVAL_MS ?? 5000), // how often queued bot messages are sent; 0 = off
    production: env.NODE_ENV === 'production',
  };
  const missing = ['databaseUrl', 'botToken', 'dataEncryptionKey'].filter((k) => !config[k]);
  if (missing.length) {
    throw new Error(`Missing settings: ${missing.join(', ')} — copy .env.example to .env and fill it in`);
  }
  if (config.adminToken && config.adminToken.length < 24) throw new Error('ADMIN_TOKEN must be at least 24 characters');
  return config;
}
