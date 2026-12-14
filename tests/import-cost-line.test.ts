/** Détail d'une ligne du coût de revient d'un dossier : identification par réception, bases de répartition, douane, lecture seule. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, type LCtx } from './sales.helpers.js';
import { StockMovement } from '../src/models/logistics.model.js';
import { Product } from '../src/models/product.model.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let seq = 0; let file = ''; let p1 = ''; let p2 = '';
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const TND = (n: number) => Math.round(n * 1000);
const product = async (extra: object = {}) => ok(await A.j.post('/products', { reference: `CL${++seq}`, name: `Article ligne ${seq}`, unitId: A.unitId, vatRateCode: 'T19', purchasePriceMinor: 1000, salePriceMinor: TND(900), ...extra }), 201).id as string;
const view = async () => ok(await A.j.get(`/imports/${file}/dossier`));
const detail = async (key: string) => ok(await A.j.get(`/imports/${file}/cost-lines/${key}`));
const all = async () => Promise.all((await view()).lines.map((l: Any) => detail(l.key)));

beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Lignes', 'admin@lignes.test'); B = await logisticsCompany('Autres lignes', 'admin@autreslignes.test');
  const sup = ok(await A.j.post('/suppliers', { currency: 'EUR', name: 'Stürmer', taxId: 'DE-77', isForeign: true }), 201).id as string;
  p1 = await product(); p2 = await product();
  // p1 figure sur deux factures à deux prix différents : deux réceptions
  const f = ok(await A.j.post('/imports', { supplierId: sup, currency: 'EUR', exchangeRate: 3.5, lines: [{ productId: p1, quantity: 1, unitPriceMinor: 2500 }, { productId: p1, quantity: 2, unitPriceMinor: 10_000 }, { productId: p2, quantity: 3, unitPriceMinor: 5000 }] }), 201); file = f.id;
  const receive = async (productId: string, quantity: number, unitPriceMinor: number) => {
    const d = ok(await A.j.post('/purchase-invoices', { supplierId: sup, supplierInvoiceNumber: `CL-${++seq}`, exchangeRate: 3.5, importDossierId: file, lines: [{ productId, quantity, unitPriceMinor, vatCode: 'T19' }] }), 201);
    const inv = ok(await A.j.post(`/purchase-invoices/${d.id}/validate`));
    const r = ok(await A.j.post('/goods-receipts', { warehouseId: A.w1, purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity }] }), 201); ok(await A.j.post(`/goods-receipts/${r.id}/validate`));
  };
  await receive(p1, 1, 2500); await receive(p1, 2, 10_000); await receive(p2, 3, 5000);
  ok(await A.j.put(`/imports/${file}/shipment`, { items: [{ productId: p1, unitNetWeightKg: 10, unitGrossWeightKg: 12, unitVolumeM3: 0.5 }, { productId: p2, unitNetWeightKg: 3, unitGrossWeightKg: 4, unitVolumeM3: 0.1 }] }));
  const fee = async (body: Any) => ok(await A.j.post(`/imports/${file}/charges`, { currency: 'TND', justification: 'Quittance', ...body }), 201);
  await fee({ type: 'freight', amountMinor: TND(100), allocation: 'weight_net' });
  await fee({ type: 'insurance', amountMinor: TND(33.333), allocation: 'value' });
  await fee({ type: 'handling', amountMinor: TND(50), allocation: 'volume' });
  await fee({ type: 'transit', amountMinor: TND(70), allocation: 'quantity' });
  await fee({ type: 'local_transport', amountMinor: TND(20), allocation: 'direct', direct: { productId: p1 } });
  await fee({ type: 'customs_duty', amountMinor: TND(10), allocation: 'value' });
  await fee({ type: 'vat', amountMinor: TND(500), allocation: 'value', treatment: 'recoverable' });
});
afterAll(teardownDb);

describe('détail d’une ligne du coût de revient', () => {
  it('chaque ligne correspond exactement au tableau, même article sur deux réceptions', async () => {
    const lines = (await view()).lines as Any[]; const details = await all();
    expect(lines).toHaveLength(3);
    details.forEach((d, i) => {
      for (const k of ['quantity', 'purchaseMinor', 'directMinor', 'sharedMinor', 'dutiesMinor', 'totalMinor', 'unitMinor']) expect(d.line[k]).toBe(lines[i]![k]);
      const inc = [...d.fees, ...d.duties].reduce((s: number, x: Any) => s + x.shareMinor, 0);
      expect(d.line.purchaseMinor + inc).toBe(d.line.totalMinor);
      expect(d.purchase.receipt.number).toBe(lines[i]!.receiptNumber);
      expect(d.basis).toBe('provisional'); expect(d.version).toBeNull();
    });
    const mine = details.filter((d) => d.line.productId === p1);
    expect(mine.map((d) => d.purchase.unitPriceMinor).sort((a, b) => a - b)).toEqual([2500, 10_000]);
    expect(new Set(mine.map((d) => d.key)).size).toBe(2);
    expect(mine[0].product.quantity).toBe(3); expect(mine[0].product.totalMinor).toBe(mine[0].line.totalMinor + mine[1].line.totalMinor);
    expect(mine[0].product.unitMinor).toBe(Math.round(mine[0].product.totalMinor / 3));
  });

  it('bases de répartition réelles, parts égales au frais et arrondis d’au plus un millime', async () => {
    const details = await all();
    for (const id of details[0]!.fees.map((x: Any) => x.id)) {
      const rows = details.map((d) => [...d.fees, ...d.duties].find((x: Any) => x.id === id)!);
      if (rows[0]!.treatment === 'capitalized') expect(rows.reduce((s, x: Any) => s + x.shareMinor, 0)).toBe(rows[0]!.amountBaseMinor);
      rows.forEach((x: Any) => expect(Math.abs(x.roundingMinor)).toBeLessThanOrEqual(1));
    }
    const by = (m: string) => details[0]!.fees.find((x: Any) => x.method === m)!;
    expect(by('weight_net').basis.total).toBe(10 * 3 + 3 * 3); expect(by('volume').basis.total).toBeCloseTo(1.8); expect(by('quantity').basis.total).toBe(6);
    expect(by('direct').steps.productQuantity).toBe(3); expect(details.reduce((s, d) => s + d.line.directMinor, 0)).toBe(TND(20));
  });

  it('TVA récupérable hors coût, droits incorporés ; poids du dossier distincts de la fiche', async () => {
    const d = (await all())[0];
    const vat = d.duties.find((x: Any) => x.category === 'vat'); expect(vat.shareMinor).toBe(0); expect(vat.treatment).toBe('recoverable');
    expect(d.customs.totals.recoverableMinor).toBe(TND(500)); expect(d.customs.totals.capitalizedMinor).toBe(TND(10)); expect(d.customs.confirmed).toBeNull();
    expect(d.article.dossier.netWeight.unit).toBe(10); expect(d.article.sheet.netWeightKg ?? null).toBeNull();
    expect(d.cmp.cmpMinor).not.toBeNull(); expect(d.cmp.cmpMinor).not.toBe(d.line.unitMinor);
  });

  it('dossier finalisé : version définitive figée, fiche article modifiée sans effet, aucun mouvement à la consultation', async () => {
    const warnings = (await view()).warnings.map((w: Any) => w.code);
    ok(await A.j.post(`/imports/${file}/finalize`, { acknowledge: warnings }), 201);
    const before = await all();
    await Product.updateOne({ _id: p1 }, { name: 'Renommé', 'packaging.netWeightKg': 999 });
    const moves = await StockMovement.countDocuments({});
    const after = await all();
    expect(await StockMovement.countDocuments({})).toBe(moves);
    after.forEach((d, i) => { expect(d.basis).toBe('final'); expect(d.version).toBe(1); expect(d.line).toEqual(before[i]!.line); expect(d.pendingTotalMinor).toBeNull(); expect(d.versions).toHaveLength(1); });
    expect(after[0].article.dossier.netWeight.unit).toBe(10);
  });

  it('dédouanement confirmé : taux et montants par position, RPD minimum perçu une seule fois, TVA hors coût', async () => {
    const sup = ok(await A.j.post('/suppliers', { currency: 'EUR', name: 'Douane', taxId: 'DE-78', isForeign: true }), 201).id as string;
    const p = await product();
    const f = ok(await A.j.post('/imports', { supplierId: sup, currency: 'EUR', exchangeRate: 3.5, lines: [{ productId: p, quantity: 2, unitPriceMinor: 10_000 }] }), 201);
    const dl = (await A.j.get(`/imports/${f.id}/customs`)).body.lines[0].lineId;
    ok(await A.j.post(`/imports/${f.id}/customs/confirm`, { totalValueMinor: TND(700), lines: [{ lineId: dl, ddPct: 10, fodecPct: 1, tvaPct: 19, rpdPct: 0.1 }], vatTreatment: 'recoverable', acknowledge: ['EXISTING_DUTY_FEES'] }), 201);
    const key = (await A.j.get(`/imports/${f.id}/dossier`)).body.lines[0].key;
    const d = ok(await A.j.get(`/imports/${f.id}/cost-lines/${key}`));
    const c = d.customs.lines[0];
    expect([c.baseMinor, c.ddMinor, c.fodecMinor, c.tvaMinor, c.rpdMinor]).toEqual([TND(700), TND(70), TND(7), TND(147.63), TND(20)]);
    expect(c.tvaCheckMinor).toBe(c.tvaMinor); expect(d.basis).toBe('estimated'); expect(d.purchase.receipt).toBeNull();
    expect(d.line.dutiesMinor).toBe(TND(77)); expect(d.line.sharedMinor).toBe(TND(20)); // RPD : colonne « Quote-part » du moteur
    expect(d.customs.totals.lineMinor).toBe(TND(97)); expect(d.duties.find((x: Any) => x.category === 'customs_fees').column).toBe('shared'); expect(d.customs.totals.recoverableMinor).toBe(TND(147.63));
  });

  it('ligne inconnue, droits et isolation multi-société', async () => {
    const key = (await view()).lines[0].key;
    expect((await A.j.get(`/imports/${file}/cost-lines/${p1}`)).status).toBe(404);
    await makeUser(A.companyId, 'imports@lignes.test', ['imports:view']);
    expect((await J((await login('imports@lignes.test')).token).get(`/imports/${file}/cost-lines/${key}`)).status).toBe(403);
    expect((await B.j.get(`/imports/${file}/cost-lines/${key}`)).status).toBe(404);
  });
});
