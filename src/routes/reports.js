// Transaction reports for authorities: one printed A4 page per transaction.
//
// Admin   /api/admin/reports …          make a report (frozen copy + fingerprint), list, open, print, revoke
// Public  /api/reports/verify/:code     the QR on the paper: is this report genuine? (no personal data)
import { Router } from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import { withTx } from '../db.js';
import { ah, bad, conflict, notFound } from '../errors.js';
import { adminAuth } from '../auth.js';
import { randomToken } from '../security.js';
import { str, id } from '../validate.js';
import { logActivity } from '../control.js';
import { markSvg } from '../brand.js';

const REPORT_NO = /^RPT-\d{4}-\d{4,}$/;
const CODE_RE = /^[A-Za-z0-9_-]{16,40}$/;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v, cur = 'MMK') => (v == null ? '—' : `${Number(v).toLocaleString('en-US')} ${cur === 'MMK' ? 'Ks' : cur}`);
const when = (t, tz) => (t ? new Date(t).toLocaleString('en-GB', { timeZone: tz, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const last4 = (v) => (v ? `••••${esc(v)}` : '—');

export const verifyLink = (config, code) => `${(config.publicBaseUrl || '').replace(/\/$/, '')}/api/reports/verify/${code}`;

async function findOrder(db, b) {
  const txn = str(b, 'txn_no', { max: 40, upper: true });
  const orderId = id(b, 'order_id');
  if (!txn && !orderId) throw bad('Give txn_no or order_id');
  const { rows: [o] } = await db.query('SELECT id, txn_no, merchant_id FROM orders WHERE ($1::text IS NOT NULL AND txn_no = $1) OR id = $2', [txn, orderId]);
  if (!o) throw notFound('No transaction with this number');
  return o;
}

const publicReport = ({ snapshot, ...r }) => r;

/** Picture as a data: URI so the printed page works offline and in "Save as PDF". */
async function picture(db, config, fileId) {
  if (!fileId) return null;
  const { rows: [f] } = await db.query('SELECT storage_key, mime_type FROM files WHERE id = $1', [fileId]);
  if (!f || !/^image\/(jpeg|png|webp)$/.test(f.mime_type)) return null;
  try {
    const buf = await fs.readFile(path.resolve(config.uploadDir, f.storage_key));
    return `data:${f.mime_type};base64,${buf.toString('base64')}`;
  } catch { return null; }
}

/** Simple to-scale location plot: shop/pickup, delivered point, address. No map tiles needed. */
function locationPlot(s) {
  const d = s.delivery || {};
  const pts = [
    { k: 'A', label: 'Shop', lat: s.merchant.latitude, lng: s.merchant.longitude, color: '#111827' },
    { k: 'P', label: 'Pickup', lat: d.pickup_latitude, lng: d.pickup_longitude, color: '#F26A1B' },
    { k: 'C', label: 'Address', lat: s.customer.latitude, lng: s.customer.longitude, color: '#2F6FDE' },
    { k: 'B', label: 'Delivered', lat: d.delivered_latitude, lng: d.delivered_longitude, color: '#047857' },
  ].filter((p) => p.lat != null && p.lng != null).map((p) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng) }));
  if (!pts.length) return '<div class="noimg" style="height:150px">No GPS recorded</div>';
  const lats = pts.map((p) => p.lat); const lngs = pts.map((p) => p.lng);
  const midLat = (Math.max(...lats) + Math.min(...lats)) / 2;
  const kx = Math.cos((midLat * Math.PI) / 180);
  const xs = pts.map((p) => p.lng * kx); const span = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...lats) - Math.min(...lats), 0.002);
  const W = 240; const H = 150; const pad = 22;
  const sc = Math.min((W - 2 * pad) / span, (H - 2 * pad) / span);
  const cx = (Math.max(...xs) + Math.min(...xs)) / 2; const cy = midLat;
  const pos = (p) => [W / 2 + (p.lng * kx - cx) * sc, H / 2 - (p.lat - cy) * sc];
  const metres = (W / sc) * 111320;                      // degrees shown across the plot → metres
  const line = ['A', 'B'].map((k) => pts.find((p) => p.k === k)).filter(Boolean);
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" height="150" role="img" aria-label="Location plot" style="background:#EEF0F4;border-radius:4px">
${line.length === 2 ? `<line x1="${pos(line[0])[0]}" y1="${pos(line[0])[1]}" x2="${pos(line[1])[0]}" y2="${pos(line[1])[1]}" stroke="#F26A1B" stroke-width="2" stroke-dasharray="5 4"/>` : ''}
${(() => {                                   // points closer than 10 px share one marker, e.g. "A·P"
    const groups = [];
    for (const p of pts) {
      const [x, y] = pos(p);
      const g = groups.find((q) => Math.hypot(q.x - x, q.y - y) < 10);
      if (g) g.keys.push(p.k); else groups.push({ x, y, keys: [p.k], color: p.color });
    }
    return groups.map((g) => { const label = g.keys.join('·'); const w = 8 + label.length * 5;
      return `<rect x="${g.x - w / 2}" y="${g.y - 7}" width="${w}" height="14" rx="7" fill="${g.color}" stroke="#fff" stroke-width="2"/><text x="${g.x}" y="${g.y + 3}" font-size="8" font-weight="700" fill="#fff" text-anchor="middle">${label}</text>`; }).join('');
  })()}
<text x="${W - 6}" y="${H - 6}" font-size="8" text-anchor="end" fill="#374151">area ≈ ${Math.round(metres)} m wide · not a street map</text>
</svg>`;
}

/** The one-page A4 report, built only from the frozen snapshot. */
export async function reportHtml(db, config, report) {
  const s = report.snapshot;
  const tz = s.transaction.timezone || 'Asia/Yangon';          // times in the shop's own time zone
  const at = (x) => when(x, tz);
  const t = s.transaction; const m = s.merchant; const c = s.customer; const d = s.delivery;
  const cur = t.currency;
  const qr = await QRCode.toString(verifyLink(config, report.verify_code), { type: 'svg', margin: 0, errorCorrectionLevel: 'M' });
  const pics = [
    ['Shop owner', m.photos.owner_selfie], ['Owner ID card', m.photos.owner_id_card], ['Business licence', m.photos.license], ['Company registration', m.photos.registration],
    ['Delivery person', d?.photos.rider_selfie], ['Rider ID card', d?.photos.rider_id_card], ['Proof of delivery', d?.photos.proof_of_delivery], ['Cash received', d?.photos.cash],
  ];
  const imgs = await Promise.all(pics.map(([, fid]) => picture(db, config, fid)));
  const itemImgs = await Promise.all(s.items.map((i) => picture(db, config, i.photo)));
  const row = (k, v) => `<span class="k">${esc(k)}</span><span>${v}</span>`;
  const status = [
    `Order ${esc(t.status)}`,
    d ? `delivery ${esc(d.status)}${d.delivered_at ? ` ${at(d.delivered_at)}` : ''}` : 'no delivery',
    d?.cod_collected != null ? `cash ${money(d.cod_collected, cur)} collected` : null,
    d?.handback?.confirmed_at ? `handed back ${at(d.handback.confirmed_at)}` : null,
    `${s.related.returns} returns · ${s.related.service_requests} service requests · ${s.related.chat_reports} chat reports`,
  ].filter(Boolean).join(' · ');
  // Chats about this transaction: summary on page 1, the full record in Annex A on the following pages.
  const chats = s.chats || [];
  const KIND = { merchant_customer: 'Shop ↔ customer', customer_delivery: 'Customer ↔ delivery person', delivery_merchant: 'Delivery person ↔ shop' };
  const ROLE = { merchant: 'shop', customer: 'customer', delivery: 'delivery', system: 'app' };
  const people = (th) => [...new Set(th.messages.filter((x) => x.sender_type !== 'system').map((x) => `${x.sender} (${ROLE[x.sender_type]})`))].join(', ') || '—';
  const chatPhotos = new Map();
  for (const th of chats) for (const x of th.messages) if (x.file_id && chatPhotos.size < 60) chatPhotos.set(x.file_id, await picture(db, config, x.file_id));
  const msgText = (x) => {
    if (x.kind === 'photo') return `${chatPhotos.get(x.file_id) ? `<img src="${chatPhotos.get(x.file_id)}" alt="Photo in chat" style="width:24mm;height:18mm;object-fit:cover;border-radius:2px;display:block;margin:1px 0">` : '[photo]'} ${esc(x.body || '')}`;
    if (x.kind === 'location') return `📍 Location shared · ${esc(x.latitude)}, ${esc(x.longitude)}${x.body ? ` · ${esc(x.body)}` : ''}`;
    if (x.kind === 'event' || x.kind === 'system') return `<i class="k">${esc(x.body)}</i>`;
    return esc(x.body);
  };
  const totalMsgs = chats.reduce((a, th) => a + th.messages.length, 0);
  const chatSummary = `<section class="box"><h2>7 · Chats about this transaction</h2>${chats.length
    ? `<table><thead><tr><th>Conversation</th><th>People</th><th class="r">Messages</th><th>From – to</th><th class="r">Reported</th></tr></thead><tbody>${chats.map((th) => `<tr><td><b>${esc(KIND[th.kind])}</b></td><td>${esc(people(th))}</td><td class="r">${th.messages.length}</td><td class="k" style="white-space:nowrap">${th.messages.length ? `${at(th.messages[0].at)} – ${at(th.messages[th.messages.length - 1].at).slice(-5)}` : '—'}</td><td class="r">${th.reports ? `<b style="color:#B91C1C">⚑ ${th.reports}</b>` : '—'}</td></tr>`).join('')}</tbody></table><div class="k" style="margin-top:1px">Full record of all ${totalMsgs} messages: Annex A (next page${chats.length && totalMsgs > 40 ? 's' : ''}).</div>`
    : '<span class="k">No chat messages about this transaction.</span>'}</section>`;
  const annex = chats.length ? `<div class="annex">
<div style="display:flex;justify-content:space-between;align-items:baseline;border-bottom:2px solid #111827;padding-bottom:1.5mm;margin-bottom:2mm"><b style="font-size:13px">Annex A · Chat record</b><span class="k">${esc(report.report_no)} · ${esc(t.txn_no)} · ${esc(report.authority_name)} · case ${esc(report.case_reference)}</span></div>
<p class="k" style="margin:0 0 2mm">Every message in every chat linked to this transaction, oldest first, exactly as stored. Messages cannot be edited after sending. ⚑ = reported by a user. Grey italic lines were written by the app automatically.</p>
${chats.map((th) => `<section style="margin-bottom:3mm"><h2 style="margin-bottom:1mm">${esc(KIND[th.kind])} · ${th.messages.length} message${th.messages.length === 1 ? '' : 's'}${th.reports ? ` · <span style="color:#B91C1C">⚑ reported ${th.reports}×</span>` : ''}</h2>
<div class="k" style="margin-bottom:1mm">People: ${esc(people(th))}</div>
<table class="chat"><thead><tr><th style="width:24mm">Time</th><th style="width:36mm">From</th><th>Message</th><th style="width:5mm"></th></tr></thead><tbody>
${th.messages.map((x) => `<tr${x.reported ? ' style="background:#FEF2F2"' : ''}><td class="k" style="white-space:nowrap">${at(x.at)}</td><td>${esc(x.sender)} <span class="k">(${ROLE[x.sender_type]})</span></td><td>${msgText(x)}</td><td>${x.reported ? '<b style="color:#B91C1C">⚑</b>' : ''}</td></tr>`).join('')}
</tbody></table></section>`).join('')}
<footer style="margin-top:3mm"><span>CONFIDENTIAL · Annex A to ${esc(report.report_no)} · for ${esc(report.authority_name)} case ${esc(report.case_reference)} only.</span><span>End of chat record · ${totalMsgs} messages</span></footer>
</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(config.appName || "Zak")} · ${esc(report.report_no)} · ${esc(t.txn_no)}</title>
<style>
@page { size: A4; margin: 0 }
* { box-sizing: border-box }
body { margin: 0; font-family: Inter, Arial, sans-serif; color: #111827; font-size: 9.5px; line-height: 1.3 }
.page { width: 210mm; min-height: 297mm; padding: 8mm 9mm 7mm; display: flex; flex-direction: column; gap: 2.2mm }
h1 { margin: 0; font-size: 20px } h2 { margin: 0 0 2px; font-size: 9.5px; text-transform: uppercase; letter-spacing: .06em; color: #C2410C }
.box { border: 1px solid #D4D7DE; border-radius: 5px; padding: 2mm 2.6mm } .k { color: #5B6270 }
.grid { display: grid; grid-template-columns: 26mm 1fr; gap: 0 2mm } .two { display: grid; grid-template-columns: 1fr 1fr; gap: 2.2mm }
table { width: 100%; border-collapse: collapse } th { text-align: left; color: #5B6270; font-weight: 600; border-bottom: 1px solid #D4D7DE; padding: 1px 3px } td { padding: 1px 3px; border-bottom: 1px solid #EEF0F4; vertical-align: top }
.r { text-align: right } .pics { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1.6mm }
.pics img, .noimg { width: 100%; height: 15mm; object-fit: cover; border-radius: 3px; background: #EEF0F4; display: flex; align-items: center; justify-content: center; color: #9AA1AE; font-size: 8px }
.cap { font-size: 7.5px; color: #374151 } .sig { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6mm } .sig div { border-top: 1px solid #111827; padding-top: 1mm }
footer { border-top: 1px solid #D4D7DE; padding-top: 1mm; font-size: 7px; color: #5B6270; display: flex; justify-content: space-between; gap: 4mm }
.annex { width: 210mm; padding: 8mm 9mm; break-before: page; page-break-before: always }
.chat td { font-size: 9px } .chat tr { break-inside: avoid }
${report.revoked_at ? '.page::before { content: "REVOKED"; position: fixed; top: 40%; left: 20%; font-size: 90px; color: rgba(185,28,28,.18); transform: rotate(-25deg) }' : ''}
</style></head><body><div class="page">
<header style="display:flex;gap:4mm;align-items:flex-start;border-bottom:2px solid #111827;padding-bottom:2mm">
${markSvg(38, 8)}
<div style="flex:1"><div style="font-size:8.5px;font-weight:700;letter-spacing:.08em;color:#C2410C">${esc((config.appName || "Zak").toUpperCase())} · TRANSACTION REPORT · FOR AUTHORISED REVIEW</div><h1>${esc(m.name)} → ${esc(c.name)}</h1><div>${status}</div></div>
<div class="grid" style="grid-template-columns:auto auto;gap:0 3mm">${row('Transaction no.', `<b>${esc(t.txn_no)}</b>`)}${row('Order no.', `#${esc(t.order_id)}`)}${row('Delivery no.', d ? `D-${esc(d.delivery_id)}` : '—')}${row('Report no.', `<b>${esc(report.report_no)}</b>`)}${row('Printed', at(report.created_at))}${row('Requested by', `${esc(report.authority_name)} · ${esc(report.case_reference)}`)}</div>
<div style="width:20mm;text-align:center"><div style="width:20mm;height:20mm">${qr.replace('<svg ', '<svg width="100%" height="100%" ')}</div><div style="font-size:6.5px;color:#5B6270">Scan to check this report is genuine</div></div>
</header>
<div class="two">
<section class="box"><h2>1 · Merchant</h2><div class="grid">${row('Shop', `<b>${esc(m.name)}</b> (@${esc(m.handle)})`)}${row('Owner', `${esc(m.owner_name)} · ID ${last4(m.owner_id_last4)}`)}${row('Business licence', `<b>${esc(m.license_number || '—')}</b>${m.license_expiry ? ` · exp. ${esc(m.license_expiry)}` : ''}`)}${row('Company reg. no.', `<b>${esc(m.registration_number || '—')}</b>`)}${row('Verified', `${esc(m.verification_status)}${m.verified_at ? ` · ${at(m.verified_at)}` : ''}`)}${row('Address', `${esc(m.address || '—')}${m.latitude != null ? ` · GPS ${m.latitude}, ${m.longitude}` : ''}`)}${row('Phone', esc(m.owner_phone))}</div></section>
<section class="box"><h2>2 · Customer &amp; delivery address</h2><div class="grid">${row('Name', `<b>${esc(c.name)}</b>${c.business_name ? ` · ${esc(c.business_name)}` : ''}`)}${row('Phone', esc(c.phone || '—'))}${row('Telegram', `ID ${esc(c.telegram_user_id)}${c.telegram_username ? ` · @${esc(c.telegram_username)}` : ''}`)}${row('Account', `${esc(c.account_type)} · since ${at(c.customer_since).slice(0, 11)}`)}${row(c.table ? 'Table' : 'Deliver to', `<b>${esc(c.table || c.address || '—')}</b>`)}${row('GPS', c.latitude != null ? `${c.latitude}, ${c.longitude}` : '—')}${row('Note', t.customer_note ? `“${esc(t.customer_note)}”` : '—')}</div></section>
</div>
<section class="box"><h2>3 · Products &amp; payment</h2>
<table><thead><tr><th style="width:9mm"></th><th>Product</th><th>SKU / barcode</th><th>Warranty</th><th class="r">Qty</th><th class="r">Unit price</th><th class="r">Amount</th></tr></thead><tbody>
${s.items.map((i, n) => `<tr><td>${itemImgs[n] ? `<img src="${itemImgs[n]}" alt="" style="width:7mm;height:7mm;object-fit:cover;border-radius:2px">` : ''}</td><td><b>${esc(i.name)}</b>${i.price_kind !== 'retail' ? ` · ${esc(i.price_kind)}` : ''}</td><td>${esc(i.sku)}${i.barcode ? ` · ${esc(i.barcode)}` : ''}</td><td>${i.warranty_days ? `${i.warranty_days} days` : 'None'}</td><td class="r">${i.quantity}</td><td class="r">${money(i.unit_price, cur)}</td><td class="r">${money(i.amount, cur)}</td></tr>`).join('')}
</tbody></table>
<div style="display:flex;justify-content:space-between;gap:4mm;margin-top:1mm"><div class="grid">${row('Type', `${esc(t.order_type)}${t.is_wholesale ? ' · wholesale' : ''}`)}${row('Payment', `<b>${esc(t.payment_method)}</b>`)}${row('Placed', at(t.placed_at))}</div>
<div class="grid" style="grid-template-columns:auto auto;min-width:55mm">${row('Items', `<span class="r">${money(t.subtotal, cur)}</span>`)}${row('Delivery fee', money(t.delivery_fee, cur))}${row('Total', `<b style="font-size:11px">${money(t.total, cur)}</b>`)}${d ? row('Cash collected', money(d.cod_collected, cur)) : ''}</div></div></section>
<div class="two" style="grid-template-columns:.8fr 1.2fr">
<section class="box"><h2>4 · Delivery person</h2>${d ? `<div class="grid">${row('Name', `<b>${esc(d.rider_name || '—')}</b>`)}${row('ID card', last4(d.rider_id_last4))}${row('Company', esc(d.company || '—'))}${row('Phone', esc(d.rider_phone || '—'))}${row('Picked up', `${at(d.picked_up_at)}${d.pickup_latitude != null ? ` · GPS ${d.pickup_latitude}, ${d.pickup_longitude}` : ''}`)}${row('Delivered', `${at(d.delivered_at)}${d.delivered_m_from_address != null ? ` · ${d.delivered_m_from_address} m from address` : ''}`)}${row('Hand-back', d.handback ? `${money(d.handback.cash_received, cur)} · ${esc(d.handback.status)} ${at(d.handback.confirmed_at)} · ${esc(d.handback.confirmed_by || '')}` : '—')}</div>` : 'No delivery (dine-in / takeaway / not sent)'}</section>
<section class="box"><h2>5 · Timeline · beginning to end</h2><table><tbody>${s.timeline.slice(0, 12).map((e) => `<tr><td style="white-space:nowrap" class="k">${at(e.at)}</td><td>${esc(String(e.what).replace(/_/g, ' '))}</td><td class="k">${esc(e.who)}</td></tr>`).join('') || '<tr><td>No events recorded</td></tr>'}</tbody></table>${s.timeline.length > 12 ? `<div class="k">+ ${s.timeline.length - 12} more events in the system</div>` : ''}</section>
</div>
<section class="box"><h2>6 · Pictures: people, documents, evidence &amp; locations</h2>
<div style="display:flex;gap:2.5mm"><div class="pics" style="flex:1">${pics.map(([cap], n) => `<div>${imgs[n] ? `<img src="${imgs[n]}" alt="${esc(cap)}">` : '<div class="noimg">no picture</div>'}<div class="cap"><b>${esc(cap)}</b></div></div>`).join('')}</div>
<div style="width:62mm">${locationPlot(s)}<div class="cap">A shop · P pickup · C address · B delivered</div></div></div></section>
${chatSummary}
<div style="flex:1"></div>
<section class="sig"><div><b>Prepared by</b> · ${esc(report.prepared_by)}<br><span class="k">signature / date</span></div><div><b>Checked by</b> · authorised officer<br><span class="k">name / rank / signature / date</span></div><div><b>Received by</b> · ${esc(report.authority_name)}<br><span class="k">official stamp</span></div></section>
<footer><span>CONFIDENTIAL · personal data, for ${esc(report.authority_name)} case ${esc(report.case_reference)} only. Built from records that cannot be edited. ID numbers show the last 4 digits only.</span><span style="white-space:nowrap">Fingerprint SHA-256 ${esc(report.fingerprint_sha256.slice(0, 8))}…${esc(report.fingerprint_sha256.slice(-8))} · ${chats.length ? 'Page 1 · chat record in Annex A' : 'Page 1 of 1'}</span></footer>
</div>${annex}</body></html>`;
}

export function adminReportsRouter({ pool, config }) {
  const r = Router();
  r.use(adminAuth(config));
  const adminActor = (name) => ({ type: 'admin', accountId: null, name: `${name} (admin)` });

  // Make a report: freeze the data now, fingerprint it, give it a number and a check code.
  r.post('/', ah(async (req, res) => {
    const b = req.body || {};
    const authority = str(b, 'authority_name', { required: true, min: 2, max: 200 });
    const caseRef = str(b, 'case_reference', { required: true, max: 100 });
    const note = str(b, 'request_note', { max: 1000 });
    const preparedBy = str(b, 'prepared_by', { required: true, min: 2, max: 120 });
    const report = await withTx(pool, async (c) => {
      const o = await findOrder(c, b);
      const { rows: [{ n }] } = await c.query(`SELECT nextval('authority_report_seq') AS n`);
      const reportNo = `RPT-${new Date().getUTCFullYear()}-${String(n).padStart(4, '0')}`;
      const { rows: [rep] } = await c.query(
        `INSERT INTO authority_reports (report_no, order_id, txn_no, authority_name, case_reference, request_note, prepared_by,
                                        snapshot, fingerprint_sha256, verify_code)
         SELECT $1, $2, $3, $4, $5, $6, $7, s, encode(sha256(convert_to(s::text, 'UTF8')), 'hex'), $8
           FROM transaction_snapshot($2) s RETURNING *`,
        [reportNo, o.id, o.txn_no, authority, caseRef, note, preparedBy, randomToken(18)]);
      await logActivity(c, req, { merchantId: o.merchant_id, actor: adminActor(preparedBy), category: 'reports', action: 'report.printed',
        entityType: 'order', entityId: o.id, summary: `Transaction report ${reportNo} made for ${authority} (case ${caseRef})` });
      return rep;
    });
    res.status(201).json({ report: { ...report, verify_url: verifyLink(config, report.verify_code) } });
  }));

  r.get('/', ah(async (req, res) => {
    const txn = str(req.query, 'txn_no', { max: 40, upper: true });
    const { rows } = await pool.query(
      `SELECT id, report_no, order_id, txn_no, authority_name, case_reference, prepared_by, fingerprint_sha256, created_at, revoked_at, revoke_reason
         FROM authority_reports WHERE $1::text IS NULL OR txn_no = $1 ORDER BY id DESC LIMIT 200`, [txn]);
    res.json({ reports: rows });
  }));

  const load = async (db, no) => {
    if (!REPORT_NO.test(no)) throw notFound('Report not found');
    const { rows: [rep] } = await db.query('SELECT * FROM authority_reports WHERE report_no = $1', [no]);
    if (!rep) throw notFound('Report not found');
    return rep;
  };

  r.get('/:no', ah(async (req, res) => {
    const rep = await load(pool, req.params.no);
    res.json({ report: { ...rep, verify_url: verifyLink(config, rep.verify_code) } });
  }));

  // The printable page (A4). Open it and print, or "Save as PDF".
  r.get('/:no/print', ah(async (req, res) => {
    const rep = await load(pool, req.params.no);
    res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:" });
    res.send(await reportHtml(pool, config, rep));
  }));

  r.post('/:no/revoke', ah(async (req, res) => {
    const reason = str(req.body || {}, 'reason', { required: true, max: 500 });
    const preparedBy = str(req.body || {}, 'admin_name', { required: true, min: 2, max: 120 });
    const rep = await withTx(pool, async (c) => {
      const r0 = await load(c, req.params.no);
      if (r0.revoked_at) throw conflict('This report is already revoked');
      const { rows: [u] } = await c.query('UPDATE authority_reports SET revoked_at = now(), revoke_reason = $2 WHERE id = $1 RETURNING *', [r0.id, reason]);
      const { rows: [o] } = await c.query('SELECT merchant_id FROM orders WHERE id = $1', [r0.order_id]);
      await logActivity(c, req, { merchantId: o.merchant_id, actor: adminActor(preparedBy), category: 'reports', action: 'report.revoked',
        entityType: 'order', entityId: r0.order_id, summary: `Transaction report ${r0.report_no} revoked: ${reason}` });
      return u;
    });
    res.json({ report: publicReport(rep) });
  }));

  return r;
}

/** What the QR on the paper opens. Says only whether the paper is genuine — no personal data. */
export function publicReportsRouter({ pool }) {
  const r = Router();
  r.get('/verify/:code', ah(async (req, res) => {
    const code = String(req.params.code || '');
    if (!CODE_RE.test(code)) throw notFound('Unknown report');
    const { rows: [rep] } = await pool.query(
      `SELECT r.report_no, r.txn_no, r.created_at, r.revoked_at, r.revoke_reason, r.fingerprint_sha256,
              encode(sha256(convert_to(r.snapshot::text, 'UTF8')), 'hex') = r.fingerprint_sha256 AS intact,
              m.name AS shop_name
         FROM authority_reports r JOIN orders o ON o.id = r.order_id JOIN merchants m ON m.id = o.merchant_id
        WHERE r.verify_code = $1`, [code]);
    if (!rep) throw notFound('Unknown report — this paper was not issued by Zak');
    res.json({ genuine: rep.intact && !rep.revoked_at, status: rep.revoked_at ? 'revoked' : (rep.intact ? 'valid' : 'altered'),
      report_no: rep.report_no, txn_no: rep.txn_no, shop: rep.shop_name, printed_at: rep.created_at,
      fingerprint_sha256: rep.fingerprint_sha256, revoked_at: rep.revoked_at, revoke_reason: rep.revoke_reason });
  }));
  return r;
}
