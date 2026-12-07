import type { Types } from 'mongoose';
import { Customer } from '../../models/customer.model.js';
import { Supplier } from '../../models/supplier.model.js';

/** Fiche liée à un document : sert uniquement au lien et au code affichés. La recherche reste limitée à la société. */
export async function partyRef(kind: 'customer' | 'supplier', companyId: string | Types.ObjectId, id: unknown) {
  const model = kind === 'customer' ? Customer : Supplier;
  const found = id ? await (model as typeof Customer).findOne({ _id: String(id), companyId }).select('code').lean() : null;
  return { available: !!found, code: (found?.code as string | undefined) ?? null };
}

/** Ajoute `party` à la réponse d'une fiche document. */
export const withParty = async <T extends object>(kind: 'customer' | 'supplier', companyId: string | Types.ObjectId, doc: T) =>
  ({ ...doc, party: await partyRef(kind, companyId, (doc as { customerId?: unknown; supplierId?: unknown })[kind === 'customer' ? 'customerId' : 'supplierId']) });
