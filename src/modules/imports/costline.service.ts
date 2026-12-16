/**
 * Justification d'UNE ligne du tableau « Coût de revient par article et machine » : LECTURE seule.
 *  - dossier finalisé : instantané de la dernière version (définitif, figé) ;
 *  - sinon : calcul courant du moteur du dossier (dossierState), celui qu'affiche le tableau.
 * La ligne est identifiée par sa clé de coût (ligne de réception, ou ligne du dossier avant réception), jamais par le seul
 * article. Les quotes-parts viennent du moteur (byFee) ; seules les bases qu'il a utilisées sont présentées, rien n'est réparti
 * ici et rien n'est écrit.
 */
import type { Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink, PurchaseOrder, Warehouse } from '../../models/logistics.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { Expense } from '../../models/finance.model.js';
import { Product } from '../../models/product.model.js';
import { AppError } from '../../utils/errors.js';
import { pctOf } from '../../services/calculation.service.js';
import * as products from '../products/product.service.js';
import { unitRecap } from './costline.recap.js';
import { costing } from '../products/product.costing.js';
import { dossierState, feeOf, isDutyCharge, taxView, type Charge, type Dossier, type ReceivedItem } from './dossier.state.js';
import { TAX_LABELS } from './customs.calc.js';
import { DUTY_CATEGORIES, FEE_LABELS, METHOD_LABELS, TREATMENT_LABELS, type CostLine, type FeeCategory, type Method, type Treatment } from './landed.calc.js';

type Id = Types.ObjectId; type Any = Record<string, any>;
const sid = (v: unknown) => (v == null ? null : String(v));
const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
type Line = CostLine & Partial<ReceivedItem> & { appliedMinor?: number; varianceMinor?: number };

/** Frais normalisé, qu'il vienne du dossier (calcul courant) ou de l'instantané de finalisation. */
interface Fee { id: string; category: string; label: string; amountMinor: number; currency: string; exchangeRate: number; amountBaseMinor: number; method: string; treatment: Treatment;
  manual: { productId: string; amountMinor: number }[]; manualLines: { lineId: string; productId: string; amountMinor: number }[]; sourceKind: string | null; direct: { productId: string | null; serial: string | null } | null; }
const feeFrom = (c: Any, id: string, category: string, method: string): Fee => ({ id, category, label: String(c.label || FEE_LABELS[category as FeeCategory] || category), amountMinor: n(c.amountMinor), currency: String(c.currency ?? ''), exchangeRate: n(c.exchangeRate),
  amountBaseMinor: n(c.amountBaseMinor), manualLines: ((c.manualLines ?? []) as Any[]).map((m) => ({ lineId: String(m.lineId), productId: String(m.productId), amountMinor: n(m.amountMinor) })), sourceKind: (c.source?.kind ?? null) as string | null, method, treatment: (c.treatment ?? 'capitalized') as Treatment, manual: ((c.manual ?? []) as Any[]).map((m) => ({ productId: String(m.productId), amountMinor: n(m.amountMinor) })), direct: c.direct ? { productId: sid(c.direct.productId), serial: c.direct.serial ?? null } : null });

/** Base de répartition utilisée par le moteur pour ce frais : total, part de la ligne et unité. */
function basisOf(fee: Fee, items: Line[], line: Line): { unit: string; total: number; own: number; label: string } | null {
  const of = (f: (i: Line) => number, unit: string, label: string, list = items) => ({ unit, label, total: list.reduce((s, i) => s + f(i), 0), own: f(line) });
  const round = (x: number) => Math.round(x * 1e6) / 1e6;
  const per = (k: 'netWeightKg' | 'grossWeightKg' | 'volumeM3', unit: string, label: string) => { const r = of((i) => (i[k] ?? 0) * i.quantity, unit, label); return { ...r, total: round(r.total), own: round(r.own) }; };
  switch (fee.method) {
    case 'value': return of((i) => i.purchaseMinor, 'money', 'Valeur d’achat');
    case 'customs_value': return of((i) => i.customsBaseMinor ?? 0, 'money', 'Base douanière');
    case 'quantity': return of((i) => i.quantity, 'qty', 'Quantité');
    case 'weight_net': return per('netWeightKg', 'kg', 'Poids net');
    case 'weight_gross': return per('grossWeightKg', 'kg', 'Poids brut');
    case 'volume': return per('volumeM3', 'm3', 'Volume');
    default: return null;
  }
}

/** Part d'un frais sur la ligne : montant du moteur, base utilisée, pourcentage et écart d'arrondi (plus fort reste). */
function shareOf(fee: Fee, items: Line[], line: Line) {
  const hors = fee.treatment !== 'capitalized';
  const shareMinor = hors ? 0 : n(line.byFee.find((b) => b.feeId === fee.id)?.amountMinor);
  let basis = hors ? null : basisOf(fee, items, line);
  let steps: { manualProductMinor: number; quantity: number; productQuantity: number; dossierLineId: string | null } | null = null;
  if (!hors && (fee.method === 'manual' || (fee.method === 'direct' && !fee.direct?.serial))) {
    const ofProduct = items.filter((i) => i.productId === line.productId);
    const byLine = fee.method === 'manual' && !!fee.manualLines.length && !!line.dossierLineId && ofProduct.every((i) => i.dossierLineId) && fee.manualLines.some((m) => m.lineId === line.dossierLineId);
    const productQuantity = ofProduct.filter((i) => !byLine || i.dossierLineId === line.dossierLineId).reduce((s, i) => s + i.quantity, 0);
    const manualProductMinor = byLine ? fee.manualLines.filter((m) => m.lineId === line.dossierLineId).reduce((s, m) => s + m.amountMinor, 0) : fee.method === 'manual' ? fee.manual.filter((m) => m.productId === line.productId).reduce((s, m) => s + m.amountMinor, 0) : fee.direct?.productId === line.productId ? fee.amountBaseMinor : 0;
    steps = { manualProductMinor, quantity: line.quantity, productQuantity, dossierLineId: byLine ? line.dossierLineId! : null };
  }
  const exact = basis ? (basis.total ? (fee.amountBaseMinor * basis.own) / basis.total : 0) : steps ? (steps.productQuantity ? (steps.manualProductMinor * steps.quantity) / steps.productQuantity : 0) : null;
  return { id: fee.id, category: fee.category, label: fee.label, amountMinor: fee.amountMinor, currency: fee.currency, exchangeRate: fee.exchangeRate, amountBaseMinor: fee.amountBaseMinor, method: fee.method, methodLabel: METHOD_LABELS[fee.method as Method] ?? fee.method,
    treatment: fee.treatment, treatmentLabel: TREATMENT_LABELS[fee.treatment], /** Présenté dans la section douane (droits, taxes, frais de douane dont RPD). */
    duty: isDutyCharge(fee.category, fee.sourceKind),
    /** Colonne du tableau principal qui porte ce montant (celle du moteur). */
    column: DUTY_CATEGORIES.includes(fee.category) ? ('duties' as const) : fee.method === 'direct' ? ('direct' as const) : ('shared' as const), shareMinor, basis, steps, directSerial: fee.direct?.serial ?? null,
    pct: !hors && fee.amountBaseMinor ? Math.round((shareMinor / fee.amountBaseMinor) * 10000) / 100 : null, roundingMinor: exact === null || hors ? 0 : shareMinor - Math.round(exact) };
}

/** Pièce justificative et prestataire d'un frais (lus sur le document source). */
async function proofs(companyId: Id, f: Any) {
  const charges = (f.charges ?? []) as Any[];
  const ids = (k: string) => charges.map((c) => c.source?.[k]).filter(Boolean);
  const [invoices, expenses] = await Promise.all([
    PurchaseInvoice.find({ companyId, _id: { $in: ids('invoiceId') } }).select('number supplierInvoiceNumber supplier').lean(),
    Expense.find({ companyId, _id: { $in: ids('expenseId') } }).select('number beneficiary').lean(),
  ]);
  return new Map(charges.map((c) => {
    const inv = c.source?.invoiceId ? invoices.find((i) => String(i._id) === String(c.source.invoiceId)) : undefined;
    const exp = c.source?.expenseId ? expenses.find((e) => String(e._id) === String(c.source.expenseId)) : undefined;
    const files = ((f.documents ?? []) as Any[]).filter((d) => d.linked?.type === 'fee' && String(d.linked.id) === String(c._id)).map((d) => String(d.originalName ?? d.name ?? 'Pièce jointe'));
    return [String(c._id), { kind: (c.source?.kind ?? null) as string | null, document: inv ? { type: 'purchase_invoice' as const, id: String(inv._id), number: inv.number ?? inv.supplierInvoiceNumber ?? '' } : exp ? { type: 'expense' as const, id: String(exp._id), number: exp.number } : null,
      supplier: inv?.supplier?.name ?? exp?.beneficiary ?? null, justification: (c.justification ?? null) as string | null, files }];
  }));
}

export async function costLine(companyId: Id, id: string, key: string, perms: ReadonlySet<string>) {
  const doc = await ImportFile.findOne({ _id: id, companyId });
  if (!doc) throw AppError.notFound('Dossier introuvable');
  const f = doc.toObject() as unknown as Dossier & Any;
  if (f.flow !== 2) throw new AppError(409, 'Détail indisponible pour un ancien dossier', 'LEGACY_DOSSIER');
  const [state, snaps] = await Promise.all([dossierState(companyId, f), ImportFinalization.find({ companyId, importFileId: doc._id }).sort({ version: -1 }).lean()]);
  const snap = f.status === 'finalized' ? snaps[0] : undefined;
  const items = (snap ? (snap.lines as unknown as Line[]) : (state.result.lines as Line[]));
  const line = items.find((l) => l.key === key);
  const current = (state.result.lines as Line[]).find((l) => l.key === key);
  if (!line) throw AppError.notFound('Ligne de coût introuvable dans ce dossier');

  const fees: Fee[] = snap ? (snap.fees as Any[]).map((c) => feeFrom(c, String(c.id), String(c.category), String(c.method))) : (f.charges as unknown as Any[]).map((c) => feeFrom(c, String(c._id), String(c.type), String(c.allocation)));
  const proof = await proofs(companyId, f);
  const shares = fees.map((x) => ({ ...shareOf(x, items, line), proof: proof.get(x.id) ?? null }));

  // Achat et réception : la ligne de réception, sa facture rapprochée et sa commande
  const receipt = line.receiptId ? await GoodsReceipt.findOne({ _id: line.receiptId, companyId }).lean() : null;
  const rl = receipt?.lines.find((l) => String((l as unknown as { _id: Id })._id) === key) as Any | undefined;
  const links = receipt ? await PurchaseLink.find({ companyId, kind: 'invoice_receipt', status: 'active', receiptLineId: key }).sort({ createdAt: 1 }).lean() : [];
  const invoices = links.length ? await PurchaseInvoice.find({ companyId, _id: { $in: links.map((l) => l.invoiceId!) } }).lean() : [];
  const orderId = receipt?.purchaseOrderId ?? (invoices[0] as Any | undefined)?.purchaseOrderId ?? null;
  const order = orderId ? await PurchaseOrder.findOne({ _id: orderId, companyId }).lean() : null;
  const orderLine = (order as Any | null)?.lines?.find((l: Any) => String(l._id) === String(rl?.orderLineId));
  const warehouse = receipt ? await Warehouse.findOne({ _id: receipt.warehouseId, companyId }).select('code name').lean() : null;
  const invoiceLines = links.map((k) => { const inv = invoices.find((i) => String(i._id) === String(k.invoiceId)); const il = (inv as Any | undefined)?.lines.find((x: Any) => String(x._id) === String(k.invoiceLineId));
    return { id: String(k.invoiceId), number: (inv as Any | undefined)?.number ?? null, supplierNumber: (inv as Any | undefined)?.supplierInvoiceNumber ?? null, currency: (inv as Any | undefined)?.currency ?? null, rate: (inv as Any | undefined)?.exchangeRate ?? null,
      invoicedQty: il?.quantity ?? null, unitPriceMinor: il?.unitPriceMinor ?? null, discountPct: il?.discountPct ?? null, netForeignMinor: il?.netHtMinor ?? null }; });
  const first = invoiceLines[0];
  // Net en devise de la quantité retenue : part proportionnelle du net de la ligne facturée
  const netForeignMinor = first?.netForeignMinor != null && first.invoicedQty ? Math.round((first.netForeignMinor * line.quantity) / first.invoicedQty) : null;

  // Douane : lignes du dossier de cet article, telles que confirmées (ou figées à la finalisation)
  const confirmed = (snap?.customs ?? f.customsCalc?.confirmed ?? null) as Any | null;
  const dossierLines = (f.lines as unknown as Any[]).filter((l) => String(l.productId) === line.productId);
  const customsLines = confirmed ? (confirmed.lines as Any[]).map((c) => ({ c, d: dossierLines.find((l) => String(l._id) === c.key) })).filter((x) => x.d).map(({ c, d }) => ({
    lineId: c.key, linked: !!line.dossierLineId && c.key === line.dossierLineId, position: c.position, tnHsCode: d!.customs?.tnHsCode ?? null, quantity: d!.quantity, amountForeignMinor: c.amountMinor, baseMinor: c.baseMinor, ddPct: c.ddPct, ddMinor: c.dd, fodecPct: c.fodecPct, fodecMinor: c.fodec,
    tvaBaseMinor: c.baseMinor + c.dd + c.fodec, tvaPct: c.tvaPct, tvaMinor: c.tva, tvaCheckMinor: pctOf(c.baseMinor + c.dd + c.fodec, c.tvaPct), rpdPct: c.rpdPct, rpdMinor: c.rpd, totalMinor: c.total })) : [];
  const taxes = shares.filter((s) => s.duty);
  const engineFees = fees.map((x) => ({ id: x.id, category: x.category, sourceKind: x.sourceKind, fee: feeOf({ _id: x.id, type: x.category, label: x.label, amountBaseMinor: x.amountBaseMinor, allocation: x.method, treatment: x.treatment, manual: x.manual, manualLines: x.manualLines, direct: x.direct } as unknown as Charge) }));
  const taxLine = taxView(items, engineFees)[items.indexOf(line)]!;
  const sumOf = (list: typeof taxes) => list.reduce((a, s) => a + s.amountBaseMinor, 0);

  const sheet = await products.get(companyId, line.productId, { purchase: true, cost: true, customs: true, stock: false }).catch(() => null) as Any | null;
  const own = dossierLines.find((l) => String(l._id) === key) ?? dossierLines[0];
  const same = items.filter((l) => l.productId === line.productId);
  const sq = same.reduce((s, l) => s + l.quantity, 0); const st = same.reduce((s, l) => s + l.totalMinor, 0);
  const cmp = await costing(companyId, line.productId, perms);
  const versions = snaps.map((s) => { const l = (s.lines as unknown as Line[]).find((x) => x.key === key);
    return { version: s.version, kind: s.kind, at: (s as unknown as { createdAt: Date }).createdAt, userName: s.userName ?? '', totalMinor: l?.totalMinor ?? null, unitMinor: l?.unitMinor ?? null, appliedMinor: l?.appliedMinor ?? 0, varianceMinor: l?.varianceMinor ?? 0 }; }).reverse();
  const basis = snap ? 'final' : state.basis;
  const round = (x: number | null | undefined, q: number) => (x == null ? null : Math.round(x * q * 1e6) / 1e6);
  const masse = (v: number | null | undefined) => ({ unit: v ?? null, total: round(v, line.quantity) });

  const recap = unitRecap({ items, index: items.indexOf(line), fees: engineFees, shares, quantity: line.quantity, purchaseMinor: line.purchaseMinor, totalMinor: line.totalMinor, unitMinor: line.unitMinor, customsLines,
    differences: confirmed ? Object.entries(TAX_LABELS).filter(([t]) => confirmed.amounts?.[t] !== confirmed.calculated?.[t]).map(([t, label]) => ({ label, calculatedMinor: n(confirmed.calculated?.[t]), retainedMinor: n(confirmed.amounts?.[t]) })) : [], reason: confirmed?.reason ?? null,
    netForeignMinor, unitPriceMinor: line.originUnitPriceMinor ?? own?.unitPriceMinor ?? null, discountPct: first?.discountPct ?? own?.discountPct ?? null });

  return {
    key, recap, dossier: { id: String(doc._id), number: doc.number, status: f.status, currency: f.currency, exchangeRate: f.exchangeRate, originCountry: (f as Any).originCountry ?? null, supplier: { id: String(f.supplierId), name: f.supplier?.name ?? null } },
    basis, version: snap?.version ?? null, calculatedAt: snap ? (snap as unknown as { createdAt: Date }).createdAt : null,
    /** Valeur courante du tableau lorsqu'elle diffère de la version définitive (frais en attente de régularisation). */
    pendingTotalMinor: snap && current && current.totalMinor !== line.totalMinor ? current.totalMinor : null,
    line: { productId: line.productId, reference: line.reference, designation: line.designation, unit: line.unit, quantity: line.quantity, purchaseMinor: line.purchaseMinor, directMinor: line.directMinor, sharedMinor: line.sharedMinor, dutiesMinor: line.dutiesMinor, totalMinor: line.totalMinor, unitMinor: line.unitMinor,
      /** Écart entre quantité × coût unitaire arrondi et coût total. */
      unitRoundingMinor: line.totalMinor - Math.round(line.unitMinor * line.quantity), serials: line.serials, serialCosts: line.serialCosts.map((s) => ({ serial: s.serial, purchaseMinor: s.purchaseMinor, feesMinor: s.feesMinor, totalMinor: s.totalMinor })) },
    article: {
      sheet: sheet ? { code: sheet.reference, name: sheet.name, description: sheet.description ?? null, category: sheet.familyName ?? null, subCategory: sheet.subName ?? null, unit: sheet.unit?.name ?? sheet.unitName ?? line.unit, kind: sheet.kind, usualSupplier: sheet.mainSupplierName ?? null,
        originCountry: sheet.customs?.originCountry ?? null, supplierHsCode: sheet.customs?.supplierHsCode ?? null, tnHsCode: sheet.customs?.tnHsCode ?? null, lengthMm: sheet.packaging?.lengthMm ?? null, widthMm: sheet.packaging?.widthMm ?? null, heightMm: sheet.packaging?.heightMm ?? null,
        netWeightKg: sheet.packaging?.netWeightKg ?? null, grossWeightKg: sheet.packaging?.grossWeightKg ?? null, volumeM3: sheet.packaging?.volumeM3 ?? null } : null,
      dossier: { originCountry: own?.customs?.originCountry ?? null, supplierHsCode: own?.customs?.supplierHsCode ?? null, tnHsCode: own?.customs?.tnHsCode ?? null, netWeight: masse(line.netWeightKg), grossWeight: masse(line.grossWeightKg), volume: masse(line.volumeM3) },
    },
    purchase: {
      order: order ? { id: String(order._id), number: (order as Any).number ?? null, orderedQty: orderLine?.quantity ?? null } : null,
      receipt: receipt ? { id: String(receipt._id), number: receipt.number, date: receipt.receiptDate, warehouse: warehouse ? `${warehouse.code} — ${warehouse.name}` : null, acceptedQty: rl?.quantity ?? null, receivedQty: rl ? Math.round((rl.quantity + n(rl.rejectedQty) + n(rl.damagedQty)) * 1000) / 1000 : null } : null,
      invoices: invoiceLines, retainedQty: line.quantity, currency: line.originCurrency ?? f.currency, unitPriceMinor: line.originUnitPriceMinor ?? own?.unitPriceMinor ?? null, discountPct: first?.discountPct ?? own?.discountPct ?? null, rate: line.originRate ?? f.exchangeRate, netForeignMinor, purchaseMinor: line.purchaseMinor,
    },
    fees: shares.filter((s) => !s.duty), duties: taxes,
    customs: { confirmed: confirmed ? { at: confirmed.at, userName: confirmed.userName, totalValueMinor: confirmed.totalValueMinor, rpdMinimumMinor: confirmed.rpdMinimumMinor, declarationNumber: confirmed.declarationNumber ?? null, reason: confirmed.reason ?? null,
        differences: Object.keys(TAX_LABELS).filter((t) => confirmed.amounts?.[t] !== confirmed.calculated?.[t]).map((t) => ({ label: TAX_LABELS[t as keyof typeof TAX_LABELS], calculatedMinor: confirmed.calculated?.[t], retainedMinor: confirmed.amounts?.[t] })) } : null,
      lines: customsLines, totals: { ...taxLine, capitalizedMinor: sumOf(taxes.filter((s) => s.treatment === 'capitalized')), recoverableMinor: sumOf(taxes.filter((s) => s.treatment === 'recoverable')), lineMinor: taxes.reduce((a, s) => a + s.shareMinor, 0) } },
    product: { count: same.length, quantity: sq, totalMinor: st, unitMinor: sq ? Math.round(st / sq) : null, lines: same.map((l) => ({ key: l.key, receiptNumber: l.receiptNumber ?? null, quantity: l.quantity, totalMinor: l.totalMinor, unitMinor: l.unitMinor })) },
    cmp: cmp.kind === 'product' ? cmp.cmp : null, versions,
  };
}
