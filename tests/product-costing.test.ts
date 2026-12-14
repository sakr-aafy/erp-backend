/** Fiche article : coût de revient réel, CMP et historique (lecture seule, aucune valorisation recalculée). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, stockIn, stockOut, type LCtx } from './sales.helpers.js';
import { StockMovement } from '../src/models/logistics.model.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let seq = 0;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const TND = (n: number) => Math.round(n * 1000);
const product = async (extra: object = {}) => ok(await A.j.post('/products', { reference: `CR${++seq}`, name: `Article coût ${seq}`, unitId: A.unitId, vatRateCode: 'EXO', purchasePriceMinor: 1000, salePriceMinor: TND(500), ...extra }), 201).id as string;
const costing = async (id: string, j = A.j) => ok(await j.get(`/products/${id}/costing`));
const history = async (id: string, j = A.j) => ok(await j.get(`/products/${id}/cost-history`));
const invoice = async (supplierId: string, lines: object[], extra: object = {}) => { const d = ok(await A.j.post('/purchase-invoices', { supplierId, supplierInvoiceNumber: `CR-${++seq}`, lines, ...extra }), 201); return ok(await A.j.post(`/purchase-invoices/${d.id}/validate`)); };
const receive = async (body: Any) => { const d = ok(await A.j.post('/goods-receipts', { warehouseId: A.w1, ...body }), 201); return ok(await A.j.post(`/goods-receipts/${d.id}/validate`)); };

beforeAll(async () => { await setupDb(); A = await logisticsCompany('Coût', 'admin@cout.test'); B = await logisticsCompany('Autre coût', 'admin@autrecout.test'); });
afterAll(teardownDb);

describe('fiche article : coût réel et CMP', () => {
  it('article sans historique : rien d’inventé', async () => {
    const p = await product(); const c = await costing(p);
    expect(c.kind).toBe('product'); expect(c.realCost).toBeNull(); expect(c.provisionalCost).toBeNull();
    expect(c.cmp.qty).toBe(0); expect((await history(p)).total).toBe(0);
  });

  it('article de type service', async () => {
    const s = await product({ kind: 'service' });
    const c = await costing(s); expect(c.kind).toBe('service');
  });

  it('CMP exact : 2 × 363,750 puis 2 × 380,000 → 371,875', async () => {
    const p = await product();
    ok(await stockIn(A, p, 2, TND(363.75)), 201);
    ok(await stockIn(A, p, 2, TND(380)), 201);
    const c = await costing(p);
    expect(c.cmp.qty).toBe(4); expect(c.cmp.valueMinor).toBe(TND(1487.5)); expect(c.cmp.cmpMinor).toBe(TND(371.875));
    expect(c.cmp.byWarehouse).toHaveLength(1);
    expect(c.realCost).toBeNull(); // le CMP n’est jamais présenté comme coût réel
    const h = await history(p); expect(h.total).toBe(2);
    const last = h.items[0]; expect(last.qtyBefore).toBe(2); expect(last.valueBefore).toBe(TND(727.5)); expect(last.valueAfter).toBe(TND(1487.5));
  });

  it('achat local : coût réel définitif depuis la facture et la réception', async () => {
    const p = await product();
    const inv = await invoice(A.supplierId, [{ productId: p, quantity: 3, unitPriceMinor: TND(100), vatCode: 'EXO' }]);
    await receive({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: 3 }] });
    const c = await costing(p);
    expect(c.realCost, JSON.stringify(c)).not.toBeNull();
    expect(c.realCost.unitCostMinor ?? c.realCost.unitMinor).toBe(TND(100));
    expect(c.cmp.cmpMinor).toBe(TND(100));
  });

  it('import : coût provisoire puis définitif après finalisation, liens vers le dossier', async () => {
    const sup = ok(await A.j.post('/suppliers', { currency: 'EUR', name: 'Allemand', taxId: 'DE-9', isForeign: true }), 201).id as string;
    const p = await product();
    const f = ok(await A.j.post('/imports', { supplierId: sup, currency: 'EUR', exchangeRate: 3.4, lines: [{ productId: p, quantity: 2, unitPriceMinor: 500_000 }] }), 201);
    const inv = await invoice(sup, [{ productId: p, quantity: 2, unitPriceMinor: 500_000, vatCode: 'EXO' }], { exchangeRate: 3.4, importDossierId: f.id });
    await receive({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: 2 }] });
    for (const [type, amount] of [['freight', 2000], ['customs_duty', 4000]] as const) ok(await A.j.post(`/imports/${f.id}/charges`, { type, amountMinor: TND(amount), currency: 'TND', justification: 'Quittance jointe' }), 201);
    const before = await costing(p);
    expect(before.realCost).toBeNull(); expect(before.provisionalCost).not.toBeNull();
    const n = await StockMovement.countDocuments({ productId: p });
    const warnings = (await A.j.get(`/imports/${f.id}/dossier`)).body.warnings.map((w: Any) => w.code);
    ok(await A.j.post(`/imports/${f.id}/finalize`, { acknowledge: warnings }), 201);
    const after = await costing(p);
    expect(after.realCost, JSON.stringify(after)).not.toBeNull(); expect(after.provisionalCost).toBeNull();
    expect(JSON.stringify(after.realCost)).toContain(f.id);
    // la finalisation régularise la valeur (mouvement de valeur seulement), la consultation n'en ajoute pas
    await costing(p); await history(p);
    expect(await StockMovement.countDocuments({ productId: p })).toBe(n + (await StockMovement.countDocuments({ productId: p, reason: 'valuation_adjustment' })));
    const h = await history(p); expect(h.items.some((i: Any) => i.costStatus === 'final')).toBe(true);
    expect(after.cmp.cmpMinor).toBe(Math.round(after.realCost.unitCostMinor ?? after.realCost.unitMinor));
  });

  it('lecture seule : aucun mouvement ajouté', async () => {
    const p = await product(); ok(await stockIn(A, p, 1, TND(10)), 201);
    const n = await StockMovement.countDocuments({ productId: p });
    await costing(p); await history(p); await costing(p);
    expect(await StockMovement.countDocuments({ productId: p })).toBe(n);
  });

  it('sortie de stock : le CMP reste, historique sans entrée inventée', async () => {
    const p = await product(); ok(await stockIn(A, p, 4, TND(50)), 201); ok(await stockOut(A, p, 4), 201);
    const c = await costing(p); expect(c.cmp.qty).toBe(0); expect(c.cmp.cmpMinor).toBe(TND(50));
    expect((await history(p)).total).toBe(1);
  });

  it('droits et isolation multi-société', async () => {
    const p = await product(); ok(await stockIn(A, p, 1, TND(10)), 201);
    await makeUser(A.companyId, 'lecteur@cout.test', ['products:view']);
    const lj = J((await login('lecteur@cout.test')).token);
    expect((await lj.get(`/products/${p}/costing`)).status).toBe(403);
    expect((await lj.get(`/products/${p}/cost-history`)).status).toBe(403);
    await makeUser(A.companyId, 'cout@cout.test', ['products:view', 'costCalculation:view']);
    const cj = J((await login('cout@cout.test')).token);
    const c = await costing(p, cj); expect(c.canSeePurchase).toBe(false);
    expect((await B.j.get(`/products/${p}/costing`)).status).toBe(404);
    expect((await B.j.get(`/products/${p}/cost-history`)).status).toBe(404);
  });
});
