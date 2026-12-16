/** Cohérence entre le calcul de dédouanement et la colonne « Droits et taxes » du coût de revient. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupDb, teardownDb } from './helpers.js';
import { logisticsCompany, type LCtx } from './sales.helpers.js';
import { ImportFile, StockMovement } from '../src/models/logistics.model.js';
import { computeLanded, type CostFee, type CostItem } from '../src/modules/imports/landed.calc.js';

type Any = Record<string, any>;
let A: LCtx; let seq = 0;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const TND = (n: number) => Math.round(n * 1000);
const product = async () => ok(await A.j.post('/products', { reference: `DT${++seq}`, name: `Article taxe ${seq}`, unitId: A.unitId, vatRateCode: 'T19', purchasePriceMinor: 1000, salePriceMinor: TND(900) }), 201).id as string;
const view = async (id: string) => ok(await A.j.get(`/imports/${id}/dossier`));

/** Un article sur deux lignes (1 × 25 € et 2 × 100 €) et un second article à d'autres taux, reçus puis dédouanés. */
async function dossier(vatTreatment: 'recoverable' | 'capitalized') {
  const sup = ok(await A.j.post('/suppliers', { currency: 'EUR', name: `Étranger ${++seq}`, taxId: `DT-${seq}`, isForeign: true }), 201).id as string;
  const p1 = await product(); const p2 = await product();
  const wanted = [{ productId: p1, quantity: 1, unitPriceMinor: 2500 }, { productId: p1, quantity: 2, unitPriceMinor: 10_000 }, { productId: p2, quantity: 3, unitPriceMinor: 5000 }];
  const f = ok(await A.j.post('/imports', { supplierId: sup, currency: 'EUR', exchangeRate: 3.5, lines: wanted }), 201);
  for (const l of wanted) {
    const d = ok(await A.j.post('/purchase-invoices', { supplierId: sup, supplierInvoiceNumber: `DT-${++seq}`, exchangeRate: 3.5, importDossierId: f.id, lines: [{ ...l, vatCode: 'T19' }] }), 201);
    const inv = ok(await A.j.post(`/purchase-invoices/${d.id}/validate`));
    const r = ok(await A.j.post('/goods-receipts', { warehouseId: A.w1, purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: l.quantity }] }), 201); ok(await A.j.post(`/goods-receipts/${r.id}/validate`));
  }
  const dl = ok(await A.j.get(`/imports/${f.id}/customs`)).lines as Any[];
  const rate = [10, 10, 30];
  ok(await A.j.post(`/imports/${f.id}/customs/confirm`, { totalValueMinor: TND(1400), lines: dl.map((l, i) => ({ lineId: l.lineId, ddPct: rate[i], fodecPct: 1, tvaPct: 19, rpdPct: 3 })), vatTreatment, acknowledge: ['EXISTING_DUTY_FEES'] }), 201);
  const doc = (await ImportFile.findById(f.id).lean())!;
  return { id: f.id as string, p1, p2, customs: (doc.customsCalc as Any).confirmed.lines as Any[] };
}

beforeAll(async () => { await setupDb(); A = await logisticsCompany('Taxes', 'admin@taxes.test'); });
afterAll(teardownDb);

describe('droits et taxes : dédouanement → coût de revient', () => {
  it('TVA récupérable : chaque ligne reçue porte DD + FODEC + RPD de SA ligne de dédouanement, au millime', async () => {
    const d = await dossier('recoverable'); const lines = (await view(d.id)).lines as Any[];
    expect(lines).toHaveLength(3);
    lines.forEach((l, i) => {
      const c = d.customs[i]!;
      expect(l.dutiesIncorporatedMinor).toBe(c.dd + c.fodec + c.rpd);
      expect(l.dutiesRecoverableMinor).toBe(c.tva);
      expect(l.dutiesTotalMinor).toBe(c.total);
      expect(l.totalMinor).toBe(l.purchaseMinor + l.directMinor + l.sharedShownMinor + l.dutiesIncorporatedMinor);
    });
  });

  it('TVA incorporée : le total de la ligne de dédouanement entre entièrement dans le coût', async () => {
    const d = await dossier('capitalized'); const lines = (await view(d.id)).lines as Any[];
    lines.forEach((l, i) => { expect(l.dutiesIncorporatedMinor).toBe(d.customs[i]!.total); expect(l.dutiesRecoverableMinor).toBe(0); });
    expect(lines.reduce((s, l) => s + l.totalMinor - l.purchaseMinor, 0)).toBe(d.customs.reduce((s, c) => s + c.total, 0));
  });

  it('finalisé : mêmes montants, figés ; la consultation ne crée aucun mouvement', async () => {
    const d = await dossier('recoverable'); const before = (await view(d.id));
    ok(await A.j.post(`/imports/${d.id}/finalize`, { acknowledge: before.warnings.map((w: Any) => w.code) }), 201);
    const moves = await StockMovement.countDocuments({});
    const after = (await view(d.id)).lines as Any[];
    expect(await StockMovement.countDocuments({})).toBe(moves);
    after.forEach((l, i) => { expect(l.finalizedTotalMinor).toBe(before.lines[i].totalMinor); expect(l.totalMinor).toBe(before.lines[i].totalMinor); });
  });

  it('régularisation d’un frais tardif : droits par ligne inchangés, version 1 préservée, seul l’écart va au stock et au CMP', async () => {
    const d = await dossier('recoverable'); const v0 = await view(d.id);
    ok(await A.j.post(`/imports/${d.id}/finalize`, { acknowledge: v0.warnings.map((w: Any) => w.code) }), 201);
    const v1 = ok(await A.j.get(`/imports/${d.id}/finalizations/1`));
    const value = async () => (await A.j.get(`/stock/levels?productId=${d.p2}&warehouseId=${A.w1}`)).body.items[0].valueMinor as number;
    const before = await value();
    ok(await A.j.post(`/imports/${d.id}/charges`, { type: 'storage', amountMinor: TND(90), currency: 'TND', allocation: 'quantity', justification: 'Facture tardive' }), 201);
    const pending = await view(d.id);
    expect(await value()).toBe(before);
    ok(await A.j.post(`/imports/${d.id}/adjust`, { acknowledge: pending.warnings.map((w: Any) => w.code) }), 201);
    expect(await value()).toBe(before + TND(45));
    const after = (await view(d.id)).lines as Any[];
    after.forEach((l, i) => expect(l.dutiesIncorporatedMinor).toBe(v0.lines[i].dutiesIncorporatedMinor));
    expect(ok(await A.j.get(`/imports/${d.id}/finalizations/1`))).toEqual(v1);
  });

  it('droits saisis à la main et répartis par poids : signalés avant finalisation', async () => {
    const d = await dossier('recoverable');
    ok(await A.j.put(`/imports/${d.id}/shipment`, { items: [{ productId: d.p1, unitNetWeightKg: 25 }, { productId: d.p2, unitNetWeightKg: 650 }] }));
    ok(await A.j.post(`/imports/${d.id}/charges`, { type: 'customs_duty', amountMinor: TND(462), currency: 'TND', allocation: 'weight_net', justification: 'Quittance' }), 201);
    const v = await view(d.id);
    expect(v.warnings.some((w: Any) => w.code.startsWith('DUTY_OUTSIDE_CUSTOMS:'))).toBe(true);
    expect(v.dutiesOutsideCustoms).toEqual([expect.objectContaining({ amountBaseMinor: TND(462), methodLabel: 'Poids net' })]);
  });
});

describe('moteur', () => {
  const item = (key: string, productId: string, quantity: number, kg: number, dossierLineId: string | null): CostItem => ({ key, productId, reference: productId, designation: '', unit: 'u', quantity, purchaseMinor: 1000, netWeightKg: kg, serials: [], dossierLineId });
  const items = [item('1', 'A', 1, 25, 'L1'), item('2', 'B', 5, 650, 'L2'), item('3', 'C', 3, 10, 'L3'), item('4', 'A', 2, 25, 'L4')];
  const run = (fee: Partial<CostFee>) => computeLanded(items, [{ id: 'f', category: 'customs_duty', amountBaseMinor: 462_000, method: 'manual', treatment: 'capitalized', ...fee }]).lines.map((l) => l.dutiesMinor);
  it('cas du client : 462 DT par poids net donne exactement les quatre montants de la capture', () => {
    expect(run({ method: 'weight_net' })).toEqual([3443, 447_541, 4131, 6885]);
  });
  it('un frais figé avant la correction (sans détail par ligne) garde exactement son ancienne répartition', () => {
    expect(run({ manual: [{ productId: 'A', amountMinor: 10_328 }, { productId: 'B', amountMinor: 447_541 }, { productId: 'C', amountMinor: 4131 }] })).toEqual([3443, 447_541, 4131, 6885]);
  });
  it('ligne de dédouanement non identifiable sur les réceptions : repli par article, total conservé', () => {
    const loose = items.map((i) => ({ ...i, dossierLineId: null }));
    const r = computeLanded(loose, [{ id: 'f', category: 'customs_duty', amountBaseMinor: 300, method: 'manual', treatment: 'capitalized', manual: [{ productId: 'A', amountMinor: 300 }], manualLines: [{ lineId: 'L1', productId: 'A', amountMinor: 100 }, { lineId: 'L4', productId: 'A', amountMinor: 200 }] }]);
    expect(r.lines.map((l) => l.dutiesMinor)).toEqual([100, 0, 0, 200]);
  });
});
