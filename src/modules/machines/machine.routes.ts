import { Router, type Request, type RequestHandler, type Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { asyncHandler as h } from '../../utils/async-handler.js';
import { AppError } from '../../utils/errors.js';
import { validate } from '../../middlewares/validate.js';
import { authenticate, requirePermission as can } from '../../middlewares/auth.js';
import { audit } from '../../services/audit.service.js';
import { objectId } from '../../utils/pagination.js';
import { idParam } from '../sales/document.http.js';
import * as svc from './machine.service.js';

const cid = (r: Request) => r.auth!.companyId; const uid = (r: Request) => r.auth!.userId; const pid = (r: Request) => r.params.id as string; const perms = (r: Request) => r.auth!.permissions;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
const uploadOne: RequestHandler = (req, res, next) => upload.single('file')(req, res, (err) => {
  if (!err) return next(); if (err instanceof multer.MulterError) return next(new AppError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop volumineux (10 Mo max)' : 'Fichier invalide', 'UPLOAD_ERROR')); next(err);
});
const sub = z.object({ id: objectId, sub: objectId });

/** Fiches machines (numéros de série) : consultation avec le stock ; coûts, prix et clients selon les permissions du lecteur. */
export const machineRoutes = Router();
machineRoutes.use(authenticate);
machineRoutes.get('/', can('inventory:view'), validate({ query: svc.listQuery }), h(async (req: Request, res: Response) => res.json(await svc.list(cid(req), req.query as never, perms(req)))));
machineRoutes.get('/by-serial', can('inventory:view'), validate({ query: z.object({ serial: z.string().trim().min(1).max(80) }).strict() }), h(async (req: Request, res: Response) => res.json(await svc.bySerial(cid(req), (req.query as { serial: string }).serial, perms(req)))));
machineRoutes.get('/:id', can('inventory:view'), validate({ params: idParam }), h(async (req: Request, res: Response) => res.json(await svc.get(cid(req), pid(req), perms(req)))));
machineRoutes.patch('/:id', can('inventory:update'), validate({ params: idParam, body: svc.updateBody }), h(async (req: Request, res: Response) => { const r = await svc.update(cid(req), pid(req), req.body); await audit(req, { action: 'update', resource: 'machine', resourceId: pid(req), meta: { fields: r.changed } }); res.json(await svc.get(cid(req), pid(req), perms(req))); }));
machineRoutes.post('/:id/documents', can('inventory:update'), validate({ params: idParam }), uploadOne, h(async (req: Request, res: Response) => {
  if (!req.file) throw AppError.badRequest('Fichier manquant (champ « file »)');
  const body = svc.docBody.safeParse({ type: req.body?.type, ...(req.body?.description && { description: req.body.description }) }); if (!body.success) throw new AppError(422, 'Type de document requis', 'VALIDATION_ERROR');
  const d = await svc.addDocument(cid(req), pid(req), uid(req), body.data, req.file); await audit(req, { action: 'upload-document', resource: 'machine', resourceId: pid(req), meta: { name: d.name, type: body.data.type } }); res.status(201).json(await svc.get(cid(req), pid(req), perms(req)));
}));
machineRoutes.get('/:id/documents/:sub', can('inventory:view'), validate({ params: sub }), h(async (req: Request, res: Response) => {
  const f = await svc.documentStream(cid(req), pid(req), req.params.sub as string);
  res.setHeader('Content-Type', f.mime); res.setHeader('Content-Disposition', `attachment; filename="${f.name.replace(/[^\w.\- ]/g, '_')}"`); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'no-store');
  f.stream.on('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); }).pipe(res);
}));
machineRoutes.delete('/:id/documents/:sub', can('inventory:update'), validate({ params: sub }), h(async (req: Request, res: Response) => { const r = await svc.removeDocument(cid(req), pid(req), req.params.sub as string); await audit(req, { action: 'remove-document', resource: 'machine', resourceId: pid(req), meta: { name: r.name } }); res.json(await svc.get(cid(req), pid(req), perms(req))); }));
