/**
 * Rapports du cahier des charges Achats : local / import, quantités, paiements, devises, dossiers d'importation, machines et
 * marges. Les montants en devise d'origine sont affichés ligne par ligne (texte) et ne sont JAMAIS additionnés entre eux : les
 * totaux portent uniquement sur les montants en devise de base.
 */
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseOrder, StockMovement, Warehouse } from '../../models/logistics.model.js';
import { SupplierPayment, liveAllocations } from '../../models/finance.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { Invoice } from '../../models/sales.model.js';
import { Product, ProductSerial } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { Setting } from '../../models/setting.model.js';
import { currencies, openBaseOf, openOf, toBase } from '../purchases/purchase.money.js';
import { dossierState, type Dossier } from '../imports/dossier.state.js';
import { marginOf, pct2, salesOf, MARGIN_STATE } from '../machines/machine.margin.js';
import { barChart, nameMap, oid, range, sum } from './report.helpers.js';
import { MAX_ROWS, type Ctx, type ReportDef, type Row } from './report.types.js';

const money = (key: string, label: string) => ({ key, label, type: 'money' as const });
const qty = (key: string, label: string) => ({ key, label, type: 'qty' as const });
const date = (key: string, label: string) => ({ key, label, type: 'date' as const });
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const TYPE = { local: 'Local — Tunisie', import: 'Import — Étranger' } as Record<string, string>;
const COST = { estimated: 'Estimé', provisional: 'Provisoire', final: 'Définitif' } as Record<string, string>;
const METHOD: Record<string, string> = { cash: 'Espèces', transfer: 'Virement', check: 'Chèque', card: 'Carte', draft: 'Traite', other: 'Autre' };
const CHEQUE: Record<string, string> = { issued: 'Émis', deposited: 'Déposé', cashed: 'Encaissé', rejected: 'Rejeté', cancelled: 'Annulé' };

/** Format d'un montant dans SA devise. */
async function formatter(companyId: Ctx['companyId']) {
  const s = await Setting.findOne({ companyId }).lean(); const base = s?.baseCurrency ?? 'TND';
  return { base, text: (minor: number, currency?: string | null) => { const code = currency || base; const d = s?.currencies.find((c) => c.code === code)?.decimals ?? 3; return `${(minor / 10 ** d).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/\u202f/g, ' ')} ${code}`; } };
}
/** Filtres communs aux documents d'achat. */
/** Filtre assemblé dynamiquement : seul `companyId` est typé, les autres critères viennent des filtres validés. */
type Scoped = { companyId: Ctx['companyId'] };
const docFilter = (c: Ctx, dateField: string, base: Record<string, unknown> = {}): Scoped => {
  const r = range({ from: c.f.from, to: c.f.to });
  return { companyId: c.companyId, ...base, ...(r && { [dateField]: r }), ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.purchaseType && { purchaseType: c.f.purchaseType }), ...(c.f.importFileId && { importDossierId: oid(c.f.importFileId) }), ...(c.f.productId && { 'lines.productId': oid(c.f.productId) }), ...(c.f.warehouseId && dateField === 'receiptDate' && { warehouseId: oid(c.f.warehouseId) }) } as Scoped;
};

const purchases: ReportDef[] = [
  { key: 'purchases-by-type', group: 'purchases', title: 'Achats locaux et importés', description: 'Commandes, factures et réceptions avec leur type d’achat, leur devise et leur montant d’origine.',
    perms: ['purchases:view'], filters: ['period', 'purchaseType', 'supplierId', 'currency', 'productId', 'importFileId', 'warehouseId'],
    columns: [{ key: 'typeLabel', label: 'Type d’achat' }, { key: 'kind', label: 'Document' }, { key: 'number', label: 'N°' }, date('date', 'Date'), { key: 'supplier', label: 'Fournisseur' }, { key: 'amount', label: 'Montant d’origine' }, money('baseMinor', 'Factures en devise de base')],
    async run(c) {
      const f = await formatter(c.companyId); const cur = c.f.currency?.toUpperCase();
      const currency = cur ? { currency: cur } : {};
      const [orders, invoices, receipts] = await Promise.all([
        PurchaseOrder.find(docFilter(c, 'orderDate', { status: { $ne: 'cancelled' }, ...currency })).limit(MAX_ROWS).lean(), PurchaseInvoice.find(docFilter(c, 'invoiceDate', { status: 'validated', ...currency })).limit(MAX_ROWS).lean(), GoodsReceipt.find(docFilter(c, 'receiptDate', { status: 'validated', ...currency })).limit(MAX_ROWS).lean(),
      ]);
      const row = (kind: string, d: { number?: string | null; supplier?: { name?: string | null } | null; purchaseType?: string | null }, at: Date, amount: string, baseMinor: number | null): Row => ({ typeLabel: TYPE[d.purchaseType ?? ''] ?? 'Non classé', kind, number: d.number ?? '', date: at, supplier: d.supplier?.name ?? '', amount, baseMinor });
      const rows = [
        ...orders.map((d) => row('Commande', d, d.orderDate, f.text(d.totals.totalTtcMinor ?? 0, d.currency), null)),
        ...invoices.map((d) => row('Facture', d, d.invoiceDate, f.text(d.totals.totalTtcMinor ?? 0, d.currency), d.base?.totalTtcMinor ?? d.totals.totalTtcMinor ?? 0)),
        ...receipts.map((d) => row('Réception', d, d.receiptDate, `${round3(d.lines.reduce((s, l) => s + l.quantity, 0))} reçu(s)`, null)),
      ].sort((a, b) => (b['date'] as Date).getTime() - (a['date'] as Date).getTime());
      return { rows, totals: { typeLabel: 'Total des factures', baseMinor: sum(rows, 'baseMinor') } };
    } },
  { key: 'purchase-amounts', group: 'purchases', title: 'Montants par fournisseur et devise', description: 'Factures validées par fournisseur, devise et type d’achat : facturé, réglé et reste dû, sans mélange de devises.',
    perms: ['purchases:view'], filters: ['period', 'purchaseType', 'supplierId', 'currency', 'importFileId'],
    columns: [{ key: 'supplier', label: 'Fournisseur' }, { key: 'typeLabel', label: 'Type d’achat' }, { key: 'currency', label: 'Devise' }, { key: 'invoices', label: 'Factures', type: 'int' }, { key: 'invoiced', label: 'Facturé' }, { key: 'paid', label: 'Réglé' }, { key: 'due', label: 'Reste dû' }, money('baseMinor', 'Facturé en devise de base'), money('dueBaseMinor', 'Reste dû en devise de base')],
    async run(c) {
      const f = await formatter(c.companyId);
      const docs = await PurchaseInvoice.find(docFilter(c, 'invoiceDate', { status: 'validated', ...(c.f.currency && { currency: c.f.currency.toUpperCase() }) })).limit(MAX_ROWS).lean();
      const groups = new Map<string, { supplier: string; type: string; currency: string; n: number; total: number; paid: number; due: number; base: number; dueBase: number }>();
      for (const d of docs) {
        const currency = d.currency ?? f.base; const k = `${String(d.supplierId)}|${currency}|${d.purchaseType ?? ''}`;
        const g = groups.get(k) ?? { supplier: d.supplier?.name ?? '', type: d.purchaseType ?? '', currency, n: 0, total: 0, paid: 0, due: 0, base: 0, dueBase: 0 };
        g.n++; g.total += d.totals.totalTtcMinor ?? 0; g.paid += d.paidMinor ?? 0; g.due += openOf(d); g.base += d.base?.totalTtcMinor ?? d.totals.totalTtcMinor ?? 0; g.dueBase += openBaseOf(d); groups.set(k, g);
      }
      const rows: Row[] = [...groups.values()].sort((a, b) => a.supplier.localeCompare(b.supplier)).map((g) => ({ supplier: g.supplier, typeLabel: TYPE[g.type] ?? 'Non classé', currency: g.currency, invoices: g.n, invoiced: f.text(g.total, g.currency), paid: f.text(g.paid, g.currency), due: f.text(g.due, g.currency), baseMinor: g.base, dueBaseMinor: g.dueBase }));
      return { rows, totals: { supplier: 'Total (devise de base)', invoices: sum(rows, 'invoices'), baseMinor: sum(rows, 'baseMinor'), dueBaseMinor: sum(rows, 'dueBaseMinor') } };
    } },
  { key: 'purchase-quantities', group: 'purchases', title: 'Quantités achetées', description: 'Par article et fournisseur : commandé, facturé, reçu, restant à recevoir, reçu non facturé et facturé non reçu.',
    perms: ['purchases:view'], filters: ['period', 'purchaseType', 'supplierId', 'productId', 'importFileId', 'warehouseId'],
    columns: [{ key: 'reference', label: 'Référence' }, { key: 'name', label: 'Article' }, { key: 'supplier', label: 'Fournisseur' }, qty('ordered', 'Commandé'), qty('invoiced', 'Facturé'), qty('received', 'Reçu'), qty('toReceive', 'Restant à recevoir'), qty('receivedNotInvoiced', 'Reçu non facturé'), qty('invoicedNotReceived', 'Facturé non reçu')],
    async run(c) {
      const [orders, invoices, receipts] = await Promise.all([
        PurchaseOrder.find(docFilter(c, 'orderDate', { status: { $in: ['confirmed', 'partially_received', 'received'] } })).limit(MAX_ROWS).lean(), PurchaseInvoice.find(docFilter(c, 'invoiceDate', { status: 'validated' })).limit(MAX_ROWS).lean(), GoodsReceipt.find(docFilter(c, 'receiptDate', { status: 'validated' })).limit(MAX_ROWS).lean(),
      ]);
      type G = { productId: string; supplierId: string; supplier: string; ordered: number; invoiced: number; received: number; toReceive: number; receivedNotInvoiced: number; invoicedNotReceived: number };
      const groups = new Map<string, G>(); let legacy = false;
      const at = (productId: unknown, supplierId: unknown, supplier: string) => { const k = `${String(productId)}|${String(supplierId)}`; let g = groups.get(k); if (!g) { g = { productId: String(productId), supplierId: String(supplierId), supplier, ordered: 0, invoiced: 0, received: 0, toReceive: 0, receivedNotInvoiced: 0, invoicedNotReceived: 0 }; groups.set(k, g); } return g; };
      for (const o of orders) for (const l of o.lines) if (l.productId) { const g = at(l.productId, o.supplierId, o.supplier?.name ?? ''); g.ordered += l.quantity; g.toReceive += Math.max(0, l.quantity - (l.receivedQty ?? 0)); }
      for (const i of invoices) for (const l of i.lines) if (l.productId && l.stockable !== false) { const g = at(l.productId, i.supplierId, i.supplier?.name ?? ''); g.invoiced += l.quantity; if (i.flow === 2 && !i.receivingClosed) g.invoicedNotReceived += Math.max(0, l.quantity - (l.receivedQty ?? 0)); else if (i.flow !== 2) legacy = true; }
      for (const r of receipts) for (const l of r.lines) { const g = at(l.productId, r.supplierId, r.supplier?.name ?? ''); g.received += l.quantity; if (r.flow === 2) g.receivedNotInvoiced += Math.max(0, l.quantity - (l.invoicedQty ?? 0)); else legacy = true; }
      const products = new Map((await Product.find({ companyId: c.companyId, _id: { $in: [...groups.values()].map((g) => oid(g.productId)!) }, ...(c.f.productId && { _id: oid(c.f.productId) }) }).select('reference name kind').lean()).map((p) => [String(p._id), p]));
      const rows: Row[] = [...groups.values()].filter((g) => products.get(g.productId)?.kind === 'product').map((g) => ({ reference: products.get(g.productId)!.reference, name: products.get(g.productId)!.name, supplier: g.supplier,
        ordered: round3(g.ordered), invoiced: round3(g.invoiced), received: round3(g.received), toReceive: round3(g.toReceive), receivedNotInvoiced: round3(g.receivedNotInvoiced), invoicedNotReceived: round3(g.invoicedNotReceived) })).sort((a, b) => String(a['reference']).localeCompare(String(b['reference'])));
      return { rows, note: `Les quantités d’articles différents ne sont pas additionnées.${legacy ? ' Les documents antérieurs non migrés ne sont pas suivis dans les colonnes « non facturé » et « non reçu ».' : ''}` };
    } },
];

const payFilter = (c: Ctx, base: Record<string, unknown> = {}) => { const r = range({ from: c.f.from, to: c.f.to }); return { companyId: c.companyId, ...base, ...(r && { paidAt: r }), ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.currency && { currency: c.f.currency.toUpperCase() }), ...(c.f.importFileId && { importDossierId: oid(c.f.importFileId) }) }; };
const availableOf = (p: { foreignAmountMinor?: number | null | undefined; amountMinor: number; allocations: { amountMinor: number; status?: string | null | undefined }[]; applications?: { amountMinor?: number | null | undefined; status?: string | null | undefined }[] | null | undefined }) =>
  Math.max(0, (p.foreignAmountMinor ?? p.amountMinor) - liveAllocations(p.allocations).reduce((s, a) => s + a.amountMinor, 0) - (p.applications ?? []).filter((a) => a.status === 'active').reduce((s, a) => s + (a.amountMinor ?? 0), 0));

const payments: ReportDef[] = [
  { key: 'supplier-schedule', group: 'financial', title: 'Échéancier fournisseurs', description: 'Échéances restant à régler, dans la devise de chaque facture et en devise de base au taux de la facture.',
    perms: ['purchases:view'], filters: ['period', 'supplierId', 'currency', 'purchaseType'],
    columns: [date('dueDate', 'Échéance'), { key: 'supplier', label: 'Fournisseur' }, { key: 'number', label: 'Facture' }, { key: 'supplierInvoiceNumber', label: 'N° fournisseur' }, { key: 'due', label: 'Reste dû' }, money('dueBaseMinor', 'Reste dû en devise de base'), { key: 'lateDays', label: 'Jours de retard', type: 'int' }],
    async run(c) {
      const f = await formatter(c.companyId); const today = new Date(new Date().toISOString().slice(0, 10)); const r = range({ from: c.f.from, to: c.f.to });
      const filter = { companyId: c.companyId, status: 'validated', paymentStatus: { $ne: 'paid' }, ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.currency && { currency: c.f.currency.toUpperCase() }), ...(c.f.purchaseType && { purchaseType: c.f.purchaseType }) } as Scoped;
      const docs = await PurchaseInvoice.find(filter).limit(MAX_ROWS).lean();
      const rows: Row[] = [];
      for (const d of docs) {
        const open = openOf(d); if (open <= 0) continue; const openBase = openBaseOf(d);
        const schedule = d.schedule?.length ? d.schedule : [{ dueDate: d.dueDate ?? d.invoiceDate, amountMinor: d.totals.totalTtcMinor! }];
        let paid = d.paidMinor ?? 0; let baseLeft = openBase; let left = open;
        for (const s of [...schedule].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())) {
          const covered = Math.min(paid, s.amountMinor); paid -= covered; const due = Math.min(left, s.amountMinor - covered); if (due <= 0) continue;
          const dueBase = due >= left ? baseLeft : Math.round((openBase * due) / open); left -= due; baseLeft -= dueBase;
          if (r && ((r.$gte && s.dueDate < r.$gte) || (r.$lte && s.dueDate > r.$lte))) continue;
          rows.push({ dueDate: s.dueDate, supplier: d.supplier?.name ?? '', number: d.number, supplierInvoiceNumber: d.supplierInvoiceNumber, due: f.text(due, d.currency), dueBaseMinor: dueBase, lateDays: s.dueDate < today ? Math.floor((today.getTime() - s.dueDate.getTime()) / 86_400_000) : 0 });
        }
      }
      rows.sort((a, b) => (a['dueDate'] as Date).getTime() - (b['dueDate'] as Date).getTime());
      return { rows, totals: { supplier: 'Total', dueBaseMinor: sum(rows, 'dueBaseMinor') } };
    } },
  { key: 'supplier-payments', group: 'financial', title: 'Historique des paiements fournisseurs', description: 'Règlements, avances et chèques : montant d’origine, taux réel, montant débité, frais et change.',
    perms: ['treasury:view'], filters: ['period', 'supplierId', 'currency', 'status', 'importFileId'], statusOptions: [{ value: 'active', label: 'Actifs' }, { value: 'rejected', label: 'Rejetés' }, { value: 'cancelled', label: 'Annulés' }],
    columns: [date('paidAt', 'Date'), { key: 'number', label: 'N°' }, { key: 'supplier', label: 'Fournisseur' }, { key: 'method', label: 'Mode' }, { key: 'amount', label: 'Montant d’origine' }, { key: 'rate', label: 'Taux réel' }, money('debitedMinor', 'Contre-valeur réglée'), money('feesMinor', 'Frais bancaires'), money('fxMinor', 'Change réalisé (+ perte)'), { key: 'invoices', label: 'Factures' }, { key: 'statusLabel', label: 'État' }],
    async run(c) {
      const f = await formatter(c.companyId);
      const docs = await SupplierPayment.find(payFilter(c, c.f.status ? { status: c.f.status } : {})).sort({ paidAt: -1 }).limit(MAX_ROWS).lean();
      const rows: Row[] = docs.map((p) => { const used = [...liveAllocations(p.allocations), ...(p.applications ?? []).filter((a) => a.status === 'active')];
        return { paidAt: p.paidAt, number: p.number, supplier: p.supplier?.name ?? '', method: `${METHOD[p.method] ?? p.method}${p.cheque?.number ? ` n° ${p.cheque.number}` : ''}`, amount: f.text(p.foreignAmountMinor ?? p.amountMinor, p.currency), rate: String(p.exchangeRate ?? 1).replace('.', ','),
          debitedMinor: p.amountMinor, feesMinor: p.bankFeesMinor ?? 0, fxMinor: used.reduce((s, a) => s + ((a as { fxMinor?: number }).fxMinor ?? 0), 0), invoices: used.map((a) => (a as { number?: string }).number).filter(Boolean).join(', ') || 'Avance',
          statusLabel: p.status !== 'active' ? (p.status === 'rejected' ? 'Rejeté' : 'Annulé') : p.cheque?.number ? `Chèque ${CHEQUE[p.cheque.status!]?.toLowerCase() ?? ''}` : 'Actif', active: p.status === 'active' }; });
      const live = rows.filter((x) => x['active']);
      return { rows, totals: { number: 'Total (actifs)', debitedMinor: sum(live, 'debitedMinor'), feesMinor: sum(live, 'feesMinor'), fxMinor: sum(live, 'fxMinor') } };
    } },
  { key: 'supplier-advances', group: 'financial', title: 'Avances fournisseurs non imputées', description: 'Avances encore disponibles, dans leur devise et à leur taux historique.',
    perms: ['treasury:view'], filters: ['period', 'supplierId', 'currency', 'importFileId'],
    columns: [date('paidAt', 'Date'), { key: 'number', label: 'N°' }, { key: 'supplier', label: 'Fournisseur' }, { key: 'initial', label: 'Montant versé' }, { key: 'used', label: 'Imputé' }, { key: 'available', label: 'Disponible' }, { key: 'rate', label: 'Taux' }, money('availableBaseMinor', 'Disponible en devise de base')],
    async run(c) {
      const f = await formatter(c.companyId); const cur = await currencies(c.companyId);
      const docs = await SupplierPayment.find(payFilter(c, { status: 'active' })).sort({ paidAt: 1 }).limit(MAX_ROWS).lean();
      const rows: Row[] = docs.map((p) => ({ p, available: availableOf(p) })).filter((x) => x.available > 0).map(({ p, available }) => { const total = p.foreignAmountMinor ?? p.amountMinor;
        return { paidAt: p.paidAt, number: p.number, supplier: p.supplier?.name ?? '', initial: f.text(total, p.currency), used: f.text(total - available, p.currency), available: f.text(available, p.currency), rate: String(p.exchangeRate ?? 1).replace('.', ','), availableBaseMinor: toBase(cur, available, p.currency ?? cur.base, p.exchangeRate ?? 1) }; });
      return { rows, totals: { supplier: 'Total', availableBaseMinor: sum(rows, 'availableBaseMinor') } };
    } },
  { key: 'supplier-cheques', group: 'financial', title: 'Chèques fournisseurs', description: 'Chèques en attente d’encaissement, encaissés, rejetés et annulés.',
    perms: ['treasury:view'], filters: ['period', 'supplierId', 'status'], statusOptions: [{ value: 'pending', label: 'En attente' }, { value: 'rejected', label: 'Rejetés' }, { value: 'cashed', label: 'Encaissés' }, { value: 'cancelled', label: 'Annulés' }],
    columns: [date('dueDate', 'Échéance'), { key: 'cheque', label: 'N° du chèque' }, { key: 'bank', label: 'Banque' }, { key: 'supplier', label: 'Fournisseur' }, { key: 'number', label: 'Règlement' }, date('issueDate', 'Émission'), { key: 'amount', label: 'Montant' }, money('amountMinor', 'En devise de base'), { key: 'statusLabel', label: 'État' }],
    async run(c) {
      const f = await formatter(c.companyId); const r = range({ from: c.f.from, to: c.f.to });
      const filter = { companyId: c.companyId, method: 'check', 'cheque.number': { $exists: true }, ...(r && { 'cheque.dueDate': r }), ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.status && { 'cheque.status': c.f.status === 'pending' ? { $in: ['issued', 'deposited'] } : c.f.status }) } as Scoped;
      const docs = await SupplierPayment.find(filter).sort({ 'cheque.dueDate': 1 }).limit(MAX_ROWS).lean();
      const rows: Row[] = docs.map((p) => ({ dueDate: p.cheque!.dueDate, cheque: p.cheque!.number, bank: p.cheque!.bank ?? '', supplier: p.supplier?.name ?? '', number: p.number, issueDate: p.cheque!.issueDate, amount: f.text(p.foreignAmountMinor ?? p.amountMinor, p.currency), amountMinor: p.amountMinor, statusLabel: CHEQUE[p.cheque!.status!] ?? p.cheque!.status }));
      return { rows, totals: { supplier: 'Total', amountMinor: sum(rows, 'amountMinor') } };
    } },
  { key: 'purchase-fx', group: 'financial', title: 'Devises : taux et écarts de change', description: 'Pour chaque règlement affecté à une facture en devise : taux de la facture, taux réel, contre-valeurs, change réalisé et frais.',
    perms: ['treasury:view', 'purchases:view'], filters: ['period', 'supplierId', 'currency', 'importFileId'],
    columns: [date('paidAt', 'Date'), { key: 'number', label: 'Règlement' }, { key: 'invoice', label: 'Facture' }, { key: 'supplier', label: 'Fournisseur' }, { key: 'amount', label: 'Montant d’origine' }, { key: 'invoiceRate', label: 'Taux comptable' }, { key: 'paymentRate', label: 'Taux du paiement' }, money('atInvoiceMinor', 'Au taux de la facture'), money('paidMinor', 'Au taux du paiement'), money('fxMinor', 'Change réalisé (+ perte)'), money('feesMinor', 'Frais bancaires')],
    async run(c) {
      const f = await formatter(c.companyId); const dossier = c.f.importFileId ? await PurchaseInvoice.find({ companyId: c.companyId, importDossierId: oid(c.f.importFileId) }).select('_id').lean() : null;
      const filter = payFilter({ ...c, f: { ...c.f, importFileId: undefined } }, { status: 'active', currency: c.f.currency ? c.f.currency.toUpperCase() : { $nin: [null, f.base] }, ...(dossier && { $or: [{ allocations: { $elemMatch: { purchaseInvoiceId: { $in: dossier.map((d) => d._id) }, status: { $ne: 'cancelled' } } } }, { 'applications.purchaseInvoiceId': { $in: dossier.map((d) => d._id) } }] }) });
      const docs = await SupplierPayment.find(filter).sort({ paidAt: 1 }).limit(MAX_ROWS).lean();
      const ids = docs.flatMap((p) => [...p.allocations, ...(p.applications ?? [])].map((a) => a.purchaseInvoiceId!));
      const invoices = new Map((await PurchaseInvoice.find({ companyId: c.companyId, _id: { $in: ids } }).select('number exchangeRate importDossierId').lean()).map((i) => [String(i._id), i]));
      const wanted = dossier && new Set(dossier.map((d) => String(d._id)));
      const rows: Row[] = docs.flatMap((p) => {
        const used = [...liveAllocations(p.allocations).map((a) => ({ a, at: p.paidAt })), ...(p.applications ?? []).filter((a) => a.status === 'active').map((a) => ({ a, at: a.date ?? p.paidAt }))].filter(({ a }) => !wanted || wanted.has(String(a.purchaseInvoiceId)));
        return used.map(({ a, at }, i) => { const x = a as { purchaseInvoiceId?: unknown; amountMinor?: number; baseAtInvoiceMinor?: number; fxMinor?: number }; const inv = invoices.get(String(x.purchaseInvoiceId));
          return { paidAt: at, number: p.number, invoice: inv?.number ?? '', supplier: p.supplier?.name ?? '', amount: f.text(x.amountMinor ?? 0, p.currency), invoiceRate: String(inv?.exchangeRate ?? '').replace('.', ','), paymentRate: String(p.exchangeRate ?? 1).replace('.', ','),
            atInvoiceMinor: x.baseAtInvoiceMinor ?? 0, paidMinor: (x.baseAtInvoiceMinor ?? 0) + (x.fxMinor ?? 0), fxMinor: x.fxMinor ?? 0, feesMinor: i === 0 ? p.bankFeesMinor ?? 0 : 0 }; });
      });
      return { rows, totals: { number: 'Total', atInvoiceMinor: sum(rows, 'atInvoiceMinor'), paidMinor: sum(rows, 'paidMinor'), fxMinor: sum(rows, 'fxMinor'), feesMinor: sum(rows, 'feesMinor') }, note: 'Les écarts de change et les frais bancaires ne sont pas incorporés au coût du stock.' };
    } },
];

/** Dossiers filtrés, avec leur calcul courant (nouveau suivi) ou leurs valeurs enregistrées (anciens dossiers). */
async function dossiers(c: Ctx) {
  const r = range({ from: c.f.from, to: c.f.to });
  const docs = await ImportFile.find({ companyId: c.companyId, status: { $ne: 'cancelled' }, ...(r && { orderDate: r }), ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.currency && { currency: c.f.currency.toUpperCase() }), ...(c.f.importFileId && { _id: oid(c.f.importFileId) }), ...(c.f.productId && { 'lines.productId': oid(c.f.productId) }) }).sort({ orderDate: -1 }).limit(200).lean();
  const out = [];
  for (const d of docs) {
    if (d.flow === 2) { const s = await dossierState(c.companyId, d as unknown as Dossier); out.push({ d, basis: s.basis, totals: s.result.totals, lines: s.result.lines.map((l) => ({ productId: l.productId, reference: l.reference, designation: l.designation, quantity: l.quantity, purchase: l.purchaseMinor, direct: l.directMinor, shared: l.sharedMinor, duties: l.dutiesMinor, total: l.totalMinor, unit: l.unitMinor })) }); }
    else { const final = d.status === 'integrated' || d.status === 'closed'; const t = d.totals;
      out.push({ d, basis: final ? 'final' as const : 'estimated' as const, totals: { purchaseMinor: t?.fobBaseMinor ?? 0, directMinor: 0, sharedMinor: t?.chargesBaseMinor ?? 0, dutiesMinor: 0, feesMinor: t?.chargesBaseMinor ?? 0, totalMinor: t?.landedMinor ?? 0, recoverableMinor: 0, excludedMinor: 0 },
        lines: d.lines.map((l) => ({ productId: String(l.productId), reference: l.reference ?? '', designation: l.designation ?? '', quantity: l.quantity, purchase: l.fobBaseMinor ?? 0, direct: 0, shared: l.allocatedChargesMinor ?? 0, duties: 0, total: l.landedTotalMinor ?? 0, unit: l.unitLandedMinor ?? 0 })) }); }
  }
  return out;
}

const imports: ReportDef[] = [
  { key: 'import-dossiers', group: 'imports', title: 'Coût total par dossier', description: 'Prix d’achat converti, frais, droits et taxes, coût estimé, provisoire ou définitif de chaque dossier.',
    perms: ['imports:view', 'costCalculation:view'], filters: ['period', 'supplierId', 'currency', 'productId', 'importFileId', 'status'], statusOptions: [{ value: 'estimated', label: 'Estimés' }, { value: 'provisional', label: 'Provisoires' }, { value: 'final', label: 'Définitifs' }],
    columns: [{ key: 'number', label: 'Dossier' }, date('orderDate', 'Date'), { key: 'supplier', label: 'Fournisseur' }, { key: 'currency', label: 'Devise' }, { key: 'basis', label: 'Coût' }, money('purchaseMinor', 'Achat converti'), money('feesMinor', 'Frais (hors droits)'), money('dutiesMinor', 'Droits et taxes'), money('totalMinor', 'Coût total'), money('recoverableMinor', 'Récupérable (hors coût)'), money('varianceMinor', 'Écarts sur unités sorties')],
    async run(c) {
      const list = (await dossiers(c)).filter((x) => !c.f.status || x.basis === c.f.status);
      const variances = new Map((await ImportFinalization.aggregate<{ _id: unknown; v: number }>([{ $match: { companyId: c.companyId } }, { $group: { _id: '$importFileId', v: { $sum: '$varianceMinor' } } }])).map((x) => [String(x._id), x.v]));
      const rows: Row[] = list.map((x) => ({ number: x.d.number, orderDate: x.d.orderDate, supplier: x.d.supplier?.name ?? '', currency: x.d.currency, basis: COST[x.basis], purchaseMinor: x.totals.purchaseMinor, feesMinor: x.totals.directMinor + x.totals.sharedMinor, dutiesMinor: x.totals.dutiesMinor, totalMinor: x.totals.totalMinor, recoverableMinor: x.totals.recoverableMinor, varianceMinor: variances.get(String(x.d._id)) ?? 0 }));
      const final = list.filter((x) => x.basis === 'final');
      return { rows, totals: { number: 'Total', purchaseMinor: sum(rows, 'purchaseMinor'), feesMinor: sum(rows, 'feesMinor'), dutiesMinor: sum(rows, 'dutiesMinor'), totalMinor: sum(rows, 'totalMinor'), recoverableMinor: sum(rows, 'recoverableMinor'), varianceMinor: sum(rows, 'varianceMinor') },
        chart: barChart('money', 'Coût total', rows, 'number', 'totalMinor', 15),
        kpis: [{ label: 'Coûts définitifs', value: final.reduce((s, x) => s + x.totals.totalMinor, 0), type: 'money' }, { label: 'Coûts provisoires ou estimés', value: list.filter((x) => x.basis !== 'final').reduce((s, x) => s + x.totals.totalMinor, 0), type: 'money' }], note: 'Les coûts provisoires et estimés ne sont pas définitifs.' };
    } },
  { key: 'import-article-costs', group: 'imports', title: 'Coût de revient par article importé', description: 'Pour chaque dossier et article : achat, frais directs, quote-part, droits et taxes, coût total et unitaire.',
    perms: ['imports:view', 'costCalculation:view'], filters: ['period', 'supplierId', 'productId', 'importFileId', 'status'], statusOptions: [{ value: 'estimated', label: 'Estimés' }, { value: 'provisional', label: 'Provisoires' }, { value: 'final', label: 'Définitifs' }],
    columns: [{ key: 'number', label: 'Dossier' }, { key: 'reference', label: 'Référence' }, { key: 'name', label: 'Article' }, qty('quantity', 'Quantité'), money('purchaseMinor', 'Achat converti'), money('directMinor', 'Frais directs'), money('sharedMinor', 'Quote-part'), money('dutiesMinor', 'Droits et taxes'), money('totalMinor', 'Coût total'), money('unitMinor', 'Coût unitaire'), { key: 'basis', label: 'Coût' }],
    async run(c) {
      const rows: Row[] = (await dossiers(c)).filter((x) => !c.f.status || x.basis === c.f.status).flatMap((x) => x.lines.filter((l) => !c.f.productId || l.productId === c.f.productId)
        .map((l) => ({ number: x.d.number, reference: l.reference, name: l.designation, quantity: l.quantity, purchaseMinor: l.purchase, directMinor: l.direct, sharedMinor: l.shared, dutiesMinor: l.duties, totalMinor: l.total, unitMinor: l.unit, basis: COST[x.basis] })));
      return { rows, totals: { number: 'Total', purchaseMinor: sum(rows, 'purchaseMinor'), directMinor: sum(rows, 'directMinor'), sharedMinor: sum(rows, 'sharedMinor'), dutiesMinor: sum(rows, 'dutiesMinor'), totalMinor: sum(rows, 'totalMinor') } };
    } },
];

const serialFilter = (c: Ctx, base: Record<string, unknown> = {}) => ({ companyId: c.companyId, ...base, ...(c.f.productId && { productId: oid(c.f.productId) }), ...(c.f.supplierId && { supplierId: oid(c.f.supplierId) }), ...(c.f.warehouseId && { warehouseId: oid(c.f.warehouseId) }), ...(c.f.importFileId && { importDossierId: oid(c.f.importFileId) }) });
const productNames = async (ids: unknown[]) => new Map((await Product.find({ _id: { $in: ids as never } }).select('reference name').lean()).map((p) => [String(p._id), p]));

const machines: ReportDef[] = [
  { key: 'machines', group: 'stock', title: 'Machines disponibles et vendues', description: 'Chaque numéro de série avec son magasin, son dossier et son coût individuel.',
    perms: ['inventory:view', 'costCalculation:view'], filters: ['productId', 'supplierId', 'warehouseId', 'importFileId', 'status'], statusOptions: [{ value: 'available', label: 'Disponibles' }, { value: 'sold', label: 'Vendues / livrées' }, { value: 'returned', label: 'Retournées' }, { value: 'scrapped', label: 'Rebut' }],
    columns: [{ key: 'serial', label: 'N° de série' }, { key: 'reference', label: 'Référence' }, { key: 'name', label: 'Article' }, { key: 'statusLabel', label: 'État' }, { key: 'warehouse', label: 'Magasin' }, { key: 'supplier', label: 'Fournisseur' }, { key: 'dossier', label: 'Dossier' }, money('purchaseMinor', 'Achat'), money('feesMinor', 'Frais'), money('costMinor', 'Coût individuel'), { key: 'costStatus', label: 'Coût' }],
    async run(c) {
      const docs = await ProductSerial.find(serialFilter(c, c.f.status ? { status: c.f.status } : {})).sort({ serialNumber: 1 }).limit(MAX_ROWS).lean();
      const [p, w, s, d] = await Promise.all([productNames(docs.map((x) => x.productId)), nameMap(Warehouse, docs.map((x) => x.warehouseId), 'code'), nameMap(Supplier, docs.map((x) => x.supplierId)), nameMap(ImportFile, docs.map((x) => x.importDossierId), 'number')]);
      const label: Record<string, string> = { available: 'En stock', sold: 'Vendue / livrée', returned: 'Retournée', scrapped: 'Rebut' };
      const rows: Row[] = docs.map((x) => ({ serial: x.serialNumber, reference: p.get(String(x.productId))?.reference ?? '', name: p.get(String(x.productId))?.name ?? '', statusLabel: label[x.status!] ?? x.status, warehouse: x.status === 'available' ? w.get(String(x.warehouseId)) ?? '' : '', supplier: s.get(String(x.supplierId)) ?? '', dossier: d.get(String(x.importDossierId)) ?? '',
        purchaseMinor: x.cost?.purchaseMinor ?? null, feesMinor: x.cost?.feesMinor ?? null, costMinor: x.cost?.totalMinor ?? null, costStatus: x.cost?.status ? COST[x.cost.status] : 'Inconnu' }));
      return { rows, totals: { serial: 'Total', purchaseMinor: sum(rows, 'purchaseMinor'), feesMinor: sum(rows, 'feesMinor'), costMinor: sum(rows, 'costMinor') }, note: 'Le coût individuel d’une machine est distinct du coût moyen (CMP) de l’article.' };
    } },
  { key: 'machine-margins', group: 'commercial', title: 'Marge brute par machine', description: 'Prix de vente net HT (remises et avoirs déduits) moins coût individuel ; provisoire tant que le coût n’est pas définitif.',
    perms: ['invoices:view', 'costCalculation:view', 'customers:view'], filters: ['period', 'productId', 'supplierId', 'importFileId', 'status'], statusOptions: [{ value: 'final', label: 'Marges définitives' }, { value: 'provisional', label: 'Marges provisoires' }],
    columns: [date('date', 'Date de facture'), { key: 'serial', label: 'N° de série' }, { key: 'reference', label: 'Référence' }, { key: 'invoice', label: 'Facture' }, { key: 'customer', label: 'Client' }, money('grossMinor', 'Prix de vente HT'), money('discountMinor', 'Remises'), money('creditedMinor', 'Avoirs'), money('netMinor', 'Net HT'), money('costMinor', 'Coût de revient'), money('marginMinor', 'Marge brute'), { key: 'rateOnCost', label: 'Marge / coût', type: 'pct' }, { key: 'rateOnPrice', label: 'Marge / prix', type: 'pct' }, { key: 'state', label: 'Caractère' }],
    async run(c) {
      const docs = await ProductSerial.find(serialFilter({ ...c, f: { ...c.f, warehouseId: undefined } }, { status: 'sold' })).limit(MAX_ROWS).lean();
      const [sales, p] = await Promise.all([salesOf(c.companyId, docs), productNames(docs.map((x) => x.productId))]);
      const r = range({ from: c.f.from, to: c.f.to }); const rows: Row[] = [];
      for (const x of docs) {
        const sale = sales.get(`${String(x.productId)}|${x.serialNumber}`); if (!sale) continue; const m = marginOf(x, sale);
        if (r && ((r.$gte && sale.date < r.$gte) || (r.$lte && sale.date > r.$lte))) continue;
        if (c.f.status && (c.f.status === 'provisional') !== m.provisional) continue;
        rows.push({ date: sale.date, serial: x.serialNumber, reference: p.get(String(x.productId))?.reference ?? '', invoice: sale.invoiceNumber, customer: sale.customerName, grossMinor: sale.grossMinor, discountMinor: sale.discountMinor, creditedMinor: sale.creditedMinor, netMinor: sale.netMinor, costMinor: m.costMinor, marginMinor: m.marginMinor, rateOnCost: m.rateOnCostPct, rateOnPrice: m.rateOnPricePct,
          state: m.marginMinor === null ? MARGIN_STATE.unknown_cost : m.provisional ? 'Provisoire' : 'Définitive', provisional: m.provisional });
      }
      rows.sort((a, b) => (b['date'] as Date).getTime() - (a['date'] as Date).getTime());
      const known = rows.filter((x) => x['marginMinor'] !== null); const final = known.filter((x) => !x['provisional']);
      return { rows, totals: { serial: 'Total', grossMinor: sum(rows, 'grossMinor'), discountMinor: sum(rows, 'discountMinor'), creditedMinor: sum(rows, 'creditedMinor'), netMinor: sum(rows, 'netMinor'), costMinor: sum(known, 'costMinor'), marginMinor: sum(known, 'marginMinor'), rateOnCost: pct2(sum(known, 'marginMinor'), sum(known, 'costMinor')), rateOnPrice: pct2(sum(known, 'marginMinor'), sum(known, 'netMinor')) },
        kpis: [{ label: 'Marge définitive', value: sum(final, 'marginMinor'), type: 'money' }, { label: 'Marge provisoire', value: sum(known, 'marginMinor') - sum(final, 'marginMinor'), type: 'money' }], note: 'Les marges provisoires peuvent changer (facture fournisseur ou frais d’importation à venir).' };
    } },
  { key: 'article-margins', group: 'commercial', title: 'Marge brute par article', description: 'Ventes facturées nettes et coût historique des unités sorties (coût individuel des machines, sinon coût de la sortie de stock).',
    perms: ['invoices:view', 'costCalculation:view'], filters: ['period', 'productId', 'categoryId'],
    columns: [{ key: 'reference', label: 'Référence' }, { key: 'name', label: 'Article' }, qty('quantity', 'Quantité nette'), money('netMinor', 'Net HT'), money('costedNetMinor', 'Net HT avec coût connu'), money('costMinor', 'Coût historique'), money('lateMinor', 'Frais tardifs (unités sorties)'), money('marginMinor', 'Marge brute'), { key: 'rateOnCost', label: 'Marge / coût', type: 'pct' }, { key: 'state', label: 'Caractère' }],
    async run(c) {
      const r = range({ from: c.f.from, to: c.f.to });
      const docs = await Invoice.find({ companyId: c.companyId, status: 'validated', ...(r && { issueDate: r }), ...(c.f.productId && { 'lines.productId': oid(c.f.productId) }) }).sort({ issueDate: 1 }).limit(MAX_ROWS).lean();
      const productIds = [...new Set(docs.flatMap((d) => d.lines.filter((l) => l.productId && l.kind !== 'service').map((l) => String(l.productId))))];
      const products = new Map((await Product.find({ companyId: c.companyId, _id: { $in: productIds }, kind: 'product', ...(c.f.categoryId && { categoryId: oid(c.f.categoryId) }), ...(c.f.productId && { _id: oid(c.f.productId) }) }).select('reference name hasSerial').lean()).map((p) => [String(p._id), p]));
      const serialRows = await ProductSerial.find({ companyId: c.companyId, productId: { $in: [...products.keys()] } }).select('productId serialNumber cost').lean();
      const machine = new Map(serialRows.map((s) => [`${String(s.productId)}|${s.serialNumber}`, s.cost]));
      const noteIds = docs.flatMap((d) => d.lines.map((l) => l.delivery?.noteId).filter(Boolean));
      const moves = new Map((await StockMovement.find({ companyId: c.companyId, 'source.id': { $in: noteIds as never }, reason: 'delivery' }).select('eventKey quantity valueMinor').lean()).map((m) => [m.eventKey, m]));
      type G = { quantity: number; net: number; costedNet: number; cost: number; provisional: boolean };
      const groups = new Map<string, G>();
      for (const d of docs) for (const l of d.lines) {
        const p = products.get(String(l.productId)); if (!p) continue;
        const g = groups.get(String(l.productId)) ?? { quantity: 0, net: 0, costedNet: 0, cost: 0, provisional: false }; groups.set(String(l.productId), g);
        const credit = d.type === 'credit_note'; const sign = credit ? -1 : 1; const net = (l.netHtMinor ?? 0) - (credit ? 0 : l.globalShareMinor ?? 0);
        // Un avoir financier réduit le prix sans faire revenir de marchandise
        const goods = !credit || d.creditEffect === 'return';
        g.net += sign * net; if (goods) g.quantity += sign * l.quantity;
        let cost: number | null = goods ? null : 0;
        if (goods && p.hasSerial && l.serials?.length) {
          const found = l.serials.map((s) => machine.get(`${String(l.productId)}|${s}`));
          if (found.every((x) => x?.totalMinor !== undefined && x?.totalMinor !== null)) { cost = found.reduce((s, x) => s + x!.totalMinor!, 0); if (found.some((x) => x!.status !== 'final')) g.provisional = true; }
        } else if (goods && l.delivery?.noteId) {
          const m = moves.get(`deliveryNote.validated:${String(l.delivery.noteId)}:${String(l.delivery.lineId)}`);
          if (m?.quantity) cost = Math.round(((m.valueMinor ?? 0) * l.quantity) / m.quantity);
        }
        if (cost !== null) { g.costedNet += sign * net; g.cost += sign * cost; }
      }
      // Frais finalisés après la sortie d'unités sans numéro de série : affectés à l'article, non à une vente
      const late = new Map<string, number>();
      for (const f of await ImportFinalization.find({ companyId: c.companyId, varianceMinor: { $ne: 0 }, ...(r && { createdAt: r }) }).select('lines').lean())
        for (const l of f.lines as { productId: string; varianceMinor?: number; serialCosts?: unknown[] }[]) if (!l.serialCosts?.length && l.varianceMinor) late.set(l.productId, (late.get(l.productId) ?? 0) + l.varianceMinor);
      const open = new Set((await GoodsReceipt.find({ companyId: c.companyId, status: 'validated', flow: 2, 'lines.productId': { $in: [...products.keys()] } }).select('lines.productId lines.quantity lines.invoicedQty').lean()).flatMap((x) => x.lines.filter((l) => l.quantity - (l.invoicedQty ?? 0) > 1e-9).map((l) => String(l.productId))));
      const rows: Row[] = [...groups.entries()].map(([id, g]) => { const lateMinor = late.get(id) ?? 0; const margin = g.costedNet - g.cost - lateMinor;
        return { reference: products.get(id)!.reference, name: products.get(id)!.name, quantity: round3(g.quantity), netMinor: g.net, costedNetMinor: g.costedNet, costMinor: g.cost, lateMinor, marginMinor: margin, rateOnCost: pct2(margin, g.cost + lateMinor), state: g.provisional || (!products.get(id)!.hasSerial && open.has(id)) ? 'Provisoire' : 'Définitive' }; })
        .sort((a, b) => Number(b['marginMinor']) - Number(a['marginMinor']));
      return { rows, chart: barChart('money', 'Marge brute', rows, 'reference', 'marginMinor', 10), totals: { reference: 'Total', netMinor: sum(rows, 'netMinor'), costedNetMinor: sum(rows, 'costedNetMinor'), costMinor: sum(rows, 'costMinor'), lateMinor: sum(rows, 'lateMinor'), marginMinor: sum(rows, 'marginMinor') }, note: 'La marge porte sur les ventes dont le coût est connu (livraison ou numéro de série) ; les factures sans livraison en sont exclues.' };
    } },
];

export const achatReports: ReportDef[] = [...purchases, ...payments, ...imports, ...machines];
