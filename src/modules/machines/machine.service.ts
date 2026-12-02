/**
 * Fiches machines : une par numéro de série (référentiel existant). La fiche rassemble les documents réels qui ont touché
 * l'unité ; aucun lien manquant n'est inventé. Coûts, prix et clients suivent les permissions du lecteur.
 */
import { z } from 'zod';
import type { QueryFilter, Types } from 'mongoose';
import { Product, ProductSerial } from '../../models/product.model.js';
import { GoodsReceipt, ImportFile, PurchaseInvoice, StockMovement, Warehouse } from '../../models/logistics.model.js';
import { DeliveryNote, Invoice } from '../../models/sales.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { AuditLog } from '../../models/audit-log.model.js';
import { User } from '../../models/user.model.js';
import { MachineDocument, MACHINE_DOC_TYPES } from '../../models/costing.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex, objectId, paginationQuery, boolQuery } from '../../utils/pagination.js';
import { deleteFile, inspect, openFile, putFile } from '../customers/customer.files.js';
import { marginOf, salesOf, MARGIN_STATE } from './machine.margin.js';

type Id = Types.ObjectId;
export const MACHINE_BUCKET = 'machineFiles';
export const CONDITIONS = ['new', 'good', 'used', 'refurbished', 'damaged', 'in_repair'] as const;
export const CONDITION_LABELS: Record<(typeof CONDITIONS)[number], string> = { new: 'Neuve', good: 'Bon état', used: 'Occasion', refurbished: 'Reconditionnée', damaged: 'Endommagée', in_repair: 'En réparation' };
export const STATUS_LABELS: Record<string, string> = { available: 'En stock', sold: 'Sortie (livrée)', returned: 'Retournée', scrapped: 'Rebut / sortie' };

export const listQuery = paginationQuery.extend({ productId: objectId.optional(), supplierId: objectId.optional(), warehouseId: objectId.optional(), importFileId: objectId.optional(), status: z.enum(['available', 'sold', 'returned', 'scrapped']).optional(), costStatus: z.enum(['provisional', 'final', 'unknown']).optional(), withMargin: boolQuery.optional() });
const day = z.coerce.date().nullable().optional();
export const updateBody = z.object({
  brand: z.string().trim().max(80).nullable().optional(), model: z.string().trim().max(80).nullable().optional(), condition: z.enum(CONDITIONS).nullable().optional(), note: z.string().trim().max(1000).nullable().optional(),
  warranty: z.object({ startDate: day, endDate: day, months: z.number().int().min(0).max(600).nullable().optional(), provider: z.string().trim().max(120).nullable().optional(), terms: z.string().trim().max(1000).nullable().optional() }).strict()
    .refine((w) => !w.startDate || !w.endDate || w.startDate <= w.endDate, { message: 'La fin de garantie précède son début', path: ['endDate'] }).nullable().optional(),
}).strict();
export const docBody = z.object({ type: z.enum(MACHINE_DOC_TYPES), description: z.string().trim().max(200).optional() }).strict();

type Row = Awaited<ReturnType<typeof ProductSerial.find>>[number];
export const access = (perms: ReadonlySet<string>) => ({ cost: perms.has('costCalculation:view'), purchases: perms.has('purchases:view'), imports: perms.has('imports:view'), sales: perms.has('invoices:view'), delivery: perms.has('deliveryNotes:view'), customers: perms.has('customers:view') });

async function dtos(companyId: Id, rows: Row[], perms: ReadonlySet<string>) {
  const a = access(perms);
  const ids = <T>(f: (r: Row) => T) => rows.map(f).filter(Boolean) as NonNullable<T>[];
  const [products, warehouses, suppliers, dossiers] = await Promise.all([
    Product.find({ companyId, _id: { $in: ids((r) => r.productId) } }).select('reference name').lean(), Warehouse.find({ companyId, _id: { $in: ids((r) => r.warehouseId) } }).select('code name').lean(),
    Supplier.find({ companyId, _id: { $in: ids((r) => r.supplierId) } }).select('name').lean(), ImportFile.find({ companyId, _id: { $in: ids((r) => r.importDossierId) } }).select('number').lean(),
  ]);
  const by = <T extends { _id: Id }>(l: T[]) => new Map(l.map((x) => [String(x._id), x]));
  const [p, w, s, d] = [by(products), by(warehouses), by(suppliers), by(dossiers)] as const;
  const sales = a.cost && a.sales ? await salesOf(companyId, rows) : new Map();
  return rows.map((r) => {
    const prod = p.get(String(r.productId)); const margin = a.cost && a.sales ? marginOf(r, sales.get(`${String(r.productId)}|${r.serialNumber}`)) : null;
    const wh = w.get(String(r.warehouseId));
    return { id: String(r._id), serialNumber: r.serialNumber, productId: String(r.productId), reference: prod?.reference ?? '', productName: prod?.name ?? '', brand: r.brand ?? null, model: r.get('model') as string | null ?? null,
      status: r.status!, statusLabel: STATUS_LABELS[r.status!] ?? r.status!, condition: r.condition ?? null, conditionLabel: r.condition ? CONDITION_LABELS[r.condition as keyof typeof CONDITION_LABELS] : null,
      warehouse: r.status === 'available' && wh ? { id: String(r.warehouseId), code: wh.code, name: wh.name } : null,
      supplier: a.purchases && r.supplierId ? { id: String(r.supplierId), name: s.get(String(r.supplierId))?.name ?? '' } : null,
      importFile: a.imports && r.importDossierId ? { id: String(r.importDossierId), number: d.get(String(r.importDossierId))?.number ?? '' } : null,
      purchaseDate: r.purchaseDate ?? null, receivedAt: r.receivedAt ?? null,
      origin: a.purchases && r.origin?.currency ? { currency: r.origin.currency, unitPriceMinor: r.origin.unitPriceMinor ?? null, rate: r.origin.rate ?? null } : null,
      cost: a.cost ? (r.cost?.totalMinor === undefined || r.cost?.totalMinor === null ? null : { purchaseMinor: r.cost.purchaseMinor ?? 0, feesMinor: r.cost.feesMinor ?? 0, totalMinor: r.cost.totalMinor, status: r.cost.status ?? 'provisional' }) : null,
      margin: margin && { state: margin.state, stateLabel: MARGIN_STATE[margin.state], provisional: margin.provisional, marginMinor: margin.marginMinor, rateOnCostPct: margin.rateOnCostPct, rateOnPricePct: margin.rateOnPricePct,
        sale: margin.sale && { invoiceId: margin.sale.invoiceId, invoiceNumber: margin.sale.invoiceNumber, date: margin.sale.date, grossMinor: margin.sale.grossMinor, discountMinor: margin.sale.discountMinor, creditedMinor: margin.sale.creditedMinor, netMinor: margin.sale.netMinor, ...(a.customers && { customerId: margin.sale.customerId, customerName: margin.sale.customerName }) } } };
  });
}

export async function list(companyId: Id, f: z.infer<typeof listQuery>, perms: ReadonlySet<string>) {
  const filter: QueryFilter<Record<string, unknown>> = { companyId };
  for (const k of ['productId', 'supplierId', 'status'] as const) if (f[k]) filter[k] = f[k];
  if (f.warehouseId) { filter['warehouseId'] = f.warehouseId; filter['status'] ??= 'available'; }
  if (f.importFileId) filter['importDossierId'] = f.importFileId;
  if (f.costStatus) filter[f.costStatus === 'unknown' ? 'cost.totalMinor' : 'cost.status'] = f.costStatus === 'unknown' ? null : f.costStatus;
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); const prods = await Product.find({ companyId, $or: [{ reference: rx }, { name: rx }] }).select('_id').limit(500).lean(); filter['$or'] = [{ serialNumber: rx }, { brand: rx }, { model: rx }, { productId: { $in: prods.map((x) => x._id) } }]; }
  const [rows, total] = await Promise.all([ProductSerial.find(filter as never).sort({ createdAt: -1, _id: -1 }).skip((f.page - 1) * f.limit).limit(f.limit), ProductSerial.countDocuments(filter as never)]);
  return { items: await dtos(companyId, rows, perms), total, page: f.page, limit: f.limit };
}
export async function getOwn(companyId: Id, id: string) { const r = await ProductSerial.findOne({ _id: id, companyId }); if (!r) throw AppError.notFound('Machine introuvable'); return r; }

/** Fiche complète avec traçabilité depuis le numéro de série. */
export async function get(companyId: Id, id: string, perms: ReadonlySet<string>) {
  const row = await getOwn(companyId, id); const a = access(perms);
  const [dto] = await dtos(companyId, [row], perms);
  const moves = await StockMovement.find({ companyId, productId: row.productId, serials: row.serialNumber }).sort({ createdAt: 1, _id: 1 }).lean();
  const whs = new Map((await Warehouse.find({ companyId }).select('code').lean()).map((w) => [String(w._id), w.code]));
  const [receipt, invoice, notes, invoices, users] = await Promise.all([
    row.receiptId && a.purchases ? GoodsReceipt.findOne({ _id: row.receiptId, companyId }).select('number receiptDate status').lean() : null,
    row.invoiceId && a.purchases ? PurchaseInvoice.findOne({ _id: row.invoiceId, companyId }).select('number supplierInvoiceNumber invoiceDate').lean() : null,
    a.delivery ? DeliveryNote.find({ companyId, 'lines.serials': row.serialNumber, 'lines.productId': row.productId }).sort({ deliveryDate: 1 }).lean() : [],
    a.sales ? Invoice.find({ companyId, 'lines.serials': row.serialNumber, 'lines.productId': row.productId }).sort({ issueDate: 1 }).lean() : [],
    User.find({ companyId }).select('name').lean(),
  ]);
  const mine = (d: { lines: { productId?: unknown; serials?: string[] | null | undefined }[] }) => d.lines.some((l) => String(l.productId) === String(row.productId) && l.serials?.includes(row.serialNumber));
  const returns = (notes as { _id: Id; number: string; lines: { _id?: unknown; productId?: unknown; serials?: string[] | null }[]; returns?: { date: Date; reason: string; lines: { serials?: string[] | null }[] }[] | null }[])
    .filter(mine).flatMap((n) => (n.returns ?? []).filter((r) => r.lines.some((l) => l.serials?.includes(row.serialNumber))).map((r) => ({ noteId: String(n._id), noteNumber: n.number, date: r.date, reason: r.reason })));
  const name = (u: unknown) => users.find((x) => String(x._id) === String(u))?.name ?? null;
  const documents = await MachineDocument.find({ companyId, serialId: row._id }).sort({ createdAt: -1 }).lean();
  const audits = await AuditLog.find({ companyId, resource: 'machine', resourceId: String(row._id) }).sort({ at: -1 }).limit(100).lean();
  return {
    ...dto!, note: row.note ?? null,
    warranty: row.warranty ? { startDate: row.warranty.startDate ?? null, endDate: row.warranty.endDate ?? null, months: row.warranty.months ?? null, provider: row.warranty.provider ?? null, terms: row.warranty.terms ?? null } : null,
    costHistory: a.cost ? row.costHistory.map((h) => ({ at: h.at, reason: h.reason, purchaseMinor: h.purchaseMinor, feesMinor: h.feesMinor, totalMinor: h.totalMinor, status: h.status, source: h.source?.type ? { type: h.source.type, id: String(h.source.id), number: h.source.number ?? null } : null, user: name(h.userId) })) : null,
    receipt: receipt && { id: String(receipt._id), number: receipt.number, date: receipt.receiptDate },
    purchaseInvoice: invoice && { id: String(invoice._id), number: invoice.number, supplierInvoiceNumber: invoice.supplierInvoiceNumber, date: invoice.invoiceDate },
    movements: moves.map((m) => ({ id: String(m._id), at: (m as unknown as { createdAt: Date }).createdAt, reason: m.reason, direction: m.direction, warehouse: whs.get(String(m.warehouseId)) ?? '', source: m.source?.type ? { type: m.source.type, id: String(m.source.id), number: m.source.number ?? null } : null })),
    deliveries: (notes as unknown as { _id: Id; number: string; deliveryDate: Date; status: string; customerId: Id; customerSnapshot?: { name?: string }; lines: { productId?: unknown; serials?: string[] }[] }[]).filter(mine)
      .map((n) => ({ id: String(n._id), number: n.number, date: n.deliveryDate, status: n.status, customer: a.customers ? n.customerSnapshot?.name ?? null : null })),
    invoices: (invoices as unknown as { _id: Id; number?: string; type: string; status: string; issueDate: Date; customerSnapshot?: { name?: string }; lines: { productId?: unknown; serials?: string[] }[] }[]).filter(mine)
      .map((i) => ({ id: String(i._id), number: i.number ?? null, type: i.type, status: i.status, date: i.issueDate, customer: a.customers ? i.customerSnapshot?.name ?? null : null })),
    returns: a.delivery ? returns : [],
    documents: documents.map((x) => ({ id: String(x._id), type: x.type, description: x.description ?? null, name: x.originalName, mime: x.mime ?? null, size: x.size ?? 0, addedAt: (x as unknown as { createdAt: Date }).createdAt, author: x.uploadedByName ?? null })),
    activities: audits.map((x) => ({ at: x.at, action: x.action, user: name(x.userId), meta: x.meta ?? null })),
  };
}
/** Recherche d'une machine par son numéro de série exact (plusieurs articles peuvent partager un numéro). */
export async function bySerial(companyId: Id, serial: string, perms: ReadonlySet<string>) {
  const rows = await ProductSerial.find({ companyId, serialNumber: new RegExp(`^${escapeRegex(serial)}$`, 'i') }).limit(20);
  return { items: await dtos(companyId, rows, perms) };
}

export async function update(companyId: Id, id: string, b: z.infer<typeof updateBody>) {
  const row = await getOwn(companyId, id); const changed: string[] = [];
  for (const k of ['brand', 'model', 'condition', 'note', 'warranty'] as const) if (b[k] !== undefined) { row.set(k, b[k] === null || b[k] === '' ? undefined : b[k]); changed.push(k); }
  await row.save(); return { changed };
}
export async function addDocument(companyId: Id, id: string, userId: Id, b: z.infer<typeof docBody>, file: { originalname: string; buffer: Buffer; size: number }) {
  const row = await getOwn(companyId, id);
  if ((await MachineDocument.countDocuments({ companyId, serialId: row._id })) >= 40) throw AppError.conflict('40 documents maximum par machine');
  const info = inspect(file);
  if (b.type === 'photo' && !info.mime.startsWith('image/')) throw AppError.badRequest('Une photo doit être une image');
  const fileId = await putFile(companyId, row._id, info.name, info.mime, file.buffer, MACHINE_BUCKET);
  try { const d = await MachineDocument.create({ companyId, serialId: row._id, type: b.type, description: b.description, originalName: info.name, fileId, mime: info.mime, size: file.size, uploadedBy: userId, uploadedByName: (await User.findById(userId).select('name').lean())?.name }); return { id: String(d._id), name: info.name }; }
  catch (e) { await deleteFile(fileId, MACHINE_BUCKET); throw e; }
}
export async function documentStream(companyId: Id, id: string, docId: string) {
  const d = await MachineDocument.findOne({ _id: docId, companyId, serialId: id }).lean(); if (!d) throw AppError.notFound('Document introuvable');
  return { stream: openFile(d.fileId, MACHINE_BUCKET), name: d.originalName, mime: d.mime ?? 'application/octet-stream' };
}
export async function removeDocument(companyId: Id, id: string, docId: string) {
  const d = await MachineDocument.findOneAndDelete({ _id: docId, companyId, serialId: id }); if (!d) throw AppError.notFound('Document introuvable');
  await deleteFile(d.fileId, MACHINE_BUCKET); return { name: d.originalName };
}
