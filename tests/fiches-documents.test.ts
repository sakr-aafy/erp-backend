import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupDb, teardownDb } from './helpers.js';
import { logisticsCompany, type LCtx } from './sales.helpers.js';
import { partyRef } from '../src/modules/parties/party.ref.js';

let A: LCtx, B: LCtx;
beforeAll(async () => { await setupDb(); A = await logisticsCompany('Alpha', 'admin@a.test'); B = await logisticsCompany('Beta', 'admin@b.test'); });
afterAll(teardownDb);

describe('Fiches de documents : fiche liée', () => {
  it('la lecture d’une commande donne le code et l’existence du fournisseur, sans changer le reste', async () => {
    const o = (await A.j.post('/purchase-orders', { supplierId: A.supplierId, lines: [{ productId: A.products.a19, quantity: 1, unitPriceMinor: 10_000 }] })).body;
    const r = await A.j.get(`/purchase-orders/${o.id}`); expect(r.status).toBe(200);
    expect(r.body.party).toEqual({ available: true, code: expect.stringMatching(/^FR-/) });
    expect(r.body).toMatchObject({ id: o.id, number: o.number, supplierId: A.supplierId });
    expect((await B.j.get(`/purchase-orders/${o.id}`)).status).toBe(404);
  });
  it('isolation : la fiche d’une autre société n’est jamais trouvée', async () => {
    expect(await partyRef('supplier', B.companyId, A.supplierId)).toEqual({ available: false, code: null });
    expect((await partyRef('supplier', A.companyId, A.supplierId)).available).toBe(true);
    expect(await partyRef('customer', A.companyId, null)).toEqual({ available: false, code: null });
  });
});
