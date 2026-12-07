import { z } from 'zod';
import type { ClientSession, QueryFilter, Types } from 'mongoose';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, PurchaseOrder, type PurchaseOrderDoc } from '../../models/logistics.model.js';
import { AppError } from '../../utils/errors.js';
import { buildSort, escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { assertCanOrder, assertSupplierActive } from '../suppliers/supplier.service.js';
import { rangeFilter } from '../sales/document.http.js';
import { buildPurchaseLines, documentCurrency, loadSupplier, purchaseLineBody } from './purchase.builder.js';
import { computeDocument } from '../../services/calculation.service.js';
import { progressOfOrder, serviceProducts, trackingOf } from './order.tracking.js';
import { currencies, rateFor } from './purchase.money.js';
import { addressesDto, orderAddresses } from './purchase.addresses.js';
import { classificationBody, classificationDto, classify } from './purchase.common.js';
import { EPS, round3 } from './purchase.links.js';

type Id = Types.ObjectId; type Lean = PurchaseOrderDoc & { _id: Id; createdAt?: Date };
export const orderBody = z.object({ supplierAddressId: objectId.nullable().optional(), receivingWarehouseId: objectId.nullable().optional(), supplierId: objectId, orderDate: z.coerce.date().optional(), expectedDate: z.coerce.date().optional(), lines: z.array(purchaseLineBody).min(1).max(300), notes: z.string().trim().max(2000).optional(),
  /** Absent : conditions de la fiche fournisseur. */
  paymentTerms: z.string().trim().max(500).optional(),
  /** Facultative : la devise vient de la fiche fournisseur ; une valeur différente est refusée. Le taux n'est qu'indicatif. */
  currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: z.number().gt(0).max(1e6).optional(), ...classificationBody }).strict();
type Body = z.infer<typeof orderBody>;
export const previewBody = z.object({ currency: z.string().trim().length(3).toUpperCase().optional(), date: z.coerce.date().optional(), lines: z.array(purchaseLineBody).min(1).max(300) }).strict();

/** TTC d'une ligne seule, par le service de calcul unique (information ; la TVA du document reste calculée par taux). */
type Taxed = { quantity: number; unitPriceMinor: number; discountPct?: number | null | undefined; vat?: { code?: string | null | undefined; regime?: string | null | undefined; ratePct?: number | null | undefined } | null | undefined };
const lineTtc = (l: Taxed) => computeDocument({ lines: [{ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct ?? 0, vatCode: l.vat?.code ?? '', vatRegime: (l.vat?.regime ?? 'exempt') as never, vatRatePct: l.vat?.ratePct ?? 0 }] }).totals.totalTtcMinor;

/** Aperçu des montants d'un document d'achat en cours de saisie : mêmes règles et même calcul qu'à l'enregistrement, rien n'est écrit. */
export async function preview(companyId: Id, b: z.infer<typeof previewBody>) {
  const c = await currencies(companyId); const currency = b.currency ?? c.base; c.assert(currency);
  const built = await buildPurchaseLines(companyId, b.lines, startOfDay(b.date ?? new Date()), undefined, { currency, baseCurrency: c.base, exempt: () => true });
  return { currency, lines: built.lines.map((l) => ({ netHtMinor: l.netHtMinor, ttcMinor: lineTtc(l), vat: l.vat })), totals: built.totals };
}

export const toDto = (o: Lean) => ({
  id: o._id.toString(), ...addressesDto(o), number: o.number, status: o.status, supplierId: o.supplierId.toString(), supplier: o.supplier, orderDate: o.orderDate, expectedDate: o.expectedDate ?? null, notes: o.notes ?? null, paymentTerms: o.paymentTerms ?? null, totals: o.totals,
  currency: o.currency ?? null, exchangeRate: o.exchangeRate ?? null, ...classificationDto(o),
  lines: o.lines.map((l) => ({ id: (l as { _id: Id })._id.toString(), productId: l.productId?.toString() ?? null, reference: l.reference ?? null, designation: l.designation, unit: l.unit ?? null, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct ?? 0,
    vat: l.vat, netHtMinor: l.netHtMinor, ttcMinor: lineTtc(l), stockable: l.stockable ?? !!l.productId, receivedQty: l.receivedQty ?? 0, invoicedQty: l.invoicedQty ?? 0, remainingQty: Math.max(0, l.quantity - (l.receivedQty ?? 0)), toInvoiceQty: Math.max(0, l.quantity - (l.invoicedQty ?? 0)) })),
  confirmedAt: o.confirmedAt ?? null, cancelReason: o.cancelReason ?? null, editable: o.status === 'draft', createdAt: o.createdAt });

export async function list(companyId: Id, f: { q?: string | undefined; status?: string | undefined; open?: boolean | undefined; supplierId?: string | undefined; purchaseType?: string | undefined; importDossierId?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number; sort?: string | undefined }) {
  const filter: QueryFilter<PurchaseOrderDoc> = { companyId, ...(f.purchaseType && { purchaseType: f.purchaseType }), ...(f.importDossierId && { importDossierId: f.importDossierId }) } as QueryFilter<PurchaseOrderDoc>;
  if (f.status) filter.status = f.status as never; if (f.supplierId) filter.supplierId = f.supplierId as never;
  if (f.open) filter.status = { $in: ['confirmed', 'partially_received'] } as never; // commandes en cours
  const r = rangeFilter(f.from, f.to); if (r) filter.orderDate = r;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { 'supplier.name': rx }]; }
  const [items, total] = await Promise.all([PurchaseOrder.find(filter).sort(buildSort(f.sort, ['number', 'orderDate', 'createdAt'], { orderDate: -1, _id: -1 })).skip((f.page - 1) * f.limit).limit(f.limit).lean(), PurchaseOrder.countDocuments(filter)]);
  const services = await serviceProducts(companyId, items as unknown as Lean[]);
  return { items: items.map((o) => ({ ...toDto({ ...o, lines: [] } as unknown as Lean), lines: undefined, ...progressOfOrder(o as unknown as Lean, services) })), total, page: f.page, limit: f.limit };
}
/** Commandes confirmées dont des quantités de biens restent à réceptionner (services exclus) : base de « Réception depuis des commandes ». */
export async function receivable(companyId: Id, f: { q?: string | undefined; supplierId?: string | undefined }) {
  const filter: QueryFilter<PurchaseOrderDoc> = { companyId, status: { $in: ['confirmed', 'partially_received'] } } as QueryFilter<PurchaseOrderDoc>;
  if (f.supplierId) filter.supplierId = f.supplierId as never;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { 'supplier.name': rx }]; }
  const orders = await PurchaseOrder.find(filter).sort({ orderDate: -1, _id: -1 }).limit(300).lean();
  const services = await serviceProducts(companyId, orders as unknown as Lean[]);
  const items = orders.map((o) => {
    const lines = o.lines.filter((l) => l.productId && !services.has(String(l.productId))).map((l) => ({ lineId: String((l as { _id: Id })._id), reference: l.reference ?? null, designation: l.designation, unit: l.unit ?? null, ordered: l.quantity, received: round3(l.receivedQty ?? 0), remaining: Math.max(0, round3(l.quantity - (l.receivedQty ?? 0))) }));
    const open = lines.filter((l) => l.remaining > EPS); const sum = (k: 'ordered' | 'received' | 'remaining') => round3(lines.reduce((t, l) => t + l[k], 0));
    return { id: o._id.toString(), number: o.number, supplierId: o.supplierId.toString(), supplierName: o.supplier?.name ?? '', orderDate: o.orderDate, purchaseType: o.purchaseType ?? null, currency: o.currency ?? null, importDossierId: o.importDossierId?.toString() ?? null,
      orderedQty: sum('ordered'), receivedQty: sum('received'), remainingQty: sum('remaining'), receptionLabel: progressOfOrder(o as unknown as Lean, services).reception.label, lines: open };
  }).filter((o) => o.lines.length);
  return { items };
}
export async function getOwn(companyId: Id, id: string, session?: ClientSession) { const o = await PurchaseOrder.findOne({ _id: id, companyId }).session(session ?? null).lean(); if (!o) throw AppError.notFound('Commande introuvable'); return o as Lean; }
export const get = async (c: Id, id: string) => toDto(await getOwn(c, id));
export const tracking = async (c: Id, id: string) => trackingOf(c, await getOwn(c, id));

async function currencyOf(companyId: Id, b: Body, sup: Parameters<typeof documentCurrency>[0], session: ClientSession, current?: { currency?: string | null | undefined; exchangeRate?: number | null | undefined }) {
  const c = await currencies(companyId, session);
  // Commande existante : sa devise est conservée, même si la fiche a changé depuis (antérieure aux devises : devise de base)
  const currency = documentCurrency(sup, b.currency, current && (current.currency ?? c.base)); c.assert(currency);
  const typed = b.exchangeRate ?? (currency === current?.currency ? current?.exchangeRate ?? undefined : undefined);
  return { base: c.base, currency, exchangeRate: currency === c.base ? 1 : typed === undefined ? undefined : rateFor(c, currency, typed, 'de la commande') };
}

export async function create(companyId: Id, userId: Id, b: Body) {
  const date = startOfDay(b.orderDate ?? new Date()); await ensureCounter(companyId, 'purchaseOrder', date);
  return withTransaction(async (session) => {
    const sup = await loadSupplier(companyId, b.supplierId, session); assertSupplierActive(sup);
    const money = await currencyOf(companyId, b, sup, session);
    const built = await buildPurchaseLines(companyId, b.lines, date, session, { checkStatus: true, currency: money.currency, baseCurrency: money.base });
    const number = await nextDocumentNumber(companyId, 'purchaseOrder', session, date);
    const addresses = await orderAddresses(companyId, sup, b, session);
    const kind = await classify(companyId, sup, b, [], session);
    const [o] = await PurchaseOrder.create([{ ...addresses, ...kind, companyId, number, supplierId: sup._id, supplier: { name: sup.name, taxId: sup.taxId }, orderDate: date, expectedDate: b.expectedDate, lines: built.lines, totals: built.totals, notes: b.notes, paymentTerms: b.paymentTerms ?? sup.paymentTerms, currency: money.currency, exchangeRate: money.exchangeRate, flow: 2, createdBy: userId }] as never[], { session });
    return toDto(o!.toObject() as Lean);
  });
}
export async function update(companyId: Id, id: string, b: Body) {
  const cur = await getOwn(companyId, id); if (cur.status !== 'draft') throw AppError.conflict('Seule une commande en brouillon est modifiable');
  const date = startOfDay(b.orderDate ?? cur.orderDate);
  return withTransaction(async (session) => {
    const sup = await loadSupplier(companyId, b.supplierId, session); const changed = String(cur.supplierId) !== String(sup._id); if (changed) assertSupplierActive(sup);
    const money = await currencyOf(companyId, b, sup, session, changed ? undefined : cur);
    const built = await buildPurchaseLines(companyId, b.lines, date, session, { checkStatus: true, currency: money.currency, baseCurrency: money.base });
    const addresses = await orderAddresses(companyId, sup, b, session, String(cur.supplierId) === String(sup._id) ? cur : { receivingAddress: cur.receivingAddress });
    const kind = await classify(companyId, sup, b, [], session, changed ? undefined : cur);
    const u = await PurchaseOrder.findOneAndUpdate({ _id: id, companyId, status: 'draft' }, { $set: { ...addresses, purchaseType: kind.purchaseType, importDossierId: kind.importDossierId ?? null, supplierId: sup._id, supplier: { name: sup.name, taxId: sup.taxId }, orderDate: date, expectedDate: b.expectedDate, lines: built.lines, totals: built.totals, notes: b.notes, paymentTerms: b.paymentTerms ?? (changed ? sup.paymentTerms : cur.paymentTerms), currency: money.currency, exchangeRate: money.exchangeRate ?? null, flow: 2 } }, { returnDocument: 'after', session }).lean();
    if (!u) throw AppError.conflict('La commande a changé entre-temps'); return toDto(u as Lean);
  });
}
export async function remove(companyId: Id, id: string) { const o = await getOwn(companyId, id); if (o.status !== 'draft') throw AppError.conflict('Seule une commande en brouillon se supprime : annulez une commande confirmée'); await PurchaseOrder.deleteOne({ _id: id, companyId, status: 'draft' }); return o; }

/** Validation (confirmation) : contrôle le blocage fournisseur (solde impayé > seuil paramétré). */
export async function confirm(companyId: Id, id: string) {
  return withTransaction(async (session) => {
    const o = await getOwn(companyId, id, session); if (o.status !== 'draft') throw AppError.conflict('Commande déjà confirmée ou annulée');
    await assertCanOrder(companyId, o.supplierId, session);
    const u = await PurchaseOrder.findOneAndUpdate({ _id: id, companyId, status: 'draft' }, { status: 'confirmed', confirmedAt: new Date() }, { returnDocument: 'after', session }).lean();
    if (!u) throw AppError.conflict('La commande a changé entre-temps'); return toDto(u as Lean);
  });
}
/** Annulation : impossible dès qu'une réception a été validée ou qu'une facture existe. */
export async function cancel(companyId: Id, id: string, reason: string) {
  return withTransaction(async (session) => {
    const o = await getOwn(companyId, id, session);
    if (o.status !== 'confirmed') throw AppError.conflict(o.status === 'draft' ? 'Brouillon : supprimez-le' : 'Annulation impossible : commande déjà réceptionnée ou annulée');
    if (await GoodsReceipt.exists({ companyId, purchaseOrderId: o._id, status: 'validated' }).session(session) || await PurchaseInvoice.exists({ companyId, purchaseOrderId: o._id }).session(session)
      || await PurchaseLink.exists({ companyId, orderId: o._id, status: 'active' }).session(session)) throw AppError.conflict('Annulation impossible : réceptions ou factures liées');
    const u = await PurchaseOrder.findOneAndUpdate({ _id: id, companyId, status: 'confirmed' }, { status: 'cancelled', cancelledAt: new Date(), cancelReason: reason }, { returnDocument: 'after', session }).lean();
    if (!u) throw AppError.conflict('La commande a changé entre-temps'); await GoodsReceipt.deleteMany({ companyId, purchaseOrderId: o._id, status: 'draft' }, { session });
    return toDto(u as Lean);
  });
}

/** Rapprochement commande / réception / facture : écarts de quantité et de prix, ligne par ligne (liens actifs). */
export async function reconciliation(companyId: Id, id: string) {
  const o = await getOwn(companyId, id);
  const links = await PurchaseLink.find({ companyId, orderId: o._id, kind: 'order_invoice', status: 'active' }).lean();
  const invoices = await PurchaseInvoice.find({ companyId, _id: { $in: links.map((l) => l.invoiceId!) } }).lean();
  const lines = o.lines.map((l) => {
    const lid = (l as { _id: Id })._id.toString();
    const mine = links.filter((x) => String(x.orderLineId) === lid).flatMap((x) => { const il = invoices.find((i) => String(i._id) === String(x.invoiceId))?.lines.find((v) => String((v as { _id: Id })._id) === String(x.invoiceLineId)); return il ? [{ q: x.quantity, il }] : []; });
    // Factures antérieures sans lien (non migrées) : le facturé reste celui suivi sur la commande
    const invoiced = l.invoicedQty ?? 0; const linked = mine.reduce((s, x) => s + x.q, 0);
    const invoicedValue = mine.reduce((s, x) => s + Math.round((x.il.netHtMinor ?? 0) * (x.q / x.il.quantity)), 0);
    const received = l.receivedQty ?? 0; const priceDiffMinor = linked ? invoicedValue - Math.round((l.netHtMinor ?? 0) * (linked / l.quantity)) : 0;
    const flags = [received < l.quantity ? 'Reçu < commandé' : '', invoiced > received ? 'Facturé > reçu' : '', invoiced < received ? 'Reçu non facturé' : '', priceDiffMinor !== 0 ? 'Écart de prix' : ''].filter(Boolean);
    return { lineId: lid, designation: l.designation, ordered: l.quantity, received, invoiced, receivedNotInvoiced: Math.max(0, received - invoiced), invoicedNotReceived: Math.max(0, invoiced - received), missing: Math.max(0, l.quantity - received), orderNetHtMinor: l.netHtMinor, invoicedNetHtMinor: invoicedValue, priceDiffMinor, flags };
  });
  return { orderId: id, number: o.number, status: o.status, currency: o.currency ?? null, lines, hasVariance: lines.some((l) => l.flags.some((f) => f !== 'Reçu non facturé')) };
}
