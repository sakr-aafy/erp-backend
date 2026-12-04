import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler as h } from '../../utils/async-handler.js';
import { validate } from '../../middlewares/validate.js';
import { authenticate, requirePermission as can } from '../../middlewares/auth.js';
import { audit } from '../../services/audit.service.js';
import { idemOf } from '../../services/idempotency.js';
import { renderTable, type Column, type ExportFormat } from '../../services/export.service.js';
import { boolQuery, exportFormat, objectId, paginationQuery } from '../../utils/pagination.js';
import { AppError } from '../../utils/errors.js';
import { PAYMENT_METHODS, CUSTOMER_CHEQUE_STATUSES } from '../../models/sales.model.js';
import { MOVEMENT_METHODS, TreasuryAccount } from '../../models/finance.model.js';
import { currencies } from '../purchases/purchase.money.js';
import { dateRange, idParam } from '../sales/document.http.js';
import * as receipts from './receipt.service.js';
import * as history from './history.service.js';

const cid = (r: Request) => r.auth!.companyId; const uid = (r: Request) => r.auth!.userId; const pid = (r: Request) => r.params.id as string;
const anyOf = (...perms: string[]): RequestHandler => (req, _res, next) => (perms.some((p) => req.auth!.permissions.has(p)) ? next() : next(AppError.forbidden(`Permission requise : ${perms.join(' ou ')}`)));
const sub = z.object({ id: objectId, sub: objectId });
const METHOD: Record<string, string> = { cash: 'Espèces', check: 'Chèque', transfer: 'Virement', card: 'Carte', draft: 'Traite', deposit: 'Dépôt bancaire', other: 'Autre' };

// ---------- Encaissements clients ----------
export const customerReceiptRoutes = Router();
customerReceiptRoutes.use(authenticate);
const listQuery = paginationQuery.extend({ customerId: objectId.optional(), invoiceId: objectId.optional(), accountId: objectId.optional(), status: z.enum(['active', 'cancelled', 'rejected']).optional(), method: z.enum(PAYMENT_METHODS).optional(), chequeStatus: z.enum(CUSTOMER_CHEQUE_STATUSES).optional(), available: boolQuery.optional(), ...dateRange });
customerReceiptRoutes.get('/', can('invoices:view'), validate({ query: listQuery }), h(async (req: Request, res: Response) => res.json(await receipts.list(cid(req), req.query as never))));
customerReceiptRoutes.get('/open-invoices', can('invoices:view'), validate({ query: z.object({ customerId: objectId }).strict() }), h(async (req: Request, res: Response) => res.json(await receipts.openInvoices(cid(req), (req.query as { customerId: string }).customerId))));
customerReceiptRoutes.get('/summary', can('invoices:view'), validate({ query: z.object({ customerId: objectId }).strict() }), h(async (req: Request, res: Response) => res.json(await receipts.summary(cid(req), (req.query as { customerId: string }).customerId))));
customerReceiptRoutes.get('/allocations', can('invoices:view'), validate({ query: paginationQuery.extend({ customerId: objectId }) }), h(async (req: Request, res: Response) => { const q = req.query as unknown as { customerId: string; page: number; limit: number }; res.json(await receipts.allocationHistory(cid(req), q.customerId, q)); }));
// Affectation vue depuis la facture : un ou plusieurs encaissements disponibles, aucun nouvel argent
customerReceiptRoutes.get('/invoice-allocation', can('invoices:view'), validate({ query: z.object({ invoiceId: objectId }).strict() }), h(async (req: Request, res: Response) => res.json(await receipts.invoiceAllocationTarget(cid(req), (req.query as { invoiceId: string }).invoiceId))));
customerReceiptRoutes.post('/invoice-allocation', can('invoices:update'), validate({ body: receipts.invoiceAllocationBody }), h(async (req: Request, res: Response) => { const p = await receipts.allocateToInvoice(cid(req), uid(req), req.body, idemOf(req)); if (!p.replayed) await audit(req, { action: 'allocate', resource: 'invoice', resourceId: p.invoice.id, meta: { number: p.invoice.number, sources: req.body.sources } }); res.status(p.replayed ? 200 : 201).json(p); }));
customerReceiptRoutes.post('/', can('invoices:update'), validate({ body: receipts.receiptBody }), h(async (req: Request, res: Response) => { const p = await receipts.record(cid(req), uid(req), req.body, { requireAccount: true, idem: idemOf(req) }); if (!p.replayed) await audit(req, { action: 'create', resource: 'customer-receipt', resourceId: p.id, meta: { number: p.number, customerId: p.customerId, amountMinor: p.amountMinor, method: p.method } }); res.status(p.replayed ? 200 : 201).json(p); }));
customerReceiptRoutes.get('/:id', can('invoices:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await receipts.get(cid(req), pid(req)))));
customerReceiptRoutes.post('/:id/allocations', can('invoices:update'), validate({ params: idParam, body: receipts.allocateBody }), h(async (req: Request, res: Response) => { const p = await receipts.allocate(cid(req), uid(req), pid(req), req.body, idemOf(req)); if (!p.replayed) await audit(req, { action: 'allocate', resource: 'customer-receipt', resourceId: p.id, meta: { number: p.number, allocations: req.body.allocations } }); res.status(p.replayed ? 200 : 201).json(p); }));
// Annulations et rejets : droit de validation des factures, comme les règlements fournisseurs exigent celui de la trésorerie
customerReceiptRoutes.post('/:id/allocations/:sub/cancel', can('invoices:validate'), validate({ params: sub, body: receipts.reasonBody }), h(async (req: Request, res: Response) => { const p = await receipts.cancelAllocation(cid(req), uid(req), pid(req), req.params.sub as string, req.body.reason); await audit(req, { action: 'cancel-allocation', resource: 'customer-receipt', resourceId: p.id, meta: { number: p.number, allocationId: req.params.sub, reason: req.body.reason } }); res.json(p); }));
customerReceiptRoutes.post('/:id/cancel', can('invoices:validate'), validate({ params: idParam, body: receipts.reasonBody }), h(async (req: Request, res: Response) => { const p = await receipts.cancel(cid(req), uid(req), pid(req), req.body.reason); await audit(req, { action: 'cancel', resource: 'customer-receipt', resourceId: p.id, meta: { number: p.number, reason: req.body.reason } }); res.json(p); }));
// Chèques : le dépôt se saisit avec invoices:update ; encaissement, rejet et annulation avec invoices:validate
customerReceiptRoutes.post('/:id/cheque', can('invoices:update'), validate({ params: idParam, body: receipts.chequeBody }), (req, _res, next) => (req.body.status === 'deposited' || req.auth!.permissions.has('invoices:validate') ? next() : next(AppError.forbidden('Permission requise : invoices:validate'))),
  h(async (req: Request, res: Response) => { const p = await receipts.chequeAction(cid(req), uid(req), pid(req), req.body, idemOf(req)); if (!p.replayed) await audit(req, { action: `cheque-${req.body.status}`, resource: 'customer-receipt', resourceId: p.id, meta: { number: p.number, cheque: p.cheque?.number, note: req.body.note } }); res.json(p); }));

// ---------- Module Paiement : listes de choix, historique, indicateurs ----------
export const paymentsRoutes = Router();
paymentsRoutes.use(authenticate);
const READERS = ['treasury:view', 'treasury:create', 'invoices:view', 'invoices:update', 'expenses:view', 'expenses:create'];
/** Comptes proposés dans les formulaires ; les soldes restent réservés au droit Trésorerie. */
paymentsRoutes.get('/options', anyOf(...READERS), h(async (req: Request, res: Response) => {
  const [accounts, c] = await Promise.all([TreasuryAccount.find({ companyId: cid(req) }).sort({ type: 1, code: 1 }).lean(), currencies(cid(req))]); const withBalance = req.auth!.permissions.has('treasury:view');
  res.json({ baseCurrency: c.base, accounts: accounts.map((a) => ({ id: String(a._id), code: a.code, name: a.name, type: a.type, isActive: !!a.isActive, ...(withBalance && { balanceMinor: a.balanceMinor ?? 0 }) })) });
}));
const opFields = { type: z.enum(history.OPERATION_TYPES).optional(), supplierId: objectId.optional(), customerId: objectId.optional(), accountId: objectId.optional(), method: z.enum(MOVEMENT_METHODS).optional(), q: z.string().trim().max(100).optional(), status: z.enum(['active', 'cancelled', 'rejected']).optional(), ...dateRange };
paymentsRoutes.get('/operations', anyOf('treasury:view', 'invoices:view', 'expenses:view'), validate({ query: paginationQuery.extend(opFields) }), h(async (req: Request, res: Response) => res.json(await history.operations(cid(req), req.auth!.permissions, req.query as never))));
// Export : droit de consultation des rapports en plus de celui des modules exportés
paymentsRoutes.get('/operations/export', can('reports:view'), validate({ query: z.object({ ...opFields, format: exportFormat }) }), h(async (req: Request, res: Response) => {
  const q = req.query as unknown as history.OperationFilter & { format: ExportFormat }; const { rows, currencies: c } = await history.exportRows(cid(req), req.auth!.permissions, q);
  const amount = (v: number, currency: string) => v / 10 ** c.decimals(currency);
  const cols: Column<(typeof rows)[number]>[] = [
    { header: 'Date', key: 'date', width: 12, value: (o) => o.date }, { header: 'Opération', key: 'type', width: 22, value: (o) => history.TYPE_LABEL[o.type] }, { header: 'N°', key: 'number', width: 16, value: (o) => o.number ?? '' },
    { header: 'Tiers / objet', key: 'party', width: 28, value: (o) => o.partyName ?? o.label ?? '' }, { header: 'Compte', key: 'account', width: 22, value: (o) => (o.toAccountName ? `${o.accountName} → ${o.toAccountName}` : o.accountName ?? '') },
    { header: 'Mode', key: 'method', width: 10, value: (o) => (o.method ? METHOD[o.method] ?? o.method : '') }, { header: 'Référence', key: 'reference', width: 16, value: (o) => o.reference ?? '' }, { header: 'Devise', key: 'currency', width: 7, value: (o) => o.currency },
    { header: 'Montant', key: 'amount', width: 14, align: 'right', value: (o) => amount(o.amountMinor, o.currency) }, { header: `Contre-valeur ${c.base}`, key: 'base', width: 14, align: 'right', value: (o) => amount(o.baseMinor, c.base) },
    { header: 'État', key: 'status', width: 12, value: (o) => `${history.STATUS_LABEL[o.status] ?? o.status}${o.pending ? ' (chèque en attente)' : ''}` },
  ];
  const out = await renderTable(q.format, 'historique-paiements', 'Historique des paiements', `${rows.length} opération(s) — les virements et ajustements ne sont ni des recettes ni des dépenses`, cols, rows);
  await audit(req, { action: 'export', resource: 'payments', meta: { report: 'operations', format: q.format, count: rows.length } });
  res.setHeader('Content-Type', out.contentType); res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`); res.setHeader('Cache-Control', 'no-store'); res.send(out.body);
}));
paymentsRoutes.get('/overview', anyOf('treasury:view', 'invoices:view', 'purchases:view'), h(async (req: Request, res: Response) => res.json(await history.overview(cid(req), req.auth!.permissions))));
