/** Liste des articles : prix de vente TTC fourni par le moteur fiscal, recalculé après changement de prix ou de TVA. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupDb, teardownDb } from './helpers.js';
import { salesCompany, type Ctx } from './sales.helpers.js';

let A: Ctx;
beforeAll(async () => { await setupDb(); A = await salesCompany('Alpha', 'admin@ttc.test'); });
afterAll(teardownDb);

const create = async (reference: string, vatRateCode: string, salePriceMinor: number, extra: object = {}) => {
  const r = await A.j.post('/products', { reference, name: `Article ${reference}`, unitId: A.unitId, vatRateCode, salePriceMinor, purchasePriceMinor: 1_000, ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201); return r.body.id as string;
};
const listed = async (reference: string) => (await A.j.get(`/products?q=${reference}`)).body.items.find((p: { reference: string }) => p.reference === reference);

describe('prix de vente TTC dans la liste des articles', () => {
  it.each<[string, string, number, number, object?]>([
    ['TTC-7', 'T7', 400_000, 428_000], ['TTC-19', 'T19', 3_000_000, 3_570_000], ['TTC-SRV', 'T19', 120_000, 142_800, { kind: 'service' }],
    ['TTC-0', 'T0', 250_500, 250_500], ['TTC-EXO', 'EXO', 90_000, 90_000], ['TTC-NUL', 'T19', 0, 0], ['TTC-HAUT', 'T19', 987_654_321_000, 1_175_308_641_990], ['TTC-ARR', 'T7', 3_776_505, 4_040_860],
  ])('%s (%s) : HT %i → TTC %i, sans timbre', async (reference, vat, ht, ttc, extra) => {
    await create(reference, vat, ht, extra);
    expect(await listed(reference)).toMatchObject({ salePriceMinor: ht, saleTtcMinor: ttc });
  });

  it('modification du prix HT puis du taux de TVA : le TTC suit ; le prix HT enregistré n’est pas altéré', async () => {
    const id = await create('TTC-MOD', 'T19', 100_000);
    expect((await A.j.put(`/products/${id}`, { salePriceMinor: 200_000 })).status).toBe(200);
    expect(await listed('TTC-MOD')).toMatchObject({ salePriceMinor: 200_000, saleTtcMinor: 238_000, marginMinor: 199_000 });
    expect((await A.j.put(`/products/${id}`, { vatRateCode: 'T7' })).status).toBe(200);
    expect(await listed('TTC-MOD')).toMatchObject({ salePriceMinor: 200_000, saleTtcMinor: 214_000, marginMinor: 199_000 });
  });

  it('le timbre fiscal des documents n’entre jamais dans le prix unitaire', async () => {
    const rule = (await A.j.post('/fiscal/rules', { kind: 'stamp', code: 'TS', effectiveFrom: '2000-01-01', stamp: { amountMinor: 1_000, docTypes: ['invoice'] } })).body;
    expect((await A.j.post(`/fiscal/rules/${rule.id}/validate`)).status).toBe(200);
    await create('TTC-TIMBRE', 'T19', 100_000);
    expect(await listed('TTC-TIMBRE')).toMatchObject({ saleTtcMinor: 119_000 });
  });
});
