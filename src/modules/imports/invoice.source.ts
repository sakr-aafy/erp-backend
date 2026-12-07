/**
 * Création d'un dossier d'importation depuis une facture d'achat validée : le dossier RATTACHE la facture, ses réceptions et ses
 * commandes, et recopie les lignes facturées. Aucune facture, dette, réception ni mouvement de stock n'est créé ou modifié.
 * Les relations sont uniquement celles enregistrées (liens de lignes, références de documents), jamais « même fournisseur ».
 */
import { z } from 'zod';
import type { ClientSession, Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink, PurchaseOrder, Warehouse } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex, objectId } from '../../utils/pagination.js';
import { currencies } from '../purchases/purchase.money.js';
import { once, type Idem } from '../../services/idempotency.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { assertCanOrder } from '../suppliers/supplier.service.js';
import { syncMachines } from '../machines/machine.sync.js';
import { needsDimensionReview } from '../products/product.pricing.js';
import { storeTotals } from './dossier.state.js';
import { infoBody, info } from './import.service.js';

type Id = Types.ObjectId;
const sid = (v: unknown) => (v ? String(v) : null);
const round3 = (n: number) => Math.round(n * 1000) / 1000;
const EPS = 1e-9;

export const fromInvoiceBody = infoBody.extend({
  purchaseInvoiceId: objectId,
  /** Seulement lorsque la facture n'a aucune commande liée. */
  orderDate: z.coerce.date().optional(),
  /** Seulement lorsque la facture ne porte aucun taux. */
  exchangeRate: z.number().gt(0).max(1e6).optional(),
  reference: z.string().trim().max(80).optional(), notes: z.string().trim().max(2000).optional(),
}).strict();

/** Date saisie dans la recherche : jj/mm/aaaa, aaaa-mm-jj ou mm/aaaa. */
function period(q: string): { $gte: Date; $lt: Date } | null {
  const fr = /^(?:(\d{1,2})\/)?(\d{1,2})\/(\d{4})$/.exec(q); const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(q);
  const [y, m, d] = fr ? [Number(fr[3]), Number(fr[2]), fr[1] ? Number(fr[1]) : 0] : iso ? [Number(iso[1]), Number(iso[2]), iso[3] ? Number(iso[3]) : 0] : [0, 0, 0];
  if (!y || m < 1 || m > 12 || d > 31) return null;
  return { $gte: new Date(Date.UTC(y, m - 1, d || 1)), $lt: new Date(d ? Date.UTC(y, m - 1, d + 1) : Date.UTC(y, m, 1)) };
}

/** Factures proposées : importées, enregistrées définitivement, libres, avec des marchandises, d'un fournisseur étranger. */
export async function candidates(companyId: Id, q?: string, supplierId?: string) {
  const foreign = await Supplier.find({ companyId, isForeign: true, ...(supplierId && { _id: supplierId }) }).select('_id').lean();
  const rx = q ? new RegExp(escapeRegex(q), 'i') : null; const days = q ? period(q) : null;
  const rows = await PurchaseInvoice.find({ companyId, status: 'validated', purchaseType: 'import', importDossierId: null, flow: 2, 'lines.stockable': true, supplierId: { $in: foreign.map((s) => s._id) },
    ...(rx && { $or: [{ number: rx }, { supplierInvoiceNumber: rx }, { 'supplier.name': rx }, ...(days ? [{ invoiceDate: days }] : [])] }) }).sort({ invoiceDate: -1, _id: -1 }).limit(50).lean();
  return { items: rows.map((i) => ({ id: String(i._id), number: i.number ?? null, supplierInvoiceNumber: i.supplierInvoiceNumber, supplierName: i.supplier?.name ?? '', invoiceDate: i.invoiceDate, currency: i.currency ?? null, totalHtMinor: i.totals.totalHtMinor, totalTtcMinor: i.totals.totalTtcMinor })) };
}

/** Tout ce que le dossier reprendra de la facture. Utilisé par l'aperçu ET, dans la transaction, par la création. */
export async function load(companyId: Id, invoiceId: string, session?: ClientSession) {
  const s = session ?? null;
  const inv = await PurchaseInvoice.findOne({ _id: invoiceId, companyId }).session(s).lean();
  if (!inv) throw AppError.notFound('Facture d’achat introuvable');
  if (inv.status !== 'validated') throw new AppError(409, 'Seule une facture d’achat enregistrée définitivement peut ouvrir un dossier', 'INVOICE_NOT_VALIDATED');
  if (inv.purchaseType !== 'import') throw new AppError(409, `Facture ${inv.number} : achat local, pas de dossier d’importation`, 'NOT_IMPORT');
  if (inv.importDossierId) { const f = await ImportFile.findOne({ _id: inv.importDossierId, companyId }).select('number').session(s).lean(); throw new AppError(409, `Facture ${inv.number} déjà rattachée au dossier ${f?.number ?? ''}`.trim(), 'ALREADY_ATTACHED'); }
  if (inv.flow !== 2) throw new AppError(409, `Facture ${inv.number} antérieure au suivi des réceptions`, 'LEGACY_DOCUMENT');
  const supplier = await Supplier.findOne({ _id: inv.supplierId, companyId }).session(s).lean();
  if (!supplier?.isForeign) throw new AppError(409, 'Seul un fournisseur étranger peut faire l’objet d’un dossier d’importation', 'SUPPLIER_NOT_FOREIGN');
  type Line = (typeof inv.lines)[number] & { _id: Id };
  const goods = (inv.lines as Line[]).filter((l) => l.stockable && l.productId);
  if (!goods.length) throw new AppError(409, `Facture ${inv.number} : aucune marchandise (services et frais s’ajoutent dans les frais d’un dossier)`, 'NO_GOODS');

  const links = await PurchaseLink.find({ companyId, status: 'active', invoiceId: inv._id, kind: { $in: ['invoice_receipt', 'order_invoice'] } }).session(s).lean();
  const received = links.filter((l) => l.kind === 'invoice_receipt');
  // Réceptions : rapprochées de la facture, ou préparées depuis elle (brouillons)
  const receipts = await GoodsReceipt.find({ companyId, $or: [{ _id: { $in: received.map((l) => l.receiptId!) } }, { purchaseInvoiceId: inv._id }, { 'lines.invoiceId': inv._id }] }).sort({ receiptDate: 1, number: 1 }).session(s).lean();
  const orderIds = [...new Set([sid(inv.purchaseOrderId), ...links.filter((l) => l.kind === 'order_invoice').map((l) => sid(l.orderId))].filter(Boolean) as string[])];
  const receiptOrders = [...new Set(receipts.map((r) => sid(r.purchaseOrderId)).filter(Boolean) as string[])];
  const orders = await PurchaseOrder.find({ companyId, _id: { $in: [...orderIds, ...receiptOrders] } }).sort({ orderDate: 1, number: 1 }).session(s).lean();
  const mine = orders.filter((o) => orderIds.includes(String(o._id)));
  const warehouses = new Map((await Warehouse.find({ companyId }).session(s).lean()).map((w) => [String(w._id), w.name]));
  const c = await currencies(companyId, session);
  const currency = inv.currency ?? c.base;

  const blockers: { code: string; message: string }[] = []; const warnings: { code: string; message: string }[] = [];
  const receiptRows = receipts.map((r) => {
    const links = received.filter((l) => String(l.receiptId) === String(r._id));
    const accepted = r.status === 'validated' ? round3(links.reduce((a, l) => a + l.quantity, 0)) : 0;
    const pending = r.status === 'validated' ? 0 : round3(r.lines.filter((l) => String(l.invoiceId ?? '') === String(inv._id)).reduce((a, l) => a + l.quantity, 0));
    const total = round3(r.lines.reduce((a, l) => a + l.quantity, 0));
    if (r.importDossierId || r.importFileId) blockers.push({ code: 'RECEIPT_IN_OTHER_DOSSIER', message: `Réception ${r.number} déjà rattachée à un autre dossier d’importation` });
    const other = r.status === 'validated' ? round3(total - accepted) : 0;
    if (other > EPS) warnings.push({ code: 'SHARED_RECEIPT', message: `Réception ${r.number} : ${other} unité(s) hors de cette facture ; la réception est rattachée en entier au dossier` });
    if (r.status !== 'validated') warnings.push({ code: 'DRAFT_RECEIPT', message: `Réception ${r.number} en brouillon : aucune entrée en stock tant qu’elle n’est pas validée` });
    const order = orders.find((o) => String(o._id) === String(r.purchaseOrderId));
    return { id: String(r._id), number: r.number, receiptDate: r.receiptDate, status: r.status, warehouse: warehouses.get(String(r.warehouseId)) ?? '', orderNumber: order?.number ?? null, acceptedQty: accepted, pendingQty: pending, otherQty: other };
  });

  const products = new Map((await Product.find({ companyId, _id: { $in: goods.map((l) => l.productId!) } }).session(s).lean()).map((p) => [String(p._id), p]));
  const serialsOf = (lineId: Id) => received.filter((l) => String(l.invoiceLineId) === String(lineId)).flatMap((l) => {
    const r = receipts.find((x) => String(x._id) === String(l.receiptId)); const rl = r?.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(l.receiptLineId));
    // Une ligne de réception partagée entre plusieurs factures : ses séries ne dépassent pas la quantité affectée à celle-ci
    return (rl?.serials ?? []).slice(0, Math.ceil(l.quantity));
  });
  const lines = goods.map((l) => {
    const p = products.get(String(l.productId));
    const receivedQty = round3(l.receivedQty ?? 0);
    return { sourceInvoiceLineId: String(l._id), productId: String(l.productId), reference: l.reference ?? p?.reference ?? '', designation: l.designation, unit: l.unit ?? null,
      quantity: l.quantity, receivedQty, remainingQty: Math.max(0, round3(l.quantity - receivedQty)), unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct ?? 0, netHtMinor: l.netHtMinor ?? 0, serials: serialsOf(l._id),
      customs: { tnHsCode: p?.customs?.tnHsCode ?? null, supplierHsCode: p?.customs?.supplierHsCode ?? null, originCountry: p?.customs?.originCountry ?? null } };
  });
  const excluded = inv.lines.length - goods.length;
  if (excluded) warnings.push({ code: 'NON_STOCK_LINES', message: `${excluded} ligne(s) de service ou de frais non reprise(s) comme marchandise : ajoutez-les dans « Frais et coût de revient »` });

  const rate = currency === c.base ? 1 : inv.exchangeRate ?? null;
  const goodsNet = goods.reduce((a, l) => a + (l.netHtMinor ?? 0), 0);
  return {
    inv, supplier, orders: mine, receipts, products, goods,
    dto: {
      invoice: { id: String(inv._id), number: inv.number ?? null, supplierInvoiceNumber: inv.supplierInvoiceNumber, supplierId: String(inv.supplierId), supplierName: inv.supplier?.name ?? supplier.name, currency, invoiceDate: inv.invoiceDate,
        exchangeRate: rate, totalHtMinor: inv.totals.totalHtMinor, totalTtcMinor: inv.totals.totalTtcMinor, goodsHtMinor: goodsNet, paymentTerms: inv.paymentTerms ?? null },
      orders: mine.map((o) => ({ id: String(o._id), number: o.number, orderDate: o.orderDate })),
      /** Date et référence de la ou des commandes réellement liées ; null : aucune commande, à saisir. */
      orderDate: mine[0]?.orderDate ?? null, reference: mine.length ? mine.map((o) => o.number).join(', ').slice(0, 80) : null,
      receipts: receiptRows, lines, blockers, warnings,
    },
  };
}
export const preview = async (companyId: Id, invoiceId: string) => (await load(companyId, invoiceId)).dto;

export async function create(companyId: Id, userId: Id, b: z.infer<typeof fromInvoiceBody>, idem?: Idem) {
  await ensureCounter(companyId, 'importFile', startOfDay(b.orderDate ?? new Date()));
  let documents: { invoice: string; receipts: string[]; orders: string[] } = { invoice: '', receipts: [], orders: [] };
  const r = await once(companyId, 'import-from-invoice', idem, async (session) => {
    const x = await load(companyId, b.purchaseInvoiceId, session);
    if (x.dto.blockers.length) throw new AppError(409, x.dto.blockers[0]!.message, x.dto.blockers[0]!.code);
    await assertCanOrder(companyId, x.supplier._id, session);
    const date = x.dto.orderDate ?? b.orderDate;
    if (!date) throw new AppError(422, 'Aucune commande liée à cette facture : saisissez la date de commande', 'ORDER_DATE_REQUIRED');
    const rate = x.dto.invoice.exchangeRate ?? b.exchangeRate;
    if (!rate) throw new AppError(422, 'La facture ne porte aucun taux de change : saisissez le taux réel', 'EXCHANGE_RATE_REQUIRED');
    const number = await nextDocumentNumber(companyId, 'importFile', session, startOfDay(date));
    const [f] = await ImportFile.create([{ companyId, number, sourceInvoiceId: x.inv._id, supplierId: x.supplier._id, supplier: { name: x.supplier.name, taxId: x.supplier.taxId }, currency: x.dto.invoice.currency,
      exchangeRate: rate, exchangeRateDate: x.inv.exchangeRateDate ?? x.inv.invoiceDate, orderDate: startOfDay(date), reference: b.reference ?? x.dto.reference ?? undefined, notes: b.notes, createdBy: userId, flow: 2, ...info(b),
      lines: x.dto.lines.map((l) => { const p = x.products.get(l.productId); const cu = p?.customs; const pk = p?.packaging;
        return { productId: l.productId, reference: l.reference, designation: l.designation, quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountPct: l.discountPct, netHtMinor: l.netHtMinor, sourceInvoiceLineId: l.sourceInvoiceLineId, serials: l.serials,
          customs: { supplierHsCode: cu?.supplierHsCode, tnHsCode: cu?.tnHsCode, ddPct: cu?.ddPct, fodecPct: cu?.fodecPct, rpdPct: cu?.rpdPct, originCountry: cu?.originCountry, provenanceCountry: cu?.provenanceCountry, specialRegulation: cu?.specialRegulation, vatRateCode: p?.vatRateCode, capturedAt: new Date() },
          packaging: { unitVolumeM3: pk?.volumeM3, unitNetWeightKg: pk?.netWeightKg, unitGrossWeightKg: pk?.grossWeightKg, packagingType: pk?.typeLabel ?? pk?.type, parcelCount: needsDimensionReview(pk) ? pk?.parcelCount : undefined } }; }) }] as never[], { session });
    const dossierId = f!._id as Id;
    // Rattachements conditionnés à « aucun dossier » : une demande concurrente sur les mêmes documents échoue ou est rejouée
    const claim = async (model: typeof PurchaseInvoice | typeof GoodsReceipt | typeof PurchaseOrder, id: Id) => {
      const u = await (model as typeof PurchaseInvoice).collection.updateOne({ _id: id, companyId, importDossierId: null }, { $set: { importDossierId: dossierId, purchaseType: 'import' } }, { session });
      return u.matchedCount === 1;
    };
    if (!(await claim(PurchaseInvoice, x.inv._id))) throw new AppError(409, 'Facture déjà rattachée à un dossier', 'ALREADY_ATTACHED');
    for (const rc of x.receipts) if (!(await claim(GoodsReceipt, rc._id))) throw new AppError(409, `Réception ${rc.number} déjà rattachée à un dossier`, 'ALREADY_ATTACHED');
    // Une commande n'est rattachée que si cette facture la couvre entièrement : sinon ses livraisons suivantes ne relèvent pas forcément du dossier
    const attached: string[] = [];
    const orderLinks = await PurchaseLink.find({ companyId, kind: 'order_invoice', status: 'active', invoiceId: x.inv._id }).session(session).lean();
    for (const o of x.orders) {
      const full = o.lines.every((l) => orderLinks.filter((k) => String(k.orderLineId) === String((l as unknown as { _id: Id })._id)).reduce((a, k) => a + k.quantity, 0) >= l.quantity - EPS);
      if (full && await claim(PurchaseOrder, o._id)) attached.push(o.number);
    }
    const validated = x.receipts.filter((rc) => rc.status === 'validated').map((rc) => rc._id);
    if (validated.length) await syncMachines(companyId, validated, session, { reason: 'receipt' });
    await storeTotals(companyId, dossierId, session);
    documents = { invoice: x.inv.number ?? x.inv.supplierInvoiceNumber, receipts: x.receipts.map((rc) => rc.number), orders: attached };
    return dossierId;
  });
  return { id: String(r.id), replayed: r.replayed, documents };
}
