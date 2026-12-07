import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, levelOf, type LCtx } from './sales.helpers.js';
import { GoodsReceipt, ImportFile, PurchaseInvoice, StockMovement } from '../src/models/logistics.model.js';
import { Supplier } from '../src/models/supplier.model.js';
import { Product, ProductSerial } from '../src/models/product.model.js';
import { AuditLog } from '../src/models/audit-log.model.js';

let A: LCtx, B: LCtx; let P: string, Q: string;
beforeAll(async () => {
  await setupDb(); A = await logisticsCompany('Alpha', 'admin@a.test'); B = await logisticsCompany('Beta', 'admin@b.test'); P = A.products.a19; Q = A.products.b13;
  for (const c of [A, B]) await c.j.post('/exchange-rates', { currency: 'EUR', date: '2020-01-01', rate: 3.4 });
});
afterAll(teardownDb);

type R = { status: number; body: any };
const ok = (r: R, status = 200) => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
let seq = 0;
const draft = async (c: LCtx, lines: object[], extra: object = {}) => ok(await c.j.post('/purchase-invoices', { supplierId: c.foreignSupplierId, supplierInvoiceNumber: `SM-${++seq}`, lines, ...extra }), 201);
const invoice = async (c: LCtx, lines: object[], extra: object = {}) => ok(await c.j.post(`/purchase-invoices/${(await draft(c, lines, extra)).id}/validate`));
const receipt = async (c: LCtx, inv: any, qty: number[], extra: object = {}) => ok(await c.j.post('/goods-receipts', { supplierId: c.foreignSupplierId, warehouseId: c.w1, purchaseInvoiceId: inv.id,
  lines: qty.map((q, i) => ({ invoiceLineId: inv.lines[i].id, productId: inv.lines[i].productId, quantity: q })).filter((l) => l.quantity > 0), ...extra }), 201);
const validate = async (c: LCtx, id: string) => ok(await c.j.post(`/goods-receipts/${id}/validate`));
const open = (c: LCtx, purchaseInvoiceId: string, extra: object = {}) => c.j.post('/imports/from-invoice', { purchaseInvoiceId, orderDate: '2026-01-15', ...extra });
const candidates = async (c: LCtx, q = '') => (ok(await c.j.get(`/imports/invoice-candidates${q ? `?q=${encodeURIComponent(q)}` : ''}`)).items as { id: string }[]).map((i) => i.id);
const source = async (c: LCtx, id: string) => ok(await c.j.get(`/imports/invoice-source/${id}`));
const debt = async (c: LCtx) => (await Supplier.findById(c.foreignSupplierId))!.balanceMinor ?? 0;
const counts = async (c: LCtx) => ({ invoices: await PurchaseInvoice.countDocuments({ companyId: c.companyId }), receipts: await GoodsReceipt.countDocuments({ companyId: c.companyId }), movements: await StockMovement.countDocuments({ companyId: c.companyId }) });

describe('Dossier d’importation depuis une facture d’achat', () => {
  it('sélecteur : factures importées, validées, libres ; ni brouillon, ni locale, ni service seul, ni autre société ; recherche', async () => {
    const good = await invoice(A, [{ productId: P, quantity: 2, unitPriceMinor: 5_000 }], { invoiceDate: '2026-03-09' });
    const notYet = await draft(A, [{ productId: P, quantity: 1, unitPriceMinor: 100 }]);
    const local = await invoice(A, [{ productId: P, quantity: 1, unitPriceMinor: 100 }], { supplierId: A.supplierId });
    const service = await invoice(A, [{ productId: A.products.svc, quantity: 1, unitPriceMinor: 100 }]);
    const ids = await candidates(A);
    expect(ids).toContain(good.id); for (const x of [notYet, local, service]) expect(ids).not.toContain(x.id);
    expect(await candidates(B)).not.toContain(good.id);
    for (const q of [good.number, good.supplierInvoiceNumber, 'foreign', '09/03/2026', '2026-03']) expect(await candidates(A, q), q).toContain(good.id);
    expect(await candidates(A, 'introuvable-xyz')).toEqual([]);
    expect((await open(A, notYet.id)).body.error?.code ?? (await open(A, notYet.id)).body.code).toBe('INVOICE_NOT_VALIDATED');
    expect((await open(A, local.id)).status).toBe(409); expect((await open(A, service.id)).status).toBe(409);
    expect((await open(B, good.id)).status).toBe(404); expect((await B.j.get(`/imports/invoice-source/${good.id}`)).status).toBe(404);
  });

  it('sans réception : fournisseur, devise, taux, prix et remise de la facture ; reçu 0 ; aucun stock, dette ni document créé', async () => {
    const inv = await invoice(A, [{ productId: P, quantity: 4, unitPriceMinor: 10_000, discountPct: 10 }]);
    await Product.updateOne({ _id: P }, { $set: { purchasePriceMinor: 999_999 } }); // le catalogue ne doit pas être repris
    const s = await source(A, inv.id);
    expect(s.invoice).toMatchObject({ supplierName: 'Foreign GmbH', currency: 'EUR', exchangeRate: 3.4 }); expect(s.receipts).toEqual([]); expect(s.orderDate).toBeNull();
    expect(s.lines[0]).toMatchObject({ quantity: 4, receivedQty: 0, remainingQty: 4, unitPriceMinor: 10_000, discountPct: 10, netHtMinor: 36_000 });
    const before = await counts(A); const owed = await debt(A);
    expect((await A.j.post('/imports/from-invoice', { purchaseInvoiceId: inv.id })).status, 'aucune commande : date à saisir').toBe(422);
    const f = ok(await open(A, inv.id, { notes: 'Conteneur 1', originCountry: 'Allemagne' }), 201);
    expect(f).toMatchObject({ currency: 'EUR', exchangeRate: 3.4, sourceInvoiceId: inv.id, notes: 'Conteneur 1', originCountry: 'Allemagne', status: 'draft' });
    expect(f.lines[0]).toMatchObject({ quantity: 4, unitPriceMinor: 10_000, discountPct: 10, sourceInvoiceLineId: inv.lines[0].id });
    expect(f.totals.fobBaseMinor).toBe(1_224_000); // 360,00 EUR × 3,4
    expect(await counts(A)).toEqual(before); expect(await debt(A)).toBe(owed);
    const kept = (await PurchaseInvoice.findById(inv.id).lean())!; expect(String(kept.importDossierId)).toBe(f.id); expect(kept.totals.totalTtcMinor).toBe(inv.totals.totalTtcMinor);
    expect(await candidates(A)).not.toContain(inv.id);
    const log = await AuditLog.findOne({ resource: 'import-file', resourceId: f.id, action: 'create' }).lean(); expect(log?.meta).toMatchObject({ invoice: inv.number });
  });

  it('double association refusée, y compris en concurrence ; la facture source ne se retire pas ; abandonner le dossier la libère', async () => {
    const inv = await invoice(A, [{ productId: P, quantity: 1, unitPriceMinor: 100 }]);
    const [x, y] = await Promise.all([open(A, inv.id), open(A, inv.id)]);
    expect([x.status, y.status].sort()).toEqual([201, 409]);
    expect(await ImportFile.countDocuments({ sourceInvoiceId: inv.id })).toBe(1);
    const f = (x.status === 201 ? x : y).body;
    expect((await open(A, inv.id)).status).toBe(409);
    expect((await A.j.post(`/imports/${f.id}/links/remove`, { type: 'invoice', documentId: inv.id })).status).toBe(409);
    expect((await A.j.del(`/imports/${f.id}`)).status).toBe(204);
    expect((await PurchaseInvoice.findById(inv.id).lean())!.importDossierId ?? null).toBeNull();
    expect(await candidates(A)).toContain(inv.id);
  });

  it('une puis plusieurs réceptions partielles, séries : tout est repris, sans dupliquer les lignes ni le stock', async () => {
    const S = A.serialProduct;
    const inv = await invoice(A, [{ productId: S, quantity: 3, unitPriceMinor: 20_000 }, { productId: Q, quantity: 10, unitPriceMinor: 100 }]);
    const r1 = await receipt(A, inv, [1, 4]); await GoodsReceipt.updateOne({ _id: r1.id, 'lines.productId': S }, { $set: { 'lines.$.serials': ['IMP-S1'] } }); await validate(A, r1.id);
    let s = await source(A, inv.id);
    expect(s.receipts).toHaveLength(1); expect(s.receipts[0]).toMatchObject({ id: r1.id, status: 'validated', acceptedQty: 5, warehouse: 'Magasin principal' });
    expect(s.lines.map((l: any) => [l.receivedQty, l.remainingQty])).toEqual([[1, 2], [4, 6]]); expect(s.lines[0].serials).toEqual(['IMP-S1']);
    const r2 = await receipt(A, inv, [0, 2]); await validate(A, r2.id);
    s = await source(A, inv.id); expect(s.receipts.map((r: any) => r.id)).toEqual([r1.id, r2.id]); expect(s.lines).toHaveLength(2);
    const stock = [await levelOf(A, S), await levelOf(A, Q)]; const before = await counts(A); const owed = await debt(A);
    const f = ok(await open(A, inv.id), 201);
    expect(f.lines).toHaveLength(2); expect(f.lines[0].serials).toEqual(['IMP-S1']);
    expect(await GoodsReceipt.countDocuments({ importDossierId: f.id })).toBe(2);
    expect([await levelOf(A, S), await levelOf(A, Q)]).toEqual(stock); expect(await counts(A)).toEqual(before); expect(await debt(A)).toBe(owed);
    expect(String((await ProductSerial.findOne({ serialNumber: 'IMP-S1' }).lean())!.importDossierId)).toBe(f.id);
    const view = ok(await A.j.get(`/imports/${f.id}/dossier`));
    expect(view.documents.invoices.map((i: any) => i.id)).toEqual([inv.id]); expect(view.documents.receipts).toHaveLength(2);
    expect(view.summary).toMatchObject({ expectedQty: 13, receivedQty: 7 });

    // Réception enregistrée APRÈS la création : elle rejoint le dossier
    const r3 = await receipt(A, inv, [0, 4]); await validate(A, r3.id);
    expect(String((await GoodsReceipt.findById(r3.id).lean())!.importDossierId)).toBe(f.id);
    expect(ok(await A.j.get(`/imports/${f.id}/dossier`)).summary.receivedQty).toBe(11);

    // Retrait du dossier : tout redevient libre
    ok(await A.j.post(`/imports/${f.id}/status`, { status: 'cancelled' }));
    expect(await GoodsReceipt.countDocuments({ importDossierId: f.id })).toBe(0);
  });

  it('réception autonome rapprochée de la facture APRÈS la création : elle rejoint le dossier, sans nouveau stock', async () => {
    const inv = await invoice(A, [{ productId: P, quantity: 3, unitPriceMinor: 1_000 }]);
    const rc = ok(await A.j.post('/goods-receipts', { supplierId: A.foreignSupplierId, warehouseId: A.w1, lines: [{ productId: P, quantity: 3, unitPriceMinor: 1_000 }] }), 201); await validate(A, rc.id);
    const f = ok(await open(A, inv.id), 201);
    expect((await GoodsReceipt.findById(rc.id).lean())!.importDossierId ?? null, 'même fournisseur et même article : pas d’association sans lien').toBeNull();
    const stock = await levelOf(A, P);
    ok(await A.j.post('/purchase-links', { kind: 'invoice_receipt', invoiceId: inv.id, invoiceLineId: inv.lines[0].id, receiptId: rc.id, receiptLineId: rc.lines[0].id, quantity: 3 }), 201);
    expect(String((await GoodsReceipt.findById(rc.id).lean())!.importDossierId)).toBe(f.id);
    expect(ok(await A.j.get(`/imports/${f.id}/dossier`)).summary.receivedQty).toBe(3);
    expect((await levelOf(A, P))!.qty).toBe(stock!.qty);
  });

  it('commande liée : date et référence réelles ; réception rapprochée avant la facture reprise ; autre réception du même fournisseur ignorée', async () => {
    const order = ok(await A.j.post('/purchase-orders', { supplierId: A.foreignSupplierId, orderDate: '2026-02-02', lines: [{ productId: P, quantity: 5, unitPriceMinor: 1_000 }] }), 201);
    const confirmed = ok(await A.j.post(`/purchase-orders/${order.id}/confirm`));
    const rc = ok(await A.j.post('/goods-receipts', { supplierId: A.foreignSupplierId, warehouseId: A.w1, purchaseOrderId: order.id, lines: [{ orderLineId: confirmed.lines[0].id, productId: P, quantity: 5 }] }), 201); await validate(A, rc.id);
    const unrelated = ok(await A.j.post('/goods-receipts', { supplierId: A.foreignSupplierId, warehouseId: A.w1, lines: [{ productId: P, quantity: 1, unitPriceMinor: 1_000 }] }), 201); await validate(A, unrelated.id);
    const inv = await invoice(A, [{ productId: P, quantity: 5, unitPriceMinor: 1_000, orderLineId: confirmed.lines[0].id, receipts: [{ receiptId: rc.id, receiptLineId: rc.lines[0].id, quantity: 5 }] }], { purchaseOrderId: order.id });
    const s = await source(A, inv.id);
    expect(s.receipts.map((r: any) => r.id)).toEqual([rc.id]); expect(s.reference).toBe(order.number); expect(s.orderDate.slice(0, 10)).toBe('2026-02-02');
    const f = ok(await A.j.post('/imports/from-invoice', { purchaseInvoiceId: inv.id }), 201);
    expect(f.orderDate.slice(0, 10)).toBe('2026-02-02'); expect(f.reference).toBe(order.number);
    expect((await GoodsReceipt.findById(unrelated.id).lean())!.importDossierId ?? null).toBeNull();
    // Modification du dossier : les données de la facture restent
    const u = ok(await A.j.put(`/imports/${f.id}`, { supplierId: A.foreignSupplierId, currency: 'EUR', exchangeRate: 9, notes: 'maj', lines: [{ productId: Q, quantity: 99, unitPriceMinor: 1 }] }));
    expect(u).toMatchObject({ exchangeRate: 3.4, notes: 'maj' }); expect(u.lines).toHaveLength(1); expect(u.lines[0]).toMatchObject({ productId: P, quantity: 5 });
  });

  it('coût de revient : frais, finalisation inchangés ; après finalisation aucun nouveau rattachement', async () => {
    const inv = await invoice(A, [{ productId: Q, quantity: 4, unitPriceMinor: 10_000 }]);
    await validate(A, (await receipt(A, inv, [4])).id);
    const f = ok(await open(A, inv.id), 201);
    ok(await A.j.post(`/imports/${f.id}/charges`, { type: 'freight', amountMinor: 40_000, currency: 'TND', justification: 'Fret' }), 201);
    const view = ok(await A.j.get(`/imports/${f.id}/dossier`));
    expect(view.summary).toMatchObject({ purchaseMinor: 1_360_000, feesMinor: 40_000, totalMinor: 1_400_000 }); expect(view.blockers).toEqual([]);
    const movements = await StockMovement.countDocuments({ companyId: A.companyId, direction: { $in: ['in', 'out'] }, reason: 'receipt' });
    ok(await A.j.post(`/imports/${f.id}/finalize`, { acknowledge: view.warnings.map((w: any) => w.code) }), 201);
    expect(await StockMovement.countDocuments({ companyId: A.companyId, reason: 'receipt' })).toBe(movements);
    expect(ok(await A.j.get(`/imports/${f.id}`)).status).toBe('finalized');
  });

  it('permissions : imports:create ET purchases:view exigés', async () => {
    const inv = await invoice(A, [{ productId: P, quantity: 1, unitPriceMinor: 100 }]);
    for (const [email, perms] of [['v@a.test', ['imports:view', 'purchases:view']], ['i@a.test', ['imports:view', 'imports:create']]] as const) {
      await makeUser(A.companyId, email, [...perms]); const j = J((await login(email)).token);
      expect((await j.get('/imports/invoice-candidates')).status, email).toBe(403);
      expect((await j.post('/imports/from-invoice', { purchaseInvoiceId: inv.id, orderDate: '2026-01-01' })).status, email).toBe(403);
    }
  });
});
