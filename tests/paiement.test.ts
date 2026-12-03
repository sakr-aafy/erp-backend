/**
 * Mission Paiement : module central (paiement fournisseur, encaissement client, dépense directe, virement, comptes, historique).
 * Les exemples chiffrés du cahier des charges (« Module Paiement ») sont reproduits en dinar (3 décimales).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, parseXlsx, binaryParser, setupDb, teardownDb } from './helpers.js';
import { J, api, line, logisticsCompany, plusDays, today, type LCtx } from './sales.helpers.js';
import { Expense, JournalEntry, SupplierPayment, TreasuryAccount, TreasuryMovement } from '../src/models/finance.model.js';
import { Invoice, Payment } from '../src/models/sales.model.js';
import { Customer } from '../src/models/customer.model.js';
import { Supplier } from '../src/models/supplier.model.js';
import { PurchaseInvoice } from '../src/models/logistics.model.js';
import { AuditLog } from '../src/models/audit-log.model.js';
import { migratePayments } from '../src/modules/migrations/payments.migration.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let main: string, petty: string, biat: string, bna: string, bankB: string; let product: string, productB: string, category: string; let seq = 0;
const dt = (n: number) => Math.round(n * 1000);
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const refused = (r: { status: number; body: Any }, status: number, code?: string) => { expect(r.status, JSON.stringify(r.body)).toBe(status); if (code) expect(r.body.error.code).toBe(code); return r.body; };
const account = async (id: string) => (await TreasuryAccount.findById(id))!.balanceMinor!;
const moves = (sourceId: string) => TreasuryMovement.countDocuments({ 'source.id': sourceId });
const entries = async (sourceId: string) => (await JournalEntry.find({ 'source.id': sourceId }).lean()).flatMap((e) => e.lines);
const role = async (sourceId: string, r: string) => (await entries(sourceId)).filter((l) => l.role === r).reduce((s, l) => s + (l.debitMinor ?? 0) - (l.creditMinor ?? 0), 0);
const post = (j: LCtx['j'], url: string, body: object, key: string) => api().post(`/api/v1${url}`).set({ Authorization: `Bearer ${(j === A.j ? A : B).token}`, 'Idempotency-Key': key }).send(body);

const mkProduct = async (c: LCtx) => ok(await c.j.post('/products', { reference: `PAY-${++seq}`, name: `Article ${seq}`, unitId: c.unitId, vatRateCode: 'EXO', purchasePriceMinor: 1000, salePriceMinor: dt(100), kind: 'service' }), 201).id as string;
const supplier = async (extra: object = {}, c: LCtx = A) => ok(await c.j.post('/suppliers', { currency: 'TND', name: `Société ${++seq}`, taxId: `PS-${seq}`, ...extra }), 201).id as string;
const customer = async (extra: object = {}, c: LCtx = A) => ok(await c.j.post('/customers', { name: `Client ${++seq}`, taxId: `PC-${seq}`, subjectToWithholding: false, ...extra }), 201).id as string;
const bill = async (supplierId: string, amount: number, extra: Any = {}, c: LCtx = A) => {
  const d = ok(await c.j.post('/purchase-invoices', { supplierId, supplierInvoiceNumber: `FF-${++seq}`, lines: [{ productId: c === A ? product : productB, quantity: 1, unitPriceMinor: amount, vatCode: 'EXO' }], ...extra }), 201);
  return ok(await c.j.post(`/purchase-invoices/${d.id}/validate`));
};
const invoice = async (customerId: string, amount: number, c: LCtx = A) => {
  const d = ok(await c.j.post('/invoices', { customerId, lines: [line(c === A ? product : productB, 1, { unitPriceMinor: amount })] }), 201);
  return ok(await c.j.post(`/invoices/${d.id}/validate`));
};
const supPay = (supplierId: string, body: Any) => A.j.post('/supplier-payments', { supplierId, treasuryAccountId: main, method: 'cash', ...body });
const receipt = (customerId: string, body: Any) => A.j.post('/customer-receipts', { customerId, treasuryAccountId: biat, method: 'transfer', ...body });
const purchaseInv = async (id: string) => (await PurchaseInvoice.findById(id))!;
const salesInv = async (id: string) => ok(await A.j.get(`/invoices/${id}`));
/** Invariants : comptabilité équilibrée et soldes cohérents, comptes = mouvements, reçu = affecté + disponible ≥ 0, factures jamais sur-réglées. */
const consistency = async (c: LCtx = A) => {
  const acc = ok(await c.j.get('/accounting/consistency')); expect(acc.issues, JSON.stringify(acc.issues)).toEqual([]);
  expect(ok(await c.j.get('/treasury/consistency')).consistent).toBe(true);
  for (const p of (ok(await c.j.get('/customer-receipts?limit=100')).items as Any[])) { expect(p.availableMinor).toBeGreaterThanOrEqual(0); if (p.status === 'active') expect(p.allocatedMinor + p.availableMinor).toBe(p.amountMinor); else expect(p.allocatedMinor).toBe(0); }
  for (const p of (ok(await c.j.get('/supplier-payments?limit=100')).items as Any[])) { expect(p.availableMinor).toBeGreaterThanOrEqual(0); if (p.status === 'active') expect(p.allocatedMinor + p.appliedMinor + p.availableMinor).toBe(p.foreignAmountMinor); }
  for (const i of await Invoice.find({ companyId: c.companyId, type: 'invoice', status: 'validated' }).select('_id').lean()) { const r = ok(await c.j.get(`/invoices/${i._id}/consistency`)); expect(r.consistent, JSON.stringify(r)).toBe(true); }
  for (const i of await PurchaseInvoice.find({ companyId: c.companyId, status: 'validated' }).lean()) expect(i.paidMinor ?? 0).toBeLessThanOrEqual(i.totals.totalTtcMinor!);
  for (const x of await Customer.find({ companyId: c.companyId }).select('_id').lean()) { const r = ok(await c.j.get(`/customers/${x._id}/balance-check`)); expect(r.consistent, JSON.stringify(r)).toBe(true); }
};

beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Machimex Test', 'admin@pay.test'); B = await logisticsCompany('Voisine Paie', 'admin@paybis.test');
  const acc = async (c: LCtx, code: string, name: string, type: string, opening: number) => ok(await c.j.post('/treasury/accounts', { code, name, type, openingBalanceMinor: opening }), 201).id as string;
  main = await acc(A, 'CAI', 'Caisse principale', 'cash', dt(10_000)); petty = await acc(A, 'PCAI', 'Petite caisse', 'cash', dt(500)); biat = await acc(A, 'BIAT', 'Banque BIAT', 'bank', dt(2_000)); bna = await acc(A, 'BNA', 'BNA', 'bank', 0); bankB = await acc(B, 'BIAT', 'Banque voisine', 'bank', dt(1_000));
  product = await mkProduct(A); productB = await mkProduct(B);
  category = ok(await A.j.post('/expense-categories', { name: 'Fournitures de bureau' }), 201).id;
});
afterAll(teardownDb);

describe('paiement fournisseur (cahier §4, scénarios 1 à 5)', () => {
  let s: string, p: Any, inv: Any;
  it('1 — 1 000 DT en espèces sans facture : caisse −1 000, disponible 1 000, aucune fausse facture, un seul mouvement', async () => {
    s = await supplier({ name: 'Société ABC' }); const before = await account(main); const invoices = await PurchaseInvoice.countDocuments({});
    p = ok(await supPay(s, { amountMinor: dt(1000), paidAt: today() }), 201);
    expect(p).toMatchObject({ number: expect.stringMatching(/^REG-/), availableMinor: dt(1000), allocatedMinor: 0, status: 'active' });
    expect(await account(main)).toBe(before - dt(1000)); expect(await PurchaseInvoice.countDocuments({})).toBe(invoices); expect(await moves(p.id)).toBe(1);
  });
  it('2 et 3 — affectation ultérieure de 700 : facture payée, disponible 300, aucun nouveau mouvement', async () => {
    inv = await bill(s, dt(700)); const before = await account(main);
    const open = ok(await A.j.get(`/supplier-payments/open-invoices?supplierId=${s}`)); expect(open.items.map((i: Any) => i.id)).toContain(inv.id);
    const r = ok(await A.j.post(`/supplier-payments/${p.id}/allocations`, { allocations: [{ purchaseInvoiceId: inv.id, amountMinor: dt(700) }] }), 201);
    expect(r.availableMinor).toBe(dt(300)); expect((await purchaseInv(inv.id)).paymentStatus).toBe('paid'); expect(await account(main)).toBe(before); expect(await moves(p.id)).toBe(1);
    await consistency();
  });
  it('4 et 5 — 2 000 réparti sur trois factures 800 / 700 / 900 : 800, 700, 500 ; il reste 400 sur la troisième', async () => {
    const x = await supplier(); const f1 = await bill(x, dt(800)); const f2 = await bill(x, dt(700)); const f3 = await bill(x, dt(900)); const before = await account(main);
    const pay = ok(await supPay(x, { amountMinor: dt(2000) }), 201);
    const r = ok(await A.j.post(`/supplier-payments/${pay.id}/allocations`, { allocations: [[f1, 800], [f2, 700], [f3, 500]].map(([f, v]) => ({ purchaseInvoiceId: (f as Any).id, amountMinor: dt(v as number) })) }), 201);
    expect(r).toMatchObject({ availableMinor: 0, appliedMinor: dt(2000) });
    expect((await purchaseInv(f1.id)).paymentStatus).toBe('paid'); expect((await purchaseInv(f2.id)).paymentStatus).toBe('paid');
    const third = await purchaseInv(f3.id); expect(third.paymentStatus).toBe('partial'); expect(third.totals.totalTtcMinor! - third.paidMinor!).toBe(dt(400));
    expect(await account(main)).toBe(before - dt(2000)); expect(await moves(pay.id)).toBe(1);
  });
  it('13 — affectations annulées (saisie et ultérieure) : facture rouverte, disponible rendu, aucun mouvement, historique conservé', async () => {
    const x = await supplier(); const f1 = await bill(x, dt(600)); const f2 = await bill(x, dt(400));
    const pay = ok(await supPay(x, { amountMinor: dt(1000), allocations: [{ purchaseInvoiceId: f1.id, amountMinor: dt(600) }] }), 201); const before = await account(main);
    const later = ok(await A.j.post(`/supplier-payments/${pay.id}/allocations`, { allocations: [{ purchaseInvoiceId: f2.id, amountMinor: dt(250) }] }), 201); expect(later.availableMinor).toBe(dt(150));
    refused(await A.j.post(`/supplier-payments/${pay.id}/allocations/${f1.id}/cancel`, { reason: 'x' }), 422);
    const a = ok(await A.j.post(`/supplier-payments/${pay.id}/allocations/${f1.id}/cancel`, { reason: 'Mauvaise facture' }));
    expect(a.availableMinor).toBe(dt(750)); expect(a.allocations[0]).toMatchObject({ status: 'cancelled', cancelReason: 'Mauvaise facture' }); expect((await purchaseInv(f1.id)).paymentStatus).toBe('unpaid');
    const b = ok(await A.j.post(`/supplier-payments/${pay.id}/applications/${a.applications[0].id}/cancel`, { reason: 'Erreur' })); expect(b.availableMinor).toBe(dt(1000));
    expect((await Supplier.findById(x))!.balanceMinor).toBe(dt(1000)); expect(await account(main)).toBe(before); expect(await moves(pay.id)).toBe(1);
    expect(await role(pay.id, 'supplier_advance')).toBe(dt(1000)); expect(await role(pay.id, 'supplier')).toBe(0);
    refused(await A.j.post(`/supplier-payments/${pay.id}/allocations/${f1.id}/cancel`, { reason: 'Encore' }), 409);
    // Le montant rendu se réaffecte, puis l'annulation du règlement reverse tout (14)
    ok(await A.j.post(`/supplier-payments/${pay.id}/allocations`, { allocations: [{ purchaseInvoiceId: f1.id, amountMinor: dt(600) }] }), 201);
    refused(await A.j.post(`/supplier-payments/${pay.id}/cancel`, { reason: 'Erreur de saisie' }), 409, 'ADVANCE_APPLIED');
    const full = ok(await A.j.get(`/supplier-payments/${pay.id}`)); ok(await A.j.post(`/supplier-payments/${pay.id}/applications/${full.applications.at(-1).id}/cancel`, { reason: 'Avant annulation' }));
    const cancelled = ok(await A.j.post(`/supplier-payments/${pay.id}/cancel`, { reason: 'Erreur de saisie' }));
    expect(cancelled).toMatchObject({ status: 'cancelled', availableMinor: 0 }); expect(await account(main)).toBe(before + dt(1000)); expect(await moves(pay.id)).toBe(2);
    for (const r of ['supplier', 'supplier_advance', 'cash']) expect(await role(pay.id, r), r).toBe(0);
    await consistency();
  });
  it('11, 12, 17, 18 — plusieurs paiements et affectations partielles ; dépassements refusés, rien n’est écrit', async () => {
    const x = await supplier(); const f = await bill(x, dt(1000));
    const p1 = ok(await supPay(x, { amountMinor: dt(300), allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(300) }] }), 201);
    const p2 = ok(await supPay(x, { amountMinor: dt(900) }), 201);
    ok(await A.j.post(`/supplier-payments/${p2.id}/allocations`, { allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(200) }] }), 201);
    ok(await supPay(x, { amountMinor: dt(100), allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(100) }] }), 201);
    expect((await purchaseInv(f.id)).paidMinor).toBe(dt(600));
    refused(await A.j.post(`/supplier-payments/${p2.id}/allocations`, { allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(401) }] }), 409, 'AMOUNT_EXCEEDED');
    refused(await A.j.post(`/supplier-payments/${p1.id}/allocations`, { allocations: [{ purchaseInvoiceId: f.id, amountMinor: 1 }] }), 409, 'ADVANCE_EXCEEDED');
    refused(await A.j.post(`/supplier-payments/${p2.id}/allocations`, { allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(400) }, { purchaseInvoiceId: (await bill(await supplier(), dt(10))).id, amountMinor: dt(10) }] }), 400);
    expect((await purchaseInv(f.id)).paidMinor).toBe(dt(600)); // transaction : la première affectation du lot n'a pas été gardée
    refused(await supPay(x, { amountMinor: dt(5), allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(6) }] }), 422);
    refused(await A.j.post('/supplier-payments', { supplierId: x, method: 'cash', amountMinor: 5 }), 422); // compte obligatoire
  });
  it('15 et 16 — double envoi et affectations simultanées : une seule opération, jamais de dépassement', async () => {
    const x = await supplier(); const f1 = await bill(x, dt(700)); const f2 = await bill(x, dt(700)); const f3 = await bill(x, dt(700)); const before = await account(main);
    const body = { supplierId: x, treasuryAccountId: main, method: 'cash', amountMinor: dt(1000) }; const key = 'double-paiement-0001';
    const rs = await Promise.all([post(A.j, '/supplier-payments', body, key), post(A.j, '/supplier-payments', body, key), post(A.j, '/supplier-payments', body, key)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201]); expect(new Set(rs.map((r) => r.body.id)).size).toBe(1); expect(await account(main)).toBe(before - dt(1000));
    refused(await post(A.j, '/supplier-payments', { ...body, amountMinor: dt(999) }, key), 409, 'IDEMPOTENCY_MISMATCH');
    const id = rs[0]!.body.id;
    const apps = await Promise.all([f1, f2, f3].map((f) => A.j.post(`/supplier-payments/${id}/allocations`, { allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(700) }] })));
    expect(apps.filter((r) => r.status === 201)).toHaveLength(1); expect(apps.filter((r) => r.status === 409)).toHaveLength(2);
    expect(ok(await A.j.get(`/supplier-payments/${id}`)).availableMinor).toBe(dt(300));
    await consistency();
  });
  it('23 — la dette d’un fournisseur archivé reste payable', async () => {
    const x = await supplier(); const f = await bill(x, dt(120)); ok(await A.j.post(`/suppliers/${x}/archive`));
    ok(await supPay(x, { amountMinor: dt(120), allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(120) }] }), 201); expect((await purchaseInv(f.id)).paymentStatus).toBe('paid');
  });
});

describe('encaissement client (cahier §5, scénarios 6 à 8)', () => {
  let c: string, p: Any;
  it('6 — 1 500 DT par virement sans facture : banque +1 500, disponible 1 500, dette inchangée', async () => {
    c = await customer({ name: 'Client XYZ' }); const before = await account(biat);
    p = ok(await receipt(c, { amountMinor: dt(1500), paidAt: today(), note: 'Règlement client' }), 201);
    expect(p).toMatchObject({ number: expect.stringMatching(/^ENC-\d{4}-000001$/), customerName: 'Client XYZ', availableMinor: dt(1500), allocatedMinor: 0, status: 'active', accountName: 'Banque BIAT', pending: false });
    expect(await account(biat)).toBe(before + dt(1500)); expect(await moves(p.id)).toBe(1); expect((await Customer.findById(c))!.balanceMinor ?? 0).toBe(0);
    expect(await role(p.id, 'customer_advance')).toBe(-dt(1500)); expect(await role(p.id, 'bank')).toBe(dt(1500));
    refused(await A.j.post('/customer-receipts', { customerId: c, amountMinor: 5, method: 'cash' }), 422); // compte obligatoire
  });
  it('7 et 8 — affectation de 1 000 : facture payée, disponible 500, aucun nouveau mouvement', async () => {
    const f = await invoice(c, dt(1000)); const before = await account(biat);
    expect(ok(await A.j.get(`/customer-receipts/open-invoices?customerId=${c}`)).items).toEqual([expect.objectContaining({ id: f.id, openMinor: dt(1000) })]);
    const r = ok(await A.j.post(`/customer-receipts/${p.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(1000) }] }), 201);
    expect(r).toMatchObject({ availableMinor: dt(500), allocatedMinor: dt(1000) }); expect(await salesInv(f.id)).toMatchObject({ paymentStatus: 'paid', balanceDueMinor: 0, paidMinor: dt(1000) });
    expect(await account(biat)).toBe(before); expect(await moves(p.id)).toBe(1); expect((await Customer.findById(c))!.balanceMinor).toBe(0);
    expect(ok(await A.j.get(`/customer-receipts/summary?customerId=${c}`))).toMatchObject({ receivedMinor: dt(1500), allocatedMinor: dt(1000), availableMinor: dt(500), openDebtMinor: 0, paidInvoices: 1 });
    expect(ok(await A.j.get(`/customer-receipts/allocations?customerId=${c}`)).items).toEqual([expect.objectContaining({ invoiceId: f.id, amountMinor: dt(1000), status: 'active', receiptNumber: p.number })]);
    // La fiche facture montre la part affectée à cette facture
    expect(ok(await A.j.get(`/invoices/${f.id}/payments`)).items[0]).toMatchObject({ amountMinor: dt(1500), invoiceAmountMinor: dt(1000) });
    await consistency();
  });
  it('4, 11, 12, 17, 18 — plusieurs factures et encaissements ; partiels ; dépassements et autres tiers refusés', async () => {
    const x = await customer(); const f1 = await invoice(x, dt(800)); const f2 = await invoice(x, dt(700)); const f3 = await invoice(x, dt(900));
    const r1 = ok(await receipt(x, { amountMinor: dt(2000), allocations: [{ invoiceId: f1.id, amountMinor: dt(800) }, { invoiceId: f2.id, amountMinor: dt(700) }, { invoiceId: f3.id, amountMinor: dt(500) }] }), 201);
    expect(r1.availableMinor).toBe(0); expect((await salesInv(f3.id)).balanceDueMinor).toBe(dt(400));
    const r2 = ok(await receipt(x, { amountMinor: dt(1000) }), 201);
    refused(await A.j.post(`/customer-receipts/${r2.id}/allocations`, { allocations: [{ invoiceId: f3.id, amountMinor: dt(401) }] }), 409, 'AMOUNT_EXCEEDED');
    refused(await A.j.post(`/customer-receipts/${r2.id}/allocations`, { allocations: [{ invoiceId: f3.id, amountMinor: dt(1001) }] }), 409, 'AVAILABLE_EXCEEDED');
    ok(await A.j.post(`/customer-receipts/${r2.id}/allocations`, { allocations: [{ invoiceId: f3.id, amountMinor: dt(100) }] }), 201);
    expect((await salesInv(f3.id)).balanceDueMinor).toBe(dt(300));
    const other = await invoice(await customer(), dt(50));
    refused(await A.j.post(`/customer-receipts/${r2.id}/allocations`, { allocations: [{ invoiceId: other.id, amountMinor: 1 }] }), 409, 'PARTY_MISMATCH');
    const draft = ok(await A.j.post('/invoices', { customerId: x, lines: [line(product, 1)] }), 201);
    refused(await A.j.post(`/customer-receipts/${r2.id}/allocations`, { allocations: [{ invoiceId: draft.id, amountMinor: 1 }] }), 409);
    refused(await receipt(x, { amountMinor: 10, allocations: [{ invoiceId: f3.id, amountMinor: 11 }] }), 422);
    await consistency();
  });
  it('13 et 14 — annulation d’affectation (aucun mouvement), puis d’encaissement (mouvement inverse), tout tracé', async () => {
    const x = await customer(); const f1 = await invoice(x, dt(300)); const f2 = await invoice(x, dt(200)); const before = await account(biat);
    const r = ok(await receipt(x, { amountMinor: dt(600), allocations: [{ invoiceId: f1.id, amountMinor: dt(300) }] }), 201);
    const a = ok(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f2.id, amountMinor: dt(200) }] }), 201);
    refused(await A.j.post(`/customer-receipts/${r.id}/cancel`, { reason: 'Erreur' }), 409, 'ALLOCATIONS_ACTIVE');
    refused(await A.j.post(`/customer-receipts/${r.id}/allocations/${a.allocations[0].id}/cancel`, { reason: '' }), 422);
    const u = ok(await A.j.post(`/customer-receipts/${r.id}/allocations/${a.allocations[0].id}/cancel`, { reason: 'Mauvaise facture' }));
    expect(u).toMatchObject({ availableMinor: dt(400), allocatedMinor: dt(200) }); expect((await salesInv(f1.id)).paymentStatus).toBe('unpaid'); expect(await account(biat)).toBe(before + dt(600)); expect(await moves(r.id)).toBe(1);
    refused(await A.j.post(`/customer-receipts/${r.id}/allocations/${a.allocations[0].id}/cancel`, { reason: 'Encore' }), 409);
    await consistency();
    ok(await A.j.post(`/customer-receipts/${r.id}/allocations/${a.allocations[1].id}/cancel`, { reason: 'Avant annulation' }));
    const x2 = ok(await A.j.post(`/customer-receipts/${r.id}/cancel`, { reason: 'Saisie en double' }));
    expect(x2).toMatchObject({ status: 'cancelled', availableMinor: 0, allocatedMinor: 0, cancelReason: 'Saisie en double' }); expect(await account(biat)).toBe(before); expect(await moves(r.id)).toBe(2);
    for (const k of ['customer', 'customer_advance', 'bank']) expect(await role(r.id, k), k).toBe(0);
    refused(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f1.id, amountMinor: 1 }] }), 409);
    expect(await Payment.countDocuments({ _id: r.id })).toBe(1);
    expect(await AuditLog.countDocuments({ companyId: A.companyId, resource: 'customer-receipt', resourceId: r.id })).toBe(5);
    await consistency();
  });
  it('15 et 16 — double envoi et affectations simultanées', async () => {
    const x = await customer(); const fs = [await invoice(x, dt(700)), await invoice(x, dt(700)), await invoice(x, dt(700))]; const before = await account(biat);
    const body = { customerId: x, treasuryAccountId: biat, method: 'transfer', amountMinor: dt(1000) }; const key = 'double-encaissement-1';
    const rs = await Promise.all([post(A.j, '/customer-receipts', body, key), post(A.j, '/customer-receipts', body, key), post(A.j, '/customer-receipts', body, key)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 200, 201]); expect(await account(biat)).toBe(before + dt(1000));
    const apps = await Promise.all(fs.map((f) => A.j.post(`/customer-receipts/${rs[0]!.body.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(700) }] })));
    expect(apps.filter((r) => r.status === 201)).toHaveLength(1); expect(apps.filter((r) => r.status === 409)).toHaveLength(2);
    // Deux encaissements différents visant la même facture : un seul passe
    const y = await customer(); const f = await invoice(y, dt(100)); const [a, b] = [ok(await receipt(y, { amountMinor: dt(100) }), 201), ok(await receipt(y, { amountMinor: dt(100) }), 201)];
    const both = await Promise.all([a, b].map((r) => A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(100) }] })));
    expect(both.filter((r) => r.status === 201)).toHaveLength(1); expect((await salesInv(f.id)).paidMinor).toBe(dt(100));
    await consistency();
  });
  it('15 — depuis la facture : le double clic ne crée qu’un encaissement ; la même clé sur une autre facture est refusée', async () => {
    const x = await customer(); const f1 = await invoice(x, dt(60)); const f2 = await invoice(x, dt(60)); const before = await account(biat);
    const body = { amountMinor: dt(60), method: 'transfer', treasuryAccountId: biat }; const key = 'depuis-facture-0001';
    const rs = await Promise.all([post(A.j, `/invoices/${f1.id}/payments`, body, key), post(A.j, `/invoices/${f1.id}/payments`, body, key)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]); expect(await account(biat)).toBe(before + dt(60));
    refused(await post(A.j, `/invoices/${f2.id}/payments`, body, key), 409, 'IDEMPOTENCY_MISMATCH'); expect((await salesInv(f2.id)).paidMinor).toBe(0);
  });
  it('23 — la créance d’un client archivé reste encaissable', async () => {
    const x = await customer(); const f = await invoice(x, dt(80)); ok(await A.j.post(`/customers/${x}/archive`));
    ok(await receipt(x, { amountMinor: dt(80), allocations: [{ invoiceId: f.id, amountMinor: dt(80) }] }), 201); expect((await salesInv(f.id)).paymentStatus).toBe('paid');
  });
  it('22 — chèque client : facture réglée à la réception, banque créditée à l’encaissement seulement ; rejet : tout se rouvre', async () => {
    const x = await customer(); const f1 = await invoice(x, dt(400)); const f2 = await invoice(x, dt(100)); const before = await account(biat);
    refused(await receipt(x, { amountMinor: dt(500), method: 'check' }), 422, 'CHEQUE_REQUIRED');
    refused(await receipt(x, { amountMinor: dt(500), method: 'check', treasuryAccountId: main, cheque: { number: '55', dueDate: plusDays(10) } }), 400);
    const r = ok(await receipt(x, { amountMinor: dt(600), method: 'check', cheque: { number: 'CHQ-1', bank: 'STB', dueDate: plusDays(10) }, allocations: [{ invoiceId: f1.id, amountMinor: dt(400) }] }), 201);
    expect(r).toMatchObject({ pending: true, availableMinor: dt(200), cheque: { status: 'received', bank: 'STB' } }); expect((await salesInv(f1.id)).paymentStatus).toBe('paid');
    expect(await account(biat)).toBe(before); expect(await moves(r.id)).toBe(0); expect(await role(r.id, 'cheques_receivable')).toBe(dt(600));
    refused(await receipt(x, { amountMinor: dt(1), method: 'check', cheque: { number: 'CHQ-1', bank: 'STB', dueDate: plusDays(10) } }), 409, 'DUPLICATE_CHEQUE');
    const detail = ok(await A.j.get(`/treasury/accounts/${biat}`)); expect(detail.pending).toMatchObject({ incomingMinor: dt(600), projectedMinor: before + dt(600) });
    const act = (status: string, extra: object = {}) => A.j.post(`/customer-receipts/${r.id}/cheque`, { status, ...extra });
    expect(ok(await act('deposited')).cheque.status).toBe('deposited'); expect(await account(biat)).toBe(before);
    ok(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f2.id, amountMinor: dt(100) }] }), 201);
    const key = 'encaisser-cheque-1';
    const twice = await Promise.all([post(A.j, `/customer-receipts/${r.id}/cheque`, { status: 'cashed' }, key), post(A.j, `/customer-receipts/${r.id}/cheque`, { status: 'cashed' }, key)]);
    expect(twice.map((t) => t.status)).toEqual([200, 200]); expect(await account(biat)).toBe(before + dt(600)); expect(await moves(r.id)).toBe(1); expect(await role(r.id, 'cheques_receivable')).toBe(0);
    refused(await act('cashed'), 409, 'CHEQUE_TRANSITION'); refused(await A.j.post(`/customer-receipts/${r.id}/cancel`, { reason: 'Test' }), 409);
    await consistency();
    refused(await act('rejected'), 422);
    const rej = ok(await act('rejected', { note: 'Provision insuffisante' }));
    expect(rej).toMatchObject({ status: 'rejected', availableMinor: 0, allocatedMinor: 0, cheque: { status: 'rejected' } }); expect(await account(biat)).toBe(before); expect(await moves(r.id)).toBe(2);
    expect((await salesInv(f1.id)).paymentStatus).toBe('unpaid'); expect((await salesInv(f2.id)).paymentStatus).toBe('unpaid'); expect((await Customer.findById(x))!.balanceMinor).toBe(dt(500));
    for (const k of ['customer', 'customer_advance', 'bank', 'cheques_receivable']) expect(await role(r.id, k), k).toBe(0);
    expect(rej.cheque.history.map((h: Any) => h.status)).toEqual(['received', 'deposited', 'cashed', 'rejected']);
    // Chèque annulé avant encaissement : aucun mouvement
    const r2 = ok(await receipt(x, { amountMinor: dt(100), method: 'check', cheque: { number: 'CHQ-2', dueDate: plusDays(5) }, allocations: [{ invoiceId: f2.id, amountMinor: dt(100) }] }), 201);
    ok(await A.j.post(`/customer-receipts/${r2.id}/cheque`, { status: 'cancelled', note: 'Chèque rendu' })); expect(await moves(r2.id)).toBe(0); expect((await salesInv(f2.id)).paymentStatus).toBe('unpaid');
    await consistency();
  });
  it('22 — chèque fournisseur : en attente, encaissé, rejeté (règles conservées)', async () => {
    const x = await supplier(); const f = await bill(x, dt(250)); const before = await account(biat);
    const c = ok(await supPay(x, { treasuryAccountId: biat, method: 'check', cheque: { number: 'F-1', dueDate: plusDays(10) }, allocations: [{ purchaseInvoiceId: f.id, amountMinor: dt(250) }] }), 201);
    expect(await account(biat)).toBe(before); expect(ok(await A.j.get(`/treasury/accounts/${biat}`)).pending.outgoingMinor).toBe(dt(250));
    ok(await A.j.post(`/supplier-payments/${c.id}/cheque`, { status: 'cashed' })); expect(await account(biat)).toBe(before - dt(250));
    ok(await A.j.post(`/supplier-payments/${c.id}/cheque`, { status: 'rejected', note: 'Rejet banque' })); expect(await account(biat)).toBe(before); expect((await purchaseInv(f.id)).paymentStatus).toBe('unpaid');
    await consistency();
  });
});

describe('22 — chèques et annulation d’affectation combinés', () => {
  it('client : affectation de la saisie annulée avant encaissement, puis encaissement et rejet : écritures soldées', async () => {
    const x = await customer(); const f = await invoice(x, dt(120)); const before = await account(biat);
    const r = ok(await receipt(x, { amountMinor: dt(150), method: 'check', cheque: { number: 'MIX-1', dueDate: plusDays(3) }, allocations: [{ invoiceId: f.id, amountMinor: dt(120) }] }), 201);
    const u = ok(await A.j.post(`/customer-receipts/${r.id}/allocations/${r.allocations[0].id}/cancel`, { reason: 'Mauvaise facture' })); expect(u.availableMinor).toBe(dt(150));
    expect(await role(r.id, 'customer')).toBe(0); expect(await role(r.id, 'customer_advance')).toBe(-dt(150)); expect(await role(r.id, 'cheques_receivable')).toBe(dt(150));
    ok(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(50) }] }), 201);
    ok(await A.j.post(`/customer-receipts/${r.id}/cheque`, { status: 'cashed' })); expect(await account(biat)).toBe(before + dt(150)); await consistency();
    ok(await A.j.post(`/customer-receipts/${r.id}/cheque`, { status: 'rejected', note: 'Impayé' })); expect(await account(biat)).toBe(before); expect((await salesInv(f.id)).paidMinor).toBe(0);
    for (const k of ['customer', 'customer_advance', 'cheques_receivable', 'bank']) expect(await role(r.id, k), k).toBe(0);
    await consistency();
  });
  it('fournisseur : affectation d’un chèque en devise annulée avant encaissement, puis encaissement à un autre taux et rejet', async () => {
    const s = await supplier({ isForeign: true, currency: 'EUR' }); const f = await bill(s, 100_000, { exchangeRate: 3.4 }); ok(await A.j.post('/treasury/adjustments', { accountId: biat, direction: 'in', amountMinor: dt(4000), reason: 'Approvisionnement du test' }), 201); const before = await account(biat);
    const p = ok(await supPay(s, { treasuryAccountId: biat, method: 'check', exchangeRate: 3.3, cheque: { number: 'MIX-2', dueDate: plusDays(3) }, allocations: [{ purchaseInvoiceId: f.id, amountMinor: 100_000 }] }), 201);
    ok(await A.j.post(`/supplier-payments/${p.id}/allocations/${f.id}/cancel`, { reason: 'Mauvaise facture' }));
    expect(await role(p.id, 'supplier')).toBe(0); expect(await role(p.id, 'supplier_advance')).toBe(dt(3300)); expect(await role(p.id, 'fx_gain')).toBe(0);
    ok(await A.j.post(`/supplier-payments/${p.id}/cheque`, { status: 'cashed', exchangeRate: 3.35 })); expect(await account(biat)).toBe(before - dt(3350)); await consistency();
    ok(await A.j.post(`/supplier-payments/${p.id}/cheque`, { status: 'rejected', note: 'Rejet banque' })); expect(await account(biat)).toBe(before); expect((await purchaseInv(f.id)).paidMinor).toBe(0);
    for (const k of ['supplier', 'supplier_advance', 'cheques_payable', 'fx_gain', 'fx_loss', 'bank']) expect(await role(p.id, k), k).toBe(0);
    await consistency();
  });
});

describe('dépense directe et virement (cahier §6 et §7)', () => {
  it('9 — fournitures 150 DT : dépense créée et payée en une fois, petite caisse −150, ni dette ni règlement fournisseur', async () => {
    const before = await account(petty); const pays = await SupplierPayment.countDocuments({});
    const body = { categoryId: category, amountMinor: dt(150), date: today(), method: 'cash', treasuryAccountId: petty, description: 'Achat de fournitures' };
    const key = 'depense-directe-0001';
    const rs = await Promise.all([post(A.j, '/expenses/direct', body, key), post(A.j, '/expenses/direct', body, key)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]); const e = rs[0]!.body;
    expect(e).toMatchObject({ status: 'validated', direct: true, beneficiary: null, number: expect.stringMatching(/^DEP-/) });
    expect(await account(petty)).toBe(before - dt(150)); expect(await moves(e.id)).toBe(1); expect(await SupplierPayment.countDocuments({})).toBe(pays);
    expect(ok(await A.j.get('/expenses?limit=50')).items.map((x: Any) => x.id)).toContain(e.id);
    const up = await api().post(`/api/v1/expenses/${e.id}/attachments`).set({ Authorization: `Bearer ${A.token}` }).attach('file', Buffer.from('%PDF-1.4\n%%EOF'), 'recu.pdf'); expect(up.status).toBe(201);
    refused(await A.j.post('/expenses/direct', { ...body, treasuryAccountId: undefined }), 422);
    const count = await Expense.countDocuments({});
    refused(await A.j.post('/expenses/direct', { ...body, amountMinor: dt(100_000) }), 409, 'INSUFFICIENT_FUNDS'); expect(await Expense.countDocuments({})).toBe(count); // atomique
    const c = ok(await A.j.post(`/expenses/${e.id}/cancel`, { reason: 'Reçu erroné' })); expect(c.status).toBe('cancelled'); expect(await account(petty)).toBe(before); expect(await moves(e.id)).toBe(2);
    await consistency();
  });
  it('10 — virement 3 000 caisse → banque : deux mouvements liés, trésorerie globale et résultat inchangés', async () => {
    const [c0, b0] = [await account(main), await account(biat)]; const total = ok(await A.j.get('/treasury/position')).totalMinor;
    const body = { fromAccountId: main, toAccountId: biat, amountMinor: dt(3000), date: today(), method: 'deposit', note: 'Dépôt espèces', reference: 'BORD-0001' };
    const rs = await Promise.all([post(A.j, '/treasury/transfers', body, 'virement-0001'), post(A.j, '/treasury/transfers', body, 'virement-0001')]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 201]); const t = rs[0]!.body;
    expect(t).toMatchObject({ method: 'deposit', reference: 'BORD-0001', note: 'Dépôt espèces', status: 'active' });
    expect(ok(await A.j.get('/payments/operations?type=transfer&method=deposit')).total).toBe(1);
    expect([await account(main), await account(biat)]).toEqual([c0 - dt(3000), b0 + dt(3000)]); expect(await moves(t.id)).toBe(2); expect(ok(await A.j.get('/treasury/position')).totalMinor).toBe(total);
    for (const r of ['expense', 'sales', 'purchases']) expect(await role(t.id, r), r).toBe(0);
    refused(await A.j.post('/treasury/transfers', { ...body, toAccountId: main }), 400);
    refused(await A.j.post('/treasury/transfers', { ...body, amountMinor: 0 }), 422); refused(await A.j.post('/treasury/transfers', { ...body, amountMinor: -5 }), 422);
    refused(await A.j.post('/treasury/transfers', { ...body, amountMinor: dt(1_000_000) }), 409, 'INSUFFICIENT_FUNDS');
    refused(await A.j.post('/treasury/transfers', { ...body, toAccountId: bankB, amountMinor: dt(1) }), 404); expect(await account(main)).toBe(c0 - dt(3000));
    ok(await A.j.post(`/treasury/transfers/${t.id}/cancel`, { reason: 'Erreur de compte' })); expect([await account(main), await account(biat)]).toEqual([c0, b0]); expect(await moves(t.id)).toBe(4);
    await consistency();
  });
});

describe('comptes financiers (cahier §8)', () => {
  it('modifier un compte ne touche ni au solde ni à ses réglages', async () => {
    const id = ok(await A.j.post('/treasury/accounts', { code: 'STB', name: 'STB', type: 'bank', openingBalanceMinor: dt(900), allowNegative: true }), 201).id;
    expect(ok(await A.j.put(`/treasury/accounts/${id}`, { name: 'STB Tunis' }))).toMatchObject({ name: 'STB Tunis', openingBalanceMinor: dt(900), balanceMinor: dt(900), allowNegative: true });
    ok(await A.j.post('/treasury/transfers', { fromAccountId: id, toAccountId: bna, amountMinor: dt(100) }), 201);
    expect(ok(await A.j.put(`/treasury/accounts/${id}`, { accountCode: '5321' }))).toMatchObject({ balanceMinor: dt(800), openingBalanceMinor: dt(900), accountCode: '5321' });
    refused(await A.j.put(`/treasury/accounts/${id}`, { balanceMinor: 1 }), 422); refused(await api().delete(`/api/v1/treasury/accounts/${id}`).set({ Authorization: `Bearer ${A.token}` }) as never, 404);
    expect(ok(await A.j.get(`/treasury/accounts/${id}`))).toMatchObject({ totalInMinor: 0, totalOutMinor: dt(100), movementCount: 1 });
  });
  it('ajustement : motivé, tracé, compte d’écart, annulable ; jamais de saisie directe du solde', async () => {
    const before = await account(petty);
    refused(await A.j.post('/treasury/adjustments', { accountId: petty, direction: 'out', amountMinor: dt(5) }), 422);
    const a = ok(await A.j.post('/treasury/adjustments', { accountId: petty, direction: 'out', amountMinor: dt(5), reason: 'Écart de caisse constaté' }), 201);
    expect(a.number).toMatch(/^AJU-/); expect(await account(petty)).toBe(before - dt(5)); expect(await role(a.id, 'treasury_difference')).toBe(dt(5));
    refused(await B.j.post(`/treasury/adjustments/${a.id}/cancel`, { reason: 'Autre société' }), 409); refused(await B.j.get(`/treasury/adjustments/${a.id}`), 404);
    ok(await A.j.post(`/treasury/adjustments/${a.id}/cancel`, { reason: 'Recompté' })); expect(await account(petty)).toBe(before); expect(await role(a.id, 'treasury_difference')).toBe(0);
    refused(await A.j.post(`/treasury/adjustments/${a.id}/cancel`, { reason: 'Encore' }), 409);
    await consistency();
  });
});

describe('21 — devises : règlements fournisseurs existants', () => {
  it('avance en euro, affectation puis annulation d’une affectation saisie avec le paiement : change repris', async () => {
    const s = await supplier({ isForeign: true, currency: 'EUR' }); const f1 = await bill(s, 100_000, { exchangeRate: 3.4 }); const f2 = await bill(s, 100_000, { exchangeRate: 3.5 }); const before = await account(biat);
    const p = ok(await supPay(s, { treasuryAccountId: biat, method: 'transfer', amountMinor: 150_000, exchangeRate: 3.3, allocations: [{ purchaseInvoiceId: f1.id, amountMinor: 100_000 }] }), 201);
    expect(p).toMatchObject({ currency: 'EUR', availableMinor: 50_000, fxMinor: -dt(100), amountMinor: dt(4950) }); expect(await account(biat)).toBe(before - dt(4950));
    const u = ok(await A.j.post(`/supplier-payments/${p.id}/allocations/${f1.id}/cancel`, { reason: 'Mauvaise facture' })); expect(u).toMatchObject({ availableMinor: 150_000, fxMinor: 0 });
    expect(await role(p.id, 'supplier_advance')).toBe(dt(4950)); expect(await role(p.id, 'fx_gain')).toBe(0);
    const a = ok(await A.j.post(`/supplier-payments/${p.id}/allocations`, { allocations: [{ purchaseInvoiceId: f2.id, amountMinor: 100_000 }, { purchaseInvoiceId: f1.id, amountMinor: 50_000 }] }), 201);
    expect(a).toMatchObject({ availableMinor: 0, fxMinor: -dt(250) }); expect(await role(p.id, 'supplier_advance')).toBe(0); // 3,30 contre 3,50 et 3,40
    const sum = ok(await A.j.get(`/supplier-payments/summary?supplierId=${s}`)); expect(sum.byCurrency).toEqual([{ currency: 'EUR', count: 1, paidMinor: 150_000, allocatedMinor: 150_000, availableMinor: 0, pendingChequesMinor: 0, openDebtMinor: 50_000 }]); expect(sum).toMatchObject({ paidInvoices: 1, partialInvoices: 1 });
    const hist = ok(await A.j.get(`/supplier-payments/allocations?supplierId=${s}`)); expect(hist.total).toBe(3); expect(hist.items.filter((x: Any) => x.status === 'cancelled')).toHaveLength(1);
    expect(ok(await A.j.get(`/supplier-payments?accountId=${biat}&supplierId=${s}`)).total).toBe(1);
    const overview = ok(await A.j.get('/payments/overview')); expect(overview.supplierBalances.every((x: Any) => x.availableMinor > 0)).toBe(true);
    await consistency();
  });
});

describe('19 et 20 — isolement des sociétés et droits', () => {
  it('une société ne voit ni n’affecte les opérations d’une autre', async () => {
    const x = await customer(); const f = await invoice(x, dt(10)); const r = ok(await receipt(x, { amountMinor: dt(10) }), 201);
    const y = await customer({}, B); const fb = await invoice(y, dt(10), B);
    refused(await B.j.get(`/customer-receipts/${r.id}`), 404); refused(await B.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: fb.id, amountMinor: 1 }] }), 404);
    refused(await B.j.post(`/customer-receipts/${r.id}/cancel`, { reason: 'Intrus' }), 409);
    refused(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: fb.id, amountMinor: 1 }] }), 404);
    refused(await receipt(y, { amountMinor: 1 }), 404); refused(await receipt(x, { amountMinor: 1, treasuryAccountId: bankB }), 400);
    refused(await B.j.get(`/treasury/accounts/${biat}`), 404);
    expect(ok(await B.j.get(`/payments/operations?customerId=${x}`)).total).toBe(0); expect(ok(await B.j.get('/payments/options')).accounts.map((a: Any) => a.id)).toEqual([bankB]);
    ok(await A.j.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(10) }] }), 201);
    await consistency(B);
  });
  it('droits : consulter, saisir, affecter, annuler, exporter sont contrôlés côté serveur', async () => {
    const as = async (email: string, perms: string[]) => { await makeUser(A.companyId, email, perms); return J((await login(email)).token); };
    const x = await customer(); const f = await invoice(x, dt(20));
    const reader = await as('lecture@pay.test', ['invoices:view']);
    const cashier = await as('caissier@pay.test', ['invoices:view', 'invoices:update']);
    const buyer = await as('affecte@pay.test', ['treasury:view', 'treasury:update']);
    const clerk = await as('depense@pay.test', ['expenses:view', 'expenses:create']);
    refused(await reader.post('/customer-receipts', { customerId: x, treasuryAccountId: biat, amountMinor: 1, method: 'cash' }), 403);
    const r = ok(await cashier.post('/customer-receipts', { customerId: x, treasuryAccountId: biat, amountMinor: dt(20), method: 'check', cheque: { number: 'R-1', dueDate: today() } }), 201);
    const a = ok(await cashier.post(`/customer-receipts/${r.id}/allocations`, { allocations: [{ invoiceId: f.id, amountMinor: dt(5) }] }), 201);
    for (const [url, body] of [[`/customer-receipts/${r.id}/allocations/${a.allocations[0].id}/cancel`, { reason: 'Essai' }], [`/customer-receipts/${r.id}/cancel`, { reason: 'Essai' }], [`/invoices/payments/${r.id}/cancel`, { reason: 'Essai' }], [`/customer-receipts/${r.id}/cheque`, { status: 'cashed' }]] as const) refused(await cashier.post(url, body), 403);
    ok(await cashier.post(`/customer-receipts/${r.id}/cheque`, { status: 'deposited' }));
    const s = await supplier(); const pf = await bill(s, dt(5)); const sp = ok(await supPay(s, { amountMinor: dt(5) }), 201);
    refused(await buyer.post('/supplier-payments', { supplierId: s, treasuryAccountId: main, method: 'cash', amountMinor: 1 }), 403);
    ok(await buyer.post(`/supplier-payments/${sp.id}/allocations`, { allocations: [{ purchaseInvoiceId: pf.id, amountMinor: dt(5) }] }), 201);
    refused(await buyer.post(`/supplier-payments/${sp.id}/cancel`, { reason: 'Essai' }), 403);
    refused(await buyer.post('/treasury/transfers', { fromAccountId: main, toAccountId: biat, amountMinor: 1 }), 403); refused(await buyer.post('/treasury/adjustments', { accountId: main, direction: 'in', amountMinor: 1, reason: 'Essai' }), 403);
    refused(await clerk.post('/expenses/direct', { categoryId: category, amountMinor: 1000, date: today(), method: 'cash', treasuryAccountId: petty }), 403);
    const ops = ok(await clerk.get('/payments/operations?limit=100')); expect(new Set(ops.items.map((o: Any) => o.type))).toEqual(new Set(['direct_expense'])); expect(ops.allowedTypes).toEqual(['direct_expense', 'expense']);
    refused(await clerk.get('/payments/operations?type=supplier_payment'), 403); refused(await clerk.get('/payments/overview'), 403);
    refused(await reader.get('/payments/operations/export?format=csv'), 403);
    expect(ok(await cashier.get('/payments/options')).accounts[0].balanceMinor).toBeUndefined();
    const partial = ok(await reader.get('/payments/overview')); expect(partial.accounts).toBeNull(); expect(partial.supplierBalances).toBeNull(); expect(partial.customerBalances).not.toBeNull();
  });
});

describe('24 — historique et rapports', () => {
  it('totaux sur toutes les lignes filtrées (pas la page), devises séparées, annulations exclues, virements à part', async () => {
    const all = ok(await A.j.get('/payments/operations?limit=100')); expect(all.total).toBeGreaterThan(20);
    const page = ok(await A.j.get('/payments/operations?limit=2&page=2')); expect(page.items).toHaveLength(2); expect(page.totals).toEqual(all.totals); expect(page.total).toBe(all.total);
    expect(page.items[0].id).toBe(all.items[2].id);
    const total = (t: string, currency = 'TND') => all.totals.find((x: Any) => x.type === t && x.currency === currency);
    const manual = (await Payment.find({ companyId: A.companyId, status: 'active' }).lean()).reduce((s, p) => s + p.amountMinor, 0);
    expect(total('customer_receipt').amountMinor).toBe(manual);
    const eur = total('supplier_payment', 'EUR'); expect(eur).toMatchObject({ amountMinor: 150_000, baseMinor: dt(4950) });
    const tnd = (await SupplierPayment.find({ companyId: A.companyId, status: 'active', currency: 'TND' }).lean()).reduce((s, p) => s + p.amountMinor, 0); expect(total('supplier_payment').amountMinor).toBe(tnd);
    expect(total('direct_expense')).toBeUndefined(); // la seule dépense directe a été annulée
    expect(ok(await A.j.get('/payments/operations?type=direct_expense&status=cancelled')).total).toBe(1);
    const t = ok(await A.j.get(`/payments/operations?type=transfer&accountId=${bna}`)); expect(t.items[0]).toMatchObject({ direction: 'internal', toAccountName: 'BNA' });
    const abc = ok(await A.j.get('/payments/operations?q=Client XYZ')); expect(abc.items.map((o: Any) => o.partyName)).toEqual(['Client XYZ']);
    const supplierId = (await Supplier.findOne({ companyId: A.companyId, name: 'Société ABC' }))!._id;
    expect(ok(await A.j.get(`/payments/operations?supplierId=${supplierId}`)).items.every((o: Any) => o.type === 'supplier_payment')).toBe(true);
    expect(ok(await A.j.get(`/payments/operations?from=${plusDays(-30)}&to=${plusDays(-10)}`)).total).toBe(0);
    expect(ok(await A.j.get(`/payments/operations?from=${today()}&to=${today()}`)).total).toBe(all.total);
    const x = await api().get('/api/v1/payments/operations/export?format=xlsx').set({ Authorization: `Bearer ${A.token}` }).buffer().parse(binaryParser); expect(x.status).toBe(200);
    expect(await parseXlsx(x.body)).toHaveLength(all.total + 1);
    const o = ok(await A.j.get('/payments/overview'));
    expect(o.accounts.find((a: Any) => a.id === biat).balanceMinor).toBe(await account(biat)); expect(o.salesInvoices.paid).toBeGreaterThan(0); expect(o.purchaseInvoices.partial).toBeGreaterThan(0);
    expect(o.customerBalances.reduce((s: number, c: Any) => s + c.availableMinor, 0)).toBe(all.totals.find((x: Any) => x.type === 'customer_receipt').availableMinor);
  });
});

describe('25 — migration : numérotation et affectations explicites, aucun montant ni mouvement modifié', () => {
  it('simulation sans écriture, application, rejeu sans effet, encaissement irrécupérable signalé', async () => {
    const x = await customer(); const f = await invoice(x, dt(70));
    const made = ok(await A.j.post(`/invoices/${f.id}/payments`, { amountMinor: dt(30), method: 'cash', treasuryAccountId: main }), 201).payment;
    const orphan = ok(await A.j.post(`/invoices/${f.id}/payments`, { amountMinor: dt(10), method: 'cash', treasuryAccountId: main }), 201).payment;
    const old = async (id: string) => { const p = (await Payment.findById(id).lean())!; await Payment.collection.updateOne({ _id: p._id }, { $set: { invoiceId: p.applications[0]!.invoiceId, allocations: p.applications[0]!.schedule }, $unset: { number: '', customer: '', applications: '' } }); };
    await old(made.id); await old(orphan.id);
    const lost = (await Payment.findById(orphan.id).lean())!; await Payment.collection.updateOne({ _id: lost._id }, { $set: { invoiceId: lost._id } });
    const raw = async () => Payment.collection.find({ companyId: A.companyId }).sort({ _id: 1 }).toArray();
    const before = await raw(); const movements = await TreasuryMovement.countDocuments({}); const balance = await account(main);
    const mine = (r: Awaited<ReturnType<typeof migratePayments>>) => r.companies.find((c) => c.company === 'Machimex Test')!;
    const dry = mine(await migratePayments({ dryRun: true })); expect(dry.receipts).toEqual({ legacy: 2, converted: 1, unreconstructable: 1 }); expect(await raw()).toEqual(before);
    const done = mine(await migratePayments({ dryRun: false }));
    expect(done.receipts).toEqual({ legacy: 2, converted: 1, unreconstructable: 1 }); expect(done.identical, JSON.stringify([done.control, done.controlAfter])).toBe(true); expect(done.anomalies.join(' ')).toContain('introuvable');
    const migrated = (await Payment.findById(made.id).lean())!;
    expect(migrated).toMatchObject({ number: expect.stringMatching(/^ENC-/), amountMinor: dt(30), customer: { name: expect.any(String) }, applications: [expect.objectContaining({ amountMinor: dt(30), number: f.number, initial: true })] });
    expect(String(migrated.invoiceId)).toBe(f.id); expect(migrated.updatedAt).toEqual(before.find((p) => String(p._id) === made.id)!['updatedAt']);
    expect(await TreasuryMovement.countDocuments({})).toBe(movements); expect(await account(main)).toBe(balance);
    const again = mine(await migratePayments({ dryRun: false })); expect(again.receipts).toEqual({ legacy: 1, converted: 0, unreconstructable: 1 }); expect((await Payment.findById(made.id))!.number).toBe(migrated.number);
    await Payment.collection.updateOne({ _id: lost._id }, { $set: { invoiceId: migrated.applications[0]!.invoiceId } });
    expect(ok(await A.j.get(`/invoices/${f.id}/consistency`)).consistent).toBe(true);
    ok(await A.j.post(`/invoices/payments/${made.id}/cancel`, { reason: 'Après migration' })); expect(await moves(made.id)).toBe(2); await consistency();
  });
});

describe('25 — encaissements antérieurs, sans conversion', () => {
  it('se lisent, se contrôlent, se désaffectent, se réaffectent et s’annulent sans dupliquer de mouvement', async () => {
    const x = await customer(); const f1 = await invoice(x, dt(90)); const f2 = await invoice(x, dt(40)); const before = await account(biat);
    const made = ok(await A.j.post(`/invoices/${f1.id}/payments`, { amountMinor: dt(90), method: 'transfer', treasuryAccountId: biat }), 201).payment;
    // Forme d'origine : une facture, parts d'échéances, ni numéro ni affectations explicites
    const schedule = (await Payment.findById(made.id).lean())!.applications[0]!.schedule;
    await Payment.collection.updateOne({ _id: (await Payment.findById(made.id))!._id }, { $set: { invoiceId: (await Invoice.findById(f1.id))!._id, allocations: schedule }, $unset: { number: '', customer: '', applications: '' } });
    const legacy = ok(await A.j.get(`/customer-receipts/${made.id}`)); expect(legacy).toMatchObject({ number: null, customerName: expect.stringContaining('Client'), allocatedMinor: dt(90), availableMinor: 0, invoiceId: f1.id, allocations: [{ id: made.id, number: f1.number }] });
    expect(ok(await A.j.get(`/invoices/${f1.id}/payments`)).items[0].invoiceAmountMinor).toBe(dt(90));
    expect(ok(await A.j.get(`/customer-receipts?q=${encodeURIComponent(legacy.customerName)}`)).total).toBe(1);
    await consistency();
    ok(await A.j.post(`/customer-receipts/${made.id}/allocations/${made.id}/cancel`, { reason: 'Mauvaise facture' }));
    expect((await salesInv(f1.id)).paymentStatus).toBe('unpaid'); await consistency();
    ok(await A.j.post(`/customer-receipts/${made.id}/allocations`, { allocations: [{ invoiceId: f2.id, amountMinor: dt(40) }] }), 201);
    expect(await moves(made.id)).toBe(1); expect(await account(biat)).toBe(before + dt(90));
    ok(await A.j.post('/accounting/reconcile')); expect(await moves(made.id)).toBe(1); await consistency(); // reprise des événements : aucun doublon
    const lines = ok(await A.j.get(`/customer-receipts/${made.id}`)).allocations;
    ok(await A.j.post(`/customer-receipts/${made.id}/allocations/${lines.at(-1).id}/cancel`, { reason: 'Avant annulation' }));
    ok(await A.j.post(`/invoices/payments/${made.id}/cancel`, { reason: 'Saisie erronée' }));
    expect(await account(biat)).toBe(before); expect(await moves(made.id)).toBe(2); for (const k of ['customer', 'customer_advance', 'bank']) expect(await role(made.id, k), k).toBe(0);
    await consistency();
  });
});
