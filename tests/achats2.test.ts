/**
 * Mission Achats 2/2 : classification local / import, dossier d'importation, frais et répartitions, coût de revient, fiches
 * machines, marges, régularisation des frais tardifs, rapports, concurrence, migration et droits (scénarios A à L).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, api, costOf, levelOf, logisticsCompany, stockOut, today, type LCtx } from './sales.helpers.js';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseOrder, StockMovement } from '../src/models/logistics.model.js';
import { JournalEntry, SupplierPayment } from '../src/models/finance.model.js';
import { Product, ProductSerial } from '../src/models/product.model.js';
import { Invoice } from '../src/models/sales.model.js';
import { Supplier } from '../src/models/supplier.model.js';
import { computeLanded, type CostFee, type CostItem } from '../src/modules/imports/landed.calc.js';
import { migrateLanded } from '../src/modules/migrations/landed.migration.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let seq = 0;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const refused = (r: { status: number; body: Any }, code: string, status = 409) => { expect(r.status, JSON.stringify(r.body)).toBe(status); expect(r.body.error.code).toBe(code); return r.body; };
const TND = (n: number) => Math.round(n * 1000);
const product = async (extra: object = {}) => ok(await A.j.post('/products', { reference: `I${++seq}`, name: `Importé ${seq}`, unitId: A.unitId, vatRateCode: 'EXO', purchasePriceMinor: 1000, salePriceMinor: TND(30_000), ...extra }), 201).id as string;
const supplier = async (extra: object = {}) => ok(await A.j.post('/suppliers', { currency: 'TND', name: `Partenaire ${++seq}`, taxId: `P2-${seq}`, ...extra }), 201).id as string;
const german = () => supplier({ isForeign: true, currency: 'EUR' });
const eur = (productId: string, quantity: number, unitPriceMinor: number) => ({ productId, quantity, unitPriceMinor, vatCode: 'EXO' });
const dossier = async (supplierId: string, lines: { productId: string; quantity: number; unitPriceMinor: number }[], extra: object = {}) => ok(await A.j.post('/imports', { supplierId, currency: 'EUR', exchangeRate: 3.4, lines, ...extra }), 201);
const invoice = async (supplierId: string, lines: object[], extra: object = {}) => { const d = ok(await A.j.post('/purchase-invoices', { supplierId, supplierInvoiceNumber: `I2-${++seq}`, lines, ...extra }), 201); return ok(await A.j.post(`/purchase-invoices/${d.id}/validate`)); };
const draftReceipt = (body: Any) => A.j.post('/goods-receipts', { warehouseId: A.w1, ...body });
const receive = async (body: Any) => ok(await A.j.post(`/goods-receipts/${ok(await draftReceipt(body), 201).id}/validate`));
const view = async (id: string) => ok(await A.j.get(`/imports/${id}/dossier`));
const fee = (id: string, body: Any) => A.j.post(`/imports/${id}/charges`, { currency: 'TND', justification: 'Quittance jointe', ...body });
const finalize = (id: string, body: object = {}) => A.j.post(`/imports/${id}/finalize`, body);
/** Finalise en acceptant les anomalies signalées. */
const finalizeAll = async (id: string, path = 'finalize') => ok(await A.j.post(`/imports/${id}/${path}`, { acknowledge: (await view(id)).warnings.map((w: Any) => w.code) }), 201);
const machines = async (query: string) => ok(await A.j.get(`/machines?${query}`)).items as Any[];
const machine = async (serial: string) => ok(await A.j.get(`/machines/${ok(await A.j.get(`/machines/by-serial?serial=${serial}`)).items[0].id}`));
const balance = async (id: string) => (await Supplier.findById(id))!.balanceMinor ?? 0;
const sell = async (productId: string, serials: string[] | undefined, unitPriceMinor: number, quantity = serials?.length ?? 1) => {
  const note = ok(await A.j.post('/delivery-notes', { customerId: A.customerId, warehouseId: A.w1, lines: [{ productId, quantity, unitPriceMinor, ...(serials && { serials }) }] }), 201); ok(await A.j.post(`/delivery-notes/${note.id}/validate`));
  const inv = ok(await A.j.post('/invoices/from-delivery-notes', { deliveryNoteIds: [note.id] }), 201); return ok(await A.j.post(`/invoices/${inv.id}/validate`));
};
const consistency = async () => {
  const stock = ok(await A.j.get('/stock/consistency')); expect(stock.consistent, JSON.stringify(stock)).toBe(true);
  expect(ok(await A.j.get('/accounting/consistency')).issues).toEqual([]); expect(ok(await A.j.get('/treasury/consistency')).consistent).toBe(true);
};
/** Dossier de référence du cahier des charges : 2 machines, 10 000 EUR à 3,40, 8 000 TND de frais. */
async function referenceCase(prefix: string, finalized = true) {
  const s = await german(); const p = await product({ hasSerial: true, name: `Machine CNC ${prefix}` });
  const f = await dossier(s, [{ productId: p, quantity: 2, unitPriceMinor: 500_000 }], { originCountry: 'Allemagne', customsInfo: { declarationNumber: `DEC-${prefix}` } });
  const inv = await invoice(s, [eur(p, 2, 500_000)], { exchangeRate: 3.4, importDossierId: f.id });
  const rc = await receive({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: 2, serials: [`${prefix}-1`, `${prefix}-2`] }] });
  for (const [type, amount] of [['freight', 2000], ['insurance', 300], ['port', 1200], ['customs_duty', 4000], ['local_transport', 500]] as const) ok(await fee(f.id, { type, amountMinor: TND(amount) }), 201);
  if (finalized) ok(await finalize(f.id), 201);
  return { s, p, f, inv, rc, serials: [`${prefix}-1`, `${prefix}-2`] };
}

beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Import', 'admin@import.test'); B = await logisticsCompany('Autre', 'admin@autre.test');
  await A.j.put('/accounting/settings', { allowExpenseSelfValidation: true });
});
afterAll(teardownDb);

describe('classification local / import', () => {
  it('explicite, reprise du fournisseur (jamais de la devise), filtrable ; un dossier impose l’import', async () => {
    const local = await supplier({ currency: 'EUR' }); const foreign = await supplier({ isForeign: true, currency: 'TND' }); const p = await product();
    const a = ok(await A.j.post('/purchase-orders', { supplierId: local, exchangeRate: 3.3, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201); expect(a.purchaseType).toBe('local');
    const b = ok(await A.j.post('/purchase-orders', { supplierId: foreign, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201); expect(b.purchaseType).toBe('import');
    const c = ok(await A.j.post('/purchase-orders', { supplierId: foreign, purchaseType: 'local', lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201); expect(c.purchaseType).toBe('local');
    expect(ok(await A.j.get(`/purchase-orders?purchaseType=local&supplierId=${foreign}`)).items.map((o: Any) => o.id)).toEqual([c.id]);
    const f = await dossier(foreign, [{ productId: p, quantity: 1, unitPriceMinor: 100 }]); expect(f).toMatchObject({ flow: 2, status: 'draft' });
    refused(await A.j.post('/purchase-orders', { supplierId: foreign, importDossierId: f.id, purchaseType: 'local', lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 'CLASSIFICATION_MISMATCH');
    refused(await A.j.post('/purchase-orders', { supplierId: local, importDossierId: f.id, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 'SUPPLIER_MISMATCH');
    const d = ok(await A.j.post('/purchase-orders', { supplierId: foreign, importDossierId: f.id, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201); expect(d).toMatchObject({ purchaseType: 'import', importDossierId: f.id });
    ok(await A.j.post(`/purchase-orders/${d.id}/confirm`));
    // le document créé depuis la commande hérite du dossier
    const r = ok(await draftReceipt({ purchaseOrderId: d.id, exchangeRate: 3.4, lines: [{ orderLineId: d.lines[0].id, quantity: 1 }] }), 201); expect(r.importDossierId).toBe(f.id);
    ok(await A.j.del(`/goods-receipts/${r.id}`), 204);
  });
});

describe('A — dossier d’importation complet', () => {
  let x: Awaited<ReturnType<typeof referenceCase>>; let movements = 0; let entries = 0;
  it('34 000 d’achat + 8 000 de frais = 42 000, soit 21 000 par machine ; une seule dette, une seule entrée', async () => {
    x = await referenceCase('REF', false);
    const o = await view(x.f.id);
    expect(o.basis).toBe('provisional'); expect(o.summary).toMatchObject({ purchaseMinor: TND(34_000), feesMinor: TND(8000), dutiesMinor: TND(4000), totalMinor: TND(42_000), expectedQty: 2, receivedQty: 2 });
    expect(o.lines[0]).toMatchObject({ quantity: 2, purchaseMinor: TND(34_000), sharedMinor: TND(4000), dutiesMinor: TND(4000), totalMinor: TND(42_000), unitMinor: TND(21_000), originCurrency: 'EUR', originUnitPriceMinor: 500_000 });
    expect(o.documents.invoices.map((i: Any) => i.id)).toEqual([x.inv.id]); expect(o.documents.receipts.map((i: Any) => i.id)).toEqual([x.rc.id]); expect(o.blockers).toEqual([]); expect(o.warnings).toEqual([]);
    expect(await balance(x.s)).toBe(TND(34_000)); expect(await levelOf(A, x.p)).toEqual({ qty: 2, value: TND(34_000) });
    expect((await machine('REF-1')).cost).toMatchObject({ totalMinor: TND(17_000), feesMinor: 0, status: 'provisional' });
    movements = await StockMovement.countDocuments({ companyId: A.companyId, quantity: { $gt: 0 } }); entries = await JournalEntry.countDocuments({ companyId: A.companyId });
  });
  it('finalisation : instantané, valeur du stock corrigée sans entrée physique ni écriture, coût individuel définitif', async () => {
    const r = ok(await finalize(x.f.id), 201);
    expect(r).toMatchObject({ version: 1, kind: 'final', appliedMinor: TND(8000), varianceMinor: 0 });
    expect(await levelOf(A, x.p)).toEqual({ qty: 2, value: TND(42_000) }); expect(await costOf(x.p)).toBe(TND(21_000));
    expect(await StockMovement.countDocuments({ companyId: A.companyId, quantity: { $gt: 0 } })).toBe(movements); expect(await JournalEntry.countDocuments({ companyId: A.companyId })).toBe(entries);
    expect(await PurchaseInvoice.countDocuments({ supplierId: x.s })).toBe(1); expect(await balance(x.s)).toBe(TND(34_000));
    for (const sn of x.serials) { const m = await machine(sn); expect(m.cost).toEqual({ purchaseMinor: TND(17_000), feesMinor: TND(4000), totalMinor: TND(21_000), status: 'final' }); expect(m.importFile.number).toBe(x.f.number); }
    const snap = ok(await A.j.get(`/imports/${x.f.id}/finalizations/1`)); expect(snap.userName).toContain('Admin'); expect(snap.fees).toHaveLength(5); expect(snap.lines[0].totalMinor).toBe(TND(42_000));
    const o = await view(x.f.id); expect(o).toMatchObject({ status: 'finalized', basis: 'final', version: 1, pendingFees: 0 }); expect(o.fees.every((c: Any) => c.locked)).toBe(true);
    await consistency();
  });
  it('paiements au taux réel, change et frais bancaires : affichés à part, jamais dans le coût de revient', async () => {
    const bank = ok(await A.j.post('/treasury/accounts', { code: `B${++seq}`, name: 'Banque import', type: 'bank', openingBalanceMinor: TND(1_000_000) }), 201).id;
    const pay = (body: object) => A.j.post('/supplier-payments', { supplierId: x.s, treasuryAccountId: bank, method: 'transfer', ...body });
    ok(await pay({ amountMinor: 400_000, exchangeRate: 3.5, bankFeesMinor: TND(60), allocations: [{ purchaseInvoiceId: x.inv.id, amountMinor: 400_000 }] }), 201);
    const advance = ok(await pay({ amountMinor: 100_000, exchangeRate: 3.45 }), 201); ok(await A.j.post(`/imports/${x.f.id}/links`, { type: 'payment', documentId: advance.id }), 201);
    const o = await view(x.f.id);
    expect(o.summary.paid).toEqual({ debitedMinor: TND(14_000 + 3450), fxMinor: TND(400), bankFeesMinor: TND(60), advancesAvailableMinor: 100_000 });
    expect(o.summary.byCurrency).toEqual([{ currency: 'EUR', invoicedMinor: 1_000_000, paidMinor: 400_000, dueMinor: 600_000 }]);
    expect(o.summary).toMatchObject({ purchaseMinor: TND(34_000), totalMinor: TND(42_000) }); expect(await levelOf(A, x.p)).toEqual({ qty: 2, value: TND(42_000) });
  });
  it('dossier finalisé protégé : frais figés, plus de document d’achat, ni annulation ni intégration', async () => {
    const o = await view(x.f.id);
    refused(await A.j.del(`/imports/${x.f.id}/charges/${o.fees[0].id}`), 'FEE_LOCKED');
    refused(await A.j.put(`/imports/${x.f.id}/charges/${o.fees[0].id}`, { type: 'freight', amountMinor: 1, currency: 'TND' }), 'FEE_LOCKED');
    refused(await draftReceipt({ supplierId: x.s, importDossierId: x.f.id, exchangeRate: 3.4, lines: [{ productId: x.p, quantity: 1, unitPriceMinor: 100, serials: ['REF-9'] }] }), 'DOSSIER_FINALIZED');
    refused(await A.j.post(`/imports/${x.f.id}/links/remove`, { type: 'receipt', documentId: x.rc.id }), 'DOSSIER_FINALIZED');
    // la valeur d'achat est figée : le rapprochement facture ↔ réception ne se retire plus
    const link = ok(await A.j.get(`/goods-receipts/${x.rc.id}`)).invoiceLinks[0];
    refused(await A.j.post(`/purchase-links/${link.id}/remove`, { reason: 'Après finalisation' }), 'DOSSIER_FINALIZED');
    expect((await A.j.post(`/imports/${x.f.id}/status`, { status: 'cancelled' })).status).toBe(409);
    refused(await A.j.post(`/imports/${x.f.id}/integrate`, { warehouseId: A.w1 }), 'USE_RECEIPTS');
    refused(await finalize(x.f.id), 'ALREADY_FINALIZED');
    refused(await A.j.post(`/imports/${x.f.id}/adjust`, { acknowledge: [] }), 'NOTHING_TO_ADJUST');
  });
});

describe('contrôles avant finalisation et rattachement ultérieur', () => {
  it('sans réception, valeur provisoire ou anomalie non confirmée : aucune finalisation silencieuse', async () => {
    const s = await german(); const p = await product();
    const f = await dossier(s, [{ productId: p, quantity: 10, unitPriceMinor: 10_000 }]);
    let o = await view(f.id); expect(o).toMatchObject({ basis: 'estimated' }); expect(o.summary.purchaseMinor).toBe(TND(3400));
    expect(refused(await finalize(f.id), 'FINALIZATION_BLOCKED', 422).error.details.blockers[0].code).toBe('NO_RECEIPT');
    // réception créée indépendamment puis rattachée
    const rc = await receive({ supplierId: s, exchangeRate: 3.3, lines: [{ productId: p, quantity: 8, unitPriceMinor: 10_000 }] });
    const list = ok(await A.j.get(`/imports/${f.id}/link-candidates?type=receipt`)).items; expect(list.map((x: Any) => x.id)).toEqual([rc.id]);
    o = ok(await A.j.post(`/imports/${f.id}/links`, { type: 'receipt', documentId: rc.id }), 201); expect(o.basis).toBe('provisional'); expect(o.summary.purchaseMinor).toBe(TND(2640));
    refused(await A.j.post(`/imports/${f.id}/links`, { type: 'receipt', documentId: rc.id }), 'ALREADY_ATTACHED');
    const other = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 1 }]); refused(await A.j.post(`/imports/${other.id}/links`, { type: 'receipt', documentId: rc.id }), 'ALREADY_ATTACHED');
    expect(refused(await finalize(f.id), 'FINALIZATION_BLOCKED', 422).error.details.blockers[0].code).toBe('PROVISIONAL_VALUE');
    // facture reçue ensuite au taux comptable : la valeur d'achat devient celle de la facture
    const inv = await invoice(s, [{ ...eur(p, 8, 10_000), receipts: [{ receiptId: rc.id, receiptLineId: rc.lines[0].id, quantity: 8 }] }], { exchangeRate: 3.4 });
    expect(inv.importDossierId).toBe(f.id);
    o = await view(f.id); expect(o.summary.purchaseMinor).toBe(TND(2720)); expect(o.blockers).toEqual([]);
    const codes = o.warnings.map((w: Any) => w.code.split(':')[0]).sort(); expect(codes).toEqual(['NO_FEES', 'QUANTITY_GAP']);
    expect(refused(await finalize(f.id), 'WARNINGS_NOT_ACKNOWLEDGED', 422).error.details.warnings).toHaveLength(2);
    await finalizeAll(f.id); expect(ok(await A.j.get(`/imports/${f.id}/finalizations/1`)).acknowledged).toHaveLength(2);
    await consistency();
  });
  it('un autre fournisseur ne se rattache pas comme marchandise ; un brouillon d’ancien dossier se convertit sans mouvement', async () => {
    const s = await german(); const other = await supplier(); const p = await product();
    const f = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 100 }]);
    const o = ok(await A.j.post('/purchase-orders', { supplierId: other, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201);
    refused(await A.j.post(`/imports/${f.id}/links`, { type: 'order', documentId: o.id }), 'SUPPLIER_MISMATCH');
    const old = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 100 }]); await ImportFile.collection.updateOne({ number: old.number }, { $unset: { flow: '' } });
    refused(await A.j.get(`/imports/${old.id}/dossier`), 'LEGACY_DOSSIER');
    ok(await A.j.post(`/imports/${old.id}/charges`, { type: 'freight', amountMinor: 1000, currency: 'TND' }), 201);
    const before = await StockMovement.countDocuments({}); const up = ok(await A.j.post(`/imports/${old.id}/upgrade`)); expect(up.flow).toBe(2); expect(up.charges).toHaveLength(1); expect(await StockMovement.countDocuments({})).toBe(before);
    expect((await A.j.post(`/imports/${old.id}/upgrade`)).status).toBe(409);
  });
});

describe('B à E — méthodes de répartition', () => {
  const item = (key: string, extra: Partial<CostItem>): CostItem => ({ key, productId: key, reference: key, designation: key, unit: 'pièce', quantity: 1, purchaseMinor: 0, serials: [], ...extra });
  const shares = (items: CostItem[], fee: Partial<CostFee> & { amountBaseMinor: number; method: CostFee['method'] }) => computeLanded(items, [{ id: 'f', category: 'freight', treatment: 'capitalized', ...fee }]);
  const cases: [string, CostItem[], CostFee['method'], number, number[]][] = [
    ['B — valeur', [item('A', { purchaseMinor: TND(10_000) }), item('B', { purchaseMinor: TND(30_000) })], 'value', 4000, [1000, 3000]],
    ['C — quantité', [item('A', { quantity: 2 }), item('B', { quantity: 8 })], 'quantity', 1000, [200, 800]],
    ['D — poids', [item('A', { netWeightKg: 100 }), item('B', { netWeightKg: 300 })], 'weight_net', 800, [200, 600]],
    ['E — volume', [item('A', { volumeM3: 1 }), item('B', { volumeM3: 3 })], 'volume', 1200, [300, 900]],
  ];
  it.each(cases)('%s', (_name, items, method, amount, expected) => {
    const r = shares(items, { amountBaseMinor: TND(amount), method }); expect(r.issues).toEqual([]);
    expect(r.lines.map((l) => l.feesMinor)).toEqual(expected.map(TND)); expect(r.totals.feesMinor).toBe(TND(amount));
  });
  it('reliquats déterministes, unités incompatibles, données manquantes, poids net ≠ brut, affectation directe à une machine', () => {
    const three = ['A', 'B', 'C'].map((k) => item(k, { purchaseMinor: 100 }));
    expect(shares(three, { amountBaseMinor: 100, method: 'value' }).lines.map((l) => l.feesMinor)).toEqual([34, 33, 33]);
    expect(shares([item('A', { unit: 'pièce' }), item('B', { unit: 'mètre' })], { amountBaseMinor: 10, method: 'quantity' }).issues[0]!.code).toBe('UNIT_MIXED');
    const weights = [item('A', { grossWeightKg: 5 }), item('B', { netWeightKg: 2, grossWeightKg: 15 })];
    expect(shares(weights, { amountBaseMinor: 100, method: 'weight_net' }).issues[0]).toMatchObject({ code: 'MISSING_DATA' });
    expect(shares(weights, { amountBaseMinor: 100, method: 'weight_gross' }).lines.map((l) => l.feesMinor)).toEqual([25, 75]);
    const m = shares([item('A', { quantity: 2, purchaseMinor: 1000, serials: ['S1', 'S2'] })], { amountBaseMinor: 101, method: 'direct', direct: { serial: 'S2' } });
    expect(m.lines[0]!.serialCosts.map((s) => s.totalMinor)).toEqual([500, 601]);
  });
  it('par l’API : poids manquant bloquant, données réelles de l’expédition, répartition par quantité entre deux articles', async () => {
    const s = await german(); const a = await product(); const b = await product();
    const f = await dossier(s, [{ productId: a, quantity: 2, unitPriceMinor: 10_000 }, { productId: b, quantity: 8, unitPriceMinor: 10_000 }]);
    const w = ok(await fee(f.id, { type: 'freight', amountMinor: TND(800), allocation: 'weight_net' }), 201); expect(w.charges).toHaveLength(1);
    let o = await view(f.id); expect(o.issues[0].code).toBe('MISSING_DATA'); expect(o.blockers.map((x: Any) => x.code)).toContain('MISSING_DATA');
    ok(await A.j.put(`/imports/${f.id}/shipment`, { items: [{ productId: a, unitNetWeightKg: 50 }, { productId: b, unitNetWeightKg: 37.5 }] }));
    o = await view(f.id); expect(o.issues).toEqual([]); expect(o.lines.map((l: Any) => l.feesMinor)).toEqual([TND(200), TND(600)]);
    ok(await fee(f.id, { type: 'handling', amountMinor: TND(1000), allocation: 'quantity' }), 201);
    expect((await view(f.id)).lines.map((l: Any) => l.feesMinor)).toEqual([TND(400), TND(1400)]);
  });
});

describe('F — répartition manuelle', () => {
  it('exacte acceptée ; total insuffisant, supérieur ou négatif refusé ; pourcentages arrondis sans reliquat', async () => {
    const s = await german(); const a = await product(); const b = await product(); const c = await product();
    const f = await dossier(s, [a, b, c].map((productId) => ({ productId, quantity: 1, unitPriceMinor: 100 })));
    const manual = (amountMinor: number, rows: object[]) => fee(f.id, { type: 'other', amountMinor, allocation: 'manual', manual: rows });
    refused(await manual(1000, [{ productId: a, amountMinor: 400 }, { productId: b, amountMinor: 500 }]), 'MANUAL_MISMATCH', 422);
    refused(await manual(1000, [{ productId: a, amountMinor: 600 }, { productId: b, amountMinor: 500 }]), 'MANUAL_MISMATCH', 422);
    expect((await manual(1000, [{ productId: a, amountMinor: -100 }, { productId: b, amountMinor: 1100 }])).status).toBe(422);
    refused(await manual(1000, [{ productId: a, pct: 50 }, { productId: b, pct: 49.99 }]), 'MANUAL_MISMATCH', 422);
    expect((await manual(-1000, [{ productId: a, amountMinor: 1000 }])).status).toBe(400);
    ok(await manual(1000, [{ productId: a, amountMinor: 250 }, { productId: b, amountMinor: 750 }]), 201);
    ok(await manual(1001, [{ productId: a, pct: 33.3333 }, { productId: b, pct: 33.3333 }, { productId: c, pct: 33.3334 }]), 201);
    const o = await view(f.id); expect(o.lines.map((l: Any) => l.feesMinor)).toEqual([250 + 334, 750 + 333, 334]); expect(o.summary.feesMinor).toBe(2001);
  });
});

describe('G — TVA et taxes', () => {
  it('TVA récupérable hors coût, non récupérable incorporée, qualification obligatoire', async () => {
    const s = await german(); const p = await product();
    const f = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 10_000 }]);
    refused(await fee(f.id, { type: 'vat', amountMinor: TND(190) }), 'TREATMENT_REQUIRED', 422);
    refused(await fee(f.id, { type: 'tax', amountMinor: TND(10) }), 'TREATMENT_REQUIRED', 422);
    ok(await fee(f.id, { type: 'vat', amountMinor: TND(190), treatment: 'recoverable' }), 201);
    ok(await fee(f.id, { type: 'tax', amountMinor: TND(10), treatment: 'capitalized' }), 201);
    ok(await fee(f.id, { type: 'other', amountMinor: TND(7), treatment: 'excluded' }), 201);
    const o = await view(f.id); expect(o.summary).toMatchObject({ purchaseMinor: TND(340), feesMinor: TND(10), dutiesMinor: TND(10), totalMinor: TND(350), recoverableMinor: TND(190), excludedMinor: TND(7) });
  });
});

describe('H — frais d’un prestataire enregistré', () => {
  it('une seule dette ; le frais incorporé reste lié à sa facture et ne s’incorpore pas deux fois', async () => {
    const s = await german(); const carrier = await supplier(); const p = await product(); const svc = ok(await A.j.post('/products', { reference: `TR${++seq}`, name: 'Transport', unitId: A.unitId, vatRateCode: 'T19', purchasePriceMinor: 0, salePriceMinor: 0, kind: 'service' }), 201).id;
    const f = await dossier(s, [{ productId: p, quantity: 4, unitPriceMinor: 10_000 }]); const f2 = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 10_000 }]);
    const bill = await invoice(carrier, [{ productId: svc, quantity: 1, unitPriceMinor: TND(2000), vatCode: 'T19' }]);
    expect(await balance(carrier)).toBe(TND(2380));
    const sources = ok(await A.j.get(`/imports/fee-sources?q=${bill.number}`)).items; expect(sources[0]).toMatchObject({ availableHtMinor: TND(2000), availableVatMinor: TND(380) });
    const src = { kind: 'purchase_invoice', invoiceId: bill.id, lineId: bill.lines[0].id };
    const counts = async () => [await PurchaseInvoice.countDocuments({}), await SupplierPayment.countDocuments({}), await StockMovement.countDocuments({}), await JournalEntry.countDocuments({}), await balance(carrier)];
    const before = await counts();
    const added = ok(await fee(f.id, { type: 'freight', amountMinor: TND(1500), source: src }), 201); const first = added.charges[0].id;
    expect((await view(f.id)).fees[0].source).toMatchObject({ kind: 'purchase_invoice', number: bill.number });
    refused(await fee(f.id, { type: 'freight', amountMinor: TND(501), source: src }), 'SOURCE_EXHAUSTED');
    ok(await fee(f2.id, { type: 'freight', amountMinor: TND(500), source: src }), 201); refused(await fee(f2.id, { type: 'freight', amountMinor: 1, source: src }), 'SOURCE_EXHAUSTED');
    ok(await fee(f.id, { type: 'vat', amountMinor: TND(380), treatment: 'recoverable', source: { ...src, part: 'vat' } }), 201);
    expect(await counts()).toEqual(before);
    ok(await A.j.del(`/imports/${f.id}/charges/${first}`)); expect((await PurchaseInvoice.findById(bill.id))!.lines[0]!.importedMinor).toBe(TND(500));
    ok(await fee(f.id, { type: 'freight', amountMinor: TND(1500), source: src }), 201);
    // la marchandise n'est jamais une source de frais
    const goods = await invoice(s, [eur(p, 4, 10_000)], { exchangeRate: 3.4, importDossierId: f.id });
    refused(await fee(f.id, { type: 'freight', amountMinor: 100, source: { kind: 'purchase_invoice', invoiceId: goods.id, lineId: goods.lines[0].id } }), 'SOURCE_IS_GOODS');
    // abandon d'un dossier : les montants réservés redeviennent disponibles
    ok(await A.j.post(`/imports/${f2.id}/status`, { status: 'cancelled' })); expect((await PurchaseInvoice.findById(bill.id))!.lines[0]!.importedMinor).toBe(TND(1500));
  });
  it('dépense validée comme source : incorporée une fois, non annulable tant qu’elle est incorporée', async () => {
    const s = await german(); const p = await product(); const f = await dossier(s, [{ productId: p, quantity: 1, unitPriceMinor: 100 }]);
    const cat = ok(await A.j.post('/expense-categories', { name: `Douane ${++seq}` }), 201).id;
    const till = ok(await A.j.post('/treasury/accounts', { code: `C${++seq}`, name: 'Caisse', type: 'cash', openingBalanceMinor: TND(5000) }), 201).id;
    const e = ok(await A.j.post('/expenses', { categoryId: cat, amountMinor: TND(400), date: today(), beneficiary: 'Recette des douanes', method: 'cash', treasuryAccountId: till }), 201);
    const source = { kind: 'expense', expenseId: e.id };
    refused(await fee(f.id, { type: 'customs_duty', amountMinor: TND(400), source }), 'SOURCE_NOT_VALIDATED');
    ok(await A.j.post(`/expenses/${e.id}/submit`)); ok(await A.j.post(`/expenses/${e.id}/validate`));
    const added = ok(await fee(f.id, { type: 'customs_duty', amountMinor: TND(400), source }), 201);
    refused(await fee(f.id, { type: 'customs_duty', amountMinor: 1, source }), 'SOURCE_EXHAUSTED');
    refused(await A.j.post(`/expenses/${e.id}/cancel`, { reason: 'Erreur' }), 'EXPENSE_IN_DOSSIER');
    ok(await A.j.del(`/imports/${f.id}/charges/${added.charges[0].id}`)); ok(await A.j.post(`/expenses/${e.id}/cancel`, { reason: 'Erreur' }));
  });
});

describe('I et J — fiche machine et marge brute', () => {
  let x: Awaited<ReturnType<typeof referenceCase>>;
  it('identification individuelle, coût, dossier, entrepôt, documents et traçabilité jusqu’à la vente', async () => {
    x = await referenceCase('MAC');
    const list = await machines(`importFileId=${x.f.id}`); expect(list.map((m) => m.serialNumber).sort()).toEqual(x.serials);
    let m = await machine('MAC-1');
    expect(m).toMatchObject({ status: 'available', warehouse: { code: 'WH1' }, importFile: { number: x.f.number }, origin: { currency: 'EUR', unitPriceMinor: 500_000, rate: 3.4 }, receipt: { number: x.rc.number }, purchaseInvoice: { number: x.inv.number }, margin: { state: 'in_stock', marginMinor: null } });
    expect(m.costHistory.map((h: Any) => [h.totalMinor, h.status])).toEqual([[TND(17_000), 'provisional'], [TND(21_000), 'final']]);
    ok(await A.j.post('/products', { reference: `ZZ${++seq}`, name: 'Sans lien', unitId: A.unitId, vatRateCode: 'EXO', purchasePriceMinor: 0, salePriceMinor: 0 }), 201);
    m = ok(await api().patch(`/api/v1/machines/${m.id}`).set('Authorization', `Bearer ${A.token}`).send({ brand: 'Weiler', model: 'E40', condition: 'new', warranty: { startDate: today(), months: 24, provider: 'Weiler GmbH' } }));
    expect(m).toMatchObject({ brand: 'Weiler', model: 'E40', conditionLabel: 'Neuve', warranty: { months: 24 } }); expect((await Product.findById(x.p))!.brand ?? null).toBeNull();
    expect((await api().patch(`/api/v1/machines/${m.id}`).set('Authorization', `Bearer ${A.token}`).send({ cost: { totalMinor: 1 } })).status).toBe(422);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const up = (name: string, buf: Buffer, type = 'photo') => api().post(`/api/v1/machines/${m.id}/documents`).set('Authorization', `Bearer ${A.token}`).field('type', type).attach('file', buf, name);
    expect((await up('faux.png', Buffer.from('MZ'))).status).toBe(400); expect((await up('virus.exe', png)).status).toBe(400);
    const withDoc = ok(await up('photo.png', png), 201); expect(withDoc.documents[0]).toMatchObject({ type: 'photo', name: 'photo.png' });
    expect((await api().get(`/api/v1/machines/${m.id}/documents/${withDoc.documents[0].id}`).set('Authorization', `Bearer ${A.token}`)).status).toBe(200);
    expect((await B.j.get(`/machines/${m.id}`)).status).toBe(404); expect((await B.j.get(`/machines/${m.id}/documents/${withDoc.documents[0].id}`)).status).toBe(404);
  });
  it('21 000 de coût, 27 000 de vente : marge 6 000, soit 28,57 % sur le coût ; les avoirs la corrigent', async () => {
    const sale = await sell(x.p, ['MAC-1'], TND(27_000));
    const m = await machine('MAC-1');
    expect(m.margin).toMatchObject({ state: 'sold', provisional: false, marginMinor: TND(6000), rateOnCostPct: 28.57, rateOnPricePct: 22.22, sale: { invoiceNumber: sale.number, netMinor: TND(27_000), customerName: 'Client Test' } });
    expect(m.deliveries).toHaveLength(1); expect(m.invoices.map((i: Any) => i.number)).toEqual([sale.number]); expect(m.movements.map((v: Any) => v.reason)).toEqual(['receipt', 'delivery']); expect(m.status).toBe('sold');
    const report = ok(await A.j.get(`/reports/machine-margins?productId=${x.p}`)); expect(report.rows[0]).toMatchObject({ serial: 'MAC-1', netMinor: TND(27_000), costMinor: TND(21_000), marginMinor: TND(6000), state: 'Définitive' });
    const article = ok(await A.j.get(`/reports/article-margins?productId=${x.p}`)); expect(article.rows[0]).toMatchObject({ quantity: 1, netMinor: TND(27_000), costMinor: TND(21_000), marginMinor: TND(6000) });
  });
  it('machine vendue avant la finalisation : marge provisoire', async () => {
    const y = await referenceCase('PRO', false); await sell(y.p, ['PRO-1'], TND(27_000));
    expect((await machine('PRO-1')).margin).toMatchObject({ provisional: true, marginMinor: TND(10_000) });
  });
});

describe('K — frais reçus après la réception et après la vente', () => {
  it('machine : part en stock ajoutée au stock, part vendue en écart, coût et marge complétés, factures intactes', async () => {
    const x = await referenceCase('TAR'); const sale = await sell(x.p, ['TAR-1'], TND(27_000));
    const saleBefore = JSON.stringify((await Invoice.findById(sale.id).lean())); const level = await levelOf(A, x.p);
    const qtyMoves = await StockMovement.countDocuments({ companyId: A.companyId, quantity: { $gt: 0 } }); const history = await StockMovement.find({ companyId: A.companyId }).sort({ _id: 1 }).lean();
    ok(await fee(x.f.id, { type: 'forwarder', amountMinor: TND(1000) }), 201);
    expect(await view(x.f.id)).toMatchObject({ status: 'finalized', pendingFees: 1 }); expect((await machine('TAR-1')).cost.totalMinor).toBe(TND(21_000));
    const r = await finalizeAll(x.f.id, 'adjust'); expect(r).toMatchObject({ version: 2, kind: 'adjustment', appliedMinor: TND(500), varianceMinor: TND(500) });
    expect(await levelOf(A, x.p)).toEqual({ qty: level!.qty, value: level!.value + TND(500) });
    expect(await StockMovement.countDocuments({ companyId: A.companyId, quantity: { $gt: 0 } })).toBe(qtyMoves);
    expect(JSON.stringify((await Invoice.findById(sale.id).lean()))).toBe(saleBefore);
    expect(JSON.stringify(await StockMovement.find({ _id: { $in: history.map((h) => h._id) } }).sort({ _id: 1 }).lean())).toBe(JSON.stringify(history));
    const sold = await machine('TAR-1'); expect(sold.cost).toMatchObject({ totalMinor: TND(21_500), status: 'final' }); expect(sold.margin.marginMinor).toBe(TND(5500)); expect(sold.costHistory.at(-1).reason).toBe('import_adjustment');
    expect((await machine('TAR-2')).cost.totalMinor).toBe(TND(21_500));
    expect(ok(await A.j.get(`/imports/${x.f.id}/finalizations/1`)).totals.totalMinor).toBe(TND(42_000)); // la version 1 est conservée
    // correction d'un frais finalisé : montant négatif motivé, jamais au-delà
    const o = await view(x.f.id); const target = o.fees.find((c: Any) => c.type === 'forwarder');
    expect((await fee(x.f.id, { type: 'forwarder', amountMinor: -TND(100), correctsId: target.id, justification: undefined })).status).toBe(400);
    refused(await fee(x.f.id, { type: 'forwarder', amountMinor: -TND(1001), correctsId: target.id, justification: 'Trop' }), 'CORRECTION_TOO_HIGH');
    ok(await fee(x.f.id, { type: 'forwarder', amountMinor: -TND(200), correctsId: target.id, justification: 'Avoir du transitaire' }), 201);
    expect(await finalizeAll(x.f.id, 'adjust')).toMatchObject({ version: 3, appliedMinor: -TND(100), varianceMinor: -TND(100) });
    expect((await machine('TAR-1')).cost.totalMinor).toBe(TND(21_400)); expect(ok(await A.j.get(`/reports/import-dossiers?importFileId=${x.f.id}`)).rows[0]).toMatchObject({ totalMinor: TND(42_800), varianceMinor: TND(400) });
    await consistency();
  });
  it('articles sans série partiellement vendus : 6 sur 10 en stock reçoivent 600, le reste est un écart', async () => {
    const s = await german(); const p = await product();
    const f = await dossier(s, [{ productId: p, quantity: 10, unitPriceMinor: 10_000 }]);
    const inv = await invoice(s, [eur(p, 10, 10_000)], { exchangeRate: 3.4, importDossierId: f.id });
    await receive({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: 10 }] });
    ok(await stockOut(A, p, 4), 201);
    ok(await fee(f.id, { type: 'freight', amountMinor: TND(1000) }), 201);
    const r = await finalizeAll(f.id); expect(r).toMatchObject({ appliedMinor: TND(600), varianceMinor: TND(400) });
    expect(await levelOf(A, p)).toEqual({ qty: 6, value: TND(2040 + 600) }); await consistency();
  });
});

describe('L — doublons et concurrence', () => {
  it('même source ajoutée par deux utilisateurs, double finalisation et rejeux : une seule incorporation', async () => {
    const carrier = await supplier(); const svc = ok(await A.j.post('/products', { reference: `TR${++seq}`, name: 'Transit', unitId: A.unitId, vatRateCode: 'EXO', purchasePriceMinor: 0, salePriceMinor: 0, kind: 'service' }), 201).id;
    const bill = await invoice(carrier, [{ productId: svc, quantity: 1, unitPriceMinor: TND(900), vatCode: 'EXO' }]);
    const x = await referenceCase('CON', false);
    const body = { type: 'transit', amountMinor: TND(900), currency: 'TND', source: { kind: 'purchase_invoice', invoiceId: bill.id, lineId: bill.lines[0].id } };
    const both = await Promise.all([A.j.post(`/imports/${x.f.id}/charges`, body), A.j.post(`/imports/${x.f.id}/charges`, body)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]); expect((await view(x.f.id)).summary.feesMinor).toBe(TND(8900));
    const keyed = (path: string, key: string, b: object) => api().post(`/api/v1/imports/${x.f.id}/${path}`).set('Authorization', `Bearer ${A.token}`).set('Idempotency-Key', key).send(b);
    const finals = await Promise.all([finalize(x.f.id), finalize(x.f.id)]); expect(finals.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await levelOf(A, x.p)).toEqual({ qty: 2, value: TND(42_900) });
    ok(await fee(x.f.id, { type: 'other', amountMinor: TND(100) }), 201);
    const first = ok(await keyed('adjust', 'ajustement-0001', { acknowledge: [] }), 201); const again = ok(await keyed('adjust', 'ajustement-0001', { acknowledge: [] })); expect(again).toMatchObject({ version: first.version, replayed: true });
    expect(await levelOf(A, x.p)).toEqual({ qty: 2, value: TND(43_000) });
    const y = await referenceCase('RPL', false);
    const k = (b: object = {}) => api().post(`/api/v1/imports/${y.f.id}/finalize`).set('Authorization', `Bearer ${A.token}`).set('Idempotency-Key', 'finalisation-0001').send(b);
    const one = ok(await k(), 201); expect(ok(await k())).toMatchObject({ version: one.version, replayed: true }); refused(await k({ note: 'autre' }), 'IDEMPOTENCY_MISMATCH');
    expect(await levelOf(A, y.p)).toEqual({ qty: 2, value: TND(42_000) });
    await consistency();
  });
  it('finalisation simultanée à l’ajout d’une réception : aucune réception ne se glisse dans un coût figé', async () => {
    const y = await referenceCase('SIM', false);
    const extra = ok(await draftReceipt({ supplierId: y.s, importDossierId: y.f.id, exchangeRate: 3.4, lines: [{ productId: y.p, quantity: 1, unitPriceMinor: 500_000, serials: ['SIM-3'] }] }), 201);
    const [a, b] = await Promise.all([finalize(y.f.id), A.j.post(`/goods-receipts/${extra.id}/validate`)]);
    expect(a.status === 201 && b.status === 200).toBe(false);
    const o = await view(y.f.id); if (o.status === 'finalized') expect((await GoodsReceipt.findById(extra.id))!.status).toBe('draft');
    await consistency();
  });
});

describe('rapports', () => {
  it('chaque rapport répond, sans mélanger les devises', async () => {
    for (const key of ['purchases-by-type', 'purchase-amounts', 'purchase-quantities', 'supplier-schedule', 'supplier-payments', 'supplier-advances', 'supplier-cheques', 'purchase-fx', 'import-dossiers', 'import-article-costs', 'machines', 'machine-margins', 'article-margins']) {
      const r = ok(await A.j.get(`/reports/${key}`)); expect(Array.isArray(r.rows), key).toBe(true);
      expect((await api().get(`/api/v1/reports/${key}/export?format=csv`).set('Authorization', `Bearer ${A.token}`)).status, key).toBe(200);
    }
    const q = ok(await A.j.get('/reports/purchase-quantities?limit=200')); expect(q.totals).toBeNull();
    const amounts = ok(await A.j.get('/reports/purchase-amounts?limit=200')); const eurRow = amounts.rows.find((r: Any) => r.currency === 'EUR'); expect(eurRow.invoiced).toContain('EUR'); expect(eurRow.typeLabel).toContain('Import');
    const dossiers = ok(await A.j.get('/reports/import-dossiers?status=final&limit=200')); expect(dossiers.rows.every((r: Any) => r.basis === 'Définitif')).toBe(true);
    expect(ok(await A.j.get('/reports/purchases-by-type?purchaseType=local&limit=200')).rows.every((r: Any) => r.typeLabel.startsWith('Local'))).toBe(true);
  });
});

describe('droits', () => {
  it('coûts, finalisation, clients et sources soumis à leurs permissions ; isolation entre sociétés', async () => {
    const x = await referenceCase('SEC', false); await sell(x.p, ['SEC-1'], TND(25_000));
    const as = async (email: string, perms: string[]) => { await makeUser(A.companyId, email, perms); return J((await login(email)).token); };
    const stockOnly = await as('magasin@import.test', ['inventory:view']);
    const m = ok(await stockOnly.get(`/machines/by-serial?serial=SEC-1`)).items[0]; expect(m).toMatchObject({ cost: null, margin: null, supplier: null, importFile: null, origin: null });
    const detail = ok(await stockOnly.get(`/machines/${m.id}`)); expect(detail.costHistory).toBeNull(); expect(detail.invoices).toEqual([]);
    expect((await api().patch(`/api/v1/machines/${m.id}`).set('Authorization', `Bearer ${(await login('magasin@import.test')).token}`).send({ brand: 'X' })).status).toBe(403);
    const noCustomer = await as('cout@import.test', ['inventory:view', 'costCalculation:view', 'invoices:view']);
    const partial = ok(await noCustomer.get(`/machines/${m.id}`)); expect(partial.margin.sale.customerName).toBeUndefined(); expect(partial.invoices[0].customer).toBeNull();
    expect((await noCustomer.get('/reports/machine-margins')).status).toBe(403);
    const reader = await as('lecture@import.test', ['imports:view']);
    const o = ok(await reader.get(`/imports/${x.f.id}/dossier`)); expect(o.documents).toBeNull(); expect(o.payments).toBeNull();
    expect((await reader.post(`/imports/${x.f.id}/finalize`)).status).toBe(403); expect((await reader.post(`/imports/${x.f.id}/links`, { type: 'receipt', documentId: x.rc.id })).status).toBe(403);
    const buyer = await as('achats2@import.test', ['imports:view', 'imports:update', 'purchases:view']);
    expect(ok(await buyer.get('/imports/fee-sources')).items.every((s: Any) => s.kind === 'purchase_invoice')).toBe(true); // dépenses : permission propre
    expect(ok(await buyer.get(`/imports/${x.f.id}/dossier`)).lines[0].cmpMinor).toBeNull();
    const editor = await as('saisie@import.test', ['imports:view', 'imports:update']);
    expect((await editor.post(`/imports/${x.f.id}/charges`, { type: 'other', amountMinor: 1, source: { kind: 'purchase_invoice', invoiceId: x.inv.id, lineId: x.inv.lines[0].id } })).status).toBe(403);
    for (const path of [`/imports/${x.f.id}/dossier`, `/imports/${x.f.id}/activities`]) expect((await B.j.get(path)).status).toBe(404);
    expect((await B.j.post(`/imports/${x.f.id}/finalize`)).status).toBe(404);
    expect(ok(await A.j.get(`/imports/${x.f.id}/activities`)).items.map((a: Any) => a.action)).toContain('create');
  });
});

describe('migration', () => {
  it('simulation sans écriture ; classification et fiches machines reconstituées sans toucher montants ni stock ; rejouable', async () => {
    const C = await logisticsCompany('Historique', 'admin@historique.test'); const P = C.serialProduct;
    const d = ok(await C.j.post('/goods-receipts', { supplierId: C.supplierId, warehouseId: C.w1, lines: [{ productId: P, quantity: 2, unitPriceMinor: 40_000, serials: ['H-1', 'H-2'] }] }), 201); ok(await C.j.post(`/goods-receipts/${d.id}/validate`));
    ok(await C.j.post(`/products/${P}/serials`, { serials: ['H-MANUEL'] }), 201);
    const old = ok(await C.j.post('/imports', { supplierId: C.foreignSupplierId, currency: 'EUR', exchangeRate: 3.4, lines: [{ productId: C.products.a19, quantity: 1, unitPriceMinor: 100 }] }), 201);
    await ImportFile.collection.updateMany({ companyId: C.companyId }, { $unset: { flow: '' } });
    await PurchaseOrder.collection.updateMany({ companyId: C.companyId }, { $unset: { purchaseType: '' } }); await GoodsReceipt.collection.updateMany({ companyId: C.companyId }, { $unset: { purchaseType: '' } });
    await ProductSerial.collection.updateMany({ companyId: C.companyId }, { $unset: { receiptId: '', receiptLineId: '', cost: '', costHistory: '', supplierId: '', origin: '', receivedAt: '' } });
    const snapshot = async () => JSON.stringify([await GoodsReceipt.collection.find({ companyId: C.companyId }).toArray(), await ProductSerial.collection.find({ companyId: C.companyId }).toArray(), await ImportFile.collection.find({ companyId: C.companyId }).toArray()]);
    const before = await snapshot(); const stock = await levelOf(C, P);
    const dry = (await migrateLanded({ dryRun: true })).companies.find((c) => c.company === 'Historique')!;
    expect(dry.classified.receipts).toBe(1); expect(dry.machines).toEqual({ linked: 2, ambiguous: 0, unknown: 1 }); expect(dry.dossiers.legacyOpen).toEqual([`${old.number} (draft)`]); expect(await snapshot()).toBe(before);
    const done = (await migrateLanded({ dryRun: false })).companies.find((c) => c.company === 'Historique')!;
    expect(done.controlAfter).toEqual(done.control); expect(await levelOf(C, P)).toEqual(stock);
    const rc = await GoodsReceipt.findById(d.id).lean(); expect(rc).toMatchObject({ purchaseType: 'local', purchaseTypeInferred: true });
    const h = await ProductSerial.findOne({ companyId: C.companyId, serialNumber: 'H-1' }).lean(); expect(h!.cost).toMatchObject({ totalMinor: 40_000, status: 'provisional' }); expect(h!.costHistory[0]!.reason).toBe('migration');
    expect((await ProductSerial.findOne({ companyId: C.companyId, serialNumber: 'H-MANUEL' }).lean())!.cost ?? null).toBeNull();
    const again = (await migrateLanded({ dryRun: false })).companies.find((c) => c.company === 'Historique')!; expect(again.classified).toMatchObject({ orders: 0, invoices: 0, receipts: 0 }); expect(again.machines).toEqual({ linked: 0, ambiguous: 0, unknown: 1 });
  });
});
