import { z } from 'zod';
import { assertExpenseFree } from '../imports/dossier.service.js';
import { Types, type QueryFilter } from 'mongoose';
import { AccountingSettings, Expense, ExpenseCategory, TreasuryAccount, type ExpenseCategoryDoc, type ExpenseDoc } from '../../models/finance.model.js';
import { PAYMENT_METHODS } from '../../models/sales.model.js';
import { AppError } from '../../utils/errors.js';
import { buildSort, escapeRegex, objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { emitDomainEvent } from '../../services/domain-events.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { ensureFinanceCounters } from '../../services/accounting.service.js';
import { startOfDay } from '../../services/fiscal.service.js';
import { rangeFilter } from '../sales/document.http.js';
import { removeFile, storeFile } from './file-storage.js';
import { once, type Idem } from '../../services/idempotency.js';

type Id = Types.ObjectId; type Lean = ExpenseDoc & { _id: Id; createdAt?: Date };

// ---------- Catégories ----------
const cleanName = (v: string) => v.replace(/\s+/g, ' ').trim();
export const categoryBody = z.object({ name: z.string().max(200).transform(cleanName).pipe(z.string().min(2, 'Nom requis (2 caractères minimum)').max(80)), accountCode: z.string().trim().max(30).optional(), isActive: z.boolean().optional() }).strict();
const keyOf = (name: string) => cleanName(name).normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase('fr');
type CatLean = ExpenseCategoryDoc & { _id: Id };
const catDto = (c: CatLean, used = 0) => ({ id: c._id.toString(), name: c.name, accountCode: c.accountCode ?? null, isActive: c.isActive !== false && !c.archivedAt, archived: !!c.archivedAt, usedCount: used,
  history: (c.history ?? []).map((h) => ({ action: h.action, detail: h.detail ?? null, userName: h.userName ?? null, at: h.at })) });
export async function listCategories(companyId: Id, activeOnly = false) {
  const [found, used] = await Promise.all([ExpenseCategory.find({ companyId, ...(activeOnly && { isActive: true }) }).sort({ name: 1 }).lean(),
    Expense.aggregate<{ _id: Id; n: number }>([{ $match: { companyId } }, { $group: { _id: '$categoryId', n: { $sum: 1 } } }])]);
  const counts = new Map(used.map((u) => [String(u._id), u.n]));
  return found.map((c) => catDto(c as CatLean, counts.get(String(c._id)) ?? 0));
}
export interface Who { userId: Id; name?: string | undefined }
const event = (who: Who, action: string, detail?: string) => ({ action, detail, userId: who.userId, userName: who.name, at: new Date() });
const DUPLICATE = 'Cette catégorie existe déjà';
async function assertFreeName(companyId: Id, name: string, except?: string) {
  const key = keyOf(name);
  const all = await ExpenseCategory.find({ companyId }).select('name archivedAt').lean();
  const same = all.find((c) => String(c._id) !== except && keyOf(c.name) === key);
  if (same) throw AppError.conflict(same.archivedAt ? `${DUPLICATE} (archivée : réactivez-la)` : DUPLICATE);
  return key;
}
const duplicate = (e: unknown) => ((e as { code?: number }).code === 11000 ? AppError.conflict(DUPLICATE) : e);
export async function createCategory(companyId: Id, who: Who, b: z.infer<typeof categoryBody>) {
  const nameKey = await assertFreeName(companyId, b.name);
  try { return catDto((await ExpenseCategory.create({ ...b, nameKey, companyId, history: [event(who, 'created', b.name)] })).toObject() as CatLean); } catch (e) { throw duplicate(e); }
}
async function ownCategory(companyId: Id, id: string) { const c = await ExpenseCategory.findOne({ _id: id, companyId }); if (!c) throw AppError.notFound('Catégorie introuvable'); return c; }
export async function updateCategory(companyId: Id, who: Who, id: string, b: z.infer<typeof categoryBody>) {
  const c = await ownCategory(companyId, id);
  if (b.name !== c.name) { c.nameKey = await assertFreeName(companyId, b.name, id); c.history.push(event(who, 'renamed', `${c.name} → ${b.name}`) as never); c.name = b.name; }
  if (b.accountCode !== undefined && b.accountCode !== (c.accountCode ?? '')) { c.history.push(event(who, 'account', b.accountCode) as never); c.accountCode = b.accountCode; }
  if (b.isActive !== undefined && (b.isActive !== (c.isActive !== false) || (b.isActive && c.archivedAt))) { c.history.push(event(who, b.isActive ? 'activated' : 'deactivated') as never); c.isActive = b.isActive; if (b.isActive) c.archivedAt = undefined; }
  try { await c.save(); } catch (e) { throw duplicate(e); }
  return catDto(c.toObject() as CatLean, await Expense.countDocuments({ companyId, categoryId: id }));
}
/** Archivage : la catégorie n'est plus proposée à la saisie ; les dépenses passées la gardent. */
export async function archiveCategory(companyId: Id, who: Who, id: string) {
  const c = await ownCategory(companyId, id); if (c.archivedAt) throw AppError.conflict('Catégorie déjà archivée');
  c.archivedAt = new Date(); c.isActive = false; c.history.push(event(who, 'archived') as never); await c.save();
  return catDto(c.toObject() as CatLean, await Expense.countDocuments({ companyId, categoryId: id }));
}
export async function removeCategory(companyId: Id, id: string) {
  if (await Expense.exists({ companyId, categoryId: id })) throw AppError.conflict('Catégorie utilisée par des dépenses : archivez-la plutôt');
  const r = await ExpenseCategory.deleteOne({ _id: id, companyId }); if (!r.deletedCount) throw AppError.notFound('Catégorie introuvable');
}

// ---------- Dépenses ----------
export const expenseBody = z.object({ categoryId: objectId, amountMinor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), date: z.coerce.date(), beneficiary: z.string().trim().min(2).max(150), method: z.enum(PAYMENT_METHODS),
  reference: z.string().trim().max(100).optional(), description: z.string().trim().max(1000).optional(), treasuryAccountId: objectId.optional() }).strict();
type Body = z.infer<typeof expenseBody>;
/** Dépense directe : bénéficiaire facultatif, compte obligatoire ; saisie et payée en une fois. */
export const directBody = expenseBody.extend({ beneficiary: z.string().trim().min(2).max(150).optional(), treasuryAccountId: objectId }).strict();
export const toDto = (e: Lean) => ({ id: e._id.toString(), number: e.number, categoryId: e.categoryId.toString(), categoryName: e.categoryName ?? null, amountMinor: e.amountMinor, importedMinor: e.importedMinor ?? 0, date: e.date, beneficiary: e.beneficiary ?? null, direct: !!e.direct, method: e.method, reference: e.reference ?? null, description: e.description ?? null,
  treasuryAccountId: e.treasuryAccountId?.toString() ?? null, status: e.status, editable: e.status === 'draft' || e.status === 'rejected', rejectReason: e.rejectReason ?? null, cancelReason: e.cancelReason ?? null,
  attachments: (e.attachments ?? []).map((a) => ({ id: (a as { _id: Id })._id.toString(), name: a.originalName ?? '', size: a.size ?? 0, uploadedAt: a.uploadedAt })), createdBy: e.createdBy?.toString() ?? null,
  submittedAt: e.submittedAt ?? null, validatedAt: e.validatedAt ?? null, validatedBy: e.validatedBy?.toString() ?? null, createdAt: e.createdAt });

export async function getOwn(companyId: Id, id: string) { const e = await Expense.findOne({ _id: id, companyId }).lean(); if (!e) throw AppError.notFound('Dépense introuvable'); return e as Lean; }
export const get = async (c: Id, id: string) => toDto(await getOwn(c, id));
const checkRefs = async (companyId: Id, b: Omit<Body, 'beneficiary'>) => {
  const cat = await ExpenseCategory.findOne({ _id: b.categoryId, companyId }).lean(); if (!cat) throw AppError.badRequest('Catégorie introuvable'); if (cat.isActive === false) throw AppError.badRequest('Catégorie désactivée');
  if (b.treasuryAccountId && !(await TreasuryAccount.exists({ _id: b.treasuryAccountId, companyId, isActive: true }))) throw AppError.badRequest('Compte de trésorerie introuvable ou inactif');
  if (startOfDay(b.date) > startOfDay(new Date())) throw AppError.badRequest('Date de dépense dans le futur');
  return cat;
};
export async function create(companyId: Id, userId: Id, b: Body) {
  const cat = await checkRefs(companyId, b); await ensureCounter(companyId, 'expense', startOfDay(b.date));
  return withTransaction(async (session) => {
    const number = await nextDocumentNumber(companyId, 'expense', session, startOfDay(b.date));
    const [e] = await Expense.create([{ ...b, companyId, number, date: startOfDay(b.date), categoryName: cat.name, categoryAccountCode: cat.accountCode, createdBy: userId }] as never[], { session });
    return toDto(e!.toObject() as Lean);
  });
}
/**
 * Dépense directe : création, paiement (mouvement de trésorerie) et écriture dans UNE transaction ; aucune dette ni règlement fournisseur.
 * Réservée à qui peut à la fois saisir et valider ; le circuit brouillon → validation garde sa séparation des tâches.
 */
export async function createDirect(companyId: Id, userId: Id, b: z.infer<typeof directBody>, idem?: Idem) {
  const cat = await checkRefs(companyId, b); const date = startOfDay(b.date);
  await ensureCounter(companyId, 'expense', date); await ensureFinanceCounters(companyId);
  const r = await once(companyId, 'direct-expense', idem, async (session) => {
    const number = await nextDocumentNumber(companyId, 'expense', session, date);
    const [e] = await Expense.create([{ ...b, companyId, number, date, categoryName: cat.name, categoryAccountCode: cat.accountCode, direct: true, status: 'validated', createdBy: userId, validatedAt: new Date(), validatedBy: userId }] as never[], { session });
    await emitDomainEvent('expense.validated', { companyId, documentId: e!._id as Id, session, userId, documentNumber: number });
    return e!._id as Id;
  });
  return { ...(await get(companyId, r.id.toString())), replayed: r.replayed };
}
/** Une dépense validée (ou annulée) n'est JAMAIS modifiable directement : correction = annulation (mouvement inverse) puis nouvelle saisie. */
export async function update(companyId: Id, id: string, b: Body) {
  const cat = await checkRefs(companyId, b);
  const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: { $in: ['draft', 'rejected'] } }, { $set: { ...b, date: startOfDay(b.date), categoryName: cat.name, categoryAccountCode: cat.accountCode ?? null, status: 'draft', rejectReason: null } }, { returnDocument: 'after' }).lean();
  if (!e) { await getOwn(companyId, id); throw AppError.conflict('Dépense non modifiable : seules les dépenses en brouillon ou rejetées le sont'); }
  return toDto(e as Lean);
}
export async function remove(companyId: Id, id: string) {
  const e = await Expense.findOneAndDelete({ _id: id, companyId, status: 'draft' }).lean(); if (!e) { await getOwn(companyId, id); throw AppError.conflict('Seul un brouillon peut être supprimé'); }
  for (const a of e.attachments) if (a.storedName) await removeFile(companyId, 'expenses', a.storedName); return e as Lean;
}
export async function submit(companyId: Id, userId: Id, id: string) {
  const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: 'draft' }, { status: 'submitted', submittedAt: new Date(), submittedBy: userId }, { returnDocument: 'after' }).lean();
  if (!e) { await getOwn(companyId, id); throw AppError.conflict('Seul un brouillon peut être soumis'); } return toDto(e as Lean);
}
export async function reject(companyId: Id, userId: Id, id: string, reason: string) {
  const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: 'submitted' }, { status: 'rejected', rejectedAt: new Date(), rejectedBy: userId, rejectReason: reason }, { returnDocument: 'after' }).lean();
  if (!e) { await getOwn(companyId, id); throw AppError.conflict('Seule une dépense soumise peut être rejetée'); } return toDto(e as Lean);
}
/** Validation : séparation des tâches (le créateur ne valide pas sa propre dépense, sauf option société), compte de trésorerie obligatoire, mouvement de trésorerie + écriture dans la même transaction. */
export async function validate(companyId: Id, userId: Id, id: string) {
  await ensureFinanceCounters(companyId);
  return withTransaction(async (session) => {
    const cur = await Expense.findOne({ _id: id, companyId }).session(session).lean(); if (!cur) throw AppError.notFound('Dépense introuvable');
    if (cur.status !== 'submitted') throw AppError.conflict('Seule une dépense soumise peut être validée');
    const st = await AccountingSettings.findOne({ companyId }).session(session).lean();
    if (!st?.allowExpenseSelfValidation && String(cur.createdBy) === String(userId)) throw AppError.forbidden('Séparation des tâches : vous ne pouvez pas valider une dépense que vous avez saisie');
    if (!cur.treasuryAccountId) throw AppError.badRequest('Compte de trésorerie (caisse ou banque) requis pour valider la dépense');
    const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: 'submitted' }, { status: 'validated', validatedAt: new Date(), validatedBy: userId }, { returnDocument: 'after', session }).lean();
    if (!e) throw AppError.conflict('La dépense a changé entre-temps');
    await emitDomainEvent('expense.validated', { companyId, documentId: e._id, session, userId, documentNumber: e.number });
    return toDto(e as Lean);
  });
}
/** Assigne / change le compte de trésorerie d'une dépense soumise (avant validation). */
export async function cancel(companyId: Id, userId: Id, id: string, reason: string) {
  await ensureFinanceCounters(companyId);
  return withTransaction(async (session) => {
    const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: 'validated' }, { status: 'cancelled', cancelledAt: new Date(), cancelledBy: userId, cancelReason: reason }, { returnDocument: 'after', session }).lean();
    if (!e) { await getOwn(companyId, id); throw AppError.conflict('Seule une dépense validée peut être annulée'); }
    await assertExpenseFree(companyId, e._id, session); // incorporée à un coût de revient : à retirer du dossier d'abord
    await emitDomainEvent('expense.cancelled', { companyId, documentId: e._id, session, userId, documentNumber: e.number }); // 409 si le mouvement est rapproché
    return toDto(e as Lean);
  });
}
/** Justificatifs : tant que la dépense n’est pas validée ; une dépense directe, validée à la saisie, peut encore en recevoir. */
const OPEN_STATUSES = ['draft', 'rejected', 'submitted'];
export async function addAttachment(companyId: Id, id: string, file: { originalname: string; buffer: Buffer; size: number }) {
  const cur = await getOwn(companyId, id); if (!OPEN_STATUSES.includes(cur.status) && !(cur.direct && cur.status === 'validated')) throw AppError.conflict('Justificatifs non modifiables après validation');
  if (cur.attachments.length >= 10) throw AppError.conflict('10 justificatifs maximum');
  const f = await storeFile(companyId, 'expenses', file);
  const e = await Expense.findOneAndUpdate({ _id: id, companyId, $or: [{ status: { $in: OPEN_STATUSES } }, { direct: true, status: 'validated' }] } as never, { $push: { attachments: { originalName: f.originalName, storedName: f.storedName, ext: f.ext, size: f.size, uploadedAt: new Date() } } }, { returnDocument: 'after' }).lean();
  if (!e) { await removeFile(companyId, 'expenses', f.storedName); throw AppError.conflict('La dépense a changé entre-temps'); } return toDto(e as Lean);
}
export async function removeAttachment(companyId: Id, id: string, attId: string) {
  const cur = await getOwn(companyId, id); if (!['draft', 'rejected', 'submitted'].includes(cur.status)) throw AppError.conflict('Justificatifs non modifiables après validation');
  const a = cur.attachments.find((x) => String((x as { _id: Id })._id) === attId); if (!a) throw AppError.notFound('Justificatif introuvable');
  const e = await Expense.findOneAndUpdate({ _id: id, companyId, status: { $in: ['draft', 'rejected', 'submitted'] } }, { $pull: { attachments: { _id: attId } } }, { returnDocument: 'after' }).lean();
  if (a.storedName) await removeFile(companyId, 'expenses', a.storedName); return toDto(e as Lean);
}
export async function attachmentFile(companyId: Id, id: string, attId: string) {
  const { filePath } = await import('./file-storage.js'); const cur = await getOwn(companyId, id); const a = cur.attachments.find((x) => String((x as { _id: Id })._id) === attId); if (!a?.storedName) throw AppError.notFound('Justificatif introuvable');
  return { path: filePath(companyId, 'expenses', a.storedName), name: a.originalName ?? 'justificatif' };
}

export interface ListFilter { q?: string | undefined; status?: string | undefined; categoryId?: string | undefined; from?: Date | undefined; to?: Date | undefined; direct?: boolean | undefined; method?: string | undefined; accountId?: string | undefined; beneficiary?: string | undefined; page: number; limit: number; sort?: string | undefined }
type Criteria = Omit<ListFilter, 'page' | 'limit' | 'sort'>;
const filterOf = (companyId: Id, f: Criteria) => {
  const filter: Record<string, unknown> = { companyId }; if (f.status) filter.status = f.status; if (f.categoryId) filter.categoryId = new Types.ObjectId(f.categoryId); const r = rangeFilter(f.from, f.to); if (r) filter.date = r;
  if (f.direct !== undefined) filter.direct = f.direct ? true : { $ne: true };
  if (f.method) filter.method = f.method; if (f.accountId) filter.treasuryAccountId = new Types.ObjectId(f.accountId);
  if (f.beneficiary) filter.beneficiary = new RegExp(escapeRegex(f.beneficiary), 'i');
  if (f.q) { const rx = new RegExp(escapeRegex(f.q), 'i'); filter.$or = [{ number: rx }, { beneficiary: rx }, { reference: rx }, { description: rx }, { categoryName: rx }]; } return filter as QueryFilter<ExpenseDoc>;
};
export async function list(companyId: Id, f: ListFilter) {
  const filter = filterOf(companyId, f);
  const [items, total, sums] = await Promise.all([Expense.find(filter).sort(buildSort(f.sort, ['number', 'date', 'amountMinor', 'createdAt'], { date: -1, _id: -1 })).skip((f.page - 1) * f.limit).limit(f.limit).lean(), Expense.countDocuments(filter),
    Expense.aggregate<{ _id: string; count: number; amount: number }>([{ $match: filter as never }, { $group: { _id: '$status', count: { $sum: 1 }, amount: { $sum: '$amountMinor' } } }])]);
  // Total sur tout le résultat filtré : seules les dépenses validées ont été payées
  const paid = sums.find((x) => x._id === 'validated');
  return { items: items.map((e) => toDto(e as Lean)), total, page: f.page, limit: f.limit, totals: { count: paid?.count ?? 0, amountMinor: paid?.amount ?? 0, excludedCount: total - (paid?.count ?? 0) } };
}
export async function listAll(companyId: Id, f: Criteria) { return (await Expense.find(filterOf(companyId, f)).sort({ date: 1, _id: 1 }).limit(20000).lean()).map((e) => toDto(e as Lean)); }
/** Synthèse des dépenses VALIDÉES par catégorie et par mois. */
export async function summary(companyId: Id, f: { from?: Date | undefined; to?: Date | undefined }) {
  const match: Record<string, unknown> = { companyId, status: 'validated' }; const r = rangeFilter(f.from, f.to); if (r) match.date = r;
  const [byCategory, byMonth] = await Promise.all([
    Expense.aggregate<{ _id: string; categoryName: string; totalMinor: number; count: number }>([{ $match: match }, { $group: { _id: '$categoryId', categoryName: { $first: '$categoryName' }, totalMinor: { $sum: '$amountMinor' }, count: { $sum: 1 } } }, { $sort: { totalMinor: -1 } }]),
    Expense.aggregate<{ _id: string; totalMinor: number; count: number }>([{ $match: match }, { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$date' } }, totalMinor: { $sum: '$amountMinor' }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]),
  ]);
  return { totalMinor: byCategory.reduce((s, c) => s + c.totalMinor, 0), count: byCategory.reduce((s, c) => s + c.count, 0), byCategory: byCategory.map((c) => ({ categoryId: String(c._id), categoryName: c.categoryName, totalMinor: c.totalMinor, count: c.count })), byMonth: byMonth.map((m) => ({ month: m._id, totalMinor: m.totalMinor, count: m.count })) };
}
