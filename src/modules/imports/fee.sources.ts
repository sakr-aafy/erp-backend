/**
 * Source financière d'un frais incorporé : ligne non stockable d'une facture d'achat validée, ou dépense validée. La source
 * existe déjà (dette ou paiement) : le dossier ne fait que la RATTACHER. Le montant incorporé est réservé sur la source dans
 * la même transaction, tous dossiers confondus : un même montant ne peut pas entrer deux fois dans un coût de revient.
 */
import type { ClientSession, Types } from 'mongoose';
import { ImportFile, PurchaseInvoice } from '../../models/logistics.model.js';
import { Expense } from '../../models/finance.model.js';
import { Product } from '../../models/product.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex } from '../../utils/pagination.js';

type Id = Types.ObjectId;
export interface FeeSource { kind: 'purchase_invoice' | 'expense'; invoiceId?: Id | string | null | undefined; lineId?: Id | string | null | undefined; part?: 'ht' | 'vat' | null | undefined; expenseId?: Id | string | null | undefined }
export interface ResolvedSource { kind: 'purchase_invoice' | 'expense'; invoiceId?: Id; lineId?: Id; part?: 'ht' | 'vat'; expenseId?: Id; number: string; label: string; supplierId?: Id }
type Line = { _id: Id; productId?: Id | null; designation: string; stockable?: boolean | null; netHtMinor?: number | null; baseNetMinor?: number | null; vat?: { ratePct?: number | null; regime?: string | null } | null; importedMinor?: number | null; importedVatMinor?: number | null };

const htOf = (l: Line) => l.baseNetMinor ?? l.netHtMinor ?? 0;
const vatOf = (l: Line) => (l.vat?.regime && l.vat.regime !== 'taxable' ? 0 : Math.round((htOf(l) * (l.vat?.ratePct ?? 0)) / 100));
const full = (label: string, available: number) => new AppError(409, `${label} : montant déjà incorporé — disponible : ${Math.max(0, available)}`, 'SOURCE_EXHAUSTED', { available: Math.max(0, available) });

/** Réserve (`delta` positif) ou libère (négatif) un montant sur la source ; renvoie son identité. */
export async function reserve(companyId: Id, s: FeeSource, delta: number, session: ClientSession): Promise<ResolvedSource> {
  if (s.kind === 'expense') {
    const e = await Expense.findOne({ _id: s.expenseId, companyId }).session(session).lean();
    if (!e) throw AppError.badRequest('Dépense introuvable');
    if (delta > 0 && e.status !== 'validated') throw new AppError(409, `Dépense ${e.number} : seule une dépense validée peut être incorporée`, 'SOURCE_NOT_VALIDATED');
    const used = (e as { importedMinor?: number }).importedMinor ?? 0; const label = `Dépense ${e.number}`;
    if (used + delta > e.amountMinor || used + delta < 0) throw full(label, e.amountMinor - used);
    const u = await Expense.updateOne({ _id: e._id, companyId, ...(used ? { importedMinor: used } : { $or: [{ importedMinor: null }, { importedMinor: 0 }] }) }, { $set: { importedMinor: used + delta } }, { session });
    if (!u.matchedCount) throw full(label, 0);
    return { kind: 'expense', expenseId: e._id, number: e.number, label: [e.categoryName ?? 'Dépense', e.beneficiary].filter(Boolean).join(' — ') };
  }
  const inv = await PurchaseInvoice.findOne({ _id: s.invoiceId, companyId }).session(session);
  if (!inv) throw AppError.badRequest('Facture d’achat introuvable');
  if (inv.status !== 'validated') throw new AppError(409, 'Seule une facture enregistrée définitivement peut être incorporée', 'SOURCE_NOT_VALIDATED');
  const line = (inv.lines as unknown as Line[]).find((l) => String(l._id) === String(s.lineId));
  if (!line) throw AppError.badRequest('Ligne de facture inconnue');
  const goods = line.stockable ?? (!!line.productId && !!(await Product.exists({ _id: line.productId, companyId, kind: 'product' }).session(session)));
  if (goods) throw new AppError(409, `« ${line.designation} » est une marchandise : sa valeur entre déjà dans le coût par sa réception`, 'SOURCE_IS_GOODS');
  const part = s.part ?? 'ht'; const field = part === 'ht' ? 'importedMinor' : 'importedVatMinor'; const max = part === 'ht' ? htOf(line) : vatOf(line);
  const used = line[field] ?? 0; const label = `Facture ${inv.number}, « ${line.designation} »${part === 'vat' ? ' (TVA)' : ''}`;
  if (used + delta > max || used + delta < 0) throw full(label, max - used);
  line[field] = used + delta; inv.markModified('lines'); inv.increment(); await inv.save({ session });
  return { kind: 'purchase_invoice', invoiceId: inv._id, lineId: line._id, part, number: inv.number!, label: `${inv.supplier?.name ?? ''} — ${line.designation}`, supplierId: inv.supplierId };
}

/** Lignes de factures non stockables et dépenses validées ayant encore un montant à incorporer. */
export async function sources(companyId: Id, f: { q?: string | undefined }, withExpenses = false) {
  const rx = f.q ? new RegExp(escapeRegex(f.q), 'i') : null;
  const [invoices, expenses] = await Promise.all([
    PurchaseInvoice.find({ companyId, status: 'validated', ...(rx && { $or: [{ number: rx }, { supplierInvoiceNumber: rx }, { 'supplier.name': rx }, { 'lines.designation': rx }] }) }).sort({ invoiceDate: -1 }).limit(200).lean(),
    withExpenses ? Expense.find({ companyId, status: 'validated', ...(rx && { $or: [{ number: rx }, { beneficiary: rx }, { categoryName: rx }] }) }).sort({ date: -1 }).limit(100).lean() : [],
  ]);
  const ids = invoices.flatMap((i) => i.lines.map((l) => l.productId)).filter(Boolean);
  const products = new Set((await Product.find({ companyId, _id: { $in: ids }, kind: 'product' }).select('_id').lean()).map((p) => String(p._id)));
  const items = [];
  for (const i of invoices) for (const l of i.lines as unknown as Line[]) {
    if (l.stockable ?? products.has(String(l.productId))) continue;
    const availableHtMinor = htOf(l) - (l.importedMinor ?? 0); const availableVatMinor = vatOf(l) - (l.importedVatMinor ?? 0);
    if (availableHtMinor <= 0 && availableVatMinor <= 0) continue;
    items.push({ kind: 'purchase_invoice' as const, invoiceId: String(i._id), lineId: String(l._id), number: i.number!, supplierInvoiceNumber: i.supplierInvoiceNumber, party: i.supplier?.name ?? '', designation: l.designation, date: i.invoiceDate, htMinor: htOf(l), availableHtMinor, availableVatMinor });
  }
  for (const e of expenses) {
    const available = e.amountMinor - ((e as { importedMinor?: number }).importedMinor ?? 0);
    if (available > 0) items.push({ kind: 'expense' as const, expenseId: String(e._id), number: e.number, party: e.beneficiary ?? '', designation: e.categoryName ?? 'Dépense', date: e.date, htMinor: e.amountMinor, availableHtMinor: available, availableVatMinor: 0 });
  }
  return { items: items.slice(0, 200) };
}

/** Dossiers ayant incorporé une facture ou une dépense (affichage depuis la source). */
export async function dossiersUsing(companyId: Id, f: { invoiceId?: Id | string; expenseId?: Id | string }) {
  const filter = f.invoiceId ? { 'charges.source.invoiceId': f.invoiceId } : { 'charges.source.expenseId': f.expenseId };
  return (await ImportFile.find({ companyId, ...filter }).select('number status').lean()).map((d) => ({ id: String(d._id), number: d.number, status: d.status }));
}
