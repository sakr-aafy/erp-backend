/**
 * Règlements fournisseurs, avances et chèques.
 *
 * - Un règlement garde SON taux ; la dette qu'il éteint reste valorisée au taux comptable de chaque facture ; l'écart est le
 *   change réalisé (positif = perte), les frais bancaires sont à part. Rien de tout cela n'entre dans le coût du stock.
 * - La part non affectée est une AVANCE (compte d'avances), imputable ensuite sur des factures du même fournisseur et de la même devise.
 * - Chèque : la dette est réglée à la remise (compte « chèques à payer ») ; la banque n'est débitée qu'à l'encaissement ;
 *   rejet ou annulation rouvrent la dette par des opérations inverses, l'historique restant intact.
 */
import { z } from 'zod';
import { Types, type ClientSession, type HydratedDocument, type QueryFilter } from 'mongoose';
import { SupplierPayment, TreasuryAccount, liveAllocations, type SupplierPaymentDoc } from '../../models/finance.model.js';
import { PurchaseInvoice } from '../../models/logistics.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { User } from '../../models/user.model.js';
import { PAYMENT_METHODS } from '../../models/sales.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { ensureFinanceCounters } from '../../services/accounting.service.js';
import { allocateProportional } from '../../services/calculation.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { once, type Idem } from '../../services/idempotency.js';
import { rangeFilter } from '../sales/document.http.js';
import { supplierCurrency } from '../purchases/purchase.builder.js';
import { currencies, openBaseOf, openOf, rateFor, share, toBase, ttcOf, type Currencies } from '../purchases/purchase.money.js';
import { storeFile, removeFile, filePath } from '../expenses/file-storage.js';

type Id = Types.ObjectId; type Doc = HydratedDocument<SupplierPaymentDoc>;
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const rateZ = z.number().gt(0).max(1e6);
const dateZ = z.coerce.date();
export const paymentBody = z.object({
  supplierId: objectId, treasuryAccountId: objectId, method: z.enum(PAYMENT_METHODS), paidAt: dateZ.optional(), reference: z.string().trim().max(100).optional(), note: z.string().trim().max(300).optional(),
  /** Factures réglées (montants dans la devise de la facture). Vide : avance. */
  allocations: z.array(z.object({ purchaseInvoiceId: objectId, amountMinor: minor.min(1) }).strict()).max(100).default([]),
  /** Montant total du règlement ; absent : somme des affectations. L'excédent est une avance. */
  amountMinor: minor.min(1).optional(), currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: rateZ.optional(),
  /** Contre-valeur réellement débitée (devise de base, hors frais) si elle diffère de l'arrondi du taux. */
  debitedMinor: minor.min(1).optional(), bankFeesMinor: minor.optional(),
  cheque: z.object({ number: z.string().trim().min(1).max(40), bank: z.string().trim().max(80).optional(), issueDate: dateZ.optional(), dueDate: dateZ }).strict().optional(),
}).strict();
export const applyBody = z.object({ purchaseInvoiceId: objectId, amountMinor: minor.min(1), date: dateZ.optional() }).strict();
export const allocateBody = z.object({ allocations: z.array(z.object({ purchaseInvoiceId: objectId, amountMinor: minor.min(1) }).strict()).min(1).max(100), date: dateZ.optional() }).strict();
export const reasonBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const chequeBody = z.object({ status: z.enum(['deposited', 'cashed', 'rejected', 'cancelled']), date: dateZ.optional(), note: z.string().trim().max(300).optional(), exchangeRate: rateZ.optional(), debitedMinor: minor.min(1).optional(), bankFeesMinor: minor.optional() }).strict()
  .refine((v) => !['rejected', 'cancelled'].includes(v.status) || (v.note?.length ?? 0) >= 3, { path: ['note'], message: 'Motif obligatoire (3 caractères minimum)' });
type Body = z.infer<typeof paymentBody>;
export const CHEQUE_LABEL: Record<string, string> = { issued: 'Émis', deposited: 'Déposé', cashed: 'Encaissé', rejected: 'Rejeté', cancelled: 'Annulé' };

const active = liveAllocations;
export const availableOf = (p: { status: string; unallocatedMinor?: number | null; applications?: { amountMinor: number; status?: string | null }[] }) =>
  (p.status === 'active' ? (p.unallocatedMinor ?? 0) - active(p.applications ?? []).reduce((s, a) => s + a.amountMinor, 0) : 0);

export const dto = (p: SupplierPaymentDoc & { _id: Id; createdAt?: Date }) => {
  const foreign = p.foreignAmountMinor ?? p.amountMinor; const apps = p.applications ?? [];
  const fx = p.status === 'active' ? active(p.allocations).reduce((s, a) => s + (a.fxMinor ?? 0), 0) + active(apps).reduce((s, a) => s + (a.fxMinor ?? 0), 0) + (p.cheque?.cashedAmountMinor ? p.cheque.cashedAmountMinor - p.amountMinor : 0) : 0;
  return {
    id: p._id.toString(), number: p.number, supplierId: p.supplierId.toString(), supplierName: p.supplier?.name ?? null, treasuryAccountId: p.treasuryAccountId.toString(), amountMinor: p.amountMinor, method: p.method,
    currency: p.currency ?? null, exchangeRate: p.exchangeRate ?? null, foreignAmountMinor: foreign, bankFeesMinor: p.bankFeesMinor ?? 0, debitMinor: (p.cheque?.cashedAmountMinor ?? p.amountMinor) + (p.bankFeesMinor ?? 0),
    /** Affectations en vigueur : celles saisies avec le règlement (`allocatedMinor`) puis les imputations (`appliedMinor`). */
    allocatedMinor: active(p.allocations).reduce((s, a) => s + a.amountMinor, 0), unallocatedMinor: p.unallocatedMinor ?? 0, appliedMinor: active(apps).reduce((s, a) => s + a.amountMinor, 0), availableMinor: availableOf(p), isAdvance: (p.unallocatedMinor ?? 0) > 0, fxMinor: fx,
    paidAt: p.paidAt, reference: p.reference ?? null, note: p.note ?? null, status: p.status, cancelReason: p.cancelReason ?? null, importDossierId: p.importDossierId ? String(p.importDossierId) : null,
    allocations: p.allocations.map((a) => ({ purchaseInvoiceId: a.purchaseInvoiceId.toString(), number: a.number ?? null, amountMinor: a.amountMinor, baseAtInvoiceMinor: a.baseAtInvoiceMinor ?? a.amountMinor, basePaidMinor: a.basePaidMinor ?? a.amountMinor, fxMinor: a.fxMinor ?? 0,
      status: p.status !== 'active' || a.status === 'cancelled' ? 'cancelled' : 'active', cancelledByName: a.cancelledByName ?? null, cancelReason: a.cancelReason ?? (p.status !== 'active' ? p.cancelReason ?? null : null) })),
    applications: apps.map((a) => ({ id: (a as unknown as { _id: Id })._id.toString(), purchaseInvoiceId: a.purchaseInvoiceId.toString(), number: a.number ?? null, amountMinor: a.amountMinor, baseAtInvoiceMinor: a.baseAtInvoiceMinor ?? 0, baseAtAdvanceMinor: a.baseAtAdvanceMinor ?? 0, fxMinor: a.fxMinor ?? 0, date: a.date ?? null, status: a.status ?? 'active', userName: a.userName ?? null, cancelReason: a.cancelReason ?? null })),
    cheque: p.cheque?.number ? { number: p.cheque.number, bank: p.cheque.bank ?? null, issueDate: p.cheque.issueDate ?? null, dueDate: p.cheque.dueDate ?? null, depositedAt: p.cheque.depositedAt ?? null, cashedAt: p.cheque.cashedAt ?? null, cashedAmountMinor: p.cheque.cashedAmountMinor ?? null, status: p.cheque.status, statusLabel: CHEQUE_LABEL[p.cheque.status ?? 'issued'],
      history: (p.cheque.history ?? []).map((h) => ({ status: h.status, label: CHEQUE_LABEL[h.status ?? ''] ?? h.status, date: h.date, userName: h.userName ?? null, note: h.note ?? null, at: h.at })) } : null,
    attachments: (p.attachments ?? []).map((a) => ({ id: (a as unknown as { _id: Id })._id.toString(), name: a.originalName ?? '', size: a.size ?? 0 })),
    createdAt: p.createdAt,
  };
};

const past = (d: Date | undefined, label: string) => { const day = startOfDay(d ?? new Date()); if (day > startOfDay(new Date())) throw AppError.badRequest(`${label} dans le futur`); return day; };
const userName = async (userId: Id, session: ClientSession) => (await User.findById(userId).select('name').session(session).lean())?.name;
const paymentStatus = (ttc: number, paid: number): 'unpaid' | 'partial' | 'paid' => (paid <= 0 ? (ttc <= 0 ? 'paid' : 'unpaid') : paid >= ttc ? 'paid' : 'partial');
/** Débit réel en devise de base : saisi (écart d'arrondi toléré), sinon conversion au taux du paiement. */
function debited(c: Currencies, amount: number, currency: string, rate: number, typed: number | undefined) {
  const computed = toBase(c, amount, currency, rate);
  if (typed === undefined) return computed;
  if (currency === c.base && typed !== amount) throw AppError.badRequest('Pour un règlement en devise de base, le montant débité est le montant réglé (les frais se saisissent à part)');
  if (Math.abs(typed - computed) > Math.max(10, Math.round(computed * 0.005))) throw new AppError(422, `Montant débité incohérent avec le taux saisi (attendu environ ${computed})`, 'DEBIT_MISMATCH', { expectedMinor: computed });
  return typed;
}

/** Éteint (sign = 1) ou rouvre (sign = −1) la dette d'une facture. */
async function settle(companyId: Id, invoiceId: Id, amount: number, base: number, sign: 1 | -1, session: ClientSession) {
  const inv = await PurchaseInvoice.findOne({ _id: invoiceId, companyId }).session(session);
  if (!inv) throw AppError.conflict('Facture d’achat introuvable');
  const settled = (inv.settledBaseMinor ?? inv.paidMinor ?? 0) + sign * base; const paid = (inv.paidMinor ?? 0) + sign * amount;
  inv.set({ paidMinor: paid, settledBaseMinor: settled, paymentStatus: paymentStatus(inv.totals.totalTtcMinor ?? 0, paid) });
  inv.increment(); await inv.save({ session });
}
/** Facture réglable : validée, du fournisseur, dans la devise du règlement ; montant ≤ reste dû. */
async function payable(companyId: Id, supplierId: Id, invoiceId: string, currency: string | undefined, amount: number, c: Currencies, session: ClientSession) {
  const inv = await PurchaseInvoice.findOne({ _id: invoiceId, companyId }).session(session).lean();
  if (!inv || String(inv.supplierId) !== String(supplierId)) throw AppError.badRequest('Facture d’achat introuvable pour ce fournisseur');
  if (inv.status !== 'validated') throw AppError.conflict('Seules les factures d’achat validées se règlent');
  const cur = inv.currency ?? c.base;
  if (currency && cur !== currency) throw new AppError(409, `Facture ${inv.number} en ${cur} : un règlement ne couvre qu’une devise (${currency})`, 'CURRENCY_MISMATCH');
  const open = openOf(inv);
  if (amount > open) throw new AppError(409, `Facture ${inv.number} : montant supérieur au reste dû (${open})`, 'AMOUNT_EXCEEDED', { openMinor: open });
  return { inv, currency: cur, open, baseAtInvoice: amount === open ? openBaseOf(inv) : share(openBaseOf(inv), amount, open) };
}

export async function record(companyId: Id, userId: Id, b: Body, idem?: Idem) {
  const paidAt = past(b.paidAt, 'Date de règlement');
  const ids = b.allocations.map((a) => a.purchaseInvoiceId); if (new Set(ids).size !== ids.length) throw AppError.badRequest('Une facture ne peut apparaître qu’une fois dans les affectations');
  if (b.method === 'check' && !b.cheque) throw new AppError(422, 'Chèque : indiquez son numéro et sa date d’échéance', 'CHEQUE_REQUIRED');
  if (b.method !== 'check' && b.cheque) throw AppError.badRequest('Les informations de chèque ne concernent que le mode « chèque »');
  await ensureCounter(companyId, 'supplierPayment', paidAt); await ensureFinanceCounters(companyId);
  try {
    const r = await once(companyId, 'supplier-payment', idem, async (session) => {
      // Paiement autorisé quel que soit le statut du fournisseur : une dette ancienne reste à régler
      const sup = await Supplier.findOne({ _id: b.supplierId, companyId }).session(session).lean(); if (!sup) throw AppError.notFound('Fournisseur introuvable');
      const account = await TreasuryAccount.findOne({ _id: b.treasuryAccountId, companyId, isActive: true }).session(session).lean();
      if (!account) throw AppError.badRequest('Compte de trésorerie introuvable ou inactif');
      if (b.method === 'check' && account.type !== 'bank') throw AppError.badRequest('Un chèque se tire sur un compte bancaire');
      const c = await currencies(companyId, session);
      let currency = b.currency; const open: Awaited<ReturnType<typeof payable>>[] = [];
      for (const a of b.allocations) { const x = await payable(companyId, sup._id, a.purchaseInvoiceId, currency, a.amountMinor, c, session); currency ??= x.currency; open.push(x); }
      currency ??= supplierCurrency(sup, c.base); c.assert(currency);
      const allocated = b.allocations.reduce((s, a) => s + a.amountMinor, 0); const amount = b.amountMinor ?? allocated;
      if (!amount) throw AppError.badRequest('Montant du règlement requis');
      if (allocated > amount) throw new AppError(422, 'Les affectations dépassent le montant du règlement', 'AMOUNT_EXCEEDED');
      const rate = rateFor(c, currency, b.exchangeRate, 'réellement appliqué à ce paiement');
      const principal = debited(c, amount, currency, rate, b.debitedMinor);
      const parts = allocateProportional(principal, [...b.allocations.map((a) => a.amountMinor), amount - allocated]);
      const allocations = b.allocations.map((a, k) => ({ purchaseInvoiceId: open[k]!.inv._id, number: open[k]!.inv.number ?? undefined, amountMinor: a.amountMinor, baseAtInvoiceMinor: open[k]!.baseAtInvoice, basePaidMinor: parts[k]!, fxMinor: parts[k]! - open[k]!.baseAtInvoice }));
      const unallocated = amount - allocated;
      const number = await nextDocumentNumber(companyId, 'supplierPayment', session, paidAt);
      let cheque: Record<string, unknown> | undefined;
      if (b.cheque) {
        const issueDate = past(b.cheque.issueDate ?? paidAt, 'Date d’émission du chèque'); const dueDate = startOfDay(b.cheque.dueDate);
        if (dueDate < issueDate) throw AppError.badRequest('L’échéance du chèque précède sa date d’émission');
        cheque = { number: b.cheque.number, bank: b.cheque.bank ?? account.bankName ?? account.name, issueDate, dueDate, status: 'issued', history: [{ status: 'issued', date: issueDate, userId, userName: await userName(userId, session), at: new Date() }] };
      }
      const [p] = await SupplierPayment.create([{ companyId, number, supplierId: sup._id, supplier: { name: sup.name }, treasuryAccountId: account._id, method: b.method, paidAt, reference: b.reference ?? b.cheque?.number, note: b.note,
        currency, exchangeRate: rate, foreignAmountMinor: amount, amountMinor: principal, bankFeesMinor: b.cheque ? 0 : b.bankFeesMinor ?? 0, allocations, unallocatedMinor: unallocated, unallocatedBaseMinor: parts[b.allocations.length]!, ...(cheque && { cheque }), createdBy: userId }] as never[], { session });
      for (const a of allocations) await settle(companyId, a.purchaseInvoiceId as Id, a.amountMinor, a.baseAtInvoiceMinor, 1, session);
      const settled = allocations.reduce((s, a) => s + a.baseAtInvoiceMinor, 0);
      if (settled) await Supplier.updateOne({ _id: sup._id, companyId }, { $inc: { balanceMinor: -settled } }, { session });
      await emitDomainEvent('supplierPayment.recorded', { companyId, documentId: p!._id as Id, session, userId, documentNumber: number });
      return p!._id as Id;
    });
    return { ...(await get(companyId, r.id.toString())), replayed: r.replayed };
  } catch (e) {
    if ((e as { code?: number; keyPattern?: Record<string, unknown> }).code === 11000 && (e as { keyPattern?: Record<string, unknown> }).keyPattern?.['cheque.number']) throw new AppError(409, 'Ce numéro de chèque est déjà utilisé sur ce compte', 'DUPLICATE_CHEQUE');
    throw e;
  }
}

async function own(companyId: Id, id: string, session: ClientSession): Promise<Doc> {
  const p = await SupplierPayment.findOne({ _id: id, companyId }).session(session); if (!p) throw AppError.notFound('Règlement introuvable'); return p;
}

/** Impute une part du disponible sur une facture du même fournisseur et de la même devise (aucun mouvement de trésorerie). */
async function applyOne(companyId: Id, userId: Id, p: Doc, b: { purchaseInvoiceId: string; amountMinor: number }, date: Date, session: ClientSession) {
  const available = availableOf(p);
  if (b.amountMinor > available) throw new AppError(409, `Avance ${p.number} : montant supérieur au disponible (${available})`, 'ADVANCE_EXCEEDED', { availableMinor: available });
  const c = await currencies(companyId, session); const currency = p.currency ?? c.base;
  const x = await payable(companyId, p.supplierId, b.purchaseInvoiceId, currency, b.amountMinor, c, session);
  const used = active(p.applications); const usedAmount = used.reduce((s, a) => s + a.amountMinor, 0); const usedBase = used.reduce((s, a) => s + (a.baseAtAdvanceMinor ?? 0), 0);
  // Valeur historique de l'avance : au taux du paiement, la dernière imputation emportant le reliquat
  const baseAtAdvance = b.amountMinor === available ? (p.unallocatedBaseMinor ?? 0) - usedBase : share((p.unallocatedBaseMinor ?? 0) - usedBase, b.amountMinor, (p.unallocatedMinor ?? 0) - usedAmount);
  const appId = new Types.ObjectId();
  p.applications.push({ _id: appId, purchaseInvoiceId: x.inv._id, number: x.inv.number, amountMinor: b.amountMinor, baseAtInvoiceMinor: x.baseAtInvoice, baseAtAdvanceMinor: baseAtAdvance, fxMinor: baseAtAdvance - x.baseAtInvoice, date, status: 'active', userId, userName: await userName(userId, session) } as never);
  p.increment(); await p.save({ session });
  await settle(companyId, x.inv._id, b.amountMinor, x.baseAtInvoice, 1, session);
  await Supplier.updateOne({ _id: p.supplierId, companyId }, { $inc: { balanceMinor: -x.baseAtInvoice } }, { session });
  await emitDomainEvent('supplierAdvance.applied', { companyId, documentId: appId, session, userId, documentNumber: p.number, payload: { paymentId: String(p._id) } });
}
/** Affecte le disponible d'un règlement à une ou plusieurs factures, en une transaction. */
export async function allocate(companyId: Id, userId: Id, id: string, b: z.infer<typeof allocateBody>, idem?: Idem, scope = 'advance-allocate') {
  const date = past(b.date, 'Date d’imputation'); await ensureFinanceCounters(companyId);
  if (new Set(b.allocations.map((a) => a.purchaseInvoiceId)).size !== b.allocations.length) throw AppError.badRequest('Une facture ne peut apparaître qu’une fois dans les affectations');
  const r = await once(companyId, `${scope}:${id}`, idem, async (session) => {
    const p = await own(companyId, id, session);
    if (p.status !== 'active') throw AppError.conflict('Ce règlement est annulé ou rejeté : son avance n’est plus disponible');
    const total = b.allocations.reduce((s, a) => s + a.amountMinor, 0); const available = availableOf(p);
    if (total > available) throw new AppError(409, `Avance ${p.number} : montant supérieur au disponible (${available})`, 'ADVANCE_EXCEEDED', { availableMinor: available });
    for (const a of b.allocations) await applyOne(companyId, userId, p, a, date, session);
    return p._id as Id;
  });
  return { ...(await get(companyId, id)), replayed: r.replayed };
}
export const apply = (companyId: Id, userId: Id, id: string, b: z.infer<typeof applyBody>, idem?: Idem) =>
  allocate(companyId, userId, id, { allocations: [{ purchaseInvoiceId: b.purchaseInvoiceId, amountMinor: b.amountMinor }], ...(b.date && { date: b.date }) }, idem, 'advance-apply');

/** Annule une affectation saisie avec le règlement : la facture se rouvre, le montant devient disponible (aucun mouvement de trésorerie). */
export async function cancelAllocation(companyId: Id, userId: Id, id: string, purchaseInvoiceId: string, reason: string) {
  await ensureFinanceCounters(companyId);
  await withTransaction(async (session) => {
    const p = await own(companyId, id, session);
    if (p.status !== 'active') throw AppError.conflict('Ce règlement est annulé ou rejeté');
    const a = p.allocations.find((x) => String(x.purchaseInvoiceId) === purchaseInvoiceId);
    if (!a) throw AppError.notFound('Affectation introuvable'); if (a.status === 'cancelled') throw AppError.conflict('Affectation déjà annulée');
    const baseAtInvoice = a.baseAtInvoiceMinor ?? a.amountMinor;
    a.status = 'cancelled'; a.cancelledAt = new Date(); a.cancelledBy = userId; a.cancelledByName = await userName(userId, session); a.cancelReason = reason;
    // Le montant payé redevient disponible, à sa valeur au taux du paiement
    p.unallocatedMinor = (p.unallocatedMinor ?? 0) + a.amountMinor; p.unallocatedBaseMinor = (p.unallocatedBaseMinor ?? 0) + (a.basePaidMinor ?? a.amountMinor);
    p.increment(); await p.save({ session });
    await settle(companyId, a.purchaseInvoiceId, a.amountMinor, baseAtInvoice, -1, session);
    await Supplier.updateOne({ _id: p.supplierId, companyId }, { $inc: { balanceMinor: baseAtInvoice } }, { session });
    await emitDomainEvent('supplierAllocation.cancelled', { companyId, documentId: new Types.ObjectId(), session, userId, documentNumber: p.number, payload: { paymentId: String(p._id), purchaseInvoiceId } });
  });
  return get(companyId, id);
}
/** Annule une imputation : la facture se rouvre, l'avance redevient disponible ; l'imputation reste dans l'historique. */
async function unapply(companyId: Id, userId: Id, p: Doc, appId: string, reason: string, session: ClientSession) {
  const a = p.applications.find((x) => String((x as unknown as { _id: Id })._id) === appId);
  if (!a) throw AppError.notFound('Imputation introuvable'); if (a.status === 'cancelled') throw AppError.conflict('Imputation déjà annulée');
  a.status = 'cancelled'; a.cancelledAt = new Date(); a.cancelReason = reason;
  await settle(companyId, a.purchaseInvoiceId, a.amountMinor, a.baseAtInvoiceMinor ?? 0, -1, session);
  await Supplier.updateOne({ _id: p.supplierId, companyId }, { $inc: { balanceMinor: a.baseAtInvoiceMinor ?? 0 } }, { session });
  p.increment(); await p.save({ session });
  await emitDomainEvent('supplierAdvance.cancelled', { companyId, documentId: new Types.ObjectId(appId), session, userId, documentNumber: p.number, payload: { paymentId: String(p._id) } });
}
export async function cancelApplication(companyId: Id, userId: Id, id: string, appId: string, reason: string) {
  await ensureFinanceCounters(companyId);
  await withTransaction(async (session) => unapply(companyId, userId, await own(companyId, id, session), appId, reason, session));
  return get(companyId, id);
}

/** Rouvre les dettes d'un règlement annulé ou rejeté et passe les opérations inverses (l'historique reste). */
async function reverse(companyId: Id, userId: Id, p: Doc, status: 'cancelled' | 'rejected', reason: string, session: ClientSession) {
  p.set({ status, cancelledAt: new Date(), cancelledBy: userId, cancelReason: reason });
  p.increment(); await p.save({ session });
  const kept = active([...p.allocations]);
  for (const a of kept) await settle(companyId, a.purchaseInvoiceId, a.amountMinor, a.baseAtInvoiceMinor ?? a.amountMinor, -1, session);
  const settled = kept.reduce((s, a) => s + (a.baseAtInvoiceMinor ?? a.amountMinor), 0);
  if (settled) await Supplier.updateOne({ _id: p.supplierId, companyId }, { $inc: { balanceMinor: settled } }, { session });
  await emitDomainEvent('supplierPayment.cancelled', { companyId, documentId: p._id as Id, session, userId, documentNumber: p.number }); // lève 409 si le mouvement est rapproché → tout est annulé
}
export async function cancel(companyId: Id, userId: Id, id: string, reason: string) {
  await ensureFinanceCounters(companyId);
  await withTransaction(async (session) => {
    const p = await own(companyId, id, session);
    if (p.status !== 'active') throw AppError.conflict('Règlement introuvable ou déjà annulé');
    if (active(p.applications).length) throw new AppError(409, 'Cette avance est imputée : annulez d’abord ses imputations', 'ADVANCE_APPLIED');
    if (p.cheque?.status === 'cashed') throw new AppError(409, 'Chèque encaissé : il ne s’annule pas ; enregistrez un rejet bancaire le cas échéant', 'CHEQUE_CASHED');
    if (p.cheque?.number) { p.cheque.status = 'cancelled'; p.cheque.history.push({ status: 'cancelled', date: startOfDay(new Date()), userId, userName: await userName(userId, session), note: reason, at: new Date() }); }
    await reverse(companyId, userId, p, 'cancelled', reason, session);
  });
  return get(companyId, id);
}

const NEXT: Record<string, string[]> = { issued: ['deposited', 'cashed', 'rejected', 'cancelled'], deposited: ['cashed', 'rejected', 'cancelled'], cashed: ['rejected'] };
export async function chequeAction(companyId: Id, userId: Id, id: string, b: z.infer<typeof chequeBody>, idem?: Idem) {
  const date = past(b.date, 'Date'); await ensureFinanceCounters(companyId);
  const r = await once(companyId, `cheque:${id}`, idem, async (session) => {
    const p = await own(companyId, id, session);
    const ch = p.cheque; if (!ch?.number) throw AppError.badRequest('Ce règlement n’est pas un chèque');
    if (p.status !== 'active' || !(NEXT[ch.status!] ?? []).includes(b.status)) throw new AppError(409, `Chèque ${CHEQUE_LABEL[ch.status!]!.toLowerCase()} : passage à « ${CHEQUE_LABEL[b.status]!.toLowerCase()} » impossible`, 'CHEQUE_TRANSITION');
    if (date < startOfDay(ch.issueDate!)) throw AppError.badRequest('Date antérieure à l’émission du chèque');
    const entry = { status: b.status, date, userId, userName: await userName(userId, session), note: b.note, at: new Date() };
    if (b.status === 'deposited') { ch.status = 'deposited'; ch.depositedAt = date; ch.history.push(entry); p.increment(); await p.save({ session }); }
    else if (b.status === 'cashed') {
      const c = await currencies(companyId, session); const currency = p.currency ?? c.base;
      const rate = currency === c.base ? 1 : rateFor(c, currency, b.exchangeRate ?? p.exchangeRate ?? undefined, 'appliqué à l’encaissement');
      ch.cashedAmountMinor = currency === c.base ? p.amountMinor : debited(c, p.foreignAmountMinor ?? p.amountMinor, currency, rate, b.debitedMinor);
      ch.status = 'cashed'; ch.cashedAt = date; ch.history.push(entry); p.bankFeesMinor = b.bankFeesMinor ?? 0; p.increment(); await p.save({ session });
      await emitDomainEvent('supplierCheque.cashed', { companyId, documentId: p._id as Id, session, userId, documentNumber: p.number });
    } else {
      if (b.status === 'cancelled' && active(p.applications).length) throw new AppError(409, 'Cette avance est imputée : annulez d’abord ses imputations', 'ADVANCE_APPLIED');
      // Rejet bancaire : les imputations de l'avance tombent avec le chèque
      for (const a of active(p.applications)) await unapply(companyId, userId, p, String((a as unknown as { _id: Id })._id), `Chèque ${ch.number} rejeté : ${b.note}`, session);
      ch.status = b.status; ch.history.push(entry);
      await reverse(companyId, userId, p, b.status, b.note!, session);
    }
    return p._id as Id;
  });
  return { ...(await get(companyId, id)), replayed: r.replayed };
}

export interface PaymentFilter { accountId?: string | undefined; supplierId?: string | undefined; status?: string | undefined; method?: string | undefined; chequeStatus?: string | undefined; currency?: string | undefined; advances?: boolean | undefined; q?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number }
export async function list(companyId: Id, f: PaymentFilter) {
  const filter: QueryFilter<SupplierPaymentDoc> = { companyId }; if (f.supplierId) filter.supplierId = new Types.ObjectId(f.supplierId) as never; if (f.status) filter.status = f.status as never; const r = rangeFilter(f.from, f.to); if (r) filter.paidAt = r;
  if (f.accountId) filter.treasuryAccountId = new Types.ObjectId(f.accountId) as never;
  if (f.method) filter.method = f.method as never; if (f.chequeStatus) filter['cheque.status'] = f.chequeStatus as never; if (f.currency) filter.currency = f.currency.toUpperCase() as never;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { reference: rx }, { 'supplier.name': rx }, { 'cheque.number': rx }]; }
  // Avances disponibles : part non affectée supérieure aux imputations actives
  if (f.advances) Object.assign(filter, { status: 'active', $expr: { $gt: [{ $ifNull: ['$unallocatedMinor', 0] }, { $sum: { $map: { input: { $filter: { input: { $ifNull: ['$applications', []] }, as: 'a', cond: { $ne: ['$$a.status', 'cancelled'] } } }, as: 'x', in: '$$x.amountMinor' } } }] } });
  const [items, total, totals] = await Promise.all([SupplierPayment.find(filter).sort(f.chequeStatus ? { 'cheque.dueDate': 1, _id: 1 } : { paidAt: -1, _id: -1 }).skip((f.page - 1) * f.limit).limit(f.limit).lean(), SupplierPayment.countDocuments(filter), totalsOf(companyId, { ...filter, companyId })]);
  return { items: items.map((p) => dto(p as never)), total, page: f.page, limit: f.limit, totals };
}
/** Totaux de TOUT le résultat filtré, par devise (jamais additionnés entre elles). Annulés et rejetés sont comptés à part. */
async function totalsOf(companyId: Id, match: QueryFilter<SupplierPaymentDoc>) {
  const c = await currencies(companyId);
  const active = { $eq: [{ $ifNull: ['$status', 'active'] }, 'active'] };
  const waiting = { $and: [active, { $ne: [{ $ifNull: ['$cheque.number', null] }, null] }, { $ne: ['$cheque.status', 'cashed'] }] };
  const amount = { $ifNull: ['$foreignAmountMinor', '$amountMinor'] };
  const when = (cond: object, value: unknown) => ({ $sum: { $cond: [cond, value, 0] } });
  const rows = await SupplierPayment.aggregate<{ _id: string; count: number; amount: number; pending: number; excludedCount: number }>([{ $match: match as never },
    { $group: { _id: { $ifNull: ['$currency', c.base] }, count: when(active, 1), amount: when(active, amount), pending: when(waiting, amount), excludedCount: when({ $not: [active] }, 1) } }, { $sort: { _id: 1 } }]);
  return { baseCurrency: c.base, excludedCount: rows.reduce((s, r) => s + r.excludedCount, 0),
    byCurrency: rows.filter((r) => r.count).map((r) => ({ currency: r._id, count: r.count, amountMinor: r.amount, pendingChequesMinor: r.pending, cashedMinor: r.amount - r.pending })) };
}
export async function get(companyId: Id, id: string) { const p = await SupplierPayment.findOne({ _id: id, companyId }).lean(); if (!p) throw AppError.notFound('Règlement introuvable'); return dto(p as never); }
/** Factures ouvertes d'un fournisseur (saisie d'un règlement ou d'une imputation). */
export async function openInvoices(companyId: Id, supplierId: string, currency?: string) {
  const c = await currencies(companyId);
  const list = await PurchaseInvoice.find({ companyId, supplierId, status: 'validated', paymentStatus: { $ne: 'paid' } }).sort({ dueDate: 1, invoiceDate: 1 }).limit(300).lean();
  return { items: list.map((i) => ({ id: String(i._id), number: i.number ?? null, supplierInvoiceNumber: i.supplierInvoiceNumber, invoiceDate: i.invoiceDate, dueDate: i.dueDate ?? i.invoiceDate, currency: i.currency ?? c.base, exchangeRate: i.exchangeRate ?? 1, totalMinor: ttcOf(i), openMinor: openOf(i), openBaseMinor: openBaseOf(i) }))
    .filter((i) => i.openMinor > 0 && (!currency || i.currency === currency)) };
}

/** Synthèse des paiements d'un fournisseur : montants par devise (jamais additionnés entre eux), dettes ouvertes, factures réglées. */
export async function summary(companyId: Id, supplierId: string) {
  const supplier = await Supplier.findOne({ _id: supplierId, companyId }).select('name balanceMinor').lean(); if (!supplier) throw AppError.notFound('Fournisseur introuvable');
  const c = await currencies(companyId);
  const [payments, invoices] = await Promise.all([SupplierPayment.find({ companyId, supplierId: supplier._id, status: 'active' }).lean(), PurchaseInvoice.find({ companyId, supplierId: supplier._id, status: 'validated' }).select('totals paidMinor settledBaseMinor base currency paymentStatus').lean()]);
  const by = new Map<string, { currency: string; count: number; paidMinor: number; allocatedMinor: number; availableMinor: number; pendingChequesMinor: number; openDebtMinor: number }>();
  const row = (currency: string) => by.get(currency) ?? (by.set(currency, { currency, count: 0, paidMinor: 0, allocatedMinor: 0, availableMinor: 0, pendingChequesMinor: 0, openDebtMinor: 0 }), by.get(currency)!);
  for (const p of payments) { const r = row(p.currency ?? c.base); const amount = p.foreignAmountMinor ?? p.amountMinor; const available = availableOf(p); r.count++; r.paidMinor += amount; r.availableMinor += available; r.allocatedMinor += amount - available; if (p.cheque?.number && p.cheque.status !== 'cashed') r.pendingChequesMinor += amount; }
  for (const i of invoices) { const open = openOf(i); if (open > 0) row(i.currency ?? c.base).openDebtMinor += open; }
  const of = (k: string) => invoices.filter((i) => i.paymentStatus === k).length;
  return { supplierId, supplierName: supplier.name, balanceMinor: supplier.balanceMinor ?? 0, baseCurrency: c.base, byCurrency: [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency)), paidInvoices: of('paid'), partialInvoices: of('partial'), unpaidInvoices: of('unpaid') };
}
/** Historique des affectations d'un fournisseur (saisies avec le paiement et ultérieures), annulées comprises. */
export async function allocationHistory(companyId: Id, supplierId: string, q: { page: number; limit: number }) {
  const sid = new Types.ObjectId(supplierId);
  const rows = await SupplierPayment.aggregate<{ items: { _id: Id; number: string; status: string; currency?: string; line: { _id?: Id; purchaseInvoiceId: Id; number?: string; amountMinor: number; status?: string; date?: Date; userName?: string; cancelReason?: string; initial: boolean } }[]; total: { n: number }[] }>([
    { $match: { companyId, supplierId: sid } },
    { $project: { number: 1, status: 1, currency: 1, line: { $concatArrays: [
      { $map: { input: { $ifNull: ['$allocations', []] }, as: 'a', in: { $mergeObjects: ['$$a', { initial: true, date: '$paidAt' }] } } },
      { $map: { input: { $ifNull: ['$applications', []] }, as: 'a', in: { $mergeObjects: ['$$a', { initial: false }] } } }] } } },
    { $unwind: '$line' }, { $sort: { 'line.date': -1, _id: -1, 'line.purchaseInvoiceId': 1 } },
    { $facet: { items: [{ $skip: (q.page - 1) * q.limit }, { $limit: q.limit }], total: [{ $count: 'n' }] } },
  ]);
  return { items: (rows[0]?.items ?? []).map((x) => ({ id: String(x.line._id ?? x.line.purchaseInvoiceId), paymentId: String(x._id), paymentNumber: x.number, invoiceId: String(x.line.purchaseInvoiceId), invoiceNumber: x.line.number ?? null, amountMinor: x.line.amountMinor, currency: x.currency ?? null, date: x.line.date ?? null, initial: x.line.initial,
    status: x.status !== 'active' || x.line.status === 'cancelled' ? 'cancelled' : 'active', userName: x.line.userName ?? null, cancelReason: x.line.cancelReason ?? null })), total: rows[0]?.total[0]?.n ?? 0, page: q.page, limit: q.limit };
}

// ---------- Justificatifs ----------
export async function addAttachment(companyId: Id, id: string, file: { originalname: string; buffer: Buffer; size: number }) {
  const cur = await get(companyId, id); if (cur.attachments.length >= 10) throw AppError.conflict('10 justificatifs maximum');
  const f = await storeFile(companyId, 'supplier-payments', file);
  const u = await SupplierPayment.updateOne({ _id: id, companyId }, { $push: { attachments: { originalName: f.originalName, storedName: f.storedName, ext: f.ext, size: f.size, uploadedAt: new Date() } } });
  if (!u.matchedCount) { await removeFile(companyId, 'supplier-payments', f.storedName); throw AppError.notFound('Règlement introuvable'); }
  return get(companyId, id);
}
export async function attachmentFile(companyId: Id, id: string, attId: string) {
  const p = await SupplierPayment.findOne({ _id: id, companyId }).lean(); const a = p?.attachments.find((x) => String((x as unknown as { _id: Id })._id) === attId);
  if (!a?.storedName) throw AppError.notFound('Justificatif introuvable');
  return { path: filePath(companyId, 'supplier-payments', a.storedName), name: a.originalName ?? 'justificatif' };
}
