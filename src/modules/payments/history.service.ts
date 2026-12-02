/**
 * Historique et indicateurs du module Paiement : lecture unifiée des opérations existantes (aucune copie des données).
 * Les totaux portent sur TOUTES les lignes filtrées, jamais sur la page ; les annulations en sont exclues ; les devises ne sont
 * jamais additionnées entre elles (la contre-valeur en devise de base est au taux historique de chaque opération). Un virement ou un
 * ajustement n'est ni un encaissement ni une dépense ; une affectation n'est pas un mouvement d'argent.
 */
import { Types, type Model, type PipelineStage } from 'mongoose';
import { Expense, SupplierPayment, TreasuryAccount, TreasuryAdjustment, TreasuryTransfer } from '../../models/finance.model.js';
import { Invoice, Payment } from '../../models/sales.model.js';
import { PurchaseInvoice } from '../../models/logistics.model.js';
import { Customer } from '../../models/customer.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { AppError } from '../../utils/errors.js';
import { escapeRegex } from '../../utils/pagination.js';
import { currencies, share, toBase } from '../purchases/purchase.money.js';
import { availableOf as supplierAvailable } from '../treasury/supplier-payment.service.js';
import { ALLOCATED_EXPR } from './receipt.lines.js';

type Id = Types.ObjectId; type Perms = ReadonlySet<string>;
export const OPERATION_TYPES = ['supplier_payment', 'customer_receipt', 'direct_expense', 'expense', 'transfer', 'adjustment'] as const;
export type OperationType = (typeof OPERATION_TYPES)[number];
export const TYPE_PERMISSION: Record<OperationType, string> = { supplier_payment: 'treasury:view', customer_receipt: 'invoices:view', direct_expense: 'expenses:view', expense: 'expenses:view', transfer: 'treasury:view', adjustment: 'treasury:view' };
export const TYPE_LABEL: Record<OperationType, string> = { supplier_payment: 'Paiement fournisseur', customer_receipt: 'Encaissement client', direct_expense: 'Dépense directe', expense: 'Dépense validée', transfer: 'Virement entre comptes', adjustment: 'Ajustement de solde' };
export const STATUS_LABEL: Record<string, string> = { active: 'Enregistré', cancelled: 'Annulé', rejected: 'Rejeté' };

export interface OperationFilter { type?: OperationType | undefined; supplierId?: string | undefined; customerId?: string | undefined; accountId?: string | undefined; method?: string | undefined; q?: string | undefined; status?: string | undefined; from?: Date | undefined; to?: Date | undefined }
export interface Operation {
  id: string; type: OperationType; number: string | null; date: Date; partyType: 'supplier' | 'customer' | null; partyId: string | null; partyName: string | null; label: string | null;
  accountId: string | null; accountName: string | null; toAccountId: string | null; toAccountName: string | null; method: string | null; reference: string | null; currency: string; amountMinor: number; baseMinor: number;
  direction: 'in' | 'out' | 'internal'; status: string; pending: boolean; allocatedMinor: number | null; availableMinor: number | null;
}

const sumOf = (input: unknown, cond?: object) => ({ $sum: { $map: { input: cond ? { $filter: { input: { $ifNull: [input, []] }, as: 'a', cond } } : { $ifNull: [input, []] }, as: 'x', in: '$$x.amountMinor' } } });
const pendingCheque = { $and: [{ $eq: ['$status', 'active'] }, { $ne: [{ $ifNull: ['$cheque.number', null] }, null] }, { $ne: ['$cheque.status', 'cashed'] }] };
const none = { $literal: null };

/** Projection commune d'une source ; `dateField` sert au filtre de période (index de chaque collection). */
function sources(companyId: Id, base: string, dates: object | null): { type: OperationType[]; model: Model<any>; pipeline: object[] }[] {
  const match = (dateField: string, extra: object = {}) => ({ $match: { companyId, ...extra, ...(dates && { [dateField]: dates }) } });
  const shape = (o: Record<string, unknown>) => ({ $project: { partyType: none, partyId: none, partyName: none, label: none, toAccountId: none, method: none, reference: none, chequeNumber: none, allocatedMinor: none, availableMinor: none, pending: { $literal: false }, ...o } });
  const supplierAllocated = { $add: [sumOf('$allocations', { $ne: ['$$a.status', 'cancelled'] }), sumOf('$applications', { $ne: ['$$a.status', 'cancelled'] })] };
  const supplierAmount = { $ifNull: ['$foreignAmountMinor', '$amountMinor'] };
  return [
    { type: ['supplier_payment'], model: SupplierPayment, pipeline: [match('paidAt'), shape({ type: { $literal: 'supplier_payment' }, number: '$number', date: '$paidAt', partyType: { $literal: 'supplier' }, partyId: '$supplierId', partyName: '$supplier.name', label: '$note',
      accountId: '$treasuryAccountId', method: '$method', reference: '$reference', chequeNumber: '$cheque.number', currency: { $ifNull: ['$currency', base] }, amountMinor: supplierAmount, baseMinor: '$amountMinor', direction: { $literal: 'out' }, status: '$status', pending: pendingCheque,
      allocatedMinor: { $cond: [{ $eq: ['$status', 'active'] }, supplierAllocated, 0] }, availableMinor: { $cond: [{ $eq: ['$status', 'active'] }, { $subtract: [supplierAmount, supplierAllocated] }, 0] } })] },
    { type: ['customer_receipt'], model: Payment, pipeline: [match('paidAt'), shape({ type: { $literal: 'customer_receipt' }, number: '$number', date: '$paidAt', partyType: { $literal: 'customer' }, partyId: '$customerId', partyName: '$customer.name', label: '$note',
      accountId: '$treasuryAccountId', method: '$method', reference: '$reference', chequeNumber: '$cheque.number', currency: { $literal: base }, amountMinor: '$amountMinor', baseMinor: '$amountMinor', direction: { $literal: 'in' }, status: '$status', pending: pendingCheque,
      allocatedMinor: { $cond: [{ $eq: ['$status', 'active'] }, ALLOCATED_EXPR, 0] }, availableMinor: { $cond: [{ $eq: ['$status', 'active'] }, { $subtract: ['$amountMinor', ALLOCATED_EXPR] }, 0] } })] },
    // Une dépense devient une opération à sa validation (immédiate pour une dépense directe) ; brouillons et soumises n'ont rien payé
    { type: ['direct_expense', 'expense'], model: Expense, pipeline: [match('date', { $or: [{ status: 'validated' }, { status: 'cancelled', validatedAt: { $ne: null } }] }), shape({ type: { $cond: [{ $eq: ['$direct', true] }, 'direct_expense', 'expense'] }, number: '$number', date: '$date', partyName: '$beneficiary', label: '$categoryName',
      accountId: '$treasuryAccountId', method: '$method', reference: '$reference', currency: { $literal: base }, amountMinor: '$amountMinor', baseMinor: '$amountMinor', direction: { $literal: 'out' }, status: { $cond: [{ $eq: ['$status', 'validated'] }, 'active', 'cancelled'] } })] },
    { type: ['transfer'], model: TreasuryTransfer, pipeline: [match('date'), shape({ type: { $literal: 'transfer' }, number: '$number', date: '$date', label: '$note', accountId: '$fromAccountId', toAccountId: '$toAccountId', method: '$method', reference: '$reference', currency: { $literal: base }, amountMinor: '$amountMinor', baseMinor: '$amountMinor', direction: { $literal: 'internal' }, status: '$status' })] },
    { type: ['adjustment'], model: TreasuryAdjustment, pipeline: [match('date'), shape({ type: { $literal: 'adjustment' }, number: '$number', date: '$date', label: '$reason', accountId: '$accountId', reference: '$reference', currency: { $literal: base }, amountMinor: '$amountMinor', baseMinor: '$amountMinor', direction: '$direction', status: '$status' })] },
  ];
}

export const allowedTypes = (perms: Perms) => OPERATION_TYPES.filter((t) => perms.has(TYPE_PERMISSION[t]));
const dayRange = (from?: Date, to?: Date) => (from || to ? { ...(from && { $gte: from }), ...(to && { $lte: new Date(to.getTime() + 86_399_999) }) } : null);

async function pipelineFor(companyId: Id, perms: Perms, f: OperationFilter) {
  const allowed = allowedTypes(perms);
  if (f.type && !allowed.includes(f.type)) throw AppError.forbidden(`Permission requise : ${TYPE_PERMISSION[f.type]}`);
  if (!allowed.length) throw AppError.forbidden('Aucun module financier accessible');
  let types: OperationType[] = f.type ? [f.type] : allowed;
  // Un filtre de tiers ne laisse que les opérations de ce tiers
  if (f.supplierId) types = types.filter((t) => t === 'supplier_payment');
  if (f.customerId) types = types.filter((t) => t === 'customer_receipt');
  const c = await currencies(companyId);
  const picked = sources(companyId, c.base, dayRange(f.from, f.to)).filter((s) => s.type.some((t) => types.includes(t)));
  const and: Record<string, unknown>[] = [{ type: { $in: types } }];
  if (f.supplierId) and.push({ partyId: new Types.ObjectId(f.supplierId) }); if (f.customerId) and.push({ partyId: new Types.ObjectId(f.customerId) });
  if (f.accountId) { const a = new Types.ObjectId(f.accountId); and.push({ $or: [{ accountId: a }, { toAccountId: a }] }); }
  if (f.method) and.push({ method: f.method }); if (f.status) and.push({ status: f.status });
  if (f.q) {
    const rx = new RegExp(escapeRegex(f.q), 'i');
    // Les anciens encaissements ne portent pas le nom du client : recherche aussi par identifiant du tiers
    const [cu, su] = await Promise.all([Customer.find({ companyId, name: rx }).select('_id').limit(500).lean(), Supplier.find({ companyId, name: rx }).select('_id').limit(500).lean()]);
    and.push({ $or: [{ number: rx }, { reference: rx }, { chequeNumber: rx }, { partyName: rx }, { label: rx }, { partyId: { $in: [...cu, ...su].map((x) => x._id) } }] });
  }
  return { types, picked, match: { $and: and }, base: c.base, c };
}
async function run<T>(picked: ReturnType<typeof sources>, tail: PipelineStage[]): Promise<T[]> {
  const [first, ...rest] = picked; if (!first) return [];
  const pipeline = [...first.pipeline, ...rest.map((s) => ({ $unionWith: { coll: s.model.collection.name, pipeline: s.pipeline } })), ...tail];
  return first.model.aggregate(pipeline as PipelineStage[]).allowDiskUse(true) as unknown as Promise<T[]>;
}

type Raw = Omit<Operation, 'id' | 'partyId' | 'accountId' | 'toAccountId' | 'accountName' | 'toAccountName'> & { _id: Id; partyId: Id | null; accountId: Id | null; toAccountId: Id | null };
async function decorate(companyId: Id, rows: Raw[]): Promise<Operation[]> {
  const unnamed = rows.filter((r) => r.partyType === 'customer' && !r.partyName).map((r) => r.partyId!);
  const [accounts, customers] = await Promise.all([TreasuryAccount.find({ companyId }).select('name').lean(), unnamed.length ? Customer.find({ companyId, _id: { $in: unnamed } }).select('name').lean() : []]);
  const acc = new Map(accounts.map((a) => [String(a._id), a.name])); const cu = new Map(customers.map((x) => [String(x._id), x.name]));
  return rows.map((r) => ({ id: String(r._id), type: r.type, number: r.number ?? null, date: r.date, partyType: r.partyType ?? null, partyId: r.partyId ? String(r.partyId) : null, partyName: r.partyName ?? (r.partyId ? cu.get(String(r.partyId)) ?? null : null), label: r.label ?? null,
    accountId: r.accountId ? String(r.accountId) : null, accountName: r.accountId ? acc.get(String(r.accountId)) ?? null : null, toAccountId: r.toAccountId ? String(r.toAccountId) : null, toAccountName: r.toAccountId ? acc.get(String(r.toAccountId)) ?? null : null,
    method: r.method ?? null, reference: r.reference ?? null, currency: r.currency, amountMinor: r.amountMinor, baseMinor: r.baseMinor, direction: r.direction, status: r.status, pending: !!r.pending, allocatedMinor: r.allocatedMinor ?? null, availableMinor: r.availableMinor ?? null }));
}

export interface Total { type: OperationType; currency: string; count: number; amountMinor: number; baseMinor: number; pendingMinor: number; availableMinor: number }
export async function operations(companyId: Id, perms: Perms, f: OperationFilter & { page: number; limit: number }) {
  const { picked, match, base } = await pipelineFor(companyId, perms, f);
  const [res] = await run<{ items: Raw[]; total: { n: number }[]; totals: { _id: { type: OperationType; currency: string }; count: number; amountMinor: number; baseMinor: number; pendingMinor: number; availableMinor: number }[] }>(picked, [
    { $match: match },
    { $facet: { items: [{ $sort: { date: -1, _id: -1 } }, { $skip: (f.page - 1) * f.limit }, { $limit: f.limit }], total: [{ $count: 'n' }],
      totals: [{ $match: { status: 'active' } }, { $group: { _id: { type: '$type', currency: '$currency' }, count: { $sum: 1 }, amountMinor: { $sum: '$amountMinor' }, baseMinor: { $sum: '$baseMinor' }, pendingMinor: { $sum: { $cond: ['$pending', '$amountMinor', 0] } }, availableMinor: { $sum: { $ifNull: ['$availableMinor', 0] } } } }] } },
  ]);
  const totals: Total[] = (res?.totals ?? []).map(({ _id, ...t }) => ({ ..._id, ...t })).sort((a, b) => OPERATION_TYPES.indexOf(a.type) - OPERATION_TYPES.indexOf(b.type) || a.currency.localeCompare(b.currency));
  return { items: await decorate(companyId, res?.items ?? []), total: res?.total[0]?.n ?? 0, page: f.page, limit: f.limit, totals, baseCurrency: base, allowedTypes: allowedTypes(perms) };
}
export const EXPORT_LIMIT = 20_000;
/** Toutes les opérations filtrées (export). Refuse de tronquer silencieusement. */
export async function exportRows(companyId: Id, perms: Perms, f: OperationFilter) {
  const { picked, match, c } = await pipelineFor(companyId, perms, f);
  const rows = await run<Raw>(picked, [{ $match: match }, { $sort: { date: 1, _id: 1 } }, { $limit: EXPORT_LIMIT + 1 }]);
  if (rows.length > EXPORT_LIMIT) throw AppError.badRequest(`Plus de ${EXPORT_LIMIT} opérations : réduisez la période`);
  return { rows: await decorate(companyId, rows), currencies: c };
}

/** Indicateurs instantanés (indépendants de la période) : chaque bloc n'apparaît qu'avec le droit du module concerné. */
export async function overview(companyId: Id, perms: Perms) {
  const c = await currencies(companyId); const treasury = perms.has('treasury:view'); const sales = perms.has('invoices:view'); const purchases = perms.has('purchases:view');
  if (!treasury && !sales && !purchases) throw AppError.forbidden('Aucun module financier accessible');
  const countBy = async (M: Model<any>, filter: object) => {
    const rows = (await M.aggregate([{ $match: filter }, { $group: { _id: '$paymentStatus', n: { $sum: 1 } } }])) as { _id: string; n: number }[];
    const of = (k: string) => rows.find((r) => r._id === k)?.n ?? 0; return { paid: of('paid'), partial: of('partial'), unpaid: of('unpaid') };
  };
  let accounts = null; let suppliers = null; let customers = null;
  if (treasury) {
    const [list, inChq, outChq, payments] = await Promise.all([
      TreasuryAccount.find({ companyId }).sort({ type: 1, code: 1 }).lean(),
      Payment.aggregate<{ _id: Id; v: number }>([{ $match: { companyId, status: 'active', 'cheque.status': { $in: ['received', 'deposited'] } } }, { $group: { _id: '$treasuryAccountId', v: { $sum: '$amountMinor' } } }]),
      SupplierPayment.aggregate<{ _id: Id; v: number }>([{ $match: { companyId, status: 'active', 'cheque.status': { $in: ['issued', 'deposited'] } } }, { $group: { _id: '$treasuryAccountId', v: { $sum: '$amountMinor' } } }]),
      SupplierPayment.find({ companyId, status: 'active', unallocatedMinor: { $gt: 0 } }).select('supplierId supplier currency exchangeRate unallocatedMinor unallocatedBaseMinor applications status').lean(),
    ]);
    const get = (m: { _id: Id; v: number }[], id: Id) => m.find((x) => String(x._id) === String(id))?.v ?? 0;
    accounts = list.map((a) => ({ id: String(a._id), code: a.code, name: a.name, type: a.type, isActive: !!a.isActive, balanceMinor: a.balanceMinor ?? 0, pendingInMinor: get(inChq, a._id), pendingOutMinor: get(outChq, a._id) }));
    const by = new Map<string, { id: string; name: string; currency: string; availableMinor: number; availableBaseMinor: number }>();
    for (const p of payments) {
      const available = supplierAvailable(p); if (available <= 0) continue; const currency = p.currency ?? c.base; const key = `${p.supplierId}:${currency}`;
      const row = by.get(key) ?? { id: String(p.supplierId), name: p.supplier?.name ?? '', currency, availableMinor: 0, availableBaseMinor: 0 };
      row.availableMinor += available; row.availableBaseMinor += p.unallocatedBaseMinor ? share(p.unallocatedBaseMinor, available, p.unallocatedMinor!) : toBase(c, available, currency, p.exchangeRate ?? 1); by.set(key, row);
    }
    suppliers = [...by.values()].sort((a, b) => b.availableBaseMinor - a.availableBaseMinor);
  }
  if (sales) {
    const rows = await Payment.aggregate<{ _id: Id; available: number; pending: number }>([{ $match: { companyId, status: 'active' } },
      { $project: { customerId: 1, available: { $subtract: ['$amountMinor', ALLOCATED_EXPR] }, chequeStatus: '$cheque.status' } }, { $match: { available: { $gt: 0 } } },
      { $group: { _id: '$customerId', available: { $sum: '$available' }, pending: { $sum: { $cond: [{ $in: ['$chequeStatus', ['received', 'deposited']] }, '$available', 0] } } } }, { $sort: { available: -1 } }]);
    const names = new Map((await Customer.find({ companyId, _id: { $in: rows.map((r) => r._id) } }).select('name').lean()).map((x) => [String(x._id), x.name]));
    customers = rows.map((r) => ({ id: String(r._id), name: names.get(String(r._id)) ?? '', currency: c.base, availableMinor: r.available, pendingChequesMinor: r.pending }));
  }
  const [salesInvoices, purchaseInvoices] = await Promise.all([sales ? countBy(Invoice, { companyId, type: 'invoice', status: 'validated' }) : null, purchases ? countBy(PurchaseInvoice, { companyId, status: 'validated' }) : null]);
  return { baseCurrency: c.base, accounts, supplierBalances: suppliers, customerBalances: customers, salesInvoices, purchaseInvoices };
}
