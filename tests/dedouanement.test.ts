import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, type LCtx } from './sales.helpers.js';
import { ImportFile, StockMovement } from '../src/models/logistics.model.js';
import { Supplier } from '../src/models/supplier.model.js';
import { Product } from '../src/models/product.model.js';
import { AuditLog } from '../src/models/audit-log.model.js';
import { ImportFinalization } from '../src/models/costing.model.js';
import { computeCustoms, type CustomsInput } from '../src/modules/imports/customs.calc.js';

/** Fichier de référence « coût de revient 1401269271 » : [montant EUR, DD, FODEC, TVA] ; RPD 3 %, minimum 20 DT. */
const ROWS: [number, number, number, number][] = [[35, 15, 1, 19], [10740.6, 0, 0, 7], [2699.44, 0, 0, 19], [30.91, 0, 1, 19], [132.57, 15, 0, 19], [13.16, 30, 1, 19], [310.32, 0, 0, 7], [1923.01, 0, 0, 7], [289.56, 0, 0, 7]];
/** Montants « PFN » portés par la déclaration 104967 pour les mêmes articles. */
const DECLARED_PFN = [35, 10748.58, 2701.45, 30.93, 132.67, 13.17, 310.55, 1924.44, 289.78];
const VALUE = 65_383_925; const EUR = (x: number) => Math.round(x * 100); const DT = (x: number) => x / 1000;
const inputs = (amounts: number[]): CustomsInput[] => ROWS.map(([, dd, fodec, tva], i) => ({ key: String(i), label: `L${i + 1}`, position: i + 1, amountMinor: EUR(amounts[i]!), ddPct: dd, fodecPct: fodec, tvaPct: tva, rpdPct: 3 }));

describe('Calcul de dédouanement (formules)', () => {
  it('fichier Excel : bases, DD, FODEC, TVA et RPD à 2 millimes près', () => {
    const r = computeCustoms(inputs(ROWS.map((x) => x[0])), VALUE, EUR(16186.57), 20_000);
    const excel: [number, number, number, number, number][] = [[141.3788, 21.2068, 1.4138, 31.1599, 20], [43385.5094, 0, 0, 3036.9857, 91.1096], [10904.1003, 0, 0, 2071.7791, 62.1534], [124.8577, 0, 1.2486, 23.9602, 20],
      [535.5024, 80.3254, 0, 117.0073, 20], [53.1584, 15.9475, 0.5316, 13.2311, 20], [1253.5046, 0, 0, 87.7453, 20], [7767.794, 0, 0, 543.7456, 20], [1169.6468, 0, 0, 81.8753, 20]];
    r.lines.forEach((l, i) => [l.baseMinor, l.dd, l.fodec, l.tva, l.rpd].forEach((v, k) => expect(Math.abs(DT(v!) - excel[i]![k]!), `ligne ${i + 1} colonne ${k}`).toBeLessThanOrEqual(0.002)));
    // La ligne d'emballage (12 EUR) manque au tableur : l'écart est signalé, jamais réparti en silence
    expect(r.issues.map((x) => x.code)).toContain('UNALLOCATED'); expect(DT(r.unallocatedBaseMinor)).toBeCloseTo(48.473, 2);
    expect(r.totals.baseMinor + r.unallocatedBaseMinor).toBe(VALUE);
  });
  it('déclaration : montants PFN, somme des bases égale à la valeur en douane, totaux de la déclaration', () => {
    const r = computeCustoms(inputs(DECLARED_PFN), VALUE, null, 20_000);
    expect(r.totalForeignMinor).toBe(EUR(16186.57)); expect(r.totals.baseMinor).toBe(VALUE); expect(r.issues).toEqual([]);
    expect(Math.abs(DT(r.totals.dd) - 117.5524)).toBeLessThan(0.01); expect(Math.abs(DT(r.totals.fodec) - 3.1952)).toBeLessThan(0.01);
    expect(Math.abs(DT(r.totals.tva) - 6011.9336)).toBeLessThan(0.01); expect(Math.abs(DT(r.totals.rpd) - 293.3769)).toBeLessThan(0.01);
    expect(r.totals.total).toBe(r.totals.totalExclVat + r.totals.tva);
  });
  it('taux 0 % distinct d’un taux absent ; ligne gratuite sans RPD ; minimum RPD une seule fois par position', () => {
    const line = (key: string, o: Partial<CustomsInput> = {}): CustomsInput => ({ key, label: key, position: 1, amountMinor: 10_000, ddPct: 0, fodecPct: 0, tvaPct: 0, rpdPct: 3, ...o });
    expect(computeCustoms([line('a')], 100_000, null, 20_000).lines[0]).toMatchObject({ dd: 0, tva: 0, rpd: 20_000, total: 20_000 });
    const missing = computeCustoms([line('a', { ddPct: null })], 100_000, null, 20_000); expect(missing.complete).toBe(false); expect(missing.lines[0]!.total).toBeNull();
    const free = computeCustoms([line('a'), line('b', { position: 2, amountMinor: 0 })], 100_000, null, 20_000); expect(free.lines[1]!.rpd).toBe(0); expect(free.issues.map((x) => x.code)).toContain('NO_CUSTOMS_AMOUNT');
    expect(computeCustoms([line('a'), line('b')], 100_000, null, 20_000).totals.rpd).toBe(20_000);
    expect(computeCustoms([line('a'), line('b', { position: 2 })], 100_000, null, 20_000).totals.rpd).toBe(40_000);
    expect(computeCustoms([line('a', { tvaPct: 19 })], 10_000_000, null, 20_000).totals.rpd).toBe(57_000); // au-dessus du minimum : 1 900 × 3 %
    expect(computeCustoms([line('a')], 100_000, 5_000, 20_000).issues.map((x) => x.code)).toContain('OVERALLOCATED');
  });
});

let A: LCtx, B: LCtx; let P: string, Q: string;
beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Alpha', 'admin@a.test'); B = await logisticsCompany('Beta', 'admin@b.test'); P = A.products.a19; Q = A.products.b13;
  await A.j.post('/exchange-rates', { currency: 'EUR', date: '2020-01-01', rate: 3.4 });
  await Product.updateOne({ _id: P }, { $set: { customs: { ddPct: 15, fodecPct: 1, rpdPct: 3, tnHsCode: '82053000002' }, packaging: { netWeightKg: 100, grossWeightKg: 110, volumeM3: 0.5 } } });
  await Product.updateOne({ _id: Q }, { $set: { customs: { ddPct: 0, rpdPct: 3 }, packaging: {} } });
});
afterAll(teardownDb);

type R = { status: number; body: any };
const ok = (r: R, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
let seq = 0;
async function dossierFor(lines: object[]) {
  const d = ok(await A.j.post('/purchase-invoices', { supplierId: A.foreignSupplierId, supplierInvoiceNumber: `CD-${++seq}`, lines }), 201);
  const inv = ok(await A.j.post(`/purchase-invoices/${d.id}/validate`));
  const f = ok(await A.j.post('/imports/from-invoice', { purchaseInvoiceId: inv.id, orderDate: '2026-01-15' }), 201);
  return { inv, f };
}
const receive = async (f: any, inv: any, idx: number, quantity: number) => {
  const r = ok(await A.j.post('/goods-receipts', { supplierId: A.foreignSupplierId, warehouseId: A.w1, purchaseInvoiceId: inv.id, importDossierId: f.id, lines: [{ invoiceLineId: inv.lines[idx].id, productId: inv.lines[idx].productId, quantity }] }), 201);
  ok(await A.j.post(`/goods-receipts/${r.id}/validate`)); return r;
};
const customs = async (id: string) => ok(await A.j.get(`/imports/${id}/customs`));
const view = async (id: string) => ok(await A.j.get(`/imports/${id}/dossier`));
const confirm = (id: string, body: object = {}) => A.j.post(`/imports/${id}/customs/confirm`, { vatTreatment: 'recoverable', ...body });
const costOf = async (id: string) => (await Product.findById(id).lean())!.costPriceMinor ?? 0;

describe('Dossier : poids, taux, calcul, frais et finalisation', () => {
  it('poids, volume et taux repris de l’article ; saisie du dossier conservée et fiche article intacte', async () => {
    const { f } = await dossierFor([{ productId: P, quantity: 5, unitPriceMinor: 2_500 }, { productId: Q, quantity: 2, unitPriceMinor: 10_000 }]);
    let v = await view(f.id);
    expect(v.shipment[0]).toMatchObject({ quantity: 5, unitNetWeightKg: 100, unitGrossWeightKg: 110, unitVolumeM3: 0.5 }); expect(v.shipment[1].unitNetWeightKg).toBeNull();
    let c = await customs(f.id);
    expect(c.lines[0]).toMatchObject({ ddPct: 15, fodecPct: 1, rpdPct: 3, tnHsCode: '82053000002' }); expect(c.lines[0].tvaPct).toBe(19);
    expect(c.lines[1]).toMatchObject({ ddPct: 0, fodecPct: null }); expect(c.status).toBe('incomplete');
    // La fiche article change : le dossier garde son instantané
    await Product.updateOne({ _id: P }, { $set: { 'customs.ddPct': 40, 'packaging.netWeightKg': 999 } });
    expect((await customs(f.id)).lines[0].ddPct).toBe(15); expect((await view(f.id)).shipment[0].unitNetWeightKg).toBe(100);
    ok(await A.j.put(`/imports/${f.id}/shipment`, { items: [{ productId: P, unitNetWeightKg: 101, unitGrossWeightKg: 111, unitVolumeM3: 0.6 }] }));
    c = ok(await A.j.put(`/imports/${f.id}/customs`, { lines: [{ lineId: c.lines[0].lineId, ddPct: 20 }, { lineId: c.lines[1].lineId, fodecPct: 0 }] }));
    expect(c.lines[0].ddPct).toBe(20); expect(c.lines[1].fodecPct).toBe(0);
    v = await view(f.id); expect(v.shipment[0]).toMatchObject({ unitNetWeightKg: 101, unitVolumeM3: 0.6 });
    expect((await Product.findById(P).lean())!.customs!.ddPct).toBe(40);
    await Product.updateOne({ _id: P }, { $set: { 'customs.ddPct': 15, 'packaging.netWeightKg': 100 } });
    expect(await AuditLog.exists({ resource: 'import-file', resourceId: f.id, action: 'save-customs' })).toBeTruthy();
    expect((await A.j.put(`/imports/${f.id}/customs`, { revision: 0, totalValueMinor: 1 })).status, 'saisie périmée').toBe(409);
  });

  it('confirmation : frais créés une seule fois, TVA récupérable hors coût, rien en stock ni en dette ; finalisation figée', async () => {
    // Même article sur deux lignes de facture à des prix différents, réceptions séparées
    const { f, inv } = await dossierFor([{ productId: P, quantity: 1, unitPriceMinor: 2_500 }, { productId: P, quantity: 2, unitPriceMinor: 10_000 }]);
    await receive(f, inv, 0, 1); await receive(f, inv, 1, 2);
    const movements = await StockMovement.countDocuments({ companyId: A.companyId }); const debt = (await Supplier.findById(A.foreignSupplierId))!.balanceMinor; const cmp = await costOf(P);
    const c = ok(await A.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 900_000 }));
    expect(c.lines.map((l: any) => l.baseMinor)).toEqual([100_000, 800_000]); expect(c.status).toBe('computed');
    expect((await view(f.id)).warnings.map((w: any) => w.code)).toContain('CUSTOMS_NOT_CONFIRMED');
    expect((await A.j.post(`/imports/${f.id}/customs/confirm`, {})).status, 'TVA : traitement à préciser').toBe(422);
    const done = ok(await confirm(f.id), 201); expect(done.status).toBe('confirmed');
    const t = done.totals; // DD 15 % = 135 000 ; FODEC 1 % = 9 000 ; TVA 19 % ; RPD : minimum par ligne
    expect(t).toMatchObject({ dd: 135_000, fodec: 9_000, tva: 198_360 }); expect(t.rpd).toBe(40_000);
    ok(await confirm(f.id), 201);
    let v = await view(f.id);
    expect(v.fees.map((x: any) => [x.type, x.amountBaseMinor, x.treatment])).toEqual([['customs_duty', 135_000, 'capitalized'], ['tax', 9_000, 'capitalized'], ['vat', 198_360, 'recoverable'], ['customs_fees', 40_000, 'capitalized']]);
    expect(v.summary.feesMinor).toBe(135_000 + 9_000 + 40_000); expect(v.summary.recoverableMinor).toBe(198_360);
    expect(await StockMovement.countDocuments({ companyId: A.companyId })).toBe(movements); expect((await Supplier.findById(A.foreignSupplierId))!.balanceMinor).toBe(debt); expect(await costOf(P)).toBe(cmp);
    expect((await A.j.del(`/imports/${f.id}/charges/${v.fees[0].id}`)).status, 'frais issu du calcul').toBe(409);
    // Magasinage et transitaire répartis selon la valeur douanière
    for (const type of ['storage', 'forwarder']) ok(await A.j.post(`/imports/${f.id}/charges`, { type, amountMinor: 90_000, currency: 'TND', allocation: 'customs_value', justification: 'facture' }), 201);
    v = await view(f.id); expect(v.lines.map((l: any) => l.sharedMinor).reduce((a: number, b: number) => a + b)).toBeGreaterThanOrEqual(180_000);
    const s = (await customs(f.id)).simulation;
    expect(s.lines.map((l: any) => l.storageMinor)).toEqual([10_000, 80_000]);
    expect(s.totals.costExclVatMinor).toBe(900_000 + 135_000 + 9_000 + 40_000 + 180_000); expect(s.totals.costInclVatMinor).toBe(s.totals.costExclVatMinor + 198_360);
    // Modification après confirmation : à vérifier, finalisation bloquée jusqu'à nouvelle confirmation
    expect(ok(await A.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 1_800_000 })).status).toBe('to_check');
    expect((await A.j.post(`/imports/${f.id}/finalize`, {})).body).toMatchObject({ error: { code: 'FINALIZATION_BLOCKED' } });
    ok(await A.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 900_000 }));
    v = await view(f.id);
    ok(await A.j.post(`/imports/${f.id}/finalize`, { acknowledge: v.warnings.map((w: any) => w.code) }), 201);
    v = await view(f.id); expect(v.status).toBe('finalized');
    // CMP : droits et frais admissibles seulement, jamais la TVA récupérable ni la valeur en douane
    expect(v.summary.totalMinor).toBe(v.summary.purchaseMinor + 135_000 + 9_000 + 40_000 + 180_000);
    expect((await ImportFinalization.findOne({ importFileId: f.id }).lean())!.customs).toBeTruthy();
    await Product.updateOne({ _id: P }, { $set: { 'customs.ddPct': 99 } });
    const after = await customs(f.id); expect(after.frozen).toBe(true); expect(after.lines[0].ddPct).toBe(15);
    expect((await A.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 1 })).status).toBe(409); expect((await confirm(f.id)).status).toBe(409);
    await Product.updateOne({ _id: P }, { $set: { 'customs.ddPct': 15 } });
  });

  it('montant réel différent : motif exigé, calculé et confirmé conservés ; frais de douane déjà saisis à acquitter', async () => {
    const { f } = await dossierFor([{ productId: P, quantity: 1, unitPriceMinor: 10_000 }]);
    ok(await A.j.post(`/imports/${f.id}/charges`, { type: 'customs_duty', amountMinor: 5_000, currency: 'TND', justification: 'quittance' }), 201);
    ok(await A.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 100_000, declared: { dd: 16_000 } }));
    expect((await confirm(f.id)).body.error.code).toBe('REASON_REQUIRED');
    expect((await confirm(f.id, { reason: 'quittance 55' })).body.error.code).toBe('WARNINGS_NOT_ACKNOWLEDGED');
    const done = ok(await confirm(f.id, { reason: 'quittance 55', acknowledge: ['EXISTING_DUTY_FEES'] }), 201);
    expect(done.confirmation).toMatchObject({ calculated: { dd: 15_000 }, amounts: { dd: 16_000 }, reason: 'quittance 55', userName: expect.any(String) });
    expect(done.comparison[0]).toMatchObject({ calculatedMinor: 15_000, declaredMinor: 16_000, gapMinor: 1_000 });
  });

  it('permissions et sociétés', async () => {
    const { f } = await dossierFor([{ productId: P, quantity: 1, unitPriceMinor: 100 }]);
    expect((await B.j.get(`/imports/${f.id}/customs`)).status).toBe(404);
    expect((await B.j.put(`/imports/${f.id}/customs`, { totalValueMinor: 1 })).status).toBe(404);
    await makeUser(A.companyId, 'lecteur@a.test', ['imports:view']); const j = J((await login('lecteur@a.test')).token);
    expect((await j.get(`/imports/${f.id}/customs`)).status).toBe(200);
    expect((await j.put(`/imports/${f.id}/customs`, { totalValueMinor: 1 })).status).toBe(403);
    expect((await j.post(`/imports/${f.id}/customs/confirm`, {})).status).toBe(403);
    expect((await ImportFile.findById(f.id).lean())!.customsCalc?.totalValueMinor ?? null).toBeNull();
  });
});
