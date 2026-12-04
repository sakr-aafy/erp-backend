import { z } from 'zod';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureFinanceCounters } from '../../services/accounting.service.js';
import type { ClientSession, QueryFilter, Types } from 'mongoose';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, PurchaseOrder, type PurchaseInvoiceDoc } from '../../models/logistics.model.js';
import { SupplierPayment } from '../../models/finance.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { Product } from '../../models/product.model.js';
import { AppError } from '../../utils/errors.js';
import { buildSort, escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { allocateProportional } from '../../services/calculation.service.js';
import { once, type Idem } from '../../services/idempotency.js';
import { rangeFilter } from '../sales/document.http.js';
import { buildPurchaseLines, documentCurrency, loadSupplier, purchaseLineBody } from './purchase.builder.js';
import { carriedOver } from '../products/units.js';
import { baseTtcOf, currencies, openBaseOf, openOf, rateFor, settledBaseOf, toBase, documentRate } from './purchase.money.js';
import { EPS, Ledger, round3 } from './purchase.links.js';
import { classificationBody, classificationDto, classify, importWarnings, refKey } from './purchase.common.js';

type Id = Types.ObjectId; type Lean = PurchaseInvoiceDoc & { _id: Id; createdAt?: Date };
export const invoiceBody = z.object({ supplierId: objectId, purchaseOrderId: objectId.optional(), supplierInvoiceNumber: z.string().trim().min(1).max(60), invoiceDate: z.coerce.date().optional(), dueDate: z.coerce.date().optional(),
  /** Absentes : conditions de la commande source, sinon de la fiche fournisseur (copie propre à la facture). */
  paymentTerms: z.string().trim().max(500).optional(),
  /** Devise : facultative (fiche fournisseur ou documents sources ; une autre valeur est refusée). Taux COMPTABLE de la facture. */
  currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: z.number().gt(0).max(1e6).optional(),
  schedule: z.array(z.object({ dueDate: z.coerce.date(), percent: z.number().gt(0).max(100) }).strict()).max(24).refine((s) => !s.length || Math.abs(s.reduce((a, b) => a + b.percent, 0) - 100) < 0.001, 'Le total des échéances doit faire 100 %').optional(),
  lines: z.array(purchaseLineBody).min(1).max(300), notes: z.string().trim().max(2000).optional(), ...classificationBody }).strict();
type Body = z.infer<typeof invoiceBody>;
const sid = (v: unknown) => (v ? String(v) : null);

/** Échéances avec la part réglée : paiements et avances soldent les échéances dans l'ordre. */
function scheduleDto(i: Lean) {
  const rows = i.schedule?.length ? i.schedule : i.status === 'validated' ? [{ dueDate: i.dueDate ?? i.invoiceDate, amountMinor: i.totals.totalTtcMinor ?? 0 }] : [];
  let paid = i.paidMinor ?? 0;
  return [...rows].sort((a, b) => +a.dueDate - +b.dueDate).map((s) => { const p = Math.min(paid, s.amountMinor); paid -= p; return { dueDate: s.dueDate, amountMinor: s.amountMinor, paidMinor: p, openMinor: s.amountMinor - p }; });
}
export const toDto = (i: Lean) => {
  const goods = i.lines.filter((l) => l.stockable);
  const invoiced = goods.reduce((s, l) => s + l.quantity, 0); const received = goods.reduce((s, l) => s + (l.receivedQty ?? 0), 0);
  const tracked = i.flow === 2 && !i.receivingClosed;
  return {
    id: i._id.toString(), number: i.number ?? null, supplierInvoiceNumber: i.supplierInvoiceNumber, status: i.status, supplierId: i.supplierId.toString(), supplier: i.supplier, purchaseOrderId: sid(i.purchaseOrderId),
    invoiceDate: i.invoiceDate, dueDate: i.dueDate ?? null, paymentTerms: i.paymentTerms ?? null, totals: i.totals, notes: i.notes ?? null, variances: i.variances ?? [], editable: i.status === 'draft',
    currency: i.currency ?? null, exchangeRate: i.exchangeRate ?? null, ...classificationDto(i), base: i.status === 'validated' ? { totalHtMinor: i.base?.totalHtMinor ?? i.totals.totalHtMinor, totalVatMinor: i.base?.totalVatMinor ?? i.totals.totalVatMinor, totalTtcMinor: baseTtcOf(i) } : null,
    lines: i.lines.map((l) => ({ id: (l as unknown as { _id: Id })._id.toString(), orderLineId: sid(l.orderLineId), productId: sid(l.productId), reference: l.reference ?? null, designation: l.designation, unit: l.unit ?? null, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct ?? 0, vat: l.vat, netHtMinor: l.netHtMinor, baseNetMinor: l.baseNetMinor ?? null,
      stockable: l.stockable ?? null, importedMinor: l.importedMinor ?? 0, importedVatMinor: l.importedVatMinor ?? 0, receivedQty: l.receivedQty ?? 0, remainingToReceiveQty: l.stockable && tracked ? Math.max(0, round3(l.quantity - (l.receivedQty ?? 0))) : 0,
      receipts: (l.receipts ?? []).map((r) => ({ receiptId: String(r.receiptId), receiptLineId: String(r.receiptLineId), quantity: r.quantity })) })),
    receiving: { tracked, invoicedQty: round3(invoiced), receivedQty: round3(received), remainingQty: tracked ? Math.max(0, round3(invoiced - received)) : 0, pct: invoiced ? Math.min(100, Math.round((received / invoiced) * 100)) : null, closed: !!i.receivingClosed },
    validatedAt: i.validatedAt ?? null, paidMinor: i.paidMinor ?? 0, paymentStatus: i.paymentStatus ?? 'unpaid', balanceDueMinor: i.status === 'validated' ? openOf(i) : null,
    settledBaseMinor: i.status === 'validated' ? settledBaseOf(i) : null, balanceDueBaseMinor: i.status === 'validated' ? openBaseOf(i) : null, schedule: scheduleDto(i), createdAt: i.createdAt,
  };
};

export async function list(companyId: Id, f: { q?: string | undefined; status?: string | undefined; supplierId?: string | undefined; currency?: string | undefined; purchaseType?: string | undefined; importDossierId?: string | undefined; from?: Date | undefined; to?: Date | undefined; page: number; limit: number; sort?: string | undefined }) {
  const filter: QueryFilter<PurchaseInvoiceDoc> = { companyId, ...(f.purchaseType && { purchaseType: f.purchaseType }), ...(f.importDossierId && { importDossierId: f.importDossierId }) } as QueryFilter<PurchaseInvoiceDoc>; if (f.status) filter.status = f.status as never; if (f.supplierId) filter.supplierId = f.supplierId as never;
  if (f.currency) filter.currency = f.currency.toUpperCase() as never;
  const r = rangeFilter(f.from, f.to); if (r) filter.invoiceDate = r;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { supplierInvoiceNumber: rx }, { 'supplier.name': rx }]; }
  const [items, total] = await Promise.all([PurchaseInvoice.find(filter).sort(buildSort(f.sort, ['number', 'invoiceDate', 'createdAt'], { invoiceDate: -1, _id: -1 })).skip((f.page - 1) * f.limit).limit(f.limit).lean(), PurchaseInvoice.countDocuments(filter)]);
  return { items: items.map((i) => ({ ...toDto(i as unknown as Lean), lines: undefined, schedule: undefined })), total, page: f.page, limit: f.limit };
}
export async function getOwn(companyId: Id, id: string, session?: ClientSession) { const i = await PurchaseInvoice.findOne({ _id: id, companyId }).session(session ?? null).lean(); if (!i) throw AppError.notFound('Facture d’achat introuvable'); return i as unknown as Lean; }
export async function get(companyId: Id, id: string) {
  const i = await getOwn(companyId, id);
  const links = await PurchaseLink.find({ companyId, invoiceId: i._id, kind: 'invoice_receipt' }).sort({ createdAt: 1 }).lean();
  const receipts = await GoodsReceipt.find({ companyId, _id: { $in: [...links.map((l) => l.receiptId!), ...i.lines.flatMap((l) => (l.receipts ?? []).map((r) => r.receiptId))] } }).select('number receiptDate').lean();
  const numberOf = (rid: unknown) => receipts.find((r) => String(r._id) === String(rid))?.number ?? null;
  return { ...toDto(i), warnings: i.status === 'validated' ? await importWarnings(companyId, i.supplierId, i.lines.filter((l) => l.stockable && (l.receivedQty ?? 0) < l.quantity).map((l) => l.productId), i.importDossierId) : [],
    receiptLinks: links.map((l) => ({ id: l._id.toString(), invoiceLineId: String(l.invoiceLineId), receiptId: String(l.receiptId), receiptNumber: numberOf(l.receiptId), receiptDate: receipts.find((r) => String(r._id) === String(l.receiptId))?.receiptDate ?? null, quantity: l.quantity, status: l.status, removeReason: l.removeReason ?? null, auto: !!l.auto, migrated: !!l.migrated,
      appliedMinor: l.valuation?.appliedMinor ?? 0, varianceMinor: l.valuation?.varianceMinor ?? 0 })) };
}

async function build(companyId: Id, b: Body, session: ClientSession, current?: Lean) {
  const sup = await loadSupplier(companyId, b.supplierId, session); const date = startOfDay(b.invoiceDate ?? current?.invoiceDate ?? new Date());
  const c = await currencies(companyId, session);
  const kept = current && String(current.supplierId) === String(sup._id) ? current.currency : null;
  const po = b.purchaseOrderId ? await PurchaseOrder.findOne({ _id: b.purchaseOrderId, companyId }).session(session).lean() : null;
  if (b.purchaseOrderId && (!po || String(po.supplierId) !== String(sup._id))) throw AppError.badRequest('Commande introuvable pour ce fournisseur');
  // Devise imposée par le document modifié, la commande ou les réceptions facturées ; sinon celle de la fiche
  const sourceIds = [...new Set(b.lines.flatMap((l) => (l.receipts ?? []).map((r) => r.receiptId)))];
  const sources = sourceIds.length ? await GoodsReceipt.find({ companyId, _id: { $in: sourceIds } }).select('currency').session(session).lean() : [];
  const used = [...new Set([...(po ? [po.currency ?? c.base] : []), ...sources.map((r) => r.currency ?? c.base)])];
  if (used.length > 1) throw new AppError(409, `Devises différentes (${used.join(', ')}) : facturez-les séparément`, 'CURRENCY_MISMATCH');
  const currency = documentCurrency(sup, b.currency, current && String(current.supplierId) === String(sup._id) ? kept ?? c.base : used[0]); c.assert(currency);
  if (used[0] && used[0] !== currency) throw new AppError(409, `Les documents sources sont en ${used[0]} : la facture est en ${currency}`, 'CURRENCY_MISMATCH');
  const typed = b.exchangeRate ?? (current && current.currency === currency ? current.exchangeRate ?? undefined : undefined);
  const exchangeRate = currency === c.base ? rateFor(c, currency, b.exchangeRate, '') : typed === undefined ? undefined : rateFor(c, currency, typed, 'de la facture');
  let exempt: ((l: Body['lines'][number]) => boolean) | undefined;
  let order: { importDossierId?: Id | null; purchaseType?: string | null } | undefined;
  if (b.purchaseOrderId) {
    order = po!;
    if (b.lines.some((l) => l.orderLineId && !po!.lines.some((x) => String((x as { _id: Id })._id) === l.orderLineId))) throw AppError.badRequest('Ligne de commande inconnue');
    exempt = (l) => { const ol = po!.lines.find((x) => String((x as { _id: Id })._id) === l.orderLineId); return !!ol && carriedOver(l.quantity, ol.quantity, ol.receivedQty, (ol.receivedQty ?? 0) - (ol.invoicedQty ?? 0), ol.quantity - (ol.invoicedQty ?? 0)); };
  } else if (b.lines.some((l) => l.orderLineId)) throw AppError.badRequest('Indiquez la commande des lignes rattachées');
  const built = await buildPurchaseLines(companyId, b.lines, date, session, { currency, baseCurrency: c.base, exempt: (l) => !!l.receipts?.length || !!exempt?.(l) });
  await assertSources(companyId, sup._id, built.lines, session);
  const supplierRefKey = refKey(b.supplierInvoiceNumber);
  const dup = await PurchaseInvoice.findOne({ companyId, supplierId: sup._id, ...(current && { _id: { $ne: current._id } }), $or: [{ supplierRefKey }, { supplierRefKey: null, supplierInvoiceNumber: new RegExp(`^\\s*${escapeRegex(b.supplierInvoiceNumber.trim())}\\s*$`, 'i') }] }).session(session).lean();
  if (dup) throw new AppError(409, `La facture fournisseur « ${dup.supplierInvoiceNumber} » est déjà enregistrée pour ce fournisseur${dup.number ? ` (${dup.number})` : ''}`, 'DUPLICATE_SUPPLIER_INVOICE', { invoiceId: String(dup._id) });
  const schedule = (b.schedule ?? []).map((s) => ({ dueDate: startOfDay(s.dueDate), percent: s.percent }));
  const amounts = schedule.length ? allocateProportional(built.totals.totalTtcMinor, schedule.map((s) => Math.round(s.percent * 100))) : [];
  const receiptIds = [...new Set(b.lines.flatMap((l) => (l.receipts ?? []).map((r) => r.receiptId)))];
  const receipts = receiptIds.length ? await GoodsReceipt.find({ companyId, _id: { $in: receiptIds } }).select('importDossierId purchaseType').session(session).lean() : [];
  const kind = await classify(companyId, sup, b, [order, ...receipts], session, kept === null && current ? undefined : current);
  const paymentTerms = b.paymentTerms ?? (current && String(current.supplierId) === String(sup._id) ? current.paymentTerms : po?.paymentTerms ?? sup.paymentTerms) ?? undefined;
  return { paymentTerms, kind, sup, date, currency, exchangeRate, supplierRefKey, schedule: schedule.map((s, k) => ({ dueDate: s.dueDate, amountMinor: amounts[k]! })), ...built };
}
/** Contrôles des réceptions annoncées par un brouillon ; la disponibilité est re-contrôlée à l'enregistrement définitif. */
async function assertSources(companyId: Id, supplierId: Id, lines: { productId?: Id | undefined; designation: string; quantity: number; stockable: boolean; receipts?: { receiptId: string; receiptLineId: string; quantity: number }[] | undefined }[], session: ClientSession) {
  const seen = new Set<string>();
  for (const l of lines) {
    if (!l.receipts?.length) continue;
    if (!l.stockable) throw AppError.badRequest(`« ${l.designation} » : ligne non stockable, aucune réception à facturer`);
    if (l.receipts.reduce((s, r) => s + r.quantity, 0) > l.quantity + EPS) throw AppError.badRequest(`« ${l.designation} » : les quantités des réceptions dépassent la quantité facturée`);
    for (const s of l.receipts) {
      if (seen.has(s.receiptLineId)) throw AppError.badRequest('Une ligne de réception ne peut être reprise qu’une fois dans la facture'); seen.add(s.receiptLineId);
      const r = await GoodsReceipt.findOne({ _id: s.receiptId, companyId }).session(session).lean(); const rl = r?.lines.find((x) => String((x as { _id: Id })._id) === s.receiptLineId);
      if (!r || !rl || String(r.supplierId) !== String(supplierId)) throw AppError.badRequest('Réception introuvable pour ce fournisseur');
      if (r.status !== 'validated' || r.importFileId) throw new AppError(409, `Réception ${r.number} non facturable`, 'RECEIPT_NOT_BILLABLE');
      if (String(rl.productId) !== String(l.productId)) throw new AppError(409, `« ${l.designation} » : l’article diffère de la réception ${r.number}`, 'PRODUCT_MISMATCH');
    }
  }
}
const fields = (b: Body, x: Awaited<ReturnType<typeof build>>) => ({ supplierId: x.sup._id, supplier: { name: x.sup.name, taxId: x.sup.taxId }, supplierInvoiceNumber: b.supplierInvoiceNumber, supplierRefKey: x.supplierRefKey, purchaseOrderId: b.purchaseOrderId ?? null, invoiceDate: x.date, dueDate: b.dueDate ?? null, paymentTerms: x.paymentTerms,
  currency: x.currency, exchangeRate: x.exchangeRate ?? null, schedule: x.schedule, lines: x.lines, totals: x.totals, notes: b.notes, purchaseType: x.kind.purchaseType, importDossierId: x.kind.importDossierId ?? null });

export async function create(companyId: Id, userId: Id, b: Body, idem?: Idem) {
  const r = await once(companyId, 'purchase-invoice', idem, async (session) => {
    const [i] = await PurchaseInvoice.create([{ companyId, ...fields(b, await build(companyId, b, session)), createdBy: userId }] as never[], { session });
    return i!._id as Id;
  });
  return { ...toDto(await getOwn(companyId, r.id.toString())), replayed: r.replayed };
}
export async function update(companyId: Id, id: string, b: Body) {
  return withTransaction(async (session) => {
    const cur = await getOwn(companyId, id, session); if (cur.status !== 'draft') throw AppError.conflict('Facture d’achat validée : non modifiable');
    const u = await PurchaseInvoice.findOneAndUpdate({ _id: id, companyId, status: 'draft' }, { $set: fields(b, await build(companyId, b, session, cur)) }, { returnDocument: 'after', session }).lean();
    if (!u) throw AppError.conflict('La facture a changé entre-temps'); return toDto(u as unknown as Lean);
  });
}
export async function remove(companyId: Id, id: string) { const i = await getOwn(companyId, id); if (i.status !== 'draft') throw AppError.conflict('Une facture d’achat validée ne se supprime pas'); await PurchaseInvoice.deleteOne({ _id: id, companyId, status: 'draft' }); return i; }

/**
 * ENREGISTREMENT DÉFINITIF : dette fournisseur (valeur comptable au taux de la facture), échéances, rapprochements annoncés
 * (commande, réceptions). Aucun mouvement de stock : seule une réception en crée ; une facture couvrant une réception provisoire
 * régularise la valeur de la part encore en stock.
 */
export async function validate(companyId: Id, userId: Id, id: string, b: { exchangeRate?: number | undefined } = {}) {
  await ensureFinanceCounters(companyId);
  const pre = await getOwn(companyId, id); await ensureCounter(companyId, 'purchaseInvoice', startOfDay(pre.invoiceDate));
  return withTransaction(async (session) => {
    const inv = await PurchaseInvoice.findOne({ _id: id, companyId }).session(session); if (!inv) throw AppError.notFound('Facture d’achat introuvable');
    if (inv.status !== 'draft') throw AppError.conflict('Facture déjà validée');
    const c = await currencies(companyId, session); const currency = inv.currency ?? c.base;
    const rate = await documentRate(companyId, c, currency, b.exchangeRate ?? (currency === c.base ? undefined : inv.exchangeRate), startOfDay(inv.invoiceDate), session);
    // Valeur comptable initiale en devise de base : fixée ici, jamais recalculée par les paiements
    const ttcBase = toBase(c, inv.totals.totalTtcMinor ?? 0, currency, rate);
    const vatBase = (inv.totals.vatGroups ?? []).reduce((s, g) => s + toBase(c, g.vatMinor ?? 0, currency, rate), 0);
    const htBase = ttcBase - vatBase;
    const nets = inv.lines.map((l) => l.netHtMinor ?? 0); const baseNets = nets.some((n) => n > 0) ? allocateProportional(htBase, nets) : nets.map(() => 0);
    const products = new Map((await Product.find({ companyId, _id: { $in: inv.lines.map((l) => l.productId).filter(Boolean) as Id[] } }).select('kind').session(session).lean()).map((p) => [String(p._id), p.kind]));
    inv.lines.forEach((l, k) => { l.baseNetMinor = baseNets[k]; l.stockable = !!l.productId && products.get(String(l.productId)) !== 'service'; l.receivedQty = 0; l.receivedValueMinor = 0; });
    const total = inv.totals.totalTtcMinor ?? 0;
    if (!inv.schedule.length || inv.schedule.reduce((s, x) => s + x.amountMinor, 0) !== total) {
      const sup = await Supplier.findOne({ _id: inv.supplierId, companyId }).select('paymentDelayDays').session(session).lean();
      inv.set('schedule', [{ dueDate: inv.dueDate ?? new Date(startOfDay(inv.invoiceDate).getTime() + (sup?.paymentDelayDays ?? 0) * 86_400_000), amountMinor: total }]);
    }
    const number = await nextDocumentNumber(companyId, 'purchaseInvoice', session, startOfDay(inv.invoiceDate));
    inv.set({ currency, exchangeRate: rate, exchangeRateDate: startOfDay(inv.invoiceDate), base: { totalHtMinor: htBase, totalVatMinor: vatBase, totalTtcMinor: ttcBase }, settledBaseMinor: 0, paidMinor: 0, paymentStatus: total === 0 ? 'paid' : 'unpaid', flow: 2,
      number, dueDate: [...inv.schedule].sort((a, x) => +a.dueDate - +x.dueDate)[0]!.dueDate });
    if (!inv.purchaseType) inv.purchaseType = (await Supplier.findOne({ _id: inv.supplierId, companyId }).select('isForeign').session(session).lean())?.isForeign ? 'import' : 'local';
    const ledger = new Ledger(companyId, session, userId); ledger.adopt('invoice', inv);
    const variances: { lineId?: Id; type: string; message: string; ordered?: number; received?: number; invoiced?: number; orderPriceMinor?: number; invoicePriceMinor?: number }[] = [];
    for (const l of inv.lines) {
      const lineId = (l as unknown as { _id: Id })._id;
      if (inv.purchaseOrderId && l.orderLineId) {
        await ledger.link({ kind: 'order_invoice', orderId: inv.purchaseOrderId, orderLineId: l.orderLineId, invoiceId: inv._id, invoiceLineId: lineId, quantity: l.quantity });
        const order = await ledger.order(inv.purchaseOrderId); const ol = order.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(l.orderLineId))!;
        if (l.unitPriceMinor !== ol.unitPriceMinor || (l.discountPct ?? 0) !== (ol.discountPct ?? 0)) variances.push({ lineId, type: 'price', message: `Écart de prix sur « ${l.designation} »`, ordered: ol.quantity, received: ol.receivedQty ?? 0, invoiced: l.quantity, orderPriceMinor: ol.unitPriceMinor, invoicePriceMinor: l.unitPriceMinor });
      }
    }
    for (const l of inv.lines) for (const s of l.receipts ?? []) await ledger.link({ kind: 'invoice_receipt', invoiceId: inv._id, invoiceLineId: (l as unknown as { _id: Id })._id, receiptId: s.receiptId, receiptLineId: s.receiptLineId, quantity: s.quantity });
    inv.set({ status: 'validated', validatedAt: new Date(), validatedBy: userId, variances });
    await ledger.flush();
    await Supplier.updateOne({ _id: inv.supplierId, companyId }, { $inc: { balanceMinor: ttcBase } }, { session }); // dette en devise de base
    await emitDomainEvent('purchaseInvoice.validated', { companyId, documentId: inv._id, session, userId, documentNumber: number });
    return toDto(inv.toObject() as unknown as Lean);
  });
}

// ---------- Pré-remplissages ----------
/** Quantités reçues et non facturées d'une réception (une réception antérieure est bornée par le suivi de sa commande). */
export async function billableLines(companyId: Id, f: { supplierId?: string | undefined; receiptIds?: string[] | undefined; orderId?: string | undefined }) {
  const receipts = await GoodsReceipt.find({ companyId, status: 'validated', importFileId: null, ...(f.supplierId && { supplierId: f.supplierId }), ...(f.receiptIds && { _id: { $in: f.receiptIds } }), ...(f.orderId && { $or: [{ purchaseOrderId: f.orderId }] }) }).sort({ receiptDate: 1, _id: 1 }).limit(500).lean();
  const orders = new Map((await PurchaseOrder.find({ companyId, _id: { $in: receipts.map((r) => r.purchaseOrderId).filter(Boolean) as Id[] } }).lean()).map((o) => [String(o._id), o]));
  const links = await PurchaseLink.find({ companyId, kind: 'order_receipt', status: 'active', receiptId: { $in: receipts.map((r) => r._id) } }).lean();
  const others = await PurchaseOrder.find({ companyId, _id: { $in: links.map((l) => l.orderId!).filter((x) => !orders.has(String(x))) } }).lean();
  for (const o of others) orders.set(String(o._id), o);
  const products = new Map((await Product.find({ companyId, _id: { $in: receipts.flatMap((r) => r.lines.map((l) => l.productId!)) } }).select('reference name vatRateCode').lean()).map((p) => [String(p._id), p]));
  const legacyRoom = new Map<string, number>();
  return receipts.flatMap((r) => r.lines.flatMap((l) => {
    const lineId = String((l as { _id: Id })._id);
    const link = links.find((x) => String(x.receiptLineId) === lineId);
    const orderId = link?.orderId ?? (l.orderLineId ? r.purchaseOrderId : undefined); const orderLineId = link?.orderLineId ?? l.orderLineId;
    const order = orderId ? orders.get(String(orderId)) : undefined; const ol = order?.lines.find((x) => String((x as { _id: Id })._id) === String(orderLineId));
    let available = round3(l.quantity - (l.invoicedQty ?? 0));
    if (r.flow !== 2 && ol) { const k = String(orderLineId); const room = legacyRoom.get(k) ?? Math.max(0, (ol.receivedQty ?? 0) - (ol.invoicedQty ?? 0)); available = Math.min(available, room); legacyRoom.set(k, round3(room - available)); }
    if (available <= EPS) return [];
    const p = products.get(String(l.productId));
    const price = ol ? { currency: order!.currency ?? null, unitPriceMinor: ol.unitPriceMinor, discountPct: ol.discountPct ?? 0, vatCode: ol.vat?.code ?? p?.vatRateCode ?? null }
      : { currency: r.currency ?? null, unitPriceMinor: l.unitPriceMinor ?? null, discountPct: 0, vatCode: p?.vatRateCode ?? null };
    return [{ receiptId: String(r._id), receiptNumber: r.number, receiptDate: r.receiptDate, supplierId: String(r.supplierId), supplierName: r.supplier?.name ?? null, receiptLineId: lineId, productId: String(l.productId), reference: p?.reference ?? null, designation: l.designation ?? p?.name ?? '',
      receivedQty: l.quantity, invoicedQty: round3(l.quantity - available), availableQty: available, orderId: order ? String(order._id) : null, orderNumber: order?.number ?? null, orderLineId: ol ? String(orderLineId) : null, ...price }];
  }));
}
export const fromReceiptsBody = z.object({ lines: z.array(z.object({ receiptId: objectId, receiptLineId: objectId, quantity: z.number().gt(0).max(1e9).optional() }).strict()).min(1).max(300) }).strict();
/** Brouillon proposé pour facturer des réceptions : les lignes de conditions identiques sont regroupées, jamais les autres. */
export async function draftFromReceipts(companyId: Id, b: z.infer<typeof fromReceiptsBody>) {
  const all = await billableLines(companyId, { receiptIds: [...new Set(b.lines.map((l) => l.receiptId))] });
  const picked = b.lines.map((l) => {
    const x = all.find((a) => a.receiptId === l.receiptId && a.receiptLineId === l.receiptLineId);
    if (!x) throw new AppError(409, 'Une des lignes choisies n’a plus de quantité à facturer', 'NOTHING_TO_BILL');
    const quantity = l.quantity ?? x.availableQty;
    if (quantity > x.availableQty + EPS) throw new AppError(409, `« ${x.designation} » : au plus ${x.availableQty} à facturer sur ${x.receiptNumber}`, 'QUANTITY_EXCEEDED');
    return { ...x, quantity };
  });
  if (new Set(picked.map((p) => p.supplierId)).size !== 1) throw new AppError(409, 'Les réceptions choisies concernent des fournisseurs différents', 'SUPPLIER_MISMATCH');
  const c = await currencies(companyId); const used = [...new Set(picked.map((p) => p.currency ?? c.base))];
  if (used.length > 1) throw new AppError(409, `Devises différentes (${used.join(', ')}) : facturez-les séparément`, 'CURRENCY_MISMATCH');
  const orderIds = [...new Set(picked.map((p) => p.orderId))]; const single = orderIds.length === 1 && orderIds[0] ? orderIds[0] : null;
  const groups = new Map<string, { productId: string; designation: string; quantity: number; unitPriceMinor: number | null; discountPct: number; vatCode: string | null; orderLineId?: string; receipts: { receiptId: string; receiptLineId: string; quantity: number }[] }>();
  for (const p of picked) {
    const key = [p.productId, p.orderLineId ?? '', p.unitPriceMinor ?? '?', p.discountPct, p.vatCode ?? ''].join('|');
    const g = groups.get(key) ?? { productId: p.productId, designation: p.designation, quantity: 0, unitPriceMinor: p.unitPriceMinor, discountPct: p.discountPct, vatCode: p.vatCode, ...(single && p.orderLineId && { orderLineId: p.orderLineId }), receipts: [] };
    g.quantity = round3(g.quantity + p.quantity); g.receipts.push({ receiptId: p.receiptId, receiptLineId: p.receiptLineId, quantity: p.quantity }); groups.set(key, g);
  }
  // Conditions de paiement affichées dès la saisie : celles de la commande unique, sinon celles de la fiche (même ordre qu'à l'enregistrement)
  const po = single ? await PurchaseOrder.findOne({ _id: single, companyId }, { paymentTerms: 1 }).lean() : null;
  const paymentTerms = po?.paymentTerms ?? (await Supplier.findOne({ _id: picked[0]!.supplierId, companyId }, { paymentTerms: 1 }).lean())?.paymentTerms;
  return { supplierId: picked[0]!.supplierId, ...(single && { purchaseOrderId: single }), currency: used[0]!, ...(paymentTerms && { paymentTerms }), lines: [...groups.values()] };
}

/** Pré-remplissage depuis une commande : quantités commandées non encore facturées, avec les réceptions disponibles. */
export async function draftFromOrder(companyId: Id, orderId: string) {
  const po = await PurchaseOrder.findOne({ _id: orderId, companyId }).lean(); if (!po) throw AppError.notFound('Commande introuvable');
  const received = (await billableLines(companyId, { supplierId: String(po.supplierId) })).filter((r) => r.orderId === orderId);
  const lines = po.lines.flatMap((l) => {
    const lid = (l as { _id: Id })._id.toString(); const quantity = round3(l.quantity - (l.invoicedQty ?? 0));
    if (quantity <= EPS) return [];
    let left = quantity;
    const receipts = received.filter((r) => r.orderLineId === lid).flatMap((r) => { const q = Math.min(left, r.availableQty); if (q <= EPS) return []; left = round3(left - q); return [{ receiptId: r.receiptId, receiptLineId: r.receiptLineId, quantity: q }]; });
    return [{ orderLineId: lid, ...(l.productId && { productId: l.productId.toString() }), designation: l.designation, quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct ?? 0, vatCode: l.vat?.code, ...(receipts.length && { receipts }) }];
  });
  return { supplierId: po.supplierId.toString(), purchaseOrderId: orderId, ...(po.currency && { currency: po.currency }), ...(po.paymentTerms && { paymentTerms: po.paymentTerms }), lines };
}
/** Avances et paiements d'une facture (affectations et imputations actives). */
export async function paymentsOf(companyId: Id, invoiceId: Id) {
  const list = await SupplierPayment.find({ companyId, $or: [{ 'allocations.purchaseInvoiceId': invoiceId }, { 'applications.purchaseInvoiceId': invoiceId }] }).sort({ paidAt: 1, _id: 1 }).lean();
  return list.flatMap((p) => [
    ...p.allocations.filter((a) => String(a.purchaseInvoiceId) === String(invoiceId)).map((a) => ({ paymentId: String(p._id), number: p.number, kind: 'payment' as const, date: p.paidAt, method: p.method, status: p.status, amountMinor: a.amountMinor, currency: p.currency ?? null, exchangeRate: p.exchangeRate ?? null, basePaidMinor: a.basePaidMinor ?? a.amountMinor, fxMinor: a.fxMinor ?? 0 })),
    ...(p.applications ?? []).filter((a) => String(a.purchaseInvoiceId) === String(invoiceId)).map((a) => ({ paymentId: String(p._id), number: p.number, kind: 'advance' as const, date: a.date ?? p.paidAt, method: p.method, status: p.status === 'active' ? a.status : p.status, amountMinor: a.amountMinor, currency: p.currency ?? null, exchangeRate: p.exchangeRate ?? null, basePaidMinor: a.baseAtAdvanceMinor ?? 0, fxMinor: a.fxMinor ?? 0 })),
  ]);
}
