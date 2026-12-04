// Cereri de ofertă pe un singur echipament: schiță → trimitere → oferte → alegere → dosar.
const crypto = require('crypto');
const db = require('./db');
const mail = require('./mail');
const { CATS } = require('./ai');
const pdf = require('./pdf');
const rateLimit = require('express-rate-limit');
const offerLimiter = rateLimit({ windowMs: 15 * 60e3, limit: 20, standardHeaders: true, legacyHeaders: false });

const VAT_RATES = [0, 5, 9, 11, 19, 21];
const COUNTIES = ['Alba', 'Arad', 'Argeș', 'Bacău', 'Bihor', 'Bistrița-Năsăud', 'Botoșani', 'Brașov', 'Brăila', 'București', 'Buzău', 'Caraș-Severin', 'Călărași', 'Cluj', 'Constanța', 'Covasna', 'Dâmbovița', 'Dolj', 'Galați', 'Giurgiu', 'Gorj', 'Harghita', 'Hunedoara', 'Ialomița', 'Iași', 'Ilfov', 'Maramureș', 'Mehedinți', 'Mureș', 'Neamț', 'Olt', 'Prahova', 'Satu Mare', 'Sălaj', 'Sibiu', 'Suceava', 'Teleorman', 'Timiș', 'Tulcea', 'Vaslui', 'Vâlcea', 'Vrancea'];

const str = (v, n = 190) => String(v == null ? '' : v).trim().slice(0, n);
const numOrNull = v => { if (v === '' || v == null) return null; const n = Number(String(v).replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const intOrNull = v => { const n = numOrNull(v); return n == null ? null : Math.max(0, Math.round(n)); };
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(e || ''));

// Specificațiile cerute: [eticheta, valoare minimă (număr) sau text sau null, unitate]
function cleanSpecs(arr) {
  return (Array.isArray(arr) ? arr : []).filter(a => Array.isArray(a) && str(a[0])).slice(0, 15).map(([k, v, u]) => {
    const n = numOrNull(v);
    return [str(k, 80), n != null ? n : (v == null || v === '' ? null : str(v, 80)), str(u, 20)];
  });
}
// Valorile din ofertă: [eticheta, valoarea declarată de furnizor]
const cleanOfferSpecs = arr => (Array.isArray(arr) ? arr : []).filter(a => Array.isArray(a) && str(a[0])).slice(0, 20).map(([k, v]) => [str(k, 80), str(v, 120)]);

function decodePdf(b64, max = 15e6) {
  if (!b64) return null;
  const buf = Buffer.from(String(b64), 'base64');
  if (buf.length > max) throw Object.assign(new Error('Fișierul e prea mare (maximum 15 MB).'), { status: 413 });
  if (buf.slice(0, 4).toString() !== '%PDF') throw Object.assign(new Error('Încarcă documentul ca PDF.'), { status: 400 });
  return buf;
}

const fmtDate = d => (d ? new Date(String(d).replace(' ', 'T')).toLocaleDateString('ro-RO') : '');
const specTxt = s => (typeof s[1] === 'number' ? `${s[0]} ≥ ${s[1]}${s[2] ? ' ' + s[2] : ''}` : s[1] ? `${s[0]}: ${s[1]}` : String(s[0]));

module.exports = function register(app, { wrap, bad, needUser, prices, PUBLIC_URL }) {
  const needFurnizor = (req, _res, next) => (req.user && req.user.role === 'furnizor' ? next() : next(bad(401, 'Intră în contul de furnizor ca să răspunzi.')));

  async function supplierOf(userId) { return db.one('SELECT * FROM suppliers WHERE user_id = ?', [userId]); }
  async function loadRfq(id) { return db.one('SELECT r.*, (r.deadline IS NOT NULL AND r.deadline < CURDATE()) AS expired FROM rfqs r WHERE r.id = ?', [id]); }
  async function ownRfq(req) {
    const r = await loadRfq(Number(req.params.id));
    if (!r || (r.user_id !== req.user.id && req.user.role !== 'admin')) throw bad(404, 'Cererea nu există.');
    return r;
  }
  async function covered(userId, rfqId) {
    const o = await db.one("SELECT no FROM orders WHERE user_id = ? AND status = 'plătită' AND (pkg_key = 'proiect' OR lot = ?) LIMIT 1", [userId, 'R' + rfqId]);
    return !!o;
  }
  const mapOffer = o => ({ id: o.id, supplier_id: o.supplier_id, supplier_name: o.supplier_name, source: o.source, brand: o.brand, model: o.model, specs: db.json(o.specs) || [], price: Number(o.price), vat_rate: Number(o.vat_rate), transport: Number(o.transport), install: Number(o.install), install_included: !!o.install_included, delivery_days: o.delivery_days, warranty_months: o.warranty_months, validity_days: o.validity_days, note: o.note, file_name: o.file_name, created_at: o.created_at });

  async function detail(r, viewer) {
    const sends = await db.all('SELECT x.token, x.sent_at, x.opened_at, x.offer_id, x.supplier_id, s.name, s.email, s.invited_by FROM rfq_sends x JOIN suppliers s ON s.id = x.supplier_id WHERE x.rfq_id = ? ORDER BY x.sent_at', [r.id]);
    const offers = await db.all('SELECT * FROM offers WHERE rfq_id = ? ORDER BY price + transport + install', [r.id]);
    return {
      id: r.id, name: r.title, cat: r.cat, qty: r.qty, county: r.county, city: r.city, delivery: r.delivery, budget: r.budget == null ? null : Number(r.budget),
      specs: db.json(r.specs) || [], note: r.note || '', visible: !!r.visible, status: r.status, deadline: r.deadline, expired: !!r.expired, sent_at: r.sent_at, created_at: r.created_at,
      covered: viewer.role === 'admin' ? true : await covered(r.user_id, r.id),
      sends: sends.map(x => ({ supplier: x.name, email: x.email, external: !!x.invited_by, sent_at: x.sent_at, opened_at: x.opened_at, answered: !!x.offer_id })),
      offers: offers.map(o => ({ ...mapOffer(o), invited: sends.some(x => x.supplier_id === o.supplier_id) })), chosen_offer: r.chosen_offer,
      pv: r.pv_at ? { name: r.pv_name, at: r.pv_at } : null, contract: r.contract_at ? { name: r.contract_name, at: r.contract_at } : null,
    };
  }

  function readRequestBody(b) {
    const name = str(b.name, 255);
    if (name.length < 3) throw bad(400, 'Scrie ce echipament cauți.');
    const qty = intOrNull(b.qty) || 1;
    if (qty > 10000) throw bad(400, 'Verifică cantitatea.');
    return {
      title: name, cat: CATS.includes(b.cat) ? b.cat : 'Altele', qty,
      county: COUNTIES.includes(b.county) ? b.county : '', city: str(b.city, 80), delivery: str(b.delivery, 60),
      budget: numOrNull(b.budget), specs: JSON.stringify(cleanSpecs(b.specs)), note: str(b.note, 2000), visible: b.visible === false ? 0 : 1,
    };
  }

  /* ---------- beneficiar ---------- */
  app.get('/api/requests', needUser, wrap(async (req, res) => {
    const rows = await db.all(`SELECT r.id, r.title, r.cat, r.qty, r.county, r.status, r.deadline, r.budget, r.chosen_offer, r.pv_at, r.created_at, (r.deadline < CURDATE()) AS expired,
        (SELECT COUNT(*) FROM rfq_sends x WHERE x.rfq_id = r.id) AS sends, (SELECT COUNT(*) FROM offers o WHERE o.rfq_id = r.id) AS offers
      FROM rfqs r WHERE r.user_id = ? AND r.status IN ('draft','sent') ORDER BY r.created_at DESC`, [req.user.id]);
    res.json({ requests: rows.map(r => ({ ...r, budget: r.budget == null ? null : Number(r.budget), expired: !!r.expired })) });
  }));

  app.post('/api/requests', needUser, wrap(async (req, res) => {
    if (req.user.role === 'furnizor') throw bad(403, 'Cererile de ofertă se fac din contul de beneficiar.');
    const f = readRequestBody(req.body || {});
    const r = await db.run(`INSERT INTO rfqs (user_id, title, items, status, cat, qty, county, city, delivery, budget, specs, note, visible, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NOW())`, [req.user.id, f.title, '[]', 'draft', f.cat, f.qty, f.county, f.city, f.delivery, f.budget, f.specs, f.note, f.visible]);
    res.json({ request: await detail(await loadRfq(r.insertId), req.user) });
  }));

  app.get('/api/requests/:id', needUser, wrap(async (req, res) => res.json({ request: await detail(await ownRfq(req), req.user) })));

  app.put('/api/requests/:id', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    if (r.status !== 'draft') throw bad(409, 'Cererea a fost trimisă. Nu mai poți schimba specificațiile.');
    const f = readRequestBody(req.body || {});
    await db.run('UPDATE rfqs SET title=?, cat=?, qty=?, county=?, city=?, delivery=?, budget=?, specs=?, note=?, visible=?, updated_at=NOW() WHERE id=?',
      [f.title, f.cat, f.qty, f.county, f.city, f.delivery, f.budget, f.specs, f.note, f.visible, r.id]);
    res.json({ request: await detail(await loadRfq(r.id), req.user) });
  }));

  app.delete('/api/requests/:id', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    if (r.status !== 'draft') throw bad(409, 'Doar schițele se pot șterge.');
    await db.run('DELETE FROM rfqs WHERE id = ?', [r.id]);
    res.json({ ok: true });
  }));

  app.get('/api/suppliers/suggest', wrap(async (req, res) => {
    const cat = String(req.query.cat || ''); const county = String(req.query.county || '');
    const rows = await db.all(`SELECT s.id, s.name, s.county, s.cats, s.status,
        (SELECT COUNT(*) FROM rfq_sends x WHERE x.supplier_id = s.id) AS rfq,
        (SELECT COUNT(*) FROM rfq_sends x WHERE x.supplier_id = s.id AND x.offer_id IS NOT NULL) AS answered
      FROM suppliers s WHERE s.status <> 'inactiv' AND s.invited_by IS NULL`);
    const out = rows.map(s => ({ ...s, cats: db.json(s.cats) || [] })).filter(s => !cat || s.cats.includes(cat))
      .map(s => ({ id: s.id, name: s.name, county: s.county, sameCounty: !!county && s.county === county, resp: s.rfq ? Math.round(100 * s.answered / s.rfq) : null }))
      .sort((a, b) => (b.sameCounty - a.sameCounty) || ((b.resp ?? -1) - (a.resp ?? -1)) || a.name.localeCompare(b.name));
    res.json({ suppliers: out.slice(0, 20) });
  }));

  app.post('/api/requests/:id/send', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    if (req.user.role !== 'admin' && !(await covered(r.user_id, r.id))) throw bad(402, 'Alege și plătește pachetul ca să trimiți cererea.');
    const { supplierIds = [], emails = [], deadline } = req.body || {};
    const dl = new Date(String(deadline || '') + 'T23:59:00');
    const days = (dl - new Date()) / 864e5;
    if (r.status === 'draft' && (!(days > 1) || days > 31)) throw bad(400, 'Alege o dată-limită între 2 și 30 de zile de azi.');
    const badMail = emails.find(e => !emailOk(e));
    if (badMail) throw bad(400, `Adresa ${badMail} nu e validă.`);
    const ids = [...new Set(supplierIds.map(Number).filter(Boolean))].slice(0, 10);
    const sups = ids.length ? await db.all("SELECT * FROM suppliers WHERE id IN (?) AND status <> 'inactiv'", [ids]) : [];
    for (const e of [...new Set(emails.map(x => String(x).trim().toLowerCase()))].slice(0, 5)) {
      let s = await db.one('SELECT * FROM suppliers WHERE email = ?', [e]);
      if (!s) {
        const ins = await db.run('INSERT INTO suppliers (name, cui, email, cats, status, invited_by) VALUES (?,?,?,?,?,?)', [e.split('@')[1] || e, '', e, JSON.stringify([r.cat]), 'invitat', req.user.id]);
        s = await db.one('SELECT * FROM suppliers WHERE id = ?', [ins.insertId]);
      }
      if (!sups.find(x => x.id === s.id)) sups.push(s);
    }
    const already = new Set((await db.all('SELECT supplier_id FROM rfq_sends WHERE rfq_id = ?', [r.id])).map(x => x.supplier_id));
    const fresh = sups.filter(s => !already.has(s.id));
    if (!fresh.length) throw bad(400, r.status === 'draft' ? 'Alege cel puțin un furnizor sau adaugă un email.' : 'Furnizorii aleși au primit deja cererea.');
    if (r.status === 'draft') await db.run("UPDATE rfqs SET status='sent', sent_at=NOW(), deadline=?, updated_at=NOW() WHERE id=?", [String(deadline).slice(0, 10), r.id]);
    const fresh_r = await loadRfq(r.id);
    const firm = await db.one('SELECT * FROM firms WHERE user_id = ?', [r.user_id]);
    const specs = db.json(fresh_r.specs) || [];
    for (const s of fresh) {
      const token = crypto.randomBytes(16).toString('hex');
      await db.run('INSERT INTO rfq_sends (token, rfq_id, supplier_id) VALUES (?,?,?)', [token, r.id, s.id]);
      const link = `${PUBLIC_URL}/#oferta/${token}`;
      mail.send({
        to: s.email, replyTo: firm && firm.email ? firm.email : undefined,
        subject: `Cerere de ofertă: ${fresh_r.title} × ${fresh_r.qty} (${firm ? firm.name : 'beneficiar Start-Up Nation'})`,
        html: mail.layout('Cerere de ofertă', `<p>Bună ziua,</p><p><b>${mail.esc(firm ? firm.name : 'Un beneficiar')}</b>, beneficiar Start-Up Nation${fresh_r.county ? ` din județul ${mail.esc(fresh_r.county)}` : ''}, vă roagă să transmiteți o ofertă de preț pentru:</p>
<p><b>${mail.esc(fresh_r.title)}</b> × ${fresh_r.qty}${fresh_r.delivery ? `<br>Livrare dorită: ${mail.esc(fresh_r.delivery)}` : ''}</p>${specs.length ? `<p>Specificații minime:</p><ul>${specs.map(x => `<li>${mail.esc(specTxt(x))}</li>`).join('')}</ul>` : ''}
<p>Ofertele care nu îndeplinesc specificațiile minime nu vor fi luate în considerare. Termen de răspuns: <b>${fmtDate(fresh_r.deadline)}</b>.</p>
<p><a href="${link}" style="display:inline-block;background:#1e3a8a;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Răspunde cu o ofertă</a></p><p style="font-size:12px;color:#64748b">Nu ai nevoie de cont. Linkul e personal.</p>`),
      }).catch(e => console.error('[mail]', e.message));
    }
    res.json({ request: await detail(fresh_r, req.user), sent: fresh.length });
  }));

  async function insertOffer(r, { supplierId = null, supplierName, source, token = null }, b) {
    if (r.status !== 'sent') throw bad(409, 'Cererea nu e deschisă pentru oferte.');
    if (r.expired) throw bad(409, 'Termenul de răspuns s-a încheiat. Nu se mai pot trimite oferte.');
    const price = numOrNull(b.price);
    if (!(price > 0)) throw bad(400, 'Introdu prețul fără TVA.');
    const vat = Number(b.vat_rate);
    if (!VAT_RATES.includes(vat)) throw bad(400, 'Alege cota de TVA.');
    if (!str(b.model) && !str(b.brand)) throw bad(400, 'Scrie marca și modelul echipamentului oferit.');
    const file = decodePdf(b.fileBase64);
    if (supplierId) {
      const prev = await db.one('SELECT id FROM offers WHERE rfq_id = ? AND supplier_id = ?', [r.id, supplierId]);
      if (prev) { if (r.chosen_offer === prev.id) throw bad(409, 'Oferta ta a fost deja aleasă.'); await db.run('DELETE FROM offers WHERE id = ?', [prev.id]); }
    }
    const ins = await db.run(`INSERT INTO offers (rfq_id, supplier_id, supplier_name, source, brand, model, specs, price, vat_rate, transport, install, install_included, delivery_days, warranty_months, validity_days, note, file, file_name)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [r.id, supplierId, str(supplierName), source, str(b.brand, 120), str(b.model, 160), JSON.stringify(cleanOfferSpecs(b.specs)), price, vat, numOrNull(b.transport) || 0, numOrNull(b.install) || 0, b.install_included ? 1 : 0,
      intOrNull(b.delivery_days), intOrNull(b.warranty_months), intOrNull(b.validity_days), str(b.note, 4000), file, file ? str(b.fileName || 'oferta.pdf') : null]);
    if (token) await db.run('UPDATE rfq_sends SET offer_id = ?, answered_at = NOW(), price = ? WHERE token = ?', [ins.insertId, price, token]);
    else if (supplierId) await db.run('UPDATE rfq_sends SET offer_id = ?, answered_at = NOW(), price = ? WHERE rfq_id = ? AND supplier_id = ?', [ins.insertId, price, r.id, supplierId]);
    if (source !== 'email') {
      const ben = await db.one('SELECT f.email FROM firms f WHERE f.user_id = ?', [r.user_id]);
      if (ben && ben.email) mail.send({ to: ben.email, subject: `Ofertă nouă pentru ${r.title}: ${supplierName}`, html: mail.layout('Ai primit o ofertă', `<p><b>${mail.esc(supplierName)}</b> a răspuns la cererea pentru <b>${mail.esc(r.title)}</b>: ${price.toLocaleString('ro-RO')} lei fără TVA.</p><p>Compară ofertele în <a href="${PUBLIC_URL}/#cerere/${r.id}">FondMarket</a>.</p>`) }).catch(e => console.error('[mail]', e.message));
    }
    return ins.insertId;
  }

  app.post('/api/requests/:id/offers', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    const name = str(req.body && req.body.supplier_name);
    if (name.length < 2) throw bad(400, 'Scrie numele furnizorului.');
    await insertOffer({ ...r, expired: 0 }, { supplierName: name, source: 'email' }, req.body || {});
    res.json({ request: await detail(await loadRfq(r.id), req.user) });
  }));

  app.post('/api/requests/:id/choose', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    const o = await db.one('SELECT id FROM offers WHERE id = ? AND rfq_id = ?', [Number(req.body && req.body.offerId), r.id]);
    if (!o) throw bad(404, 'Oferta nu există.');
    await db.run('UPDATE rfqs SET chosen_offer = ?, pv_file = NULL, pv_name = NULL, pv_at = NULL, updated_at = NOW() WHERE id = ?', [o.id, r.id]);
    res.json({ request: await detail(await loadRfq(r.id), req.user) });
  }));

  for (const kind of ['pv', 'contract']) {
    app.post(`/api/requests/:id/${kind}`, needUser, wrap(async (req, res) => {
      const r = await ownRfq(req);
      if (!r.chosen_offer) throw bad(409, 'Alege întâi oferta câștigătoare.');
      const file = decodePdf(req.body && req.body.fileBase64);
      if (!file) throw bad(400, 'Încarcă documentul semnat, ca PDF.');
      await db.run(`UPDATE rfqs SET ${kind}_file = ?, ${kind}_name = ?, ${kind}_at = NOW() WHERE id = ?`, [file, str(req.body.fileName || `${kind}.pdf`), r.id]);
      res.json({ request: await detail(await loadRfq(r.id), req.user) });
    }));
    app.get(`/api/requests/:id/${kind}`, needUser, wrap(async (req, res) => {
      const r = await ownRfq(req);
      if (!r[`${kind}_file`]) throw bad(404, 'Documentul nu a fost încărcat.');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(r[`${kind}_name`] || kind + '.pdf')}"`);
      res.send(r[`${kind}_file`]);
    }));
  }

  app.get('/api/offers/:id/file', needUser, wrap(async (req, res) => {
    const o = await db.one('SELECT o.file, o.file_name, r.user_id, s.user_id AS sup_user FROM offers o JOIN rfqs r ON r.id = o.rfq_id LEFT JOIN suppliers s ON s.id = o.supplier_id WHERE o.id = ?', [Number(req.params.id)]);
    if (!o || !o.file || ![o.user_id, o.sup_user].includes(req.user.id) && req.user.role !== 'admin') throw bad(404, 'Fișierul nu există.');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(o.file_name || 'oferta.pdf')}"`);
    res.send(o.file);
  }));

  app.get('/api/requests/:id/dosar.pdf', needUser, wrap(async (req, res) => {
    const r = await ownRfq(req);
    if (r.status !== 'sent') throw bad(409, 'Trimite întâi cererea de ofertă.');
    const d = await detail(r, req.user);
    const firm = await db.one('SELECT * FROM firms WHERE user_id = ?', [r.user_id]);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="dosar-achizitie-${r.id}.pdf"`);
    pdf.dossier(d, firm || {}, res);
  }));

  /* ---------- cereri vizibile pentru furnizori ---------- */
  app.get('/api/public/requests', wrap(async (req, res) => {
    let sup = null;
    if (req.user && req.user.role === 'furnizor') sup = await supplierOf(req.user.id);
    const rows = await db.all(`SELECT r.id, r.title, r.cat, r.qty, r.county, r.city, r.delivery, r.deadline, r.specs, r.sent_at, (r.deadline < CURDATE()) AS expired, r.visible,
        (SELECT COUNT(*) FROM offers o WHERE o.rfq_id = r.id) AS offers
        ${sup ? ', (SELECT COUNT(*) FROM offers o WHERE o.rfq_id = r.id AND o.supplier_id = ?) AS mine, (SELECT COUNT(*) FROM rfq_sends x WHERE x.rfq_id = r.id AND x.supplier_id = ?) AS invited' : ''}
      FROM rfqs r WHERE r.status = 'sent' AND (r.visible = 1 ${sup ? 'OR EXISTS (SELECT 1 FROM rfq_sends x WHERE x.rfq_id = r.id AND x.supplier_id = ?)' : ''})
      AND (r.deadline >= CURDATE() - INTERVAL 30 DAY) ORDER BY (r.deadline < CURDATE()), r.deadline LIMIT 200`, sup ? [sup.id, sup.id, sup.id] : []);
    res.json({
      supplier: sup ? { id: sup.id, name: sup.name, cats: db.json(sup.cats) || [], county: sup.county } : null,
      requests: rows.map(r => ({ id: r.id, name: r.title, cat: r.cat, qty: r.qty, county: r.county, city: r.city, delivery: r.delivery, deadline: r.deadline, specs: db.json(r.specs) || [], expired: !!r.expired, offers: r.offers, mine: !!r.mine, invited: !!r.invited })),
    });
  }));

  app.post('/api/supplier/requests/:id/offer', needFurnizor, wrap(async (req, res) => {
    const sup = await supplierOf(req.user.id);
    if (!sup) throw bad(403, 'Contul nu e legat de o firmă furnizoare.');
    const r = await loadRfq(Number(req.params.id));
    if (!r || r.status !== 'sent') throw bad(404, 'Cererea nu există.');
    const invited = await db.one('SELECT token FROM rfq_sends WHERE rfq_id = ? AND supplier_id = ?', [r.id, sup.id]);
    if (!r.visible && !invited) throw bad(404, 'Cererea nu există.');
    const b = req.body || {};
    const offerId = await insertOffer(r, { supplierId: sup.id, supplierName: sup.name, source: 'platforma' }, b);
    if (b.saveProduct) await db.run('INSERT INTO supplier_products (supplier_id, cat, name, brand, model, specs, price) VALUES (?,?,?,?,?,?,?)', [sup.id, r.cat, str(b.productName || r.title), str(b.brand, 120), str(b.model, 160), JSON.stringify(cleanOfferSpecs(b.specs)), numOrNull(b.price)]);
    res.json({ ok: true, offerId });
  }));

  app.get('/api/supplier/products', needFurnizor, wrap(async (req, res) => {
    const sup = await supplierOf(req.user.id);
    const rows = sup ? await db.all('SELECT * FROM supplier_products WHERE supplier_id = ? ORDER BY created_at DESC', [sup.id]) : [];
    res.json({ products: rows.map(p => ({ id: p.id, cat: p.cat, name: p.name, brand: p.brand, model: p.model, specs: db.json(p.specs) || [], price: p.price == null ? null : Number(p.price) })) });
  }));
  app.delete('/api/supplier/products/:id', needFurnizor, wrap(async (req, res) => {
    const sup = await supplierOf(req.user.id);
    await db.run('DELETE FROM supplier_products WHERE id = ? AND supplier_id = ?', [Number(req.params.id), sup ? sup.id : 0]);
    res.json({ ok: true });
  }));

  /* ---------- link personal din email (fără cont) ---------- */
  async function bySendToken(token) {
    if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
    return db.one('SELECT x.*, s.name AS supplier, s.id AS sid, s.invited_by, s.user_id AS suser FROM rfq_sends x JOIN suppliers s ON s.id = x.supplier_id WHERE x.token = ?', [token]);
  }
  app.get('/oferta/:token', (req, res) => res.redirect(302, `/#oferta/${encodeURIComponent(req.params.token)}`));
  app.get('/api/oferta/:token', wrap(async (req, res) => {
    const x = await bySendToken(req.params.token);
    if (!x) throw bad(404, 'Linkul nu mai e valid.');
    if (!x.opened_at) await db.run('UPDATE rfq_sends SET opened_at = NOW() WHERE token = ?', [x.token]);
    await db.run("UPDATE suppliers SET status = 'activ' WHERE id = ? AND status = 'invitat'", [x.sid]);
    const r = await loadRfq(x.rfq_id);
    const firm = await db.one('SELECT name FROM firms WHERE user_id = ?', [r.user_id]);
    const mine = x.offer_id ? await db.one('SELECT * FROM offers WHERE id = ?', [x.offer_id]) : null;
    res.json({ supplier: x.supplier, askFirm: !!x.invited_by && !x.suser, request: { id: r.id, name: r.title, cat: r.cat, qty: r.qty, county: r.county, city: r.city, delivery: r.delivery, deadline: r.deadline, expired: !!r.expired, specs: db.json(r.specs) || [], buyer: firm ? firm.name : '' }, offer: mine ? mapOffer(mine) : null });
  }));
  app.post('/api/oferta/:token', offerLimiter, wrap(async (req, res) => {
    const x = await bySendToken(req.params.token);
    if (!x) throw bad(404, 'Linkul nu mai e valid.');
    const r = await loadRfq(x.rfq_id);
    let name = x.supplier;
    const firmName = str(req.body && req.body.firm_name);
    if (x.invited_by && !x.suser) {
      if (firmName.length < 3) throw bad(400, 'Scrie numele firmei tale.');
      name = firmName;
      await db.run('UPDATE suppliers SET name = ? WHERE id = ?', [name, x.sid]);
    }
    const offerId = await insertOffer(r, { supplierId: x.sid, supplierName: name, source: 'link', token: x.token }, req.body || {});
    res.json({ ok: true, offerId });
  }));

  return { COUNTIES };
};
module.exports.COUNTIES = COUNTIES;
