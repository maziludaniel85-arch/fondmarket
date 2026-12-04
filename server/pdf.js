// Dosarul de achiziție ca PDF: cererea, jurnalul de transmitere, ofertele, tabelul comparativ,
// procesul-verbal de selecție și declarația. Fonturile DejaVu au diacritice românești.
const path = require('path');
const PDFDocument = require('pdfkit');

const F = path.join(__dirname, 'fonts');
const lei = n => Number(n || 0).toLocaleString('ro-RO', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' lei';
const dt = d => (d ? new Date(String(d).replace(' ', 'T')).toLocaleString('ro-RO', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const day = d => (d ? new Date(String(d).replace(' ', 'T')).toLocaleDateString('ro-RO') : '—');
const specTxt = s => (typeof s[1] === 'number' ? `${s[0]} ≥ ${s[1]}${s[2] ? ' ' + s[2] : ''}` : s[1] ? `${s[0]}: ${s[1]}` : String(s[0]));

const norm = t => String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
// Compară o specificație cerută cu valoarea din ofertă: ok | sub | lipsa
function cmpSpec(reqSpec, offerSpecs) {
  const hit = (offerSpecs || []).find(o => norm(o[0]) === norm(reqSpec[0]));
  const v = hit ? String(hit[1] || '').trim() : '';
  if (!v) return { st: 'lipsa', v: '' };
  if (typeof reqSpec[1] === 'number') {
    const n = parseFloat(v.replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(n)) return { st: 'lipsa', v };
    return { st: n >= reqSpec[1] ? 'ok' : 'sub', v, n };
  }
  if (/^(nu|no|fara|fără|-)$/i.test(v)) return { st: 'sub', v };
  return { st: 'ok', v };
}
const total = o => (Number(o.price) + Number(o.transport) + Number(o.install));

function dossier(d, firm, out) {
  const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Dosar de achiziție: ${d.name}`, Author: 'FondMarket' } });
  doc.registerFont('R', path.join(F, 'DejaVuSans.ttf'));
  doc.registerFont('B', path.join(F, 'DejaVuSans-Bold.ttf'));
  doc.pipe(out);
  const W = doc.page.width - 100;
  const h1 = t => { doc.font('B').fontSize(16).fillColor('#0f172a').text(t); doc.moveDown(0.4); };
  const meta = () => { doc.font('R').fontSize(9).fillColor('#64748b').text(`${firm.name || 'Beneficiar'}${firm.cui ? ' · CUI ' + firm.cui : ''} · Start-Up Nation · cererea nr. ${d.id}`); doc.moveDown(0.8); doc.fillColor('#0f172a'); };
  const p = (t, o = {}) => doc.font(o.b ? 'B' : 'R').fontSize(o.s || 10).fillColor(o.c || '#0f172a').text(t, o);
  const rule = () => { doc.moveDown(0.3); doc.strokeColor('#e2e8f0').moveTo(50, doc.y).lineTo(50 + W, doc.y).stroke(); doc.moveDown(0.5); };
  function table(cols, rows, widths) {
    const x0 = 50; let y = doc.y;
    const draw = (cells, bold) => {
      const hgt = Math.max(...cells.map((c, i) => doc.font(bold ? 'B' : 'R').fontSize(8.5).heightOfString(String(c), { width: widths[i] - 8 }))) + 8;
      if (y + hgt > doc.page.height - 60) { doc.addPage(); y = 50; }
      let x = x0;
      cells.forEach((c, i) => { doc.font(bold ? 'B' : 'R').fontSize(8.5).fillColor('#0f172a').text(String(c), x + 4, y + 4, { width: widths[i] - 8 }); x += widths[i]; });
      doc.strokeColor('#e2e8f0').moveTo(x0, y + hgt).lineTo(x0 + widths.reduce((a, b) => a + b, 0), y + hgt).stroke();
      y += hgt;
    };
    draw(cols, true); rows.forEach(r => draw(r, false)); doc.x = x0; doc.y = y + 10;
  }

  // 1. Cererea de ofertă
  h1('Cerere de ofertă'); meta();
  p(`Echipament: ${d.name}`, { b: true }); p(`Cantitate: ${d.qty} · Categoria: ${d.cat}${d.county ? ' · Județul ' + d.county : ''}${d.city ? ', ' + d.city : ''}`);
  if (d.delivery) p(`Livrare dorită: ${d.delivery}`);
  p(`Transmisă: ${dt(d.sent_at)} · Termen de răspuns: ${day(d.deadline)}`);
  doc.moveDown(0.5); p('Specificații minime obligatorii:', { b: true });
  if (d.specs.length) d.specs.forEach(s => p('• ' + specTxt(s))); else p('—');
  doc.moveDown(0.3); p('Ofertele care nu îndeplinesc specificațiile minime nu vor fi luate în considerare. Criteriu de selecție: prețul cel mai mic dintre ofertele conforme.', { s: 9, c: '#475569' });
  rule();

  // 2. Jurnalul de transmitere
  p('Jurnal de transmitere', { b: true, s: 12 }); doc.moveDown(0.3);
  table(['Furnizor', 'Email', 'Trimisă', 'Deschisă', 'Răspuns'], d.sends.map(s => [s.supplier, s.email, dt(s.sent_at), dt(s.opened_at), s.answered ? 'Da' : 'Nu']), [120, 140, 80, 80, 75]);
  p('Cererile au fost transmise electronic prin platforma FondMarket; ora deschiderii este înregistrată la accesarea linkului personal al furnizorului.', { s: 8, c: '#64748b' });

  // 3. Oferte și tabel comparativ
  doc.addPage(); h1('Oferte primite și tabel comparativ'); meta();
  if (!d.offers.length) p('Nu a fost primită nicio ofertă până la data generării documentului.');
  else {
    table(['Furnizor', 'Echipament oferit', 'Preț fără TVA', 'Transport + montaj', 'Total fără TVA', 'Livrare / garanție', 'Conform'],
      d.offers.map(o => {
        const c = d.specs.map(s => cmpSpec(s, o.specs).st);
        return [o.supplier_name + (o.source === 'email' ? ' (primită pe email)' : ''), [o.brand, o.model].filter(Boolean).join(' '), lei(o.price), lei(Number(o.transport) + Number(o.install)), lei(total(o)),
          `${o.delivery_days != null ? o.delivery_days + ' zile' : '—'} / ${o.warranty_months != null ? o.warranty_months + ' luni' : '—'}`,
          c.includes('sub') ? 'Nu' : c.includes('lipsa') ? 'Incomplet' : 'Da'];
      }), [85, 95, 60, 60, 60, 70, 65]);
    if (d.specs.length) {
      doc.moveDown(0.3); p('Verificarea specificațiilor', { b: true }); doc.moveDown(0.2);
      table(['Specificație cerută', ...d.offers.map(o => o.supplier_name)], d.specs.map(s => [specTxt(s), ...d.offers.map(o => { const c = cmpSpec(s, o.specs); return c.st === 'ok' ? `✓ ${c.v}` : c.st === 'sub' ? `✗ ${c.v}` : 'nespecificat'; })]),
        [150, ...d.offers.map(() => Math.floor((W - 150) / d.offers.length))]);
    }
  }

  // 4. Proces-verbal de selecție
  doc.addPage(); h1('Proces-verbal de selecție a ofertei'); meta();
  const ch = d.offers.find(o => o.id === d.chosen_offer);
  p(`Subsemnatul, în calitate de reprezentant legal al ${firm.name || 'beneficiarului'}${firm.cui ? ' (CUI ' + firm.cui + ')' : ''}, constat că pentru achiziția „${d.name}” × ${d.qty} au fost transmise ${d.sends.length} cereri de ofertă și au fost primite ${d.offers.length} oferte.`);
  doc.moveDown(0.5);
  if (ch) {
    p(`Oferta selectată: ${ch.supplier_name}, ${[ch.brand, ch.model].filter(Boolean).join(' ')}, în valoare de ${lei(total(ch))} fără TVA (TVA ${ch.vat_rate}%).`, { b: true });
    doc.moveDown(0.3);
    const conf = d.offers.filter(o => !d.specs.some(s => cmpSpec(s, o.specs).st !== 'ok'));
    const cheapest = conf.sort((a, b) => total(a) - total(b))[0];
    p(cheapest && cheapest.id === ch.id ? 'Motivul selecției: oferta are cel mai mic preț dintre ofertele care respectă specificațiile minime din oferta de la depunere.' : 'Motivul selecției: ______________________________________________________________');
  } else p('Oferta câștigătoare nu a fost încă aleasă în platformă.', { c: '#b45309' });
  doc.moveDown(0.5); p('Anexe: cererea de ofertă, jurnalul de transmitere, ofertele primite, tabelul comparativ, declarația pe propria răspundere.', { s: 9, c: '#475569' });
  doc.moveDown(3); p('Data: ____________________                                        Semnătura: ____________________');

  // 5. Declarație
  doc.addPage(); h1('Declarație pe propria răspundere'); meta();
  p(`Subsemnatul, reprezentant legal al ${firm.name || '________________'}${firm.cui ? ', CUI ' + firm.cui : ''}, declar pe propria răspundere că între societatea beneficiară, asociații și administratorii acesteia și furnizorul selectat${ch ? ', ' + ch.supplier_name + ',' : ''} nu există legături de afiliere, rudenie sau alte situații de conflict de interese care ar putea afecta achiziția „${d.name}”.`);
  doc.moveDown(3); p('Data: ____________________                                        Semnătura: ____________________');
  doc.moveDown(2); p(`Document generat de FondMarket la ${dt(new Date().toISOString())}. Ofertele în format PDF se descarcă separat din platformă.`, { s: 8, c: '#94a3b8' });
  doc.end();
}

module.exports = { dossier, cmpSpec };
