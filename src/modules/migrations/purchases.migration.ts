/**
 * Migration Achats 1 : documents antérieurs → devise de base explicite, liens ligne à ligne, suivi des réceptions et des factures.
 *
 * NON DESTRUCTIVE et rejouable : aucun montant, solde, mouvement de stock, coût ni écriture n'est modifié ; aucun taux n'est
 * inventé (les achats antérieurs sont en devise de base). Les rapprochements facture ↔ réception sont reconstitués à partir de
 * la règle alors imposée (on ne facturait pas plus que reçu, par ligne de commande) : la répartition entre plusieurs réceptions
 * est PRÉSUMÉE (premier reçu, premier facturé) et marquée comme telle. Ce qui ne peut être déduit est signalé.
 */
import { Types } from 'mongoose';
import { Company } from '../../models/company.model.js';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, PurchaseOrder, StockLevel, StockMovement } from '../../models/logistics.model.js';
import { JournalEntry, SupplierPayment } from '../../models/finance.model.js';
import { Product } from '../../models/product.model.js';
import { Setting } from '../../models/setting.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { withTransaction } from '../../utils/transaction.js';
import { portion } from '../purchases/purchase.money.js';
import { refKey } from '../purchases/purchase.common.js';

type Id = Types.ObjectId; type Any = Record<string, any>;
const EPS = 1e-9; const round3 = (n: number) => Math.round(n * 1000) / 1000;
export interface PurchaseMigrationReport { company: string; orders: number; receipts: number; invoices: number; payments: number; links: { order_invoice: number; order_receipt: number; invoice_receipt: number }; anomalies: string[]; control: Record<string, number>; controlAfter?: Record<string, number> }

/** Grandeurs qui ne doivent pas changer : relevées avant et après. */
async function control(companyId: Id) {
  const sum = async (m: Any, field: string, match: Any = {}) => (await m.aggregate([{ $match: { companyId, ...match } }, { $group: { _id: null, s: { $sum: field } } }]))[0]?.s ?? 0;
  return { supplierBalances: await sum(Supplier, '$balanceMinor'), invoiceTtc: await sum(PurchaseInvoice, '$totals.totalTtcMinor'), invoicePaid: await sum(PurchaseInvoice, '$paidMinor'), payments: await sum(SupplierPayment, '$amountMinor'),
    stockQty: await sum(StockLevel, '$qty'), stockValue: await sum(StockLevel, '$valueMinor'), stockMovements: await StockMovement.countDocuments({ companyId }), journalEntries: await JournalEntry.countDocuments({ companyId }) };
}

async function migrateCompany(companyId: Id, name: string, dryRun: boolean): Promise<PurchaseMigrationReport> {
  const base = (await Setting.findOne({ companyId }).lean())?.baseCurrency ?? 'TND';
  const report: PurchaseMigrationReport = { company: name, orders: 0, receipts: 0, invoices: 0, payments: 0, links: { order_invoice: 0, order_receipt: 0, invoice_receipt: 0 }, anomalies: [], control: await control(companyId) };
  const [orders, receipts, invoices, payments] = await Promise.all([
    PurchaseOrder.find({ companyId }).lean() as Promise<Any[]>, GoodsReceipt.find({ companyId }).sort({ receiptDate: 1, createdAt: 1 }).lean() as Promise<Any[]>,
    PurchaseInvoice.find({ companyId }).sort({ invoiceDate: 1, createdAt: 1 }).lean() as Promise<Any[]>, SupplierPayment.find({ companyId, currency: null }).lean() as Promise<Any[]>,
  ]);
  const kinds = new Map((await Product.find({ companyId }).select('kind').lean()).map((p) => [String(p._id), p.kind]));
  const links: Any[] = []; const changed = { orders: new Map<string, Any>(), receipts: new Map<string, Any>(), invoices: new Map<string, Any>() };
  const orderById = new Map(orders.map((o) => [String(o._id), o]));
  const link = (kind: keyof PurchaseMigrationReport['links'], data: Any) => { links.push({ companyId, kind, migrated: true, status: 'active', ...data }); report.links[kind]++; };

  for (const o of orders.filter((x) => x.flow !== 2)) { changed.orders.set(String(o._id), { currency: o.currency ?? base, exchangeRate: o.exchangeRate ?? 1, flow: 2 }); report.orders++; }

  const legacyReceipts = receipts.filter((r) => r.flow !== 2);
  for (const r of legacyReceipts) {
    report.receipts++;
    for (const l of r.lines) {
      l.invoicedQty = 0; l.invoicedValueMinor = 0; l.rejectedQty ??= 0; l.damagedQty ??= 0; l.missingQty ??= 0;
      if (r.status !== 'validated') continue;
      l.valuation = r.importFileId ? { status: 'final', basis: 'import', currency: base, rate: 1, unitPriceMinor: l.unitCostMinor ?? 0 } : { status: 'provisional', basis: 'order', currency: base, rate: 1, unitPriceMinor: l.unitCostMinor ?? 0 };
      if (!r.importFileId && r.purchaseOrderId && l.orderLineId) {
        const o = orderById.get(String(r.purchaseOrderId));
        if (!o?.lines.some((x: Any) => String(x._id) === String(l.orderLineId))) { report.anomalies.push(`Réception ${r.number} : ligne de commande introuvable, aucun lien créé`); continue; }
        link('order_receipt', { supplierId: r.supplierId, productId: l.productId, orderId: r.purchaseOrderId, orderLineId: l.orderLineId, receiptId: r._id, receiptLineId: l._id, quantity: l.quantity, valuation: { provisionalMinor: l.valueMinor ?? 0 } });
      }
    }
    changed.receipts.set(String(r._id), { flow: 2, currency: base, exchangeRate: 1, lines: r.lines });
  }

  const keys = new Map<string, number>();
  for (const i of invoices) { const k = `${i.supplierId}|${i.supplierRefKey ?? refKey(i.supplierInvoiceNumber)}`; keys.set(k, (keys.get(k) ?? 0) + 1); }
  for (const i of invoices.filter((x) => x.flow !== 2)) {
    const set: Any = {}; const key = refKey(i.supplierInvoiceNumber);
    if (!i.supplierRefKey) { if ((keys.get(`${i.supplierId}|${key}`) ?? 0) > 1) report.anomalies.push(`Facture ${i.number ?? 'brouillon'} : n° fournisseur « ${i.supplierInvoiceNumber} » en double (casse ou espaces) — à vérifier`); else set.supplierRefKey = key; }
    if (!i.currency) { set.currency = base; set.exchangeRate = 1; }
    if (i.status !== 'validated') { if (Object.keys(set).length) { changed.invoices.set(String(i._id), set); report.invoices++; } continue; }
    report.invoices++;
    const ttc = i.totals.totalTtcMinor ?? 0;
    Object.assign(set, { flow: 2, exchangeRateDate: i.invoiceDate, base: { totalHtMinor: i.totals.totalHtMinor, totalVatMinor: i.totals.totalVatMinor, totalTtcMinor: ttc }, settledBaseMinor: i.paidMinor ?? 0, schedule: [{ dueDate: i.dueDate ?? i.invoiceDate, amountMinor: ttc }] });
    let unresolved = false;
    for (const l of i.lines) {
      l.stockable = !!l.productId && kinds.get(String(l.productId)) !== 'service'; l.baseNetMinor = l.netHtMinor ?? 0; l.receivedQty = 0; l.receivedValueMinor = 0;
      if (i.purchaseOrderId && l.orderLineId) link('order_invoice', { supplierId: i.supplierId, productId: l.productId, orderId: i.purchaseOrderId, orderLineId: l.orderLineId, invoiceId: i._id, invoiceLineId: l._id, quantity: l.quantity });
      if (!l.stockable) continue;
      let need = l.quantity;
      if (i.purchaseOrderId && l.orderLineId) for (const r of legacyReceipts) {
        if (r.status !== 'validated' || r.importFileId || String(r.purchaseOrderId) !== String(i.purchaseOrderId)) continue;
        for (const rl of r.lines) {
          if (need <= EPS || String(rl.orderLineId) !== String(l.orderLineId)) continue;
          const q = round3(Math.min(need, rl.quantity - rl.invoicedQty)); if (q <= EPS) continue;
          const finalMinor = portion(l.baseNetMinor, l.receivedValueMinor, l.receivedQty, q, l.quantity); const provisionalMinor = portion(rl.valueMinor ?? 0, rl.invoicedValueMinor, rl.invoicedQty, q, rl.quantity);
          l.receivedQty = round3(l.receivedQty + q); l.receivedValueMinor += finalMinor; rl.invoicedQty = round3(rl.invoicedQty + q); rl.invoicedValueMinor += provisionalMinor; need = round3(need - q);
          if (rl.invoicedQty >= rl.quantity - EPS) rl.valuation.status = 'final';
          // Aucune régularisation rétroactive : le stock antérieur garde sa valeur
          link('invoice_receipt', { supplierId: i.supplierId, productId: l.productId, invoiceId: i._id, invoiceLineId: l._id, receiptId: r._id, receiptLineId: rl._id, quantity: q, valuation: { provisionalMinor, finalMinor, appliedMinor: 0, varianceMinor: 0 } });
        }
      }
      if (need > EPS) { unresolved = true; report.anomalies.push(`Facture ${i.number} : « ${l.designation} », ${need} unité(s) sans réception enregistrée — vérifier leur entrée en stock (aucune réception ne sera rattachée automatiquement)`); }
    }
    set.lines = i.lines; if (unresolved) set.receivingClosed = true;
    changed.invoices.set(String(i._id), set);
  }
  // Contrôle : les liens reconstitués correspondent aux quantités suivies sur les commandes
  for (const o of orders.filter((x) => x.flow !== 2)) for (const l of o.lines) {
    for (const [kind, field, label] of [['order_receipt', 'receivedQty', 'reçue'], ['order_invoice', 'invoicedQty', 'facturée']] as const) {
      const linked = round3(links.filter((x) => x.kind === kind && String(x.orderLineId) === String(l._id)).reduce((s, x) => s + x.quantity, 0));
      if (Math.abs(linked - (l[field] ?? 0)) > 1e-6) report.anomalies.push(`Commande ${o.number} : « ${l.designation} », quantité ${label} suivie ${l[field] ?? 0}, documents liés ${linked} — à vérifier`);
    }
  }
  report.payments = payments.length;

  if (!dryRun) await withTransaction(async (session) => {
    for (const [model, map] of [[PurchaseOrder, changed.orders], [GoodsReceipt, changed.receipts], [PurchaseInvoice, changed.invoices]] as const)
      for (const [id, set] of map) await (model as Any).updateOne({ _id: id, companyId }, { $set: set }, { session });
    if (links.length) await PurchaseLink.create(links as never[], { session, ordered: true });
    for (const p of payments) await SupplierPayment.updateOne({ _id: p._id, companyId, currency: null }, { $set: { currency: base, exchangeRate: 1, foreignAmountMinor: p.amountMinor, unallocatedMinor: 0, unallocatedBaseMinor: 0,
      allocations: p.allocations.map((a: Any) => ({ ...a, baseAtInvoiceMinor: a.amountMinor, basePaidMinor: a.amountMinor, fxMinor: 0 })) } }, { session });
  });
  if (!dryRun) report.controlAfter = await control(companyId);
  return report;
}

export async function migratePurchases({ dryRun }: { dryRun: boolean }) {
  const companies: PurchaseMigrationReport[] = [];
  for (const c of await Company.find().select('name').lean()) companies.push(await migrateCompany(c._id, c.name, dryRun));
  return { dryRun, companies };
}
