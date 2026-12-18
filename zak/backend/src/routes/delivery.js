// Delivery partner API: verification, QR pickup, deliver with proof + COD proof, cash/parcel handback.
import { Router } from 'express';
import { withTx, notify, addDeliveryEvent, actAs } from '../db.js';
import { ah, bad, conflict, forbidden, notFound } from '../errors.js';
import { accountAuth } from '../auth.js';
import { last4 } from '../security.js';
import { str, int, oneOf, bool, coords, id, idList, paramId } from '../validate.js';
import { assertOwnFile } from './files.js';

async function loadPartner(db, accountId, { lock = false } = {}) {
  const { rows: [p] } = await db.query(
    `SELECT * FROM delivery_partners WHERE account_id = $1 ${lock ? 'FOR UPDATE' : ''}`, [accountId]);
  if (!p) throw conflict('Submit your verification first');
  return p;
}

async function loadApprovedPartner(db, accountId) {
  const p = await loadPartner(db, accountId);
  if (p.verification_status !== 'approved') throw forbidden('Your verification is not approved yet');
  return p;
}

function publicPartner(p) {
  if (!p) return p;
  const { id_number_enc, ...rest } = p;
  return rest;
}

async function merchantByPickupCode(db, code) {
  const { rows: [m] } = await db.query(
    `SELECT id, account_id, handle, name, shop_address FROM merchants
      WHERE pickup_code = $1 AND verification_status = 'approved'`, [code]);
  if (!m) throw notFound('Unknown merchant QR code');
  return m;
}

const pickupCode = (b) => str(b, 'pickup_code', { required: true, max: 64 });

export function deliveryRouter({ pool, cipher }) {
  const r = Router();
  r.use(accountAuth(pool, ['delivery']));
  const me = (req) => ({ accountId: req.account.id });

  r.get('/me', ah(async (req, res) => {
    const { rows: [p] } = await pool.query('SELECT * FROM delivery_partners WHERE account_id = $1', [req.account.id]);
    res.json({ partner: publicPartner(p) ?? null });
  }));

  // Verification: (ID card front + back + number) OR (company registration) — plus GPS location.
  r.put('/verification', ah(async (req, res) => {
    const b = req.body || {};
    const owner = me(req);
    const type = oneOf(b, 'verification_type', ['id_card', 'company'], { required: true });
    const { lat, lng } = coords(b, { required: true });
    const baseAddress = str(b, 'base_address', { required: true, max: 500 });
    const shareLive = bool(b, 'share_live_location', { def: true });
    let v;
    if (type === 'id_card') {
      const idNumber = str(b, 'id_number', { required: true, min: 4, max: 40 });
      v = {
        id_number_enc: cipher.encrypt(idNumber), id_number_last4: last4(idNumber),
        id_front_file_id: await assertOwnFile(pool, id(b, 'id_front_file_id', { required: true }), owner, ['id_card_front'], 'id_front_file_id'),
        id_back_file_id: await assertOwnFile(pool, id(b, 'id_back_file_id', { required: true }), owner, ['id_card_back'], 'id_back_file_id'),
        company_name: null, registration_number: null, registration_file_id: null,
      };
    } else {
      v = {
        id_number_enc: null, id_number_last4: null, id_front_file_id: null, id_back_file_id: null,
        company_name: str(b, 'company_name', { required: true, max: 120 }),
        registration_number: str(b, 'registration_number', { required: true, max: 60 }),
        registration_file_id: await assertOwnFile(pool, id(b, 'registration_file_id', { required: true }), owner,
          ['company_registration'], 'registration_file_id'),
      };
    }
    const { rows: [p] } = await pool.query(
      `INSERT INTO delivery_partners (account_id, verification_type, id_number_enc, id_number_last4, id_front_file_id,
              id_back_file_id, company_name, registration_number, registration_file_id, base_address,
              base_latitude, base_longitude, share_live_location, verification_status, verification_submitted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending', now())
       ON CONFLICT (account_id) DO UPDATE SET
         verification_type = EXCLUDED.verification_type, id_number_enc = EXCLUDED.id_number_enc,
         id_number_last4 = EXCLUDED.id_number_last4, id_front_file_id = EXCLUDED.id_front_file_id,
         id_back_file_id = EXCLUDED.id_back_file_id, company_name = EXCLUDED.company_name,
         registration_number = EXCLUDED.registration_number, registration_file_id = EXCLUDED.registration_file_id,
         base_address = EXCLUDED.base_address, base_latitude = EXCLUDED.base_latitude,
         base_longitude = EXCLUDED.base_longitude, share_live_location = EXCLUDED.share_live_location,
         verification_status = 'pending', verification_note = NULL, verification_submitted_at = now(),
         verification_decided_at = NULL, updated_at = now()
       WHERE delivery_partners.verification_status <> 'approved'
       RETURNING *`,
      [req.account.id, type, v.id_number_enc, v.id_number_last4, v.id_front_file_id, v.id_back_file_id,
        v.company_name, v.registration_number, v.registration_file_id, baseAddress, lat, lng, shareLive],
    );
    if (!p) throw conflict('You are already verified — contact support to change verified details');
    res.json({ partner: publicPartner(p) });
  }));

  // Live location while delivering (only stored when the partner opted in).
  r.post('/location', ah(async (req, res) => {
    const { lat, lng } = coords(req.body, { required: true });
    const { rowCount } = await pool.query(
      `UPDATE delivery_partners SET last_latitude = $2, last_longitude = $3, last_location_at = now()
        WHERE account_id = $1 AND share_live_location`, [req.account.id, lat, lng]);
    res.json({ stored: rowCount === 1 });
  }));

  // ───────────── Pickup: scan the merchant's QR → list of products to deliver ─────────────
  r.post('/pickup/scan', ah(async (req, res) => {
    await loadApprovedPartner(pool, req.account.id);
    const m = await merchantByPickupCode(pool, pickupCode(req.body));
    const { rows } = await pool.query(
      `SELECT id, tracking_code, customer_name, address_text, goods_description, parcel_count,
              cod_amount_cents, merchant_note, customer_note
         FROM deliveries WHERE merchant_id = $1 AND status = 'created' AND delivery_partner_id IS NULL
        ORDER BY created_at`, [m.id]);
    res.json({
      merchant: { handle: m.handle, name: m.name, shop_address: m.shop_address },
      deliveries: rows,
      cod_total_cents: rows.reduce((s, d) => s + d.cod_amount_cents, 0),
    });
  }));

  r.post('/pickup/confirm', ah(async (req, res) => {
    const code = pickupCode(req.body);
    const ids = idList(req.body, 'delivery_ids');
    const at = coords(req.body);                                   // rider's GPS at pickup (shown on the transaction report)
    const pickupPhoto = await assertOwnFile(pool, id(req.body, 'pickup_photo_file_id'), me(req), ['pickup_photo'], 'pickup_photo_file_id');
    const taken = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const p = await loadApprovedPartner(c, req.account.id);
      const m = await merchantByPickupCode(c, code);
      const { rows } = await c.query(
        `UPDATE deliveries SET delivery_partner_id = $3, status = 'picked_up', picked_up_at = now(), updated_at = now(),
                pickup_latitude = $4, pickup_longitude = $5, pickup_photo_file_id = $6
          WHERE id = ANY($1) AND merchant_id = $2 AND status = 'created' AND delivery_partner_id IS NULL
          RETURNING id, order_id`, [ids, m.id, p.id, at.lat, at.lng, pickupPhoto]);
      if (rows.length !== ids.length) throw conflict('Some parcels are not available for pickup any more — scan again');
      for (const d of rows) {
        await addDeliveryEvent(c, d.id, { actor: 'delivery', accountId: req.account.id, type: 'picked_up',
          details: at.lat === null ? {} : { latitude: at.lat, longitude: at.lng } });
        if (d.order_id) {
          await c.query(`UPDATE orders SET status = 'out_for_delivery', updated_at = now() WHERE id = $1`, [d.order_id]);
          const { rows: [o] } = await c.query('SELECT customer_id FROM orders WHERE id = $1', [d.order_id]);
          if (o.customer_id) await notify(c, { customerId: o.customer_id, type: 'order_out_for_delivery', payload: { order_id: d.order_id } });
        }
      }
      await notify(c, { accountId: m.account_id, type: 'parcels_picked_up',
        payload: { delivery_ids: rows.map((d) => d.id), delivery_partner: req.account.full_name } });
      return rows.map((d) => d.id);
    });
    res.json({ picked_up: taken });
  }));

  // ───────────── Deliveries ─────────────
  r.get('/deliveries', ah(async (req, res) => {
    const p = await loadPartner(pool, req.account.id);
    const filter = oneOf(req.query, 'filter', ['active', 'done', 'all'], { def: 'active' });
    const { rows } = await pool.query(
      `SELECT d.*, m.name AS merchant_name, m.handle AS merchant_handle
         FROM deliveries d JOIN merchants m ON m.id = d.merchant_id
        WHERE d.delivery_partner_id = $1
          AND ($2 = 'all'
               OR ($2 = 'active' AND d.status IN ('picked_up', 'out_for_delivery'))
               OR ($2 = 'done' AND d.status IN ('delivered', 'failed', 'returned_to_merchant')))
        ORDER BY d.updated_at DESC LIMIT 200`, [p.id, filter]);
    res.json({ deliveries: rows });
  }));

  async function ownDelivery(c, req, { lock = true } = {}) {
    const p = await loadPartner(c, req.account.id);
    const { rows: [d] } = await c.query(
      `SELECT d.*, m.account_id AS merchant_account_id FROM deliveries d JOIN merchants m ON m.id = d.merchant_id
        WHERE d.id = $1 AND d.delivery_partner_id = $2 ${lock ? 'FOR UPDATE OF d' : ''}`,
      [paramId(req.params.id), p.id]);
    if (!d) throw notFound('Delivery not found');
    return d;
  }

  r.get('/deliveries/:id', ah(async (req, res) => {
    const d = await ownDelivery(pool, req, { lock: false });
    const { rows: comments } = await pool.query(
      'SELECT author_role, body, created_at FROM delivery_comments WHERE delivery_id = $1 ORDER BY id', [d.id]);
    delete d.merchant_account_id;
    res.json({ delivery: d, comments });
  }));

  r.post('/deliveries/:id/start', ah(async (req, res) => {
    const d = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const d0 = await ownDelivery(c, req);
      if (d0.status !== 'picked_up') throw conflict(`Delivery is ${d0.status}`);
      await addDeliveryEvent(c, d0.id, { actor: 'delivery', accountId: req.account.id, type: 'out_for_delivery' });
      return (await c.query(
        `UPDATE deliveries SET status = 'out_for_delivery', updated_at = now() WHERE id = $1 RETURNING *`, [d0.id])).rows[0];
    });
    res.json({ delivery: d });
  }));

  // Mark delivered: proof photo is always required; COD orders also need method, amount and a cash/receipt photo.
  r.post('/deliveries/:id/complete', ah(async (req, res) => {
    const b = req.body || {};
    const owner = me(req);
    const proofPhoto = await assertOwnFile(pool, id(b, 'proof_photo_file_id', { required: true }), owner,
      ['delivery_proof'], 'proof_photo_file_id');
    const proofComment = str(b, 'proof_comment', { max: 1000 });
    const at = coords(b);                                          // rider's GPS at the door
    const accuracy = int(b, 'location_accuracy_m', { min: 0, max: 100000 });
    const d = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const d0 = await ownDelivery(c, req);
      if (!['picked_up', 'out_for_delivery'].includes(d0.status)) throw conflict(`Delivery is ${d0.status}`);
      let cod = { method: null, collected: null, proof: null };
      if (d0.cod_amount_cents > 0) {
        cod = {
          method: oneOf(b, 'cod_method', ['cash', 'transfer', 'wallet'], { required: true }),
          collected: int(b, 'cod_collected_cents', { required: true, min: 0, max: 100_000_000 }),
          proof: await assertOwnFile(c, id(b, 'cod_proof_file_id', { required: true }), owner, ['cod_proof'], 'cod_proof_file_id'),
        };
        if (cod.collected !== d0.cod_amount_cents) {
          throw bad(`Collect exactly ${d0.cod_amount_cents.toLocaleString('en-US')} — or report a problem instead`);
        }
      }
      const { rows: [u] } = await c.query(
        `UPDATE deliveries SET status = 'delivered', delivered_at = now(), proof_photo_file_id = $2, proof_comment = $3,
                cod_method = $4, cod_collected_cents = $5, cod_proof_file_id = $6, updated_at = now(),
                delivered_latitude = $7, delivered_longitude = $8, delivered_accuracy_m = $9
          WHERE id = $1 RETURNING *`,
        [d0.id, proofPhoto, proofComment, cod.method, cod.collected, cod.proof, at.lat, at.lng, accuracy]);
      await addDeliveryEvent(c, u.id, { actor: 'delivery', accountId: req.account.id, type: 'delivered',
        details: { cod_method: cod.method, cod_collected_cents: cod.collected, latitude: at.lat, longitude: at.lng } });
      if (u.order_id) {
        const { rows: [o] } = await c.query(
          `UPDATE orders SET status = 'delivered', updated_at = now() WHERE id = $1 RETURNING customer_id`, [u.order_id]);
        if (o.customer_id) await notify(c, { customerId: o.customer_id, type: 'order_delivered', payload: { order_id: u.order_id } });
      }
      await notify(c, { accountId: d0.merchant_account_id, type: 'delivery_delivered',
        payload: { delivery_id: u.id, cod_collected_cents: cod.collected } });
      return u;
    });
    res.json({ delivery: d });
  }));

  // Couldn't deliver: parcel goes back to the merchant at the next handback.
  r.post('/deliveries/:id/fail', ah(async (req, res) => {
    const reason = str(req.body, 'reason', { required: true, max: 500 });
    const d = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const d0 = await ownDelivery(c, req);
      if (!['picked_up', 'out_for_delivery'].includes(d0.status)) throw conflict(`Delivery is ${d0.status}`);
      const { rows: [u] } = await c.query(
        `UPDATE deliveries SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [d0.id, reason]);
      await addDeliveryEvent(c, u.id, { actor: 'delivery', accountId: req.account.id, type: 'failed', details: { reason } });
      await notify(c, { accountId: d0.merchant_account_id, type: 'delivery_failed', payload: { delivery_id: u.id, reason } });
      return u;
    });
    res.json({ delivery: d });
  }));

  r.post('/deliveries/:id/comments', ah(async (req, res) => {
    const body = str(req.body, 'body', { required: true, max: 1000 });
    const d = await ownDelivery(pool, req, { lock: false });
    const { rows: [cm] } = await pool.query(
      `INSERT INTO delivery_comments (delivery_id, author_role, author_account_id, body)
       VALUES ($1, 'delivery', $2, $3) RETURNING author_role, body, created_at`, [d.id, req.account.id, body]);
    await notify(pool, { accountId: d.merchant_account_id, type: 'delivery_comment', payload: { delivery_id: d.id, body } });
    res.status(201).json({ comment: cm });
  }));

  // ───────────── Hand back cash + undelivered parcels: scan the merchant's QR ─────────────
  r.post('/handbacks', ah(async (req, res) => {
    const code = pickupCode(req.body);
    const photo = await assertOwnFile(pool, id(req.body, 'photo_file_id'), me(req), ['handback_photo'], 'photo_file_id');
    const result = await withTx(pool, async (c) => {
      await actAs(c, req.account?.id);   // named on the transaction timeline
      const p = await loadApprovedPartner(c, req.account.id);
      const m = await merchantByPickupCode(c, code);
      const { rows: items } = await c.query(
        `SELECT id, status, customer_name, COALESCE(cod_collected_cents, 0) AS cash
           FROM deliveries
          WHERE merchant_id = $1 AND delivery_partner_id = $2 AND handback_id IS NULL
            AND (status = 'failed' OR (status = 'delivered' AND COALESCE(cod_collected_cents, 0) > 0))
          FOR UPDATE`, [m.id, p.id]);
      if (!items.length) throw conflict('Nothing to hand back to this merchant');
      const cash = items.reduce((s, d) => s + d.cash, 0);
      const parcels = items.filter((d) => d.status === 'failed').length;
      const { rows: [h] } = await c.query(
        `INSERT INTO handbacks (merchant_id, delivery_partner_id, cash_due_cents, parcels_returned, photo_file_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`, [m.id, p.id, cash, parcels, photo]);
      await c.query('UPDATE deliveries SET handback_id = $1, updated_at = now() WHERE id = ANY($2)', [h.id, items.map((d) => d.id)]);
      await notify(c, { accountId: m.account_id, type: 'handback_waiting_confirmation',
        payload: { handback_id: h.id, cash_due_cents: cash, parcels_returned: parcels, delivery_partner: req.account.full_name } });
      return { handback: h, deliveries: items };
    });
    res.status(201).json(result);
  }));

  r.get('/handbacks', ah(async (req, res) => {
    const p = await loadPartner(pool, req.account.id);
    const { rows } = await pool.query(
      `SELECT h.*, m.name AS merchant_name FROM handbacks h JOIN merchants m ON m.id = h.merchant_id
        WHERE h.delivery_partner_id = $1 ORDER BY h.created_at DESC`, [p.id]);
    res.json({ handbacks: rows });
  }));

  return r;
}
