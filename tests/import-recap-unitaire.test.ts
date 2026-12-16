/** Récapitulatif du coût de revient unitaire d'une ligne de dossier d'importation. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, type LCtx } from './sales.helpers.js';
import { StockMovement } from '../src/models/logistics.model.js';
import { Product } from '../src/models/product.model.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let seq = 0;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const TND = (n: number) => Math.round(n * 1000);
const product = async () => ok(await A.j.post('/products', { reference: `RC${++seq}`, name: `Article récap ${seq}`, unitId: A.unitId, vatRateCode: 'T19', purchasePriceMinor: 1000, salePriceMinor: TND(900) }), 201).id as string;
const view = async (id: string) => ok(await A.j.get(`/imports/${id}/dossier`));
const details = async (id: string) => Promise.all(((await view(id)).lines as Any[]).map(async (l) => ok(await A.j.get(`/imports/${id}/cost-lines/${l.key}`)) as Any)) as Promise<[Any, ...Any[]]>;

interface Opt { lines: { quantity: number; unitPriceMinor: number }[]; value: number; vat?: 'recoverable' | 'capitalized'; declared?: Any; reason?: string; fees?: Any[] }
/** Dossier d'un seul article (une ou plusieurs lignes), reçu, avec frais et dédouanement confirmé. */
async function dossier(o: Opt) {
  const sup = ok(await A.j.post('/suppliers', { currency: 'EUR', name: `Étranger ${++seq}`, taxId: `RC-${seq}`, isForeign: true }), 201).id as string;
  const p = await product();
  const f = ok(await A.j.post('/imports', { supplierId: sup, currency: 'EUR', exchangeRate: 3.5, lines: o.lines.map((l) => ({ ...l, productId: p })) }), 201);
  for (const l of o.lines) {
    const d = ok(await A.j.post('/purchase-invoices', { supplierId: sup, supplierInvoiceNumber: `RC-${++seq}`, exchangeRate: 3.5, importDossierId: f.id, lines: [{ ...l, productId: p, vatCode: 'T19' }] }), 201);
    const inv = ok(await A.j.post(`/purchase-invoices/${d.id}/validate`));
    const r = ok(await A.j.post('/goods-receipts', { warehouseId: A.w1, purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: l.quantity }] }), 201); ok(await A.j.post(`/goods-receipts/${r.id}/validate`));
  }
  for (const fee of o.fees ?? []) ok(await A.j.post(`/imports/${f.id}/charges`, { currency: 'TND', justification: 'Quittance', allocation: 'value', ...fee }), 201);
  const dl = ok(await A.j.get(`/imports/${f.id}/customs`)).lines as Any[];
  ok(await A.j.post(`/imports/${f.id}/customs/confirm`, { totalValueMinor: TND(o.value), lines: dl.map((l) => ({ lineId: l.lineId, ddPct: 0, fodecPct: 1, tvaPct: 7, rpdPct: 3 })), vatTreatment: o.vat ?? 'recoverable', ...(o.declared && { declared: o.declared, reason: o.reason }), acknowledge: ['EXISTING_DUTY_FEES'] }), 201);
  return { id: f.id as string, p };
}
const FEES = [{ type: 'forwarder', label: 'Transitaire', amountMinor: TND(17.76) }, { type: 'storage', label: 'Magasinage', amountMinor: TND(12) }, { type: 'freight', label: 'Transport international', amountMinor: TND(120) }, { type: 'local_transport', label: 'Transport local', amountMinor: TND(25) }];
const tax = (d: Any, key: string) => d.recap.taxes.find((r: Any) => r.key === key);

beforeAll(async () => { await setupDb(); A = await logisticsCompany('Récap', 'admin@recap.test'); B = await logisticsCompany('Autre récap', 'admin@autrerecap.test'); });
afterAll(teardownDb);

describe('récapitulatif du coût de revient unitaire', () => {
  it('exemple du client, une unité : 283,408 HT et 291,521 TTC au millime', async () => {
    const [d] = await details((await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }], value: 114.75, fees: FEES })).id);
    const r = d.recap;
    expect(r.purchase).toMatchObject({ unitPriceMinor: 2500, unitMinor: TND(87.5) });
    expect(r.customsBase.unitMinor).toBe(TND(114.75));
    expect(['dd', 'fodec', 'tva', 'rpd'].map((k) => tax(d, k).unitMinor)).toEqual([0, 1148, 8113, 20_000]);
    expect(tax(d, 'dd').rate).toBe('0 %');
    expect(['fodec', 'tva', 'rpd'].map((k) => tax(d, k).rate)).toEqual(['1 %', '7 %', '3 %']);
    expect(r.totals.duties.unitMinor).toBe(TND(29.261));
    expect(r.fees.map((x: Any) => x.unitMinor).sort((a: number, b: number) => a - b)).toEqual([12_000, 17_760, 25_000, 120_000]);
    expect(r.totals.fees.unitMinor).toBe(TND(174.76));
    expect(r.totals.costHt.unitMinor).toBe(TND(283.408));
    expect(r.totals.recoverable.unitMinor).toBe(TND(8.113));
    expect(r.totals.costTtc.unitMinor).toBe(TND(291.521));
    expect(r.unitRoundingMinor).toBe(0);
  });

  it('cinq unités : division de la ligne, minimum RPD non réappliqué par unité, arrondi affiché', async () => {
    const [d] = await details((await dossier({ lines: [{ quantity: 5, unitPriceMinor: 2500 }], value: 573.75, fees: FEES })).id);
    expect(tax(d, 'rpd')).toMatchObject({ lineMinor: TND(20), unitMinor: TND(4) });
    for (const x of [...d.recap.taxes, ...d.recap.fees]) expect(x.unitMinor).toBe(Math.round(x.lineMinor / 5));
    const inCost = [...d.recap.taxes, ...d.recap.fees].filter((x: Any) => x.treatment === 'capitalized');
    expect(d.recap.purchase.unitMinor + inCost.reduce((s: number, x: Any) => s + x.unitMinor, 0) + d.recap.unitRoundingMinor).toBe(d.line.unitMinor);
    expect(d.recap.totals.costHt).toEqual({ lineMinor: d.line.totalMinor, unitMinor: d.line.unitMinor });
  });

  it('même article, deux réceptions à prix différents : chaque ligne garde ses montants, conformes au tableau et au dédouanement', async () => {
    const f = await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }, { quantity: 2, unitPriceMinor: 10_000 }], value: 787.5, fees: FEES });
    const ds = await details(f.id); const table = (await view(f.id)).lines as Any[];
    expect(ds.map((d) => d.recap.purchase.unitPriceMinor)).toEqual([2500, 10_000]);
    ds.forEach((d, i) => {
      expect(d.recap.totals.costHt).toEqual({ lineMinor: table[i]!.totalMinor, unitMinor: table[i]!.unitMinor });
      expect(d.recap.totals.duties.lineMinor).toBe(table[i]!.dutiesTotalMinor);
      expect(d.recap.totals.dutiesRecoverable.lineMinor).toBe(table[i]!.dutiesRecoverableMinor);
      expect(d.recap.totals.duties.lineMinor).toBe(d.customs.lines.find((l: Any) => l.linked).totalMinor);
    });
  });

  it('TVA non récupérable : incorporée, HT = TTC', async () => {
    const [d] = await details((await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }], value: 114.75, vat: 'capitalized', fees: FEES })).id);
    expect(tax(d, 'tva').treatment).toBe('capitalized');
    expect(d.recap.totals.recoverable.unitMinor).toBe(0);
    expect(d.recap.totals.costTtc.unitMinor).toBe(d.recap.totals.costHt.unitMinor);
    expect(d.recap.totals.costHt.unitMinor).toBe(TND(291.521));
  });

  it('montant confirmé manuellement : montant retenu, calcul et justification', async () => {
    const [d] = await details((await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }], value: 114.75, declared: { rpd: TND(25) }, reason: 'Quittance douane n° 12' })).id);
    expect(tax(d, 'rpd')).toMatchObject({ unitMinor: TND(25), adjustment: { calculatedMinor: TND(20), retainedMinor: TND(25), reason: 'Quittance douane n° 12' } });
  });

  it('frais direct incorporé et frais non incorporable séparé, hors coût', async () => {
    const f = await dossier({ lines: [{ quantity: 2, unitPriceMinor: 2500 }], value: 229.5 });
    ok(await A.j.post(`/imports/${f.id}/charges`, { type: 'handling', amountMinor: TND(30), currency: 'TND', allocation: 'direct', direct: { productId: f.p }, justification: 'Bon' }), 201);
    ok(await A.j.post(`/imports/${f.id}/charges`, { type: 'other', label: 'Pénalité', amountMinor: TND(50), currency: 'TND', allocation: 'value', treatment: 'excluded', justification: 'Avis' }), 201);
    const [d] = await details(f.id);
    expect(d.recap.fees).toEqual([expect.objectContaining({ rate: 'Affectation directe', lineMinor: TND(30), unitMinor: TND(15) })]);
    expect(d.recap.outside).toEqual([expect.objectContaining({ label: 'Pénalité', treatment: 'excluded', lineMinor: TND(50), unitMinor: TND(25) })]);
    expect(d.recap.totals.costTtc.lineMinor).toBe(d.line.totalMinor + tax(d, 'tva').lineMinor);
  });

  it('dossier finalisé : valeurs figées, ni stock ni CMP modifiés par la consultation', async () => {
    const f = await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }], value: 114.75, fees: FEES });
    const [before] = await details(f.id); expect(before.basis).toBe('provisional');
    ok(await A.j.post(`/imports/${f.id}/finalize`, { acknowledge: (await view(f.id)).warnings.map((w: Any) => w.code) }), 201);
    await Product.updateOne({ _id: f.p }, { purchasePriceMinor: 999_999, name: 'Renommé' });
    const moves = await StockMovement.countDocuments({}); const cmp = (await Product.findById(f.p).lean())!.costPriceMinor;
    const [after] = await details(f.id);
    expect(after).toMatchObject({ basis: 'final', version: 1 });
    expect(after.recap).toEqual(before.recap);
    expect(await StockMovement.countDocuments({})).toBe(moves);
    expect((await Product.findById(f.p).lean())!.costPriceMinor).toBe(cmp);
  });

  it('permissions et isolation multi-société', async () => {
    const f = await dossier({ lines: [{ quantity: 1, unitPriceMinor: 2500 }], value: 114.75 });
    const key = (await view(f.id)).lines[0].key;
    await makeUser(A.companyId, 'sanscout@recap.test', ['imports:view']);
    expect((await J((await login('sanscout@recap.test')).token).get(`/imports/${f.id}/cost-lines/${key}`)).status).toBe(403);
    expect((await B.j.get(`/imports/${f.id}/cost-lines/${key}`)).status).toBe(404);
  });
});
