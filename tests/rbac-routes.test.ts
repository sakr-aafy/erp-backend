/** Contrôle d'accès de toutes les routes d'écriture : la liste est lue dans le code, une route ajoutée sans permission fait échouer ce test. */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS } from '../src/config/permissions.js';
import { app, authed, login, makeCompany, makeUser, setupDb, teardownDb } from './helpers.js';

type Method = 'post' | 'put' | 'patch' | 'delete';
const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const ID = '0123456789abcdef01234567';

function writeRoutes() {
  const mounts = new Map([...readFileSync(path.join(src, 'app.ts'), 'utf8').matchAll(/api\.use\('([^']+)', (\w+)\)/g)].map((m) => [m[2]!, m[1]!]));
  const out: { method: Method; path: string }[] = [];
  for (const dir of readdirSync(path.join(src, 'modules'))) for (const file of readdirSync(path.join(src, 'modules', dir)).filter((f) => f.endsWith('.routes.ts'))) {
    for (const m of readFileSync(path.join(src, 'modules', dir, file), 'utf8').matchAll(/(\w+Routes)\.(post|put|patch|delete)\((\[[^\]]+\]|'[^']+')/g)) {
      if (m[1] === 'authRoutes') continue; // connexion, rafraîchissement, mot de passe : hors permissions métier
      const base = mounts.get(m[1]!); if (!base) throw new Error(`Routeur non monté : ${m[1]}`);
      for (const p of m[3]!.matchAll(/'([^']+)'/g)) out.push({ method: m[2] as Method, path: `${base}${p[1] === '/' ? '' : p[1]}` });
    }
  }
  // Routes déclarées avec un chemin calculé (boucles, routeur partagé) : listées à la main
  for (const party of ['customers', 'suppliers']) {
    const base = `/${party}/:id/delivery-addresses`;
    out.push({ method: 'post', path: base }, { method: 'put', path: `${base}/:a` }, { method: 'post', path: `${base}/:a/default` }, { method: 'post', path: `${base}/:a/restore` }, { method: 'delete', path: `${base}/:a` });
  }
  out.push({ method: 'post', path: '/imports/:id/finalize' }, { method: 'post', path: '/imports/:id/adjust' }, { method: 'post', path: '/supplier-categories/:id/activate' }, { method: 'post', path: '/supplier-categories/:id/deactivate' });
  return out;
}

/** POST de calcul, sans écriture : ouverts à la consultation de leur module. */
const READ_ONLY_POSTS = new Set(['/costs/simulate', '/products/pricing-preview', '/purchase-orders/preview']);
/** Corps minimal des routes qui valident le corps avant de connaître la permission requise. */
const BODIES: Record<string, object> = { '/sales/calculate': { docType: 'invoice', customerId: ID, lines: [{ productId: ID, quantity: 1 }] } };
const routes = writeRoutes();
const call = (token: string, method: Method, p: string, body: object = {}) => request(app)[method](`/api/v1${p.replace(/:\w+/g, ID)}`).set(authed(token)).send(body);
let none: string, viewer: string, invoicesOnly: string, both: string;

beforeAll(async () => {
  await setupDb();
  const c = await makeCompany('RBAC', 'admin@rbac.test');
  const as = async (email: string, perms: string[]) => { await makeUser(c.companyId, email, perms); return (await login(email)).token; };
  none = await as('aucun@rbac.test', []);
  viewer = await as('lecteur@rbac.test', ALL_PERMISSIONS.filter((p) => p.endsWith(':view')));
  invoicesOnly = await as('facturier@rbac.test', ['invoices:view', 'invoices:create']);
  both = await as('facturier-bl@rbac.test', ['invoices:view', 'invoices:create', 'deliveryNotes:view']);
});
afterAll(teardownDb);

describe('routes d’écriture', () => {
  it('la découverte couvre bien l’ERP', () => { expect(routes.length).toBeGreaterThan(200); });
  for (const r of routes) {
    it(`${r.method.toUpperCase()} ${r.path} : refusé sans permission${READ_ONLY_POSTS.has(r.path) ? '' : ' et en lecture seule'}`, async () => {
      expect((await call(none, r.method, r.path, BODIES[r.path])).status).toBe(403);
      if (!READ_ONLY_POSTS.has(r.path)) expect((await call(viewer, r.method, r.path, BODIES[r.path])).status).toBe(403);
    });
  }
  it('sans jeton : 401', async () => {
    expect((await request(app).post('/api/v1/invoices/from-delivery-notes').send({})).status).toBe(401);
  });
});

describe('facturation depuis des bons de livraison', () => {
  const body = { deliveryNoteIds: [ID] };
  it.each(['/invoices/from-delivery-notes', '/invoices/from-delivery-notes/preview'])('%s exige aussi la consultation des BL', async (p) => {
    expect((await call(invoicesOnly, 'post', p, body)).status).toBe(403);
    expect((await call(both, 'post', p, body)).status).not.toBe(403);
  });
  it('la liste des BL facturables exige les deux droits', async () => {
    const get = (t: string) => request(app).get('/api/v1/invoices/billable-deliveries').set(authed(t));
    expect((await get(invoicesOnly)).status).toBe(403);
    expect((await get(both)).status).toBe(200);
  });
});
