import { z } from 'zod';
import type { ClientSession, Types } from 'mongoose';
import { ImportFile, PURCHASE_TYPES } from '../../models/logistics.model.js';
import { AppError } from '../../utils/errors.js';
import { objectId } from '../../utils/pagination.js';

type Id = Types.ObjectId;
/** N° de document externe comparé sans tenir compte de la casse, des espaces ni des séparateurs de présentation. */
export const refKey = (v: string) => v.normalize('NFKC').replace(/[\s  ]+/g, '').toUpperCase();

// ---- Classification local / import et rattachement à un dossier ----
export type PurchaseType = (typeof PURCHASE_TYPES)[number];
export const classificationBody = { purchaseType: z.enum(PURCHASE_TYPES).optional(), importDossierId: objectId.nullable().optional() };
interface Classified { purchaseType?: string | null | undefined; importDossierId?: Id | null | undefined }
export const classificationDto = (d: Classified) => ({ purchaseType: d.purchaseType ?? null, importDossierId: d.importDossierId ? String(d.importDossierId) : null });

/**
 * Type d'achat EXPLICITE : choisi, sinon repris des documents sources, sinon de la fiche fournisseur (local / étranger) — jamais
 * de la devise. Un document rattaché à un dossier d'importation est un achat importé du fournisseur du dossier.
 */
export async function classify(companyId: Id, supplier: { _id: Id; isForeign?: boolean | null | undefined }, b: { purchaseType?: PurchaseType | undefined; importDossierId?: string | null | undefined }, sources: (Classified | null | undefined)[], session: ClientSession, current?: Classified) {
  const inherited = [...new Set([...sources, current].map((s) => s?.importDossierId && String(s.importDossierId)).filter(Boolean) as string[])];
  // Sources de dossiers différents (facture couvrant deux expéditions) : le document ne suit aucun dossier, ses lignes gardent leurs liens
  const dossierId = b.importDossierId === undefined ? (inherited.length === 1 ? inherited[0] : undefined) : b.importDossierId ?? undefined;
  if (dossierId) {
    const f = await ImportFile.findOne({ _id: dossierId, companyId }).session(session).select('number status flow supplierId').lean();
    if (!f) throw AppError.badRequest('Dossier d’importation introuvable');
    if (f.flow !== 2) throw new AppError(409, `Dossier ${f.number} antérieur au nouveau suivi : convertissez-le avant d’y rattacher des documents`, 'LEGACY_DOSSIER');
    if (String(f.supplierId) !== String(supplier._id)) throw new AppError(409, `Le dossier ${f.number} concerne un autre fournisseur`, 'SUPPLIER_MISMATCH');
    if (String(current?.importDossierId ?? '') !== dossierId && (f.status === 'finalized' || f.status === 'cancelled')) throw new AppError(409, `Dossier ${f.number} ${f.status === 'finalized' ? 'finalisé' : 'annulé'} : aucun nouveau document`, 'DOSSIER_FINALIZED');
    if (b.purchaseType === 'local') throw new AppError(409, 'Un document d’un dossier d’importation est un achat importé', 'CLASSIFICATION_MISMATCH');
    return { purchaseType: 'import' as const, importDossierId: f._id };
  }
  const purchaseType = b.purchaseType ?? (current?.purchaseType as PurchaseType | undefined) ?? (sources.find((s) => s?.purchaseType)?.purchaseType as PurchaseType | undefined) ?? (supplier.isForeign ? 'import' : 'local');
  return { purchaseType, importDossierId: undefined };
}

/**
 * Alertes (non bloquantes) : un dossier ouvert du même fournisseur contient l'article. Ancien dossier : son intégration créerait
 * une seconde entrée en stock. Nouveau dossier : le document devrait lui être rattaché pour entrer dans son coût de revient.
 */
export async function importWarnings(companyId: Id, supplierId: Id | string, productIds: (Id | string | null | undefined)[], attached?: unknown) {
  const ids = productIds.filter(Boolean) as (Id | string)[];
  if (!ids.length) return [] as string[];
  const files = await ImportFile.find({ companyId, supplierId, status: { $nin: ['integrated', 'finalized', 'cancelled'] }, 'lines.productId': { $in: ids } }).select('number flow').limit(10).lean();
  return files.filter((f) => f.flow !== 2 || !attached).map((f) => (f.flow !== 2
    ? `Le dossier d’importation ${f.number}, non intégré, contient un de ces articles : ne l’intégrez pas au stock pour des marchandises déjà réceptionnées ici.`
    : `Le dossier d’importation ${f.number} attend un de ces articles : rattachez ce document au dossier pour qu’il entre dans son coût de revient.`));
}
