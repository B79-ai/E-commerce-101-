// The Telegram bot worker: sends the queued rows of the notifications outbox (see notify() in db.js)
// to each person's Telegram, in their language (notificationText in i18n.js).
//
//  • Merchants and delivery people receive them once they connect Telegram
//    (POST /api/accounts/telegram/link → t.me/<bot>?start=link_…).
//  • Customers receive them on the Telegram account they shop with.
//  • Several servers can run it at once: rows are claimed with FOR UPDATE SKIP LOCKED.
import { notificationText } from './i18n.js';
import { openAppMarkup } from './telegram.js';

export const MAX_ATTEMPTS = 5;

// 400 "chat not found" / 403 "bot was blocked": retrying will not help.
const isPermanent = (err) => err.telegramCode === 400 || err.telegramCode === 403;

/** Sends up to `limit` unsent notifications. Returns counts, for logs and tests. */
export async function deliverNotifications({ pool, telegram, config, limit = 25 }) {
  const result = { sent: 0, unlinked: 0, failed: 0 };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT n.id, n.type, n.payload, n.lang,
              COALESCE(a.telegram_user_id, c.telegram_user_id) AS chat_id
         FROM notifications n
         LEFT JOIN accounts a ON a.id = n.account_id
         LEFT JOIN customers c ON c.id = n.customer_id
        WHERE n.sent_at IS NULL AND n.attempts < $1
        ORDER BY n.created_at, n.id
        LIMIT $2
          FOR UPDATE OF n SKIP LOCKED`,
      [MAX_ATTEMPTS, limit],
    );

    for (const n of rows) {
      if (n.chat_id == null) {
        // A merchant / delivery account that has not connected Telegram yet: nothing to send to.
        await client.query(
          `UPDATE notifications SET attempts = $2, last_error = 'Telegram not connected' WHERE id = $1`,
          [n.id, MAX_ATTEMPTS],
        );
        result.unlinked++;
        continue;
      }
      try {
        await telegram.sendMessage(n.chat_id, notificationText(n.type, n.payload, n.lang), {
          reply_markup: openAppMarkup(config, n.lang),
        });
        await client.query(
          'UPDATE notifications SET sent_at = now(), attempts = attempts + 1, last_error = NULL WHERE id = $1',
          [n.id],
        );
        result.sent++;
      } catch (err) {
        await client.query(
          `UPDATE notifications SET attempts = CASE WHEN $2 THEN $3 ELSE attempts + 1 END, last_error = $4
            WHERE id = $1`,
          [n.id, isPermanent(err), MAX_ATTEMPTS, String(err.message).slice(0, 300)],
        );
        result.failed++;
        if (err.retryAfter) break; // Telegram asked us to slow down: stop this round.
      }
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return result;
}

/** Runs deliverNotifications every `intervalMs`. Returns { stop() }. */
export function startNotifier({ pool, telegram, config, intervalMs = 5000 }) {
  let running = false;
  const tick = async () => {
    if (running) return; // the previous round is still going
    running = true;
    try {
      const r = await deliverNotifications({ pool, telegram, config });
      if (r.sent || r.failed) console.log(`[notifier] sent ${r.sent}, failed ${r.failed}, not connected ${r.unlinked}`);
    } catch (err) {
      console.error('[notifier]', err.message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), tick };
}
