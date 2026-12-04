/** Corrections du module Achats (Achat.pdf) : devise de la fiche fournisseur, suivi des commandes, réceptions, factures, PDF, migration. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app, authed, binaryParser, login, makeUser, pdfText, PWD, setupDb, teardownDb } from './helpers.js';
import { logisticsCompany, type LCtx } from './sales.helpers.js';
import { Supplier } from '../src/models/supplier.model.js';
import { StockMovement, PurchaseOrder, ExchangeRate } from '../src/models/logistics.model.js';
import { migrateSupplierCurrency } from '../src/modules/migrations/supplier-currency.migration.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let seq = 0;
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const refused = (r: { status: number; body: Any }, code: string, status = 409) => { expect(r.status, JSON.stringify(r.body)).toBe(status); expect(r.body.error.code).toBe(code); };
const product = async (extra: object = {}) => ok(await A.j.post('/products', { reference: `AC${++seq}`, name: `Article AC ${seq}`, unitId: A.unitId, vatRateCode: 'T19', purchasePriceMinor: 100_000, salePriceMinor: 900_000, ...extra }), 201).id as string;
const supplier = async (extra: object = {}) => ok(await A.j.post('/suppliers', { name: `Fournisseur AC ${++seq}`, taxId: `AC-${seq}`, currency: 'TND', ...extra }), 201).id as string;
const order = async (supplierId: string, lines: object[], extra: object = {}) => ok(await A.j.post('/purchase-orders', { supplierId, lines, ...extra }), 201);
const confirmed = async (supplierId: string, lines: object[], extra: object = {}) => ok(await A.j.post(`/purchase-orders/${(await order(supplierId, lines, extra)).id}/confirm`));
const receipt = (o: Any, quantities: number[]) => A.j.post('/goods-receipts', { purchaseOrderId: o.id, warehouseId: A.w1, lines: quantities.map((q, i) => ({ orderLineId: o.lines[i].id, quantity: q })).filter((l) => l.quantity > 0) });
const receive = async (o: Any, quantities: number[]) => ok(await A.j.post(`/goods-receipts/${ok(await receipt(o, quantities), 201).id}/validate`));
const tracking = async (id: string) => ok(await A.j.get(`/purchase-orders/${id}/tracking`));
const pdf = async (path: string, token = A.token) => request(app).get(`/api/v1${path}`).set(authed(token)).buffer(true).parse(binaryParser);
const draftFrom = async (lines: object[]) => ok(await A.j.post('/purchase-invoices/draft-from-receipts', { lines }));
const invoiceFrom = async (draft: Any, extra: object = {}) => ok(await A.j.post('/purchase-invoices', { ...draft, supplierInvoiceNumber: `FA-${++seq}`, lines: draft.lines.map(({ vatCode, orderLineId, ...l }: Any) => ({ ...l, vatCode, ...(orderLineId && { orderLineId }) })), ...extra }), 201);

beforeAll(async () => { await setupDb(); A = await logisticsCompany('Achats', 'admin@ac.test'); B = await logisticsCompany('Voisine', 'admin@voisine.test'); });
afterAll(teardownDb);

describe('devise de la fiche fournisseur', () => {
  it('obligatoire à la création ; reprise sur commande et facture ; non modifiable sur le document', async () => {
    expect((await A.j.post('/suppliers', { name: 'Sans devise', taxId: 'SD-1' })).status).toBe(400);
    const tnd = await supplier(); const eur = await supplier({ isForeign: true, currency: 'EUR' }); const localEur = await supplier({ currency: 'EUR' }); const p = await product();
    expect((await order(tnd, [{ productId: p, quantity: 1 }])).currency).toBe('TND');
    for (const s of [eur, localEur]) expect((await order(s, [{ productId: p, quantity: 1, unitPriceMinor: 5_000 }])).currency).toBe('EUR');
    const inv = ok(await A.j.post('/purchase-invoices', { supplierId: eur, supplierInvoiceNumber: 'E-1', lines: [{ productId: p, quantity: 1, unitPriceMinor: 5_000 }] }), 201); expect(inv.currency).toBe('EUR');
    refused(await A.j.post('/purchase-orders', { supplierId: eur, currency: 'TND', lines: [{ productId: p, quantity: 1, unitPriceMinor: 1 }] }), 'CURRENCY_MISMATCH');
    refused(await A.j.post('/purchase-invoices', { supplierId: tnd, currency: 'EUR', supplierInvoiceNumber: 'E-2', lines: [{ productId: p, quantity: 1, unitPriceMinor: 1 }] }), 'CURRENCY_MISMATCH');
  });
  it('un changement de devise ne touche ni les commandes, ni les factures, ni les réceptions enregistrées', async () => {
    const s = await supplier(); const p = await product(); const o = await confirmed(s, [{ productId: p, quantity: 4, unitPriceMinor: 100_000 }]);
    const draft = await order(s, [{ productId: p, quantity: 1, unitPriceMinor: 1_000 }]);
    ok(await A.j.put(`/suppliers/${s}`, { currency: 'EUR' }));
    expect(ok(await A.j.get(`/purchase-orders/${o.id}`)).currency).toBe('TND');
    // brouillon repris : sa devise reste la sienne
    expect(ok(await A.j.put(`/purchase-orders/${draft.id}`, { supplierId: s, lines: [{ productId: p, quantity: 2, unitPriceMinor: 1_000 }] })).currency).toBe('TND');
    const r = await receive(o, [4]); expect(r.currency).toBe('TND');
    const d = await draftFrom([{ receiptId: r.id, receiptLineId: r.lines[0].id }]); expect(d.currency).toBe('TND'); expect((await invoiceFrom(d)).currency).toBe('TND');
    expect((await order(s, [{ productId: p, quantity: 1, unitPriceMinor: 1 }])).currency).toBe('EUR');
  });
  it('fournisseur historique sans devise : rien n’est supposé ; la migration n’attribue que ce que les transactions établissent', async () => {
    const p = await product(); const only = await supplier({ currency: 'EUR' }); const mixed = await supplier({ currency: 'EUR' }); const none = await supplier();
    await order(only, [{ productId: p, quantity: 1, unitPriceMinor: 10 }]); await order(mixed, [{ productId: p, quantity: 1, unitPriceMinor: 10 }]);
    ok(await A.j.put(`/suppliers/${mixed}`, { currency: 'TND' })); await order(mixed, [{ productId: p, quantity: 1, unitPriceMinor: 10 }]);
    await Supplier.updateMany({ _id: { $in: [only, mixed, none] } }, { $unset: { currency: 1 } });
    refused(await A.j.post('/purchase-orders', { supplierId: none, lines: [{ productId: p, quantity: 1, unitPriceMinor: 1 }] }), 'SUPPLIER_CURRENCY_MISSING', 422);
    const before = await PurchaseOrder.find().sort({ _id: 1 }).lean();
    const dry = await migrateSupplierCurrency({ dryRun: true }); const mine = (r: typeof dry) => r.companies.find((c) => c.company === 'Achats')!;
    expect(mine(dry)).toMatchObject({ withoutCurrency: 3, assigned: [{ currency: 'EUR' }] }); expect(mine(dry).undetermined.map((u) => u.reason).sort()).toEqual(['aucune transaction enregistrée', 'transactions en plusieurs devises : EUR (1), TND (1)']);
    expect((await Supplier.findById(only).lean())!.currency).toBeUndefined();
    await migrateSupplierCurrency({ dryRun: false }); expect((await Supplier.findById(only).lean())!.currency).toBe('EUR'); expect((await Supplier.findById(mixed).lean())!.currency).toBeUndefined();
    expect(mine(await migrateSupplierCurrency({ dryRun: false })).assigned).toEqual([]);
    expect(await PurchaseOrder.find().sort({ _id: 1 }).lean()).toEqual(before);
  });
});

describe('commande : suivi, liste, aperçu', () => {
  it('prix d’achat repris de l’article ; aperçu identique à l’enregistrement, sans rien écrire', async () => {
    const s = await supplier(); const p = await product({ purchasePriceMinor: 123_000, salePriceMinor: 999_000 }); const count = await PurchaseOrder.countDocuments();
    const preview = ok(await A.j.post('/purchase-orders/preview', { lines: [{ productId: p, quantity: 3 }] }));
    expect(preview).toMatchObject({ currency: 'TND', lines: [{ netHtMinor: 369_000, ttcMinor: 439_110 }], totals: { totalHtMinor: 369_000, totalTtcMinor: 439_110 } }); expect(await PurchaseOrder.countDocuments()).toBe(count);
    const o = await order(s, [{ productId: p, quantity: 3 }]); expect(o.lines[0]).toMatchObject({ unitPriceMinor: 123_000, netHtMinor: 369_000, ttcMinor: 439_110 }); expect(o.totals.totalTtcMinor).toBe(439_110);
  });
  it('réceptions partielles puis totale (A : 10, B : 5) ; avancements réels dans la fiche et la liste ; aucune dette, aucun paiement', async () => {
    const s = await supplier(); const a = await product(); const b = await product(); const service = await product({ kind: 'service' });
    const o = await confirmed(s, [{ productId: a, quantity: 10 }, { productId: b, quantity: 5 }, { productId: service, quantity: 1 }]);
    expect(await tracking(o.id)).toMatchObject({ reception: { pct: 0, label: 'Non réceptionnée', count: 0 }, billing: { pct: 0, label: 'Non facturée' } });
    expect((await Supplier.findById(s).lean())!.balanceMinor).toBe(0); expect(await StockMovement.countDocuments({ productId: a })).toBe(0);
    const r1 = await receive(o, [4, 2]);
    let t = await tracking(o.id); expect(t.reception).toMatchObject({ pct: 40, label: 'Partiellement réceptionnée', count: 1, validatedCount: 1 });
    expect(t.lines.slice(0, 2).map((l: Any) => [l.received, l.remainingToReceive, l.receivedNotInvoiced, l.remainingToBill])).toEqual([[4, 6, 4, 10], [2, 3, 2, 5]]);
    expect(t.lines[2]).toMatchObject({ receivable: false, received: null, remainingToReceive: null, remainingToBill: 1 });
    refused(await receipt(o, [7, 0]), 'QUANTITY_EXCEEDED');
    expect((await A.j.post('/goods-receipts', { purchaseOrderId: o.id, warehouseId: A.w1, lines: [{ orderLineId: o.lines[0].id, quantity: -1 }] })).status).toBe(422);
    const draft = ok(await receipt(o, [6, 3]), 201); expect((await tracking(o.id)).lines[0]).toMatchObject({ received: 4, inDraftReceipts: 6 });
    const both = await Promise.all([A.j.post(`/goods-receipts/${draft.id}/validate`), A.j.post(`/goods-receipts/${draft.id}/validate`)]); expect(both.map((x) => x.status).sort()).toEqual([200, 409]);
    t = await tracking(o.id); expect(t.reception).toMatchObject({ pct: 100, label: 'Totalement réceptionnée', count: 2 }); expect(t.lines.map((l: Any) => l.received)).toEqual([10, 5, null]);
    expect(await StockMovement.countDocuments({ productId: a })).toBe(2);
    // Facture groupée des deux réceptions, partielle : 3 des 4 unités de A de la première, et la seconde entière
    const r2 = ok(await A.j.get(`/goods-receipts/${draft.id}`)); expect(r2).toMatchObject({ orderNumber: o.number, billing: { pct: 0, label: 'Non facturée' } });
    const d = await draftFrom([{ receiptId: r1.id, receiptLineId: r1.lines[0].id, quantity: 3 }, { receiptId: r2.id, receiptLineId: r2.lines[0].id }]);
    expect(d.lines).toHaveLength(1); expect(d.lines[0].quantity).toBe(9);
    const movements = await StockMovement.countDocuments({ productId: a, reason: 'receipt' });
    const inv = await invoiceFrom(d); expect(inv.paymentTerms).toBe(o.paymentTerms);
    ok(await A.j.post(`/purchase-invoices/${inv.id}/validate`));
    expect(await StockMovement.countDocuments({ productId: a, reason: 'receipt' })).toBe(movements);
    t = await tracking(o.id); expect(t.lines[0]).toMatchObject({ invoiced: 9, receivedNotInvoiced: 1, remainingToBill: 1 }); expect(t.billing).toMatchObject({ label: 'Partiellement facturée', validatedCount: 1 });
    refused(await A.j.post('/purchase-invoices/draft-from-receipts', { lines: [{ receiptId: r1.id, receiptLineId: r1.lines[0].id, quantity: 2 }] }), 'QUANTITY_EXCEEDED');
    const listed = ok(await A.j.get(`/purchase-orders?supplierId=${s}`)).items[0]; expect(listed).toMatchObject({ number: o.number, reception: { pct: 100, state: 'full' }, billing: { state: 'partial' } }); expect(listed.lines).toBeUndefined();
    expect(ok(await A.j.get(`/goods-receipts?supplierId=${s}`)).items.map((x: Any) => x.billing.state)).toEqual(['partial', 'partial']);
  });
  it('commande annulée : aucune réception ; conditions de paiement figées', async () => {
    const s = await supplier({ paymentTerms: '30 jours' }); const p = await product(); const o = await confirmed(s, [{ productId: p, quantity: 1 }]);
    ok(await A.j.put(`/suppliers/${s}`, { paymentTerms: 'Comptant' })); expect(ok(await A.j.get(`/purchase-orders/${o.id}`)).paymentTerms).toBe('30 jours');
    ok(await A.j.post(`/purchase-orders/${o.id}/cancel`, { reason: 'Annulation' })); refused(await receipt(o, [1]), 'CONFLICT');
  });
});

describe('facture directe de services', () => {
  it.each(['Transport', 'Maintenance'])('%s : dette créée, aucune entrée en stock, aucune commande ni réception fictive', async (name) => {
    const s = await supplier({ paymentTerms: 'Comptant' }); const p = await product({ kind: 'service', name }); const orders = await PurchaseOrder.countDocuments(); const moves = await StockMovement.countDocuments();
    const draft = ok(await A.j.post('/purchase-invoices', { supplierId: s, supplierInvoiceNumber: `S-${++seq}`, paymentTerms: '30 jours fin de mois', lines: [{ productId: p, quantity: 1, unitPriceMinor: 200_000 }] }), 201);
    const inv = ok(await A.j.post(`/purchase-invoices/${draft.id}/validate`)); expect(inv).toMatchObject({ paymentTerms: '30 jours fin de mois', balanceDueMinor: 238_000, currency: 'TND' });
    expect((await Supplier.findById(s).lean())!.balanceMinor).toBe(238_000); expect(await StockMovement.countDocuments()).toBe(moves); expect(await PurchaseOrder.countDocuments()).toBe(orders);
    expect(ok(await A.j.put(`/suppliers/${s}`, { paymentTerms: '60 jours' })) && ok(await A.j.get(`/purchase-invoices/${draft.id}`)).paymentTerms).toBe('30 jours fin de mois');
  });
});

describe('PDF, droits et sociétés', () => {
  it('commande en devise et bon de réception : contenu enregistré ; droits ; isolation', async () => {
    const s = await supplier({ isForeign: true, currency: 'EUR', name: 'Werk Export' }); const p = await product(); const o = await confirmed(s, [{ productId: p, quantity: 2, unitPriceMinor: 150_000 }], { exchangeRate: 3.3 });
    const file = await pdf(`/purchase-orders/${o.id}/pdf`); expect(file.status).toBe(200); expect(file.headers['content-disposition']).toContain(`${o.number}.pdf`);
    const text = pdfText(file.body); for (const x of ['BON DE COMMANDE', o.number, 'Werk Export', 'ADRESSE DE R', '1 500,00', 'EUR']) expect(text.replace(/\s+/g, ' '), x).toContain(x.replace(/\s+/g, ' '));
    const r = ok(await A.j.post(`/goods-receipts/${ok(await A.j.post('/goods-receipts', { purchaseOrderId: o.id, warehouseId: A.w1, exchangeRate: 3.3, lines: [{ orderLineId: o.lines[0].id, quantity: 2 }] }), 201).id}/validate`)); const slip = await pdf(`/goods-receipts/${r.id}/pdf`); expect(slip.status).toBe(200);
    const body = pdfText(slip.body); for (const x of ['BON DE R', r.number, o.number, 'Werk Export']) expect(body, x).toContain(x); expect(body).not.toContain('Total TTC');
    for (const path of [`/purchase-orders/${o.id}/pdf`, `/goods-receipts/${r.id}/pdf`, `/purchase-orders/${o.id}/tracking`]) expect((await pdf(path, B.token)).status).toBe(404);
    await makeUser(A.companyId, 'sans@ac.test', ['products:view']); const none = (await login('sans@ac.test', PWD)).token;
    expect((await pdf(`/purchase-orders/${o.id}/pdf`, none)).status).toBe(403); expect((await request(app).post('/api/v1/purchase-orders/preview').set(authed(none)).send({ lines: [{ productId: p, quantity: 1 }] })).status).toBe(403);
  });
});

describe('taux de change : saisi seulement au paiement', () => {
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  it('commande, réception et facture en euros sans taux : dernier taux de la page « Taux de change » à la date du document', async () => {
    await ExchangeRate.deleteMany({ companyId: A.companyId });
    const s = await supplier({ isForeign: true, currency: 'EUR', name: 'Taux Export' }); const p = await product();
    const o = await confirmed(s, [{ productId: p, quantity: 10, unitPriceMinor: 10_000 }]); expect(o.exchangeRate).toBeNull();
    const body = (date: string) => ({ purchaseOrderId: o.id, warehouseId: A.w1, receiptDate: date, lines: [{ orderLineId: o.lines[0].id, quantity: 2 }] });
    const line = { productId: p, quantity: 1, unitPriceMinor: 10_000, vatCode: 'EXO' };
    const inv = ok(await A.j.post('/purchase-invoices', { supplierId: s, supplierInvoiceNumber: 'TX-1', lines: [line] }), 201); expect(inv.exchangeRate).toBeNull();
    // Tableau vide : le message dit où ajouter le taux, rien n'est inventé (le taux estimatif n'est pas utilisé)
    const none = await A.j.post('/goods-receipts', body(day(0))); refused(none, 'EXCHANGE_RATE_REQUIRED', 422); expect(none.body.error.message).toContain('Taux de change');
    refused(await A.j.post(`/purchase-invoices/${inv.id}/validate`), 'EXCHANGE_RATE_REQUIRED', 422);
    for (const [date, rate] of [[day(-10), 3.2], [day(-1), 3.4]] as const) ok(await A.j.post('/exchange-rates', { currency: 'EUR', date, rate }), 201);
    const draft = ok(await A.j.post('/goods-receipts', body(day(-5))), 201); expect(draft.lines[0].valuation.rate).toBe(3.2);
    expect(ok(await A.j.put(`/goods-receipts/${draft.id}`, body(day(0)))).lines[0].valuation.rate).toBe(3.4);
    const r = ok(await A.j.post(`/goods-receipts/${draft.id}/validate`)); expect(r.lines[0]).toMatchObject({ valueMinor: 680_000, valuation: { status: 'provisional', rate: 3.4 } });
    const done = ok(await A.j.post(`/purchase-invoices/${inv.id}/validate`)); expect(done).toMatchObject({ exchangeRate: 3.4, base: { totalTtcMinor: 340_000 } });
    // Au paiement le taux reste saisi ; l'écart avec le taux du tableau est constaté
    const cash = ok(await A.j.post('/treasury/accounts', { code: 'TXC', name: 'Caisse taux', type: 'cash', openingBalanceMinor: 10_000_000 }), 201).id;
    const payment = { supplierId: s, treasuryAccountId: cash, method: 'cash', allocations: [{ purchaseInvoiceId: inv.id, amountMinor: 10_000 }] };
    refused(await A.j.post('/supplier-payments', payment), 'EXCHANGE_RATE_REQUIRED', 422);
    expect(ok(await A.j.post('/supplier-payments', { ...payment, exchangeRate: 3.45 }), 201)).toMatchObject({ exchangeRate: 3.45, amountMinor: 345_000, fxMinor: 5_000 });
  });
});
