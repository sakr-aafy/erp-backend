import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, makeUser, setupDb, teardownDb } from './helpers.js';
import { J, logisticsCompany, levelOf, type LCtx } from './sales.helpers.js';
import { GoodsReceipt } from '../src/models/logistics.model.js';
import { Supplier } from '../src/models/supplier.model.js';

let A: LCtx, B: LCtx; let P: string;
beforeAll(async () => { await setupDb(); A = await logisticsCompany('Alpha', 'admin@a.test'); B = await logisticsCompany('Beta', 'admin@b.test'); P = A.products.a19; });
afterAll(teardownDb);

type Order = { id: string; number: string; lines: { id: string }[] };
const confirmed = async (c: LCtx, qty: number, supplierId = c.supplierId, product = P): Promise<Order> => {
  const o = (await c.j.post('/purchase-orders', { supplierId, lines: [{ productId: product, quantity: qty, unitPriceMinor: 10_000 }] })).body;
  const r = await c.j.post(`/purchase-orders/${o.id}/confirm`); expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body;
};
const fromOrders = (c: LCtx, orders: { o: Order; qty: number }[], extra: object = {}) => c.j.post('/goods-receipts/from-orders', { warehouseId: c.w1, orders: orders.map(({ o, qty }) => ({ orderId: o.id, lines: [{ orderLineId: o.lines[0]!.id, quantity: qty }] })), ...extra });
const validate = (c: LCtx, id: string) => c.j.post(`/goods-receipts/${id}/validate`);
const receivable = async (c: LCtx, q = '') => (await c.j.get(`/purchase-orders/receivable${q}`)).body.items as { id: string; orderedQty: number; receivedQty: number; remainingQty: number; lines: { remaining: number }[] }[];

describe('Réception depuis des commandes', () => {
  it('commandes éligibles : confirmées avec du reste à réceptionner ; ni brouillon, ni annulée, ni soldée ; quantités commandée / reçue / restante', async () => {
    const live = await confirmed(A, 10); const done = await confirmed(A, 2); const cancelled = await confirmed(A, 3);
    const draft = (await A.j.post('/purchase-orders', { supplierId: A.supplierId, lines: [{ productId: P, quantity: 4, unitPriceMinor: 10_000 }] })).body;
    await A.j.post(`/purchase-orders/${cancelled.id}/cancel`, { reason: 'Annulée pour le test' });
    const full = await fromOrders(A, [{ o: done, qty: 2 }]); expect(full.status, JSON.stringify(full.body)).toBe(201); expect((await validate(A, full.body.items[0].id)).status).toBe(200);
    const part = await fromOrders(A, [{ o: live, qty: 4 }]); expect((await validate(A, part.body.items[0].id)).status).toBe(200);
    const ids = (await receivable(A)).map((o) => o.id);
    expect(ids).toContain(live.id); expect(ids).not.toContain(done.id); expect(ids).not.toContain(cancelled.id); expect(ids).not.toContain(draft.id);
    expect((await receivable(A)).find((o) => o.id === live.id)).toMatchObject({ orderedQty: 10, receivedQty: 4, remainingQty: 6 });
    expect((await receivable(A, `?q=${live.number}`)).map((o) => o.id)).toEqual([live.id]);
    expect(await receivable(A, `?supplierId=${A.foreignSupplierId}`)).toEqual([]);
  });

  it('plusieurs commandes compatibles : un brouillon par commande, lié à sa commande ; aucun stock ni dette avant/après réception ; restant mis à jour', async () => {
    const a = await confirmed(A, 3); const b = await confirmed(A, 8); const before = await levelOf(A, P); const debt = (await Supplier.findById(A.supplierId))!.balanceMinor ?? 0;
    const r = await fromOrders(A, [{ o: a, qty: 3 }, { o: b, qty: 5 }]); expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.items).toHaveLength(2); expect(r.body.items.map((x: { status: string }) => x.status)).toEqual(['draft', 'draft']);
    expect(r.body.items.map((x: { purchaseOrderId: string }) => x.purchaseOrderId)).toEqual([a.id, b.id]); expect(r.body.items[1].lines[0]).toMatchObject({ orderLineId: b.lines[0]!.id, acceptedQty: 5 });
    expect((await fromOrders(A, [{ o: a, qty: 1 }], { deliveryNoteRef: 'BL-1' })).status, 'BL commun refusé : à saisir par réception').toBe(422);
    expect(await levelOf(A, P), 'brouillon : aucun mouvement').toEqual(before);
    for (const d of r.body.items) { const v = await validate(A, d.id); expect(v.status, JSON.stringify(v.body)).toBe(200); }
    const after = await levelOf(A, P); expect(after.qty).toBe(before.qty + 8);
    expect((await Supplier.findById(A.supplierId))!.balanceMinor ?? 0, 'aucune dette fournisseur à la réception').toBe(debt);
    const left = await receivable(A); expect(left.map((o) => o.id)).not.toContain(a.id); expect(left.find((o) => o.id === b.id)).toMatchObject({ receivedQty: 5, remainingQty: 3 });
  });

  it('refus : quantité > reste (409), commande choisie deux fois (400), fournisseurs différents (409) ; tout ou rien', async () => {
    const o = await confirmed(A, 5); const other = (await A.j.post('/suppliers', { name: 'Autre fournisseur local', currency: 'TND' })).body.id as string; const p = await confirmed(A, 2, other);
    const count = () => GoodsReceipt.countDocuments({ companyId: A.companyId });
    const n = await count();
    const over = await fromOrders(A, [{ o, qty: 6 }]); expect(over.status).toBe(409); expect(over.body.error.code).toBe('QUANTITY_EXCEEDED');
    expect((await fromOrders(A, [{ o, qty: 1 }, { o, qty: 1 }])).status).toBe(400);
    const mixed = await fromOrders(A, [{ o, qty: 1 }, { o: p, qty: 1 }]); expect(mixed.status).toBe(409); expect(mixed.body.error.code).toBe('INCOMPATIBLE_ORDERS');
    const ok = await confirmed(A, 2); const partial = await fromOrders(A, [{ o: ok, qty: 1 }, { o, qty: 99 }]); expect(partial.status).toBe(409);
    expect(await count(), 'aucun brouillon créé en cas d’échec').toBe(n);
    expect((await A.j.post('/goods-receipts/from-orders', { warehouseId: A.w1, orders: [{ orderId: o.id, lines: [{ orderLineId: o.lines[0]!.id, quantity: 0 }] }] })).status).toBe(422);
  });

  it('validation concurrente : deux brouillons de 4 sur 5 → un seul passe, le stock n’augmente qu’une fois', async () => {
    const o = await confirmed(A, 5); const before = await levelOf(A, P);
    const a = (await fromOrders(A, [{ o, qty: 4 }])).body.items[0].id; const b = (await fromOrders(A, [{ o, qty: 4 }])).body.items[0].id;
    const res = await Promise.all([validate(A, a), validate(A, b)]); expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await levelOf(A, P)).qty).toBe(before.qty + 4); expect((await receivable(A)).find((x) => x.id === o.id)).toMatchObject({ receivedQty: 4, remainingQty: 1 });
  });

  it('droits et isolation : sans purchases:create → 403 ; une autre société ne voit ni ne réceptionne les commandes de la société A', async () => {
    const o = await confirmed(A, 2); await makeUser(A.companyId, 'lecteur@a.test', ['purchases:view']); const reader = J((await login('lecteur@a.test')).token);
    expect((await reader.get('/purchase-orders/receivable')).status).toBe(200);
    expect((await reader.post('/goods-receipts/from-orders', { warehouseId: A.w1, orders: [{ orderId: o.id, lines: [{ orderLineId: o.lines[0]!.id, quantity: 1 }] }] })).status).toBe(403);
    expect((await receivable(B)).map((x) => x.id)).not.toContain(o.id);
    const foreign = await B.j.post('/goods-receipts/from-orders', { warehouseId: B.w1, orders: [{ orderId: o.id, lines: [{ orderLineId: o.lines[0]!.id, quantity: 1 }] }] }); expect(foreign.status).toBe(400);
    expect(await GoodsReceipt.countDocuments({ companyId: B.companyId })).toBe(0);
  });
});
