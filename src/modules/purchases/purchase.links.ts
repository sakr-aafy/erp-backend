/**
 * Rapprochements ligne à ligne entre commande, facture et réception, dans n'importe quel ordre.
 *
 * Un seul point d'écriture : il contrôle la société, le fournisseur, l'article, l'unité, la devise et les quantités disponibles,
 * tient les compteurs des lignes, conserve le lien (historique) et régularise la valeur de stock lorsque la facture couvre une
 * réception provisoire. Toujours appelé dans une transaction : deux demandes simultanées sur les mêmes lignes écrivent les mêmes
 * documents, la seconde est rejouée sur l'état à jour et refusée si la quantité n'est plus disponible.
 */
import { Types, type ClientSession, type HydratedDocument } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink, PurchaseOrder, type GoodsReceiptDoc, type PurchaseInvoiceDoc, type PurchaseLinkDoc, type PurchaseOrderDoc } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { AppError } from '../../utils/errors.js';
import { adjustValue } from '../../services/stock.service.js';
import { portion } from './purchase.money.js';
import { storeTotals } from '../imports/dossier.state.js';
import { syncMachines } from '../machines/machine.sync.js';

type Id = Types.ObjectId;
type Order = HydratedDocument<PurchaseOrderDoc>; type Invoice = HydratedDocument<PurchaseInvoiceDoc>; type Receipt = HydratedDocument<GoodsReceiptDoc>;
export type OrderLine = Order['lines'][number] & { _id: Id }; export type InvoiceLine = Invoice['lines'][number] & { _id: Id }; export type ReceiptLine = Receipt['lines'][number] & { _id: Id };
export type LinkKind = PurchaseLinkDoc['kind'];
export interface LinkRequest { kind: LinkKind; orderId?: string | Id | null | undefined; orderLineId?: string | Id | null | undefined; invoiceId?: string | Id | null | undefined; invoiceLineId?: string | Id | null | undefined; receiptId?: string | Id | null | undefined; receiptLineId?: string | Id | null | undefined; quantity: number; auto?: boolean }

export const EPS = 1e-9;
export const round3 = (n: number) => Math.round(n * 1000) / 1000;
const short = (kind: 'ordered' | 'received' | 'invoiced' | 'accepted', designation: string, wanted: number, room: number) => {
  const what = { ordered: 'quantité commandée restant à facturer', received: 'quantité restant à recevoir', invoiced: 'quantité reçue restant à facturer', accepted: 'quantité restant disponible' }[kind];
  return new AppError(409, `« ${designation} » : ${wanted} demandé(s) mais ${what} : ${Math.max(0, round3(room))}`, 'QUANTITY_EXCEEDED', { requested: wanted, available: Math.max(0, round3(room)) });
};
export const orderOpen = (s: string) => s === 'confirmed' || s === 'partially_received' || s === 'received';

export class Ledger {
  private orders = new Map<string, Order>(); private invoices = new Map<string, Invoice>(); private receipts = new Map<string, Receipt>();
  /** Documents en cours d'enregistrement définitif : considérés comme validés. */
  private validating = new Set<string>(); private dirty = new Set<string>(); private pending: { kind: LinkKind; orderLineId?: string | undefined; invoiceLineId?: string | undefined; receiptLineId?: string | undefined; quantity: number }[] = [];
  constructor(private companyId: Id, private session: ClientSession, private userId?: Id) {}

  adopt(kind: 'invoice' | 'receipt', doc: Invoice | Receipt) { const id = String(doc._id); if (kind === 'invoice') this.invoices.set(id, doc as Invoice); else this.receipts.set(id, doc as Receipt); this.validating.add(id); this.dirty.add(id); }
  async order(id: string | Id) { let d = this.orders.get(String(id)); if (!d) { d = (await PurchaseOrder.findOne({ _id: id, companyId: this.companyId }).session(this.session)) ?? undefined; if (!d) throw AppError.badRequest('Commande introuvable'); this.orders.set(String(id), d); } return d; }
  async invoice(id: string | Id) { let d = this.invoices.get(String(id)); if (!d) { d = (await PurchaseInvoice.findOne({ _id: id, companyId: this.companyId }).session(this.session)) ?? undefined; if (!d) throw AppError.badRequest('Facture d’achat introuvable'); this.invoices.set(String(id), d); } return d; }
  async receipt(id: string | Id) { let d = this.receipts.get(String(id)); if (!d) { d = (await GoodsReceipt.findOne({ _id: id, companyId: this.companyId }).session(this.session)) ?? undefined; if (!d) throw AppError.badRequest('Réception introuvable'); this.receipts.set(String(id), d); } return d; }
  line<L>(doc: { lines: unknown[] }, id: string | Id, label: string): L { const l = (doc.lines as (L & { _id: Id })[]).find((x) => String(x._id) === String(id)); if (!l) throw AppError.badRequest(`Ligne ${label} introuvable`); return l; }

  /**
   * Quantité d'une ligne de facture ou de réception déjà rattachée à des commandes. Une ligne antérieure au suivi par liens qui
   * désigne une ligne de commande est déjà entièrement comptée sur celle-ci (aucun second décompte sans migration).
   */
  private async orderLinked(side: 'invoiceLineId' | 'receiptLineId', kind: LinkKind, doc: Invoice | Receipt, line: InvoiceLine | ReceiptLine) {
    if (doc.flow !== 2 && doc.status === 'validated' && line.orderLineId && doc.purchaseOrderId) return { quantity: line.quantity, orderRef: { orderId: doc.purchaseOrderId, orderLineId: line.orderLineId } };
    const saved = await PurchaseLink.find({ companyId: this.companyId, kind, status: 'active', [side]: line._id }).session(this.session).lean();
    return { quantity: saved.reduce((s, l) => s + l.quantity, 0), orderRef: saved[0] ? { orderId: saved[0].orderId!, orderLineId: saved[0].orderLineId! } : null };
  }

  private compatible(supplierId: unknown, other: unknown, a: { productId?: unknown; unit?: unknown; designation?: string | null }, b: { productId?: unknown; unit?: unknown }) {
    if (String(supplierId) !== String(other)) throw new AppError(409, 'Les documents concernent des fournisseurs différents', 'SUPPLIER_MISMATCH');
    if (String(a.productId ?? '') !== String(b.productId ?? '')) throw new AppError(409, `« ${a.designation} » : les deux lignes ne portent pas sur le même article`, 'PRODUCT_MISMATCH');
    if (a.unit && b.unit && a.unit !== b.unit) throw new AppError(409, `« ${a.designation} » : unités incompatibles (${String(a.unit)} / ${String(b.unit)})`, 'UNIT_MISMATCH');
  }

  async link(r: LinkRequest): Promise<{ id: Id; orderValueMinor?: number }> {
    if (!(r.quantity > 0)) throw AppError.badRequest('Quantité à rapprocher : positive');
    const q = round3(r.quantity);
    if (r.kind === 'order_invoice') return this.orderInvoice(r, q);
    if (r.kind === 'order_receipt') return this.orderReceipt(r, q);
    return this.invoiceReceipt(r, q);
  }

  private async save(r: LinkRequest, q: number, extra: Record<string, unknown>) {
    const [l] = await PurchaseLink.create([{ companyId: this.companyId, kind: r.kind, orderId: r.orderId ?? undefined, orderLineId: r.orderLineId ?? undefined, invoiceId: r.invoiceId ?? undefined, invoiceLineId: r.invoiceLineId ?? undefined, receiptId: r.receiptId ?? undefined, receiptLineId: r.receiptLineId ?? undefined,
      quantity: q, auto: r.auto, createdBy: this.userId, ...extra }] as never[], { session: this.session });
    this.pending.push({ kind: r.kind, orderLineId: r.orderLineId ? String(r.orderLineId) : undefined, invoiceLineId: r.invoiceLineId ? String(r.invoiceLineId) : undefined, receiptLineId: r.receiptLineId ? String(r.receiptLineId) : undefined, quantity: q });
    return l!._id as Id;
  }

  private async orderInvoice(r: LinkRequest, q: number) {
    const order = await this.order(r.orderId!); const inv = await this.invoice(r.invoiceId!);
    if (!orderOpen(order.status)) throw new AppError(409, `Commande ${order.number} ${order.status === 'draft' ? 'non confirmée' : 'annulée'} : rapprochement impossible`, 'ORDER_NOT_OPEN');
    this.assertInvoice(inv);
    const ol = this.line<OrderLine>(order, r.orderLineId!, 'de commande'); const il = this.line<InvoiceLine>(inv, r.invoiceLineId!, 'de facture');
    this.compatible(order.supplierId, inv.supplierId, il, ol);
    if (order.currency && inv.currency && order.currency !== inv.currency) throw new AppError(409, `Devises différentes : commande ${order.currency}, facture ${inv.currency}`, 'CURRENCY_MISMATCH');
    const room = ol.quantity - (ol.invoicedQty ?? 0); if (q > room + EPS) throw short('ordered', ol.designation, q, room);
    const mine = await this.orderLinked('invoiceLineId', 'order_invoice', inv, il); if (q > il.quantity - mine.quantity + EPS) throw short('accepted', il.designation, q, il.quantity - mine.quantity);
    ol.invoicedQty = round3((ol.invoicedQty ?? 0) + q); this.dirty.add(String(order._id));
    return { id: await this.save(r, q, { supplierId: order.supplierId, productId: ol.productId }) };
  }

  private async orderReceipt(r: LinkRequest, q: number) {
    const order = await this.order(r.orderId!); const rc = await this.receipt(r.receiptId!);
    if (!orderOpen(order.status)) throw new AppError(409, `Commande ${order.number} ${order.status === 'draft' ? 'non confirmée' : 'annulée'} : rapprochement impossible`, 'ORDER_NOT_OPEN');
    this.assertReceipt(rc);
    const ol = this.line<OrderLine>(order, r.orderLineId!, 'de commande'); const rl = this.line<ReceiptLine>(rc, r.receiptLineId!, 'de réception');
    this.compatible(order.supplierId, rc.supplierId, { productId: rl.productId, designation: rl.designation }, ol);
    const room = ol.quantity - (ol.receivedQty ?? 0); if (q > room + EPS) throw short('received', ol.designation, q, room);
    const mine = await this.orderLinked('receiptLineId', 'order_receipt', rc, rl); if (q > rl.quantity - mine.quantity + EPS) throw short('accepted', rl.designation ?? '', q, rl.quantity - mine.quantity);
    // Part du net commandé correspondant à la quantité reçue (devise de la commande, reliquat sur la dernière fraction)
    const orderValueMinor = portion(ol.netHtMinor ?? 0, ol.receivedValueMinor ?? 0, ol.receivedQty ?? 0, q, ol.quantity);
    ol.receivedQty = round3((ol.receivedQty ?? 0) + q); ol.receivedValueMinor = (ol.receivedValueMinor ?? 0) + orderValueMinor; this.dirty.add(String(order._id));
    return { id: await this.save(r, q, { supplierId: order.supplierId, productId: ol.productId, valuation: { provisionalMinor: orderValueMinor } }), orderValueMinor };
  }

  private assertInvoice(inv: Invoice) {
    if (inv.status !== 'validated' && !this.validating.has(String(inv._id))) throw new AppError(409, 'La facture doit être enregistrée définitivement avant tout rapprochement', 'INVOICE_NOT_VALIDATED');
  }
  private assertReceipt(rc: Receipt) {
    if (rc.status !== 'validated' && !this.validating.has(String(rc._id))) throw new AppError(409, 'La réception doit être enregistrée définitivement avant tout rapprochement', 'RECEIPT_NOT_VALIDATED');
  }

  private async invoiceReceipt(r: LinkRequest, q: number) {
    const inv = await this.invoice(r.invoiceId!); const rc = await this.receipt(r.receiptId!);
    this.assertInvoice(inv); this.assertReceipt(rc); await this.assertCostOpen(rc);
    if (rc.importFileId) throw new AppError(409, 'Réception d’un dossier d’importation : son rapprochement relève du dossier', 'IMPORT_RECEIPT');
    if (inv.flow !== 2) throw new AppError(409, `Facture ${inv.number} antérieure au suivi des réceptions : exécutez la migration des achats`, 'LEGACY_DOCUMENT');
    if (inv.receivingClosed) throw new AppError(409, `Facture ${inv.number} : entrée en stock antérieure à vérifier, aucun rattachement automatique`, 'RECEIVING_CLOSED');
    const il = this.line<InvoiceLine>(inv, r.invoiceLineId!, 'de facture'); const rl = this.line<ReceiptLine>(rc, r.receiptLineId!, 'de réception');
    if (!il.stockable) throw new AppError(409, `« ${il.designation} » : ligne non stockable, aucune réception`, 'NOT_STOCKABLE');
    this.compatible(inv.supplierId, rc.supplierId, il, { productId: rl.productId });
    const toReceive = il.quantity - (il.receivedQty ?? 0); if (q > toReceive + EPS) throw short('received', il.designation, q, toReceive);
    let toInvoice = rl.quantity - (rl.invoicedQty ?? 0);
    if (rc.flow !== 2 && rl.orderLineId && rc.purchaseOrderId) { // réception antérieure : le facturé se suit sur la commande
      const ol = this.line<OrderLine>(await this.order(rc.purchaseOrderId), rl.orderLineId, 'de commande');
      // Ce que la facture en cours vient de rattacher à cette ligne de commande ne compte pas contre sa propre réception
      const same = (p: { orderLineId?: string | undefined; invoiceLineId?: string | undefined }) => p.invoiceLineId === String(il._id);
      const own = this.pending.filter((p) => p.kind === 'order_invoice' && p.orderLineId === String(ol._id) && same(p)).reduce((s, p) => s + p.quantity, 0);
      const used = this.pending.filter((p) => p.kind === 'invoice_receipt' && same(p)).reduce((s, p) => s + p.quantity, 0);
      toInvoice = Math.min(toInvoice, (ol.receivedQty ?? 0) - (ol.invoicedQty ?? 0) + Math.max(0, own - used));
    }
    if (q > toInvoice + EPS) throw short('invoiced', rl.designation ?? il.designation, q, toInvoice);

    // Valeur comptable (devise de base) de la quantité facturée, et valeur d'entrée correspondante de la réception
    const finalMinor = portion(il.baseNetMinor ?? 0, il.receivedValueMinor ?? 0, il.receivedQty ?? 0, q, il.quantity);
    const entering = this.validating.has(String(rc._id)) && rc.status !== 'validated';
    let provisionalMinor = finalMinor;
    if (entering) { rl.valueMinor = finalMinor; rl.unitCostMinor = Math.round(finalMinor / rl.quantity); rl.set('valuation', { status: 'final', basis: 'invoice', currency: inv.currency, rate: inv.exchangeRate, unitPriceMinor: il.unitPriceMinor }); }
    else provisionalMinor = portion(rl.valueMinor ?? 0, rl.invoicedValueMinor ?? 0, rl.invoicedQty ?? 0, q, rl.quantity);
    il.receivedQty = round3((il.receivedQty ?? 0) + q); il.receivedValueMinor = (il.receivedValueMinor ?? 0) + finalMinor;
    rl.invoicedQty = round3((rl.invoicedQty ?? 0) + q); rl.invoicedValueMinor = (rl.invoicedValueMinor ?? 0) + provisionalMinor;
    if (!entering && rl.valuation && rl.invoicedQty >= rl.quantity - EPS) rl.valuation.status = 'final';
    this.dirty.add(String(inv._id)); this.dirty.add(String(rc._id));
    const linkId = new Types.ObjectId();
    const adjusted = entering ? { appliedMinor: 0, varianceMinor: 0 } : await adjustValue({ companyId: this.companyId, session: this.session, userId: this.userId, productId: rl.productId, warehouseId: rc.warehouseId, quantity: q, deltaMinor: finalMinor - provisionalMinor,
      eventKey: `purchaseLink:${linkId}`, source: { type: 'goodsReceipt', id: rc._id, number: rc.number }, note: `Régularisation selon la facture ${inv.number ?? inv.supplierInvoiceNumber}` });
    const id = await this.save(r, q, { _id: linkId, supplierId: inv.supplierId, productId: rl.productId, valuation: { provisionalMinor, finalMinor, ...adjusted } });
    await this.propagate(inv, il, rc, rl, q);
    await this.followDossier(inv, rc);
    return { id };
  }

  /** Réception rapprochée après coup de la facture source d'un dossier encore ouvert : elle rejoint ce dossier. */
  private async followDossier(inv: Invoice, rc: Receipt) {
    if (!inv.importDossierId || rc.importDossierId) return;
    // Écriture sur le dossier : une finalisation simultanée entre en conflit
    const open = await ImportFile.updateOne({ _id: inv.importDossierId, companyId: this.companyId, sourceInvoiceId: inv._id, status: { $nin: ['finalized', 'cancelled'] } }, { $inc: { revision: 1 } }, { session: this.session });
    if (open.matchedCount) { rc.importDossierId = inv.importDossierId; rc.purchaseType = 'import'; this.dirty.add(String(rc._id)); }
  }

  /** Coût de revient finalisé : la valeur d'achat des réceptions du dossier ne se modifie plus. */
  private async assertCostOpen(rc: Receipt) {
    if (rc.importDossierId && (await ImportFile.exists({ _id: rc.importDossierId, companyId: this.companyId, status: 'finalized' }).session(this.session)))
      throw new AppError(409, `Réception ${rc.number} : le coût de revient de son dossier d’importation est finalisé, ses rapprochements avec des factures sont figés`, 'DOSSIER_FINALIZED');
  }

  /** La commande suivie par l'une des deux lignes est aussi servie par l'autre, dans la limite de ses quantités restantes. */
  private async propagate(inv: Invoice, il: InvoiceLine, rc: Receipt, rl: ReceiptLine, q: number) {
    const iLinked = await this.orderLinked('invoiceLineId', 'order_invoice', inv, il); const rLinked = await this.orderLinked('receiptLineId', 'order_receipt', rc, rl);
    const iQty = iLinked.quantity; const rQty = rLinked.quantity;
    const iRef = iLinked.orderRef ?? (il.orderLineId && inv.purchaseOrderId ? { orderId: inv.purchaseOrderId, orderLineId: il.orderLineId } : null);
    const rRef = rLinked.orderRef ?? (rl.orderLineId && rc.purchaseOrderId ? { orderId: rc.purchaseOrderId, orderLineId: rl.orderLineId } : null);
    if (iRef && iQty > 0 && rl.quantity - rQty > EPS) {
      const order = await this.order(iRef.orderId); const ol = this.line<OrderLine>(order, iRef.orderLineId, 'de commande');
      const n = Math.min(q, rl.quantity - rQty, ol.quantity - (ol.receivedQty ?? 0));
      if (n > EPS && orderOpen(order.status)) await this.orderReceipt({ kind: 'order_receipt', orderId: order._id, orderLineId: ol._id, receiptId: rc._id, receiptLineId: rl._id, quantity: round3(n), auto: true }, round3(n));
    }
    if (rRef && rQty > 0 && il.quantity - iQty > EPS) {
      const order = await this.order(rRef.orderId); const ol = this.line<OrderLine>(order, rRef.orderLineId, 'de commande');
      const n = Math.min(q, il.quantity - iQty, ol.quantity - (ol.invoicedQty ?? 0));
      if (n > EPS && orderOpen(order.status) && (!order.currency || !inv.currency || order.currency === inv.currency)) await this.orderInvoice({ kind: 'order_invoice', orderId: order._id, orderLineId: ol._id, invoiceId: inv._id, invoiceLineId: il._id, quantity: round3(n), auto: true }, round3(n));
    }
  }

  /** Retrait d'un lien erroné : seulement s'il n'a produit aucune régularisation de stock ; le lien reste dans l'historique. */
  async unlink(id: string, reason: string) {
    const link = await PurchaseLink.findOne({ _id: id, companyId: this.companyId, status: 'active' }).session(this.session);
    if (!link) throw AppError.notFound('Rapprochement introuvable ou déjà retiré');
    if (link.valuation?.appliedMinor || link.valuation?.varianceMinor) throw new AppError(409, 'Ce rapprochement a régularisé la valeur du stock : il ne peut pas être retiré', 'VALUATION_APPLIED');
    const q = link.quantity;
    if (link.kind === 'order_invoice' || link.kind === 'order_receipt') {
      const order = await this.order(link.orderId!); const ol = this.line<OrderLine>(order, link.orderLineId!, 'de commande');
      if (link.kind === 'order_invoice') ol.invoicedQty = round3((ol.invoicedQty ?? 0) - q);
      else { ol.receivedQty = round3((ol.receivedQty ?? 0) - q); ol.receivedValueMinor = (ol.receivedValueMinor ?? 0) - (link.valuation?.provisionalMinor ?? 0); }
      this.dirty.add(String(order._id));
    } else {
      const inv = await this.invoice(link.invoiceId!); const rc = await this.receipt(link.receiptId!); await this.assertCostOpen(rc);
      const il = this.line<InvoiceLine>(inv, link.invoiceLineId!, 'de facture'); const rl = this.line<ReceiptLine>(rc, link.receiptLineId!, 'de réception');
      il.receivedQty = round3((il.receivedQty ?? 0) - q); il.receivedValueMinor = (il.receivedValueMinor ?? 0) - (link.valuation?.finalMinor ?? 0);
      rl.invoicedQty = round3((rl.invoicedQty ?? 0) - q); rl.invoicedValueMinor = (rl.invoicedValueMinor ?? 0) - (link.valuation?.provisionalMinor ?? 0);
      if (rl.valuation) rl.valuation.status = 'provisional';
      this.dirty.add(String(inv._id)); this.dirty.add(String(rc._id));
    }
    link.status = 'removed'; link.removedAt = new Date(); link.removedBy = this.userId as never; link.removeReason = reason; await link.save({ session: this.session });
    return link;
  }

  /** Enregistre les documents modifiés et recalcule l'avancement des commandes touchées. */
  async flush() {
    for (const o of this.orders.values()) {
      if (!this.dirty.has(String(o._id))) continue;
      if (orderOpen(o.status)) o.status = await orderStatus(this.companyId, o, this.session);
      o.increment(); await o.save({ session: this.session });
    }
    for (const d of [...this.invoices.values(), ...this.receipts.values()]) if (this.dirty.has(String(d._id))) { d.increment(); await d.save({ session: this.session }); }
    // Coût individuel des machines et totaux des dossiers : suivent les factures rapprochées des réceptions
    const touched = [...this.receipts.values()].filter((r) => this.dirty.has(String(r._id)) && r.status === 'validated');
    if (!touched.length) return;
    await syncMachines(this.companyId, touched.map((r) => r._id), this.session, { reason: 'invoice', userId: this.userId });
    for (const id of new Set(touched.map((r) => r.importDossierId && String(r.importDossierId)).filter(Boolean) as string[])) await storeTotals(this.companyId, new Types.ObjectId(id), this.session);
  }
}

/** Reçue : toutes les lignes STOCKABLES le sont (les services et frais ne se réceptionnent pas). */
export async function orderStatus(companyId: Id, o: { lines: { productId?: unknown; quantity: number; receivedQty?: number | null | undefined }[] }, session: ClientSession) {
  const ids = o.lines.map((l) => l.productId).filter(Boolean) as Id[];
  const services = new Set((await Product.find({ companyId, _id: { $in: ids }, kind: 'service' }).select('_id').session(session).lean()).map((p) => String(p._id)));
  const goods = o.lines.filter((l) => l.productId && !services.has(String(l.productId)));
  if (goods.length && goods.every((l) => (l.receivedQty ?? 0) >= l.quantity - EPS)) return 'received' as const;
  return goods.some((l) => (l.receivedQty ?? 0) > EPS) ? ('partially_received' as const) : ('confirmed' as const);
}
