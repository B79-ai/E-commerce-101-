import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createApp } from './app.js';
import { makeOtpSender } from './otpSender.js';
import { makeTelegram } from './telegram.js';
import { startNotifier } from './notifier.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const telegram = makeTelegram(config.botToken);
const app = createApp({ pool, config, sendOtp: makeOtpSender(config), telegram });

const server = app.listen(config.port, () => console.log(`API listening on :${config.port}`));
// Sends queued bot messages (new orders, deliveries, hand-backs…) to people's Telegram.
const notifier = config.notifierIntervalMs > 0
  ? startNotifier({ pool, telegram, config, intervalMs: config.notifierIntervalMs })
  : null;

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    notifier?.stop();
    server.close(() => pool.end().then(() => process.exit(0)));
  });
}
