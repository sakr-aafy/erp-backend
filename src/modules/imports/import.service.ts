import { z } from 'zod';
import fs from 'node:fs';
import path from 'node:path';
import type { ClientSession, QueryFilter, Types } from 'mongoose';
import { needsDimensionReview } from '../products/product.pricing.js';
import { ExchangeRate, GoodsReceipt, ImportFile, Warehouse, type ImportFileDoc } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { Setting } from '../../models/setting.model.js';
import { AppError } from '../../utils/errors.js';
import { buildSort, escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { ensureLevels } from '../../services/stock.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { assertCanOrder, assertSupplierActive } from '../suppliers/supplier.service.js';
import { Supplier } from '../../models/supplier.model.js';
import { minorInt } from '../parties/party.shared.js';
import { rangeFilter } from '../sales/document.http.js';
import { computeImport, toBaseMinor } from './import.calc.js';
import { dossierState, storeTotals, type Dossier } from './dossier.state.js';
import { reserve } from './fee.sources.js';
import { FEE_CATEGORIES } from './landed.calc.js';
import { PurchaseInvoice, PurchaseLink, PurchaseOrder } from '../../models/logistics.model.js';
import { ProductSerial } from '../../models/product.model.js';
import { syncMachines } from '../machines/machine.sync.js';
import { SupplierPayment } from '../../models/finance.model.js';
import { AuditLog } from '../../models/audit-log.model.js';
import { User } from '../../models/user.model.js';
import { deleteFile, inspect, openFile, putFile } from '../customers/customer.files.js';
import { assertQuantities, carriedOver } from '../products/units.js';

type Id = Types.ObjectId; type Lean = ImportFileDoc & { _id: Id; createdAt?: Date };
const FLOW = ['draft', 'ordered', 'shipped', 'customs', 'arrived'] as const;

export const lineBody = z.object({ productId: objectId, quantity: z.number().gt(0).max(1e9).refine((q) => Math.abs(q * 1000 - Math.round(q * 1000)) < 1e-6, '3 décimales maximum'), unitPriceMinor: minorInt }).strict();
const text = (max = 120) => z.string().trim().max(max).optional();
const day = z.coerce.date().nullable().optional();
/** Informations générales, logistiques et douanières du dossier (aucun taux douanier n'est calculé : valeurs réelles saisies). */
const infoShape = { originCountry: text(60), shippingCountry: text(60), supplierProformaRef: text(80), commercialRef: text(80), shipmentDate: day, arrivalDate: day, warehouseDate: day,
  logistics: z.object({ carrier: text(), insurer: text(), insurancePolicy: text(80), departurePort: text(80), arrivalPort: text(80), transit: text(300), forwarder: text(), localCarrier: text() }).strict().optional(),
  customsInfo: z.object({ declarationNumber: text(80), declarationDate: day, receiptRefs: text(300), tariffNotes: text(1000) }).strict().optional() };
export const infoBody = z.object(infoShape).strict();
export const createBody = z.object({ supplierId: objectId, currency: z.string().trim().length(3).toUpperCase(), exchangeRate: z.number().gt(0).max(1e6).optional(), orderDate: z.coerce.date().optional(), reference: z.string().trim().max(80).optional(),
  lines: z.array(lineBody).min(1).max(300), notes: z.string().trim().max(2000).optional(), ...infoShape }).strict();
export const chargeBody = z.object({ type: z.enum(FEE_CATEGORIES), label: z.string().trim().max(120).optional(), amountMinor: minorInt, currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: z.number().gt(0).max(1e6).optional(),
  date: z.coerce.date().optional(), allocation: z.enum(['value', 'quantity']).default('value') }).strict();
export const rateBody = z.object({ currency: z.string().trim().length(3).toUpperCase(), date: z.coerce.date(), rate: z.number().gt(0).max(1e6), source: z.string().trim().max(60).optional() }).strict();
export const DOCUMENT_KINDS = ['invoice', 'supplier_proforma', 'packing_list', 'bill_of_lading', 'insurance', 'certificate', 'customs_declaration', 'customs_receipt', 'forwarder_invoice', 'local_transport_invoice', 'swift', 'payment_proof', 'receipt_note', 'other'] as const;
export const docBody = z.object({ name: z.string().trim().min(1).max(120), kind: z.enum(DOCUMENT_KINDS).default('other'),
  linked: z.object({ type: z.enum(['order', 'invoice', 'receipt', 'payment', 'fee']), id: objectId }).strict().optional() }).strict();

async function decimalsOf(companyId: Id, currency: string) {
  const s = await Setting.findOne({ companyId }).lean(); const cur = s?.currencies.find((c) => c.code === currency); const base = s?.currencies.find((c) => c.code === s.baseCurrency);
  if (!cur) throw AppError.badRequest(`Devise « ${currency} » non configurée dans les paramètres`);
  return { foreign: cur.decimals, base: base?.decimals ?? 3, baseCode: s?.baseCurrency ?? 'TND' };
}
/** Taux du jour : dernier taux enregistré ≤ date ; 1 pour la devise de base. */
export async function resolveRate(companyId: Id, currency: string, date: Date, session?: ClientSession) {
  const s = await Setting.findOne({ companyId }).lean(); if (currency === (s?.baseCurrency ?? 'TND')) return { rate: 1, rateDate: startOfDay(date) };
  const r = await ExchangeRate.findOne({ companyId, currency, date: { $lte: startOfDay(date) } }).sort({ date: -1 }).session(session ?? null).lean();
  if (!r) throw AppError.badRequest(`Aucun taux de change ${currency} enregistré au ${startOfDay(date).toISOString().slice(0, 10)} : saisissez le taux`);
  return { rate: r.rate, rateDate: r.date };
}
export async function listRates(companyId: Id, currency?: string) { return (await ExchangeRate.find({ companyId, ...(currency && { currency }) }).sort({ date: -1 }).limit(500).lean()).map((r) => ({ id: r._id.toString(), currency: r.currency, date: r.date, rate: r.rate, source: r.source ?? null })); }
export async function saveRate(companyId: Id, b: z.infer<typeof rateBody>) {
  const s = await Setting.findOne({ companyId }).lean(); if (!s?.currencies.some((c) => c.code === b.currency)) throw AppError.badRequest(`Devise « ${b.currency} » non configurée`);
  if (b.currency === s.baseCurrency) throw AppError.badRequest('Pas de taux pour la devise de base');
  const r = await ExchangeRate.findOneAndUpdate({ companyId, currency: b.currency, date: startOfDay(b.date) }, { rate: b.rate, source: b.source ?? 'manuel' }, { upsert: true, returnDocument: 'after' }).lean();
  return { id: r!._id.toString(), currency: r!.currency, date: r!.date, rate: r!.rate };
}

export function toDto(f: Lean) {
  return { id: f._id.toString(), number: f.number, status: f.status, supplierId: f.supplierId.toString(), supplier: f.supplier, currency: f.currency, exchangeRate: f.exchangeRate, exchangeRateDate: f.exchangeRateDate, orderDate: f.orderDate, reference: f.reference ?? null, notes: f.notes ?? null,
    lines: f.lines.map((l) => ({ id: (l as { _id: Id })._id.toString(), productId: l.productId!.toString(), reference: l.reference ?? null, designation: l.designation ?? null, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, fobBaseMinor: l.fobBaseMinor ?? 0,
      allocatedChargesMinor: l.allocatedChargesMinor ?? 0, landedTotalMinor: l.landedTotalMinor ?? 0, unitLandedMinor: l.unitLandedMinor ?? 0, serials: l.serials ?? [], customs: l.customs ?? null, packaging: l.packaging ?? null, discountPct: l.discountPct ?? 0, netHtMinor: l.netHtMinor ?? null, sourceInvoiceLineId: l.sourceInvoiceLineId ? String(l.sourceInvoiceLineId) : null })),
    charges: f.charges.map((c) => ({ id: (c as { _id: Id })._id.toString(), type: c.type, label: c.label ?? null, amountMinor: c.amountMinor, currency: c.currency, exchangeRate: c.exchangeRate, rateDate: c.rateDate ?? null, amountBaseMinor: c.amountBaseMinor ?? 0, allocation: c.allocation, date: c.date ?? null })),
    documents: f.documents.map((d) => ({ id: (d as { _id: Id })._id.toString(), name: d.name, kind: d.kind, status: d.status, fileName: d.fileName ?? null, hasFile: !!(d.storedName || d.fileId), size: d.size ?? null, mime: d.mime ?? null, uploadedAt: d.uploadedAt ?? null, author: d.uploadedByName ?? null,
      linked: d.linked?.type ? { type: d.linked.type, id: String(d.linked.id), number: d.linked.number ?? null } : null })),
    totals: f.totals, warehouseId: f.warehouseId?.toString() ?? null, receiptId: f.receiptId?.toString() ?? null, closedAt: f.closedAt ?? null, integratedAt: f.integratedAt ?? null,
    sourceInvoiceId: f.sourceInvoiceId ? String(f.sourceInvoiceId) : null, flow: f.flow ?? 1, finalizedAt: f.finalizedAt ?? null, version: f.currentVersion ?? 0,
    originCountry: f.originCountry ?? null, shippingCountry: f.shippingCountry ?? null, supplierProformaRef: f.supplierProformaRef ?? null, commercialRef: f.commercialRef ?? null, shipmentDate: f.shipmentDate ?? null, arrivalDate: f.arrivalDate ?? null, warehouseDate: f.warehouseDate ?? null,
    logistics: f.logistics ?? null, customsInfo: f.customsInfo ?? null, shipment: (f.shipment ?? []).map((s) => ({ productId: String(s.productId), unitNetWeightKg: s.unitNetWeightKg ?? null, unitGrossWeightKg: s.unitGrossWeightKg ?? null, unitVolumeM3: s.unitVolumeM3 ?? null })),
    editableLines: f.flow === 2 ? !['finalized', 'cancelled'].includes(f.status) : ['draft', 'ordered'].includes(f.status), chargesOpen: f.flow === 2 ? f.status !== 'cancelled' : !['closed', 'integrated', 'cancelled'].includes(f.status), createdAt: f.createdAt };
}
async function recompute(f: { _id: Id; lines: Lean['lines']; charges: Lean['charges']; exchangeRate: number; currency: string; companyId: Id; totals?: unknown }) {
  const d = await decimalsOf(f.companyId, f.currency);
  const r = computeImport(f.lines.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor })), f.charges.map((c) => ({ id: (c as { _id: Id })._id.toString(), amountBaseMinor: c.amountBaseMinor ?? 0, allocation: c.allocation as 'value' | 'quantity', type: c.type })), f.exchangeRate, d.foreign, d.base);
  f.lines.forEach((l, i) => { const x = r.lines[i]!; l.fobBaseMinor = x.fobBaseMinor; l.allocatedChargesMinor = x.allocatedChargesMinor; l.landedTotalMinor = x.landedTotalMinor; l.unitLandedMinor = x.unitLandedMinor; });
  f.totals = r.totals; return r;
}

export async function list(companyId: Id, f: { q?: string | undefined; status?: string | undefined; open?: boolean | undefined; supplierId?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number; sort?: string | undefined }) {
  const filter: QueryFilter<ImportFileDoc> = { companyId }; if (f.status) filter.status = f.status as never; if (f.supplierId) filter.supplierId = f.supplierId as never;
  if (f.open) filter.status = { $in: ['draft', 'ordered', 'shipped', 'customs', 'arrived', 'closed'] } as never; // dossiers en cours (ni intégrés ni finalisés)
  const r = rangeFilter(f.from, f.to); if (r) filter.orderDate = r;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { 'supplier.name': rx }, { reference: rx }]; }
  const [items, total] = await Promise.all([ImportFile.find(filter).select('-lines -charges -documents').sort(buildSort(f.sort, ['number', 'orderDate', 'createdAt'], { orderDate: -1, _id: -1 })).skip((f.page - 1) * f.limit).limit(f.limit).lean(), ImportFile.countDocuments(filter)]);
  return { items: items.map((i) => ({ ...toDto({ ...i, lines: [], charges: [], documents: [] } as unknown as Lean), lines: undefined, charges: undefined, documents: undefined })), total, page: f.page, limit: f.limit };
}
export async function getOwn(companyId: Id, id: string, session?: ClientSession) { const f = await ImportFile.findOne({ _id: id, companyId }).session(session ?? null); if (!f) throw AppError.notFound('Dossier d’importation introuvable'); return f; }
export const get = async (c: Id, id: string) => toDto((await getOwn(c, id)).toObject() as Lean);

async function buildLines(companyId: Id, lines: z.infer<typeof lineBody>[], current: Lean['lines'] = [] as unknown as Lean['lines']) {
  await assertQuantities(companyId, lines.map((l) => ({ productId: l.productId, quantity: l.quantity, exempt: current.some((c) => String(c.productId) === l.productId && carriedOver(l.quantity, c.quantity)) })));
  const ps = await Product.find({ companyId, _id: { $in: lines.map((l) => l.productId) } }).lean(); const by = new Map(ps.map((p) => [p._id.toString(), p]));
  return lines.map((l) => { const p = by.get(l.productId); if (!p) throw AppError.badRequest('Article introuvable'); if (p.kind === 'service') throw AppError.badRequest(`« ${p.reference} » est un service : non importable en stock`);
    const st = p.status ?? (p.isActive === false ? 'inactive' : 'active'); if (st !== 'active') throw new AppError(409, `« ${p.reference} » est ${({ inactive: 'inactif', blocked: 'bloqué', archived: 'archivé' } as Record<string, string>)[st] ?? st} : achat à l'importation impossible`, `PRODUCT_${st.toUpperCase()}`);
    const c = p.customs; const pk = p.packaging;
    // Instantané des données douanières et logistiques à la date d'ajout : une modification ultérieure de l'article ne change jamais un dossier (clôturé ou non)
    return { productId: p._id, reference: p.reference, designation: p.name, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor,
      customs: { supplierHsCode: c?.supplierHsCode, tnHsCode: c?.tnHsCode, ddPct: c?.ddPct, fodecPct: c?.fodecPct, rpdPct: c?.rpdPct, originCountry: c?.originCountry, provenanceCountry: c?.provenanceCountry, specialRegulation: c?.specialRegulation, vatRateCode: p.vatRateCode, capturedAt: new Date() },
      packaging: { unitVolumeM3: pk?.volumeM3, unitNetWeightKg: pk?.netWeightKg, unitGrossWeightKg: pk?.grossWeightKg, packagingType: pk?.typeLabel ?? pk?.type, parcelCount: needsDimensionReview(pk) ? pk?.parcelCount : undefined } }; });
}
/** Dossier modifié : les valeurs douanières et logistiques déjà portées par un article du dossier sont conservées. */
function keepEntries(next: Awaited<ReturnType<typeof buildLines>>, current: Lean['lines']) {
  const old = [...current];
  return next.map((l) => { const i = old.findIndex((x) => String(x.productId) === String(l.productId)); if (i < 0) return l; const [x] = old.splice(i, 1);
    return { ...l, customs: (x as { customs?: unknown }).customs ?? l.customs, packaging: (x as { packaging?: unknown }).packaging ?? l.packaging }; });
}
/** Nouveau dossier : les totaux affichés sont ceux du calcul courant (estimation tant qu'aucune réception n'existe). */
async function refreshed(companyId: Id, id: Id, session: ClientSession) { await storeTotals(companyId, id, session); return toDto((await getOwn(companyId, id.toString(), session)).toObject() as Lean); }
export const info = (b: z.infer<typeof infoBody>) => Object.fromEntries((Object.keys(infoShape) as (keyof typeof infoShape)[]).filter((k) => b[k] !== undefined).map((k) => [k, b[k] === null ? undefined : b[k]]));
export async function create(companyId: Id, userId: Id, b: z.infer<typeof createBody>) {
  const sup = await Supplier.findOne({ _id: b.supplierId, companyId }).lean();
  if (!sup) throw AppError.badRequest('Fournisseur invalide'); if (!sup.isForeign) throw AppError.badRequest('Seul un fournisseur étranger peut faire l’objet d’un dossier d’importation');
  const date = startOfDay(b.orderDate ?? new Date()); await decimalsOf(companyId, b.currency);
  const rate = b.exchangeRate ? { rate: b.exchangeRate, rateDate: date } : await resolveRate(companyId, b.currency, date);
  const lines = await buildLines(companyId, b.lines); await ensureCounter(companyId, 'importFile', date);
  return withTransaction(async (session) => {
    await assertCanOrder(companyId, sup._id, session);
    const number = await nextDocumentNumber(companyId, 'importFile', session, date);
    const f = new ImportFile({ companyId, number, supplierId: sup._id, supplier: { name: sup.name, taxId: sup.taxId }, currency: b.currency, exchangeRate: rate.rate, exchangeRateDate: rate.rateDate, orderDate: date, reference: b.reference, lines, notes: b.notes, createdBy: userId, flow: 2, ...info(b) });
    await recompute(f as never); await f.save({ session }); return refreshed(companyId, f._id, session);
  });
}
export async function update(companyId: Id, id: string, b: z.infer<typeof createBody>) {
  const f = await getOwn(companyId, id); if (f.flow === 2 ? ['finalized', 'cancelled'].includes(f.status) : !['draft', 'ordered'].includes(f.status)) throw AppError.conflict('Lignes non modifiables à ce stade du dossier');
  // Dossier ouvert depuis une facture : fournisseur, devise, taux et lignes sont ceux de la facture, jamais ressaisis
  if (f.sourceInvoiceId) return withTransaction(async (session) => { const x = await getOwn(companyId, id, session); x.set({ orderDate: startOfDay(b.orderDate ?? x.orderDate), reference: b.reference, notes: b.notes, ...info(b) }); x.revision = (x.revision ?? 0) + 1; await x.save({ session }); return refreshed(companyId, x._id, session); });
  const sup = await Supplier.findOne({ _id: b.supplierId, companyId }).lean(); if (!sup?.isForeign) throw AppError.badRequest('Fournisseur étranger requis');
  if (String(f.supplierId) !== String(sup._id)) { assertSupplierActive(sup); if (await hasDocuments(companyId, f._id)) throw new AppError(409, 'Des documents d’achat sont rattachés au dossier : retirez-les avant de changer de fournisseur', 'DOSSIER_HAS_DOCUMENTS'); }
  const date = startOfDay(b.orderDate ?? f.orderDate); await decimalsOf(companyId, b.currency);
  const rate = b.exchangeRate ? { rate: b.exchangeRate, rateDate: date } : await resolveRate(companyId, b.currency, date);
  f.set({ supplierId: sup._id, supplier: { name: sup.name, taxId: sup.taxId }, currency: b.currency, exchangeRate: rate.rate, exchangeRateDate: rate.rateDate, orderDate: date, reference: b.reference, lines: keepEntries(await buildLines(companyId, b.lines, f.lines), f.lines), notes: b.notes });
  // les frais déjà saisis dans une autre devise gardent leur propre taux ; ceux dans la devise du dossier suivent son taux
  if (f.flow !== 2) { f.set(info(b)); await recompute(f as never); await f.save(); return toDto(f.toObject() as Lean); }
  return withTransaction(async (session) => { f.set(info(b)); f.revision = (f.revision ?? 0) + 1; await recompute(f as never); await f.save({ session }); return refreshed(companyId, f._id, session); });
}
export async function updateInfo(companyId: Id, id: string, b: z.infer<typeof infoBody>) {
  const f = await getOwn(companyId, id); if (f.status === 'cancelled') throw AppError.conflict('Dossier annulé');
  f.set(info(b)); await f.save(); return toDto(f.toObject() as Lean);
}
const hasDocuments = async (companyId: Id, id: Id, session?: ClientSession) => {
  for (const m of [PurchaseOrder, PurchaseInvoice, GoodsReceipt, SupplierPayment]) if (await (m as typeof PurchaseOrder).exists({ companyId, importDossierId: id }).session(session ?? null)) return true;
  return false;
};
/** La facture source et ce qui lui est lié (réceptions, commandes) redeviennent libres ; les documents ne sont pas modifiés autrement. */
async function releaseSource(companyId: Id, dossierId: Id, invoiceId: Id, session: ClientSession) {
  const links = await PurchaseLink.find({ companyId, status: 'active', invoiceId }).session(session).lean();
  const receipts = await GoodsReceipt.find({ companyId, importDossierId: dossierId, $or: [{ _id: { $in: links.map((l) => l.receiptId).filter(Boolean) as Id[] } }, { purchaseInvoiceId: invoiceId }, { 'lines.invoiceId': invoiceId }] }).select('_id status').session(session).lean();
  const invoice = await PurchaseInvoice.findOne({ _id: invoiceId, companyId }).select('purchaseOrderId').session(session).lean();
  const orderIds = [invoice?.purchaseOrderId, ...links.map((l) => l.orderId)].filter(Boolean) as Id[];
  const unset = { $unset: { importDossierId: '' } };
  await PurchaseInvoice.collection.updateOne({ _id: invoiceId, companyId, importDossierId: dossierId }, unset, { session });
  await PurchaseOrder.collection.updateMany({ _id: { $in: orderIds }, companyId, importDossierId: dossierId }, unset, { session });
  const ids = receipts.map((r) => r._id);
  await GoodsReceipt.collection.updateMany({ _id: { $in: ids }, companyId, importDossierId: dossierId }, unset, { session });
  await ProductSerial.updateMany({ companyId, receiptId: { $in: ids } }, { $unset: { importDossierId: '' } }, { session });
  const validated = receipts.filter((r) => r.status === 'validated').map((r) => r._id);
  if (validated.length) await syncMachines(companyId, validated, session, { reason: 'receipt' });
}
/** Abandon d'un dossier du nouveau suivi : aucun document rattaché ; les montants réservés sur les factures et dépenses sont libérés. */
async function release(companyId: Id, f: Awaited<ReturnType<typeof getOwn>>, session: ClientSession) {
  if (f.sourceInvoiceId) await releaseSource(companyId, f._id, f.sourceInvoiceId, session);
  if (await hasDocuments(companyId, f._id, session)) throw new AppError(409, 'Retirez d’abord les documents d’achat rattachés au dossier', 'DOSSIER_HAS_DOCUMENTS');
  for (const c of f.charges) if (c.source?.kind && c.source.kind !== 'customs_calc') await reserve(companyId, { kind: c.source.kind as 'expense', invoiceId: c.source.invoiceId, lineId: c.source.lineId, part: c.source.part as 'ht', expenseId: c.source.expenseId }, -(c.amountBaseMinor ?? 0), session);
}
export async function remove(companyId: Id, id: string) {
  return withTransaction(async (session) => {
    const f = await getOwn(companyId, id, session); if (f.status !== 'draft') throw AppError.conflict('Seul un dossier en brouillon se supprime : annulez-le');
    if (f.flow === 2) await release(companyId, f, session);
    await f.deleteOne({ session }); return f;
  });
}
/** Conversion volontaire d'un ancien dossier non intégré vers le nouveau suivi : frais conservés, aucun mouvement ni montant modifié. */
export async function upgrade(companyId: Id, id: string) {
  return withTransaction(async (session) => {
    const f = await getOwn(companyId, id, session);
    if (f.flow === 2) throw AppError.conflict('Ce dossier suit déjà le nouveau fonctionnement');
    if (f.status === 'integrated' || f.status === 'cancelled' || f.receiptId) throw AppError.conflict('Un dossier intégré ou annulé est conservé tel quel');
    f.flow = 2; if (f.status === 'closed') { f.status = 'arrived'; f.closedAt = undefined; }
    for (const c of f.charges) c.treatment ??= 'capitalized';
    await f.save({ session }); return refreshed(companyId, f._id, session);
  });
}

export async function setStatus(companyId: Id, id: string, status: string, reason?: string) {
  const f = await getOwn(companyId, id);
  if (status === 'cancelled') {
    return withTransaction(async (session) => {
      const x = await getOwn(companyId, id, session); if (['closed', 'integrated', 'finalized', 'cancelled'].includes(x.status)) throw AppError.conflict('Dossier clôturé, intégré ou finalisé : annulation impossible');
      if (x.flow === 2) await release(companyId, x, session);
      x.status = 'cancelled'; x.cancelledAt = new Date(); if (reason) x.notes = `${x.notes ?? ''}\nAnnulé : ${reason}`.trim(); await x.save({ session }); return toDto(x.toObject() as Lean);
    });
  }
  const i = FLOW.indexOf(f.status as (typeof FLOW)[number]); const j = FLOW.indexOf(status as (typeof FLOW)[number]);
  if (i < 0 || j < 0 || j !== i + 1) throw AppError.conflict(`Transition impossible : ${f.status} → ${status}`);
  f.status = status as never; await f.save(); return toDto(f.toObject() as Lean);
}

// ---- Frais annexes : conversion au taux du jour du frais, recalcul automatique du coût de revient ----
async function chargeDoc(companyId: Id, f: { currency: string }, b: z.infer<typeof chargeBody>) {
  const currency = b.currency ?? f.currency; const d = await decimalsOf(companyId, currency); const date = startOfDay(b.date ?? new Date());
  const r = b.exchangeRate ? { rate: b.exchangeRate, rateDate: date } : await resolveRate(companyId, currency, date);
  return { type: b.type, label: b.label, amountMinor: b.amountMinor, currency, exchangeRate: r.rate, rateDate: r.rateDate, amountBaseMinor: toBaseMinor(b.amountMinor, r.rate, d.foreign, d.base), allocation: b.allocation, date };
}
/** Anciens dossiers : répartition par valeur ou quantité uniquement, sans source ni traitement. */
export async function addCharge(companyId: Id, id: string, b: z.infer<typeof chargeBody>) {
  const f = await getOwn(companyId, id); if (['closed', 'integrated', 'cancelled'].includes(f.status)) throw AppError.conflict('Dossier clôturé : frais figés');
  f.charges.push(await chargeDoc(companyId, f, b) as never); await recompute(f as never); await f.save(); return toDto(f.toObject() as Lean);
}
export async function updateCharge(companyId: Id, id: string, chargeId: string, b: z.infer<typeof chargeBody>) {
  const f = await getOwn(companyId, id); if (['closed', 'integrated', 'cancelled'].includes(f.status)) throw AppError.conflict('Dossier clôturé : frais figés');
  const c = f.charges.find((x) => String((x as { _id: Id })._id) === chargeId); if (!c) throw AppError.notFound('Frais introuvable');
  c.set(await chargeDoc(companyId, f, b)); await recompute(f as never); await f.save(); return toDto(f.toObject() as Lean);
}
export async function removeCharge(companyId: Id, id: string, chargeId: string) {
  const f = await getOwn(companyId, id); if (['closed', 'integrated', 'cancelled'].includes(f.status)) throw AppError.conflict('Dossier clôturé : frais figés');
  if (!f.charges.some((x) => String((x as { _id: Id })._id) === chargeId)) throw AppError.notFound('Frais introuvable');
  f.set('charges', f.charges.filter((x) => String((x as { _id: Id })._id) !== chargeId)); await recompute(f as never); await f.save(); return toDto(f.toObject() as Lean);
}
/** Fiche du coût de revient à l'importation : par ligne (FOB, parts de chaque frais, coût rendu, coût unitaire) et total par type de frais. */
export async function costSheet(companyId: Id, id: string) {
  const f = await getOwn(companyId, id); const d = await decimalsOf(companyId, f.currency);
  if (f.flow === 2) {
    const s = await dossierState(companyId, f.toObject() as unknown as Dossier); const t = s.result.totals; const byType: Record<string, number> = {};
    for (const c of f.charges) if ((c.treatment ?? 'capitalized') === 'capitalized') byType[c.type] = (byType[c.type] ?? 0) + (c.amountBaseMinor ?? 0);
    return { number: f.number, currency: f.currency, exchangeRate: f.exchangeRate, status: f.status, basis: s.basis, totals: { fobBaseMinor: t.purchaseMinor, chargesBaseMinor: t.feesMinor, landedMinor: t.totalMinor }, byType,
      lines: s.result.lines.map((l) => ({ productId: l.productId, reference: l.reference, designation: l.designation, quantity: l.quantity, fobBaseMinor: l.purchaseMinor, allocatedChargesMinor: l.feesMinor, landedTotalMinor: l.totalMinor, unitLandedMinor: l.unitMinor, shares: Object.fromEntries(l.byFee.map((x) => [x.feeId, x.amountMinor])), coefficient: l.purchaseMinor ? Math.round((l.totalMinor / l.purchaseMinor) * 10000) / 10000 : null })) };
  }
  const r = computeImport(f.lines.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor })), f.charges.map((c) => ({ id: (c as { _id: Id })._id.toString(), amountBaseMinor: c.amountBaseMinor ?? 0, allocation: c.allocation as 'value' | 'quantity', type: c.type })), f.exchangeRate, d.foreign, d.base);
  return { number: f.number, currency: f.currency, exchangeRate: f.exchangeRate, status: f.status, totals: r.totals, byType: r.byType,
    lines: f.lines.map((l, i) => ({ productId: l.productId!.toString(), reference: l.reference, designation: l.designation, quantity: l.quantity, ...r.lines[i]!, coefficient: r.lines[i]!.fobBaseMinor ? Math.round((r.lines[i]!.landedTotalMinor / r.lines[i]!.fobBaseMinor) * 10000) / 10000 : null })) };
}

/** Clôture : fige les frais ; le coût rendu devient définitif. */
export async function close(companyId: Id, id: string) {
  const f = await getOwn(companyId, id); if (f.flow === 2) throw new AppError(409, 'Ce dossier se termine par la finalisation du coût de revient', 'USE_FINALIZE');
  if (!['ordered', 'shipped', 'customs', 'arrived'].includes(f.status)) throw AppError.conflict(`Clôture impossible depuis le statut « ${f.status} »`);
  f.status = 'closed'; f.closedAt = new Date(); await recompute(f as never); await f.save(); return toDto(f.toObject() as Lean);
}
/** Intégration au stock : réception validée au coût rendu (événement stock, même transaction) ; le dossier passe à « intégré ». */
export async function integrate(companyId: Id, userId: Id, id: string, b: { warehouseId: string; serials?: Record<string, string[]> | undefined }) {
  const pre = await getOwn(companyId, id); await ensureLevels(companyId, pre.lines.map((l) => ({ productId: l.productId!, warehouseId: b.warehouseId }))); await ensureCounter(companyId, 'goodsReceipt');
  return withTransaction(async (session) => {
    const f = await getOwn(companyId, id, session); if (f.flow === 2) throw new AppError(409, 'Les marchandises de ce dossier entrent en stock par leurs bons de réception ; la finalisation ne crée aucune entrée', 'USE_RECEIPTS');
    if (f.status !== 'closed') throw AppError.conflict('Clôturez le dossier (frais figés) avant d’intégrer les marchandises au stock');
    if (!(await Warehouse.exists({ _id: b.warehouseId, companyId, isActive: true }).session(session))) throw AppError.badRequest('Magasin invalide');
    const number = await nextDocumentNumber(companyId, 'goodsReceipt', session);
    const [rc] = await GoodsReceipt.create([{ companyId, number, importFileId: f._id, supplierId: f.supplierId, supplier: f.supplier, warehouseId: b.warehouseId, receiptDate: startOfDay(new Date()), status: 'validated', validatedAt: new Date(), validatedBy: userId, createdBy: userId,
      lines: f.lines.map((l) => ({ importLineId: (l as { _id: Id })._id, productId: l.productId, designation: l.designation, quantity: l.quantity, unitCostMinor: Math.round((l.fobBaseMinor ?? 0) / l.quantity),
        extraUnitCostMinor: Math.round(((l.landedTotalMinor ?? 0) - (l.fobBaseMinor ?? 0)) / l.quantity), valueMinor: l.landedTotalMinor ?? 0, serials: b.serials?.[(l as { _id: Id })._id.toString()] ?? [] })) }] as never[], { session });
    await emitDomainEvent('goodsReceipt.validated', { companyId, documentId: rc!._id, session, userId, documentNumber: number });
    f.status = 'integrated'; f.warehouseId = b.warehouseId as never; f.receiptId = rc!._id; f.integratedAt = new Date(); await f.save({ session });
    return toDto(f.toObject() as Lean);
  });
}

// ---- Documents d'importation : suivi + fichiers (stockage sécurisé) ----
const UPLOAD_ROOT = path.resolve(process.cwd(), 'uploads');
export const ALLOWED_EXT = ['.pdf', '.png', '.jpg', '.jpeg', '.xlsx', '.csv', '.docx'] as const;
const IMPORT_BUCKET = 'importFiles';
export async function addDocument(companyId: Id, id: string, b: z.infer<typeof docBody>) {
  const f = await getOwn(companyId, id); if (f.documents.length >= 200) throw AppError.conflict('200 documents maximum par dossier');
  let linked: { type: string; id: string; number?: string | undefined } | undefined;
  if (b.linked) {
    if (b.linked.type === 'fee') { const c = f.charges.find((x) => String((x as { _id: Id })._id) === b.linked!.id); if (!c) throw AppError.badRequest('Frais inconnu dans ce dossier'); linked = { ...b.linked, number: c.label ?? undefined }; }
    else {
      const model = { order: PurchaseOrder, invoice: PurchaseInvoice, receipt: GoodsReceipt, payment: SupplierPayment }[b.linked.type] as typeof PurchaseOrder;
      const doc = await model.findOne({ _id: b.linked.id, companyId, supplierId: f.supplierId }).select('number').lean(); if (!doc) throw AppError.badRequest('Document métier introuvable pour ce fournisseur');
      linked = { ...b.linked, number: doc.number };
    }
  }
  f.documents.push({ name: b.name, kind: b.kind, status: 'pending', linked } as never); await f.save(); return toDto(f.toObject() as Lean);
}
export async function storeDocumentFile(companyId: Id, userId: Id, id: string, docId: string, file: { originalname: string; buffer: Buffer; size: number }) {
  const f = await getOwn(companyId, id); const d = f.documents.find((x) => String((x as { _id: Id })._id) === docId); if (!d) throw AppError.notFound('Document introuvable');
  const checked = inspect(file); if (!(ALLOWED_EXT as readonly string[]).includes(checked.ext)) throw AppError.badRequest(`Type de fichier non autorisé (${ALLOWED_EXT.join(', ')})`);
  // Dossier finalisé : un fichier déjà joint ne se remplace pas (le justificatif d'un coût figé est conservé)
  if (f.status === 'finalized' && (d.fileId || d.storedName)) throw new AppError(409, 'Dossier finalisé : ajoutez un nouveau document, l’existant est conservé', 'DOSSIER_FINALIZED');
  const previous = d.fileId; const fileId = await putFile(companyId, f._id, checked.name, checked.mime, file.buffer, IMPORT_BUCKET);
  d.fileId = fileId; d.fileName = checked.name; d.size = file.size; d.uploadedAt = new Date(); d.status = 'received'; d.mime = checked.mime; d.uploadedByName = (await User.findById(userId).select('name').lean())?.name; d.uploadedBy = userId as never;
  if (d.storedName) await fs.promises.rm(path.join(UPLOAD_ROOT, companyId.toString(), path.basename(d.storedName)), { force: true });
  d.storedName = undefined;
  try { await f.save(); } catch (e) { await deleteFile(fileId, IMPORT_BUCKET); throw e; }
  if (previous) await deleteFile(previous, IMPORT_BUCKET);
  return toDto(f.toObject() as Lean);
}
export async function documentFile(companyId: Id, id: string, docId: string) {
  const f = await getOwn(companyId, id); const d = f.documents.find((x) => String((x as { _id: Id })._id) === docId); if (!d || !(d.fileId || d.storedName)) throw AppError.notFound('Fichier introuvable');
  const name = d.fileName ?? 'document';
  return d.fileId ? { stream: openFile(d.fileId, IMPORT_BUCKET), name, mime: d.mime ?? 'application/octet-stream' } : { path: path.join(UPLOAD_ROOT, companyId.toString(), path.basename(d.storedName!)), name, mime: 'application/octet-stream' };
}
export async function removeDocument(companyId: Id, id: string, docId: string) {
  const f = await getOwn(companyId, id); const d = f.documents.find((x) => String((x as { _id: Id })._id) === docId); if (!d) throw AppError.notFound('Document introuvable');
  if (f.status === 'finalized' || f.status === 'integrated' || f.status === 'closed') throw AppError.conflict('Dossier finalisé ou clôturé : ses documents sont conservés');
  f.set('documents', f.documents.filter((x) => String((x as { _id: Id })._id) !== docId)); await f.save();
  if (d.fileId) await deleteFile(d.fileId, IMPORT_BUCKET); if (d.storedName) await fs.promises.rm(path.join(UPLOAD_ROOT, companyId.toString(), path.basename(d.storedName)), { force: true });
  return { dto: toDto(f.toObject() as Lean), name: d.name };
}
export async function setDocumentStatus(companyId: Id, id: string, docId: string, status: 'pending' | 'received') {
  const f = await getOwn(companyId, id); const d = f.documents.find((x) => String((x as { _id: Id })._id) === docId); if (!d) throw AppError.notFound('Document introuvable'); d.status = status; await f.save(); return toDto(f.toObject() as Lean);
}
/** Activités : journal d'audit réel du dossier. */
export async function activities(companyId: Id, id: string) {
  await getOwn(companyId, id);
  const [logs, users] = await Promise.all([AuditLog.find({ companyId, resource: 'import-file', resourceId: id }).sort({ at: -1 }).limit(200).lean(), User.find({ companyId }).select('name').lean()]);
  return { items: logs.map((l) => ({ at: l.at, action: l.action, user: users.find((u) => String(u._id) === String(l.userId))?.name ?? l.userName ?? null, meta: l.meta ?? null })) };
}
