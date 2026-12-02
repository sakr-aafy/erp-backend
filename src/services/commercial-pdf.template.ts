/**
 * Modèle commun des PDF « Devis » et « Facture » de vente (A4 portrait). Présentation uniquement : tous les montants
 * sont ceux calculés et enregistrés par le moteur fiscal, rien n'est recalculé ici.
 */
import { readFileSync } from 'node:fs';
import PDFDocument from 'pdfkit';
import { amountInWords } from '../utils/amount-in-words.js';
import { phoneDisplay } from '../utils/phone.js';
import type { PdfDoc } from './document-pdf.service.js';

export interface PdfCompany { name?: string | null | undefined; address?: string | null | undefined; phone?: string | null | undefined; phone2?: string | null | undefined;
  email?: string | null | undefined; taxId?: string | null | undefined; printLogo?: boolean | null | undefined }
export interface PdfBank { name?: string | null | undefined; bankName?: string | null | undefined; rib?: string | null | undefined; iban?: string | null | undefined; bic?: string | null | undefined }
export interface PdfCurrency { code: string; symbol: string; decimals: number }

const asset = (path: string) => readFileSync(new URL(`../../assets/${path}`, import.meta.url));
let assets: { regular: Buffer; bold: Buffer; logo: Buffer } | undefined;
const loadAssets = () => (assets ??= { regular: asset('fonts/Carlito-Regular.ttf'), bold: asset('fonts/Carlito-Bold.ttf'), logo: asset('images/logo-documents.png') });

const BLUE = '#015581'; const BLACK = '#000000';
// Géométrie relevée sur le modèle de référence (points PDF)
const PAGE_W = 595.28; const PAGE_H = 841.89; const BORDER = 14;
const L = 28.6; const R = 569; const W = R - L;
const FOOTER_LINE = PAGE_H - BORDER - 40.7; const BOTTOM = FOOTER_LINE - 9;
const LOGO = { x: 48.6, y: 25, w: 216.8, ratio: 1046 / 208 };
const ROW = 19.8; const LINE = 13; const HEAD = 20; const TOTAL_ROW = 19.2; const TTC_ROW = 28.4;
const BODY = 12; const SMALL = 10; const TEXT = 11.8; const TEXT_LINE = 16;

const REGIME: Record<string, string> = { zero: 'TVA 0 %', exempt: 'Exonéré', suspended: 'Suspension de TVA' };
const VAT_SHORT: Record<string, string> = { zero: '0 %', exempt: 'Exonéré', suspended: 'Suspendue' };
const nbsp = (s: string) => s.replace(/\u202f/g, '\u00a0');
const num = (v: number, max: number) => nbsp(v.toLocaleString('fr-FR', { maximumFractionDigits: max }));
const day = (x: Date) => new Date(x).toLocaleDateString('fr-FR', { timeZone: 'UTC' });

type Font = 'R' | 'B';
interface Segment { text: string; font: Font; size: number }

export function renderCommercialPdf(ctx: { company: PdfCompany; bank: PdfBank | null; currency: PdfCurrency }, d: PdfDoc): Promise<Buffer> {
  const { company, bank, currency } = ctx; const files = loadAssets();
  const doc = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, autoFirstPage: false, compress: process.env.NODE_ENV !== 'test', info: { Title: `${d.title} ${d.number ?? ''}`.trim(), Author: company.name ?? '' } });
  doc.registerFont('R', files.regular); doc.registerFont('B', files.bold);
  const chunks: Buffer[] = []; doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res, rej) => { doc.on('end', () => res(Buffer.concat(chunks))); doc.on('error', rej); });

  const money = (v: number | null | undefined) => nbsp(((v ?? 0) / 10 ** currency.decimals).toLocaleString('fr-FR', { minimumFractionDigits: currency.decimals, maximumFractionDigits: currency.decimals }));
  const width = (t: string, font: Font, size: number) => doc.font(font).fontSize(size).widthOfString(t);
  /** Texte d'une seule ligne, centré verticalement sur `cy`. La taille se réduit si la largeur disponible est dépassée. */
  const put = (t: string, x: number, cy: number, o: { font?: Font; size?: number; w?: number; align?: 'left' | 'center' | 'right'; color?: string } = {}) => {
    const font = o.font ?? 'R'; let size = o.size ?? BODY;
    if (o.w) while (size > 5 && width(t, font, size) > o.w) size -= 0.25;
    const tw = width(t, font, size);
    const dx = o.w && o.align === 'center' ? (o.w - tw) / 2 : o.w && o.align === 'right' ? o.w - tw : 0;
    doc.fillColor(o.color ?? BLACK).text(t, x + dx, cy - size * 0.6, { lineBreak: false });
  };
  /** Découpage en lignes (mots longs coupés) ; `first` : largeur réduite de la première ligne (libellé en tête). */
  const wrap = (text: string, font: Font, size: number, max: number, first = max): string[] => {
    const out: string[] = []; doc.font(font).fontSize(size);
    for (const paragraph of String(text).replace(/\r/g, '').split('\n')) {
      let line = '';
      const room = () => (out.length ? max : first);
      for (const word of paragraph.split(/[ \t]+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (doc.widthOfString(next) <= room()) { line = next; continue; }
        if (line) out.push(line);
        let rest = word;
        while (doc.widthOfString(rest) > room()) {
          let n = rest.length - 1; while (n > 1 && doc.widthOfString(rest.slice(0, n)) > room()) n--;
          out.push(rest.slice(0, n)); rest = rest.slice(n);
        }
        line = rest;
      }
      out.push(line);
    }
    return out;
  };
  const hline = (x1: number, x2: number, y: number, w = 0.7) => doc.moveTo(x1, y).lineTo(x2, y).lineWidth(w).stroke(BLUE);
  const vline = (x: number, y1: number, y2: number, w = 0.7) => doc.moveTo(x, y1).lineTo(x, y2).lineWidth(w).stroke(BLUE);
  const box = (x: number, y: number, w: number, h: number) => doc.roundedRect(x, y, w, h, 5).lineWidth(1).stroke(BLUE);

  const logo = company.printLogo ?? /machimex/i.test(company.name ?? '');
  const drawLogo = (x: number, y: number, w: number) => {
    if (logo) doc.image(files.logo, x, y, { width: w });
    else put(company.name ?? '', x, y + w / LOGO.ratio / 2, { font: 'B', size: w / 10, w: w * 1.6, color: BLUE });
  };

  // ---------- En-tête de la première page ----------
  const header = (): number => {
    drawLogo(LOGO.x, LOGO.y, LOGO.w);
    hline(40.1, 557.5, 80.3, 1.4);
    const left = 42.4; const leftW = 318;
    let cy = 110.5;
    for (const l of wrap(company.name ?? '', 'B', 16.1, leftW)) { put(l, left, cy, { font: 'B', size: 16.1 }); cy += 18; }
    cy += 2;
    const phones = [company.phone, company.phone2].filter(Boolean).join(' , ');
    const info = [company.address && `Adresse : ${company.address}`, phones && `Téléphone : ${phones}`, company.email && `Email : ${company.email}`, company.taxId && `M.F : ${company.taxId}`].filter(Boolean) as string[];
    for (const text of info) for (const l of wrap(text, 'R', 12.9, leftW)) { put(l, left, cy, { size: 12.9 }); cy += 16.4; }

    const bx = 375.3; const bw = 191.5; const by = 98.6;
    const rows: { label: string; value: string; strong?: boolean }[] = [
      { label: 'N°', value: d.draft ? 'BROUILLON' : (d.number ?? ''), strong: true },
      ...(d.version ? [{ label: 'Version', value: String(d.version) }] : []),
      { label: 'Date', value: day(d.date) },
      ...(d.secondaryDate ? [{ label: d.secondaryDateLabel ?? '', value: day(d.secondaryDate) }] : []),
      ...(d.extra ?? []).map(([label, value]) => ({ label, value })),
    ];
    const bh = Math.max(104.5, 29.2 + rows.length * 17.2 + 6.5);
    box(bx, by, bw, bh); hline(bx, bx + bw, by + 29.2, 1);
    put(d.title, bx, by + 14.8, { font: 'B', size: 29, w: bw, align: 'center' });
    rows.forEach((r, i) => {
      const y = by + 40 + i * 17.2; const x = bx + 13;
      if (r.strong) { put(r.label, x, y, { size: 13.2 }); put(':', x + 34, y, { size: 13.2 }); put(r.value, x + 42.5, y, { font: 'B', size: 13.2, w: bw - 61 }); }
      else put(`${r.label} :  ${r.value}`, x, y, { size: 13.4, w: bw - 19 });
    });
    return Math.max(by + bh, cy - 8);
  };

  // ---------- Encadrés Client et Livraison ----------
  const parties = (top: number): number => {
    const boxW = [265.2, R - 303.8] as const;
    const place = (a: { postalCode?: string | null | undefined; city?: string | null | undefined; country?: string | null | undefined } | null | undefined) => [[a?.postalCode, a?.city].filter(Boolean).join(' '), a?.country].filter(Boolean).join(', ');
    const c = d.customer; const a = c.address;
    const client = { title: 'Client', x: L, w: boxW[0], name: c.name ?? '', lines: [a?.street, place(a), c.phone && `Tél : ${phoneDisplay(c.phone, a?.country)}`, c.email && `Email : ${c.email}`, c.taxId && `M.F : ${c.taxId}`] };
    const s = d.deliveryAddress;
    const delivery = s ? { title: 'Livraison', x: 303.8, w: boxW[1], name: s.label || c.name || '', lines: [s.street, place(s),
      (s.contactName || s.contactPhone) && `Contact : ${[s.contactName, phoneDisplay(s.contactPhone, s.country)].filter(Boolean).join(' — ')}`, s.instructions] } : null;
    const blocks = [client, ...(delivery ? [delivery] : [])].map((b) => {
      const inner = b.w - 30;
      return { ...b, text: [...wrap(b.name, 'B', 12.7, inner).map((t) => ({ t, font: 'B' as Font })), ...(b.lines.filter(Boolean) as string[]).flatMap((l) => wrap(l, 'R', 12.6, inner).map((t) => ({ t, font: 'R' as Font })))] };
    });
    // Les deux encadrés ont la même hauteur
    const h = Math.max(113, 33.8 + (Math.max(...blocks.map((b) => b.text.length)) - 1) * 13.7 + 10.8);
    for (const b of blocks) {
      box(b.x, top, b.w, h); hline(b.x, b.x + b.w, top + 22.3, 1);
      put(b.title, b.x + 18, top + 11.5, { font: 'B', size: 15.4 });
      b.text.forEach((l, i) => put(l.t, b.x + 18, top + 33.8 + i * 13.7, { font: l.font, size: l.font === 'B' ? 12.7 : 12.6 }));
    }
    return top + h;
  };

  // ---------- Tableau des articles ----------
  const rows = d.lines.map((l, i) => ({
    pos: String(l.position ?? (i + 1) * 10), ref: l.reference || '–', designation: l.designation, details: l.details, qty: num(l.quantity, 3), price: money(l.unitPriceMinor),
    discount: (l.discountPct ?? 0) > 0 ? `${num(l.discountPct!, 2)} %` : (l.discountMinor ?? 0) > 0 ? `- ${money(l.discountMinor)}` : '–',
    vat: l.vat.regime === 'taxable' || !l.vat.regime ? `${num(l.vat.ratePct ?? 0, 2)} %` : VAT_SHORT[l.vat.regime] ?? '–', total: money(l.netHtMinor),
  }));
  const showPrices = d.showPrices !== false;
  const columns = [
    { key: 'pos', head: 'Pos.', w: 39.2, align: 'center' }, { key: 'ref', head: 'Référence', w: 70.7, align: 'left' }, { key: 'designation', head: 'Désignation', w: 0, align: 'left' },
    { key: 'qty', head: 'Qté', w: 40, align: 'center' }, { key: 'price', head: 'P.U. HT', w: 61.5, align: 'right' }, { key: 'discount', head: 'Rem.%', w: 47.6, align: 'center' },
    { key: 'vat', head: 'TVA', w: 50, align: 'center' }, { key: 'total', head: 'Total HT', w: 71.5, align: 'right' },
  ] as const;
  // Les colonnes chiffrées s'élargissent pour les grands montants (au détriment de la désignation), avant toute réduction de police
  const widths = columns.map((c) => c.key === 'designation' || c.key === 'ref' ? c.w : Math.max(c.w, ...rows.map((r) => width(r[c.key], 'R', BODY) + 12)));
  const di = 2; widths[di] = Math.max(120, W - widths.reduce((s, w, i) => (i === di ? s : s + w), 0));
  const excess = widths.reduce((s, w) => s + w, 0) - W;
  if (excess > 0) { const wide = [3, 4, 5, 6, 7]; const total = wide.reduce((s, i) => s + widths[i]!, 0); for (const i of wide) widths[i] = widths[i]! * (1 - excess / total); }
  const xs = widths.reduce<number[]>((acc, w) => [...acc, acc.at(-1)! + w], [L]);

  let y = 0; let segmentTop = 0; let separators: number[] = [];
  const openTable = (top: number) => {
    segmentTop = top; separators = [];
    columns.forEach((c, i) => put(c.head, xs[i]! + 3, top + HEAD / 2, { font: 'B', size: 12.9, w: widths[i]! - 6, align: 'center' }));
    y = top + HEAD;
  };
  const closeTable = () => {
    hline(L, R, segmentTop + HEAD, 0.9);
    for (const s of separators) hline(L, R, s);
    for (const x of xs.slice(1, -1)) vline(x, segmentTop, y);
    box(L, segmentTop, W, y - segmentTop);
  };
  const continuation = () => {
    doc.addPage();
    drawLogo(LOGO.x, 24, 120);
    put(`${d.title} N° ${d.draft ? 'BROUILLON' : (d.number ?? '')}${d.version ? ` — Version ${d.version}` : ''} (suite)`, 250, 30, { font: 'B', size: 13, w: 307, align: 'right' });
    put(d.customer.name ?? '', 250, 46, { size: 11.5, w: 307, align: 'right' });
    hline(40.1, 557.5, 59, 1.2);
    return 70;
  };

  // ---------- Totaux ----------
  const t = d.totals;
  type Total = { label: string; value: string; kind?: 'bold' | 'ttc' | 'net' };
  const totals: Total[] = [];
  if (showPrices) {
    if ((t.lineDiscountsMinor ?? 0) > 0) totals.push({ label: 'Remises sur les lignes', value: `- ${money(t.lineDiscountsMinor)}` });
    if ((t.globalDiscountMinor ?? 0) > 0) totals.push({ label: (d.legacyDiscountPct ?? 0) > 0 ? `Remise globale (${num(d.legacyDiscountPct!, 2)} %)` : 'Remise supplémentaire', value: `- ${money(t.globalDiscountMinor)}` });
    totals.push({ label: 'Total HT', value: money(t.totalHtMinor), kind: 'bold' });
    for (const g of t.vatGroups ?? []) totals.push(g.regime === 'taxable'
      ? { label: `TVA ${num(g.ratePct ?? 0, 2)} % (base ${money(g.baseMinor)})`, value: money(g.vatMinor) }
      : { label: `${REGIME[g.regime ?? ''] ?? g.vatCode} (base ${money(g.baseMinor)})`, value: '–' });
    totals.push({ label: 'Total TVA', value: money(t.totalVatMinor) });
    totals.push({ label: 'Total TTC', value: money(t.totalTtcMinor), kind: 'ttc' });
    if ((t.stampMinor ?? 0) > 0) totals.push({ label: 'Timbre fiscal', value: money(t.stampMinor) });
    if ((t.withholdingMinor ?? 0) > 0) totals.push({ label: d.withholdingLabel ?? 'Retenue à la source', value: `- ${money(t.withholdingMinor)}` });
    if ((t.stampMinor ?? 0) > 0 || (t.withholdingMinor ?? 0) > 0) totals.push({ label: `Net à payer (${currency.symbol})`, value: money(t.totalPayableMinor), kind: 'net' });
  }
  const totalHeight = (r: Total) => (r.kind === 'ttc' ? TTC_ROW : r.kind === 'net' ? 23 : TOTAL_ROW);
  const totalsH = totals.reduce((s, r) => s + totalHeight(r), 0);
  const drawTotals = (top: number) => {
    const x = 236.9; const split = 452.1; let cy = top;
    totals.forEach((r, i) => {
      const h = totalHeight(r); const big = r.kind === 'ttc';
      if (i) hline(x, R, cy);
      const size = big ? 20.5 : r.kind === 'net' ? 15 : r.kind === 'bold' ? 13.2 : 12.6; const font: Font = r.kind ? 'B' : 'R';
      put(r.label, x + (big ? 18 : 15.4), cy + h / 2, { font, size, w: (r.kind === 'ttc' || r.kind === 'net' ? 200 : split - x - 20) });
      put(r.value, split + 4, cy + h / 2, { font, size: big ? 19.8 : size, w: R - split - 15, align: 'right' });
      if (!big && r.kind !== 'net') vline(split, cy, cy + h);
      cy += h;
    });
    box(x, top, R - x, totalsH);
  };

  // ---------- Mentions sous les totaux ----------
  const words = showPrices ? `Arrêté ${d.commercialKind === 'invoice' ? 'la présente facture' : 'la présente pièce'} à la somme de ${amountInWords(t.totalTtcMinor ?? 0, currency.code, currency.decimals)}.` : '';
  const paragraphs: { label?: string; text: string; gap?: number }[] = [];
  const delivery = d.deliveryTime ? [{ label: 'Délai de livraison :', text: d.deliveryTime }] : [];
  const payment = d.paymentTerms ? [{ label: 'Conditions de paiement :', text: d.paymentTerms }] : [];
  // En brouillon, les montants des échéances ne sont pas encore calculés : le pourcentage saisi est imprimé
  const schedule = d.schedule && (d.schedule.length > 1 || d.draft) ? [{ label: 'Échéancier :', text: d.schedule.map((s) => `${day(s.dueDate)} — ${d.draft && !s.amountMinor ? `${s.percent ?? 0} %` : `${money(s.amountMinor)} ${currency.symbol}`}`).join('\n') }] : [];
  if (d.commercialKind === 'invoice') paragraphs.push(...(words ? [{ text: words }] : []), ...schedule, ...payment, ...delivery);
  else paragraphs.push(...delivery, ...payment, ...(words ? [{ text: words }] : []));
  if (d.terms) paragraphs.push({ label: 'Conditions :', text: d.terms, gap: 6 });
  if (d.notes) paragraphs.push({ text: d.notes, gap: 6 });
  const textX = 41.5; const textW = R - 8 - textX;
  const textLines: { segments: Segment[]; gap: number }[] = paragraphs.flatMap((p, i) => {
    const labelW = p.label ? width(`${p.label} `, 'B', TEXT) : 0;
    return wrap(p.text, 'R', TEXT, textW, textW - labelW).map((line, k) => ({ gap: k === 0 && i ? (p.gap ?? 2) : 0,
      segments: [...(k === 0 && p.label ? [{ text: `${p.label} `, font: 'B' as Font, size: TEXT }] : []), { text: line, font: 'R' as Font, size: TEXT }] }));
  });
  const textH = textLines.reduce((s, l) => s + TEXT_LINE + l.gap, 0);
  const NOTE_H = 20; const GAP_TOTALS = 11; const GAP_TEXT = d.commercialKind === 'invoice' ? 28 : 20;
  const totalsBlock = NOTE_H + (totals.length ? GAP_TOTALS + totalsH : 0);
  const tail = totalsBlock + (textLines.length ? GAP_TEXT + textH : 0);

  // ---------- Composition ----------
  doc.addPage();
  openTable(parties(Math.max(219.2, header() + 16)) + 16.2);
  const pageStart = 70 + HEAD;
  for (const [i, row] of rows.entries()) {
    const cells = {
      ref: wrap(row.ref, 'R', BODY, widths[1]! - 16),
      designation: [...wrap(row.designation, 'R', BODY, widths[di]! - 18).map((t) => ({ t, size: BODY })), ...(row.details ? wrap(row.details, 'R', SMALL, widths[di]! - 18).map((t) => ({ t, size: SMALL })) : [])],
    };
    let from = 0; const count = Math.max(cells.ref.length, cells.designation.length);
    const heightOf = (n: number) => Math.max(ROW, n * LINE + 5);
    while (from < count) {
      const remaining = count - from; let n = remaining;
      const last = i === rows.length - 1;
      // La dernière ligne accompagne les totaux sur la page suivante plutôt que de les laisser seuls
      const reserve = last && pageStart + heightOf(remaining) + tail <= BOTTOM ? tail : last ? Math.min(totalsBlock, BOTTOM - pageStart - heightOf(remaining)) : 0;
      if (y + heightOf(remaining) + Math.max(0, reserve) > BOTTOM) {
        const fitsAlone = pageStart + heightOf(remaining) <= BOTTOM;
        const onPage = y > segmentTop + HEAD;
        if (fitsAlone && (onPage || y + heightOf(remaining) > BOTTOM)) {
          if (onPage) closeTable();
          openTable(continuation()); continue;
        }
        if (!fitsAlone) { // ligne plus haute qu'une page (désignation hors norme) : poursuivie sur la page suivante
          n = Math.floor((BOTTOM - y - 5) / LINE);
          if (n < 1) { closeTable(); openTable(continuation()); continue; }
        }
      }
      const h = heightOf(n); const mid = y + h / 2;
      if (y > segmentTop + HEAD) separators.push(y);
      const block = (index: number, values: { t: string; size: number }[], pad: number) => values.forEach((v, k) => put(v.t, xs[index]! + pad, mid + (k - (values.length - 1) / 2) * LINE, { size: v.size }));
      // Écriture dans l'ordre des colonnes : le texte sélectionné se copie ligne par ligne
      columns.forEach((c, k) => {
        if (c.key === 'ref') block(k, cells.ref.slice(from, from + n).map((t) => ({ t, size: BODY })), 9);
        else if (c.key === 'designation') block(k, cells.designation.slice(from, from + n), 10);
        else if (from === 0) put(row[c.key], xs[k]! + (c.align === 'right' ? 3 : 2), mid, { w: widths[k]! - (c.align === 'right' ? 10 : 4), align: c.align });
      });
      y += h; from += n;
    }
  }
  closeTable();

  if (y + totalsBlock > BOTTOM) y = continuation();
  put(`Montants en ${currency.symbol}`, L, y + 14, { size: 12, w: W - 1, align: 'right' });
  y += NOTE_H;
  if (totals.length) { drawTotals(y + GAP_TOTALS); y += GAP_TOTALS + totalsH; }
  if (textLines.length) {
    // Les mentions restent avec les totaux ; seul un texte plus long qu'une page est réparti
    if (y + GAP_TEXT + textH > BOTTOM && 70 + textH <= BOTTOM) y = continuation(); else y += GAP_TEXT;
    for (const line of textLines) {
      y += line.gap;
      if (y + TEXT_LINE > BOTTOM) y = continuation();
      let x = textX;
      for (const s of line.segments) { put(s.text, x, y + TEXT_LINE / 2, { font: s.font, size: s.size }); x += width(s.text, s.font, s.size); }
      y += TEXT_LINE;
    }
  }

  // ---------- Cadre, pied de page bancaire et pagination, sur chaque page ----------
  const footer = bank ? [
    { label: '', value: (bank.bankName || bank.name || '').toLocaleUpperCase('fr-FR') },
    ...(bank.rib ? [{ label: 'RIB : ', value: bank.rib }] : []), ...(bank.iban ? [{ label: 'IBAN : ', value: bank.iban }] : []), ...(bank.bic ? [{ label: 'CODE BIC : ', value: bank.bic }] : []),
  ].filter((p) => p.value) : [];
  const drawFooter = () => {
    hline(31.7, 566.8, FOOTER_LINE, 1.2);
    if (!footer.length) return;
    const from = 34.8; const to = 565.3; const MIN_GAP = 12;
    const measure = (p: (typeof footer)[number], k: number) => (p.label ? width(p.label, 'B', 9.9 * k) + width(p.value, 'R', 9.5 * k) : width(p.value, 'B', 10.7 * k));
    let k = 1; const needed = () => footer.reduce((s, p) => s + measure(p, k), 0) + (footer.length - 1) * MIN_GAP;
    while (k > 0.82 && needed() > to - from) k -= 0.02;
    // Deux lignes si les coordonnées ne tiennent pas lisiblement sur une seule
    const lines = needed() > to - from ? [footer.slice(0, 2), footer.slice(2)] : [footer];
    lines.forEach((parts, row) => {
      const cy = FOOTER_LINE + (lines.length === 1 ? 15.5 : 9 + row * 12);
      const free = to - from - parts.reduce((s, p) => s + measure(p, k), 0);
      const gap = parts.length > 1 ? Math.min(free / (parts.length - 1), 60) : 0;
      let x = parts.length > 1 && gap < 60 ? from : (PAGE_W - parts.reduce((s, p) => s + measure(p, k), 0) - gap * (parts.length - 1)) / 2;
      parts.forEach((p, i) => {
        if (i) vline(x - gap / 2, cy - 6, cy + 6, 1);
        if (p.label) { put(p.label, x, cy, { font: 'B', size: 9.9 * k }); put(p.value, x + width(p.label, 'B', 9.9 * k), cy, { size: 9.5 * k }); }
        else put(p.value, x, cy, { font: 'B', size: 10.7 * k, w: to - from });
        x += measure(p, k) + gap;
      });
    });
  };
  const pages = doc.bufferedPageRange().count;
  for (let i = 0; i < pages; i++) {
    doc.switchToPage(i);
    doc.rect(BORDER, BORDER, PAGE_W - 2 * BORDER, PAGE_H - 2 * BORDER).lineWidth(1.3).stroke(BLUE);
    drawFooter();
    if (pages > 1) put(`Page ${i + 1} / ${pages}`, L, PAGE_H - BORDER - 8, { size: 9, w: W, align: 'right' });
  }
  doc.end();
  return done;
}
