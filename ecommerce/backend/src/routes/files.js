// Photo / PDF uploads (license, ID card, proofs, product photos…) stored on disk; metadata in `files`.
import express, { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ah, bad, notFound } from '../errors.js';
import { accountAuth, customerAuth } from '../auth.js';
import { oneOf, paramId } from '../validate.js';

const ACCOUNT_KINDS = ['profile_photo', 'shop_logo', 'product_photo', 'business_license', 'company_registration',
  'id_card_front', 'id_card_back', 'delivery_proof', 'cod_proof', 'handback_photo', 'selfie', 'shop_photo', 'pickup_photo'];
const CUSTOMER_KINDS = ['return_photo'];

const TYPES = {
  'image/jpeg': { ext: 'jpg', magic: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', magic: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { ext: 'webp', magic: (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  'application/pdf': { ext: 'pdf', magic: (b) => b.subarray(0, 5).toString('latin1') === '%PDF-' },
};

const rawBody = express.raw({ type: Object.keys(TYPES), limit: '8mb' });

async function store(pool, config, req, owner, kinds) {
  const kind = oneOf(req.query, 'kind', kinds, { required: true });
  const mime = (req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const type = TYPES[mime];
  const body = req.body;
  if (!type || !Buffer.isBuffer(body) || body.length === 0) throw bad('Send a JPEG, PNG, WebP or PDF file as the request body');
  if (!type.magic(body)) throw bad('File content does not match its type');
  const key = `${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${type.ext}`;
  const full = path.join(config.uploadDir, key);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, body, { flag: 'wx' });
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const { rows: [f] } = await pool.query(
    `INSERT INTO files (account_id, customer_id, kind, storage_key, mime_type, size_bytes, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, kind, mime_type, size_bytes, created_at`,
    [owner.accountId ?? null, owner.customerId ?? null, kind, key, mime, body.length, sha],
  );
  return f;
}

/** Throws 400 unless fileId was uploaded by this owner with one of the given kinds. Null passes through. */
export async function assertOwnFile(db, fileId, owner, kinds, field) {
  if (fileId == null) return null;
  const { rows } = await db.query(
    `SELECT id FROM files WHERE id = $1 AND kind = ANY($2)
        AND (account_id = $3 OR customer_id = $4)`,
    [fileId, kinds, owner.accountId ?? null, owner.customerId ?? null],
  );
  if (!rows.length) throw bad(`${field} must be one of your uploaded ${kinds.join('/')} files`);
  return fileId;
}

export function filesRouter({ pool, config }) {
  const r = Router();

  // Merchants & delivery partners
  r.post('/files', accountAuth(pool), rawBody, ah(async (req, res) => {
    res.status(201).json({ file: await store(pool, config, req, { accountId: req.account.id }, ACCOUNT_KINDS) });
  }));

  // Customers (Telegram)
  r.post('/me/files', customerAuth(config), rawBody, ah(async (req, res) => {
    const { rows: [c] } = await pool.query('SELECT id FROM customers WHERE telegram_user_id = $1', [req.tgUser.id]);
    if (!c) throw bad('Save your details first');
    res.status(201).json({ file: await store(pool, config, req, { customerId: c.id }, CUSTOMER_KINDS) });
  }));

  // Download: the uploader, or the merchant whose delivery / handback / return the file belongs to.
  r.get('/files/:id', accountAuth(pool), ah(async (req, res) => {
    const fileId = paramId(req.params.id);
    const { rows: [f] } = await pool.query(
      `SELECT f.storage_key, f.mime_type FROM files f
        WHERE f.id = $1 AND (
          f.account_id = $2
          OR EXISTS (SELECT 1 FROM deliveries d JOIN merchants m ON m.id = d.merchant_id
                      WHERE m.account_id = $2 AND f.id IN (d.proof_photo_file_id, d.cod_proof_file_id))
          OR EXISTS (SELECT 1 FROM handbacks h JOIN merchants m ON m.id = h.merchant_id
                      WHERE m.account_id = $2 AND h.photo_file_id = f.id)
          OR EXISTS (SELECT 1 FROM returns rt JOIN merchants m ON m.id = rt.merchant_id
                      WHERE m.account_id = $2 AND rt.photo_file_id = f.id))`,
      [fileId, req.account.id],
    );
    if (!f) throw notFound('File not found');
    res.type(f.mime_type).set('Cache-Control', 'private, max-age=3600');
    res.sendFile(path.resolve(config.uploadDir, f.storage_key));
  }));

  return r;
}
