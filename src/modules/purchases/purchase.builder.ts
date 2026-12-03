import type { ClientSession, Types } from 'mongoose';
import { z } from 'zod';
import { Product } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { AppError } from '../../utils/errors.js';
import { objectId } from '../../utils/pagination.js';
import { minorInt } from '../parties/party.shared.js';
import { CalculationError, computeDocument, type CalcLine, type DocTotals, type VatRegime } from '../../services/calculation.service.js';
import { resolveVat } from '../../services/fiscal.service.js';
import { realPurchaseMinor } from '../products/purchase-price.js';
import { assertQuantities } from '../products/units.js';

type Id = Types.ObjectId;
export const purchaseLineBody = z.object({
  productId: objectId.optional(), designation: z.string().trim().min(1).max(300).optional(), quantity: z.number().gt(0).max(1e9).refine((q) => Math.abs(q * 1000 - Math.round(q * 1000)) < 1e-6, '3 décimales maximum'),
  unitPriceMinor: minorInt.optional(), discountPct: z.number().min(0).max(100).default(0), vatCode: z.string().trim().min(1).max(30).optional(), orderLineId: objectId.optional(),
  /** Facture : réceptions facturées par la ligne. */
  receipts: z.array(z.object({ receiptId: objectId, receiptLineId: objectId, quantity: z.number().gt(0).max(1e9) }).strict()).max(100).optional(),
}).strict();
export type PurchaseLineInput = z.infer<typeof purchaseLineBody>;
export interface BuiltPurchaseLine { productId?: Id; reference?: string | undefined; designation: string; unit?: string | undefined; quantity: number; unitPriceMinor: number; discountPct: number; vat: { ruleId: Id; code: string; regime: VatRegime; ratePct: number };
  grossMinor: number; discountMinor: number; netHtMinor: number; globalShareMinor: number; receivedQty: number; receivedValueMinor: number; invoicedQty: number; orderLineId?: string | undefined;
  stockable: boolean; receipts?: NonNullable<PurchaseLineInput['receipts']> | undefined; baseNetMinor?: number }

/** Fournisseur de la société (local ou étranger : les documents en devise sont autorisés). */
export async function loadSupplier(companyId: Id, id: string | Id, session?: ClientSession) {
  const s = await Supplier.findOne({ _id: id, companyId }).session(session ?? null).lean();
  if (!s) throw AppError.badRequest('Fournisseur invalide');
  return s;
}
/** Devise par défaut d'un document : celle de la fiche pour un fournisseur étranger, sinon la devise de base. */
export const supplierCurrency = (s: { isForeign?: boolean | null | undefined; currency?: string | null | undefined }, base: string) => (s.currency && (s.isForeign || s.currency !== base) ? s.currency : base);

/**
 * Devise d'une commande ou d'une facture d'achat : celle des documents déjà enregistrés (document modifié, commande ou réceptions
 * sources), sinon la devise de paiement de la fiche fournisseur. Elle ne se saisit pas ; sans devise connue, rien n'est supposé.
 */
export function documentCurrency(supplier: { name: string; currency?: string | null | undefined }, asked: string | undefined, imposed?: string | null) {
  const currency = imposed || supplier.currency;
  if (!currency) throw new AppError(422, `Définissez la devise de paiement dans la fiche du fournisseur « ${supplier.name} »`, 'SUPPLIER_CURRENCY_MISSING');
  if (asked && asked !== currency) throw new AppError(409, imposed ? `Ce document suit la devise ${currency} de ses documents d’origine : elle ne se modifie pas` : `La devise vient de la fiche fournisseur (${currency}) : elle ne se modifie pas ici`, 'CURRENCY_MISMATCH');
  return currency;
}

/** Lignes d'achat : prix d'achat et TVA de l'article par défaut (TVA résolue par les règles fiscales validées), totaux via le service de calcul unique. */
export async function buildPurchaseLines(companyId: Id, lines: PurchaseLineInput[], date: Date, session?: ClientSession, opts: { checkStatus?: boolean; exempt?: (l: PurchaseLineInput) => boolean; currency?: string; baseCurrency?: string } = {}) {
  const ids = [...new Set(lines.map((l) => l.productId).filter(Boolean) as string[])];
  const products = ids.length ? await Product.find({ _id: { $in: ids }, companyId }).session(session ?? null).populate('unitId', 'code').lean() : [];
  const byId = new Map(products.map((p) => [p._id.toString(), p])); const cache = new Map<string, Awaited<ReturnType<typeof resolveVat>>>();
  await assertQuantities(companyId, lines.map((l) => ({ productId: l.productId, quantity: l.quantity, exempt: opts.exempt?.(l) })), session);
  const built: BuiltPurchaseLine[] = [];
  for (const [i, l] of lines.entries()) {
    const p = l.productId ? byId.get(l.productId) : undefined;
    if (l.productId && !p) throw AppError.badRequest(`Ligne ${i + 1} : article introuvable`);
    // Nouvelle commande : seul un article ACTIF peut être acheté (les factures d'achat d'opérations passées restent enregistrables)
    if (p && opts.checkStatus) { const st = p.status ?? (p.isActive === false ? 'inactive' : 'active'); if (st !== 'active') throw new AppError(409, `Ligne ${i + 1} : l'article « ${p.reference} » est ${({ inactive: 'inactif', blocked: 'bloqué', archived: 'archivé' } as Record<string, string>)[st] ?? st} : achat impossible`, `PRODUCT_${st.toUpperCase()}`); }
    const designation = l.designation ?? p?.name; const vatCode = (l.vatCode ?? p?.vatRateCode)?.toUpperCase();
    // Prix proposé par la fiche article au taux RÉEL du jour de l'opération (jamais le taux estimatif)
    let unitPriceMinor = l.unitPriceMinor;
    const foreignDocument = !!opts.currency && opts.currency !== (opts.baseCurrency ?? 'TND');
    // Document en devise : seul un prix d'achat de la fiche exprimé dans CETTE devise peut être proposé
    if (unitPriceMinor === undefined && foreignDocument) unitPriceMinor = p && p.purchaseCurrency === opts.currency ? p.purchasePriceForeignMinor ?? undefined : undefined;
    else if (unitPriceMinor === undefined && p) {
      try { unitPriceMinor = await realPurchaseMinor(companyId, p, date, session); }
      catch (e) { if (e instanceof AppError) throw AppError.badRequest(`Ligne ${i + 1} : ${e.message.replace(' : saisissez le taux', '')} — saisissez le prix unitaire`); throw e; }
    }
    if (!designation) throw AppError.badRequest(`Ligne ${i + 1} : désignation requise`);
    if (unitPriceMinor === undefined) throw AppError.badRequest(`Ligne ${i + 1} : prix unitaire requis`);
    if (!vatCode) throw AppError.badRequest(`Ligne ${i + 1} : code de TVA requis (aucun taux par défaut)`);
    if (!cache.has(vatCode)) cache.set(vatCode, await resolveVat(companyId, vatCode, date, session));
    const v = cache.get(vatCode)!;
    built.push({ ...(p && { productId: p._id }), reference: p?.reference, designation, unit: (p?.unitId as { code?: string } | undefined)?.code, quantity: l.quantity, unitPriceMinor, discountPct: l.discountPct ?? 0,
      vat: { ruleId: v.ruleId, code: v.code, regime: v.regime, ratePct: v.ratePct }, grossMinor: 0, discountMinor: 0, netHtMinor: 0, globalShareMinor: 0, receivedQty: 0, receivedValueMinor: 0, invoicedQty: 0, orderLineId: l.orderLineId, stockable: !!p && p.kind !== 'service', receipts: l.receipts });
  }
  const calc: CalcLine[] = built.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct, vatCode: l.vat.code, vatRegime: l.vat.regime, vatRatePct: l.vat.ratePct }));
  let totals: DocTotals;
  try { const r = computeDocument({ lines: calc }); totals = r.totals; r.lines.forEach((x, i) => { built[i]!.grossMinor = x.grossMinor; built[i]!.discountMinor = x.discountMinor; built[i]!.netHtMinor = x.netHtMinor; }); }
  catch (e) { if (e instanceof CalculationError) throw new AppError(422, e.message, 'CALCULATION_ERROR'); throw e; }
  return { lines: built, totals };
}
