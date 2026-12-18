// Admin: review merchant and delivery-partner verifications. Auth: Bearer ADMIN_TOKEN.
import { Router } from 'express';
import path from 'node:path';
import { notify } from '../db.js';
import { ah, notFound } from '../errors.js';
import { adminAuth } from '../auth.js';
import { str, oneOf, paramId } from '../validate.js';

export function adminRouter({ pool, config, cipher }) {
  const r = Router();
  r.use(adminAuth(config));

  r.get('/verifications', ah(async (req, res) => {
    const status = oneOf(req.query, 'status', ['pending', 'approved', 'rejected'], { def: 'pending' });
    const { rows: merchants } = await pool.query(
      `SELECT m.*, a.username, a.full_name, a.phone, a.signup_latitude, a.signup_longitude
         FROM merchants m JOIN accounts a ON a.id = m.account_id
        WHERE m.verification_status = $1 ORDER BY m.verification_submitted_at`, [status]);
    const { rows: partners } = await pool.query(
      `SELECT dp.*, a.username, a.full_name, a.phone, a.signup_latitude, a.signup_longitude
         FROM delivery_partners dp JOIN accounts a ON a.id = dp.account_id
        WHERE dp.verification_status = $1 ORDER BY dp.verification_submitted_at`, [status]);
    res.json({
      merchants: merchants.map(({ payout_account_enc, ...m }) => ({ ...m, payout_account: cipher.decrypt(payout_account_enc) })),
      delivery_partners: partners.map(({ id_number_enc, ...p }) => ({ ...p, id_number: cipher.decrypt(id_number_enc) })),
    });
  }));

  const decide = (table, label) => ah(async (req, res) => {
    const decision = oneOf(req.body, 'decision', ['approve', 'reject'], { required: true });
    const note = str(req.body, 'note', { max: 1000 });
    const { rows: [row] } = await pool.query(
      `UPDATE ${table} SET verification_status = $2, verification_note = $3, verification_decided_at = now(), updated_at = now()
        WHERE id = $1 AND verification_status = 'pending' RETURNING id, account_id, verification_status`,
      [paramId(req.params.id), decision === 'approve' ? 'approved' : 'rejected', note]);
    if (!row) throw notFound(`No pending ${label} verification with that id`);
    await notify(pool, { accountId: row.account_id, type: `verification_${row.verification_status}`, payload: { note } });
    res.json(row);
  });
  r.post('/merchants/:id/verification', decide('merchants', 'merchant'));
  r.post('/delivery-partners/:id/verification', decide('delivery_partners', 'delivery partner'));

  r.get('/files/:id', ah(async (req, res) => {
    const { rows: [f] } = await pool.query('SELECT storage_key, mime_type FROM files WHERE id = $1', [paramId(req.params.id)]);
    if (!f) throw notFound('File not found');
    res.type(f.mime_type).sendFile(path.resolve(config.uploadDir, f.storage_key));
  }));

  return r;
}
