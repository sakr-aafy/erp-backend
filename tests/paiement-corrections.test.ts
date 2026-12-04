/**
 * Corrections du module Paiement (Paiement.pdf) : situation financière du client, affectation depuis la facture, Grand livre client,
 * totaux des listes filtrées, catégories de dépense et filtres des virements.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { binaryParser, login, makeUser, parseXlsx, setupDb, teardownDb } from './helpers.js';
import { J, api, line, logisticsCompany, plusDays, today, type LCtx } from './sales.helpers.js';
import { ExpenseCategory, TreasuryAccount, TreasuryMovement } from '../src/models/finance.model.js';
import { Customer } from '../src/models/customer.model.js';
import { businessToday, businessYearStart } from '../src/services/business-date.js';

type Any = Record<string, any>;
let A: LCtx, B: LCtx; let cash: string, bank: string, bankB: string, product: string, category: string; let seq = 0;
const dt = (v: number) => Math.round(v * 1000);
const ok = (r: { status: number; body: Any }, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const refused = (r: { status: number; body: Any }, status: number, code?: string) => { expect(r.status, JSON.stringify(r.body)).toBe(status); if (code) expect(r.body.error.code).toBe(code); return r.body; };
const balanceOf = async (id: string) => (await TreasuryAccount.findById(id))!.balanceMinor!;
const movements = () => TreasuryMovement.countDocuments({ companyId: A.companyId });

const customer = async (extra: object = {}) => ok(await A.j.post('/customers', { name: `Client ${++seq}`, taxId: `GL-${seq}`, subjectToWithholding: false, ...extra }), 201).id as string;
const invoice = async (customerId: string, amount: number, extra: Any = {}, quantity = 1) => {
  const d = ok(await A.j.post('/invoices', { customerId, lines: [line(product, quantity, { unitPriceMinor: dt(amount) / quantity })], ...extra }), 201);
  return ok(await A.j.post(`/invoices/${d.id}/validate`));
};
const receipt = async (customerId: string, amount: number, extra: Any = {}) => ok(await A.j.post('/customer-receipts', { customerId, treasuryAccountId: bank, method: 'transfer', amountMinor: dt(amount), ...extra }), 201);
const cheque = (customerId: string, amount: number, number: string) => receipt(customerId, amount, { method: 'check', cheque: { number, bank: 'BIAT', dueDate: plusDays(20) } });
const creditNote = async (invoiceId: string, quantity?: number) => {
  const v = ok(await A.j.get(`/invoices/${invoiceId}`));
  const d = ok(await A.j.post(`/invoices/${invoiceId}/credit-note`, { reason: 'Retour', ...(quantity && { lines: [{ sourceLineId: v.lines[0].id, quantity }] }) }), 201);
  return ok(await A.j.post(`/invoices/${d.id}/validate`));
};
const situation = async (c: string) => ok(await A.j.get(`/customers/${c}/payments`)).situation as Any;
const ledger = async (c: string, query = '') => ok(await A.j.get(`/customers/${c}/ledger${query}`));
const toInvoice = (invoiceId: string, sources: [string, number][], key?: string) => {
  const r = api().post('/api/v1/customer-receipts/invoice-allocation').set({ Authorization: `Bearer ${A.token}`, ...(key && { 'Idempotency-Key': key }) });
  return r.send({ invoiceId, sources: sources.map(([receiptId, amount]) => ({ receiptId, amountMinor: dt(amount) })) });
};
/** Les deux écrans doivent dire la même chose, et le solde officiel doit rester justifié par les pièces. */
const coherent = async (c: string) => {
  const s = await situation(c); const l = await ledger(c, '?from=2000-01-01');
  expect(l.closingMinor).toBe(-s.balanceMinor || 0); expect(s.consistent, JSON.stringify(s)).toBe(true);
  expect(s.received.allocatedMinor + s.received.availableMinor).toBe(s.received.totalMinor);
  expect(s.billed.allocatedMinor + s.billed.unallocatedMinor).toBe(s.billed.totalMinor);
  expect(s.billed.unallocatedMinor).toBe(s.billed.openMinor + s.billed.creditImputedMinor + s.billed.withholdingMinor);
  expect(s.balanceMinor).toBe(s.received.totalMinor - s.billed.totalMinor + s.creditNotes.totalMinor + s.withholding.totalMinor);
  expect(ok(await A.j.get(`/customers/${c}/balance-check`)).consistent).toBe(true);
};
const withholdingRule = async () => {
  const w = ok(await A.j.post('/fiscal/rules', { kind: 'withholding', code: 'SERV', effectiveFrom: '2000-01-01', withholding: { ratePct: 10, base: 'ttc' } }), 201);
  ok(await A.j.post(`/fiscal/rules/${w.id}/validate`));
};

beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Machimex Livre', 'admin@gl.test'); B = await logisticsCompany('Voisine Livre', 'admin@glbis.test');
  const acc = async (c: LCtx, code: string, type: string) => ok(await c.j.post('/treasury/accounts', { code, name: code, type, openingBalanceMinor: dt(100_000) }), 201).id as string;
  cash = await acc(A, 'CAISSE', 'cash'); bank = await acc(A, 'BIAT', 'bank'); bankB = await acc(B, 'BIATB', 'bank');
  product = ok(await A.j.post('/products', { reference: 'GL-1', name: 'Prestation', unitId: A.unitId, vatRateCode: 'EXO', purchasePriceMinor: 1000, salePriceMinor: dt(100), kind: 'service' }), 201).id;
  category = ok(await A.j.post('/expense-categories', { name: 'Transport' }), 201).id;
  await withholdingRule();
});
afterAll(teardownDb);

// Premier bloc : les factures antidatées doivent précéder les autres (numérotation chronologique)
describe('grand livre client', () => {
  let c: string;
  beforeAll(async () => {
    c = await customer({ name: 'Société Exemple', subjectToWithholding: true });
    await Customer.updateOne({ _id: c }, { code: 'CL-EX' });
    await invoice(c, 1000, { issueDate: plusDays(-40) });
    const f1 = await invoice(c, 5000, { issueDate: plusDays(-20) }, 10);
    await receipt(c, 2000, { paidAt: plusDays(-18) });
    await invoice(c, 3000, { issueDate: plusDays(-15), withholdingOperationType: 'SERV' });
    await creditNote(f1.id, 1);
    await receipt(c, 1500, { reference: 'VIR-FINAL' });
  });
  const from = () => `?from=${plusDays(-30)}&to=${today()}`;
  it('exemple du cahier : solde initial 1 000, débit 8 000, crédit 4 300, solde final 4 700 débiteur', async () => {
    const l = await ledger(c, from());
    expect(l).toMatchObject({ openingMinor: dt(1000), totals: { debitMinor: dt(8000), creditMinor: dt(4300) }, closingMinor: dt(4700), nature: 'debtor', currency: 'TND', customer: { code: 'CL-EX' } });
    expect(l.lines.map((x: Any) => [x.type, x.balanceMinor / 1000])).toEqual([['invoice', 6000], ['receipt', 4000], ['invoice', 7000], ['withholding', 6700], ['credit_note', 6200], ['receipt', 4700]]);
    await coherent(c);
  });
  it('période, type et référence : le solde initial est recalculé ; un filtre masque des lignes sans changer la balance', async () => {
    const later = await ledger(c, `?from=${plusDays(-16)}&to=${today()}`); expect(later).toMatchObject({ openingMinor: dt(4000), closingMinor: dt(4700) });
    const early = await ledger(c, `?from=${plusDays(-30)}&to=${plusDays(-18)}`); expect(early).toMatchObject({ openingMinor: dt(1000), closingMinor: dt(4000), lineCount: 2 });
    const only = await ledger(c, `${from()}&type=receipt`);
    expect(only).toMatchObject({ filtered: true, showOpening: false, shownTotals: { creditMinor: dt(3500) }, totals: { creditMinor: dt(4300) }, closingMinor: dt(4700) });
    expect(only.lines.map((x: Any) => x.balanceMinor / 1000)).toEqual([4000, 4700]);
    expect((await ledger(c, `${from()}&q=vir-final`)).lines).toHaveLength(1);
    const dflt = await ledger(c); expect([dflt.from, dflt.to]).toEqual([businessYearStart(), businessToday()]);
    refused(await A.j.get(`/customers/${c}/ledger?from=${today()}&to=${plusDays(-3)}`), 400);
  });
  it('exports Excel et PDF : mêmes client, période et filtres', async () => {
    const x = await api().get(`/api/v1/customers/${c}/ledger/export${from()}&format=xlsx`).set({ Authorization: `Bearer ${A.token}` }).buffer(true).parse(binaryParser);
    expect(x.status).toBe(200); const rows = await parseXlsx(x.body);
    expect(rows[0]).toEqual(['Date', 'Document', 'Débit (TND)', 'Crédit (TND)', 'Balance (TND)']);
    expect(rows[1]![1]).toBe('Solde initial'); expect(rows.at(-1)).toEqual(expect.arrayContaining(['Solde final — Débiteur', '4700']));
    expect(rows.find((r) => r[1] === 'Totaux de la période')).toEqual(expect.arrayContaining(['8000', '4300']));
    const p = await api().get(`/api/v1/customers/${c}/ledger/export${from()}&type=receipt&format=pdf`).set({ Authorization: `Bearer ${A.token}` }).buffer(true).parse(binaryParser);
    expect(p.status).toBe(200); expect(p.headers['content-type']).toContain('pdf'); expect(p.body.subarray(0, 4).toString()).toBe('%PDF');
  });
});

describe('situation financière et affectation depuis la facture', () => {
  it('client sans transaction : cinq montants nuls, compte soldé', async () => {
    const s = await situation(await customer());
    expect(s).toMatchObject({ balanceMinor: 0, nature: 'settled', received: { totalMinor: 0 }, billed: { totalMinor: 0 }, creditNotes: { totalMinor: 0 }, withholding: { totalMinor: 0 } });
  });
  it('exemple du cahier : disponible 1 000, facture 2 800, solde −1 800 ; affecter 600 ne change pas le solde ni la trésorerie', async () => {
    const c = await customer(); const r = await receipt(c, 1000); const inv = await invoice(c, 2800);
    expect(await situation(c)).toMatchObject({ balanceMinor: dt(-1800), nature: 'debtor', received: { totalMinor: dt(1000), availableMinor: dt(1000), allocatedMinor: 0 }, billed: { totalMinor: dt(2800), allocatedMinor: 0, openMinor: dt(2800) } });
    const target = ok(await A.j.get(`/customer-receipts/invoice-allocation?invoiceId=${inv.id}`));
    expect(target).toMatchObject({ availableMinor: dt(1000), invoice: { totalMinor: dt(2800), settledMinor: 0, openMinor: dt(2800) } });
    const before = [await balanceOf(bank), await movements()];
    const done = ok(await toInvoice(inv.id, [[r.id, 600]]), 201);
    expect(done).toMatchObject({ availableMinor: dt(400), invoice: { openMinor: dt(2200), paidMinor: dt(600), paymentStatus: 'partial' } });
    expect([await balanceOf(bank), await movements()]).toEqual(before);
    expect(await situation(c)).toMatchObject({ balanceMinor: dt(-1800), received: { allocatedMinor: dt(600), availableMinor: dt(400) }, billed: { allocatedMinor: dt(600), openMinor: dt(2200) } });
    expect((await ledger(c)).lines.map((l: Any) => l.type)).toEqual(['invoice', 'receipt']); // aucune ligne pour l'affectation
    await coherent(c);
  });
  it('plusieurs encaissements pour une facture, puis un encaissement sur plusieurs factures ; annulation d’affectation', async () => {
    const c = await customer(); const a = await receipt(c, 300); const b = await receipt(c, 500); const inv = await invoice(c, 700);
    const done = ok(await toInvoice(inv.id, [[a.id, 300], [b.id, 400]]), 201);
    expect(done).toMatchObject({ availableMinor: dt(100), invoice: { openMinor: 0, paymentStatus: 'paid' } });
    const f1 = await invoice(c, 40); const f2 = await invoice(c, 200);
    const many = ok(await A.j.post(`/customer-receipts/${b.id}/allocations`, { allocations: [{ invoiceId: f1.id, amountMinor: dt(40) }, { invoiceId: f2.id, amountMinor: dt(60) }] }), 201);
    expect(many.availableMinor).toBe(0);
    const before = (await situation(c)).balanceMinor;
    const first = many.allocations.find((x: Any) => x.invoiceId === inv.id);
    ok(await A.j.post(`/customer-receipts/${b.id}/allocations/${first.id}/cancel`, { reason: 'Mauvaise facture' }));
    expect(await situation(c)).toMatchObject({ balanceMinor: before, received: { availableMinor: dt(400) } });
    await coherent(c);
  });
  it('refus : disponible dépassé, reste dû dépassé, facture payée, autre client, autre société, encaissement annulé ; rien n’est écrit', async () => {
    const c = await customer(); const r = await receipt(c, 100); const inv = await invoice(c, 250);
    refused(await toInvoice(inv.id, [[r.id, 101]]), 409, 'AVAILABLE_EXCEEDED');
    const big = await receipt(c, 1000);
    refused(await toInvoice(inv.id, [[r.id, 100], [big.id, 151]]), 409, 'AMOUNT_EXCEEDED');
    expect((await situation(c)).received.allocatedMinor).toBe(0); // tout ou rien
    const other = await receipt(await customer(), 50);
    refused(await toInvoice(inv.id, [[other.id, 10]]), 409, 'PARTY_MISMATCH');
    refused(await toInvoice(inv.id, [[r.id, 10], [r.id, 10]]), 400);
    refused(await B.j.post('/customer-receipts/invoice-allocation', { invoiceId: inv.id, sources: [{ receiptId: r.id, amountMinor: 1 }] }), 404);
    refused(await B.j.get(`/customer-receipts/invoice-allocation?invoiceId=${inv.id}`), 404);
    refused(await B.j.get(`/customers/${c}/ledger`), 404);
    const dead = await receipt(c, 20); ok(await A.j.post(`/customer-receipts/${dead.id}/cancel`, { reason: 'Erreur de saisie' }));
    refused(await toInvoice(inv.id, [[dead.id, 10]]), 409);
    const draft = ok(await A.j.post('/invoices', { customerId: c, lines: [line(product, 1, { unitPriceMinor: dt(10) })] }), 201);
    refused(await toInvoice(draft.id, [[r.id, 5]]), 409);
    ok(await toInvoice(inv.id, [[big.id, 250]]), 201);
    refused(await toInvoice(inv.id, [[r.id, 1]]), 409, 'AMOUNT_EXCEEDED');
    await coherent(c);
  });
  it('double saisie simultanée et rejeu : le disponible n’est consommé qu’une fois', async () => {
    const c = await customer(); const r = await receipt(c, 100); const x = await invoice(c, 100); const y = await invoice(c, 100);
    const both = await Promise.all([toInvoice(x.id, [[r.id, 100]]), toInvoice(y.id, [[r.id, 100]])]);
    expect(both.map((p) => p.status).sort()).toEqual([201, 409]);
    const z = await receipt(c, 60); const open = both[0]!.status === 201 ? y : x;
    ok(await toInvoice(open.id, [[z.id, 60]], 'rejeu-affectation-1'), 201);
    ok(await toInvoice(open.id, [[z.id, 60]], 'rejeu-affectation-1'), 200);
    expect((await situation(c)).received).toMatchObject({ allocatedMinor: dt(160), availableMinor: 0 });
    await coherent(c);
  });
  it('droits : consulter ne permet pas d’affecter', async () => {
    await makeUser(A.companyId, 'lecteur@gl.test', ['invoices:view', 'customers:view']); const t = (await login('lecteur@gl.test')).token;
    const c = await customer(); const r = await receipt(c, 10); const inv = await invoice(c, 10);
    ok(await J(t).get(`/customer-receipts/invoice-allocation?invoiceId=${inv.id}`));
    ok(await J(t).get(`/customers/${c}/ledger`));
    refused(await J(t).post('/customer-receipts/invoice-allocation', { invoiceId: inv.id, sources: [{ receiptId: r.id, amountMinor: 1 }] }), 403);
  });
  it('avoir et retenue : comptés une seule fois, facturé avant retenue', async () => {
    const c = await customer({ subjectToWithholding: true });
    const inv = await invoice(c, 1000, { withholdingOperationType: 'SERV' }, 10);
    expect(inv.totals).toMatchObject({ withholdingMinor: dt(100), totalPayableMinor: dt(900) });
    expect(await situation(c)).toMatchObject({ billed: { totalMinor: dt(1000), openMinor: dt(900) }, withholding: { totalMinor: dt(100) }, creditNotes: { totalMinor: 0 }, balanceMinor: dt(-900) });
    await creditNote(inv.id, 2);
    expect(await situation(c)).toMatchObject({ billed: { totalMinor: dt(1000), openMinor: dt(720) }, creditNotes: { totalMinor: dt(200) }, withholding: { totalMinor: dt(80), invoicesMinor: dt(100), creditNotesMinor: dt(20) }, balanceMinor: dt(-720) });
    ok(await A.j.post(`/invoices/${inv.id}/credit-note`, { reason: 'Brouillon' }), 201); // un avoir non validé ne compte pas
    expect((await situation(c)).creditNotes.totalMinor).toBe(dt(200));
    await receipt(c, 1000);
    expect(await situation(c)).toMatchObject({ balanceMinor: dt(280), nature: 'creditor' });
    await coherent(c);
  });
  it('chèques : à encaisser compté et signalé ; rejeté retiré avec contrepassation au Grand livre', async () => {
    const c = await customer(); await invoice(c, 500); const q = await cheque(c, 200, 'CH-1');
    expect((await situation(c)).received).toMatchObject({ totalMinor: dt(200), pendingChequesMinor: dt(200) });
    ok(await A.j.post(`/customer-receipts/${q.id}/cheque`, { status: 'rejected', note: 'Sans provision' }));
    expect(await situation(c)).toMatchObject({ received: { totalMinor: 0, pendingChequesMinor: 0 }, balanceMinor: dt(-500) });
    const l = await ledger(c);
    expect(l.lines.map((x: Any) => [x.type, x.debitMinor, x.creditMinor, x.balanceMinor])).toEqual([['invoice', dt(500), 0, dt(500)], ['receipt', 0, dt(200), dt(300)], ['reversal', dt(200), 0, dt(500)]]);
    await coherent(c);
  });
});

describe('listes : totaux sur tout le résultat filtré', () => {
  it('encaissements : total de toutes les pages, chèques à encaisser distingués, annulés exclus', async () => {
    const c = await customer(); await receipt(c, 10); await receipt(c, 20, { paidAt: plusDays(-2) }); await cheque(c, 30, 'CH-L'); const x = await receipt(c, 40);
    ok(await A.j.post(`/customer-receipts/${x.id}/cancel`, { reason: 'Doublon' }));
    const r = ok(await A.j.get(`/customer-receipts?customerId=${c}&limit=1`));
    expect(r.items).toHaveLength(1); expect(r.totals).toMatchObject({ count: 3, amountMinor: dt(60), pendingChequesMinor: dt(30), cashedMinor: dt(30), excludedCount: 1, excludedMinor: dt(40), availableMinor: dt(60) });
    expect(ok(await A.j.get(`/customer-receipts?customerId=${c}&method=check`)).totals.amountMinor).toBe(dt(30));
    expect(ok(await A.j.get(`/customer-receipts?customerId=${c}&from=${plusDays(-3)}&to=${plusDays(-1)}`)).totals.amountMinor).toBe(dt(20));
    expect(ok(await A.j.get(`/customer-receipts?customerId=${c}&status=cancelled`)).totals).toMatchObject({ amountMinor: 0, excludedCount: 1 });
    expect(ok(await A.j.get(`/customer-receipts?customerId=${c}&q=introuvable`)).totals).toMatchObject({ count: 0, amountMinor: 0 });
  });
  it('paiements fournisseurs : un total par devise, jamais additionnés', async () => {
    const eur = ok(await A.j.post('/treasury/accounts', { code: 'CAI2', name: 'Caisse 2', type: 'cash', openingBalanceMinor: dt(50_000) }), 201).id;
    const local = ok(await A.j.post('/suppliers', { name: 'Totaux local', taxId: 'TOT-1', currency: 'TND' }), 201).id;
    const foreign = ok(await A.j.post('/suppliers', { name: 'Totaux étranger', taxId: 'TOT-2', currency: 'EUR', isForeign: true }), 201).id;
    for (const v of [100, 50]) ok(await A.j.post('/supplier-payments', { supplierId: local, treasuryAccountId: eur, method: 'cash', amountMinor: dt(v) }), 201);
    ok(await A.j.post('/supplier-payments', { supplierId: foreign, treasuryAccountId: eur, method: 'cash', amountMinor: 20_000, currency: 'EUR', exchangeRate: 3.4 }), 201);
    const r = ok(await A.j.get(`/supplier-payments?accountId=${eur}&limit=1`));
    expect(r.totals.byCurrency).toEqual([{ currency: 'EUR', count: 1, amountMinor: 20_000, pendingChequesMinor: 0, cashedMinor: 20_000 }, { currency: 'TND', count: 2, amountMinor: dt(150), pendingChequesMinor: 0, cashedMinor: dt(150) }]);
    expect(ok(await A.j.get(`/supplier-payments?supplierId=${local}&accountId=${eur}`)).totals.byCurrency).toHaveLength(1);
  });
});

describe('dépenses directes, catégories et virements', () => {
  const direct = (body: Any, key: string) => api().post('/api/v1/expenses/direct').set({ Authorization: `Bearer ${A.token}`, 'Idempotency-Key': key }).send({ categoryId: category, amountMinor: dt(12), date: today(), method: 'cash', treasuryAccountId: cash, ...body });
  it('catégories : doublon refusé (casse, accents, espaces), renommage historisé, utilisée = archivée et non supprimée', async () => {
    const fuel = ok(await A.j.post('/expense-categories', { name: '  Électricité   et gaz ' }), 201); expect(fuel.name).toBe('Électricité et gaz');
    for (const name of ['electricite ET gaz', 'Électricité  et gaz', 'TRANSPORT']) refused(await A.j.post('/expense-categories', { name }), 409);
    refused(await A.j.post('/expense-categories', { name: '   ' }), 422);
    refused(await A.j.put(`/expense-categories/${fuel.id}`, { name: 'transport' }), 409);
    const renamed = ok(await A.j.put(`/expense-categories/${fuel.id}`, { name: 'Énergie' })); expect(renamed.history.map((h: Any) => h.action)).toEqual(['created', 'renamed']);
    const e = ok(await direct({ categoryId: fuel.id }, 'cat-depense-1'), 201);
    refused(await A.j.del(`/expense-categories/${fuel.id}`), 409);
    const gone = ok(await A.j.post(`/expense-categories/${fuel.id}/archive`)); expect(gone).toMatchObject({ archived: true, isActive: false, usedCount: 1 });
    refused(await direct({ categoryId: fuel.id }, 'cat-depense-2'), 400);
    expect(ok(await A.j.get(`/expenses/${e.id}`)).categoryName).toBe('Énergie');
    refused(await A.j.post('/expense-categories', { name: 'energie' }), 409);
    expect(ok(await A.j.put(`/expense-categories/${fuel.id}`, { name: 'Énergie', isActive: true }))).toMatchObject({ archived: false, isActive: true });
    ok(await B.j.post('/expense-categories', { name: 'Transport' }), 201); // autre société
    refused(await B.j.put(`/expense-categories/${fuel.id}`, { name: 'Prise' }), 404); refused(await B.j.post(`/expense-categories/${fuel.id}/archive`), 404);
    const legacy = await ExpenseCategory.create({ companyId: A.companyId, name: 'Loyer ancien' }); // catégorie antérieure, sans clé normalisée
    refused(await A.j.post('/expense-categories', { name: 'loyer  ANCIEN' }), 409); expect(legacy.nameKey).toBeUndefined();
  });
  it('catégories : droits de gestion exigés', async () => {
    await makeUser(A.companyId, 'consult@gl.test', ['expenses:view']); const t = (await login('consult@gl.test')).token;
    ok(await J(t).get('/expense-categories')); refused(await J(t).post('/expense-categories', { name: 'Interdite' }), 403); refused(await J(t).post(`/expense-categories/${category}/archive`), 403);
  });
  it('dépense directe : un seul débit, liste filtrée et total de toutes les pages', async () => {
    const before = await balanceOf(cash);
    const e = ok(await direct({ beneficiary: 'Taxi Sfax', description: 'Course' }, 'depense-liste-1'), 201); ok(await direct({ beneficiary: 'Taxi Sfax', description: 'Course' }, 'depense-liste-1'), 200);
    ok(await direct({ beneficiary: 'Poste', amountMinor: dt(8), method: 'transfer', treasuryAccountId: bank }, 'depense-liste-2'), 201);
    expect(await balanceOf(cash)).toBe(before - dt(12));
    const base = `/expenses?direct=true&categoryId=${category}`;
    const all = ok(await A.j.get(`${base}&limit=1`)); expect(all.totals).toMatchObject({ count: 2, amountMinor: dt(20), excludedCount: 0 });
    expect(ok(await A.j.get(`${base}&beneficiary=taxi`)).totals.amountMinor).toBe(dt(12));
    expect(ok(await A.j.get(`${base}&method=transfer&accountId=${bank}&q=poste`)).totals.amountMinor).toBe(dt(8));
    ok(await A.j.post(`/expenses/${e.id}/cancel`, { reason: 'Erreur' }));
    expect(ok(await A.j.get(base)).totals).toMatchObject({ count: 1, amountMinor: dt(8), excludedCount: 1 });
    expect(await balanceOf(cash)).toBe(before);
  });
  it('virements : filtres, total hors annulés, aucune recette ni dépense, isolation', async () => {
    const make = (amount: number, reference: string, date = today()) => A.j.post('/treasury/transfers', { fromAccountId: bank, toAccountId: cash, amountMinor: dt(amount), reference, date });
    const before = [await balanceOf(bank), await balanceOf(cash)];
    ok(await make(100, 'APPRO-1'), 201); const two = ok(await make(50, 'APPRO-2', plusDays(-5)), 201); const three = ok(await make(25, 'AUTRE'), 201);
    ok(await A.j.post(`/treasury/transfers/${three.id}/cancel`, { reason: 'Erreur' }));
    expect([await balanceOf(bank), await balanceOf(cash)]).toEqual([before[0]! - dt(150), before[1]! + dt(150)]);
    expect(ok(await A.j.get(`/treasury/transfers?fromAccountId=${bank}&limit=1`)).totals).toEqual({ count: 2, amountMinor: dt(150), excludedCount: 1 });
    expect(ok(await A.j.get('/treasury/transfers?q=appro')).total).toBe(2);
    expect(ok(await A.j.get(`/treasury/transfers?from=${plusDays(-6)}&to=${plusDays(-4)}`)).items.map((t: Any) => t.id)).toEqual([two.id]);
    expect(ok(await A.j.get(`/treasury/transfers?toAccountId=${bank}`)).total).toBe(0);
    expect(ok(await A.j.get('/treasury/transfers?status=cancelled')).totals.amountMinor).toBe(0);
    expect(ok(await B.j.get(`/treasury/transfers?fromAccountId=${bank}`)).total).toBe(0);
    refused(await B.j.post('/treasury/transfers', { fromAccountId: bank, toAccountId: bankB, amountMinor: 1 }), 404);
  });
});

describe('cohérence finale', () => { it('aucun client créé par ces tests n’a un solde incohérent', async () => {
  for (const x of await Customer.find({ companyId: A.companyId }).select('_id').lean()) await coherent(String(x._id));
}); });
