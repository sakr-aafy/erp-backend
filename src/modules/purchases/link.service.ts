/** Rapprochement manuel de documents d'achat existants, documents associés et propositions. */
import { z } from 'zod';
import type { Types } from 'mongoose';
import { GoodsReceipt, LINK_KINDS, PurchaseInvoice, PurchaseLink, PurchaseOrder, StockMovement } from '../../models/logistics.model.js';
import { SupplierPayment, liveAllocations } from '../../models/finance.model.js';
import { AppError } from '../../utils/errors.js';
import { objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { once, type Idem } from '../../services/idempotency.js';
import { EPS, Ledger, orderOpen, round3 } from './purchase.links.js';
import { billableLines } from './invoice.service.js';

type Id = Types.ObjectId;
export const linkBody = z.object({ kind: z.enum(LINK_KINDS), orderId: objectId.optional(), orderLineId: objectId.optional(), invoiceId: objectId.optional(), invoiceLineId: objectId.optional(), receiptId: objectId.optional(), receiptLineId: objectId.optional(), quantity: z.number().gt(0).max(1e9) }).strict()
  .superRefine((v, ctx) => { const need = { order_invoice: ['orderId', 'orderLineId', 'invoiceId', 'invoiceLineId'], order_receipt: ['orderId', 'orderLineId', 'receiptId', 'receiptLineId'], invoice_receipt: ['invoiceId', 'invoiceLineId', 'receiptId', 'receiptLineId'] }[v.kind] as (keyof typeof v)[];
    for (const k of need) if (!v[k]) ctx.addIssue({ code: 'custom', path: [k], message: 'Requis pour ce rapprochement' }); });
export const unlinkBody = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

export const linkDto = (l: InstanceType<typeof PurchaseLink>) => ({ id: l._id.toString(), kind: l.kind, status: l.status, orderId: l.orderId?.toString() ?? null, invoiceId: l.invoiceId?.toString() ?? null, receiptId: l.receiptId?.toString() ?? null, quantity: l.quantity,
  appliedMinor: l.valuation?.appliedMinor ?? 0, varianceMinor: l.valuation?.varianceMinor ?? 0 });
export async function create(companyId: Id, userId: Id, b: z.infer<typeof linkBody>, idem?: Idem) {
  const r = await once(companyId, 'purchase-link', idem, async (session) => {
    const ledger = new Ledger(companyId, session, userId);
    const { id } = await ledger.link(b); await ledger.flush(); return id;
  });
  return { ...linkDto((await PurchaseLink.findById(r.id))!), replayed: r.replayed };
}
export async function remove(companyId: Id, userId: Id, id: string, reason: string) {
  return withTransaction(async (session) => { const ledger = new Ledger(companyId, session, userId); const l = await ledger.unlink(id, reason); await ledger.flush(); return linkDto(l); });
}

interface Candidate { kind: (typeof LINK_KINDS)[number]; orderId?: string; orderLineId?: string; invoiceId?: string; invoiceLineId?: string; receiptId?: string; receiptLineId?: string; line: string; other: string; maxQty: number; unit: string | null }
const lid = (l: unknown) => String((l as { _id: Id })._id);
export const candidatesQuery = z.object({ type: z.enum(['invoice', 'receipt']), id: objectId }).strict();
/** Rapprochements possibles d'une facture ou d'une réception enregistrée : même fournisseur, même article, quantités disponibles. */
export async function candidates(companyId: Id, q: z.infer<typeof candidatesQuery>) {
  const out: Candidate[] = [];
  const orders = async (supplierId: Id) => (await PurchaseOrder.find({ companyId, supplierId, status: { $in: ['confirmed', 'partially_received', 'received'] } }).sort({ orderDate: 1 }).limit(100).lean()).filter((o) => orderOpen(o.status));
  const linked = async (kind: Candidate['kind'], side: 'invoiceLineId' | 'receiptLineId', ids: string[]) => { const m = new Map<string, number>(); for (const l of await PurchaseLink.find({ companyId, kind, status: 'active', [side]: { $in: ids } }).lean()) m.set(String(l[side]), (m.get(String(l[side])) ?? 0) + l.quantity); return m; };
  const push = (c: Candidate) => { if (c.maxQty > EPS) out.push({ ...c, maxQty: round3(c.maxQty) }); };
  if (q.type === 'invoice') {
    const inv = await PurchaseInvoice.findOne({ _id: q.id, companyId }).lean(); if (!inv) throw AppError.notFound('Facture d’achat introuvable');
    if (inv.status !== 'validated') return { items: out };
    if (inv.flow === 2 && !inv.receivingClosed) {
      const available = await billableLines(companyId, { supplierId: String(inv.supplierId) });
      for (const il of inv.lines.filter((l) => l.stockable)) for (const a of available.filter((x) => x.productId === String(il.productId)))
        push({ kind: 'invoice_receipt', invoiceId: q.id, invoiceLineId: lid(il), receiptId: a.receiptId, receiptLineId: a.receiptLineId, line: il.designation, other: `Réception ${a.receiptNumber}`, maxQty: Math.min(a.availableQty, il.quantity - (il.receivedQty ?? 0)), unit: il.unit ?? null });
    }
    const mine = await linked('order_invoice', 'invoiceLineId', inv.lines.map(lid));
    for (const o of await orders(inv.supplierId)) { if (o.currency && inv.currency && o.currency !== inv.currency) continue;
      for (const il of inv.lines.filter((l) => l.productId)) for (const ol of o.lines.filter((x) => String(x.productId) === String(il.productId)))
        push({ kind: 'order_invoice', orderId: String(o._id), orderLineId: lid(ol), invoiceId: q.id, invoiceLineId: lid(il), line: il.designation, other: `Commande ${o.number}`, maxQty: Math.min(ol.quantity - (ol.invoicedQty ?? 0), il.quantity - (mine.get(lid(il)) ?? 0)), unit: il.unit ?? null }); }
  } else {
    const rc = await GoodsReceipt.findOne({ _id: q.id, companyId }).lean(); if (!rc) throw AppError.notFound('Réception introuvable');
    if (rc.status !== 'validated' || rc.importFileId) return { items: out };
    const available = (await billableLines(companyId, { receiptIds: [q.id] }));
    const invoices = await PurchaseInvoice.find({ companyId, supplierId: rc.supplierId, status: 'validated', flow: 2, receivingClosed: { $ne: true } }).sort({ invoiceDate: 1 }).limit(200).lean();
    for (const a of available) for (const i of invoices) for (const il of i.lines.filter((l) => l.stockable && String(l.productId) === a.productId))
      push({ kind: 'invoice_receipt', invoiceId: String(i._id), invoiceLineId: lid(il), receiptId: q.id, receiptLineId: a.receiptLineId, line: a.designation, other: `Facture ${i.number}`, maxQty: Math.min(a.availableQty, il.quantity - (il.receivedQty ?? 0)), unit: il.unit ?? null });
    const mine = await linked('order_receipt', 'receiptLineId', rc.lines.map(lid));
    for (const o of await orders(rc.supplierId)) for (const rl of rc.lines.filter((l) => l.quantity > 0)) for (const ol of o.lines.filter((x) => String(x.productId) === String(rl.productId)))
      push({ kind: 'order_receipt', orderId: String(o._id), orderLineId: lid(ol), receiptId: q.id, receiptLineId: lid(rl), line: rl.designation ?? '', other: `Commande ${o.number}`, maxQty: Math.min(ol.quantity - (ol.receivedQty ?? 0), rl.quantity - (mine.get(lid(rl)) ?? 0)), unit: ol.unit ?? null });
  }
  return { items: out };
}

export const relatedQuery = z.object({ type: z.enum(['order', 'invoice', 'receipt', 'payment']), id: objectId }).strict();
/** Documents réellement liés à un document d'achat ; chaque famille exige la permission de consultation de son module. */
export async function related(companyId: Id, q: z.infer<typeof relatedQuery>, perms: ReadonlySet<string>) {
  const orderIds = new Set<string>(); const invoiceIds = new Set<string>(); const receiptIds = new Set<string>();
  const collect = (l: { orderId?: unknown; invoiceId?: unknown; receiptId?: unknown }) => { if (l.orderId) orderIds.add(String(l.orderId)); if (l.invoiceId) invoiceIds.add(String(l.invoiceId)); if (l.receiptId) receiptIds.add(String(l.receiptId)); };
  if (q.type !== 'payment' && !perms.has('purchases:view')) throw AppError.forbidden('Permission requise : purchases:view');
  if (q.type === 'payment') {
    if (!perms.has('treasury:view')) throw AppError.forbidden('Permission requise : treasury:view');
    const p = await SupplierPayment.findOne({ _id: q.id, companyId }).lean(); if (!p) throw AppError.notFound('Règlement introuvable');
    for (const a of [...liveAllocations(p.allocations), ...(p.applications ?? []).filter((x) => x.status === 'active')]) invoiceIds.add(String(a.purchaseInvoiceId));
  } else {
    const field = { order: 'orderId', invoice: 'invoiceId', receipt: 'receiptId' }[q.type];
    const model = { order: PurchaseOrder, invoice: PurchaseInvoice, receipt: GoodsReceipt }[q.type] as typeof PurchaseOrder;
    const doc = await model.findOne({ _id: q.id, companyId }).lean() as Record<string, unknown> | null; if (!doc) throw AppError.notFound('Document introuvable');
    for (const l of await PurchaseLink.find({ companyId, [field]: q.id, status: 'active' }).lean()) collect(l);
    // Sources déclarées par des documents encore en brouillon (ou antérieurs au suivi par liens)
    collect({ orderId: doc['purchaseOrderId'], invoiceId: doc['purchaseInvoiceId'] });
    if (q.type === 'order') { for (const x of await PurchaseInvoice.find({ companyId, purchaseOrderId: q.id }).select('_id').lean()) invoiceIds.add(String(x._id)); for (const x of await GoodsReceipt.find({ companyId, purchaseOrderId: q.id }).select('_id').lean()) receiptIds.add(String(x._id)); }
    if (q.type === 'invoice') for (const x of await GoodsReceipt.find({ companyId, purchaseInvoiceId: q.id }).select('_id').lean()) receiptIds.add(String(x._id));
    ({ order: orderIds, invoice: invoiceIds, receipt: receiptIds })[q.type].delete(q.id);
  }
  const can = perms.has('purchases:view');
  const [orders, invoices, receipts] = can ? await Promise.all([
    PurchaseOrder.find({ companyId, _id: { $in: [...orderIds] } }).select('number status orderDate').sort({ orderDate: 1 }).lean(),
    PurchaseInvoice.find({ companyId, _id: { $in: [...invoiceIds] } }).select('number supplierInvoiceNumber status invoiceDate paymentStatus').sort({ invoiceDate: 1 }).lean(),
    GoodsReceipt.find({ companyId, _id: { $in: [...receiptIds] } }).select('number status receiptDate').sort({ receiptDate: 1 }).lean(),
  ]) : [[], [], []];
  const payments = perms.has('treasury:view') && q.type === 'invoice' ? await SupplierPayment.find({ companyId, $or: [{ allocations: { $elemMatch: { purchaseInvoiceId: q.id, status: { $ne: 'cancelled' } } } }, { 'applications.purchaseInvoiceId': q.id }] }).select('number paidAt status method cheque.status').sort({ paidAt: 1 }).lean() : [];
  const movements = perms.has('inventory:view') && q.type === 'receipt' ? await StockMovement.countDocuments({ companyId, 'source.id': q.id }) : 0;
  return {
    orders: orders.map((o) => ({ id: String(o._id), number: o.number, date: o.orderDate, status: o.status })),
    invoices: invoices.map((i) => ({ id: String(i._id), number: i.number ?? i.supplierInvoiceNumber, date: i.invoiceDate, status: i.status, paymentStatus: i.paymentStatus ?? null })),
    receipts: receipts.map((r) => ({ id: String(r._id), number: r.number, date: r.receiptDate, status: r.status })),
    payments: payments.map((p) => ({ id: String(p._id), number: p.number, date: p.paidAt, status: p.status, method: p.method, chequeStatus: p.cheque?.status ?? null })),
    movements, restricted: [!can && 'documents', !perms.has('treasury:view') && 'payments'].filter(Boolean),
  };
}
