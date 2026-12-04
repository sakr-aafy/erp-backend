/**
 * Encaissements clients, avec ou sans facture.
 *
 * - L'encaissement est l'opération d'argent : lui seul crée un mouvement de trésorerie, une seule fois.
 * - Une affectation éteint tout ou partie d'une facture du même client (à la saisie ou plus tard) ; elle ne déplace aucun argent.
 *   Reçu = affecté + disponible ; le disponible n'est jamais négatif.
 * - Chèque : la facture est réglée à la réception (« chèques à encaisser ») ; la banque n'est créditée qu'à l'encaissement ;
 *   rejet ou annulation rouvrent les factures par des opérations inverses, l'historique restant intact.
 * - Rien n'est supprimé : annulations motivées et tracées.
 */
import { z } from 'zod';
import { Types, type ClientSession, type HydratedDocument, type QueryFilter } from 'mongoose';
import { Invoice, Payment, PAYMENT_METHODS, type InvoiceDoc, type PaymentDoc } from '../../models/sales.model.js';
import { TreasuryAccount } from '../../models/finance.model.js';
import { Customer } from '../../models/customer.model.js';
import { User } from '../../models/user.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { ensureFinanceCounters } from '../../services/accounting.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { once, type Idem } from '../../services/idempotency.js';
import { rangeFilter } from '../sales/document.http.js';
import { ALLOCATED_EXPR, activeLines, allocatedOf, availableOf, byInvoice, linesOf, openLines, type ReceiptLine } from './receipt.lines.js';

type Id = Types.ObjectId; type Doc = HydratedDocument<PaymentDoc>; type Lean = PaymentDoc & { _id: Id; createdAt?: Date };
type Inv = InvoiceDoc & { _id: Id };
const money = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const dateZ = z.coerce.date();
const allocationZ = z.object({ invoiceId: objectId, amountMinor: money }).strict();
export const chequeInfo = z.object({ number: z.string().trim().min(1).max(40), bank: z.string().trim().max(80).optional(), issueDate: dateZ.optional(), dueDate: dateZ }).strict();
export const receiptBody = z.object({
  customerId: objectId, treasuryAccountId: objectId, amountMinor: money, method: z.enum(PAYMENT_METHODS), paidAt: dateZ.optional(), reference: z.string().trim().max(100).optional(), note: z.string().trim().max(300).optional(),
  /** Factures réglées dès la saisie ; vide : encaissement à affecter plus tard. */
  allocations: z.array(allocationZ).max(100).default([]), cheque: chequeInfo.optional(),
}).strict();
export const allocateBody = z.object({ allocations: z.array(allocationZ).min(1).max(100), date: dateZ.optional() }).strict();
export const reasonBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const chequeBody = z.object({ status: z.enum(['deposited', 'cashed', 'rejected', 'cancelled']), date: dateZ.optional(), note: z.string().trim().max(300).optional(), treasuryAccountId: objectId.optional() }).strict()
  .refine((v) => !['rejected', 'cancelled'].includes(v.status) || (v.note?.length ?? 0) >= 3, { path: ['note'], message: 'Motif obligatoire (3 caractères minimum)' });
export const CHEQUE_LABEL: Record<string, string> = { received: 'Reçu', deposited: 'Déposé', cashed: 'Encaissé', rejected: 'Rejeté', cancelled: 'Annulé' };
export interface ReceiptInput { customerId: string; treasuryAccountId?: string | undefined; amountMinor: number; method: string; paidAt?: Date | undefined; reference?: string | undefined; note?: string | undefined;
  allocations: { invoiceId: string; amountMinor: number }[]; cheque?: z.infer<typeof chequeInfo> | undefined }

// ---------- Lecture ----------
type Names = { customers: Map<string, string>; invoices: Map<string, string>; accounts: Map<string, string> };
async function namesFor(companyId: Id, list: Lean[]): Promise<Names> {
  const cust = [...new Set(list.filter((p) => !p.customer?.name).map((p) => String(p.customerId)))];
  const inv = [...new Set(list.flatMap((p) => linesOf(p).filter((l) => !l.number).map((l) => String(l.invoiceId))))];
  const acc = [...new Set(list.map((p) => (p.treasuryAccountId ? String(p.treasuryAccountId) : '')).filter(Boolean))];
  const [c, i, a] = await Promise.all([
    cust.length ? Customer.find({ companyId, _id: { $in: cust } }).select('name').lean() : [], inv.length ? Invoice.find({ companyId, _id: { $in: inv } }).select('number').lean() : [],
    acc.length ? TreasuryAccount.find({ companyId, _id: { $in: acc } }).select('name').lean() : []]);
  return { customers: new Map(c.map((x) => [String(x._id), x.name])), invoices: new Map(i.map((x) => [String(x._id), x.number ?? ''])), accounts: new Map(a.map((x) => [String(x._id), x.name])) };
}
const NO_NAMES: Names = { customers: new Map(), invoices: new Map(), accounts: new Map() };
export function dto(p: Lean, names: Names = NO_NAMES, forInvoice?: string) {
  const lines = linesOf(p).map((l) => ({ id: String(l._id), invoiceId: String(l.invoiceId), number: l.number ?? names.invoices.get(String(l.invoiceId)) ?? null, amountMinor: l.amountMinor, date: l.date ?? p.paidAt,
    initial: l.initial !== false, status: p.status !== 'active' || l.status === 'cancelled' ? 'cancelled' : 'active', userName: l.userName ?? null, cancelledAt: l.cancelledAt ?? null, cancelledByName: l.cancelledByName ?? null,
    cancelReason: l.cancelReason ?? (p.status !== 'active' ? p.cancelReason ?? null : null) }));
  const ch = p.cheque;
  return {
    id: p._id.toString(), number: p.number ?? null, customerId: p.customerId.toString(), customerName: p.customer?.name ?? names.customers.get(String(p.customerId)) ?? null,
    treasuryAccountId: p.treasuryAccountId?.toString() ?? null, accountName: p.treasuryAccountId ? names.accounts.get(String(p.treasuryAccountId)) ?? null : null,
    amountMinor: p.amountMinor, allocatedMinor: allocatedOf(p), availableMinor: availableOf(p), method: p.method, paidAt: p.paidAt, reference: p.reference ?? null, note: p.note ?? null,
    status: p.status, cancelReason: p.cancelReason ?? null, cancelledAt: p.cancelledAt ?? null, createdAt: p.createdAt,
    /** Première facture affectée (écrans historiques d'une facture). */
    invoiceId: lines[0]?.invoiceId ?? null,
    ...(forInvoice && { invoiceAmountMinor: lines.filter((l) => l.invoiceId === forInvoice && l.status === 'active').reduce((s, l) => s + l.amountMinor, 0) }),
    allocations: lines,
    /** Chèque non encore encaissé : l'argent n'est pas sur le compte. */
    pending: p.status === 'active' && !!ch?.number && ch.status !== 'cashed',
    cheque: ch?.number ? { number: ch.number, bank: ch.bank ?? null, issueDate: ch.issueDate ?? null, dueDate: ch.dueDate ?? null, depositedAt: ch.depositedAt ?? null, cashedAt: ch.cashedAt ?? null, status: ch.status, statusLabel: CHEQUE_LABEL[ch.status ?? 'received'],
      history: (ch.history ?? []).map((h) => ({ status: h.status, label: CHEQUE_LABEL[h.status ?? ''] ?? h.status, date: h.date, userName: h.userName ?? null, note: h.note ?? null, at: h.at })) } : null,
  };
}
export async function get(companyId: Id, id: string) {
  const p = await Payment.findOne({ _id: id, companyId }).lean(); if (!p) throw AppError.notFound('Encaissement introuvable');
  return dto(p as Lean, await namesFor(companyId, [p as Lean]));
}
export interface ReceiptFilter { customerId?: string | undefined; invoiceId?: string | undefined; accountId?: string | undefined; status?: string | undefined; method?: string | undefined; chequeStatus?: string | undefined; available?: boolean | undefined; q?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number }
export async function list(companyId: Id, f: ReceiptFilter) {
  const filter: QueryFilter<PaymentDoc> = { companyId }; const and: Record<string, unknown>[] = [];
  if (f.customerId) filter.customerId = new Types.ObjectId(f.customerId) as never; if (f.status) filter.status = f.status as never; if (f.method) filter.method = f.method as never;
  if (f.accountId) filter.treasuryAccountId = new Types.ObjectId(f.accountId) as never; if (f.chequeStatus) filter['cheque.status'] = f.chequeStatus as never;
  const r = rangeFilter(f.from, f.to); if (r) filter.paidAt = r;
  if (f.invoiceId) and.push(byInvoice([new Types.ObjectId(f.invoiceId)]));
  if (f.q) {
    const rx = new RegExp(escapeRegex(f.q), 'i');
    const ids = (await Customer.find({ companyId, name: rx }).select('_id').limit(500).lean()).map((c) => c._id);
    and.push({ $or: [{ number: rx }, { reference: rx }, { 'cheque.number': rx }, { customerId: { $in: ids } }] });
  }
  if (f.available) { filter.status = 'active' as never; and.push({ $expr: { $gt: ['$amountMinor', ALLOCATED_EXPR] } }); }
  if (and.length) filter.$and = and as never;
  const [items, count, totals] = await Promise.all([Payment.find(filter).sort(f.chequeStatus ? { 'cheque.dueDate': 1, _id: 1 } : { paidAt: -1, _id: -1 }).skip((f.page - 1) * f.limit).limit(f.limit).lean(), Payment.countDocuments(filter), totalsOf({ ...filter, companyId })]);
  const names = await namesFor(companyId, items as Lean[]);
  return { items: items.map((p) => dto(p as Lean, names, f.invoiceId)), total: count, page: f.page, limit: f.limit, totals };
}
/**
 * Totaux de TOUT le résultat filtré (pas seulement la page). Seuls les encaissements actifs comptent ; les annulés et rejetés
 * sont indiqués à part. Un chèque non encaissé est reçu mais pas encore sur le compte.
 */
async function totalsOf(match: QueryFilter<PaymentDoc>) {
  const active = { $eq: [{ $ifNull: ['$status', 'active'] }, 'active'] };
  const waiting = { $and: [active, { $ne: [{ $ifNull: ['$cheque.number', null] }, null] }, { $ne: ['$cheque.status', 'cashed'] }] };
  const when = (cond: object, value: unknown) => ({ $sum: { $cond: [cond, value, 0] } });
  const [s] = await Payment.aggregate<{ count: number; amount: number; allocated: number; pending: number; excludedCount: number; excluded: number }>([{ $match: match as never },
    { $group: { _id: null, count: when(active, 1), amount: when(active, '$amountMinor'), allocated: when(active, ALLOCATED_EXPR), pending: when(waiting, '$amountMinor'), excludedCount: when({ $not: [active] }, 1), excluded: when({ $not: [active] }, '$amountMinor') } }]);
  const amount = s?.amount ?? 0;
  return { count: s?.count ?? 0, amountMinor: amount, allocatedMinor: s?.allocated ?? 0, availableMinor: amount - (s?.allocated ?? 0), pendingChequesMinor: s?.pending ?? 0, cashedMinor: amount - (s?.pending ?? 0), excludedCount: s?.excludedCount ?? 0, excludedMinor: s?.excluded ?? 0 };
}

const openOf = (i: { totals: { totalPayableMinor?: number | null | undefined }; paidMinor?: number | null | undefined; creditedMinor?: number | null | undefined }) =>
  Math.max(0, (i.totals.totalPayableMinor ?? 0) - (i.paidMinor ?? 0) - (i.creditedMinor ?? 0));
/** Factures de vente ouvertes d'un client (saisie d'un encaissement ou d'une affectation). */
export async function openInvoices(companyId: Id, customerId: string) {
  const found = await Invoice.find({ companyId, customerId, type: 'invoice', status: 'validated', paymentStatus: { $ne: 'paid' } }).sort({ issueDate: 1, _id: 1 }).limit(300).select('number issueDate totals paidMinor creditedMinor paymentStatus schedule').lean();
  return { items: found.map((i) => {
    const due = i.schedule.filter((s) => (s.amountMinor ?? 0) - (s.paidMinor ?? 0) - (s.creditedMinor ?? 0) > 0).map((s) => s.dueDate).sort((a, b) => +a - +b)[0];
    return { id: String(i._id), number: i.number ?? null, issueDate: i.issueDate, dueDate: due ?? i.issueDate, totalMinor: i.totals.totalPayableMinor ?? 0, paidMinor: i.paidMinor ?? 0, creditedMinor: i.creditedMinor ?? 0, openMinor: openOf(i), paymentStatus: i.paymentStatus };
  }).filter((i) => i.openMinor > 0) };
}
/** Synthèse des paiements d'un client : reçu, affecté, disponible, dette ouverte (jamais confondue avec le disponible). */
export async function summary(companyId: Id, customerId: string) {
  const customer = await Customer.findOne({ _id: customerId, companyId }).select('name balanceMinor status').lean(); if (!customer) throw AppError.notFound('Client introuvable');
  const [sums, inv] = await Promise.all([
    Payment.aggregate<{ received: number; allocated: number; pending: number; count: number }>([{ $match: { companyId, customerId: customer._id, status: 'active' } },
      { $group: { _id: null, received: { $sum: '$amountMinor' }, allocated: { $sum: ALLOCATED_EXPR }, count: { $sum: 1 },
        pending: { $sum: { $cond: [{ $and: [{ $ifNull: ['$cheque.number', false] }, { $ne: ['$cheque.status', 'cashed'] }] }, '$amountMinor', 0] } } } }]),
    Invoice.aggregate<{ _id: string; count: number; open: number }>([{ $match: { companyId, customerId: customer._id, status: 'validated', type: 'invoice' } },
      { $group: { _id: '$paymentStatus', count: { $sum: 1 }, open: { $sum: { $max: [0, { $subtract: [{ $subtract: ['$totals.totalPayableMinor', { $ifNull: ['$paidMinor', 0] }] }, { $ifNull: ['$creditedMinor', 0] }] }] } } } }]),
  ]);
  const s = sums[0]; const of = (k: string) => inv.find((x) => x._id === k)?.count ?? 0;
  return { customerId, customerName: customer.name, balanceMinor: customer.balanceMinor ?? 0, receivedMinor: s?.received ?? 0, allocatedMinor: s?.allocated ?? 0, availableMinor: (s?.received ?? 0) - (s?.allocated ?? 0), pendingChequesMinor: s?.pending ?? 0, receiptCount: s?.count ?? 0,
    openDebtMinor: inv.reduce((t, x) => t + x.open, 0), paidInvoices: of('paid'), partialInvoices: of('partial'), unpaidInvoices: of('unpaid') };
}
/** Factures réglées (totalement ou partiellement) par les encaissements d'un client : historique des affectations. */
export async function allocationHistory(companyId: Id, customerId: string, q: { page: number; limit: number }) {
  const cid = new Types.ObjectId(customerId);
  const rows = await Payment.aggregate<{ items: { _id: Id; receiptNumber?: string; status: string; line: ReceiptLine; paidAt: Date }[]; total: { n: number }[] }>([
    { $match: { companyId, customerId: cid } },
    { $project: { number: 1, status: 1, paidAt: 1, line: { $cond: [{ $gt: [{ $size: { $ifNull: ['$applications', []] } }, 0] }, '$applications',
      { $cond: [{ $ifNull: ['$invoiceId', false] }, [{ _id: '$_id', invoiceId: '$invoiceId', amountMinor: '$amountMinor', date: '$paidAt', initial: true, status: 'active' }], []] }] } } },
    { $unwind: '$line' }, { $sort: { 'line.date': -1, 'line._id': -1 } },
    { $facet: { items: [{ $skip: (q.page - 1) * q.limit }, { $limit: q.limit }, { $project: { receiptNumber: '$number', status: 1, line: 1, paidAt: 1 } }], total: [{ $count: 'n' }] } },
  ]);
  const found = rows[0]?.items ?? [];
  const numbers = new Map((await Invoice.find({ companyId, _id: { $in: found.map((x) => x.line.invoiceId) } }).select('number').lean()).map((i) => [String(i._id), i.number ?? null]));
  return { items: found.map((x) => ({ id: String(x.line._id), receiptId: String(x._id), receiptNumber: x.receiptNumber ?? null, invoiceId: String(x.line.invoiceId), invoiceNumber: x.line.number ?? numbers.get(String(x.line.invoiceId)) ?? null,
    amountMinor: x.line.amountMinor, date: x.line.date ?? x.paidAt, status: x.status !== 'active' || x.line.status === 'cancelled' ? 'cancelled' : 'active', userName: x.line.userName ?? null, cancelReason: x.line.cancelReason ?? null })),
    total: rows[0]?.total[0]?.n ?? 0, page: q.page, limit: q.limit };
}

// ---------- Écriture ----------
const past = (d: Date | undefined, label: string) => { const day = startOfDay(d ?? new Date()); if (day > startOfDay(new Date())) throw AppError.badRequest(`${label} dans le futur`); return day; };
const userName = async (userId: Id, session: ClientSession) => (await User.findById(userId).select('name').session(session).lean())?.name;
const statusOf = (i: Inv): 'unpaid' | 'partial' | 'paid' => (openOf(i) <= 0 ? 'paid' : (i.paidMinor ?? 0) + (i.creditedMinor ?? 0) > 0 ? 'partial' : 'unpaid');

/** Facture réglable : validée, de ce client, de cette société ; montant ≤ reste dû. Renvoie la répartition sur les échéances. */
async function payable(companyId: Id, customerId: Id, invoiceId: string, amount: number, session: ClientSession) {
  const inv = (await Invoice.findOne({ _id: invoiceId, companyId }).session(session).lean()) as Inv | null;
  if (!inv) throw AppError.notFound('Facture introuvable');
  if (String(inv.customerId) !== String(customerId)) throw new AppError(409, `La facture ${inv.number ?? ''} appartient à un autre client`, 'PARTY_MISMATCH');
  if (inv.status !== 'validated' || inv.type !== 'invoice') throw AppError.conflict('Les encaissements ne concernent que les factures validées');
  const open = openOf(inv);
  if (amount > open) throw new AppError(409, `Montant supérieur au reste à payer (${open})`, 'AMOUNT_EXCEEDED', { openMinor: open });
  // Répartition sur les échéances, de la plus ancienne à la plus récente
  let left = amount; const schedule: { scheduleId: Id; amountMinor: number }[] = [];
  for (const s of [...inv.schedule].sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())) {
    const o = (s.amountMinor ?? 0) - (s.paidMinor ?? 0) - (s.creditedMinor ?? 0); if (o <= 0 || left <= 0) continue;
    const a = Math.min(o, left); schedule.push({ scheduleId: (s as unknown as { _id: Id })._id, amountMinor: a }); left -= a;
  }
  return { inv, schedule };
}
/** Éteint (sign = 1) ou rouvre (sign = −1) la facture. Garde de concurrence à l'extinction : le reste dû lu est encore celui-là. */
async function settle(companyId: Id, line: { invoiceId: Id; amountMinor: number; schedule: ReceiptLine['schedule'] }, sign: 1 | -1, session: ClientSession, expectedPaid?: number) {
  const upd = (await Invoice.findOneAndUpdate({ _id: line.invoiceId, companyId, ...(sign === 1 && { status: 'validated', paidMinor: expectedPaid }) }, { $inc: { paidMinor: sign * line.amountMinor } }, { returnDocument: 'after', session }).lean()) as Inv | null;
  if (!upd) throw AppError.conflict('Un autre encaissement vient d’être enregistré : réessayez');
  for (const a of line.schedule) await Invoice.updateOne({ _id: line.invoiceId, companyId, 'schedule._id': a.scheduleId }, { $inc: { 'schedule.$.paidMinor': sign * (a.amountMinor ?? 0) } }, { session });
  await Invoice.updateOne({ _id: line.invoiceId, companyId }, { paymentStatus: statusOf(upd) }, { session });
}
const unique = (a: { invoiceId: string }[]) => { if (new Set(a.map((x) => x.invoiceId)).size !== a.length) throw AppError.badRequest('Une facture ne peut apparaître qu’une fois dans les affectations'); };
async function usableAccount(companyId: Id, accountId: string, cheque: boolean, session: ClientSession) {
  const account = await TreasuryAccount.findOne({ _id: accountId, companyId, isActive: true }).session(session).lean();
  if (!account) throw AppError.badRequest('Compte de trésorerie introuvable ou inactif');
  if (cheque && account.type !== 'bank') throw AppError.badRequest('Un chèque s’encaisse sur un compte bancaire');
  return account;
}

/** Enregistre un encaissement. `requireAccount` : le module Paiement l'exige toujours ; l'écran d'une facture, dès qu'un compte existe. */
export async function record(companyId: Id, userId: Id, b: ReceiptInput, opts: { requireAccount?: boolean; idem?: Idem | undefined } = {}) {
  const paidAt = past(b.paidAt, 'Date d’encaissement'); unique(b.allocations);
  if (b.method === 'check' && !b.cheque) throw new AppError(422, 'Chèque : indiquez son numéro et sa date d’échéance', 'CHEQUE_REQUIRED');
  if (b.method !== 'check' && b.cheque) throw AppError.badRequest('Les informations de chèque ne concernent que le mode « chèque »');
  const allocated = b.allocations.reduce((s, a) => s + a.amountMinor, 0);
  if (allocated > b.amountMinor) throw new AppError(422, 'Les affectations dépassent le montant encaissé', 'AMOUNT_EXCEEDED');
  await ensureCounter(companyId, 'customerReceipt', paidAt); await ensureFinanceCounters(companyId);
  try {
    const r = await once(companyId, 'customer-receipt', opts.idem, async (session) => {
      // Encaissement permis quel que soit le statut du client : une créance ancienne reste à recouvrer
      const customer = await Customer.findOne({ _id: b.customerId, companyId }).session(session).lean(); if (!customer) throw AppError.notFound('Client introuvable');
      // Trésorerie : dès que la société gère des comptes, l'encaissement doit être rattaché à l'un d'eux
      if (!b.treasuryAccountId && (opts.requireAccount || await TreasuryAccount.exists({ companyId, isActive: true }).session(session))) throw AppError.badRequest('Compte de trésorerie (banque ou caisse) requis pour l’encaissement');
      const account = b.treasuryAccountId ? await usableAccount(companyId, b.treasuryAccountId, b.method === 'check', session) : null;
      const lines: (ReceiptLine & { paidBefore: number })[] = [];
      const name = await userName(userId, session);
      for (const a of b.allocations) {
        const x = await payable(companyId, customer._id, a.invoiceId, a.amountMinor, session);
        lines.push({ _id: new Types.ObjectId(), invoiceId: x.inv._id, number: x.inv.number ?? undefined, amountMinor: a.amountMinor, schedule: x.schedule, initial: true, date: paidAt, status: 'active', userName: name, paidBefore: x.inv.paidMinor ?? 0 });
      }
      let cheque: Record<string, unknown> | undefined;
      if (b.cheque) {
        const issueDate = past(b.cheque.issueDate ?? paidAt, 'Date d’émission du chèque'); const dueDate = startOfDay(b.cheque.dueDate);
        if (dueDate < issueDate) throw AppError.badRequest('L’échéance du chèque précède sa date d’émission');
        cheque = { number: b.cheque.number, bank: b.cheque.bank ?? '', issueDate, dueDate, status: 'received', history: [{ status: 'received', date: paidAt, userId, userName: name, at: new Date() }] };
      }
      const number = await nextDocumentNumber(companyId, 'customerReceipt', session, paidAt);
      const [p] = await Payment.create([{ companyId, number, customerId: customer._id, customer: { name: customer.name }, amountMinor: b.amountMinor, method: b.method, paidAt, reference: b.reference ?? b.cheque?.number, note: b.note,
        treasuryAccountId: account?._id, applications: lines.map(({ paidBefore: _, ...l }) => ({ ...l, userId })), ...(cheque && { cheque }), createdBy: userId }] as never[], { session });
      for (const l of lines) await settle(companyId, l, 1, session, l.paidBefore);
      if (allocated) await Customer.updateOne({ _id: customer._id, companyId }, { $inc: { balanceMinor: -allocated } }, { session });
      await emitDomainEvent('payment.recorded', { companyId, documentId: p!._id as Id, session, userId, documentNumber: number, payload: { amountMinor: b.amountMinor, method: b.method } });
      return p!._id as Id;
    });
    return { ...(await get(companyId, r.id.toString())), replayed: r.replayed };
  } catch (e) {
    if ((e as { code?: number }).code === 11000 && (e as { keyPattern?: Record<string, unknown> }).keyPattern?.['cheque.number']) throw new AppError(409, 'Ce chèque (numéro et banque) est déjà enregistré pour ce client', 'DUPLICATE_CHEQUE');
    throw e;
  }
}

async function own(companyId: Id, id: string, session: ClientSession): Promise<Doc> {
  const p = await Payment.findOne({ _id: id, companyId }).session(session); if (!p) throw AppError.notFound('Encaissement introuvable'); return p;
}
/** Encaissement antérieur : son affectation unique devient une ligne explicite avant d'y toucher. */
function materialize(p: Doc) {
  if (p.applications.length || !p.invoiceId) return;
  for (const l of linesOf(p.toObject() as Lean)) p.applications.push({ ...l, schedule: l.schedule.map((s) => ({ scheduleId: s.scheduleId, amountMinor: s.amountMinor })) } as never);
}

/** Affecte du disponible à une ou plusieurs factures du même client, en une transaction. Aucun mouvement de trésorerie. */
export async function allocate(companyId: Id, userId: Id, id: string, b: z.infer<typeof allocateBody>, idem?: Idem) {
  const date = past(b.date, 'Date d’affectation'); unique(b.allocations); await ensureFinanceCounters(companyId);
  const r = await once(companyId, `receipt-allocate:${id}`, idem, async (session) => {
    const p = await own(companyId, id, session);
    if (p.status !== 'active') throw AppError.conflict('Cet encaissement est annulé ou rejeté : rien n’est disponible');
    materialize(p);
    const total = b.allocations.reduce((s, a) => s + a.amountMinor, 0); const available = availableOf(p.toObject() as Lean);
    if (total > available) throw new AppError(409, `Encaissement ${p.number ?? 'sélectionné'} : montant supérieur au disponible (${available})`, 'AVAILABLE_EXCEEDED', { availableMinor: available });
    await apply(companyId, userId, p, b.allocations, date, session);
    return p._id as Id;
  });
  return { ...(await get(companyId, id)), replayed: r.replayed };
}
/** Affectation d'un encaissement actif (contrôles déjà faits sur son disponible), dans la transaction de l'appelant. */
async function apply(companyId: Id, userId: Id, p: Doc, allocations: { invoiceId: string; amountMinor: number }[], date: Date, session: ClientSession) {
  const name = await userName(userId, session); const added: (ReceiptLine & { paidBefore: number })[] = [];
  for (const a of allocations) {
    const x = await payable(companyId, p.customerId, a.invoiceId, a.amountMinor, session);
    added.push({ _id: new Types.ObjectId(), invoiceId: x.inv._id, number: x.inv.number ?? undefined, amountMinor: a.amountMinor, schedule: x.schedule, initial: false, date, status: 'active', userName: name, paidBefore: x.inv.paidMinor ?? 0 });
  }
  for (const { paidBefore: _, ...l } of added) p.applications.push({ ...l, userId } as never);
  // Verrou optimiste : deux affectations simultanées du même disponible ne passent pas toutes les deux
  p.increment(); await p.save({ session });
  for (const l of added) {
    await settle(companyId, l, 1, session, l.paidBefore);
    await emitDomainEvent('customerAllocation.applied', { companyId, documentId: l._id, session, userId, documentNumber: p.number ?? undefined, payload: { paymentId: String(p._id) } });
  }
  await Customer.updateOne({ _id: p.customerId, companyId }, { $inc: { balanceMinor: -added.reduce((s, l) => s + l.amountMinor, 0) } }, { session });
}

/** Facture à régler et encaissements du même client ayant encore du disponible. */
export async function invoiceAllocationTarget(companyId: Id, invoiceId: string) {
  const inv = (await Invoice.findOne({ _id: invoiceId, companyId }).lean()) as Inv | null;
  if (!inv) throw AppError.notFound('Facture introuvable');
  if (inv.status !== 'validated' || inv.type !== 'invoice') throw AppError.conflict('Les encaissements ne concernent que les factures validées');
  const found = (await Payment.find({ companyId, customerId: inv.customerId, status: 'active', $expr: { $gt: ['$amountMinor', ALLOCATED_EXPR] } } as never).sort({ paidAt: 1, _id: 1 }).limit(200).lean()) as unknown as Lean[];
  const customer = await Customer.findOne({ _id: inv.customerId, companyId }).select('name').lean();
  const names = await namesFor(companyId, found);
  const receipts = found.map((p) => dto(p, names));
  return {
    invoice: { id: String(inv._id), number: inv.number ?? null, issueDate: inv.issueDate, totalMinor: inv.totals.totalPayableMinor ?? 0, paidMinor: inv.paidMinor ?? 0, creditedMinor: inv.creditedMinor ?? 0, settledMinor: (inv.paidMinor ?? 0) + (inv.creditedMinor ?? 0), openMinor: openOf(inv), paymentStatus: inv.paymentStatus },
    customerId: String(inv.customerId), customerName: customer?.name ?? null, availableMinor: receipts.reduce((s, r) => s + r.availableMinor, 0), receipts,
  };
}
export const invoiceAllocationBody = z.object({ invoiceId: objectId, sources: z.array(z.object({ receiptId: objectId, amountMinor: money }).strict()).min(1).max(50), date: dateZ.optional() }).strict();
/** Affecte le disponible d'un ou plusieurs encaissements à UNE facture, en une seule transaction. Aucun mouvement de trésorerie. */
export async function allocateToInvoice(companyId: Id, userId: Id, b: z.infer<typeof invoiceAllocationBody>, idem?: Idem) {
  const date = past(b.date, 'Date d’affectation'); await ensureFinanceCounters(companyId);
  if (new Set(b.sources.map((s) => s.receiptId)).size !== b.sources.length) throw AppError.badRequest('Un encaissement ne peut apparaître qu’une fois');
  const r = await once(companyId, `invoice-allocate:${b.invoiceId}`, idem, async (session) => {
    const inv = (await Invoice.findOne({ _id: b.invoiceId, companyId }).session(session).lean()) as Inv | null;
    if (!inv) throw AppError.notFound('Facture introuvable');
    const total = b.sources.reduce((s, x) => s + x.amountMinor, 0);
    if (inv.status === 'validated' && total > openOf(inv)) throw new AppError(409, `Montant supérieur au reste à payer (${openOf(inv)})`, 'AMOUNT_EXCEEDED', { openMinor: openOf(inv) });
    for (const s of b.sources) {
      const p = await own(companyId, s.receiptId, session);
      if (p.status !== 'active') throw AppError.conflict(`Encaissement ${p.number ?? ''} annulé ou rejeté : rien n’est disponible`);
      if (String(p.customerId) !== String(inv.customerId)) throw new AppError(409, `L’encaissement ${p.number ?? ''} appartient à un autre client`, 'PARTY_MISMATCH');
      materialize(p);
      const available = availableOf(p.toObject() as Lean);
      if (s.amountMinor > available) throw new AppError(409, `Encaissement ${p.number ?? 'sélectionné'} : montant supérieur au disponible (${available})`, 'AVAILABLE_EXCEEDED', { availableMinor: available });
      await apply(companyId, userId, p, [{ invoiceId: b.invoiceId, amountMinor: s.amountMinor }], date, session);
    }
    return inv._id;
  });
  return { ...(await invoiceAllocationTarget(companyId, b.invoiceId)), replayed: r.replayed };
}

/** Annule une affectation : la facture se rouvre, le montant redevient disponible. Aucun mouvement de trésorerie. */
async function unallocate(companyId: Id, userId: Id, p: Doc, lineId: string, reason: string, session: ClientSession) {
  materialize(p);
  const l = p.applications.find((x) => String((x as unknown as { _id: Id })._id) === lineId) as unknown as ReceiptLine | undefined;
  if (!l) throw AppError.notFound('Affectation introuvable'); if (l.status === 'cancelled') throw AppError.conflict('Affectation déjà annulée');
  l.status = 'cancelled'; l.cancelledAt = new Date(); l.cancelReason = reason; l.cancelledByName = await userName(userId, session);
  p.increment(); await p.save({ session });
  await settle(companyId, l, -1, session);
  await Customer.updateOne({ _id: p.customerId, companyId }, { $inc: { balanceMinor: l.amountMinor } }, { session });
  await emitDomainEvent('customerAllocation.cancelled', { companyId, documentId: l._id, session, userId, documentNumber: p.number ?? undefined, payload: { paymentId: String(p._id) } });
}
export async function cancelAllocation(companyId: Id, userId: Id, id: string, lineId: string, reason: string) {
  await ensureFinanceCounters(companyId);
  await withTransaction(async (session) => {
    const p = await own(companyId, id, session);
    if (p.status !== 'active') throw AppError.conflict('Cet encaissement est annulé ou rejeté');
    await unallocate(companyId, userId, p, lineId, reason, session);
  });
  return get(companyId, id);
}

/** Rouvre les factures d'un encaissement annulé ou rejeté et passe les opérations inverses (l'historique reste). */
async function reverse(companyId: Id, userId: Id, p: Doc, status: 'cancelled' | 'rejected', reason: string, session: ClientSession) {
  const lines = activeLines(p.toObject() as Lean);
  p.set({ status, cancelledAt: new Date(), cancelledBy: userId, cancelReason: reason });
  p.increment(); await p.save({ session });
  for (const l of lines) await settle(companyId, l, -1, session);
  const total = lines.reduce((s, l) => s + l.amountMinor, 0);
  if (total) await Customer.updateOne({ _id: p.customerId, companyId }, { $inc: { balanceMinor: total } }, { session });
  await emitDomainEvent('payment.cancelled', { companyId, documentId: p._id as Id, session, userId, documentNumber: p.number ?? undefined }); // 409 si le mouvement est rapproché → tout est annulé
}
const hasLaterLines = (p: Doc) => openLines(p.toObject() as Lean).some((l) => l.initial === false);
const LATER = 'Des affectations ont été ajoutées après la saisie : annulez-les d’abord';
/** Annulation d'un encaissement (erreur de saisie) : opérations inverses, rien n'est supprimé. */
export async function cancel(companyId: Id, userId: Id, id: string, reason: string) {
  await ensureFinanceCounters(companyId);
  await withTransaction(async (session) => {
    const p = await Payment.findOne({ _id: id, companyId, status: 'active' }).session(session);
    if (!p) throw AppError.conflict('Encaissement introuvable ou déjà annulé');
    if (hasLaterLines(p)) throw new AppError(409, LATER, 'ALLOCATIONS_ACTIVE');
    if (p.cheque?.status === 'cashed') throw new AppError(409, 'Chèque encaissé : il ne s’annule pas ; enregistrez un rejet bancaire le cas échéant', 'CHEQUE_CASHED');
    if (p.cheque?.number) { p.cheque.status = 'cancelled'; p.cheque.history.push({ status: 'cancelled', date: startOfDay(new Date()), userId, userName: await userName(userId, session), note: reason, at: new Date() }); }
    await reverse(companyId, userId, p, 'cancelled', reason, session);
  });
  return get(companyId, id);
}

const NEXT: Record<string, string[]> = { received: ['deposited', 'cashed', 'rejected', 'cancelled'], deposited: ['cashed', 'rejected', 'cancelled'], cashed: ['rejected'] };
export async function chequeAction(companyId: Id, userId: Id, id: string, b: z.infer<typeof chequeBody>, idem?: Idem) {
  const date = past(b.date, 'Date'); await ensureFinanceCounters(companyId);
  const r = await once(companyId, `receipt-cheque:${id}`, idem, async (session) => {
    const p = await own(companyId, id, session);
    const ch = p.cheque; if (!ch?.number) throw AppError.badRequest('Cet encaissement n’est pas un chèque');
    if (p.status !== 'active' || !(NEXT[ch.status!] ?? []).includes(b.status)) throw new AppError(409, `Chèque ${CHEQUE_LABEL[ch.status!]!.toLowerCase()} : passage à « ${CHEQUE_LABEL[b.status]!.toLowerCase()} » impossible`, 'CHEQUE_TRANSITION');
    if (date < startOfDay(p.paidAt)) throw AppError.badRequest('Date antérieure à la réception du chèque');
    const entry = { status: b.status, date, userId, userName: await userName(userId, session), note: b.note, at: new Date() };
    if (b.status === 'deposited' || b.status === 'cashed') {
      const target = b.treasuryAccountId ?? p.treasuryAccountId?.toString();
      if (!target) throw AppError.badRequest('Compte bancaire d’encaissement requis');
      p.treasuryAccountId = (await usableAccount(companyId, target, true, session))._id;
      ch.status = b.status; if (b.status === 'deposited') ch.depositedAt = date; else ch.cashedAt = date; ch.history.push(entry); p.increment(); await p.save({ session });
      if (b.status === 'cashed') await emitDomainEvent('customerCheque.cashed', { companyId, documentId: p._id as Id, session, userId, documentNumber: p.number ?? undefined });
    } else {
      if (b.status === 'cancelled' && hasLaterLines(p)) throw new AppError(409, LATER, 'ALLOCATIONS_ACTIVE');
      // Rejet bancaire : les affectations ajoutées ensuite tombent avec le chèque
      const later = openLines(p.toObject() as Lean).filter((l) => l.initial === false);
      for (const l of later) await unallocate(companyId, userId, p, String(l._id), `Chèque ${ch.number} rejeté : ${b.note}`, session);
      p.cheque!.status = b.status; p.cheque!.history.push(entry);
      await reverse(companyId, userId, p, b.status, b.note!, session);
    }
    return p._id as Id;
  });
  return { ...(await get(companyId, id)), replayed: r.replayed };
}
