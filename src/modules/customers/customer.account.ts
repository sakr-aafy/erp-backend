/**
 * Compte client : « Situation financière » et « Grand livre client », calculés au même endroit à partir des mêmes pièces
 * (factures et avoirs validés, encaissements). Lecture seule : rien n'est écrit, aucun solde n'est recalculé en base.
 *
 * Conventions, en unités mineures de la devise de base (les documents de vente n'ont pas d'autre devise) :
 * - Total facturé = factures validées AVANT retenue à la source (net à payer + retenue, timbre compris).
 * - Total des avoirs = avoirs validés, avant retenue reprise. Total des retenues = retenues des factures − retenues des avoirs.
 * - Solde restant = reçu − facturé + avoirs + retenues : négatif = le client doit ; positif = avance en sa faveur.
 * - Grand livre : balance = balance précédente + débit − crédit : positive = débiteur. Solde de clôture = − Solde restant.
 * - Une affectation d'encaissement ne crée aucune ligne : l'argent a été porté au crédit à sa réception.
 */
import { Types } from 'mongoose';
import { Customer } from '../../models/customer.model.js';
import { Invoice, Payment } from '../../models/sales.model.js';
import { AppError } from '../../utils/errors.js';
import { currencies } from '../purchases/purchase.money.js';
import { allocatedOf, type ReceiptLike } from '../payments/receipt.lines.js';
import { businessToday, businessYearStart } from '../../services/business-date.js';

type Id = Types.ObjectId;
const n = (v: number | null | undefined) => v ?? 0;
const sum = <T>(list: T[], of: (x: T) => number) => list.reduce((s, x) => s + of(x), 0);
const day = (d: Date) => new Date(d).toISOString().slice(0, 10);

export type Nature = 'debtor' | 'creditor' | 'settled';
export const NATURE_LABEL: Record<Nature, string> = { debtor: 'Débiteur', creditor: 'Créditeur', settled: 'Soldé' };
/** `ledger` : positif = le client doit. */
const natureOf = (ledger: number): Nature => (ledger > 0 ? 'debtor' : ledger < 0 ? 'creditor' : 'settled');

interface Doc {
  _id: Id; type: string; number?: string | null; issueDate: Date; createdAt?: Date; paidMinor?: number | null; creditedMinor?: number | null;
  totals: { totalPayableMinor?: number | null; withholdingMinor?: number | null }; withholding?: { code?: string | null } | null;
}
interface Receipt extends ReceiptLike {
  number?: string | null; reference?: string | null; method: string; createdAt?: Date; updatedAt?: Date; cancelledAt?: Date | null; cancelReason?: string | null;
  cheque?: { number?: string | null; status?: string | null; history?: { status?: string | null; date?: Date | null }[] } | null;
}

async function load(companyId: Id, customerId: string) {
  const customer = await Customer.findOne({ _id: customerId, companyId }).select('name code balanceMinor').lean();
  if (!customer) throw AppError.notFound('Client introuvable');
  const [docs, receipts, c] = await Promise.all([
    Invoice.find({ companyId, customerId: customer._id, status: 'validated' }).select('type number issueDate createdAt paidMinor creditedMinor totals withholding').lean() as unknown as Promise<Doc[]>,
    Payment.find({ companyId, customerId: customer._id }).lean() as unknown as Promise<Receipt[]>,
    currencies(companyId),
  ]);
  return { customer, docs, receipts, currency: c.base, decimals: c.decimals(c.base) };
}
type Loaded = Awaited<ReturnType<typeof load>>;

const withholdingOf = (d: Doc) => n(d.totals.withholdingMinor);
const grossOf = (d: Doc) => n(d.totals.totalPayableMinor) + withholdingOf(d);
const isCredit = (d: Doc) => d.type === 'credit_note';
const isActive = (p: Receipt) => (p.status ?? 'active') === 'active';
const pendingCheque = (p: Receipt) => !!p.cheque?.number && p.cheque.status !== 'cashed';

function situationOf({ customer, docs, receipts, currency }: Loaded) {
  const invoices = docs.filter((d) => !isCredit(d)); const notes = docs.filter(isCredit); const live = receipts.filter(isActive);
  const received = sum(live, (p) => p.amountMinor); const allocated = sum(live, (p) => allocatedOf({ ...p, status: 'active' }));
  const pending = live.filter(pendingCheque);
  const billed = sum(invoices, grossOf); const creditNotes = sum(notes, grossOf);
  const withheldInvoices = sum(invoices, withholdingOf); const withheldNotes = sum(notes, withholdingOf); const withholding = withheldInvoices - withheldNotes;
  const open = sum(invoices, (d) => Math.max(0, n(d.totals.totalPayableMinor) - n(d.paidMinor) - n(d.creditedMinor)));
  const imputed = sum(invoices, (d) => n(d.creditedMinor));
  const balance = received - billed + creditNotes + withholding;
  // Solde officiel (écrit par la validation des documents et les affectations) : sert au contrôle de crédit et de recouvrement
  const official = n(customer.balanceMinor);
  const computed = sum(invoices, (d) => n(d.totals.totalPayableMinor)) - sum(notes, (d) => n(d.totals.totalPayableMinor)) - allocated;
  return {
    currency,
    received: { totalMinor: received, allocatedMinor: allocated, availableMinor: received - allocated, pendingChequesMinor: sum(pending, (p) => p.amountMinor), count: live.length },
    billed: { totalMinor: billed, allocatedMinor: allocated, unallocatedMinor: billed - allocated, openMinor: open, creditImputedMinor: imputed, withholdingMinor: withheldInvoices, count: invoices.length },
    balanceMinor: balance, nature: natureOf(-balance),
    creditNotes: { totalMinor: creditNotes, count: notes.length, imputedMinor: imputed, unimputedMinor: Math.max(0, sum(notes, (d) => n(d.totals.totalPayableMinor)) - imputed) },
    withholding: { totalMinor: withholding, invoicesMinor: withheldInvoices, creditNotesMinor: withheldNotes },
    officialBalanceMinor: official, consistent: official === computed,
  };
}
export const situation = async (companyId: Id, customerId: string) => situationOf(await load(companyId, customerId));

export const LEDGER_TYPES = ['opening', 'invoice', 'receipt', 'withholding', 'credit_note', 'reversal'] as const;
export type LedgerType = (typeof LEDGER_TYPES)[number];
export const LEDGER_LABEL: Record<LedgerType, string> = { opening: 'Solde initial', invoice: 'Facture de vente', receipt: 'Encaissement client', withholding: 'Retenue à la source', credit_note: 'Avoir client', reversal: 'Annulation / contrepassation' };

interface Entry {
  id: string; date: string; type: Exclude<LedgerType, 'opening'>; number: string | null; label: string; reference: string; detail: string | null;
  debitMinor: number; creditMinor: number; sourceKind: 'invoice' | 'receipt'; sourceId: string; order: [string, number, number, string, number];
}
/** Date d'effet de l'annulation ou du rejet : celle de l'historique du chèque, sinon celle de l'annulation. Jamais avant la réception. */
function reversalDate(p: Receipt) {
  const h = [...(p.cheque?.history ?? [])].reverse().find((x) => x.status === p.status || x.status === 'rejected' || x.status === 'cancelled');
  const d = day(h?.date ?? p.cancelledAt ?? p.updatedAt ?? p.paidAt);
  return d < day(p.paidAt) ? day(p.paidAt) : d;
}
/** Toutes les écritures du compte, dans un ordre stable : date, puis nature (facture avant règlement), puis ordre de saisie. */
function entriesOf({ docs, receipts }: Loaded): Entry[] {
  const out: Entry[] = [];
  const add = (e: Omit<Entry, 'order' | 'label' | 'detail' | 'reference'> & { detail?: string | null; reference?: string | null | undefined }, rank: number, created: Date | undefined, sub = 0) => out.push({
    ...e, detail: e.detail ?? null, label: `${LEDGER_LABEL[e.type]}${e.number ? ` ${e.number}` : ''}`, reference: [e.number, e.reference].filter(Boolean).join(' '),
    order: [e.date, rank, created ? +new Date(created) : 0, e.sourceId, sub],
  });
  for (const d of docs) {
    const credit = isCredit(d); const id = String(d._id); const date = day(d.issueDate); const rank = credit ? 2 : 1; const w = withholdingOf(d); const gross = grossOf(d);
    const common = { date, sourceKind: 'invoice' as const, sourceId: id };
    add({ ...common, id, type: credit ? 'credit_note' : 'invoice', number: d.number ?? null, debitMinor: credit ? 0 : gross, creditMinor: credit ? gross : 0 }, rank, d.createdAt);
    // La retenue suit sa pièce : crédit sur la facture, reprise au débit sur l'avoir
    if (w) add({ ...common, id: `${id}:rs`, type: 'withholding', number: d.number ?? null, debitMinor: credit ? w : 0, creditMinor: credit ? 0 : w, detail: credit ? 'Reprise de la retenue par l’avoir' : d.withholding?.code ?? null }, rank, d.createdAt, 1);
  }
  for (const p of receipts) {
    const id = String(p._id); const chequeNo = p.cheque?.number ? `chèque ${p.cheque.number}` : null;
    const common = { sourceKind: 'receipt' as const, sourceId: id, number: p.number ?? null, reference: [p.reference, p.cheque?.number].filter(Boolean).join(' ') };
    add({ ...common, id, date: day(p.paidAt), type: 'receipt', debitMinor: 0, creditMinor: p.amountMinor, detail: chequeNo && (pendingCheque(p) && isActive(p) ? `${chequeNo} à encaisser` : chequeNo) }, 3, p.createdAt);
    if (!isActive(p)) add({ ...common, id: `${id}:rev`, date: reversalDate(p), type: 'reversal', debitMinor: p.amountMinor, creditMinor: 0, detail: `${p.status === 'rejected' ? 'Chèque rejeté' : 'Encaissement annulé'}${p.cancelReason ? ` : ${p.cancelReason}` : ''}` }, 4, p.cancelledAt ?? p.createdAt);
  }
  return out.sort((a, b) => a.order[0].localeCompare(b.order[0]) || a.order[1] - b.order[1] || a.order[2] - b.order[2] || a.order[3].localeCompare(b.order[3]) || a.order[4] - b.order[4]);
}

export interface LedgerFilter { from?: Date | undefined; to?: Date | undefined; type?: LedgerType | undefined; q?: string | undefined }
export async function ledger(companyId: Id, customerId: string, f: LedgerFilter = {}) {
  const data = await load(companyId, customerId);
  const from = f.from ? day(f.from) : businessYearStart(); const to = f.to ? day(f.to) : businessToday();
  if (from > to) throw AppError.badRequest('La date de début doit précéder la date de fin');
  const all = entriesOf(data);
  const opening = sum(all.filter((e) => e.date < from), (e) => e.debitMinor - e.creditMinor);
  let running = opening;
  const period = all.filter((e) => e.date >= from && e.date <= to).map(({ order: _, ...e }) => { running += e.debitMinor - e.creditMinor; return { ...e, balanceMinor: running }; });
  // Les filtres de document ne masquent que des lignes : la balance affichée reste celle du compte à cette date
  const q = f.q?.trim().toLowerCase();
  const lines = period.filter((e) => (!f.type || e.type === f.type) && (!q || e.reference.toLowerCase().includes(q)));
  const totals = (list: typeof period) => ({ debitMinor: sum(list, (e) => e.debitMinor), creditMinor: sum(list, (e) => e.creditMinor) });
  return {
    customer: { id: String(data.customer._id), name: data.customer.name, code: data.customer.code ?? null }, currency: data.currency, decimals: data.decimals, from, to,
    openingMinor: opening, openingNature: natureOf(opening), showOpening: (!f.type || f.type === 'opening') && !q,
    lines, totals: totals(period), shownTotals: totals(lines), lineCount: period.length, filtered: !!f.type || !!q,
    closingMinor: running, nature: natureOf(running),
  };
}
export type Ledger = Awaited<ReturnType<typeof ledger>>;

export interface LedgerRow { date: string; document: string; debit: number | null; credit: number | null; balance: number | null }
/** Lignes d'export : solde initial, écritures affichées, totaux de la période, solde final. */
export function ledgerRows(l: Ledger): LedgerRow[] {
  const rows: LedgerRow[] = [];
  if (l.showOpening) rows.push({ date: l.from, document: LEDGER_LABEL.opening, debit: null, credit: null, balance: l.openingMinor });
  for (const e of l.lines) rows.push({ date: e.date, document: e.detail ? `${e.label} (${e.detail})` : e.label, debit: e.debitMinor || null, credit: e.creditMinor || null, balance: e.balanceMinor });
  if (l.filtered) rows.push({ date: '', document: `Total des ${l.lines.length} ligne(s) affichée(s)`, debit: l.shownTotals.debitMinor, credit: l.shownTotals.creditMinor, balance: null });
  rows.push({ date: '', document: 'Solde initial de la période', debit: null, credit: null, balance: l.openingMinor });
  rows.push({ date: '', document: 'Totaux de la période', debit: l.totals.debitMinor, credit: l.totals.creditMinor, balance: null });
  rows.push({ date: l.to, document: `Solde final — ${NATURE_LABEL[l.nature]}`, debit: null, credit: null, balance: l.closingMinor });
  return rows;
}
