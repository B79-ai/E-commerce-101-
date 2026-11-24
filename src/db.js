import pg from 'pg';

// BIGINT ids and SUM()s → JS numbers (safe far beyond any realistic id or cents total).
pg.types.setTypeParser(20, (v) => Number(v));
// NUMERIC (coordinates, AI confidence) → number.
pg.types.setTypeParser(1700, (v) => Number(v));
// DATE → 'YYYY-MM-DD' string, never a timezone-shifted JS Date.
pg.types.setTypeParser(1082, (v) => v);

export function createPool(connectionString) {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Queue a message for the Telegram bot worker to deliver. */
export function notify(db, { accountId = null, customerId = null, type, payload = {} }) {
  return db.query(
    'INSERT INTO notifications (account_id, customer_id, type, payload) VALUES ($1, $2, $3, $4)',
    [accountId, customerId, type, payload],
  );
}

export function addDeliveryEvent(db, deliveryId, { actor, accountId = null, type, details = {} }) {
  return db.query(
    'INSERT INTO delivery_events (delivery_id, actor, actor_account_id, type, details) VALUES ($1, $2, $3, $4, $5)',
    [deliveryId, actor, accountId, type, details],
  );
}
