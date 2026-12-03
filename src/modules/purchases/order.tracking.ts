/**
 * Suivi d'une commande d'achat : avancements de réception et de facturation, quantités par ligne. Seules les réceptions et
 * factures VALIDÉES comptent (compteurs des lignes tenus par les rapprochements) ; les brouillons sont signalés à part.
 * Le pourcentage est pondéré par le net HT de chaque ligne : des unités différentes ne sont jamais additionnées.
 */
import type { Types } from 'mongoose';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, type PurchaseOrderDoc } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { BILLING_STATE_LABEL, weightedProgress, type ProgressState } from '../sales/tracking.js';
import { EPS, round3 } from './purchase.links.js';

type Id = Types.ObjectId; type Order = PurchaseOrderDoc & { _id: Id };
export const RECEPTION_STATE_LABEL: Record<ProgressState, string> = { none: 'Non réceptionnée', partial: 'Partiellement réceptionnée', full: 'Totalement réceptionnée' };

export async function serviceProducts(companyId: Id, orders: Order[]) {
  const ids = orders.flatMap((o) => o.lines.map((l) => l.productId)).filter(Boolean) as Id[];
  if (!ids.length) return new Set<string>();
  return new Set((await Product.find({ companyId, _id: { $in: ids }, kind: 'service' }).select('_id').lean()).map((p) => String(p._id)));
}
const receivable = (l: Order['lines'][number], services: Set<string>) => !!l.productId && !services.has(String(l.productId));

export function progressOfOrder(o: Order, services: Set<string>) {
  const goods = o.lines.filter((l) => receivable(l, services));
  const r = weightedProgress(goods.map((l) => ({ quantity: l.quantity, done: l.receivedQty ?? 0, weight: l.netHtMinor ?? 0 })));
  const b = weightedProgress(o.lines.map((l) => ({ quantity: l.quantity, done: l.invoicedQty ?? 0, weight: l.netHtMinor ?? 0 })));
  return { reception: { ...r, applicable: goods.length > 0, label: goods.length ? RECEPTION_STATE_LABEL[r.state] : 'Sans réception (services)' }, billing: { ...b, label: BILLING_STATE_LABEL[b.state] } };
}

export async function trackingOf(companyId: Id, o: Order) {
  const lineIds = o.lines.map((l) => (l as unknown as { _id: Id })._id);
  const links = await PurchaseLink.find({ companyId, orderId: o._id, status: 'active', kind: { $in: ['order_receipt', 'order_invoice'] } }).select('receiptId invoiceId').lean();
  const [receipts, invoices, services] = await Promise.all([
    GoodsReceipt.find({ companyId, $or: [{ purchaseOrderId: o._id }, { _id: { $in: links.map((l) => l.receiptId).filter(Boolean) as Id[] } }] }).select('status lines.orderLineId lines.quantity').lean(),
    PurchaseInvoice.find({ companyId, $or: [{ purchaseOrderId: o._id }, { _id: { $in: links.map((l) => l.invoiceId).filter(Boolean) as Id[] } }] }).select('status lines.orderLineId lines.quantity').lean(),
    serviceProducts(companyId, [o]),
  ]);
  const drafted = (docs: { status?: string | null; lines: { orderLineId?: unknown; quantity: number }[] }[], id: Id) => round3(docs.filter((d) => d.status === 'draft').flatMap((d) => d.lines).filter((l) => String(l.orderLineId) === String(id)).reduce((s, l) => s + l.quantity, 0));
  const p = progressOfOrder(o, services);
  const count = (docs: { status?: string | null }[]) => ({ count: docs.length, validatedCount: docs.filter((d) => d.status === 'validated').length });
  return {
    orderId: o._id.toString(), status: o.status,
    reception: { ...p.reception, ...count(receipts) }, billing: { ...p.billing, ...count(invoices) },
    lines: o.lines.map((l, k) => {
      const id = lineIds[k]!; const goods = receivable(l, services); const received = round3(l.receivedQty ?? 0); const invoiced = round3(l.invoicedQty ?? 0);
      const left = (v: number) => (v > EPS ? round3(v) : 0);
      return { lineId: String(id), position: (k + 1) * 10, reference: l.reference ?? null, designation: l.designation, unit: l.unit ?? null, receivable: goods, ordered: l.quantity,
        received: goods ? received : null, remainingToReceive: goods ? left(l.quantity - received) : null, invoiced, receivedNotInvoiced: goods ? left(received - invoiced) : null, remainingToBill: left(l.quantity - invoiced),
        inDraftReceipts: drafted(receipts, id), inDraftInvoices: drafted(invoices, id) };
    }),
    method: 'Quantités des réceptions et factures validées. Pourcentages pondérés par le montant net HT de chaque ligne : les quantités d’unités différentes ne sont pas additionnées ; les services ne se réceptionnent pas.',
  };
}
