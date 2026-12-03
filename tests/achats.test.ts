/**
 * Mission Achats 1/2 : documents indépendants, rapprochements ligne à ligne, valorisation provisoire, devises et paiements,
 * avances, chèques, doublons et concurrence (scénarios A à I du cahier des charges).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, api, costOf, levelOf, logisticsCompany, plusDays, stockOut, today, type LCtx } from './sales.helpers.js';
import { GoodsReceipt, PurchaseInvoice, PurchaseLink, StockMovement } from '../src/models/logistics.model.js';
import { JournalEntry, SupplierPayment, TreasuryAccount, TreasuryMovement } from '../src/models/finance.model.js';
import { Supplier } from '../src/models/supplier.model.js';
import { PurchaseOrder } from '../src/models/logistics.model.js';
import { migratePurchases } from '../src/modules/migrations/purchases.migration.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let bank: string, cash: string; let seq = 0;
const OPENING = 1_000_000_000;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const refused = (r: { status: number; body: Any }, code: string, status = 409) => { expect(r.status, JSON.stringify(r.body)).toBe(status); expect(r.body.error.code).toBe(code); return r.body; };
const product = async (c: LCtx = A, extra: object = {}) => ok(await c.j.post('/products', { reference: `M${++seq}`, name: `Machine ${seq}`, unitId: c.unitId, vatRateCode: 'EXO', purchasePriceMinor: 1000, salePriceMinor: 900_000, ...extra }), 201).id as string;
const supplier = async (extra: object = {}, c: LCtx = A) => ok(await c.j.post('/suppliers', { currency: 'TND', name: `Fournisseur ${++seq}`, taxId: `AF-${seq}`, ...extra }), 201).id as string;
const german = () => supplier({ isForeign: true, currency: 'EUR' });
/** Facture en EUR (2 décimales) : 10 machines à 1 000,00 EUR = 10 000 EUR. */
const draftInvoice = async (supplierId: string, lines: object[], extra: object = {}) => ok(await A.j.post('/purchase-invoices', { supplierId, supplierInvoiceNumber: `F-${++seq}`, lines, ...extra }), 201);
const validate = (id: string, body: object = {}) => A.j.post(`/purchase-invoices/${id}/validate`, body);
const invoice = async (supplierId: string, lines: object[], extra: object = {}) => ok(await validate((await draftInvoice(supplierId, lines, extra)).id));
const eurLine = (productId: string, quantity = 10, unitPriceMinor = 100_000) => ({ productId, quantity, unitPriceMinor, vatCode: 'EXO' });
const draftReceipt = (body: Any) => A.j.post('/goods-receipts', { warehouseId: A.w1, ...body });
const receive = async (body: Any) => ok(await A.j.post(`/goods-receipts/${ok(await draftReceipt(body), 201).id}/validate`));
const fromInvoice = (inv: Any, quantity: number, extra: object = {}) => ({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity }], ...extra });
const getInv = async (id: string) => ok(await A.j.get(`/purchase-invoices/${id}`));
const getRec = async (id: string) => ok(await A.j.get(`/goods-receipts/${id}`));
const balance = async (id: string) => (await Supplier.findById(id))!.balanceMinor ?? 0;
const account = async (id: string) => (await TreasuryAccount.findById(id))!.balanceMinor;
const pay = (supplierId: string, body: Any) => A.j.post('/supplier-payments', { supplierId, treasuryAccountId: bank, method: 'transfer', ...body });
const entries = async (sourceId: string) => (await JournalEntry.find({ companyId: A.companyId, 'source.id': sourceId }).lean()).flatMap((e) => e.lines);
const sumRole = (lines: { role: string; debitMinor?: number | null; creditMinor?: number | null }[], role: string) => lines.filter((l) => l.role === role).reduce((s, l) => s + (l.debitMinor ?? 0) - (l.creditMinor ?? 0), 0);
/** Invariants globaux : stock = Σ mouvements, comptabilité équilibrée et soldes cohérents, trésorerie = mouvements, compteurs = liens. */
const consistency = async () => {
  const stock = ok(await A.j.get('/stock/consistency')); expect(stock.consistent, JSON.stringify(stock)).toBe(true);
  const acc = ok(await A.j.get('/accounting/consistency')); expect(acc.issues, JSON.stringify(acc.issues)).toEqual([]);
  expect(ok(await A.j.get('/treasury/consistency')).consistent).toBe(true);
  const links = await PurchaseLink.find({ companyId: A.companyId, status: 'active', kind: 'invoice_receipt' }).lean();
  const linked = (side: 'invoiceLineId' | 'receiptLineId', id: unknown) => links.filter((l) => String(l[side]) === String(id)).reduce((s, l) => s + l.quantity, 0);
  for (const i of await PurchaseInvoice.find({ companyId: A.companyId, status: 'validated' }).lean()) for (const l of i.lines) { const id = (l as unknown as { _id: unknown })._id; expect(l.receivedQty ?? 0, `${i.number} reçu`).toBeCloseTo(linked('invoiceLineId', id), 6); expect(l.receivedQty ?? 0).toBeLessThanOrEqual(l.quantity); }
  for (const r of await GoodsReceipt.find({ companyId: A.companyId, status: 'validated' }).lean()) for (const l of r.lines) { const id = (l as unknown as { _id: unknown })._id; expect(l.invoicedQty ?? 0, `${r.number} facturé`).toBeCloseTo(linked('receiptLineId', id), 6); expect(l.invoicedQty ?? 0).toBeLessThanOrEqual(l.quantity); }
};

beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Achats', 'admin@achats.test'); B = await logisticsCompany('Voisine', 'admin@voisine.test');
  bank = ok(await A.j.post('/treasury/accounts', { code: 'BNK', name: 'Banque', type: 'bank', bankName: 'Banque Test', openingBalanceMinor: OPENING }), 201).id;
  cash = ok(await A.j.post('/treasury/accounts', { code: 'CAI', name: 'Caisse', type: 'cash', openingBalanceMinor: OPENING }), 201).id;
});
afterAll(teardownDb);

describe('A — facture avant réception', () => {
  let s: string, p: string, inv: Any;
  it('facture de 10 000 EUR : une dette au taux comptable, aucun stock', async () => {
    s = await german(); p = await product();
    const draft = await draftInvoice(s, [eurLine(p)], { exchangeRate: 3.4 });
    expect(draft).toMatchObject({ currency: 'EUR', exchangeRate: 3.4, status: 'draft', totals: { totalTtcMinor: 1_000_000 } }); expect(await balance(s)).toBe(0);
    inv = ok(await validate(draft.id));
    expect(inv).toMatchObject({ status: 'validated', base: { totalTtcMinor: 34_000_000 }, balanceDueMinor: 1_000_000, balanceDueBaseMinor: 34_000_000, receiving: { invoicedQty: 10, receivedQty: 0, remainingQty: 10, pct: 0 } });
    expect(inv.schedule).toEqual([expect.objectContaining({ amountMinor: 1_000_000, openMinor: 1_000_000 })]);
    expect(await balance(s)).toBe(34_000_000); expect(await levelOf(A, p)).toEqual({ qty: 0, value: 0 }); expect(await StockMovement.countDocuments({ productId: p })).toBe(0);
  });
  it('réceptions de 6 puis 4 : stock 10 à la valeur de la facture, une seule facture et une seule dette ; excédent refusé', async () => {
    const r1 = await receive(fromInvoice(inv, 6));
    expect(r1.lines[0]).toMatchObject({ acceptedQty: 6, invoicedQty: 6, valueMinor: 20_400_000, valuation: { status: 'final', basis: 'invoice' } });
    let i = await getInv(inv.id); expect(i.receiving).toMatchObject({ receivedQty: 6, remainingQty: 4, pct: 60 }); expect(i.receiptLinks).toHaveLength(1);
    expect(await levelOf(A, p)).toEqual({ qty: 6, value: 20_400_000 });
    await receive(fromInvoice(inv, 4)); i = await getInv(inv.id); expect(i.receiving).toMatchObject({ receivedQty: 10, remainingQty: 0, pct: 100 });
    expect(await levelOf(A, p)).toEqual({ qty: 10, value: 34_000_000 }); expect(await costOf(p)).toBe(3_400_000);
    refused(await draftReceipt(fromInvoice(inv, 1)), 'QUANTITY_EXCEEDED');
    expect(await balance(s)).toBe(34_000_000); expect(await PurchaseInvoice.countDocuments({ supplierId: s })).toBe(1);
    expect(await JournalEntry.countDocuments({ companyId: A.companyId, 'source.id': inv.id })).toBe(1);
    await consistency();
  });
});

describe('B — réception avant facture', () => {
  let s: string, p: string, rec: Any;
  it('réception directe de 10 : stock à la valeur provisoire (jamais nulle ni estimative), aucune dette', async () => {
    s = await german(); p = await product();
    refused(await draftReceipt({ supplierId: s, lines: [{ productId: p, quantity: 10 }] }), 'PROVISIONAL_PRICE_REQUIRED', 422);
    refused(await draftReceipt({ supplierId: s, lines: [{ productId: p, quantity: 10, unitPriceMinor: 100_000 }] }), 'EXCHANGE_RATE_REQUIRED', 422);
    rec = await receive({ supplierId: s, exchangeRate: 3.3, lines: [{ productId: p, quantity: 10, unitPriceMinor: 100_000 }] });
    expect(rec.lines[0]).toMatchObject({ valueMinor: 33_000_000, valuation: { status: 'provisional', basis: 'manual', currency: 'EUR', rate: 3.3 }, toInvoiceQty: 10 });
    expect(await levelOf(A, p)).toEqual({ qty: 10, value: 33_000_000 }); expect(await balance(s)).toBe(0); expect(await PurchaseInvoice.countDocuments({ supplierId: s })).toBe(0);
  });
  it('facture de 6 puis de 4 : dette progressive, quantité inchangée, valeur régularisée et tracée ; double facturation refusée', async () => {
    const billable = ok(await A.j.get(`/purchase-invoices/billable-receipts?supplierId=${s}`)).items;
    expect(billable).toEqual([expect.objectContaining({ receiptId: rec.id, availableQty: 10, currency: 'EUR', unitPriceMinor: 100_000 })]);
    const draft = ok(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [{ receiptId: rec.id, receiptLineId: rec.lines[0].id, quantity: 6 }] }));
    expect(draft).toMatchObject({ supplierId: s, currency: 'EUR', lines: [{ quantity: 6, receipts: [{ quantity: 6 }] }] });
    const first = await invoice(s, draft.lines, { exchangeRate: 3.4 });
    expect(first.receiving).toMatchObject({ receivedQty: 6, remainingQty: 0 }); expect(await balance(s)).toBe(20_400_000);
    // 6 × 1 000 EUR × (3,40 − 3,30) = 600 TND ajoutés au stock, sans quantité
    expect(await levelOf(A, p)).toEqual({ qty: 10, value: 33_600_000 }); expect(await costOf(p)).toBe(3_360_000);
    const r = await getRec(rec.id); expect(r.lines[0]).toMatchObject({ invoicedQty: 6, toInvoiceQty: 4 });
    expect(r.invoiceLinks[0]).toMatchObject({ quantity: 6, provisionalMinor: 19_800_000, finalMinor: 20_400_000, appliedMinor: 600_000, varianceMinor: 0 });
    expect(r.movements.filter((m: Any) => m.reason === 'valuation_adjustment')).toEqual([expect.objectContaining({ quantity: 0, valueMinor: 600_000, direction: 'in' })]);
    const second = ok(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [{ receiptId: rec.id, receiptLineId: rec.lines[0].id }] }));
    expect(second.lines[0].quantity).toBe(4);
    // deux brouillons sur la même quantité : le second est refusé à l'enregistrement
    const d1 = await draftInvoice(s, second.lines, { exchangeRate: 3.4 }); const d2 = await draftInvoice(s, second.lines, { exchangeRate: 3.4 });
    ok(await validate(d1.id)); refused(await validate(d2.id), 'QUANTITY_EXCEEDED');
    expect((await PurchaseInvoice.findById(d2.id))!.status).toBe('draft'); expect(await balance(s)).toBe(34_000_000);
    refused(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [{ receiptId: rec.id, receiptLineId: rec.lines[0].id }] }), 'NOTHING_TO_BILL');
    expect(await levelOf(A, p)).toEqual({ qty: 10, value: 34_000_000 }); expect((await getRec(rec.id)).lines[0].valuation.status).toBe('final');
    expect(await StockMovement.countDocuments({ productId: p, reason: 'receipt' })).toBe(1);
    await consistency();
  });
  it('marchandise déjà sortie : seule la part en stock corrige le coût, le reste est signalé, les sorties passées ne changent pas', async () => {
    const s2 = await supplier(); const q = await product();
    const r = await receive({ supplierId: s2, lines: [{ productId: q, quantity: 10, unitPriceMinor: 100_000 }] });
    ok(await stockOut(A, q, 8), 201); const out = (await StockMovement.findOne({ productId: q, direction: 'out' }).lean())!.valueMinor;
    await invoice(s2, [{ productId: q, quantity: 10, unitPriceMinor: 110_000, vatCode: 'EXO', receipts: [{ receiptId: r.id, receiptLineId: r.lines[0].id, quantity: 10 }] }]);
    expect(await levelOf(A, q)).toEqual({ qty: 2, value: 220_000 }); expect((await getRec(r.id)).invoiceLinks[0]).toMatchObject({ appliedMinor: 20_000, varianceMinor: 80_000 });
    expect((await StockMovement.findOne({ productId: q, direction: 'out', reason: 'manual_out' }).lean())!.valueMinor).toBe(out);
    await consistency();
  });
});

describe('C — facture groupée de plusieurs réceptions', () => {
  it('4 + 6 sur une ligne avec ses deux sources ; aucune entrée supplémentaire ; conditions différentes non fusionnées', async () => {
    const s = await supplier(); const p = await product();
    const r1 = await receive({ supplierId: s, lines: [{ productId: p, quantity: 4, unitPriceMinor: 50_000 }] });
    const r2 = await receive({ supplierId: s, lines: [{ productId: p, quantity: 6, unitPriceMinor: 50_000 }] });
    const draft = ok(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [r1, r2].map((r) => ({ receiptId: r.id, receiptLineId: r.lines[0].id })) }));
    expect(draft.lines).toHaveLength(1); expect(draft.lines[0]).toMatchObject({ quantity: 10, receipts: [{ receiptId: r1.id, quantity: 4 }, { receiptId: r2.id, quantity: 6 }] });
    const stock = await levelOf(A, p); const inv = await invoice(s, draft.lines);
    expect((await getInv(inv.id)).receiptLinks.map((l: Any) => [l.receiptNumber, l.quantity])).toEqual([[r1.number, 4], [r2.number, 6]]); expect(inv.receiving.receivedQty).toBe(10);
    expect(await levelOf(A, p)).toEqual(stock);
    const r3 = await receive({ supplierId: s, lines: [{ productId: p, quantity: 1, unitPriceMinor: 50_000 }] }); const r4 = await receive({ supplierId: s, lines: [{ productId: p, quantity: 1, unitPriceMinor: 70_000 }] });
    expect(ok(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [r3, r4].map((r) => ({ receiptId: r.id, receiptLineId: r.lines[0].id })) })).lines).toHaveLength(2);
    const other = await supplier(); const r5 = await receive({ supplierId: other, lines: [{ productId: p, quantity: 1, unitPriceMinor: 50_000 }] });
    refused(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [r3, r5].map((r) => ({ receiptId: r.id, receiptLineId: r.lines[0].id })) }), 'SUPPLIER_MISMATCH');
    await consistency();
  });
});

describe('D — contrôle qualité', () => {
  it('attendu 10, accepté 7, refusé 1, endommagé 1, manquant 1 : le stock n’augmente que de 7, le contrôle est conservé', async () => {
    const s = await supplier(); const p = await product();
    const o = ok(await A.j.post('/purchase-orders', { supplierId: s, lines: [{ productId: p, quantity: 10, unitPriceMinor: 10_000, vatCode: 'EXO' }] }), 201); ok(await A.j.post(`/purchase-orders/${o.id}/confirm`));
    const line = { orderLineId: o.lines[0].id, expectedQty: 10, rejectedQty: 1, damagedQty: 1, missingQty: 1, reason: 'Carton écrasé' };
    refused(await draftReceipt({ purchaseOrderId: o.id, lines: [{ ...line, quantity: 8 }] }), 'QUALITY_MISMATCH', 422);
    const r = await receive({ purchaseOrderId: o.id, lines: [{ ...line, quantity: 7 }] });
    expect(r.lines[0]).toMatchObject({ expectedQty: 10, receivedQty: 9, acceptedQty: 7, rejectedQty: 1, damagedQty: 1, missingQty: 1, reason: 'Carton écrasé', valueMinor: 70_000 });
    expect(await levelOf(A, p)).toEqual({ qty: 7, value: 70_000 });
    expect(ok(await A.j.get(`/purchase-orders/${o.id}`))).toMatchObject({ status: 'partially_received', lines: [{ receivedQty: 7, remainingQty: 3 }] });
    const allRejected = await receive({ purchaseOrderId: o.id, lines: [{ orderLineId: o.lines[0].id, quantity: 0, rejectedQty: 3, reason: 'Non conforme' }] });
    expect(allRejected.status).toBe('validated'); expect(await levelOf(A, p)).toEqual({ qty: 7, value: 70_000 });
    await consistency();
  });
  it('unités et séries : quantité entière à la pièce, un numéro par unité acceptée', async () => {
    const s = await supplier(); const p = await product(); const sn = await product(A, { hasSerial: true });
    expect((await draftReceipt({ supplierId: s, lines: [{ productId: p, quantity: 1.5, unitPriceMinor: 100 }] })).status).toBe(422);
    const d = ok(await draftReceipt({ supplierId: s, lines: [{ productId: sn, quantity: 2, unitPriceMinor: 100, serials: ['S-1'] }] }), 201);
    expect((await A.j.post(`/goods-receipts/${d.id}/validate`)).status).toBe(400); expect(await levelOf(A, sn)).toEqual({ qty: 0, value: 0 });
    await receive({ supplierId: s, lines: [{ productId: sn, quantity: 2, unitPriceMinor: 100, serials: ['S-1', 'S-2'] }] });
  });
});

describe('E — paiements multidevises', () => {
  it('4 000 à 3,40 + 3 000 à 3,45 + 3 000 à 3,50 : 34 450 TND, solde nul, taux conservés, change et frais séparés, stock intact', async () => {
    const s = await german(); const p = await product(); const inv = await invoice(s, [eurLine(p)], { exchangeRate: 3.4 }); await receive(fromInvoice(inv, 10));
    const stock = await levelOf(A, p); const bank0 = await account(bank); const payments: Any[] = [];
    refused(await pay(s, { allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 400_000 }] }), 'EXCHANGE_RATE_REQUIRED', 422);
    for (const [amount, rate] of [[400_000, 3.4], [300_000, 3.45], [300_000, 3.5]] as const) payments.push(ok(await pay(s, { exchangeRate: rate, bankFeesMinor: 10_000, reference: `VIR-${rate}`, allocations: [{ purchaseInvoiceId: inv.id, amountMinor: amount }] }), 201));
    expect(payments.map((x) => [x.currency, x.foreignAmountMinor, x.exchangeRate, x.amountMinor, x.fxMinor, x.bankFeesMinor, x.debitMinor])).toEqual([
      ['EUR', 400_000, 3.4, 13_600_000, 0, 10_000, 13_610_000], ['EUR', 300_000, 3.45, 10_350_000, 150_000, 10_000, 10_360_000], ['EUR', 300_000, 3.5, 10_500_000, 300_000, 10_000, 10_510_000]]);
    expect(payments.reduce((t, x) => t + x.amountMinor, 0)).toBe(34_450_000);
    const i = await getInv(inv.id); expect(i).toMatchObject({ paidMinor: 1_000_000, balanceDueMinor: 0, paymentStatus: 'paid', settledBaseMinor: 34_000_000, exchangeRate: 3.4, base: { totalTtcMinor: 34_000_000 } });
    expect(await balance(s)).toBe(0); expect(await account(bank)).toBe(bank0 - 34_480_000);
    const lines = (await Promise.all(payments.map((x) => entries(x.id)))).flat();
    expect(sumRole(lines, 'fx_loss')).toBe(450_000); expect(sumRole(lines, 'bank_fees')).toBe(30_000); expect(sumRole(lines, 'supplier')).toBe(34_000_000);
    expect(await levelOf(A, p)).toEqual(stock);
    refused(await pay(s, { exchangeRate: 3.5, allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 1 }] }), 'AMOUNT_EXCEEDED');
    await consistency();
  });
  it('un règlement pour plusieurs factures ; devises mêlées refusées ; l’annulation rouvre tout ; fournisseur archivé réglable', async () => {
    const s = await supplier(); const p = await product();
    const a = await invoice(s, [{ productId: p, quantity: 1, unitPriceMinor: 100_000, vatCode: 'EXO' }]); const b = await invoice(s, [{ productId: p, quantity: 1, unitPriceMinor: 200_000, vatCode: 'EXO' }]);
    // La devise suit la fiche : le fournisseur passe en EUR le temps de cette facture ; les précédentes restent en TND
    ok(await A.j.put(`/suppliers/${s}`, { currency: 'EUR' })); const eur = await invoice(s, [eurLine(p, 1, 1_000)], { exchangeRate: 3 }); ok(await A.j.put(`/suppliers/${s}`, { currency: 'TND' }));
    refused(await pay(s, { allocations: [{ purchaseInvoiceId: a.id, amountMinor: 1_000 }, { purchaseInvoiceId: eur.id, amountMinor: 100 }] }), 'CURRENCY_MISMATCH');
    refused(await pay(s, { amountMinor: 1_000, allocations: [{ purchaseInvoiceId: a.id, amountMinor: 2_000 }] }), 'AMOUNT_EXCEEDED', 422);
    ok(await A.j.post(`/suppliers/${s}/status`, { status: 'archived', reason: 'Fin de relation' }));
    expect((await A.j.post('/purchase-orders', { supplierId: s, lines: [{ productId: p, quantity: 1, unitPriceMinor: 1 }] })).status).toBe(409);
    const x = ok(await pay(s, { treasuryAccountId: cash, method: 'cash', allocations: [{ purchaseInvoiceId: a.id, amountMinor: 100_000 }, { purchaseInvoiceId: b.id, amountMinor: 50_000 }] }), 201);
    expect(x).toMatchObject({ amountMinor: 150_000, unallocatedMinor: 0 }); expect((await getInv(b.id)).paymentStatus).toBe('partial');
    ok(await A.j.post(`/supplier-payments/${x.id}/cancel`, { reason: 'Erreur de saisie' }));
    expect((await getInv(a.id)).paidMinor).toBe(0); expect((await getInv(b.id)).paidMinor).toBe(0);
    await consistency();
  });
});

describe('F — avances fournisseurs', () => {
  it('avance sans facture fictive, imputation partielle puis totale, change réalisé, aucune double utilisation', async () => {
    const s = await german(); const p = await product(); const bank0 = await account(bank);
    const adv = ok(await pay(s, { amountMinor: 300_000, exchangeRate: 3.3, reference: 'ACOMPTE' }), 201);
    expect(adv).toMatchObject({ isAdvance: true, currency: 'EUR', amountMinor: 9_900_000, unallocatedMinor: 300_000, availableMinor: 300_000, allocations: [] });
    expect(await PurchaseInvoice.countDocuments({ supplierId: s })).toBe(0); expect(await balance(s)).toBe(0); expect(await account(bank)).toBe(bank0 - 9_900_000);
    expect(sumRole(await entries(adv.id), 'supplier_advance')).toBe(9_900_000);
    expect(ok(await A.j.get(`/supplier-payments?advances=true&supplierId=${s}`)).total).toBe(1);
    const inv = await invoice(s, [eurLine(p)], { exchangeRate: 3.4 });
    const part = ok(await A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: inv.id, amountMinor: 100_000 }), 201); expect(part.availableMinor).toBe(200_000);
    const full = ok(await A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: inv.id, amountMinor: 200_000 }), 201);
    expect(full).toMatchObject({ availableMinor: 0, appliedMinor: 300_000, fxMinor: -300_000 }); // payé 3,30 une dette à 3,40 : gain
    expect(await getInv(inv.id)).toMatchObject({ paidMinor: 300_000, balanceDueMinor: 700_000, balanceDueBaseMinor: 23_800_000, paymentStatus: 'partial' });
    expect(await balance(s)).toBe(23_800_000); expect(await account(bank)).toBe(bank0 - 9_900_000);
    refused(await A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: inv.id, amountMinor: 1 }), 'ADVANCE_EXCEEDED');
    refused(await A.j.post(`/supplier-payments/${adv.id}/cancel`, { reason: 'Test' }), 'ADVANCE_APPLIED');
    const undone = ok(await A.j.post(`/supplier-payments/${adv.id}/applications/${full.applications[1].id}/cancel`, { reason: 'Mauvaise facture' }));
    expect(undone.availableMinor).toBe(200_000); expect(undone.applications).toHaveLength(2); expect(await balance(s)).toBe(34_000_000 - 3_400_000);
    await consistency();
  });
});

describe('G — chèques fournisseurs', () => {
  const setup = async () => { const s = await supplier(); const p = await product(); const inv = await invoice(s, [{ productId: p, quantity: 1, unitPriceMinor: 500_000, vatCode: 'EXO' }]); return { s, inv }; };
  const cheque = (s: string, inv: Any, number: string, extra: object = {}) => pay(s, { method: 'check', cheque: { number, dueDate: plusDays(30) }, allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 500_000 }], ...extra });
  const act = (id: string, status: string, extra: object = {}) => A.j.post(`/supplier-payments/${id}/cheque`, { status, ...extra });
  it('émission : dette réglée, banque intacte ; dépôt puis encaissement : un seul débit, rejeu sans effet', async () => {
    const { s, inv } = await setup(); const bank0 = await account(bank);
    refused(await pay(s, { method: 'check', allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 1 }] }), 'CHEQUE_REQUIRED', 422);
    const c = ok(await cheque(s, inv, '1001'), 201);
    expect(c.cheque).toMatchObject({ number: '1001', status: 'issued', bank: 'Banque Test' }); expect((await getInv(inv.id)).paymentStatus).toBe('paid'); expect(await balance(s)).toBe(0);
    expect(await account(bank)).toBe(bank0); expect(await TreasuryMovement.countDocuments({ 'source.id': c.id })).toBe(0); expect(sumRole(await entries(c.id), 'cheques_payable')).toBe(-500_000);
    expect((await cheque(s, (await setup()).inv, '1005')).status).toBe(400); // facture d’un autre fournisseur
  });
  it('transitions : dépôt, encaissement unique, puis rejet bancaire après débit avec mouvement inverse', async () => {
    const { s, inv } = await setup(); const bank0 = await account(bank); const c = ok(await cheque(s, inv, '2002'), 201);
    expect(ok(await act(c.id, 'deposited')).cheque.status).toBe('deposited'); expect(await account(bank)).toBe(bank0);
    const key = { 'Idempotency-Key': 'cash-2002-unique' };
    const send = () => api().post(`/api/v1/supplier-payments/${c.id}/cheque`).set({ Authorization: `Bearer ${A.token}`, ...key }).send({ status: 'cashed', bankFeesMinor: 1_000 });
    const [x, y] = await Promise.all([send(), send()]); expect([x.status, y.status]).toEqual([200, 200]);
    expect(await account(bank)).toBe(bank0 - 501_000); expect(await TreasuryMovement.countDocuments({ 'source.id': c.id })).toBe(1);
    refused(await act(c.id, 'cashed'), 'CHEQUE_TRANSITION'); refused(await A.j.post(`/supplier-payments/${c.id}/cancel`, { reason: 'Trop tard' }), 'CHEQUE_CASHED');
    expect(sumRole(await entries(c.id), 'cheques_payable')).toBe(0);
    expect((await act(c.id, 'rejected')).status).toBe(422); // motif obligatoire
    const rej = ok(await act(c.id, 'rejected', { note: 'Rejet bancaire' }));
    expect(rej).toMatchObject({ status: 'rejected', cheque: { status: 'rejected' } }); expect(rej.cheque.history.map((h: Any) => h.status)).toEqual(['issued', 'deposited', 'cashed', 'rejected']);
    expect(await account(bank)).toBe(bank0); expect((await getInv(inv.id)).paymentStatus).toBe('unpaid'); expect(await balance(s)).toBe(500_000);
    await consistency();
  });
  it('annulation avant encaissement ; avance par chèque rejetée : imputations annulées ; numéro unique par compte', async () => {
    const { s, inv } = await setup(); const c = ok(await cheque(s, inv, '3003'), 201);
    refused(await pay(s, { method: 'check', amountMinor: 10, cheque: { number: '3003', dueDate: plusDays(1) } }), 'DUPLICATE_CHEQUE');
    ok(await act(c.id, 'cancelled', { note: 'Chèque détruit' })); expect(await getInv(inv.id)).toMatchObject({ paidMinor: 0 });
    const adv = ok(await pay(s, { method: 'check', amountMinor: 200_000, cheque: { number: '3004', dueDate: plusDays(1) } }), 201);
    ok(await A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: inv.id, amountMinor: 200_000 }), 201);
    const r = ok(await act(adv.id, 'rejected', { note: 'Sans provision' })); expect(r.applications[0].status).toBe('cancelled'); expect(r.availableMinor).toBe(0);
    expect((await getInv(inv.id)).paidMinor).toBe(0); expect(await balance(s)).toBe(500_000);
    refused(await A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: inv.id, amountMinor: 1 }), 'CONFLICT');
    await consistency();
  });
});

describe('H — services et frais', () => {
  it('facture de transport : dette sans aucun mouvement ni réception possible', async () => {
    const s = await supplier(); const svc = await product(A, { kind: 'service' }); const moves = await StockMovement.countDocuments({ companyId: A.companyId });
    const inv = await invoice(s, [{ productId: svc, quantity: 1, unitPriceMinor: 80_000, vatCode: 'T19' }, { designation: 'Transport', quantity: 1, unitPriceMinor: 20_000, vatCode: 'T19' }]);
    expect(await balance(s)).toBe(119_000); expect(inv.receiving).toMatchObject({ invoicedQty: 0, remainingQty: 0, pct: null }); expect(inv.lines.map((l: Any) => l.stockable)).toEqual([false, false]);
    refused(await draftReceipt({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[0].id, quantity: 1 }] }), 'NOT_STOCKABLE');
    expect(await StockMovement.countDocuments({ companyId: A.companyId })).toBe(moves);
  });
});

describe('rapprochement flexible de documents indépendants', () => {
  it('commande, facture et réception créées séparément puis reliées ; contrôles, propagation, historique et retrait', async () => {
    const s = await supplier(); const p = await product(); const other = await product();
    const o = ok(await A.j.post('/purchase-orders', { supplierId: s, lines: [{ productId: p, quantity: 10, unitPriceMinor: 10_000, vatCode: 'EXO' }] }), 201); ok(await A.j.post(`/purchase-orders/${o.id}/confirm`));
    const inv = await invoice(s, [{ productId: p, quantity: 10, unitPriceMinor: 10_000, vatCode: 'EXO' }]);
    const rec = await receive({ supplierId: s, lines: [{ productId: p, quantity: 6, unitPriceMinor: 10_000 }, { productId: other, quantity: 2, unitPriceMinor: 500 }] });
    const before = { inv: (await PurchaseInvoice.findById(inv.id).lean())!.lines.map((l) => [l.quantity, l.unitPriceMinor, l.designation]), rec: (await GoodsReceipt.findById(rec.id).lean())!.lines.map((l) => [l.quantity, l.valueMinor]) };
    const c = ok(await A.j.get(`/purchase-links/candidates?type=invoice&id=${inv.id}`)).items; expect(c.map((x: Any) => x.kind).sort()).toEqual(['invoice_receipt', 'order_invoice']);
    ok(await A.j.post('/purchase-links', { kind: 'order_invoice', orderId: o.id, orderLineId: o.lines[0].id, invoiceId: inv.id, invoiceLineId: inv.lines[0].id, quantity: 10 }), 201);
    const base = { kind: 'invoice_receipt', invoiceId: inv.id, invoiceLineId: inv.lines[0].id, receiptId: rec.id };
    refused(await A.j.post('/purchase-links', { ...base, receiptLineId: rec.lines[1].id, quantity: 1 }), 'PRODUCT_MISMATCH');
    refused(await A.j.post('/purchase-links', { ...base, receiptLineId: rec.lines[0].id, quantity: 7 }), 'QUANTITY_EXCEEDED');
    const link = ok(await A.j.post('/purchase-links', { ...base, receiptLineId: rec.lines[0].id, quantity: 6 }), 201);
    // la commande suivie par la facture est aussi servie par la réception
    expect(ok(await A.j.get(`/purchase-orders/${o.id}`))).toMatchObject({ status: 'partially_received', lines: [{ invoicedQty: 10, receivedQty: 6 }] });
    expect({ inv: (await PurchaseInvoice.findById(inv.id).lean())!.lines.map((l) => [l.quantity, l.unitPriceMinor, l.designation]), rec: (await GoodsReceipt.findById(rec.id).lean())!.lines.map((l) => [l.quantity, l.valueMinor]) }).toEqual(before);
    const related = ok(await A.j.get(`/purchase-links/related?type=invoice&id=${inv.id}`)); expect(related.orders.map((x: Any) => x.number)).toEqual([o.number]); expect(related.receipts.map((x: Any) => x.number)).toEqual([rec.number]);
    ok(await A.j.post(`/purchase-links/${link.id}/remove`, { reason: 'Mauvaise réception' }));
    expect((await getInv(inv.id)).receiving.receivedQty).toBe(0); expect((await getInv(inv.id)).receiptLinks[0]).toMatchObject({ status: 'removed', removeReason: 'Mauvaise réception' });
    const foreign = await supplier(); const r2 = await receive({ supplierId: foreign, lines: [{ productId: p, quantity: 1, unitPriceMinor: 10_000 }] });
    refused(await A.j.post('/purchase-links', { ...base, receiptId: r2.id, receiptLineId: r2.lines[0].id, quantity: 1 }), 'SUPPLIER_MISMATCH');
    expect((await A.j.post(`/purchase-orders/${o.id}/cancel`, { reason: 'Après réception' })).status).toBe(409);
    await consistency();
  });
  it('même article sur deux lignes à des prix différents : le lien suit la ligne choisie', async () => {
    const s = await supplier(); const p = await product();
    const inv = await invoice(s, [{ productId: p, quantity: 2, unitPriceMinor: 10_000, vatCode: 'EXO' }, { productId: p, quantity: 2, unitPriceMinor: 30_000, vatCode: 'EXO' }]);
    const r = await receive({ purchaseInvoiceId: inv.id, lines: [{ invoiceLineId: inv.lines[1].id, quantity: 2 }] });
    expect(r.lines[0].valueMinor).toBe(60_000); expect((await getInv(inv.id)).lines.map((l: Any) => l.receivedQty)).toEqual([0, 2]);
  });
  it('commande étrangère en EUR et alerte d’un dossier d’importation ouvert', async () => {
    const s = await german(); const p = await product();
    const file = ok(await A.j.post('/imports', { supplierId: s, currency: 'EUR', exchangeRate: 3.4, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }), 201);
    const o = ok(await A.j.post('/purchase-orders', { supplierId: s, lines: [eurLine(p, 2)] }), 201); expect(o.currency).toBe('EUR'); ok(await A.j.post(`/purchase-orders/${o.id}/confirm`));
    const d = ok(await draftReceipt({ purchaseOrderId: o.id, exchangeRate: 3.2, lines: [{ orderLineId: o.lines[0].id, quantity: 2 }] }), 201);
    expect(d.warnings[0]).toContain(file.number); expect(d.lines[0].valueMinor).toBe(6_400_000);
  });
});

describe('documents antérieurs non migrés', () => {
  it('une commande réceptionnée avant la refonte se facture une seule fois, sans second décompte', async () => {
    const s = await supplier(); const p = await product();
    const o = ok(await A.j.post('/purchase-orders', { supplierId: s, lines: [{ productId: p, quantity: 5, unitPriceMinor: 1_000, vatCode: 'EXO' }] }), 201); ok(await A.j.post(`/purchase-orders/${o.id}/confirm`));
    const r = await receive({ purchaseOrderId: o.id, lines: [{ orderLineId: o.lines[0].id, quantity: 5 }] });
    // état laissé par l'ancienne version : aucun marqueur de suivi ni lien
    await PurchaseLink.deleteMany({ receiptId: r.id }); await GoodsReceipt.collection.updateOne({ number: r.number, companyId: A.companyId }, { $unset: { flow: 1, currency: 1 } });
    const draft = ok(await A.j.get(`/purchase-invoices/from-order/${o.id}`));
    const inv = await invoice(s, draft.lines, { purchaseOrderId: o.id });
    expect(inv.receiving).toMatchObject({ receivedQty: 5, remainingQty: 0 });
    expect(ok(await A.j.get(`/purchase-orders/${o.id}`)).lines[0]).toMatchObject({ receivedQty: 5, invoicedQty: 5 });
    refused(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [{ receiptId: r.id, receiptLineId: r.lines[0].id }] }), 'NOTHING_TO_BILL');
    await PurchaseLink.create({ companyId: A.companyId, supplierId: s, kind: 'order_receipt', orderId: o.id, orderLineId: o.lines[0].id, receiptId: r.id, receiptLineId: r.lines[0].id, quantity: 5, migrated: true });
  });
});

describe('doublons, rejeux et concurrence', () => {
  it('numéro de facture et bon de livraison fournisseur uniques ; deux réceptions identiques sans référence restent possibles', async () => {
    const s = await supplier(); const p = await product(); const body = { supplierId: s, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] };
    await draftInvoice(s, [{ productId: p, quantity: 1, unitPriceMinor: 100, vatCode: 'EXO' }], { supplierInvoiceNumber: 'AB 12' });
    refused(await A.j.post('/purchase-invoices', { supplierId: s, supplierInvoiceNumber: 'ab12', lines: [{ productId: p, quantity: 1, unitPriceMinor: 100, vatCode: 'EXO' }] }), 'DUPLICATE_SUPPLIER_INVOICE');
    await receive({ ...body, deliveryNoteRef: 'BL 77' }); const dup = ok(await draftReceipt({ ...body, deliveryNoteRef: 'bl77' }), 201);
    refused(await A.j.post(`/goods-receipts/${dup.id}/validate`), 'DUPLICATE_DELIVERY_NOTE');
    await receive(body); await receive(body); expect(await levelOf(A, p)).toEqual({ qty: 3, value: 300 });
  });
  it('rejeu d’une réception, d’une facture et d’un paiement avec la même clé : un seul document', async () => {
    const s = await supplier(); const p = await product(); const auth = { Authorization: `Bearer ${A.token}` };
    const twice = async (url: string, body: object, key: string) => { const send = () => api().post(`/api/v1${url}`).set({ ...auth, 'Idempotency-Key': key }).send(body); const rs = [...(await Promise.all([send(), send()])), await send()]; expect(rs.map((r) => r.status).sort(), JSON.stringify(rs.map((r) => r.body))).toEqual([200, 200, 201]); expect(new Set(rs.map((r) => r.body.id)).size).toBe(1); return rs[0]!.body; };
    await twice('/goods-receipts', { supplierId: s, warehouseId: A.w1, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100 }] }, 'rec-key-0001');
    expect(await GoodsReceipt.countDocuments({ supplierId: s })).toBe(1);
    const i = await twice('/purchase-invoices', { supplierId: s, supplierInvoiceNumber: 'REJEU-1', lines: [{ productId: p, quantity: 1, unitPriceMinor: 100_000, vatCode: 'EXO' }] }, 'inv-key-0001'); ok(await validate(i.id));
    const bank0 = await account(bank);
    await twice('/supplier-payments', { supplierId: s, treasuryAccountId: bank, method: 'transfer', allocations: [{ purchaseInvoiceId: i.id, amountMinor: 40_000 }] }, 'pay-key-0001');
    expect(await account(bank)).toBe(bank0 - 40_000); expect(await SupplierPayment.countDocuments({ supplierId: s })).toBe(1);
    refused(await api().post('/api/v1/supplier-payments').set({ ...auth, 'Idempotency-Key': 'pay-key-0001' }).send({ supplierId: s, treasuryAccountId: bank, method: 'transfer', allocations: [{ purchaseInvoiceId: i.id, amountMinor: 1 }] }), 'IDEMPOTENCY_MISMATCH');
    expect((await validate(i.id)).status).toBe(409);
  });
  it('deux facturations, deux réceptions et deux imputations simultanées : une seule réussit à chaque fois', async () => {
    const s = await supplier(); const p = await product();
    const r = await receive({ supplierId: s, lines: [{ productId: p, quantity: 5, unitPriceMinor: 1_000 }] });
    const line = { productId: p, quantity: 5, unitPriceMinor: 1_000, vatCode: 'EXO', receipts: [{ receiptId: r.id, receiptLineId: r.lines[0].id, quantity: 5 }] };
    const [a, b] = [await draftInvoice(s, [line]), await draftInvoice(s, [line])];
    expect((await Promise.all([validate(a.id), validate(b.id)])).map((x) => x.status).sort()).toEqual([200, 409]); expect(await balance(s)).toBe(5_000);
    const inv = await invoice(s, [{ productId: p, quantity: 4, unitPriceMinor: 1_000, vatCode: 'EXO' }]);
    const drafts = await Promise.all([draftReceipt(fromInvoice(inv, 4)), draftReceipt(fromInvoice(inv, 4))]);
    const rs = await Promise.all(drafts.map((d) => A.j.post(`/goods-receipts/${ok(d, 201).id}/validate`)));
    expect(rs.map((x) => x.status).sort()).toEqual([200, 409]); expect(await levelOf(A, p)).toEqual({ qty: 9, value: 9_000 });
    const adv = ok(await pay(s, { amountMinor: 3_000 }), 201);
    const ap = await Promise.all([inv.id, inv.id].map((id) => A.j.post(`/supplier-payments/${adv.id}/applications`, { purchaseInvoiceId: id, amountMinor: 3_000 })));
    expect(ap.map((x) => x.status).sort()).toEqual([201, 409]); expect((await getInv(inv.id)).paidMinor).toBe(3_000);
    await consistency();
  });
});

describe('migration des achats antérieurs', () => {
  it('simulation sans écriture ; liens reconstitués sans toucher montants, stock ni soldes ; rejouable ; plus de double facturation', async () => {
    const C = await logisticsCompany('Ancienne', 'admin@ancienne.test'); const P = C.products.a19;
    const o = ok(await C.j.post('/purchase-orders', { supplierId: C.supplierId, lines: [{ productId: P, quantity: 10, unitPriceMinor: 10_000 }] }), 201); ok(await C.j.post(`/purchase-orders/${o.id}/confirm`));
    const rec = async (q: number) => { const d = ok(await C.j.post('/goods-receipts', { purchaseOrderId: o.id, warehouseId: C.w1, lines: [{ orderLineId: o.lines[0].id, quantity: q }] }), 201); return ok(await C.j.post(`/goods-receipts/${d.id}/validate`)); };
    const r1 = await rec(4); await rec(4);
    const d = ok(await C.j.post('/purchase-invoices', { supplierId: C.supplierId, purchaseOrderId: o.id, supplierInvoiceNumber: 'OLD-1', lines: [{ orderLineId: o.lines[0].id, productId: P, quantity: 6, unitPriceMinor: 10_000 }] }), 201);
    ok(await C.j.post(`/purchase-invoices/${d.id}/validate`));
    const direct = ok(await C.j.post('/purchase-invoices', { supplierId: C.supplierId, supplierInvoiceNumber: 'OLD-2', lines: [{ productId: P, quantity: 2, unitPriceMinor: 10_000 }] }), 201); ok(await C.j.post(`/purchase-invoices/${direct.id}/validate`));
    const acc = ok(await C.j.post('/treasury/accounts', { code: 'B', name: 'Banque', type: 'bank', openingBalanceMinor: 1_000_000 }), 201).id;
    ok(await C.j.post('/supplier-payments', { supplierId: C.supplierId, treasuryAccountId: acc, method: 'transfer', allocations: [{ purchaseInvoiceId: d.id, amountMinor: 1_000 }] }), 201);
    // retour à la forme des données de l'ancienne version
    const q = { companyId: C.companyId };
    await PurchaseLink.collection.deleteMany(q);
    await PurchaseOrder.collection.updateMany(q, { $unset: { flow: 1, currency: 1, exchangeRate: 1 } });
    await GoodsReceipt.collection.updateMany(q, { $unset: { flow: 1, currency: 1, exchangeRate: 1, 'lines.$[].invoicedQty': 1, 'lines.$[].invoicedValueMinor': 1, 'lines.$[].valuation': 1, 'lines.$[].rejectedQty': 1 } });
    await PurchaseInvoice.collection.updateMany(q, { $unset: { flow: 1, currency: 1, exchangeRate: 1, base: 1, settledBaseMinor: 1, schedule: 1, supplierRefKey: 1, 'lines.$[].receivedQty': 1, 'lines.$[].receivedValueMinor': 1, 'lines.$[].stockable': 1, 'lines.$[].baseNetMinor': 1 } });
    await SupplierPayment.collection.updateMany(q, { $unset: { currency: 1, exchangeRate: 1, foreignAmountMinor: 1, unallocatedMinor: 1, 'allocations.$[].baseAtInvoiceMinor': 1 } });
    const snapshot = async () => JSON.stringify([await GoodsReceipt.collection.find(q).toArray(), await PurchaseInvoice.collection.find(q).toArray(), await SupplierPayment.collection.find(q).toArray()]);
    const before = await snapshot(); const stock = await levelOf(C, P);
    const dry = (await migratePurchases({ dryRun: true })).companies.find((c) => c.company === 'Ancienne')!;
    expect(dry.links).toEqual({ order_receipt: 2, order_invoice: 1, invoice_receipt: 2 }); expect(await snapshot()).toBe(before); expect(await PurchaseLink.countDocuments(q)).toBe(0);
    const done = (await migratePurchases({ dryRun: false })).companies.find((c) => c.company === 'Ancienne')!;
    expect(done.controlAfter).toEqual(done.control); expect(done.anomalies.join(' ')).toContain('2 unité(s) sans réception');
    expect(await levelOf(C, P)).toEqual(stock);
    const old = ok(await C.j.get(`/purchase-invoices/${d.id}`)); expect(old).toMatchObject({ currency: 'TND', exchangeRate: 1, receiving: { receivedQty: 6, remainingQty: 0 }, paidMinor: 1_000 });
    expect(old.receiptLinks.map((l: Any) => [l.quantity, l.migrated])).toEqual([[4, true], [2, true]]);
    expect(ok(await C.j.get(`/goods-receipts/${r1.id}`)).lines[0]).toMatchObject({ invoicedQty: 4, toInvoiceQty: 0 });
    const left = ok(await C.j.get(`/purchase-invoices/billable-receipts?supplierId=${C.supplierId}`)).items; expect(left.map((x: Any) => x.availableQty)).toEqual([2]);
    // ancienne facture directe : aucune réception automatique (stock à vérifier)
    expect(ok(await C.j.get(`/purchase-invoices/${direct.id}`)).receiving).toMatchObject({ closed: true, remainingQty: 0 });
    refused(await C.j.post('/goods-receipts', { purchaseInvoiceId: direct.id, warehouseId: C.w1, lines: [{ invoiceLineId: direct.lines[0].id, quantity: 1 }] }), 'RECEIVING_CLOSED');
    const again = (await migratePurchases({ dryRun: false })).companies.find((c) => c.company === 'Ancienne')!; expect(again).toMatchObject({ orders: 0, receipts: 0, invoices: 0, payments: 0, links: { order_invoice: 0, order_receipt: 0, invoice_receipt: 0 } });
    expect(ok(await C.j.get('/accounting/consistency')).issues).toEqual([]); expect(ok(await C.j.get('/stock/consistency')).consistent).toBe(true);
  });
});

describe('sécurité', () => {
  it('droits séparés et isolation entre sociétés', async () => {
    const s = await supplier(); const p = await product(); const inv = await invoice(s, [{ productId: p, quantity: 1, unitPriceMinor: 100_000, vatCode: 'EXO' }]);
    const rec = await receive({ supplierId: s, lines: [{ productId: p, quantity: 1, unitPriceMinor: 100_000 }] });
    const as = async (email: string, perms: string[]) => { await makeUser(A.companyId, email, perms); return J((await login(email)).token); };
    const viewer = await as('voir@achats.test', ['purchases:view']);
    const link = { kind: 'invoice_receipt', invoiceId: inv.id, invoiceLineId: inv.lines[0].id, receiptId: rec.id, receiptLineId: rec.lines[0].id, quantity: 1 };
    expect((await viewer.post('/purchase-links', link)).status).toBe(403); expect((await viewer.post('/supplier-payments', {})).status).toBe(403); expect((await viewer.get('/supplier-payments')).status).toBe(403);
    expect(ok(await viewer.get(`/purchase-links/related?type=invoice&id=${inv.id}`)).payments).toEqual([]);
    const c = ok(await pay(s, { method: 'check', cheque: { number: '9009', dueDate: today() }, allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 100_000 }] }), 201);
    const clerk = await as('depot@achats.test', ['treasury:view', 'treasury:update']);
    ok(await clerk.post(`/supplier-payments/${c.id}/cheque`, { status: 'deposited' })); expect((await clerk.post(`/supplier-payments/${c.id}/cheque`, { status: 'cashed' })).status).toBe(403);
    expect((await B.j.get(`/purchase-invoices/${inv.id}`)).status).toBe(404); expect((await B.j.get(`/supplier-payments/${c.id}`)).status).toBe(404);
    expect((await B.j.post('/purchase-links', link)).status).toBe(400); expect((await B.j.post(`/supplier-payments/${c.id}/cheque`, { status: 'cashed' })).status).toBe(404);
    expect((await A.j.post('/purchase-invoices', { supplierId: s, supplierInvoiceNumber: 'TRICHE', lines: [{ productId: p, quantity: 1, unitPriceMinor: 1, vatCode: 'EXO', netHtMinor: 0 }] })).status).toBe(422);
  });
});
