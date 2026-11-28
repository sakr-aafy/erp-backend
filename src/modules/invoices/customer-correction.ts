/**
 * Correction des coordonnées du client IMPRIMÉES sur une facture validée. Elles sont enregistrées à part (`printedCustomer`) et ne
 * servent qu'à l'impression : la fiche client, la copie du client portée par la facture (listes, recherche, rapports, comptabilité),
 * le numéro, les lignes et les montants restent identiques. Chaque correction est conservée.
 */
import type { Types } from 'mongoose';
import { Invoice } from '../../models/sales.model.js';
import { AppError } from '../../utils/errors.js';
import { normalizePhone } from '../../utils/phone.js';
import { withTransaction } from '../../utils/transaction.js';
import { normalizeTaxId } from '../parties/party.shared.js';
import { get } from './invoice.service.js';

type Id = Types.ObjectId;
export interface CustomerCorrectionInput {
  name: string; taxId: string; phone: string; email: string; reason: string;
  address: { street: string; city: string; postalCode: string; country: string };
}
export interface PrintedCustomer { name: string; taxId: string; phone: string; email: string; address: CustomerCorrectionInput['address'] }

export type Snapshot = { name?: string | null; taxId?: string | null; phone?: string | null; email?: string | null; address?: Partial<Record<keyof PrintedCustomer['address'], string | null>> | null };
const printed = (s: Snapshot): PrintedCustomer => ({
  name: s.name ?? '', taxId: s.taxId ?? '', phone: s.phone ?? '', email: s.email ?? '',
  address: { street: s.address?.street ?? '', city: s.address?.city ?? '', postalCode: s.address?.postalCode ?? '', country: s.address?.country ?? '' },
});

/**
 * Les corrections faites avant cette règle avaient remplacé la copie du client de la facture. La première entrée de l'historique
 * permet de la rétablir, les coordonnées corrigées devenant celles d'impression. `null` : rien à réparer.
 */
export function restoreUpdate(inv: { printedCustomer?: unknown; customerSnapshot?: unknown; customerCorrections?: { before?: unknown }[] | null | undefined }) {
  const first = inv.customerCorrections?.[0]?.before as Snapshot | undefined;
  if (inv.printedCustomer || !first) return null;
  const original = printed(first); const current = printed(inv.customerSnapshot as Snapshot);
  const address = Object.fromEntries(Object.entries(original.address).filter(([, v]) => v));
  const $set: Record<string, unknown> = { 'customerSnapshot.name': original.name, 'customerSnapshot.address': address, printedCustomer: current };
  const $unset: Record<string, 1> = {};
  for (const k of ['taxId', 'phone', 'email'] as const) { if (original[k]) $set[`customerSnapshot.${k}`] = original[k]; else $unset[`customerSnapshot.${k}`] = 1; }
  return { $set, $unset, original, current };
}

async function validated(companyId: Id, id: string) {
  const inv = await Invoice.findOne({ _id: id, companyId }).lean();
  if (!inv) throw AppError.notFound('Facture introuvable');
  if (inv.type !== 'invoice' || inv.status !== 'validated') throw AppError.conflict('La correction des coordonnées concerne les factures validées ; un brouillon se modifie directement');
  return inv;
}

export async function correctCustomerDetails(companyId: Id, id: string, b: CustomerCorrectionInput, actor: { userId: Id; name: string }) {
  const inv = await validated(companyId, id);
  const before = printed((inv.printedCustomer ?? inv.customerSnapshot) as Snapshot);
  const after = printed({ ...b, taxId: normalizeTaxId(b.taxId) ?? '', phone: b.phone ? normalizePhone(b.phone, b.address.country) : '', email: b.email.toLowerCase() });
  if (JSON.stringify(before) === JSON.stringify(after)) throw AppError.conflict('Aucune modification : les coordonnées sont identiques à celles de la facture');

  const repair = restoreUpdate(inv);
  await withTransaction(async (session) => {
    const done = await Invoice.updateOne({ _id: inv._id, companyId, status: 'validated', updatedAt: inv.updatedAt }, {
      $set: { ...repair?.$set, printedCustomer: after }, ...(repair && Object.keys(repair.$unset).length && { $unset: repair.$unset }),
      $push: { customerCorrections: { at: new Date(), userId: actor.userId, userName: actor.name, reason: b.reason, before, after } } }, { session });
    if (!done.modifiedCount) throw AppError.conflict('La facture a changé entre-temps : rechargez-la puis recommencez');
  });
  return { invoice: await get(companyId, id), before, after };
}
