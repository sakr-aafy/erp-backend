/**
 * Dossier d'importation (nouveau suivi) : il RATTACHE des documents d'achat réels et des sources de frais existantes ; il ne
 * crée ni facture, ni dette, ni paiement, ni mouvement de quantité. La finalisation fige le coût de revient et corrige la
 * VALEUR du stock : part des unités encore en stock ajoutée au stock, part des unités sorties enregistrée en écart.
 */
import { z } from 'zod';
import type { ClientSession, Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseOrder } from '../../models/logistics.model.js';
import { SupplierPayment, Expense, liveAllocations } from '../../models/finance.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { Product, ProductSerial } from '../../models/product.model.js';
import { User } from '../../models/user.model.js';
import { AppError } from '../../utils/errors.js';
import { objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { once, type Idem } from '../../services/idempotency.js';
import { adjustUnits, adjustValue, ensureLevels } from '../../services/stock.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { minorInt } from '../parties/party.shared.js';
import { currencies, toBase } from '../purchases/purchase.money.js';
import { resolveRate } from './import.service.js';
import { dossierState, latestFinalization, shipmentRows, storeTotals, type Charge, type Dossier, type ReceivedItem, dutiesOutsideCustoms, taxView, feeOf } from './dossier.state.js';
import { reserve, dossiersUsing, type FeeSource } from './fee.sources.js';
import { FEE_CATEGORIES, FEE_LABELS, METHODS, METHOD_LABELS, TREATMENT_REQUIRED, TREATMENTS, TREATMENT_LABELS, split, type CostLine, type FeeCategory } from './landed.calc.js';
import { syncMachines } from '../machines/machine.sync.js';

type Id = Types.ObjectId;
const sid = (v: unknown) => (v ? String(v) : null);
const CLOSED = ['finalized', 'cancelled'];

export const feeBody = z.object({
  type: z.enum(FEE_CATEGORIES), label: z.string().trim().max(200).optional(),
  /** Négatif : seulement pour la correction d'un frais déjà finalisé. */
  amountMinor: z.number().int().min(-1e15).max(1e15), currency: z.string().trim().length(3).toUpperCase().optional(), exchangeRate: z.number().gt(0).max(1e6).optional(), date: z.coerce.date().optional(),
  allocation: z.enum(METHODS).default('value'), treatment: z.enum(TREATMENTS).optional(),
  direct: z.object({ productId: objectId.optional(), serial: z.string().trim().min(1).max(80).optional() }).strict().optional(),
  manual: z.array(z.object({ productId: objectId, amountMinor: minorInt.optional(), pct: z.number().min(0).max(100).optional() }).strict()).max(300).optional(),
  source: z.object({ kind: z.enum(['purchase_invoice', 'expense']), invoiceId: objectId.optional(), lineId: objectId.optional(), part: z.enum(['ht', 'vat']).optional(), expenseId: objectId.optional() }).strict()
    .superRefine((s, ctx) => { for (const k of s.kind === 'expense' ? ['expenseId'] as const : ['invoiceId', 'lineId'] as const) if (!s[k]) ctx.addIssue({ code: 'custom', path: [k], message: 'Requis' }); }).optional(),
  justification: z.string().trim().max(500).optional(), correctsId: objectId.optional(),
}).strict();
export type FeeBody = z.infer<typeof feeBody>;
export const finalizeBody = z.object({ acknowledge: z.array(z.string().max(80)).max(500).default([]), note: z.string().trim().max(1000).optional() }).strict();
export const LINK_TYPES = ['order', 'invoice', 'receipt', 'payment'] as const;
export type LinkType = (typeof LINK_TYPES)[number];
export const linkBody = z.object({ type: z.enum(LINK_TYPES), documentId: objectId }).strict();
export const shipmentBody = z.object({ items: z.array(z.object({ productId: objectId, unitNetWeightKg: z.number().gt(0).max(1e7).nullable().optional(), unitGrossWeightKg: z.number().gt(0).max(1e7).nullable().optional(), unitVolumeM3: z.number().gt(0).max(1e6).nullable().optional() }).strict()).max(300) }).strict();

export async function dossier(companyId: Id, id: string, session?: ClientSession) {
  const f = await ImportFile.findOne({ _id: id, companyId }).session(session ?? null); if (!f) throw AppError.notFound('Dossier d’importation introuvable');
  if (f.flow !== 2) throw new AppError(409, 'Dossier antérieur au nouveau suivi : convertissez-le avant d’y rattacher des documents', 'LEGACY_DOSSIER');
  return f;
}
/** Toute écriture touche le dossier : deux demandes simultanées entrent en conflit, la seconde rejoue sur l'état à jour. */
const touch = (f: { revision?: number | null }) => { f.revision = (f.revision ?? 0) + 1; };
const userName = async (userId: Id, session?: ClientSession) => (await User.findById(userId).session(session ?? null).select('name').lean())?.name ?? '';

// ---------- Documents rattachés ----------
const MODELS = { order: PurchaseOrder, invoice: PurchaseInvoice, receipt: GoodsReceipt, payment: SupplierPayment } as const;
const LABEL: Record<LinkType, string> = { order: 'Commande', invoice: 'Facture', receipt: 'Réception', payment: 'Règlement' };

export async function attach(companyId: Id, id: string, b: z.infer<typeof linkBody>) {
  return withTransaction(async (session) => {
    const f = await dossier(companyId, id, session);
    if (f.status === 'cancelled') throw AppError.conflict('Dossier annulé');
    if (f.status === 'finalized' && b.type !== 'payment') throw new AppError(409, 'Dossier finalisé : plus aucun document d’achat ne s’y rattache', 'DOSSIER_FINALIZED');
    const model = MODELS[b.type] as typeof PurchaseOrder;
    const doc = await model.findOne({ _id: b.documentId, companyId }).session(session).lean() as { _id: Id; supplierId: Id; number?: string; importDossierId?: Id; importFileId?: Id; status?: string } | null;
    if (!doc) throw AppError.notFound(`${LABEL[b.type]} introuvable`);
    if (String(doc.supplierId) !== String(f.supplierId)) throw new AppError(409, 'Ce document concerne un autre fournisseur que le dossier (un prestataire se rattache par ses factures dans les frais)', 'SUPPLIER_MISMATCH');
    if (b.type === 'receipt' && doc.importFileId) throw new AppError(409, 'Réception issue d’une ancienne intégration : elle appartient à son dossier d’origine', 'LEGACY_RECEIPT');
    if (doc.status === 'cancelled') throw AppError.conflict(`${LABEL[b.type]} annulé(e)`);
    if (doc.importDossierId) throw new AppError(409, String(doc.importDossierId) === String(f._id) ? 'Document déjà rattaché à ce dossier' : 'Document déjà rattaché à un autre dossier', 'ALREADY_ATTACHED');
    const u = await model.collection.updateOne({ _id: doc._id, companyId, importDossierId: null }, { $set: { importDossierId: f._id, ...(b.type !== 'payment' && { purchaseType: 'import' }) } }, { session });
    if (!u.matchedCount) throw new AppError(409, 'Document déjà rattaché', 'ALREADY_ATTACHED');
    touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
    if (b.type === 'receipt') await syncMachines(companyId, [doc._id], session, { reason: 'receipt' });
    return { number: f.number, document: doc.number ?? '' };
  });
}
export async function detach(companyId: Id, id: string, b: z.infer<typeof linkBody>) {
  return withTransaction(async (session) => {
    const f = await dossier(companyId, id, session);
    if (f.status === 'finalized' && b.type !== 'payment') throw new AppError(409, 'Dossier finalisé : ses documents ne se retirent plus', 'DOSSIER_FINALIZED');
    if (b.type === 'invoice' && String(f.sourceInvoiceId ?? '') === b.documentId) throw new AppError(409, 'Facture source du dossier : supprimez ou annulez le dossier pour la libérer', 'SOURCE_INVOICE');
    const model = MODELS[b.type] as typeof PurchaseOrder;
    const u = await model.collection.updateOne({ _id: (await model.findOne({ _id: b.documentId, companyId }).session(session).select('_id').lean())?._id, companyId, importDossierId: f._id }, { $unset: { importDossierId: '' } }, { session });
    if (!u.matchedCount) throw AppError.notFound('Ce document n’est pas rattaché à ce dossier');
    touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
    if (b.type === 'receipt') { await ProductSerial.updateMany({ companyId, receiptId: b.documentId }, { $unset: { importDossierId: '' } }, { session }); await syncMachines(companyId, [b.documentId], session, { reason: 'receipt' }); }
    return { number: f.number };
  });
}
/** Documents du même fournisseur qu'aucun dossier ne suit encore. */
export async function candidates(companyId: Id, id: string, type: LinkType) {
  const f = await dossier(companyId, id);
  const extra = type === 'receipt' ? { importFileId: null } : type === 'order' ? { status: { $ne: 'cancelled' } } : type === 'payment' ? { status: 'active' } : {};
  const docs = await (MODELS[type] as typeof PurchaseOrder).find({ companyId, supplierId: f.supplierId, importDossierId: null, ...extra } as never).sort({ createdAt: -1 }).limit(100).lean() as unknown as Record<string, unknown>[];
  return { items: docs.map((d) => docRow(type, d)) };
}
function docRow(type: LinkType, d: Record<string, unknown>) {
  const totals = d['totals'] as { totalTtcMinor?: number; totalHtMinor?: number } | undefined;
  return { id: String(d['_id']), number: (d['number'] as string | undefined) ?? null, externalRef: (d['supplierInvoiceNumber'] ?? d['deliveryNoteRef'] ?? d['reference'] ?? null) as string | null,
    date: (d['orderDate'] ?? d['invoiceDate'] ?? d['receiptDate'] ?? d['paidAt']) as Date, status: d['status'] as string, currency: (d['currency'] as string | undefined) ?? null, exchangeRate: (d['exchangeRate'] as number | undefined) ?? null,
    amountMinor: type === 'payment' ? ((d['foreignAmountMinor'] ?? d['amountMinor']) as number) : type === 'receipt' ? (d['lines'] as { valueMinor?: number }[]).reduce((s, l) => s + (l.valueMinor ?? 0), 0) : totals?.totalTtcMinor ?? 0,
    paidMinor: type === 'invoice' ? ((d['paidMinor'] as number | undefined) ?? 0) : null, baseMinor: type === 'invoice' ? ((d['base'] as { totalTtcMinor?: number } | undefined)?.totalTtcMinor ?? null) : null,
    quantity: type === 'payment' ? null : Math.round((d['lines'] as { quantity: number }[]).reduce((s, l) => s + l.quantity, 0) * 1000) / 1000 };
}

// ---------- Frais ----------
async function buildFee(companyId: Id, f: Dossier, b: FeeBody, session: ClientSession) {
  const c = await currencies(companyId, session); const date = startOfDay(b.date ?? new Date());
  const original = b.correctsId ? (f.charges as unknown as Charge[]).find((x) => String(x._id) === b.correctsId) : undefined;
  if (b.correctsId && !original) throw AppError.badRequest('Frais à corriger introuvable');
  if (b.amountMinor < 0 && !original) throw AppError.badRequest('Montant positif requis (un montant négatif corrige un frais finalisé)');
  if (original) {
    if (!original.version) throw AppError.conflict('Ce frais n’est pas encore finalisé : modifiez-le directement');
    if (b.amountMinor >= 0) throw AppError.badRequest('Une correction porte un montant négatif ; un complément se saisit comme un nouveau frais');
    if (!b.justification) throw AppError.badRequest('Motif de la correction obligatoire');
  } else if (b.amountMinor === 0) throw AppError.badRequest('Montant du frais requis');
  if (TREATMENT_REQUIRED.includes(b.type) && !b.treatment && !original) throw new AppError(422, `${FEE_LABELS[b.type]} : indiquez si elle est récupérable, incorporée au coût ou non admissible`, 'TREATMENT_REQUIRED');
  // Source existante : montant en devise de base (valeur comptable de la facture ou de la dépense)
  const currency = b.source || original ? c.base : b.currency ?? f.currency; c.assert(currency);
  const rate = currency === c.base ? 1 : b.exchangeRate ?? (await resolveRate(companyId, currency, date, session)).rate;
  const amountBaseMinor = original ? b.amountMinor : (b.amountMinor < 0 ? -1 : 1) * toBase(c, Math.abs(b.amountMinor), currency, rate);
  const method = original ? original.allocation : b.allocation;
  let direct = original ? original.direct : undefined; let manual: { productId: string; amountMinor: number }[] | undefined;
  if (!original && method === 'direct') { if (!b.direct?.productId && !b.direct?.serial) throw AppError.badRequest('Affectation directe : choisissez l’article ou la machine'); direct = b.direct as never; }
  if (method === 'manual') {
    const rows = b.manual ?? [];
    if (original) {
      const base = (original.manual ?? []).map((m) => ({ productId: String(m.productId), amountMinor: m.amountMinor ?? 0 }));
      const parts = split(amountBaseMinor, base.map((m) => m.amountMinor)); manual = base.map((m, i) => ({ productId: m.productId, amountMinor: parts[i]! }));
    } else {
      if (!rows.length) throw AppError.badRequest('Répartition manuelle : saisissez les montants ou les pourcentages');
      const byPct = rows.every((r) => r.pct !== undefined && r.amountMinor === undefined);
      if (!byPct && !rows.every((r) => r.amountMinor !== undefined && r.pct === undefined)) throw AppError.badRequest('Répartition manuelle : montants OU pourcentages, pour toutes les lignes');
      if (byPct) {
        const total = Math.round(rows.reduce((s, r) => s + r.pct!, 0) * 10000) / 10000;
        if (total !== 100) throw new AppError(422, `La répartition manuelle doit totaliser 100 % (saisi : ${total} %)`, 'MANUAL_MISMATCH');
        const parts = split(amountBaseMinor, rows.map((r) => Math.round(r.pct! * 10000))); manual = rows.map((r, i) => ({ productId: r.productId, amountMinor: parts[i]! }));
      } else {
        // Les montants sont saisis en devise de base
        const total = rows.reduce((s, r) => s + r.amountMinor!, 0);
        if (total !== amountBaseMinor) throw new AppError(422, `La répartition manuelle (${total}) doit égaler exactement le montant du frais (${amountBaseMinor})`, 'MANUAL_MISMATCH', { expected: amountBaseMinor, entered: total });
        manual = rows.map((r) => ({ productId: r.productId, amountMinor: r.amountMinor! }));
      }
    }
  }
  return { type: original?.type ?? b.type, label: b.label ?? original?.label ?? undefined, amountMinor: b.amountMinor, currency, exchangeRate: rate, rateDate: date, amountBaseMinor, date, allocation: method,
    treatment: original?.treatment ?? b.treatment ?? 'capitalized', direct, manual, justification: b.justification, correctsId: original?._id };
}
const sourceOf = (c: Charge): FeeSource | null => (c.source?.kind && c.source.kind !== 'customs_calc' ? { kind: c.source.kind as FeeSource['kind'], invoiceId: c.source.invoiceId, lineId: c.source.lineId, part: c.source.part as 'ht' | 'vat', expenseId: c.source.expenseId } : null);
function assertFeesOpen(status: string) { if (status === 'cancelled') throw AppError.conflict('Dossier annulé'); }

export async function addFee(companyId: Id, userId: Id, id: string, b: FeeBody, idem?: Idem) {
  const r = await once(companyId, `import-fee:${id}`, idem, async (session) => {
    const f = await dossier(companyId, id, session); assertFeesOpen(f.status);
    const data = await buildFee(companyId, f.toObject() as unknown as Dossier, b, session);
    const original = data.correctsId ? (f.charges as unknown as Charge[]).find((x) => String(x._id) === String(data.correctsId))! : undefined;
    if (original) {
      const corrected = (f.charges as unknown as Charge[]).filter((x) => String(x.correctsId) === String(original._id)).reduce((s, x) => s + (x.amountBaseMinor ?? 0), 0);
      if ((original.amountBaseMinor ?? 0) + corrected + data.amountBaseMinor < 0) throw new AppError(409, 'La correction dépasse le montant restant du frais', 'CORRECTION_TOO_HIGH');
    }
    const wanted = original ? sourceOf(original) : b.source ?? null;
    const source = wanted ? await reserve(companyId, wanted, data.amountBaseMinor, session) : undefined;
    f.charges.push({ ...data, source, createdBy: userId } as never); touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
    return (f.charges.at(-1) as unknown as Charge)._id;
  });
  return { feeId: r.id.toString(), replayed: r.replayed };
}
function editableFee(f: { charges: unknown }, feeId: string) {
  const c = (f.charges as Charge[]).find((x) => String(x._id) === feeId); if (!c) throw AppError.notFound('Frais introuvable');
  if (c.source?.kind === 'customs_calc') throw new AppError(409, 'Frais issu du calcul de dédouanement : modifiez-le dans l’onglet « Calcul de dédouanement »', 'CUSTOMS_FEE');
  if (c.version) throw new AppError(409, 'Frais figé par la finalisation : saisissez une correction ou un complément, puis régularisez', 'FEE_LOCKED');
  return c;
}
export async function updateFee(companyId: Id, id: string, feeId: string, b: FeeBody) {
  return withTransaction(async (session) => {
    const f = await dossier(companyId, id, session); assertFeesOpen(f.status); const c = editableFee(f, feeId);
    const old = sourceOf(c); if (old) await reserve(companyId, old, -(c.amountBaseMinor ?? 0), session);
    const data = await buildFee(companyId, f.toObject() as unknown as Dossier, { ...b, correctsId: c.correctsId ? String(c.correctsId) : undefined }, session);
    const wanted = c.correctsId ? old : b.source ?? null;
    const source = wanted ? await reserve(companyId, wanted, data.amountBaseMinor, session) : undefined;
    (c as unknown as { set: (v: object) => void }).set({ ...data, source }); touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
  });
}
export async function removeFee(companyId: Id, id: string, feeId: string) {
  return withTransaction(async (session) => {
    const f = await dossier(companyId, id, session); assertFeesOpen(f.status); const c = editableFee(f, feeId);
    const old = sourceOf(c); if (old) await reserve(companyId, old, -(c.amountBaseMinor ?? 0), session);
    f.set('charges', (f.charges as unknown as Charge[]).filter((x) => String(x._id) !== feeId)); touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
  });
}

export async function setShipment(companyId: Id, id: string, b: z.infer<typeof shipmentBody>) {
  return withTransaction(async (session) => {
    const f = await dossier(companyId, id, session); if (CLOSED.includes(f.status)) throw AppError.conflict('Dossier finalisé ou annulé : données figées');
    f.set('shipment', b.items.map((i) => ({ productId: i.productId, unitNetWeightKg: i.unitNetWeightKg ?? undefined, unitGrossWeightKg: i.unitGrossWeightKg ?? undefined, unitVolumeM3: i.unitVolumeM3 ?? undefined })));
    touch(f); await f.save({ session }); await storeTotals(companyId, f._id, session);
  });
}

// ---------- Finalisation et régularisation ----------
type SnapshotLine = Omit<CostLine, 'serialCosts'> & Partial<ReceivedItem> & { appliedMinor: number; varianceMinor: number; deltaMinor: number; serialCosts: (CostLine['serialCosts'][number] & { deltaMinor?: number; appliedMinor?: number; varianceMinor?: number; inStock?: boolean })[] };

async function settle(companyId: Id, userId: Id, id: string, mode: 'final' | 'adjustment', b: z.infer<typeof finalizeBody>, session: ClientSession) {
  const f = await dossier(companyId, id, session);
  if (f.status === 'cancelled') throw AppError.conflict('Dossier annulé');
  if (mode === 'final' && f.status === 'finalized') throw new AppError(409, 'Dossier déjà finalisé', 'ALREADY_FINALIZED');
  if (mode === 'adjustment' && f.status !== 'finalized') throw new AppError(409, 'Finalisez d’abord le dossier', 'NOT_FINALIZED');
  const state = await dossierState(companyId, f.toObject() as unknown as Dossier, session);
  const blockers = mode === 'final' ? state.blockers : state.blockers.filter((x) => x.code !== 'DRAFT_RECEIPT');
  if (blockers.length) throw new AppError(422, `Finalisation impossible : ${blockers[0]!.message}`, 'FINALIZATION_BLOCKED', { blockers });
  const previous = await latestFinalization(companyId, f._id, session);
  const pendingFees = (f.charges as unknown as Charge[]).filter((c) => !c.version);
  // Régularisation : seules les anomalies des frais nouveaux sont à accepter
  const warnings = mode === 'final' ? state.warnings : state.warnings.filter((w) => pendingFees.some((c) => w.code.endsWith(String(c._id))));
  const missing = warnings.filter((w) => !b.acknowledge.includes(w.code));
  if (missing.length) throw new AppError(422, 'Confirmez les anomalies signalées avant de finaliser', 'WARNINGS_NOT_ACKNOWLEDGED', { warnings: missing });

  const before = new Map(((previous?.lines ?? []) as SnapshotLine[]).map((l) => [l.key, l]));
  const lines: SnapshotLine[] = state.result.lines.map((l) => {
    const prev = before.get(l.key);
    return { ...l, appliedMinor: 0, varianceMinor: 0, deltaMinor: l.feesMinor - (prev?.feesMinor ?? 0), serialCosts: l.serialCosts.map((s) => ({ ...s, deltaMinor: s.feesMinor - (prev?.serialCosts.find((x) => x.serial === s.serial)?.feesMinor ?? 0) })) };
  });
  if (mode === 'adjustment' && !pendingFees.length && lines.every((l) => !l.deltaMinor && l.serialCosts.every((s) => !s.deltaMinor))) throw new AppError(409, 'Aucun frais nouveau à régulariser', 'NOTHING_TO_ADJUST');
  const version = (f.currentVersion ?? 0) + 1;
  const source = { type: 'importFile', id: f._id, number: f.number };
  const note = `${mode === 'final' ? 'Coût de revient' : 'Régularisation du coût'} — dossier ${f.number} (v${version})`;
  const received = lines as unknown as (SnapshotLine & ReceivedItem)[];

  // Machines : la part suit chaque unité (en stock dans son magasin actuel, ou sortie → écart)
  const bySerial = received.filter((l) => l.serialCosts.length);
  for (const productId of [...new Set(bySerial.map((l) => l.productId))]) {
    const mine = bySerial.filter((l) => l.productId === productId);
    const rows = await ProductSerial.find({ companyId, productId, serialNumber: { $in: mine.flatMap((l) => l.serials) } }).session(session).lean();
    const units = mine.flatMap((l) => l.serialCosts.map((s) => { const row = rows.find((x) => x.serialNumber === s.serial); const inStock = row?.status === 'available' && !!row.warehouseId; return { line: l, s, warehouseId: inStock ? row!.warehouseId! : null }; }));
    const r = await adjustUnits({ companyId, session, userId, productId: productId as unknown as Id, units: units.map((u) => ({ warehouseId: u.warehouseId, deltaMinor: u.s.deltaMinor ?? 0 })), eventKey: `import:${f._id}:v${version}:${productId}`, source, note });
    units.forEach((u, i) => { const x = r[i]!; Object.assign(u.s, { appliedMinor: x.appliedMinor, varianceMinor: x.varianceMinor, inStock: !!u.warehouseId }); u.line.appliedMinor += x.appliedMinor; u.line.varianceMinor += x.varianceMinor; });
  }
  // Articles sans série : par article, part encore en stock selon la quantité disponible (magasin de réception d'abord)
  const plain = received.filter((l) => !l.serialCosts.length);
  for (const productId of [...new Set(plain.map((l) => l.productId))]) {
    const mine = plain.filter((l) => l.productId === productId); const delta = mine.reduce((s, l) => s + l.deltaMinor, 0); if (!delta) continue;
    const r = await adjustValue({ companyId, session, userId, productId: productId as unknown as Id, warehouseId: mine[0]!.warehouseId as unknown as Id, quantity: mine.reduce((s, l) => s + l.quantity, 0), deltaMinor: delta, eventKey: `import:${f._id}:v${version}:${productId}`, source, note, costReason: 'import_costing' });
    // Ventilation de l'écart entre les lignes de l'article, au plus fort reste
    const applied = split(r.appliedMinor, mine.map((l) => Math.abs(l.deltaMinor))); mine.forEach((l, i) => { l.appliedMinor = applied[i]!; l.varianceMinor = l.deltaMinor - applied[i]!; });
  }

  const appliedMinor = lines.reduce((s, l) => s + l.appliedMinor, 0); const varianceMinor = lines.reduce((s, l) => s + l.varianceMinor, 0);
  const [snapshot] = await ImportFinalization.create([{ companyId, importFileId: f._id, version, kind: mode, userId, userName: await userName(userId, session), note: b.note, acknowledged: warnings,
    lines, fees: (f.charges as unknown as Charge[]).map((c) => ({ id: String(c._id), category: c.type, label: c.label ?? null, amountMinor: c.amountMinor, currency: c.currency, exchangeRate: c.exchangeRate, amountBaseMinor: c.amountBaseMinor, method: c.allocation, treatment: c.treatment ?? 'capitalized',
      source: c.source?.kind ? { kind: c.source.kind, number: c.source.number, label: c.source.label } : null, manual: c.manual ?? [], manualLines: c.manualLines ?? [], direct: c.direct ?? null, new: !c.version })),
    totals: state.result.totals, customs: f.toObject().customsCalc?.confirmed ?? undefined, appliedMinor, varianceMinor }] as never[], { session });
  for (const c of f.charges as unknown as Charge[]) if (!c.version) c.version = version;
  f.currentVersion = version; if (mode === 'final') { f.status = 'finalized'; f.finalizedAt = new Date(); }
  touch(f); await f.save({ session });
  // Les réceptions sont marquées dans la même transaction : un rapprochement simultané entre en conflit
  const receiptIds = [...new Set(received.map((l) => l.receiptId))];
  await GoodsReceipt.collection.updateMany({ companyId, importDossierId: f._id }, { $set: { costingVersion: version } }, { session });
  await storeTotals(companyId, f._id, session);
  await syncMachines(companyId, receiptIds, session, { reason: mode === 'final' ? 'import_final' : 'import_adjustment', userId, source });
  return snapshot!._id as Id;
}
export async function finalize(companyId: Id, userId: Id, id: string, mode: 'final' | 'adjustment', b: z.infer<typeof finalizeBody>, idem?: Idem) {
  const f = await dossier(companyId, id);
  const items = await GoodsReceipt.find({ companyId, importDossierId: f._id, status: 'validated' }).select('warehouseId lines.productId').lean();
  await ensureLevels(companyId, items.flatMap((r) => r.lines.map((l) => ({ productId: l.productId!, warehouseId: r.warehouseId! }))));
  let result: { id: Id; replayed: boolean };
  try { result = await once(companyId, `import-${mode}:${id}`, idem, (session) => settle(companyId, userId, id, mode, b, session)); }
  catch (e) { if ((e as { code?: number }).code === 11000) throw new AppError(409, 'Dossier déjà finalisé par une autre demande', 'ALREADY_FINALIZED'); throw e; }
  const s = (await ImportFinalization.findById(result.id).lean())!;
  return { version: s.version, kind: s.kind, appliedMinor: s.appliedMinor, varianceMinor: s.varianceMinor, totals: s.totals, replayed: result.replayed };
}

// ---------- Vue d'ensemble ----------
export const feeDto = (c: Charge) => ({ id: String(c._id), type: c.type, typeLabel: FEE_LABELS[c.type as FeeCategory] ?? c.type, label: c.label ?? null, amountMinor: c.amountMinor, currency: c.currency, exchangeRate: c.exchangeRate, amountBaseMinor: c.amountBaseMinor ?? 0, date: c.date ?? null,
  allocation: c.allocation, allocationLabel: METHOD_LABELS[c.allocation as keyof typeof METHOD_LABELS] ?? c.allocation, treatment: c.treatment ?? 'capitalized', treatmentLabel: TREATMENT_LABELS[(c.treatment ?? 'capitalized') as keyof typeof TREATMENT_LABELS],
  direct: c.direct ? { productId: sid(c.direct.productId), serial: c.direct.serial ?? null } : null, manual: (c.manual ?? []).map((m) => ({ productId: String(m.productId), amountMinor: m.amountMinor ?? 0 })),
  source: c.source?.kind ? { kind: c.source.kind, invoiceId: sid(c.source.invoiceId), lineId: sid(c.source.lineId), part: c.source.part ?? null, expenseId: sid(c.source.expenseId), number: c.source.number ?? null, label: c.source.label ?? null } : null,
  justification: c.justification ?? null, correctsId: sid(c.correctsId), version: c.version ?? null, locked: !!c.version });

export async function overview(companyId: Id, id: string, perms: ReadonlySet<string>) {
  const f = await dossier(companyId, id); const lean = f.toObject() as unknown as Dossier;
  const [state, finals] = await Promise.all([dossierState(companyId, lean), ImportFinalization.find({ companyId, importFileId: f._id }).sort({ version: -1 }).lean()]);
  const view = perms.has('purchases:view');
  const [orders, invoices, receipts] = view ? await Promise.all([PurchaseOrder, PurchaseInvoice, GoodsReceipt].map((m) => (m as typeof PurchaseOrder).find({ companyId, importDossierId: f._id }).sort({ createdAt: 1 }).lean())) : [[], [], []];
  const rows = (t: LinkType, d: unknown) => (d as Record<string, unknown>[]).map((x) => docRow(t, x));
  // Paiements : rattachés au dossier, ou affectés à l'une de ses factures
  const invoiceIds = (invoices as unknown as { _id: Id }[]).map((i) => i._id);
  const payments = perms.has('treasury:view') ? await SupplierPayment.find({ companyId, $or: [{ importDossierId: f._id }, { allocations: { $elemMatch: { purchaseInvoiceId: { $in: invoiceIds }, status: { $ne: 'cancelled' } } } }, { 'applications.purchaseInvoiceId': { $in: invoiceIds } }] }).sort({ paidAt: 1 }).lean() : [];
  const mine = new Set(invoiceIds.map(String));
  const paymentRows = payments.map((p) => ({ ...docRow('payment', p as never), attached: String(p.importDossierId ?? '') === String(f._id), method: p.method, advance: !liveAllocations(p.allocations).length, availableMinor: p.status === 'active' && String(p.importDossierId ?? '') === String(f._id) ? Math.max(0, (p.foreignAmountMinor ?? p.amountMinor) - liveAllocations(p.allocations).reduce((s, a) => s + a.amountMinor, 0) - p.applications.filter((a) => a.status === 'active').reduce((s, a) => s + a.amountMinor, 0)) : 0,
    onDossierMinor: [...liveAllocations(p.allocations), ...p.applications.filter((a) => a.status === 'active')].filter((a) => mine.has(String(a.purchaseInvoiceId))).reduce((s, a) => s + a.amountMinor, 0),
    bankFeesMinor: p.bankFeesMinor ?? 0, fxMinor: [...liveAllocations(p.allocations), ...p.applications.filter((a) => a.status === 'active')].filter((a) => mine.has(String(a.purchaseInvoiceId))).reduce((s, a) => s + ((a as { fxMinor?: number }).fxMinor ?? 0), 0), debitedMinor: p.amountMinor }));
  const validated = (invoices as unknown as { status: string; currency?: string; totals: { totalTtcMinor: number }; paidMinor?: number; base?: { totalTtcMinor?: number; totalHtMinor?: number } }[]).filter((i) => i.status === 'validated');
  const byCurrency = [...new Set(validated.map((i) => i.currency ?? f.currency))].map((currency) => { const l = validated.filter((i) => (i.currency ?? f.currency) === currency); const total = l.reduce((s, i) => s + i.totals.totalTtcMinor, 0); const paid = l.reduce((s, i) => s + (i.paidMinor ?? 0), 0); return { currency, invoicedMinor: total, paidMinor: paid, dueMinor: total - paid }; });
  const pending = (f.charges as unknown as Charge[]).filter((c) => !c.version).length;
  const last = finals[0];
  // CMP actuel de chaque article, présenté à côté du coût du dossier (ce sont deux grandeurs distinctes)
  const cmp = new Map((await Product.find({ companyId, _id: { $in: state.result.lines.map((l) => l.productId) } }).select('costPriceMinor').lean()).map((p) => [String(p._id), p.costPriceMinor ?? null]));
  const taxes = taxView(state.result.lines, (f.charges as unknown as Charge[]).map((c) => ({ id: String(c._id), category: c.type, sourceKind: c.source?.kind ?? null, fee: feeOf(c) })));
  const lines = state.result.lines.map((l, k) => {
    const snap = (last?.lines as SnapshotLine[] | undefined)?.find((x) => x.key === l.key);
    return { ...l, ...taxes[k]!, receiptId: (l as unknown as ReceivedItem).receiptId ?? null, receiptNumber: (l as unknown as ReceivedItem).receiptNumber ?? null, originCurrency: (l as unknown as ReceivedItem).originCurrency ?? f.currency,
      originUnitPriceMinor: (l as unknown as ReceivedItem).originUnitPriceMinor ?? f.lines.find((x) => String((x as unknown as { _id: Id })._id) === l.key)?.unitPriceMinor ?? null, finalizedTotalMinor: snap?.totalMinor ?? null, cmpMinor: perms.has('costCalculation:view') ? cmp.get(l.productId) ?? null : null };
  });
  return {
    id: String(f._id), number: f.number, status: f.status, basis: state.basis, version: f.currentVersion ?? 0, finalizedAt: f.finalizedAt ?? null, pendingFees: f.status === 'finalized' ? pending : 0,
    summary: { supplier: f.supplier?.name ?? '', supplierId: String(f.supplierId), currency: f.currency, byCurrency,
      /** Valeur comptable d'acquisition des marchandises reçues (ou estimation), distincte des montants réglés. */
      purchaseMinor: state.result.totals.purchaseMinor, feesMinor: state.result.totals.feesMinor, dutiesMinor: state.result.totals.dutiesMinor, totalMinor: state.result.totals.totalMinor, recoverableMinor: state.result.totals.recoverableMinor, excludedMinor: state.result.totals.excludedMinor,
      expectedQty: Math.round(state.quantities.reduce((s, q) => s + q.expected, 0) * 1000) / 1000, receivedQty: Math.round(state.quantities.reduce((s, q) => s + q.received, 0) * 1000) / 1000,
      paid: perms.has('treasury:view') ? { debitedMinor: paymentRows.filter((p) => p.status === 'active').reduce((s, p) => s + (p.advance && p.attached ? p.debitedMinor : p.onDossierMinor && p.amountMinor ? Math.round(p.debitedMinor * Math.min(1, p.onDossierMinor / p.amountMinor)) : 0), 0),
        fxMinor: paymentRows.filter((p) => p.status === 'active').reduce((s, p) => s + p.fxMinor, 0), bankFeesMinor: paymentRows.filter((p) => p.status === 'active').reduce((s, p) => s + p.bankFeesMinor, 0), advancesAvailableMinor: paymentRows.reduce((s, p) => s + p.availableMinor, 0) } : null,
      appliedMinor: finals.reduce((s, x) => s + (x.appliedMinor ?? 0), 0), varianceMinor: finals.reduce((s, x) => s + (x.varianceMinor ?? 0), 0) },
    dutiesOutsideCustoms: dutiesOutsideCustoms(lean),
    /** Totaux du pied de tableau, par colonne. */
    columns: lines.reduce((t, l) => ({ purchaseMinor: t.purchaseMinor + l.purchaseMinor, directMinor: t.directMinor + l.directShownMinor, sharedMinor: t.sharedMinor + l.sharedShownMinor, dutiesTotalMinor: t.dutiesTotalMinor + l.dutiesTotalMinor, dutiesRecoverableMinor: t.dutiesRecoverableMinor + l.dutiesRecoverableMinor, dutiesIncorporatedMinor: t.dutiesIncorporatedMinor + l.dutiesIncorporatedMinor, totalMinor: t.totalMinor + l.totalMinor }),
      { purchaseMinor: 0, directMinor: 0, sharedMinor: 0, dutiesTotalMinor: 0, dutiesRecoverableMinor: 0, dutiesIncorporatedMinor: 0, totalMinor: 0 }),
    quantities: state.quantities, shipment: await shipmentRows(companyId, lean, state.quantities), lines, fees: (f.charges as unknown as Charge[]).map(feeDto), issues: state.result.issues, blockers: f.status === 'finalized' ? [] : state.blockers, warnings: f.status === 'finalized' ? state.warnings.filter((w) => (f.charges as unknown as Charge[]).some((c) => !c.version && w.code.endsWith(String(c._id)))) : state.warnings,
    documents: view ? { orders: rows('order', orders), invoices: rows('invoice', invoices), receipts: rows('receipt', receipts) } : null, payments: perms.has('treasury:view') ? paymentRows : null,
    finalizations: finals.map((x) => ({ version: x.version, kind: x.kind, at: (x as unknown as { createdAt: Date }).createdAt, userName: x.userName ?? '', totals: x.totals, appliedMinor: x.appliedMinor ?? 0, varianceMinor: x.varianceMinor ?? 0, acknowledged: x.acknowledged, note: x.note ?? null })),
  };
}
export async function finalization(companyId: Id, id: string, version: number) {
  await dossier(companyId, id); const s = await ImportFinalization.findOne({ companyId, importFileId: id, version }).lean(); if (!s) throw AppError.notFound('Version introuvable');
  return { version: s.version, kind: s.kind, at: (s as unknown as { createdAt: Date }).createdAt, userName: s.userName, note: s.note ?? null, acknowledged: s.acknowledged, lines: s.lines, fees: s.fees, totals: s.totals, appliedMinor: s.appliedMinor, varianceMinor: s.varianceMinor };
}
/** Une dépense incorporée à un coût de revient ne s'annule pas tant que le frais y figure. */
export async function assertExpenseFree(companyId: Id, expenseId: Id | string, session?: ClientSession) {
  const e = await Expense.findOne({ _id: expenseId, companyId }).session(session ?? null).lean() as { importedMinor?: number; number?: string } | null;
  if (e?.importedMinor) throw new AppError(409, `Dépense incorporée au coût du dossier ${(await dossiersUsing(companyId, { expenseId })).map((d) => d.number).join(', ')} : retirez-la d’abord`, 'EXPENSE_IN_DOSSIER');
}
