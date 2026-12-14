import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler as h } from '../../utils/async-handler.js';
import { AppError } from '../../utils/errors.js';
import { validate } from '../../middlewares/validate.js';
import { authenticate, requirePermission as can } from '../../middlewares/auth.js';
import { audit } from '../../services/audit.service.js';
import { boolQuery, objectId } from '../../utils/pagination.js';
import { baseListQuery, idParam } from '../sales/document.http.js';
import * as svc from './import.service.js';
import * as ds from './dossier.service.js';
import { costLine } from './costline.service.js';
import * as source from './invoice.source.js';
import * as customs from './customs.service.js';
import { sources } from './fee.sources.js';
import { idemOf } from '../../services/idempotency.js';
import { ImportFile } from '../../models/logistics.model.js';

const cid = (r: Request) => r.auth!.companyId; const uid = (r: Request) => r.auth!.userId; const pid = (r: Request) => r.params.id as string;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const uploadOne: RequestHandler = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (!err) return next(); if (err instanceof multer.MulterError) return next(new AppError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop volumineux (10 Mo max)' : 'Fichier invalide', 'UPLOAD_ERROR')); next(err);
});
const sub = z.object({ id: objectId, sub: objectId });
const isNew = async (req: Request) => (await ImportFile.exists({ _id: pid(req), companyId: cid(req), flow: 2 })) !== null;

export const importRoutes = Router();
importRoutes.use(authenticate);
importRoutes.get('/', can('imports:view'), validate({ query: baseListQuery.omit({ customerId: true }).extend({ supplierId: objectId.optional(), status: z.enum(['draft', 'ordered', 'shipped', 'customs', 'arrived', 'closed', 'integrated', 'finalized', 'cancelled']).optional(), open: boolQuery.optional(), sort: z.string().regex(/^-?(number|orderDate|createdAt)$/).optional() }) }), h(async (req: Request, res: Response) => res.json(await svc.list(cid(req), req.query as never))));
importRoutes.post('/', can('imports:create'), validate({ body: svc.createBody }), h(async (req: Request, res: Response) => { const f = await svc.create(cid(req), uid(req), req.body); await audit(req, { action: 'create', resource: 'import-file', resourceId: f.id, meta: { number: f.number, currency: f.currency, rate: f.exchangeRate } }); res.status(201).json(f); }));
importRoutes.get('/invoice-candidates', can('imports:create', 'purchases:view'), validate({ query: z.object({ q: z.string().trim().max(80).optional(), supplierId: objectId.optional() }).strict() }), h(async (req: Request, res: Response) => { const q = req.query as { q?: string; supplierId?: string }; res.json(await source.candidates(cid(req), q.q, q.supplierId)); }));
importRoutes.get('/invoice-source/:id', can('imports:create', 'purchases:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await source.preview(cid(req), pid(req)))));
importRoutes.post('/from-invoice', can('imports:create', 'purchases:view'), validate({ body: source.fromInvoiceBody }), h(async (req: Request, res: Response) => {
  const r = await source.create(cid(req), uid(req), req.body, idemOf(req)); const f = await svc.get(cid(req), r.id);
  if (!r.replayed) await audit(req, { action: 'create', resource: 'import-file', resourceId: f.id, meta: { number: f.number, currency: f.currency, rate: f.exchangeRate, invoice: r.documents.invoice, receipts: r.documents.receipts.join(', '), orders: r.documents.orders.join(', ') } });
  res.status(r.replayed ? 200 : 201).json(f); }));
importRoutes.get('/fee-sources', can('imports:update', 'purchases:view'), validate({ query: z.object({ q: z.string().trim().max(80).optional() }).strict() }), h(async (req: Request, res: Response) => res.json(await sources(cid(req), req.query as never, req.auth!.permissions.has('expenses:view')))));
importRoutes.get('/:id/dossier', can('imports:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await ds.overview(cid(req), pid(req), req.auth!.permissions))));
importRoutes.get('/:id/cost-lines/:key', can('imports:view', 'costCalculation:view'), validate({ params: z.object({ id: objectId, key: objectId }) }), h(async (req: Request, res: Response) => res.json(await costLine(cid(req), pid(req), String(req.params.key), req.auth!.permissions))));
importRoutes.get('/:id/activities', can('imports:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await svc.activities(cid(req), pid(req)))));
importRoutes.get('/:id/link-candidates', can('imports:update'), validate({ params: idParam, query: z.object({ type: z.enum(ds.LINK_TYPES) }).strict() }), (req, _res, next) => next(req.auth!.permissions.has((req.query as { type: string }).type === 'payment' ? 'treasury:view' : 'purchases:view') ? undefined : AppError.forbidden('Permission requise sur le document')), h(async (req: Request, res: Response) => res.json(await ds.candidates(cid(req), pid(req), (req.query as { type: ds.LinkType }).type))));
const linkPermission: RequestHandler = (req, _res, next) => next(req.auth!.permissions.has(req.body.type === 'payment' ? 'treasury:view' : 'purchases:view') ? undefined : AppError.forbidden(`Permission requise : ${req.body.type === 'payment' ? 'treasury:view' : 'purchases:view'}`));
importRoutes.post('/:id/links', can('imports:update'), validate({ params: idParam, body: ds.linkBody }), linkPermission, h(async (req: Request, res: Response) => { const r = await ds.attach(cid(req), pid(req), req.body); await audit(req, { action: 'attach-document', resource: 'import-file', resourceId: pid(req), meta: { type: req.body.type, document: r.document } }); res.status(201).json(await ds.overview(cid(req), pid(req), req.auth!.permissions)); }));
importRoutes.post('/:id/links/remove', can('imports:update'), validate({ params: idParam, body: ds.linkBody }), linkPermission, h(async (req: Request, res: Response) => { await ds.detach(cid(req), pid(req), req.body); await audit(req, { action: 'detach-document', resource: 'import-file', resourceId: pid(req), meta: { type: req.body.type, documentId: req.body.documentId } }); res.json(await ds.overview(cid(req), pid(req), req.auth!.permissions)); }));
importRoutes.put('/:id/info', can('imports:update'), validate({ params: idParam, body: svc.infoBody }), h(async (req: Request, res: Response) => { const f = await svc.updateInfo(cid(req), pid(req), req.body); await audit(req, { action: 'update-info', resource: 'import-file', resourceId: f.id }); res.json(f); }));
importRoutes.put('/:id/shipment', can('imports:update'), validate({ params: idParam, body: ds.shipmentBody }), h(async (req: Request, res: Response) => { await ds.setShipment(cid(req), pid(req), req.body); await audit(req, { action: 'update-shipment', resource: 'import-file', resourceId: pid(req) }); res.json(await svc.get(cid(req), pid(req))); }));
importRoutes.get('/:id/customs', can('imports:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await customs.view(cid(req), pid(req)))));
importRoutes.post('/:id/customs/preview', can('imports:update'), validate({ params: idParam, body: customs.customsBody }), h(async (req: Request, res: Response) => res.json(await customs.preview(cid(req), pid(req), req.body))));
importRoutes.put('/:id/customs', can('imports:update'), validate({ params: idParam, body: customs.customsBody }), h(async (req: Request, res: Response) => {
  const before = await customs.view(cid(req), pid(req)); const v = await customs.save(cid(req), pid(req), req.body);
  const ratesChanged = v.lines.some((l, i) => (['ddPct', 'fodecPct', 'tvaPct', 'rpdPct'] as const).some((k) => l[k] !== before.lines[i]?.[k]));
  await audit(req, { action: 'save-customs', resource: 'import-file', resourceId: pid(req), meta: { number: v.header.number, ratesChanged, totalValueMinor: v.inputs.totalValueMinor, previousValueMinor: before.inputs.totalValueMinor, declared: v.inputs.declared, reason: req.body.reason, totalMinor: v.totals.total } });
  res.json(v); }));
importRoutes.post('/:id/customs/confirm', can('imports:validate'), validate({ params: idParam, body: customs.confirmBody }), h(async (req: Request, res: Response) => {
  const r = await customs.confirm(cid(req), uid(req), pid(req), req.body, idemOf(req));
  if (!r.replayed) await audit(req, { action: 'confirm-customs', resource: 'import-file', resourceId: pid(req), meta: { number: r.view.header.number, calculated: r.view.confirmation?.calculated, amounts: r.view.confirmation?.amounts, reason: r.view.confirmation?.reason, vatTreatment: r.view.confirmation?.vatTreatment, acknowledged: req.body.acknowledge } });
  res.status(r.replayed ? 200 : 201).json(r.view); }));
importRoutes.post('/:id/upgrade', can('imports:validate'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const f = await svc.upgrade(cid(req), pid(req)); await audit(req, { action: 'upgrade', resource: 'import-file', resourceId: f.id, meta: { number: f.number } }); res.json(f); }));
for (const [path, mode] of [['finalize', 'final'], ['adjust', 'adjustment']] as const)
  importRoutes.post(`/:id/${path}`, can('imports:validate', 'costCalculation:view'), validate({ params: idParam, body: ds.finalizeBody }), h(async (req: Request, res: Response) => { const r = await ds.finalize(cid(req), uid(req), pid(req), mode, req.body, idemOf(req)); if (!r.replayed) await audit(req, { action: path, resource: 'import-file', resourceId: pid(req), meta: { version: r.version, totalMinor: (r.totals as { totalMinor?: number }).totalMinor, appliedMinor: r.appliedMinor, varianceMinor: r.varianceMinor, acknowledged: req.body.acknowledge } }); res.status(r.replayed ? 200 : 201).json(r); }));
importRoutes.get('/:id/finalizations/:version', can('imports:view', 'costCalculation:view'), validate({ params: z.object({ id: objectId, version: z.coerce.number().int().min(1).max(10000) }) }), h(async (req: Request, res: Response) => res.json(await ds.finalization(cid(req), pid(req), Number(req.params.version)))));
importRoutes.get('/:id', can('imports:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await svc.get(cid(req), pid(req)))));
importRoutes.get('/:id/cost-sheet', can('imports:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await svc.costSheet(cid(req), pid(req)))));
importRoutes.put('/:id', can('imports:update'), validate({ params: idParam, body: svc.createBody }), h(async (req: Request, res: Response) => { const f = await svc.update(cid(req), pid(req), req.body); await audit(req, { action: 'update', resource: 'import-file', resourceId: f.id, meta: { number: f.number } }); res.json(f); }));
importRoutes.delete('/:id', can('imports:delete'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const f = await svc.remove(cid(req), pid(req)); await audit(req, { action: 'delete', resource: 'import-file', resourceId: pid(req), meta: { number: f.number } }); res.status(204).end(); }));
importRoutes.post('/:id/status', can('imports:update'), validate({ params: idParam, body: z.object({ status: z.enum(['ordered', 'shipped', 'customs', 'arrived', 'cancelled']), reason: z.string().trim().max(300).optional() }).strict() }), h(async (req: Request, res: Response) => { const f = await svc.setStatus(cid(req), pid(req), req.body.status, req.body.reason); await audit(req, { action: `status-${req.body.status}`, resource: 'import-file', resourceId: f.id, meta: { number: f.number } }); res.json(f); }));
// Frais : le nouveau suivi accepte méthodes, traitement et source existante ; les anciens dossiers gardent leur règle
const parse = <T>(schema: z.ZodType<T>, body: unknown): T => { const r = schema.safeParse(body); if (!r.success) throw new AppError(422, 'Données invalides', 'VALIDATION_ERROR', r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))); return r.data; };
const sourcePermission = (req: Request) => { const kind = (req.body as { source?: { kind?: string } }).source?.kind; if (kind && !req.auth!.permissions.has(kind === 'expense' ? 'expenses:view' : 'purchases:view')) throw AppError.forbidden('Permission requise sur la source du frais'); };
const anyBody = z.record(z.string(), z.unknown());
importRoutes.post('/:id/charges', can('imports:update'), validate({ params: idParam, body: anyBody }), h(async (req: Request, res: Response) => {
  if (await isNew(req)) { const body = parse(ds.feeBody, req.body); sourcePermission(req); const r = await ds.addFee(cid(req), uid(req), pid(req), body, idemOf(req)); const f = await svc.get(cid(req), pid(req));
    if (!r.replayed) await audit(req, { action: 'add-charge', resource: 'import-file', resourceId: f.id, meta: { type: body.type, amountMinor: body.amountMinor, allocation: body.allocation, source: body.source?.kind, landedMinor: f.totals?.landedMinor } }); return void res.status(r.replayed ? 200 : 201).json(f); }
  const body = parse(svc.chargeBody, req.body); const f = await svc.addCharge(cid(req), pid(req), body); await audit(req, { action: 'add-charge', resource: 'import-file', resourceId: f.id, meta: { type: body.type, amountMinor: body.amountMinor, landedMinor: f.totals?.landedMinor } }); res.status(201).json(f); }));
importRoutes.put('/:id/charges/:sub', can('imports:update'), validate({ params: sub, body: anyBody }), h(async (req: Request, res: Response) => {
  let f; if (await isNew(req)) { const body = parse(ds.feeBody, req.body); sourcePermission(req); await ds.updateFee(cid(req), pid(req), req.params.sub as string, body); f = await svc.get(cid(req), pid(req)); }
  else f = await svc.updateCharge(cid(req), pid(req), req.params.sub as string, parse(svc.chargeBody, req.body));
  await audit(req, { action: 'update-charge', resource: 'import-file', resourceId: f.id }); res.json(f); }));
importRoutes.delete('/:id/charges/:sub', can('imports:update'), validate({ params: sub }), h(async (req: Request, res: Response) => {
  let f; if (await isNew(req)) { await ds.removeFee(cid(req), pid(req), req.params.sub as string); f = await svc.get(cid(req), pid(req)); } else f = await svc.removeCharge(cid(req), pid(req), req.params.sub as string);
  await audit(req, { action: 'remove-charge', resource: 'import-file', resourceId: f.id }); res.json(f); }));
importRoutes.post('/:id/close', can('imports:validate'), validate({ params: idParam }), h(async (req: Request, res: Response) => { const f = await svc.close(cid(req), pid(req)); await audit(req, { action: 'close', resource: 'import-file', resourceId: f.id, meta: { number: f.number, landedMinor: f.totals?.landedMinor } }); res.json(f); }));
importRoutes.post('/:id/integrate', can('imports:validate'), validate({ params: idParam, body: z.object({ warehouseId: objectId, serials: z.record(z.string(), z.array(z.string().trim().min(1)).max(1000)).optional() }).strict() }), h(async (req: Request, res: Response) => {
  const f = await svc.integrate(cid(req), uid(req), pid(req), req.body); await audit(req, { action: 'integrate', resource: 'import-file', resourceId: f.id, meta: { number: f.number, warehouseId: req.body.warehouseId, landedMinor: f.totals?.landedMinor } }); res.json(f);
}));
importRoutes.post('/:id/documents', can('imports:update'), validate({ params: idParam, body: svc.docBody }), h(async (req: Request, res: Response) => { const f = await svc.addDocument(cid(req), pid(req), req.body); await audit(req, { action: 'add-document', resource: 'import-file', resourceId: f.id, meta: { name: req.body.name } }); res.status(201).json(f); }));
importRoutes.patch('/:id/documents/:sub', can('imports:update'), validate({ params: sub, body: z.object({ status: z.enum(['pending', 'received']) }).strict() }), h(async (req: Request, res: Response) => res.json(await svc.setDocumentStatus(cid(req), pid(req), req.params.sub as string, req.body.status))));
importRoutes.post('/:id/documents/:sub/file', can('imports:update'), validate({ params: sub }), uploadOne, h(async (req: Request, res: Response) => {
  if (!req.file) throw AppError.badRequest('Fichier manquant (champ « file »)');
  const f = await svc.storeDocumentFile(cid(req), uid(req), pid(req), req.params.sub as string, req.file); await audit(req, { action: 'upload-document', resource: 'import-file', resourceId: f.id, meta: { file: req.file.originalname.slice(0, 80), size: req.file.size } }); res.status(201).json(f);
}));
importRoutes.get('/:id/documents/:sub/file', can('imports:view'), validate({ params: sub }), h(async (req: Request, res: Response) => {
  const f = await svc.documentFile(cid(req), pid(req), req.params.sub as string);
  res.setHeader('Content-Disposition', `attachment; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store');
  if (f.path) return void res.sendFile(f.path);
  res.setHeader('Content-Type', f.mime!); f.stream!.on('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); }).pipe(res);
}));
importRoutes.delete('/:id/documents/:sub', can('imports:update'), validate({ params: sub }), h(async (req: Request, res: Response) => { const r = await svc.removeDocument(cid(req), pid(req), req.params.sub as string); await audit(req, { action: 'remove-document', resource: 'import-file', resourceId: pid(req), meta: { name: r.name } }); res.json(r.dto); }));

export const exchangeRoutes = Router();
exchangeRoutes.use(authenticate);
exchangeRoutes.get('/', can('imports:view'), validate({ query: z.object({ currency: z.string().length(3).toUpperCase().optional() }) }), h(async (req: Request, res: Response) => res.json(await svc.listRates(cid(req), (req.query as { currency?: string }).currency))));
exchangeRoutes.get('/resolve', can('imports:view'), validate({ query: z.object({ currency: z.string().length(3).toUpperCase(), date: z.coerce.date().optional() }) }), h(async (req: Request, res: Response) => { const q = req.query as unknown as { currency: string; date?: Date }; res.json(await svc.resolveRate(cid(req), q.currency, q.date ?? new Date())); }));
exchangeRoutes.post('/', can('imports:create'), validate({ body: svc.rateBody }), h(async (req: Request, res: Response) => { const r = await svc.saveRate(cid(req), req.body); await audit(req, { action: 'save-rate', resource: 'exchange-rate', resourceId: r.id, meta: { currency: r.currency, rate: r.rate } }); res.status(201).json(r); }));
