import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { asyncHandler as h } from '../../utils/async-handler.js';
import { validate } from '../../middlewares/validate.js';
import { authenticate, requirePermission as can } from '../../middlewares/auth.js';
import { audit } from '../../services/audit.service.js';
import { boolQuery, objectId } from '../../utils/pagination.js';
import { baseListQuery, idParam, sendPdf } from '../sales/document.http.js';
import * as po from './order.service.js';
import { orderPdf, receiptPdf } from './purchase.pdf.js';
import * as rc from './receipt.service.js';
import * as pi from './invoice.service.js';
import * as lk from './link.service.js';
import { idemOf } from '../../services/idempotency.js';
import { dateRange } from '../sales/document.http.js';
import { withParty } from '../parties/party.ref.js';

const cid = (r: Request) => r.auth!.companyId; const uid = (r: Request) => r.auth!.userId; const pid = (r: Request) => r.params.id as string;
const typed = { purchaseType: z.enum(['local', 'import']).optional(), importDossierId: objectId.optional() };
const supplierList = baseListQuery.omit({ customerId: true }).extend({ supplierId: objectId.optional(), ...typed });

export const orderRoutes = Router();
orderRoutes.use(authenticate);
orderRoutes.get('/', can('purchases:view'), validate({ query: supplierList.extend({ status: z.enum(['draft', 'confirmed', 'partially_received', 'received', 'cancelled']).optional(), open: boolQuery.optional(), sort: z.string().regex(/^-?(number|orderDate|createdAt)$/).optional() }) }), h(async (req: Request, res: Response) => res.json(await po.list(cid(req), req.query as never))));
orderRoutes.post('/', can('purchases:create'), validate({ body: po.orderBody }), h(async (req: Request, res: Response) => { const o = await po.create(cid(req), uid(req), req.body); await audit(req, { action: 'create', resource: 'purchase-order', resourceId: o.id, meta: { number: o.number, totalTtcMinor: o.totals.totalTtcMinor } }); res.status(201).json(o); }));
orderRoutes.post('/preview', can('purchases:view'), validate({ body: po.previewBody }), h(async (req: Request, res: Response) => res.json(await po.preview(cid(req), req.body))));
orderRoutes.get('/:id/tracking', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await po.tracking(cid(req), pid(req)))));
orderRoutes.get('/:id/pdf', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const o = await po.get(cid(req), pid(req)); sendPdf(res, await orderPdf(cid(req), o), `${o.number}.pdf`); }));
orderRoutes.get('/receivable', can('purchases:view'), validate({ query: z.object({ q: z.string().trim().max(60).optional(), supplierId: objectId.optional() }).strict() }), h(async (req: Request, res: Response) => res.json(await po.receivable(cid(req), req.query as never))));
orderRoutes.get('/:id', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await withParty('supplier', cid(req), await po.get(cid(req), pid(req))))));
orderRoutes.get('/:id/reconciliation', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await po.reconciliation(cid(req), pid(req)))));
orderRoutes.put('/:id', can('purchases:update'), validate({ params: idParam, body: po.orderBody }), h(async (req: Request, res: Response) => { const o = await po.update(cid(req), pid(req), req.body); await audit(req, { action: 'update', resource: 'purchase-order', resourceId: o.id, meta: { number: o.number } }); res.json(o); }));
orderRoutes.delete('/:id', can('purchases:delete'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const o = await po.remove(cid(req), pid(req)); await audit(req, { action: 'delete', resource: 'purchase-order', resourceId: pid(req), meta: { number: o.number } }); res.status(204).end(); }));
orderRoutes.post('/:id/confirm', can('purchases:validate'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const o = await po.confirm(cid(req), pid(req)); await audit(req, { action: 'confirm', resource: 'purchase-order', resourceId: o.id, meta: { number: o.number } }); res.json(o); }));
orderRoutes.post('/:id/cancel', can('purchases:validate'), validate({ params: idParam, body: z.object({ reason: z.string().trim().min(3).max(300) }).strict() }), h(async (req: Request, res: Response) => { const o = await po.cancel(cid(req), pid(req), req.body.reason); await audit(req, { action: 'cancel', resource: 'purchase-order', resourceId: o.id, meta: { number: o.number, reason: req.body.reason } }); res.json(o); }));

export const receiptRoutes = Router();
receiptRoutes.use(authenticate);
receiptRoutes.get('/', can('purchases:view'), validate({ query: baseListQuery.omit({ customerId: true }).extend({ ...dateRange, ...typed, status: z.enum(['draft', 'validated']).optional(), purchaseOrderId: objectId.optional(), supplierId: objectId.optional() }) }), h(async (req: Request, res: Response) => res.json(await rc.list(cid(req), req.query as never))));
receiptRoutes.post('/', can('purchases:create'), validate({ body: rc.receiptBody }), h(async (req: Request, res: Response) => { const r = await rc.create(cid(req), uid(req), req.body, idemOf(req)); if (!r.replayed) await audit(req, { action: 'create', resource: 'goods-receipt', resourceId: r.id, meta: { number: r.number } }); res.status(r.replayed ? 200 : 201).json(r); }));
receiptRoutes.post('/from-orders', can('purchases:create'), validate({ body: rc.fromOrdersBody }), h(async (req: Request, res: Response) => { const r = await rc.createFromOrders(cid(req), uid(req), req.body); for (const d of r.items) await audit(req, { action: 'create', resource: 'goods-receipt', resourceId: d.id, meta: { number: d.number, source: 'orders' } }); res.status(201).json(r); }));
receiptRoutes.get('/:id/pdf', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const r = await rc.get(cid(req), pid(req)); sendPdf(res, await receiptPdf(cid(req), r, r.orderNumber), `${r.number}.pdf`); }));
receiptRoutes.get('/:id', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await withParty('supplier', cid(req), await rc.get(cid(req), pid(req))))));
receiptRoutes.put('/:id', can('purchases:update'), validate({ params: idParam, body: rc.receiptBody }), h(async (req: Request, res: Response) => { const r = await rc.update(cid(req), pid(req), req.body); await audit(req, { action: 'update', resource: 'goods-receipt', resourceId: r.id }); res.json(r); }));
receiptRoutes.delete('/:id', can('purchases:delete'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const r = await rc.remove(cid(req), pid(req)); await audit(req, { action: 'delete', resource: 'goods-receipt', resourceId: pid(req), meta: { number: r.number } }); res.status(204).end(); }));
receiptRoutes.post('/:id/validate', can('purchases:validate'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const r = await rc.validate(cid(req), uid(req), pid(req)); await audit(req, { action: 'validate', resource: 'goods-receipt', resourceId: r.id, meta: { number: r.number } }); res.json(r); }));

export const purchaseInvoiceRoutes = Router();
purchaseInvoiceRoutes.use(authenticate);
purchaseInvoiceRoutes.get('/', can('purchases:view'), validate({ query: supplierList.extend({ status: z.enum(['draft', 'validated']).optional(), currency: z.string().trim().length(3).optional(), sort: z.string().regex(/^-?(number|invoiceDate|createdAt)$/).optional() }) }), h(async (req: Request, res: Response) => res.json(await pi.list(cid(req), req.query as never))));
purchaseInvoiceRoutes.get('/from-order/:id', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await pi.draftFromOrder(cid(req), pid(req)))));
purchaseInvoiceRoutes.get('/billable-receipts', can('purchases:view'), validate({ query: z.object({ supplierId: objectId.optional(), orderId: objectId.optional() }).strict() }), h(async (req: Request, res: Response) => res.json({ items: await pi.billableLines(cid(req), req.query as never) })));
purchaseInvoiceRoutes.post('/draft-from-receipts', can('purchases:create'), validate({ body: pi.fromReceiptsBody }), h(async (req: Request, res: Response) => res.json(await pi.draftFromReceipts(cid(req), req.body))));
purchaseInvoiceRoutes.post('/', can('purchases:create'), validate({ body: pi.invoiceBody }), h(async (req: Request, res: Response) => { const i = await pi.create(cid(req), uid(req), req.body, idemOf(req)); if (!i.replayed) await audit(req, { action: 'create', resource: 'purchase-invoice', resourceId: i.id, meta: { supplierInvoiceNumber: i.supplierInvoiceNumber } }); res.status(i.replayed ? 200 : 201).json(i); }));
purchaseInvoiceRoutes.get('/:id/payments', can('purchases:view', 'treasury:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const i = await pi.getOwn(cid(req), pid(req)); res.json({ items: await pi.paymentsOf(cid(req), i._id) }); }));
purchaseInvoiceRoutes.get('/:id', can('purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await withParty('supplier', cid(req), await pi.get(cid(req), pid(req))))));
purchaseInvoiceRoutes.put('/:id', can('purchases:update'), validate({ params: idParam, body: pi.invoiceBody }), h(async (req: Request, res: Response) => { const i = await pi.update(cid(req), pid(req), req.body); await audit(req, { action: 'update', resource: 'purchase-invoice', resourceId: i.id }); res.json(i); }));
purchaseInvoiceRoutes.delete('/:id', can('purchases:delete'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const i = await pi.remove(cid(req), pid(req)); await audit(req, { action: 'delete', resource: 'purchase-invoice', resourceId: pid(req) }); void i; res.status(204).end(); }));
purchaseInvoiceRoutes.post('/:id/validate', can('purchases:validate'), validate({ params: idParam, body: z.object({ exchangeRate: z.number().gt(0).max(1e6).optional() }).strict().optional() }), h(async (req: Request, res: Response) => { const i = await pi.validate(cid(req), uid(req), pid(req), req.body ?? {}); await audit(req, { action: 'validate', resource: 'purchase-invoice', resourceId: i.id, meta: { number: i.number, totalTtcMinor: i.totals.totalTtcMinor, variances: i.variances.length } }); res.json(i); }));

/** Rapprochements manuels entre documents existants et documents associés. */
export const purchaseLinkRoutes = Router();
purchaseLinkRoutes.use(authenticate);
purchaseLinkRoutes.get('/candidates', can('purchases:view'), validate({ query: lk.candidatesQuery }), h(async (req: Request, res: Response) => res.json(await lk.candidates(cid(req), req.query as never))));
purchaseLinkRoutes.get('/related', validate({ query: lk.relatedQuery }), h(async (req: Request, res: Response) => res.json(await lk.related(cid(req), req.query as never, req.auth!.permissions))));
purchaseLinkRoutes.post('/', can('purchases:validate'), validate({ body: lk.linkBody }), h(async (req: Request, res: Response) => { const l = await lk.create(cid(req), uid(req), req.body, idemOf(req)); if (!l.replayed) await audit(req, { action: 'reconcile', resource: 'purchase-link', resourceId: l.id, meta: { ...req.body, appliedMinor: l.appliedMinor, varianceMinor: l.varianceMinor } }); res.status(l.replayed ? 200 : 201).json(l); }));
purchaseLinkRoutes.post('/:id/remove', can('purchases:validate'), validate({ params: idParam, body: lk.unlinkBody }), h(async (req: Request, res: Response) => { const l = await lk.remove(cid(req), uid(req), pid(req), req.body.reason); await audit(req, { action: 'unreconcile', resource: 'purchase-link', resourceId: l.id, meta: { reason: req.body.reason } }); res.json(l); }));
