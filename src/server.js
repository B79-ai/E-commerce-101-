import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createApp } from './app.js';
import { makeOtpSender } from './otpSender.js';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const app = createApp({ pool, config, sendOtp: makeOtpSender(config) });

const server = app.listen(config.port, () => console.log(`API listening on :${config.port}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => server.close(() => pool.end().then(() => process.exit(0))));
}
