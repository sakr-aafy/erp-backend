/**
 * État d'un dossier d'importation (nouveau suivi) : marchandises, valeur comptable, frais répartis, contrôles avant finalisation.
 * Tout est recalculé ici à partir des documents réels ; rien n'est accepté du navigateur.
 */
import type { ClientSession, Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink, type ImportFileDoc } from '../../models/logistics.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { Product, Unit } from '../../models/product.model.js';
import { needsDimensionReview } from '../products/product.pricing.js';
import { currencies, toBase } from '../purchases/purchase.money.js';
import { mulQty } from '../../services/calculation.service.js';
import { customsBaseOf, customsState, isFrozen } from './customs.state.js';
import { computeLanded, DUTY_CATEGORIES, FEE_LABELS, METHOD_LABELS, type CostFee, type CostItem, type FeeCategory, type LandedResult, type Method, type Treatment } from './landed.calc.js';

type Id = Types.ObjectId; export type Dossier = ImportFileDoc & { _id: Id };
export type Charge = Dossier['charges'][number] & { _id: Id };
const round3 = (n: number) => Math.round(n * 1000) / 1000; const EPS = 1e-9;
export type CostStatus = 'estimated' | 'provisional' | 'final';

export interface ReceivedItem extends CostItem {
  receiptId: string; receiptNumber: string; receiptDate: Date; warehouseId: string; receiptLineId: string;
  invoicedQty: number; originCurrency: string | null; originUnitPriceMinor: number | null; originRate: number | null;
}

export const feeOf = (c: Charge): CostFee => ({ id: String(c._id), category: c.type, label: c.label ?? undefined, amountBaseMinor: c.amountBaseMinor ?? 0, method: c.allocation as Method, treatment: (c.treatment ?? 'capitalized') as Treatment,
  direct: c.direct ? { productId: c.direct.productId ? String(c.direct.productId) : undefined, serial: c.direct.serial ?? undefined } : undefined,
  manual: c.manual?.length ? c.manual.map((m) => ({ productId: String(m.productId), amountMinor: m.amountMinor ?? 0 })) : undefined,
  manualLines: c.manualLines?.length ? c.manualLines.map((m) => ({ lineId: String(m.lineId), productId: String(m.productId), amountMinor: m.amountMinor ?? 0 })) : undefined });

/** Ligne du dossier d'une marchandise reçue : lien direct, ligne de facture source, article à ligne unique, sinon prix d'achat unique. */
function dossierLineOf(f: Dossier, productId: string, importLineId: unknown, invoiceLineId: unknown, unitPriceMinor: number | null): string | null {
  const id = (l: unknown) => String((l as { _id: Id })._id);
  const mine = f.lines.filter((l) => String(l.productId) === productId);
  const only = (list: typeof mine) => (list.length === 1 ? id(list[0]) : null);
  return (importLineId ? only(mine.filter((l) => id(l) === String(importLineId))) : null)
    ?? (invoiceLineId ? only(mine.filter((l) => l.sourceInvoiceLineId && String(l.sourceInvoiceLineId) === String(invoiceLineId))) : null)
    ?? only(mine) ?? (unitPriceMinor === null ? null : only(mine.filter((l) => l.unitPriceMinor === unitPriceMinor)));
}

interface Logistic { netWeightKg?: number | null | undefined; grossWeightKg?: number | null | undefined; volumeM3?: number | null | undefined }
/**
 * Poids et volume par unité : saisie du dossier, sinon instantané pris à l'ajout de la ligne, sinon fiche article tant que le
 * dossier n'est pas finalisé (jamais d'ancienne saisie « par colis »).
 */
async function logisticsOf(companyId: Id, f: Dossier, productIds: string[], session?: ClientSession) {
  const products = await Product.find({ companyId, _id: { $in: productIds } }).session(session ?? null).lean();
  const units = new Map((await Unit.find({ companyId }).session(session ?? null).lean()).map((u) => [String(u._id), u.name]));
  return new Map(products.map((p) => {
    const id = String(p._id); const own = f.shipment?.find((s) => String(s.productId) === id);
    const line = f.lines.find((l) => String(l.productId) === id)?.packaging; const snap = line?.parcelCount ? undefined : line;
    const sheet = isFrozen(f) || needsDimensionReview(p.packaging) ? undefined : p.packaging;
    const data: Logistic = { netWeightKg: own?.unitNetWeightKg ?? snap?.unitNetWeightKg ?? sheet?.netWeightKg, grossWeightKg: own?.unitGrossWeightKg ?? snap?.unitGrossWeightKg ?? sheet?.grossWeightKg, volumeM3: own?.unitVolumeM3 ?? snap?.unitVolumeM3 ?? sheet?.volumeM3 };
    return [id, { ...data, reference: p.reference, name: p.name, unit: units.get(String(p.unitId)) ?? '', entered: !!own }];
  }));
}

/** Tableau « Poids et volumes de l'expédition » : valeur unitaire retenue par article et quantité concernée. */
export async function shipmentRows(companyId: Id, f: Dossier, quantities: { productId: string; reference: string; designation: string; expected: number; received: number }[]) {
  const info = await logisticsOf(companyId, f, quantities.map((q) => q.productId));
  return quantities.map((q) => { const p = info.get(q.productId);
    return { productId: q.productId, reference: q.reference, designation: q.designation, quantity: q.expected || q.received, unitNetWeightKg: p?.netWeightKg ?? null, unitGrossWeightKg: p?.grossWeightKg ?? null, unitVolumeM3: p?.volumeM3 ?? null, entered: p?.entered ?? false }; });
}

/** Marchandises réellement reçues et acceptées dans le dossier, à leur valeur comptable. */
export async function receivedItems(companyId: Id, f: Dossier, session?: ClientSession): Promise<ReceivedItem[]> {
  const receipts = await GoodsReceipt.find({ companyId, importDossierId: f._id, status: 'validated' }).sort({ receiptDate: 1, number: 1 }).session(session ?? null).lean();
  if (!receipts.length) return [];
  const links = await PurchaseLink.find({ companyId, kind: 'invoice_receipt', status: 'active', receiptId: { $in: receipts.map((r) => r._id) } }).sort({ createdAt: 1 }).session(session ?? null).lean();
  const invoices = new Map((await PurchaseInvoice.find({ companyId, _id: { $in: links.map((l) => l.invoiceId!) } }).session(session ?? null).lean()).map((i) => [String(i._id), i]));
  const info = await logisticsOf(companyId, f, receipts.flatMap((r) => r.lines.map((l) => String(l.productId))), session);
  const base = customsBaseOf(await customsState(companyId, f, session));
  const out: ReceivedItem[] = [];
  for (const r of receipts) for (const l of r.lines) {
    if (!(l.quantity > 0)) continue;
    const lineId = String((l as unknown as { _id: Id })._id); const mine = links.filter((x) => String(x.receiptLineId) === lineId);
    // Valeur d'entrée, corrigée de l'écart de chaque facture rapprochée (part en stock et part déjà sortie confondues)
    const purchaseMinor = (l.valueMinor ?? 0) + mine.reduce((s, x) => s + (x.valuation?.finalMinor ?? 0) - (x.valuation?.provisionalMinor ?? 0), 0);
    const first = mine[0]; const inv = first ? invoices.get(String(first.invoiceId)) : undefined;
    const il = inv?.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(first!.invoiceLineId));
    const p = info.get(String(l.productId));
    out.push({ key: lineId, receiptLineId: lineId, receiptId: String(r._id), receiptNumber: r.number, receiptDate: r.receiptDate, warehouseId: String(r.warehouseId), productId: String(l.productId), reference: p?.reference ?? '', designation: l.designation ?? p?.name ?? '', unit: p?.unit ?? '', quantity: l.quantity, purchaseMinor,
      netWeightKg: p?.netWeightKg, grossWeightKg: p?.grossWeightKg, volumeM3: p?.volumeM3, serials: [...(l.serials ?? [])], customsBaseMinor: base({ sourceInvoiceLineId: String(l.invoiceLineId ?? first?.invoiceLineId ?? '') || null, productId: String(l.productId) }, l.quantity), invoicedQty: l.invoicedQty ?? 0,
      dossierLineId: dossierLineOf(f, String(l.productId), l.importLineId, l.invoiceLineId ?? first?.invoiceLineId, il?.unitPriceMinor ?? l.valuation?.unitPriceMinor ?? null),
      originCurrency: inv?.currency ?? l.valuation?.currency ?? null, originUnitPriceMinor: il?.unitPriceMinor ?? l.valuation?.unitPriceMinor ?? null, originRate: inv?.exchangeRate ?? l.valuation?.rate ?? null });
  }
  return out;
}

/** Avant toute réception : estimation sur les articles attendus, au taux du dossier. */
export async function expectedItems(companyId: Id, f: Dossier, session?: ClientSession): Promise<CostItem[]> {
  const c = await currencies(companyId, session);
  const info = await logisticsOf(companyId, f, f.lines.map((l) => String(l.productId)), session);
  const base = customsBaseOf(await customsState(companyId, f, session));
  return f.lines.map((l) => { const p = info.get(String(l.productId));
    return { dossierLineId: String((l as unknown as { _id: Id })._id), customsBaseMinor: base({ lineId: String((l as unknown as { _id: Id })._id), productId: String(l.productId) }, l.quantity), key: String((l as unknown as { _id: Id })._id), productId: String(l.productId), reference: l.reference ?? p?.reference ?? '', designation: l.designation ?? p?.name ?? '', unit: p?.unit ?? '', quantity: l.quantity,
      purchaseMinor: toBase(c, l.netHtMinor ?? mulQty(l.unitPriceMinor, l.quantity), f.currency, f.exchangeRate) /* net de la facture source (remises) lorsqu'elle existe */, netWeightKg: p?.netWeightKg, grossWeightKg: p?.grossWeightKg, volumeM3: p?.volumeM3, serials: [] }; });
}

/** Droits et taxes incorporés au coût sans passer par le calcul de dédouanement, et répartis globalement. */
export const dutiesOutsideCustoms = (f: Dossier) => (f.charges as unknown as Charge[])
  .filter((c) => DUTY_CATEGORIES.includes(c.type) && c.source?.kind !== 'customs_calc' && !c.correctsId && (c.treatment ?? 'capitalized') === 'capitalized' && !['manual', 'direct'].includes(c.allocation as string))
  .map((c) => ({ id: String(c._id), label: c.label || FEE_LABELS[c.type as FeeCategory], amountBaseMinor: c.amountBaseMinor ?? 0, methodLabel: METHOD_LABELS[c.allocation as Method], version: c.version ?? null }));

export interface Check { code: string; message: string }
export interface DossierState {
  basis: CostStatus; items: CostItem[]; received: ReceivedItem[]; result: LandedResult;
  quantities: { productId: string; reference: string; designation: string; expected: number; received: number }[];
  blockers: Check[]; warnings: Check[];
}

export async function dossierState(companyId: Id, f: Dossier, session?: ClientSession): Promise<DossierState> {
  const received = await receivedItems(companyId, f, session);
  const items: CostItem[] = received.length ? received : await expectedItems(companyId, f, session);
  const fees = (f.charges as unknown as Charge[]).map(feeOf);
  const result = computeLanded(items, fees);
  const basis: CostStatus = f.status === 'finalized' ? 'final' : received.length ? 'provisional' : 'estimated';

  const byProduct = new Map<string, { productId: string; reference: string; designation: string; expected: number; received: number }>();
  const row = (productId: string, reference: string, designation: string) => { let r = byProduct.get(productId); if (!r) { r = { productId, reference, designation, expected: 0, received: 0 }; byProduct.set(productId, r); } return r; };
  for (const l of f.lines) { const r = row(String(l.productId), l.reference ?? '', l.designation ?? ''); r.expected = round3(r.expected + l.quantity); }
  for (const i of received) { const r = row(i.productId, i.reference, i.designation); r.received = round3(r.received + i.quantity); }

  const blockers: Check[] = []; const warnings: Check[] = [];
  const [draftReceipts, invoices] = await Promise.all([
    GoodsReceipt.countDocuments({ companyId, importDossierId: f._id, status: 'draft' }).session(session ?? null),
    PurchaseInvoice.find({ companyId, importDossierId: f._id }).select('number supplierInvoiceNumber status lines receivingClosed').session(session ?? null).lean(),
  ]);
  if (!received.length) blockers.push({ code: 'NO_RECEIPT', message: 'Aucune réception enregistrée définitivement n’est rattachée au dossier' });
  if (draftReceipts) blockers.push({ code: 'DRAFT_RECEIPT', message: `${draftReceipts} réception(s) en brouillon : validez-les ou supprimez-les` });
  const provisional = [...new Set(received.filter((i) => i.invoicedQty < i.quantity - EPS).map((i) => `${i.receiptNumber} (${i.reference})`))];
  if (provisional.length) blockers.push({ code: 'PROVISIONAL_VALUE', message: `Valeur d’achat encore provisoire (facture manquante) : ${provisional.join(', ')}` });
  for (const x of result.issues) blockers.push({ code: x.code, message: x.message });
  for (const q of byProduct.values()) if (Math.abs(q.expected - q.received) > EPS) warnings.push({ code: `QUANTITY_GAP:${q.productId}`, message: `« ${q.reference} » : attendu ${q.expected}, reçu ${q.received}` });
  for (const i of invoices) {
    if (i.status === 'draft') warnings.push({ code: `DRAFT_INVOICE:${String(i._id)}`, message: `Facture ${i.supplierInvoiceNumber} en brouillon` });
    else if (!i.receivingClosed && i.lines.some((l) => l.stockable && l.quantity - (l.receivedQty ?? 0) > EPS)) warnings.push({ code: `INVOICE_NOT_RECEIVED:${String(i._id)}`, message: `Facture ${i.number} : marchandise facturée non encore réceptionnée` });
  }
  const charges = f.charges as unknown as Charge[];
  if (!charges.some((c) => (c.treatment ?? 'capitalized') === 'capitalized')) warnings.push({ code: 'NO_FEES', message: 'Aucun frais incorporé au coût de revient' });
  const proofs = f.documents.filter((d) => d.linked?.type === 'fee').map((d) => String(d.linked!.id));
  for (const c of charges) if (!c.source?.kind && !c.correctsId && (c.treatment ?? 'capitalized') === 'capitalized' && !c.justification && !proofs.includes(String(c._id)))
    warnings.push({ code: `UNSOURCED_FEE:${String(c._id)}`, message: `Frais « ${c.label || FEE_LABELS[c.type as FeeCategory]} » sans facture, dépense ni justificatif` });
  if (charges.some((c) => c.type === 'customs_duty') && !f.customsInfo?.declarationNumber) warnings.push({ code: 'NO_DECLARATION', message: 'Droits de douane saisis sans numéro de déclaration douanière' });
  for (const c of f.customsCalc?.totalValueMinor ? dutiesOutsideCustoms(f) : []) if (!c.version) warnings.push({ code: `DUTY_OUTSIDE_CUSTOMS:${c.id}`, message: `« ${c.label} » ne vient pas du calcul de dédouanement : ce montant saisi est réparti entre tous les articles (${c.methodLabel.toLowerCase()}), sans tenir compte des taux de chaque article` });
  // Calcul de dédouanement : seuls les droits CONFIRMÉS sont dans les frais
  const confirmed = f.customsCalc?.confirmed as { hash?: string } | undefined;
  if (confirmed && !isFrozen(f) && (await customsState(companyId, f, session)).hash !== confirmed.hash) blockers.push({ code: 'CUSTOMS_STALE', message: 'Calcul de dédouanement modifié depuis sa confirmation : confirmez-le à nouveau' });
  else if (!confirmed && f.customsCalc?.totalValueMinor) warnings.push({ code: 'CUSTOMS_NOT_CONFIRMED', message: 'Calcul de dédouanement non confirmé : ses droits et taxes ne sont pas dans les frais' });
  return { basis, items, received, result, quantities: [...byProduct.values()], blockers, warnings };
}

/** Totaux enregistrés sur le dossier (listes et rapports), à partir du calcul courant. */
export async function storeTotals(companyId: Id, id: Id, session: ClientSession) {
  const f = await ImportFile.findOne({ _id: id, companyId }).session(session); if (!f || f.flow !== 2) return;
  const s = await dossierState(companyId, f.toObject() as unknown as Dossier, session); const t = s.result.totals;
  f.set('totals', { fobBaseMinor: t.purchaseMinor, chargesBaseMinor: t.feesMinor, landedMinor: t.totalMinor, basis: s.basis });
  for (const l of f.lines) {
    const mine = s.result.lines.filter((x) => x.productId === String(l.productId)); const qty = mine.reduce((a, x) => a + x.quantity, 0); const share = qty ? Math.min(1, l.quantity / qty) : 0;
    const same = f.lines.filter((y) => String(y.productId) === String(l.productId)).length;
    // Détail par article attendu : un article présent sur plusieurs lignes se lit dans le tableau du coût de revient
    const of = (k: 'purchaseMinor' | 'feesMinor' | 'totalMinor') => (same === 1 ? mine.reduce((a, x) => a + x[k], 0) : Math.round(mine.reduce((a, x) => a + x[k], 0) * share));
    l.fobBaseMinor = of('purchaseMinor'); l.allocatedChargesMinor = of('feesMinor'); l.landedTotalMinor = of('totalMinor'); l.unitLandedMinor = qty ? Math.round(mine.reduce((a, x) => a + x.totalMinor, 0) / qty) : 0;
  }
  await f.save({ session });
}
export const latestFinalization = (companyId: Id, importFileId: Id, session?: ClientSession) => ImportFinalization.findOne({ companyId, importFileId }).sort({ version: -1 }).session(session ?? null).lean();

/** Une charge relève des droits et taxes : nature fiscale, ou montant issu du calcul de dédouanement (RPD compris). */
export const isDutyCharge = (category: string, sourceKind: string | null | undefined) => DUTY_CATEGORIES.includes(category) || sourceKind === 'customs_calc';

/**
 * Lecture « droits et taxes » de chaque ligne de coût, pour l'affichage : incorporés (parts du moteur), récupérables (hors coût,
 * ventilés par le même moteur) et quote-part débarrassée des montants douaniers (RPD). Ne change aucun coût.
 */
export function taxView(lines: LandedResult['lines'], charges: { id: string; category: string; sourceKind: string | null; fee: CostFee }[]) {
  const duty = charges.filter((c) => isDutyCharge(c.category, c.sourceKind)); const ids = new Map(duty.map((c) => [c.id, c]));
  const recoverable = computeLanded(lines, duty.filter((c) => c.fee.treatment === 'recoverable').map((c) => ({ ...c.fee, treatment: 'capitalized' as const }))).lines;
  return lines.map((l, k) => {
    let incorporated = 0; let fromShared = 0;
    for (const b of l.byFee) { const c = ids.get(b.feeId); if (!c) continue; incorporated += b.amountMinor; if (!DUTY_CATEGORIES.includes(c.category) && c.fee.method !== 'direct') fromShared += b.amountMinor; }
    const fromDirect = incorporated - fromShared - l.dutiesMinor;
    const recoverableMinor = recoverable[k]!.feesMinor;
    return { directShownMinor: l.directMinor - fromDirect, sharedShownMinor: l.sharedMinor - fromShared, dutiesIncorporatedMinor: incorporated, dutiesRecoverableMinor: recoverableMinor, dutiesTotalMinor: incorporated + recoverableMinor };
  });
}
