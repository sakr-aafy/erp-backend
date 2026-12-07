import { z } from 'zod';
import type { ClientSession, Types } from 'mongoose';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, PurchaseOrder, StockMovement, Warehouse, type GoodsReceiptDoc } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { ensureLevels } from '../../services/stock.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { once, type Idem } from '../../services/idempotency.js';
import { minorInt } from '../parties/party.shared.js';
import { resolveAddress, type AddressSnapshot } from '../parties/delivery-address.js';
import { rangeFilter } from '../sales/document.http.js';
import { BILLING_STATE_LABEL, weightedProgress } from '../sales/tracking.js';
import { addressesDto, receivingSnapshot } from './purchase.addresses.js';
import { assertQuantities, carriedOver } from '../products/units.js';
import { supplierCurrency } from './purchase.builder.js';
import { currencies, portion, toBase, documentRate } from './purchase.money.js';
import { EPS, Ledger, orderOpen, round3 } from './purchase.links.js';
import { classificationBody, classificationDto, classify, importWarnings, refKey } from './purchase.common.js';
import { ImportFile } from '../../models/logistics.model.js';
import { storeTotals } from '../imports/dossier.state.js';
import { syncMachines } from '../machines/machine.sync.js';

type Id = Types.ObjectId; type Lean = GoodsReceiptDoc & { _id: Id; createdAt?: Date };
const qtyZ = z.number().min(0).max(1e9).refine((q) => Math.abs(q * 1000 - Math.round(q * 1000)) < 1e-6, '3 décimales maximum');
export const receiptLineBody = z.object({
  orderLineId: objectId.optional(), invoiceLineId: objectId.optional(), productId: objectId.optional(),
  /** Quantité acceptée (entrée en stock). */
  quantity: qtyZ, expectedQty: qtyZ.optional(), rejectedQty: qtyZ.optional(), damagedQty: qtyZ.optional(), missingQty: qtyZ.optional(), reason: z.string().trim().max(300).optional(),
  serials: z.array(z.string().trim().min(1)).max(1000).optional(),
  /** Réception sans commande ni facture : prix unitaire HT servant à la valorisation provisoire. */
  unitPriceMinor: minorInt.optional(),
}).strict();
export const receiptBody = z.object({
  /** Adresse du fournisseur : absente = celle de la commande ; null = aucune. */
  supplierAddressId: objectId.nullable().optional(),
  supplierId: objectId.optional(), purchaseOrderId: objectId.optional(), purchaseInvoiceId: objectId.optional(), warehouseId: objectId, receiptDate: z.coerce.date().optional(), deliveryNoteRef: z.string().trim().max(60).optional(), notes: z.string().trim().max(1000).optional(),
  /** Valorisation provisoire en devise : devise des prix et taux appliqué à la date de réception. */
  currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: z.number().gt(0).max(1e6).optional(),
  lines: z.array(receiptLineBody).min(1).max(300), ...classificationBody,
}).strict();
type Body = z.infer<typeof receiptBody>;
const sid = (v: unknown) => (v ? String(v) : null);

export const toDto = (r: Lean) => ({ ...addressesDto(r), id: r._id.toString(), number: r.number, status: r.status, purchaseOrderId: sid(r.purchaseOrderId), purchaseInvoiceId: sid(r.purchaseInvoiceId), importFileId: sid(r.importFileId), supplierId: r.supplierId.toString(), supplier: r.supplier, warehouseId: r.warehouseId!.toString(),
  receiptDate: r.receiptDate, deliveryNoteRef: r.deliveryNoteRef ?? null, notes: r.notes ?? null, validatedAt: r.validatedAt ?? null, editable: r.status === 'draft' && !r.importFileId, ...classificationDto(r), currency: r.currency ?? null, exchangeRate: r.exchangeRate ?? null,
  lines: r.lines.map((l) => { const accepted = l.quantity; const rejected = l.rejectedQty ?? 0; const damaged = l.damagedQty ?? 0;
    return { id: (l as unknown as { _id: Id })._id.toString(), orderLineId: sid(l.orderLineId), invoiceLineId: sid(l.invoiceLineId), productId: l.productId!.toString(), designation: l.designation ?? null, quantity: accepted,
      expectedQty: l.expectedQty ?? null, receivedQty: round3(accepted + rejected + damaged), acceptedQty: accepted, rejectedQty: rejected, damagedQty: damaged, missingQty: l.missingQty ?? 0, reason: l.reason ?? null,
      invoicedQty: l.invoicedQty ?? 0, toInvoiceQty: r.status === 'validated' && !r.importFileId ? Math.max(0, round3(accepted - (l.invoicedQty ?? 0))) : 0,
      unitPriceMinor: l.unitPriceMinor ?? null, unitCostMinor: l.unitCostMinor ?? 0, extraUnitCostMinor: l.extraUnitCostMinor ?? 0, valueMinor: l.valueMinor ?? 0, serials: l.serials ?? [],
      valuation: l.valuation?.status ? { status: l.valuation.status, basis: l.valuation.basis ?? null, currency: l.valuation.currency ?? null, rate: l.valuation.rate ?? null, unitPriceMinor: l.valuation.unitPriceMinor ?? null } : null }; }),
  createdAt: r.createdAt });

interface Built { orderLineId?: Id | undefined; invoiceId?: Id | undefined; invoiceLineId?: Id | undefined; productId: Id; designation: string; quantity: number; expectedQty?: number | undefined; rejectedQty: number; damagedQty: number; missingQty: number; reason?: string | undefined; serials: string[]; unitPriceMinor?: number | undefined; unitCostMinor: number; valueMinor: number;
  valuation?: { status: 'provisional' | 'final'; basis: 'invoice' | 'order' | 'manual'; currency: string; rate: number; unitPriceMinor: number } | undefined; invoicedQty: number; invoicedValueMinor: number }

/** Contrôles et valorisation d'une réception à partir de ses sources (commande, facture ou aucune). */
async function prepare(companyId: Id, b: Body, session: ClientSession, current?: Lean) {
  const po = b.purchaseOrderId ? await PurchaseOrder.findOne({ _id: b.purchaseOrderId, companyId }).session(session).lean() : null;
  if (b.purchaseOrderId && !po) throw AppError.badRequest('Commande introuvable');
  if (po && po.status !== 'confirmed' && po.status !== 'partially_received') throw AppError.conflict('Seule une commande confirmée et non soldée peut être réceptionnée');
  const inv = b.purchaseInvoiceId ? await PurchaseInvoice.findOne({ _id: b.purchaseInvoiceId, companyId }).session(session).lean() : null;
  if (b.purchaseInvoiceId && !inv) throw AppError.badRequest('Facture d’achat introuvable');
  if (inv && inv.status !== 'validated') throw new AppError(409, 'Enregistrez définitivement la facture avant de la réceptionner', 'INVOICE_NOT_VALIDATED');
  if (inv && (inv.flow !== 2 || inv.receivingClosed)) throw new AppError(409, 'Facture antérieure au suivi des réceptions : aucun rattachement possible sans migration ou vérification', 'RECEIVING_CLOSED');
  const suppliers = [...new Set([b.supplierId, po && String(po.supplierId), inv && String(inv.supplierId), current && String(current.supplierId)].filter(Boolean) as string[])];
  if (suppliers.length > 1) throw new AppError(409, 'La réception et ses documents sources doivent concerner le même fournisseur', 'SUPPLIER_MISMATCH');
  if (!suppliers.length) throw AppError.badRequest('Indiquez le fournisseur');
  const supplier = await Supplier.findOne({ _id: suppliers[0], companyId }).session(session).lean(); if (!supplier) throw AppError.badRequest('Fournisseur invalide');
  if (!(await Warehouse.exists({ _id: b.warehouseId, companyId, isActive: true }).session(session))) throw AppError.badRequest('Magasin invalide');
  const date = startOfDay(b.receiptDate ?? current?.receiptDate ?? new Date());
  const c = await currencies(companyId, session);
  const currency = b.currency ?? po?.currency ?? inv?.currency ?? (po ? c.base : supplierCurrency(supplier, c.base)); c.assert(currency);
  if (po?.currency && b.currency && b.currency !== po.currency) throw new AppError(409, `La réception d’une commande en ${po.currency} se valorise dans cette devise`, 'CURRENCY_MISMATCH');

  const sources = b.lines.map((l) => {
    if (l.orderLineId && !po) throw AppError.badRequest('Indiquez la commande des lignes rattachées');
    if (l.invoiceLineId && !inv) throw AppError.badRequest('Indiquez la facture des lignes rattachées');
    const ol = l.orderLineId ? po!.lines.find((x) => String((x as { _id: Id })._id) === l.orderLineId) : undefined;
    if (l.orderLineId && !ol) throw AppError.badRequest('Ligne de commande inconnue');
    const il = l.invoiceLineId ? inv!.lines.find((x) => String((x as unknown as { _id: Id })._id) === l.invoiceLineId) : undefined;
    if (l.invoiceLineId && !il) throw AppError.badRequest('Ligne de facture inconnue');
    const productId = (il?.productId ?? ol?.productId ?? l.productId) as Id | string | undefined;
    if (!productId) throw AppError.badRequest(ol || il ? `« ${(il ?? ol)!.designation} » : ligne libre, non stockable` : 'Choisissez l’article de chaque ligne');
    for (const other of [ol?.productId, il?.productId, l.productId]) if (other && String(other) !== String(productId)) throw new AppError(409, 'Les lignes sources portent sur des articles différents', 'PRODUCT_MISMATCH');
    return { l, ol, il, productId: String(productId) };
  });
  const products = new Map((await Product.find({ companyId, _id: { $in: sources.map((s) => s.productId) } }).session(session).lean()).map((p) => [String(p._id), p]));
  // Quantités demandées par ligne source (une même ligne peut figurer plusieurs fois)
  const asked = new Map<string, number>();
  const lines: Built[] = [];
  for (const { l, ol, il, productId } of sources) {
    const p = products.get(productId); if (!p) throw AppError.badRequest('Article introuvable');
    const name = il?.designation ?? ol?.designation ?? p.name;
    if (p.kind === 'service') throw new AppError(409, `« ${name} » est un service : aucune réception ni mouvement de stock`, 'NOT_STOCKABLE');
    const rejected = l.rejectedQty ?? 0; const damaged = l.damagedQty ?? 0; const missing = l.missingQty ?? 0;
    if (l.quantity + rejected + damaged + missing <= 0) throw AppError.badRequest(`« ${name} » : indiquez une quantité acceptée, refusée, endommagée ou manquante`);
    if (l.expectedQty !== undefined && l.quantity + rejected + damaged + missing > l.expectedQty + EPS) throw new AppError(422, `« ${name} » : accepté + refusé + endommagé + manquant dépasse la quantité attendue (${l.expectedQty})`, 'QUALITY_MISMATCH');
    if (p.hasSerial && (l.serials?.length ?? 0) > l.quantity) throw AppError.badRequest(`« ${name} » : les numéros de série ne concernent que les unités acceptées`);
    if (l.serials && new Set(l.serials).size !== l.serials.length) throw AppError.badRequest(`« ${name} » : numéro de série saisi deux fois`);
    for (const [key, room, label] of [[ol && `o${l.orderLineId}`, ol ? ol.quantity - (ol.receivedQty ?? 0) : 0, 'de la commande'], [il && `i${l.invoiceLineId}`, il ? il.quantity - (il.receivedQty ?? 0) : 0, 'facturé']] as [string | undefined, number, string][]) {
      if (!key) continue; const total = (asked.get(key) ?? 0) + l.quantity; asked.set(key, total);
      if (total > room + EPS) throw new AppError(409, `« ${name} » : quantité acceptée ${round3(total)} supérieure au reste à recevoir ${label} (${Math.max(0, round3(room))})`, 'QUANTITY_EXCEEDED', { available: Math.max(0, round3(room)) });
    }
    let valuation: Built['valuation']; let value = 0;
    if (il) {
      value = portion(il.baseNetMinor ?? 0, il.receivedValueMinor ?? 0, il.receivedQty ?? 0, l.quantity, il.quantity);
      valuation = { status: 'final', basis: 'invoice', currency: inv!.currency ?? c.base, rate: inv!.exchangeRate ?? 1, unitPriceMinor: il.unitPriceMinor };
    } else if (l.quantity > 0) {
      let unit: number; let amount: number; let cur = currency;
      if (ol) { cur = po!.currency ?? c.base; unit = ol.unitPriceMinor; amount = portion(ol.netHtMinor ?? 0, ol.receivedValueMinor ?? 0, ol.receivedQty ?? 0, l.quantity, ol.quantity); }
      else {
        if (!l.unitPriceMinor) throw new AppError(422, `« ${name} » : sans commande ni facture, saisissez le prix unitaire servant à la valorisation provisoire`, 'PROVISIONAL_PRICE_REQUIRED');
        unit = l.unitPriceMinor; amount = Math.round(unit * l.quantity);
      }
      const rate = cur === c.base ? 1 : await documentRate(companyId, c, cur, b.exchangeRate ?? (current?.currency === cur && +startOfDay(current.receiptDate) === +date ? current.exchangeRate ?? undefined : undefined), date, session);
      value = toBase(c, amount, cur, rate); valuation = { status: 'provisional', basis: ol ? 'order' : 'manual', currency: cur, rate, unitPriceMinor: unit };
    }
    lines.push({ orderLineId: ol ? (ol as { _id: Id })._id : undefined, invoiceId: il ? inv!._id : undefined, invoiceLineId: il ? (il as unknown as { _id: Id })._id : undefined, productId: p._id, designation: name,
      quantity: l.quantity, expectedQty: l.expectedQty, rejectedQty: rejected, damagedQty: damaged, missingQty: missing, reason: l.reason, serials: l.serials ?? [], unitPriceMinor: !ol && !il ? l.unitPriceMinor : undefined,
      unitCostMinor: l.quantity ? Math.round(value / l.quantity) : 0, valueMinor: value, valuation, invoicedQty: 0, invoicedValueMinor: 0 });
  }
  await assertQuantities(companyId, sources.flatMap(({ l, ol, productId }) => [l.quantity, l.rejectedQty, l.damagedQty, l.missingQty, l.expectedQty].filter((q): q is number => !!q)
    .map((quantity) => ({ productId, quantity, exempt: !!ol && carriedOver(quantity, ol.quantity, ol.quantity - (ol.receivedQty ?? 0)) }))), session);
  const supplierAddress = resolveAddress(supplier, b.supplierAddressId, (current ? current.supplierAddress : po?.supplierAddress) as AddressSnapshot | null | undefined);
  const kind = await classify(companyId, supplier, b, [po, inv], session, current);
  const rates = [...new Set(lines.map((l) => (l.valuation && l.valuation.currency === currency ? l.valuation.rate : undefined)).filter(Boolean))];
  return { data: { supplierId: supplier._id, supplier: { name: supplier.name, taxId: supplier.taxId }, purchaseOrderId: po?._id, purchaseInvoiceId: inv?._id, warehouseId: b.warehouseId, receiptDate: date, notes: b.notes, deliveryNoteRef: b.deliveryNoteRef,
    purchaseType: kind.purchaseType, importDossierId: kind.importDossierId ?? null, currency, exchangeRate: b.exchangeRate ?? rates[0], lines, supplierAddress, receivingAddress: await receivingSnapshot(companyId, b.warehouseId, session), flow: 2 } };
}

/** Facturation d'une réception validée (hors importation) : pondérée par la valeur d'entrée de chaque ligne. */
function billingOf(r: Lean, lines: { quantity: number; invoicedQty: number; valueMinor: number }[]) {
  if (r.status !== 'validated' || r.importFileId) return null;
  const p = weightedProgress(lines.filter((l) => l.quantity > 0).map((l) => ({ quantity: l.quantity, done: l.invoicedQty, weight: l.valueMinor })));
  return { ...p, label: BILLING_STATE_LABEL[p.state] };
}
export async function list(companyId: Id, f: { q?: string | undefined; status?: string | undefined; purchaseOrderId?: string | undefined; supplierId?: string | undefined; purchaseType?: string | undefined; importDossierId?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number }) {
  const r = rangeFilter(f.from, f.to);
  const filter: Record<string, unknown> = { companyId, ...(f.status && { status: f.status }), ...(f.purchaseOrderId && { purchaseOrderId: f.purchaseOrderId }), ...(f.supplierId && { supplierId: f.supplierId }), ...(f.purchaseType && { purchaseType: f.purchaseType }), ...(f.importDossierId && { importDossierId: f.importDossierId }), ...(r && { receiptDate: r }) };
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { deliveryNoteRef: rx }, { 'supplier.name': rx }]; }
  const [items, total] = await Promise.all([GoodsReceipt.find(filter).sort({ receiptDate: -1, _id: -1 }).skip((f.page - 1) * f.limit).limit(f.limit).lean(), GoodsReceipt.countDocuments(filter)]);
  return { items: items.map((r) => { const d = toDto(r as unknown as Lean); const accepted = round3(d.lines.reduce((s, l) => s + l.quantity, 0)); const toInvoice = round3(d.lines.reduce((s, l) => s + l.toInvoiceQty, 0)); return { ...d, lines: undefined, acceptedQty: accepted, toInvoiceQty: toInvoice, billing: billingOf(r as unknown as Lean, d.lines) }; }), total, page: f.page, limit: f.limit };
}
export async function getOwn(companyId: Id, id: string, session?: ClientSession) { const r = await GoodsReceipt.findOne({ _id: id, companyId }).session(session ?? null).lean(); if (!r) throw AppError.notFound('Réception introuvable'); return r as unknown as Lean; }
export async function get(companyId: Id, id: string) {
  const r = await getOwn(companyId, id);
  const [links, movements] = await Promise.all([PurchaseLink.find({ companyId, receiptId: r._id, kind: 'invoice_receipt' }).sort({ createdAt: 1 }).lean(), StockMovement.find({ companyId, 'source.id': r._id }).sort({ createdAt: 1, _id: 1 }).lean()]);
  const invoices = await PurchaseInvoice.find({ companyId, _id: { $in: links.map((l) => l.invoiceId!) } }).select('number supplierInvoiceNumber').lean();
  const order = r.purchaseOrderId ? await PurchaseOrder.findOne({ _id: r.purchaseOrderId, companyId }).select('number').lean() : null;
  const dto = toDto(r);
  return { ...dto, orderNumber: order?.number ?? null, billing: billingOf(r, dto.lines), warnings: r.status === 'draft' ? await importWarnings(companyId, r.supplierId, r.lines.map((l) => l.productId), r.importDossierId) : [],
    invoiceLinks: links.map((l) => { const i = invoices.find((x) => String(x._id) === String(l.invoiceId)); return { id: l._id.toString(), receiptLineId: String(l.receiptLineId), invoiceId: String(l.invoiceId), invoiceNumber: i?.number ?? null, supplierInvoiceNumber: i?.supplierInvoiceNumber ?? null, quantity: l.quantity, status: l.status, removeReason: l.removeReason ?? null, auto: !!l.auto, migrated: !!l.migrated,
      provisionalMinor: l.valuation?.provisionalMinor ?? null, finalMinor: l.valuation?.finalMinor ?? null, appliedMinor: l.valuation?.appliedMinor ?? 0, varianceMinor: l.valuation?.varianceMinor ?? 0 }; }),
    movements: movements.map((m) => ({ id: m._id.toString(), reason: m.reason, direction: m.direction, quantity: m.quantity, valueMinor: m.valueMinor, productId: m.productId.toString(), at: (m as unknown as { createdAt: Date }).createdAt })) };
}

export async function create(companyId: Id, userId: Id, b: Body, idem?: Idem) {
  const date = startOfDay(b.receiptDate ?? new Date()); await ensureCounter(companyId, 'goodsReceipt', date);
  const r = await once(companyId, 'goods-receipt', idem, async (session) => {
    const { data } = await prepare(companyId, b, session); const number = await nextDocumentNumber(companyId, 'goodsReceipt', session, date);
    const [doc] = await GoodsReceipt.create([{ ...data, companyId, number, createdBy: userId }] as never[], { session });
    return doc!._id as Id;
  });
  const saved = await getOwn(companyId, r.id.toString());
  return { ...toDto(saved), replayed: r.replayed, warnings: await importWarnings(companyId, saved.supplierId, saved.lines.map((l) => l.productId), saved.importDossierId) };
}
/** Réception depuis des commandes : un brouillon par commande (la référence du BL fournisseur se saisit sur chaque réception : un même BL ne peut être réceptionné qu'une fois) (une réception n'a qu'une commande source), créés ensemble ou pas du tout. */
export const fromOrdersBody = z.object({
  warehouseId: objectId, receiptDate: z.coerce.date().optional(), notes: z.string().trim().max(1000).optional(),
  orders: z.array(z.object({ orderId: objectId, lines: z.array(z.object({ orderLineId: objectId, quantity: qtyZ.refine((q) => q > 0, 'Quantité positive requise') }).strict()).min(1).max(300) }).strict()).min(1).max(20),
}).strict();
export async function createFromOrders(companyId: Id, userId: Id, b: z.infer<typeof fromOrdersBody>) {
  const wanted = b.orders.map((o) => o.orderId);
  if (new Set(wanted).size !== wanted.length) throw AppError.badRequest('Une commande ne peut être choisie qu’une fois');
  const date = startOfDay(b.receiptDate ?? new Date()); await ensureCounter(companyId, 'goodsReceipt', date);
  const ids = await withTransaction(async (session) => {
    const orders = await PurchaseOrder.find({ _id: { $in: wanted }, companyId }).session(session).lean();
    if (orders.length !== wanted.length) throw AppError.badRequest('Commande introuvable');
    const profile = (o: (typeof orders)[number]) => [String(o.supplierId), o.currency ?? '', o.purchaseType ?? '', String(o.importDossierId ?? '')].join('|');
    if (new Set(orders.map(profile)).size > 1) throw new AppError(409, 'Commandes incompatibles : fournisseur, devise, type d’achat ou dossier d’importation différents', 'INCOMPATIBLE_ORDERS');
    const created: Id[] = [];
    for (const o of b.orders) {
      const body: Body = { purchaseOrderId: o.orderId, warehouseId: b.warehouseId, ...(b.receiptDate && { receiptDate: b.receiptDate }), ...(b.notes && { notes: b.notes }), lines: o.lines.map((l) => ({ orderLineId: l.orderLineId, quantity: l.quantity, expectedQty: l.quantity })) };
      const { data } = await prepare(companyId, body, session); const number = await nextDocumentNumber(companyId, 'goodsReceipt', session, date);
      const [doc] = await GoodsReceipt.create([{ ...data, companyId, number, createdBy: userId }] as never[], { session }); created.push(doc!._id as Id);
    }
    return created;
  });
  return { items: await Promise.all(ids.map(async (id) => toDto(await getOwn(companyId, id.toString())))) };
}
export async function update(companyId: Id, id: string, b: Body) {
  return withTransaction(async (session) => {
    const cur = await getOwn(companyId, id, session); if (cur.status !== 'draft') throw AppError.conflict('Réception validée : non modifiable'); if (cur.importFileId) throw AppError.conflict('Réception d’importation : gérée par le dossier');
    const { data } = await prepare(companyId, { ...b, purchaseOrderId: b.purchaseOrderId ?? cur.purchaseOrderId?.toString(), purchaseInvoiceId: b.purchaseInvoiceId ?? cur.purchaseInvoiceId?.toString() }, session, cur);
    const u = await GoodsReceipt.findOneAndUpdate({ _id: id, companyId, status: 'draft' }, { $set: data }, { returnDocument: 'after', session }).lean();
    if (!u) throw AppError.conflict('La réception a changé entre-temps'); return toDto(u as unknown as Lean);
  });
}
export async function remove(companyId: Id, id: string) { const r = await getOwn(companyId, id); if (r.status !== 'draft' || r.importFileId) throw AppError.conflict('Seule une réception en brouillon se supprime'); await GoodsReceipt.deleteOne({ _id: id, companyId, status: 'draft' }); return r; }

/**
 * ENREGISTREMENT DÉFINITIF : entrée en stock des seules quantités acceptées (même transaction), rapprochements avec la commande
 * et la facture sources, quantités re-contrôlées. Aucune facture ni dette n'est créée.
 */
export async function validate(companyId: Id, userId: Id, id: string) {
  const pre = await getOwn(companyId, id);
  await ensureLevels(companyId, pre.lines.map((l) => ({ productId: l.productId!, warehouseId: pre.warehouseId! })));
  try {
    return await withTransaction(async (session) => {
      const r = await GoodsReceipt.findOne({ _id: id, companyId }).session(session); if (!r) throw AppError.notFound('Réception introuvable');
      if (r.status !== 'draft') throw AppError.conflict('Réception déjà validée');
      if (r.importFileId) throw AppError.conflict('Réception d’importation : gérée par le dossier');
      const c = await currencies(companyId, session);
      // Réception préparée avant l'introduction des devises : valeur d'entrée au prix de la commande, en devise de base
      r.flow = 2; r.currency ??= c.base;
      r.purchaseType ??= (await Supplier.findOne({ _id: r.supplierId, companyId }).select('isForeign').session(session).lean())?.isForeign ? 'import' : 'local';
      if (r.importDossierId) {
        // Écriture sur le dossier : une finalisation simultanée entre en conflit et l'une des deux est rejouée
        const open = await ImportFile.updateOne({ _id: r.importDossierId, companyId, status: { $nin: ['finalized', 'cancelled'] } }, { $inc: { revision: 1 } }, { session });
        if (!open.matchedCount) throw new AppError(409, 'Dossier d’importation finalisé ou annulé : la réception ne peut plus y entrer', 'DOSSIER_FINALIZED');
      }
      if (r.deliveryNoteRef) {
        const key = refKey(r.deliveryNoteRef);
        const same = await GoodsReceipt.findOne({ companyId, supplierId: r.supplierId, _id: { $ne: r._id }, status: 'validated', $or: [{ deliveryNoteKey: key }, { deliveryNoteKey: null, deliveryNoteRef: new RegExp(`^\\s*${escapeRegex(r.deliveryNoteRef.trim())}\\s*$`, 'i') }] }).session(session).lean();
        if (same) throw new AppError(409, `Le bon de livraison « ${r.deliveryNoteRef} » de ce fournisseur est déjà réceptionné (${same.number})`, 'DUPLICATE_DELIVERY_NOTE');
        r.deliveryNoteKey = key;
      }
      const ledger = new Ledger(companyId, session, userId); ledger.adopt('receipt', r);
      for (const l of r.lines) {
        const lineId = (l as unknown as { _id: Id })._id; l.invoicedQty = 0; l.invoicedValueMinor = 0;
        if (!(l.quantity > 0)) { l.valueMinor = 0; l.unitCostMinor = 0; continue; }
        if (l.orderLineId && r.purchaseOrderId) {
          const order = await ledger.order(r.purchaseOrderId);
          if (!orderOpen(order.status)) throw AppError.conflict('Commande non réceptionnable');
          const { orderValueMinor } = await ledger.link({ kind: 'order_receipt', orderId: order._id, orderLineId: l.orderLineId, receiptId: r._id, receiptLineId: lineId, quantity: l.quantity });
          if (!l.invoiceLineId) {
            const cur = order.currency ?? c.base;
            const ol = order.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(l.orderLineId))!;
            const rate = cur === c.base ? 1 : await documentRate(companyId, c, cur, l.valuation?.currency === cur ? l.valuation.rate ?? undefined : r.currency === cur ? r.exchangeRate ?? undefined : undefined, r.receiptDate, session);
            l.valueMinor = toBase(c, orderValueMinor!, cur, rate); l.unitCostMinor = Math.round(l.valueMinor / l.quantity);
            l.set('valuation', { status: 'provisional', basis: 'order', currency: cur, rate, unitPriceMinor: ol.unitPriceMinor });
          }
        }
        // Valeur d'entrée d'une ligne issue d'une facture : sa part comptable, fixée par le rapprochement
        if (l.invoiceLineId && l.invoiceId) await ledger.link({ kind: 'invoice_receipt', invoiceId: l.invoiceId, invoiceLineId: l.invoiceLineId, receiptId: r._id, receiptLineId: lineId, quantity: l.quantity });
      }
      r.set({ status: 'validated', validatedAt: new Date(), validatedBy: userId });
      await ledger.flush();
      // Entrée de stock : abonné du module Stock (idempotent, même transaction)
      await emitDomainEvent('goodsReceipt.validated', { companyId, documentId: r._id, session, userId, documentNumber: r.number });
      await syncMachines(companyId, [r._id], session, { reason: 'receipt', userId, claim: true });
      if (r.importDossierId) await storeTotals(companyId, r.importDossierId, session);
      return toDto(r.toObject() as unknown as Lean);
    });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError(409, 'Ce bon de livraison fournisseur est déjà réceptionné', 'DUPLICATE_DELIVERY_NOTE');
    throw e;
  }
}
