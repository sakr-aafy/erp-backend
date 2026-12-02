/**
 * Lecture des affectations d'un encaissement client. Les encaissements antérieurs (une facture, sans `applications`) valent une
 * affectation unique du montant total : ils se lisent, se contrôlent et s'annulent sans conversion préalable.
 */
import type { Types } from 'mongoose';

type Id = Types.ObjectId;
export interface ReceiptLine {
  _id: Id; invoiceId: Id; number?: string | null | undefined; amountMinor: number; schedule: { scheduleId?: Id | null | undefined; amountMinor?: number | null | undefined }[];
  initial?: boolean | null | undefined; date?: Date | null | undefined; status?: string | null | undefined; userName?: string | null | undefined;
  cancelledAt?: Date | null | undefined; cancelledByName?: string | null | undefined; cancelReason?: string | null | undefined;
}
export interface ReceiptLike {
  _id: Id; status: string; amountMinor: number; paidAt: Date; invoiceId?: Id | null | undefined; applications?: unknown;
  allocations?: { scheduleId?: Id | null | undefined; amountMinor?: number | null | undefined }[] | null | undefined;
}

/** Toutes les affectations, annulées comprises. */
export function linesOf(p: ReceiptLike): ReceiptLine[] {
  const lines = (p.applications ?? []) as ReceiptLine[];
  if (lines.length) return lines;
  return p.invoiceId ? [{ _id: p._id, invoiceId: p.invoiceId, amountMinor: p.amountMinor, schedule: p.allocations ?? [], initial: true, date: p.paidAt, status: 'active' }] : [];
}
/** Affectations non annulées individuellement (celles qui tombent avec l'encaissement s'il est annulé). */
export const openLines = (p: ReceiptLike) => linesOf(p).filter((l) => l.status !== 'cancelled');
/** Affectations qui éteignent réellement des factures. */
export const activeLines = (p: ReceiptLike) => (p.status === 'active' ? openLines(p) : []);
const total = (lines: ReceiptLine[]) => lines.reduce((s, l) => s + l.amountMinor, 0);
export const allocatedOf = (p: ReceiptLike) => total(activeLines(p));
/** Disponible : reçu et pas encore affecté. Nul pour un encaissement annulé ou rejeté. */
export const availableOf = (p: ReceiptLike) => (p.status === 'active' ? p.amountMinor - allocatedOf(p) : 0);
/** Répartition comptable entre compte client et avances reçues : à la saisie, ou au moment d'une annulation. */
export function splitOf(p: ReceiptLike, at: 'recorded' | 'reversed') {
  const customerMinor = total(at === 'recorded' ? linesOf(p).filter((l) => l.initial !== false) : openLines(p));
  return { customerMinor, advanceMinor: p.amountMinor - customerMinor };
}

/** Filtre : encaissements ayant (ou ayant eu) une affectation sur l'une de ces factures. */
export const byInvoice = (ids: Id[]) => ({ $or: [{ 'applications.invoiceId': { $in: ids } }, { invoiceId: { $in: ids }, 'applications.0': { $exists: false } }] });
/** Agrégation : affectations non annulées d'un encaissement (à combiner avec `status: 'active'`). */
export const LINES_EXPR = { $cond: [{ $gt: [{ $size: { $ifNull: ['$applications', []] } }, 0] },
  { $filter: { input: '$applications', as: 'l', cond: { $ne: ['$$l.status', 'cancelled'] } } },
  { $cond: [{ $ifNull: ['$invoiceId', false] }, [{ invoiceId: '$invoiceId', amountMinor: '$amountMinor' }], []] }] };
export const ALLOCATED_EXPR = { $sum: { $map: { input: LINES_EXPR, as: 'x', in: '$$x.amountMinor' } } };
