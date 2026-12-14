/**
 * Coût de revient réel et CMP d'un article : LECTURE seule des valeurs déjà calculées par le moteur existant.
 *  - CMP : niveaux de stock (valeur ÷ quantité par magasin) et coût moyen enregistré sur l'article (tous magasins) ;
 *  - coût de revient réel : instantané de finalisation d'un dossier d'importation, ou valeur d'entrée définitive d'une réception locale ;
 *  - coût provisoire : dossier non finalisé ou réception sans facture.
 * Aucun calcul de valorisation indépendant, aucun mouvement de stock, aucune écriture.
 */
import type { Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink, PurchaseOrder, StockLevel, StockMovement, Warehouse } from '../../models/logistics.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { Product } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { Setting } from '../../models/setting.model.js';
import { AppError } from '../../utils/errors.js';
import { dossierState, type Dossier } from '../imports/dossier.state.js';
import { FEE_LABELS, METHOD_LABELS, type FeeCategory, type Method } from '../imports/landed.calc.js';
import { MOVEMENT_LABEL } from './product.transactions.js';

type Id = Types.ObjectId;
type Perms = ReadonlySet<string>;
const str = (v: unknown) => (v == null ? null : String(v));
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const unit = (total: number, qty: number) => (qty > 0 ? Math.round(total / qty) : null);
/** Valeur par unité (CMP) d'un niveau de stock : pas de CMP sans quantité positive. */
const cmpOf = (value: number | null | undefined, qty: number | null | undefined) => (value != null && qty != null && qty > 0 ? Math.round(value / qty) : null);

export const canSeePurchase = (perms: Perms) => perms.has('purchases:view') || perms.has('imports:view');

export interface FeeShare { id: string; category: string; label: string; method: string; methodLabel: string; amountMinor: number; source: string | null }
export interface CostBreakdown {
  kind: 'import' | 'legacy_import' | 'local';
  status: 'final' | 'provisional' | 'estimated';
  statusLabel: string;
  unitMinor: number | null; totalMinor: number; quantity: number;
  supplier: { id: string | null; name: string | null; code: string | null } | null;
  documents: { dossier: { id: string; number: string } | null; receipts: { id: string; number: string; date: Date | null }[]; invoices: { id: string; number: string | null; supplierNumber: string | null }[]; order: { id: string; number: string | null } | null };
  suppliedAt: Date | null; finalizedAt: Date | null; version: number | null;
  lines: { receiptNumber: string | null; quantity: number; currency: string | null; unitPriceMinor: number | null; discountPct: number | null; rate: number | null; netBaseMinor: number; totalMinor: number }[];
  purchaseMinor: number; directMinor: number; sharedMinor: number; dutiesMinor: number; extraUnitMinor: number;
  fees: FeeShare[]; method: string | null;
}
const STATUS_LABEL = { final: 'Définitif', provisional: 'Provisoire', estimated: 'Estimé' } as const;

async function baseCurrency(companyId: Id) { return (await Setting.findOne({ companyId }).lean())?.baseCurrency ?? 'TND'; }

/** Fournisseur d'un document : nom figé sur le document ; code lu sur la fiche (jamais figé sur les documents d'achat). */
async function supplierOf(companyId: Id, id: unknown, snapshot: { name?: string | null } | null | undefined, canSee: boolean) {
  if (!canSee) return null;
  const s = id ? await Supplier.findOne({ _id: id as Id, companyId }).select('code').lean() : null;
  return { id: s ? String(id) : null, name: snapshot?.name ?? null, code: s?.code ?? null };
}

/** Factures rapprochées des lignes de réception (numéro et remise de la ligne facturée). */
async function invoicesOf(companyId: Id, receiptLineIds: string[]) {
  const links = receiptLineIds.length ? await PurchaseLink.find({ companyId, receiptLineId: { $in: receiptLineIds }, status: 'active', invoiceId: { $ne: null } }).lean() : [];
  const invoices = links.length ? await PurchaseInvoice.find({ companyId, _id: { $in: [...new Set(links.map((l) => String(l.invoiceId)))] } }).select('number supplierInvoiceNumber lines.discountPct').lean() : [];
  const byId = new Map(invoices.map((i) => [String(i._id), i]));
  return { links, invoices, discountOf: (receiptLineId: string) => { const l = links.find((x) => String(x.receiptLineId) === receiptLineId); const inv = l ? byId.get(String(l.invoiceId)) : undefined; const line = inv?.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(l?.invoiceLineId)); return line?.discountPct ?? null; } };
}

/** Dernier coût de revient FINALISÉ d'un dossier d'importation pour l'article (dernière version, quantités consolidées). */
async function finalImport(companyId: Id, productId: Id, canSee: boolean): Promise<{ at: Date; cost: CostBreakdown } | null> {
  const snap = await ImportFinalization.findOne({ companyId, 'lines.productId': String(productId) }).sort({ createdAt: -1 }).lean();
  if (!snap) return null;
  const mine = (snap.lines as Record<string, unknown>[]).filter((l) => l.productId === String(productId));
  const file = await ImportFile.findOne({ _id: snap.importFileId, companyId }).select('number supplier supplierId currency finalizedAt').lean();
  const sum = (k: string) => mine.reduce((s, l) => s + num(l[k]), 0);
  const quantity = sum('quantity'); const totalMinor = sum('totalMinor');
  const feeMeta = new Map(((snap.fees ?? []) as Record<string, unknown>[]).map((f) => [String(f.id), f]));
  const shares = new Map<string, number>();
  for (const l of mine) for (const b of (l.byFee ?? []) as { feeId: string; amountMinor: number }[]) shares.set(b.feeId, (shares.get(b.feeId) ?? 0) + num(b.amountMinor));
  const fees: FeeShare[] = [...shares].filter(([, a]) => a !== 0).map(([id, amountMinor]) => { const f = feeMeta.get(id) ?? {}; const category = String(f.category ?? 'other'); const method = String(f.method ?? '');
    return { id, category, label: String(f.label || FEE_LABELS[category as FeeCategory] || category), method, methodLabel: METHOD_LABELS[method as Method] ?? method, amountMinor, source: str((f.source as { number?: string } | null)?.number) }; });
  const receiptLineIds = mine.map((l) => String(l.receiptLineId ?? l.key));
  const inv = canSee ? await invoicesOf(companyId, receiptLineIds) : null;
  const methods = [...new Set(fees.map((f) => f.methodLabel).filter(Boolean))];
  return { at: snap.createdAt as unknown as Date, cost: {
    kind: 'import', status: 'final', statusLabel: STATUS_LABEL.final, unitMinor: unit(totalMinor, quantity), totalMinor, quantity,
    supplier: await supplierOf(companyId, file?.supplierId, file?.supplier, canSee),
    documents: { dossier: file ? { id: String(file._id), number: file.number } : null,
      receipts: [...new Map(mine.map((l) => [String(l.receiptId), { id: String(l.receiptId), number: String(l.receiptNumber ?? ''), date: (l.receiptDate as Date | undefined) ?? null }])).values()],
      invoices: inv ? inv.invoices.map((i) => ({ id: String(i._id), number: i.number ?? null, supplierNumber: i.supplierInvoiceNumber ?? null })) : [], order: null },
    suppliedAt: mine.map((l) => l.receiptDate as Date | undefined).filter((d): d is Date => !!d).sort((a, b) => +new Date(b) - +new Date(a))[0] ?? null, finalizedAt: file?.finalizedAt ?? null, version: snap.version,
    lines: canSee ? mine.map((l) => ({ receiptNumber: str(l.receiptNumber), quantity: num(l.quantity), currency: str(l.originCurrency), unitPriceMinor: l.originUnitPriceMinor == null ? null : num(l.originUnitPriceMinor), discountPct: inv ? inv.discountOf(String(l.receiptLineId ?? l.key)) : null, rate: l.originRate == null ? null : num(l.originRate), netBaseMinor: num(l.purchaseMinor), totalMinor: num(l.totalMinor) })) : [],
    purchaseMinor: sum('purchaseMinor'), directMinor: sum('directMinor'), sharedMinor: sum('sharedMinor'), dutiesMinor: sum('dutiesMinor'), extraUnitMinor: 0, fees, method: methods.join(', ') || null } };
}

/** Réception locale (hors dossier d'importation) : valeur d'entrée corrigée de l'écart de chaque facture rapprochée. */
async function localReceipt(companyId: Id, productId: Id, status: 'final' | 'provisional', canSee: boolean): Promise<{ at: Date; cost: CostBreakdown } | null> {
  const receipts = await GoodsReceipt.find({ companyId, status: 'validated', 'lines.productId': productId, importFileId: null, importDossierId: null }).sort({ validatedAt: -1, receiptDate: -1 }).limit(30).lean();
  for (const r of receipts) {
    const mine = r.lines.filter((l) => String(l.productId) === String(productId) && l.quantity > 0 && (l.valuation?.status ?? 'provisional') === status);
    if (!mine.length) continue;
    const ids = mine.map((l) => String((l as unknown as { _id: Id })._id));
    const inv = await invoicesOf(companyId, ids);
    const adjust = (id: string) => inv.links.filter((x) => String(x.receiptLineId) === id).reduce((s, x) => s + num(x.valuation?.finalMinor) - num(x.valuation?.provisionalMinor), 0);
    const quantity = mine.reduce((s, l) => s + l.quantity, 0); const purchaseMinor = mine.reduce((s, l, i) => s + num(l.valueMinor) + adjust(ids[i]!), 0);
    const extra = mine.reduce((s, l) => s + num(l.extraUnitCostMinor) * l.quantity, 0);
    const order = r.purchaseOrderId ? await PurchaseOrder.findOne({ _id: r.purchaseOrderId, companyId }).select('number').lean() : null;
    return { at: (r.validatedAt ?? r.receiptDate) as Date, cost: {
      kind: 'local', status, statusLabel: STATUS_LABEL[status], unitMinor: unit(purchaseMinor, quantity), totalMinor: purchaseMinor, quantity,
      supplier: await supplierOf(companyId, r.supplierId, r.supplier, canSee),
      documents: { dossier: null, receipts: [{ id: String(r._id), number: r.number, date: r.receiptDate }], invoices: canSee ? inv.invoices.map((i) => ({ id: String(i._id), number: i.number ?? null, supplierNumber: i.supplierInvoiceNumber ?? null })) : [], order: order ? { id: String(order._id), number: order.number } : null },
      suppliedAt: r.receiptDate, finalizedAt: status === 'final' ? (r.validatedAt ?? null) : null, version: null,
      lines: canSee ? mine.map((l, i) => ({ receiptNumber: r.number, quantity: l.quantity, currency: l.valuation?.currency ?? null, unitPriceMinor: l.valuation?.unitPriceMinor ?? null, discountPct: inv.discountOf(ids[i]!), rate: l.valuation?.rate ?? null, netBaseMinor: num(l.valueMinor) + adjust(ids[i]!), totalMinor: num(l.valueMinor) + adjust(ids[i]!) })) : [],
      purchaseMinor, directMinor: 0, sharedMinor: 0, dutiesMinor: 0, extraUnitMinor: unit(extra, quantity) ?? 0, fees: [], method: null } };
  }
  return null;
}

/** Ancien dossier (avant le nouveau suivi) : coût rendu enregistré sur la ligne à l'intégration au stock. */
async function legacyImport(companyId: Id, productId: Id, canSee: boolean): Promise<{ at: Date; cost: CostBreakdown } | null> {
  const f = await ImportFile.findOne({ companyId, flow: { $ne: 2 }, status: { $in: ['closed', 'integrated'] }, 'lines.productId': productId }).sort({ updatedAt: -1 }).lean();
  if (!f) return null;
  const mine = f.lines.filter((l) => String(l.productId) === String(productId));
  const quantity = mine.reduce((s, l) => s + l.quantity, 0); const totalMinor = mine.reduce((s, l) => s + num(l.landedTotalMinor), 0);
  return { at: ((f as unknown as { closedAt?: Date }).closedAt ?? (f as unknown as { updatedAt: Date }).updatedAt), cost: {
    kind: 'legacy_import', status: 'final', statusLabel: STATUS_LABEL.final, unitMinor: unit(totalMinor, quantity), totalMinor, quantity, supplier: await supplierOf(companyId, f.supplierId, f.supplier, canSee),
    documents: { dossier: { id: String(f._id), number: f.number }, receipts: [], invoices: [], order: null }, suppliedAt: f.orderDate ?? null, finalizedAt: (f as unknown as { closedAt?: Date }).closedAt ?? null, version: null,
    lines: canSee ? mine.map((l) => ({ receiptNumber: null, quantity: l.quantity, currency: f.currency, unitPriceMinor: l.unitPriceMinor, discountPct: null, rate: f.exchangeRate, netBaseMinor: num(l.fobBaseMinor), totalMinor: num(l.landedTotalMinor) })) : [],
    purchaseMinor: mine.reduce((s, l) => s + num(l.fobBaseMinor), 0), directMinor: 0, sharedMinor: 0, dutiesMinor: 0, extraUnitMinor: 0, fees: [], method: null } };
}

/** Coût provisoire d'un dossier d'importation non finalisé, tel que le calcule le moteur du dossier. */
async function openImport(companyId: Id, productId: Id, canSee: boolean): Promise<{ at: Date; cost: CostBreakdown } | null> {
  const f = await ImportFile.findOne({ companyId, flow: 2, status: { $nin: ['finalized', 'cancelled'] }, 'lines.productId': productId }).sort({ updatedAt: -1 }).lean();
  if (!f) return null;
  const state = await dossierState(companyId, f as unknown as Dossier);
  const mine = state.result.lines.filter((l) => l.productId === String(productId));
  if (!mine.length) return null;
  const quantity = mine.reduce((s, l) => s + l.quantity, 0); const totalMinor = mine.reduce((s, l) => s + l.totalMinor, 0);
  const status = state.basis === 'estimated' ? 'estimated' : 'provisional';
  const meta = new Map(f.charges.map((c) => [String((c as unknown as { _id: Id })._id), c]));
  const shares = new Map<string, number>(); for (const l of mine) for (const b of l.byFee) shares.set(b.feeId, (shares.get(b.feeId) ?? 0) + b.amountMinor);
  const fees: FeeShare[] = [...shares].filter(([, a]) => a !== 0).map(([id, amountMinor]) => { const c = meta.get(id); const category = c?.type ?? 'other'; const method = c?.allocation ?? '';
    return { id, category, label: c?.label || FEE_LABELS[category as FeeCategory] || category, method, methodLabel: METHOD_LABELS[method as Method] ?? method, amountMinor, source: c?.source?.number ?? null }; });
  const received = state.received.filter((r) => r.productId === String(productId));
  return { at: (f as unknown as { updatedAt: Date }).updatedAt, cost: {
    kind: 'import', status, statusLabel: STATUS_LABEL[status], unitMinor: unit(totalMinor, quantity), totalMinor, quantity, supplier: await supplierOf(companyId, f.supplierId, f.supplier, canSee),
    documents: { dossier: { id: String(f._id), number: f.number }, receipts: [...new Map(received.map((r) => [r.receiptId, { id: r.receiptId, number: r.receiptNumber, date: r.receiptDate }])).values()], invoices: [], order: null },
    suppliedAt: received.map((r) => r.receiptDate).sort((a, b) => +new Date(b) - +new Date(a))[0] ?? null, finalizedAt: null, version: null,
    lines: canSee ? received.map((r) => ({ receiptNumber: r.receiptNumber, quantity: r.quantity, currency: r.originCurrency, unitPriceMinor: r.originUnitPriceMinor, discountPct: null, rate: r.originRate, netBaseMinor: r.purchaseMinor, totalMinor: mine.find((l) => l.key === r.key)?.totalMinor ?? 0 })) : [],
    purchaseMinor: mine.reduce((s, l) => s + l.purchaseMinor, 0), directMinor: mine.reduce((s, l) => s + l.directMinor, 0), sharedMinor: mine.reduce((s, l) => s + l.sharedMinor, 0), dutiesMinor: mine.reduce((s, l) => s + l.dutiesMinor, 0), extraUnitMinor: 0, fees,
    method: [...new Set(fees.map((x) => x.methodLabel).filter(Boolean))].join(', ') || null } };
}

const latest = (...xs: ({ at: Date; cost: CostBreakdown } | null)[]) => xs.filter((x): x is { at: Date; cost: CostBreakdown } => !!x).sort((a, b) => +new Date(b.at) - +new Date(a.at))[0] ?? null;

export interface ValuationRow {
  id: string; at: Date; warehouseId: string; warehouse: string; reason: string; label: string; direction: 'in' | 'out'; quantity: number; unitMinor: number; valueMinor: number;
  qtyBefore: number | null; valueBefore: number | null; cmpBeforeMinor: number | null; qtyAfter: number | null; valueAfter: number | null; cmpAfterMinor: number | null;
  source: { type: string | null; id: string | null; number: string | null }; note: string | null;
}
const ENTRY_REASONS = ['receipt', 'import', 'transfer_in', 'inventory_in', 'manual_in', 'customer_return'];

function rowOf(m: Record<string, unknown>, wh: Map<string, string>): ValuationRow {
  const s = (m.source ?? {}) as { type?: string; id?: Id; number?: string };
  return { id: String(m._id), at: m.createdAt as Date, warehouseId: String(m.warehouseId), warehouse: wh.get(String(m.warehouseId)) ?? '', reason: String(m.reason), label: m.reason === 'valuation_adjustment' ? 'Régularisation de la valeur' : MOVEMENT_LABEL[String(m.reason)] ?? String(m.reason),
    direction: m.direction as 'in' | 'out', quantity: num(m.quantity), unitMinor: num(m.unitCostMinor), valueMinor: num(m.valueMinor),
    qtyBefore: (m.qtyBefore as number | undefined) ?? null, valueBefore: (m.valueBefore as number | undefined) ?? null, cmpBeforeMinor: cmpOf(m.valueBefore as number | undefined, m.qtyBefore as number | undefined),
    qtyAfter: (m.qtyAfter as number | undefined) ?? null, valueAfter: (m.valueAfter as number | undefined) ?? null, cmpAfterMinor: cmpOf(m.valueAfter as number | undefined, m.qtyAfter as number | undefined),
    source: { type: s.type ?? null, id: s.id ? String(s.id) : null, number: s.number ?? null }, note: (m.note as string | undefined) ?? null };
}

const warehouseNames = async (companyId: Id) => new Map((await Warehouse.find({ companyId }).select('code name').lean()).map((w) => [String(w._id), `${w.code} — ${w.name}`]));

export async function costing(companyId: Id, productId: string, perms: Perms) {
  const p = await Product.findOne({ _id: productId, companyId }).select('reference name kind costPriceMinor').lean();
  if (!p) throw AppError.notFound('Article introuvable');
  const base = await baseCurrency(companyId);
  if (p.kind === 'service') return { productId, kind: 'service' as const, baseCurrency: base };
  const canSee = canSeePurchase(perms);
  const [levels, wh] = await Promise.all([StockLevel.find({ companyId, productId: p._id }).lean(), warehouseNames(companyId)]);
  const qty = levels.reduce((s, l) => s + l.qty, 0); const value = levels.reduce((s, l) => s + l.valueMinor, 0);
  const positive = levels.filter((l) => l.qty > 0);
  const globalQty = positive.reduce((s, l) => s + l.qty, 0); const globalValue = positive.reduce((s, l) => s + l.valueMinor, 0);

  const final = latest(await finalImport(companyId, p._id, canSee), await localReceipt(companyId, p._id, 'final', canSee), await legacyImport(companyId, p._id, canSee));
  const provisional = final ? null : latest(await openImport(companyId, p._id, canSee), await localReceipt(companyId, p._id, 'provisional', canSee));

  // Opérations qui portent sur la valeur du stock, de la plus récente à la plus ancienne
  const moves = await StockMovement.find({ companyId, productId: p._id, $or: [{ direction: 'in' as const }, { reason: 'valuation_adjustment' as const }] }).sort({ createdAt: -1, _id: -1 }).limit(12).lean();
  const recent = moves.map((m) => rowOf(m as unknown as Record<string, unknown>, wh));
  const lastEntry = recent.find((r) => r.reason !== 'valuation_adjustment' && r.quantity > 0) ?? null;
  const level = lastEntry ? levels.find((l) => String(l.warehouseId) === lastEntry.warehouseId) : undefined;
  const after = lastEntry ? recent.filter((r) => r.reason === 'valuation_adjustment' && r.warehouseId === lastEntry.warehouseId && +new Date(r.at) >= +new Date(lastEntry.at) && r.id !== lastEntry.id) : [];

  return {
    productId, kind: 'product' as const, reference: p.reference, name: p.name, baseCurrency: base, canSeePurchase: canSee,
    cmp: { cmpMinor: p.costPriceMinor ?? null, scope: 'Tous magasins', qty, valueMinor: value, computedFromStock: cmpOf(globalValue, globalQty),
      byWarehouse: levels.map((l) => ({ warehouseId: String(l.warehouseId), warehouse: wh.get(String(l.warehouseId)) ?? '', qty: l.qty, valueMinor: l.valueMinor, cmpMinor: cmpOf(l.valueMinor, l.qty) })) },
    realCost: final ? { ...final.cost, at: final.at } : null,
    provisionalCost: provisional ? { ...provisional.cost, at: provisional.at } : null,
    cmpCalculation: { lastEntry, currentWarehouseCmpMinor: level ? cmpOf(level.valueMinor, level.qty) : null, adjustments: after, recent },
  };
}

/** Historique des opérations qui portent sur la valeur du stock (entrées et régularisations), avec le statut du coût. */
export async function costHistory(companyId: Id, productId: string, perms: Perms, f: { page: number; limit: number }) {
  const p = await Product.findOne({ _id: productId, companyId }).select('kind').lean();
  if (!p) throw AppError.notFound('Article introuvable');
  if (p.kind === 'service') return { items: [], total: 0, page: f.page, limit: f.limit };
  const canSee = canSeePurchase(perms);
  const filter = { companyId, productId: p._id, $or: [{ direction: 'in' as const }, { reason: 'valuation_adjustment' as const }] };
  const [moves, total, wh] = await Promise.all([StockMovement.find(filter).sort({ createdAt: -1, _id: -1 }).skip((f.page - 1) * f.limit).limit(f.limit).lean(), StockMovement.countDocuments(filter), warehouseNames(companyId)]);
  const receiptIds = [...new Set(moves.filter((m) => m.source?.type === 'goodsReceipt' && m.source.id).map((m) => String(m.source!.id)))];
  const receipts = receiptIds.length ? await GoodsReceipt.find({ companyId, _id: { $in: receiptIds } }).select('number supplier supplierId importDossierId importFileId lines.productId lines.valuation lines.unitPriceMinor').lean() : [];
  const dossierIds = [...new Set([...receipts.map((r) => r.importDossierId ?? r.importFileId), ...moves.filter((m) => m.source?.type === 'importFile' && m.source.id).map((m) => m.source!.id)].filter(Boolean).map(String))];
  const dossiers = dossierIds.length ? await ImportFile.find({ companyId, _id: { $in: dossierIds } }).select('number status supplier').lean() : [];
  const rById = new Map(receipts.map((r) => [String(r._id), r])); const dById = new Map(dossiers.map((d) => [String(d._id), d]));
  const items = moves.map((m) => {
    const row = rowOf(m as unknown as Record<string, unknown>, wh);
    const r = m.source?.type === 'goodsReceipt' ? rById.get(String(m.source.id)) : undefined;
    const line = r?.lines.find((l) => String(l.productId) === String(productId));
    const dossier = dById.get(String(r?.importDossierId ?? r?.importFileId ?? (m.source?.type === 'importFile' ? m.source.id : '')));
    let status: 'final' | 'provisional' | 'none' = 'none';
    if (m.reason === 'valuation_adjustment') status = 'final';
    else if (dossier) status = dossier.status === 'finalized' || dossier.status === 'closed' || dossier.status === 'integrated' ? 'final' : 'provisional';
    else if (line?.valuation?.status) status = line.valuation.status === 'final' ? 'final' : 'provisional';
    return { ...row, supplier: canSee ? (r?.supplier?.name ?? dossier?.supplier?.name ?? null) : null,
      origin: canSee && line?.valuation ? { currency: line.valuation.currency ?? null, unitPriceMinor: line.valuation.unitPriceMinor ?? null, rate: line.valuation.rate ?? null } : null,
      dossier: dossier ? { id: String(dossier._id), number: dossier.number } : null, costStatus: status,
      costStatusLabel: status === 'final' ? 'Définitif' : status === 'provisional' ? 'Provisoire' : '—' };
  });
  return { items, total, page: f.page, limit: f.limit };
}
