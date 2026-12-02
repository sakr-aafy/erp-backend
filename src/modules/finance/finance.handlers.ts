import type { Types } from 'mongoose';
import { Invoice, Payment } from '../../models/sales.model.js';
import { PurchaseInvoice } from '../../models/logistics.model.js';
import { Expense, SupplierPayment, TreasuryAccount, TreasuryAdjustment, TreasuryMovement, TreasuryTransfer, JournalEntry } from '../../models/finance.model.js';
import { linesOf, splitOf, type ReceiptLike } from '../payments/receipt.lines.js';
import { onDomainEvent, type EventContext } from '../../services/domain-events.js';
import { recordMovement, reverseBySource } from '../../services/treasury.service.js';
import { postEntry, swapSides, type EntryLineInput } from '../../services/accounting.service.js';
import { startOfDay } from '../../services/fiscal.service.js';

type Id = Types.ObjectId;
type Totals = { totalHtMinor?: number | null; totalTtcMinor?: number | null; totalVatMinor?: number | null; stampMinor?: number | null; withholdingMinor?: number | null; totalPayableMinor?: number | null; vatGroups?: { vatCode?: string | null; vatMinor?: number | null }[] };
const n = (v: number | null | undefined) => v ?? 0;

/** Lignes d'écriture d'une facture de vente (sens « facture » ; l'avoir applique `swapSides`). */
export function salesEntryLines(t: Totals, customerId: Id): EntryLineInput[] {
  const lines: EntryLineInput[] = [
    { role: 'customer', label: 'Client', debitMinor: n(t.totalPayableMinor), thirdPartyId: customerId },
    { role: 'withholding', label: 'Retenue à la source', debitMinor: n(t.withholdingMinor) },
    { role: 'sales', label: 'Ventes HT', creditMinor: n(t.totalHtMinor) },
    { role: 'stamp', label: 'Timbre fiscal', creditMinor: n(t.stampMinor) },
  ];
  const groups = t.vatGroups ?? [];
  for (const g of groups) lines.push({ role: 'vat_collected', label: `TVA collectée ${g.vatCode ?? ''}`.trim(), creditMinor: n(g.vatMinor) });
  return lines;
}
/** Totaux d'une facture d'achat en devise de base (valeur comptable au taux de la facture). */
export function baseTotalsOf(inv: { totals: unknown; base?: { totalTtcMinor?: number | null | undefined; totalVatMinor?: number | null | undefined } | null | undefined; currency?: string | null | undefined; exchangeRate?: number | null | undefined }): Totals {
  const t = inv.totals as Totals; if (!inv.base?.totalTtcMinor && inv.base?.totalTtcMinor !== 0) return t;
  const total = n(inv.base.totalVatMinor); const groups = t.vatGroups ?? []; const vat = n(t.totalVatMinor);
  // TVA de base répartie par taux, le reliquat d'arrondi sur le dernier groupe
  let left = total; const vatGroups = groups.map((g, i) => { const v = i === groups.length - 1 ? left : vat ? Math.round((n(g.vatMinor) / vat) * total) : 0; left -= v; return { vatCode: g.vatCode, vatMinor: v }; });
  return { totalTtcMinor: inv.base.totalTtcMinor, totalVatMinor: total, vatGroups };
}
export function purchaseEntryLines(t: Totals, supplierId: Id): EntryLineInput[] {
  const vat = (t.vatGroups ?? []).reduce((s, g) => s + n(g.vatMinor), 0); const ttc = n(t.totalTtcMinor);
  const lines: EntryLineInput[] = [{ role: 'purchases', label: 'Achats HT', debitMinor: ttc - vat }, { role: 'supplier', label: 'Fournisseur', creditMinor: ttc, thirdPartyId: supplierId }];
  for (const g of t.vatGroups ?? []) lines.push({ role: 'vat_deductible', label: `TVA déductible ${g.vatCode ?? ''}`.trim(), debitMinor: n(g.vatMinor) });
  return lines;
}

type Paid = { amountMinor: number; unallocatedBaseMinor?: number | null | undefined; allocations: { amountMinor: number; baseAtInvoiceMinor?: number | null | undefined; basePaidMinor?: number | null | undefined; fxMinor?: number | null | undefined; status?: string | null | undefined }[]; cheque?: { number?: string | null | undefined; cashedAmountMinor?: number | null | undefined } | null | undefined };
/**
 * Contrepartie d'un règlement (hors trésorerie) : dette éteinte, avance et change réalisé. Règlement antérieur : tout en dette.
 * `asRecorded` : telle que saisie (les affectations annulées depuis ont été reclassées en avance par leur propre écriture) ;
 * sinon, état actuel (écriture d'annulation ou de rejet).
 */
export function settlementLines(p: Paid, supplierId: Id, asRecorded = true): EntryLineInput[] {
  const kept = asRecorded ? p.allocations : p.allocations.filter((a) => a.status !== 'cancelled');
  const moved = asRecorded ? p.allocations.filter((a) => a.status === 'cancelled').reduce((s, a) => s + (a.basePaidMinor ?? a.amountMinor), 0) : 0;
  const debt = kept.reduce((s, a) => s + (a.baseAtInvoiceMinor ?? a.amountMinor), 0); const fx = kept.reduce((s, a) => s + (a.fxMinor ?? 0), 0);
  return [{ role: 'supplier', label: 'Fournisseur', debitMinor: debt, thirdPartyId: supplierId }, { role: 'supplier_advance', label: 'Avance au fournisseur', debitMinor: (p.unallocatedBaseMinor ?? 0) - moved, thirdPartyId: supplierId },
    { role: 'fx_loss', label: 'Perte de change', debitMinor: Math.max(0, fx) }, { role: 'fx_gain', label: 'Gain de change', creditMinor: Math.max(0, -fx) }];
}
/** Encaissement d'un chèque : solde « chèques à payer » ; l'écart de taux entre remise et débit est un change réalisé. */
export function chequeCashingLines(p: Paid): EntryLineInput[] {
  const fx = (p.cheque?.cashedAmountMinor ?? p.amountMinor) - p.amountMinor;
  return [{ role: 'cheques_payable', label: `Chèque ${p.cheque?.number ?? ''}`.trim(), debitMinor: p.amountMinor }, { role: 'fx_loss', label: 'Perte de change', debitMinor: Math.max(0, fx) }, { role: 'fx_gain', label: 'Gain de change', creditMinor: Math.max(0, -fx) }];
}

/** Contrepartie d'un encaissement : part affectée au compte client, reste en avances reçues (cf. `splitOf`). */
export function receiptLines(p: ReceiptLike, customerId: Id, at: 'recorded' | 'reversed'): EntryLineInput[] {
  const s = splitOf(p, at);
  return [{ role: 'customer', label: 'Client', creditMinor: s.customerMinor, thirdPartyId: customerId }, { role: 'customer_advance', label: 'Avance reçue du client', creditMinor: s.advanceMinor, thirdPartyId: customerId }];
}

async function saleEntry(ctx: EventContext, credit: boolean) {
  const inv = await Invoice.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!inv) return;
  const base = salesEntryLines(inv.totals as Totals, inv.customerId);
  const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'sales', date: inv.issueDate, label: `${credit ? 'Avoir' : 'Facture'} ${inv.number} — ${inv.customerSnapshot?.name ?? ''}`.trim(), eventKey: `${credit ? 'creditNote' : 'invoice'}.validated:${inv._id}`,
    source: { type: credit ? 'creditNote' : 'invoice', id: inv._id, number: inv.number ?? undefined }, lines: credit ? swapSides(base) : base, reversal: credit });
  return { movements: r.entry && !r.duplicate ? 1 : 0 };
}

export function registerFinanceHandlers() {
  // ---------- Comptabilité : écritures automatiques (journal des ventes / achats) ----------
  onDomainEvent('invoice.validated', (ctx) => saleEntry(ctx, false), 'accounting');
  onDomainEvent('creditNote.validated', (ctx) => saleEntry(ctx, true), 'accounting');
  onDomainEvent('purchaseInvoice.validated', async (ctx) => {
    const inv = await PurchaseInvoice.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!inv) return;
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'purchases', date: inv.invoiceDate, label: `Facture d’achat ${inv.number} — ${inv.supplier?.name ?? ''}`.trim(), eventKey: `purchaseInvoice.validated:${inv._id}`,
      source: { type: 'purchaseInvoice', id: inv._id, number: inv.number ?? undefined }, lines: purchaseEntryLines(baseTotalsOf(inv), inv.supplierId) });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  }, 'accounting');

  // Encaissement sans mouvement immédiat : chèque reçu (« chèques à encaisser ») ou encaissement sans compte (caisse « non rattachée »)
  const receiptEntry = async (ctx: EventContext, reversal: boolean) => {
    const p = await Payment.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!p) return;
    const cheque = p.cheque?.number; if (!cheque && p.treasuryAccountId) return;
    const kind = cheque ? 'cheque' : 'entry'; const recordedKey = `payment.recorded:${p._id}:${kind}`;
    const orig = reversal ? await JournalEntry.findOne({ companyId: ctx.companyId, eventKey: recordedKey }).session(ctx.session).lean() : null;
    if (reversal && !orig) return;
    const label = p.number ?? (await Invoice.findById(p.invoiceId).session(ctx.session).select('number').lean())?.number ?? '';
    const base: EntryLineInput[] = [cheque ? { role: 'cheques_receivable', label: `Chèque ${cheque}`, debitMinor: p.amountMinor } : { role: 'cash', label: 'Encaissement', debitMinor: p.amountMinor }, ...receiptLines(p as never, p.customerId, reversal ? 'reversed' : 'recorded')];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: cheque ? 'bank' : 'cash', date: reversal ? new Date() : p.paidAt,
      label: orig ? `Annulation — ${orig.label}` : cheque ? `Réception du chèque ${cheque} — ${label}`.trim() : `Encaissement ${label} (sans compte de trésorerie)`,
      eventKey: reversal ? `payment.cancelled:${p._id}:${kind}` : recordedKey, source: { type: 'payment', id: p._id, number: label || undefined }, lines: reversal ? swapSides(base) : base, reversal });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  };
  onDomainEvent('payment.recorded', (ctx) => receiptEntry(ctx, false), 'accounting');
  onDomainEvent('payment.cancelled', (ctx) => receiptEntry(ctx, true), 'accounting');

  // Affectation ultérieure d'un encaissement : l'avance reçue solde la créance ; aucun mouvement de trésorerie
  const receiptAllocationEntry = async (ctx: EventContext, reversal: boolean) => {
    const p = await Payment.findOne({ _id: (ctx.payload as { paymentId: string }).paymentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!p) return;
    const a = linesOf(p as never).find((x) => String(x._id) === String(ctx.documentId)); if (!a) return;
    const lines: EntryLineInput[] = [{ role: 'customer_advance', label: `Avance ${p.number ?? ''}`.trim(), debitMinor: a.amountMinor, thirdPartyId: p.customerId }, { role: 'customer', label: `Facture ${a.number ?? ''}`.trim(), creditMinor: a.amountMinor, thirdPartyId: p.customerId }];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'sales', date: reversal ? new Date() : a.date ?? new Date(), label: `${reversal ? 'Annulation d’affectation' : 'Affectation'} de l’encaissement ${p.number ?? ''} — ${a.number ?? ''}`.trim(),
      eventKey: `customerAllocation.${reversal ? 'cancelled' : 'applied'}:${ctx.documentId}`, source: { type: 'payment', id: p._id, number: p.number ?? undefined }, lines: reversal ? swapSides(lines) : lines, reversal });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  };
  onDomainEvent('customerAllocation.applied', (ctx) => receiptAllocationEntry(ctx, false), 'accounting');
  onDomainEvent('customerAllocation.cancelled', (ctx) => receiptAllocationEntry(ctx, true), 'accounting');

  // Affectation d'un règlement fournisseur annulée : la dette renaît, le montant payé devient une avance, le change est repris
  onDomainEvent('supplierAllocation.cancelled', async (ctx) => {
    const { paymentId, purchaseInvoiceId } = ctx.payload as { paymentId: string; purchaseInvoiceId: string };
    const p = await SupplierPayment.findOne({ _id: paymentId, companyId: ctx.companyId }).session(ctx.session).lean();
    const a = p?.allocations.find((x) => String(x.purchaseInvoiceId) === purchaseInvoiceId); if (!p || !a) return;
    const fx = a.fxMinor ?? 0;
    const lines: EntryLineInput[] = [{ role: 'supplier_advance', label: `Avance ${p.number}`, debitMinor: a.basePaidMinor ?? a.amountMinor, thirdPartyId: p.supplierId }, { role: 'fx_gain', label: 'Gain de change', debitMinor: Math.max(0, -fx) },
      { role: 'supplier', label: `Facture ${a.number ?? ''}`.trim(), creditMinor: a.baseAtInvoiceMinor ?? a.amountMinor, thirdPartyId: p.supplierId }, { role: 'fx_loss', label: 'Perte de change', creditMinor: Math.max(0, fx) }];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'purchases', date: new Date(), label: `Annulation d’affectation du règlement ${p.number} — ${a.number ?? ''}`.trim(),
      eventKey: `supplierAllocation.cancelled:${p._id}:${purchaseInvoiceId}`, source: { type: 'supplierPayment', id: p._id, number: p.number }, lines, reversal: true });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  }, 'accounting');

  // Mouvement de trésorerie → écriture du journal de caisse / banque
  onDomainEvent('treasuryMovement.recorded', async (ctx) => {
    const m = await TreasuryMovement.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!m) return;
    const acc = await TreasuryAccount.findById(m.accountId).session(ctx.session).lean(); if (!acc) return;
    const treasuryRole = acc.type === 'cash' ? 'cash' : 'bank'; const amt = m.amountMinor; const inflow = m.direction === 'in';
    let counter: EntryLineInput;
    const orig = m.reversalOf ? await TreasuryMovement.findById(m.reversalOf).session(ctx.session).lean() : null;
    const kind = orig?.kind ?? m.kind; const exp = kind === 'expense' ? await Expense.findById(m.source?.id).session(ctx.session).select('categoryAccountCode categoryName').lean() : null;
    const treasuryLine: EntryLineInput = { role: treasuryRole, label: acc.name, accountCode: acc.accountCode ?? undefined, treasuryAccountId: acc._id, creditMinor: amt };
    // Règlement fournisseur : dette au taux de la facture, avance, change réalisé et frais bancaires ventilés
    const payment = kind === 'supplier_payment' ? await SupplierPayment.findOne({ _id: m.source?.id, companyId: ctx.companyId }).session(ctx.session).lean() : null;
    if (payment) {
      const base: EntryLineInput[] = [...(payment.cheque?.number ? chequeCashingLines(payment) : settlementLines(payment, payment.supplierId, !m.reversalOf)), { role: 'bank_fees', label: 'Frais bancaires', debitMinor: payment.bankFeesMinor ?? 0 }, treasuryLine];
      const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: acc.type === 'cash' ? 'cash' : 'bank', date: m.date, label: m.label, eventKey: `treasuryMovement.recorded:${m._id}`,
        source: { type: m.source?.type ?? 'treasury', id: (m.source?.id ?? m._id) as Id, number: m.source?.number ?? undefined }, lines: inflow ? swapSides(base) : base, reversal: !!m.reversalOf });
      return { movements: r.entry && !r.duplicate ? 1 : 0 };
    }
    const receipt = kind === 'customer_receipt' ? await Payment.findOne({ _id: m.source?.id, companyId: ctx.companyId }).session(ctx.session).lean() : null;
    if (receipt) {
      // Chèque : l'encaissement solde « chèques à encaisser » ; sinon compte client et avances reçues
      const credits: EntryLineInput[] = receipt.cheque?.number ? [{ role: 'cheques_receivable', label: `Chèque ${receipt.cheque.number}`, creditMinor: amt }] : receiptLines(receipt as never, receipt.customerId, m.reversalOf ? 'reversed' : 'recorded');
      const base: EntryLineInput[] = [{ role: treasuryRole, label: acc.name, accountCode: acc.accountCode ?? undefined, treasuryAccountId: acc._id, debitMinor: amt }, ...credits];
      const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: acc.type === 'cash' ? 'cash' : 'bank', date: m.date, label: m.label, eventKey: `treasuryMovement.recorded:${m._id}`,
        source: { type: m.source?.type ?? 'payment', id: (m.source?.id ?? m._id) as Id, number: m.source?.number ?? undefined }, lines: m.reversalOf ? swapSides(base) : base, reversal: !!m.reversalOf });
      return { movements: r.entry && !r.duplicate ? 1 : 0 };
    }
    if (kind === 'customer_receipt') counter = { role: 'customer', label: 'Client', thirdPartyId: m.thirdParty?.id ?? undefined };
    else if (kind === 'supplier_payment') counter = { role: 'supplier', label: 'Fournisseur', thirdPartyId: m.thirdParty?.id ?? undefined };
    else if (kind === 'expense') counter = { role: 'expense', label: exp?.categoryName ?? 'Dépense', accountCode: exp?.categoryAccountCode ?? undefined };
    else if (kind === 'adjustment') counter = { role: 'treasury_difference', label: 'Écart de trésorerie' };
    else counter = { role: 'internal_transfer', label: 'Virement interne' };
    const lines: EntryLineInput[] = [
      { role: treasuryRole, label: acc.name, accountCode: acc.accountCode ?? undefined, treasuryAccountId: acc._id, ...(inflow ? { debitMinor: amt } : { creditMinor: amt }) },
      { ...counter, ...(inflow ? { creditMinor: amt } : { debitMinor: amt }) },
    ];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: acc.type === 'cash' ? 'cash' : 'bank', date: m.date, label: m.label, eventKey: `treasuryMovement.recorded:${m._id}`,
      source: { type: m.source?.type ?? 'treasury', id: (m.source?.id ?? m._id) as Id, number: m.source?.number ?? undefined }, lines, reversal: !!m.reversalOf });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  }, 'accounting');

  // ---------- Trésorerie : mouvements issus des événements métier ----------
  // Encaissement client : entrée de trésorerie immédiate, sauf chèque (crédité à son encaissement)
  const inflow = async (ctx: EventContext, kind: 'payment.recorded' | 'customerCheque.cashed') => {
    const p = await Payment.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!p?.treasuryAccountId) return;
    const cheque = p.cheque?.number; if (kind === 'payment.recorded' && cheque) return;
    const invoices = await Invoice.find({ _id: { $in: linesOf(p as never).map((l) => l.invoiceId) }, companyId: ctx.companyId }).session(ctx.session).select('number customerSnapshot').lean();
    const name = p.customer?.name ?? invoices[0]?.customerSnapshot?.name ?? undefined; const numbers = invoices.map((i) => i.number).join(', ');
    const r = await recordMovement({ companyId: ctx.companyId, session: ctx.session, userId: ctx.userId, accountId: p.treasuryAccountId, direction: 'in', amountMinor: p.amountMinor, date: cheque ? p.cheque!.cashedAt! : p.paidAt, kind: 'customer_receipt',
      label: `${cheque ? `Encaissement du chèque ${cheque} — ` : 'Encaissement '}${p.number ?? ''}${numbers ? ` facture ${numbers}` : ''} — ${name ?? ''}`.replace(/ +/g, ' ').trim(), eventKey: `${kind}:${p._id}`,
      source: { type: 'payment', id: p._id, number: p.number ?? (numbers || undefined) }, thirdParty: { type: 'customer', id: p.customerId, name }, method: p.method, reference: p.reference ?? undefined });
    return { movements: r.duplicate ? 0 : 1 };
  };
  onDomainEvent('payment.recorded', (ctx) => inflow(ctx, 'payment.recorded'), 'treasury');
  onDomainEvent('customerCheque.cashed', (ctx) => inflow(ctx, 'customerCheque.cashed'), 'treasury');
  onDomainEvent('payment.cancelled', async (ctx) => {
    let r = null;
    for (const original of ['payment.recorded', 'customerCheque.cashed']) r = r ?? await reverseBySource(ctx.companyId, ctx.session, ctx.userId, `${original}:${ctx.documentId}`, `payment.cancelled:${ctx.documentId}`, 'Annulation ou rejet d’un encaissement');
    return { movements: r && !r.duplicate ? 1 : 0 };
  }, 'treasury');

  // Règlement fournisseur : sortie de trésorerie immédiate, sauf chèque (débité à l'encaissement)
  const outflow = async (ctx: EventContext, kind: 'supplierPayment.recorded' | 'supplierCheque.cashed') => {
    const p = await SupplierPayment.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!p) return;
    if (kind === 'supplierPayment.recorded' && p.cheque?.number) return;
    const amount = (p.cheque?.number ? p.cheque.cashedAmountMinor ?? p.amountMinor : p.amountMinor) + (p.bankFeesMinor ?? 0);
    const r = await recordMovement({ companyId: ctx.companyId, session: ctx.session, userId: ctx.userId, accountId: p.treasuryAccountId, direction: 'out', amountMinor: amount, date: p.cheque?.number ? p.cheque.cashedAt! : p.paidAt, kind: 'supplier_payment',
      label: `${p.cheque?.number ? `Encaissement du chèque ${p.cheque.number} — ` : 'Règlement '}${p.number} — ${p.supplier?.name ?? ''}`.trim(), eventKey: `${kind}:${p._id}`, source: { type: 'supplierPayment', id: p._id, number: p.number }, thirdParty: { type: 'supplier', id: p.supplierId, name: p.supplier?.name ?? undefined }, method: p.method, reference: p.reference ?? undefined });
    return { movements: r.duplicate ? 0 : 1 };
  };
  onDomainEvent('supplierPayment.recorded', (ctx) => outflow(ctx, 'supplierPayment.recorded'), 'treasury');
  onDomainEvent('supplierCheque.cashed', (ctx) => outflow(ctx, 'supplierCheque.cashed'), 'treasury');
  onDomainEvent('supplierPayment.cancelled', async (ctx) => {
    let r = null;
    for (const original of ['supplierPayment.recorded', 'supplierCheque.cashed']) r = r ?? await reverseBySource(ctx.companyId, ctx.session, ctx.userId, `${original}:${ctx.documentId}`, `supplierPayment.cancelled:${ctx.documentId}`, 'Annulation ou rejet d’un règlement fournisseur');
    return { movements: r && !r.duplicate ? 1 : 0 };
  }, 'treasury');

  // Chèque : à la remise, la dette devient « chèques à payer » (aucun débit bancaire) ; rejet ou annulation l'extournent
  const chequeEntry = async (ctx: EventContext, reversal: boolean) => {
    const p = await SupplierPayment.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!p?.cheque?.number) return;
    const lines: EntryLineInput[] = [...settlementLines(p, p.supplierId, !reversal), { role: 'cheques_payable', label: `Chèque ${p.cheque.number}`, creditMinor: p.amountMinor }];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'bank', date: reversal ? new Date() : p.cheque.issueDate ?? p.paidAt, label: `${reversal ? 'Extourne du chèque' : 'Remise du chèque'} ${p.cheque.number} — ${p.number} — ${p.supplier?.name ?? ''}`.trim(),
      eventKey: `supplierPayment.${reversal ? 'cancelled' : 'recorded'}:${p._id}:cheque`, source: { type: 'supplierPayment', id: p._id, number: p.number }, lines: reversal ? swapSides(lines) : lines, reversal });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  };
  onDomainEvent('supplierPayment.recorded', (ctx) => chequeEntry(ctx, false), 'accounting');
  onDomainEvent('supplierPayment.cancelled', (ctx) => chequeEntry(ctx, true), 'accounting');

  // Avance imputée : la dette (taux de la facture) est compensée par l'avance (taux du paiement) ; l'écart est un change réalisé
  const advanceEntry = async (ctx: EventContext, reversal: boolean) => {
    const p = await SupplierPayment.findOne({ _id: (ctx.payload as { paymentId: string }).paymentId, companyId: ctx.companyId }).session(ctx.session).lean();
    const a = p?.applications.find((x) => String((x as unknown as { _id: Id })._id) === String(ctx.documentId)); if (!p || !a) return;
    const fx = a.fxMinor ?? 0;
    const lines: EntryLineInput[] = [{ role: 'supplier', label: `Facture ${a.number ?? ''}`.trim(), debitMinor: a.baseAtInvoiceMinor ?? 0, thirdPartyId: p.supplierId }, { role: 'fx_loss', label: 'Perte de change', debitMinor: Math.max(0, fx) },
      { role: 'supplier_advance', label: `Avance ${p.number}`, creditMinor: a.baseAtAdvanceMinor ?? 0, thirdPartyId: p.supplierId }, { role: 'fx_gain', label: 'Gain de change', creditMinor: Math.max(0, -fx) }];
    const r = await postEntry({ companyId: ctx.companyId, session: ctx.session, journal: 'purchases', date: reversal ? new Date() : a.date ?? new Date(), label: `${reversal ? 'Annulation d’imputation' : 'Imputation'} de l’avance ${p.number} — ${a.number ?? ''}`.trim(),
      eventKey: `supplierAdvance.${reversal ? 'cancelled' : 'applied'}:${ctx.documentId}`, source: { type: 'supplierPayment', id: p._id, number: p.number }, lines: reversal ? swapSides(lines) : lines, reversal });
    return { movements: r.entry && !r.duplicate ? 1 : 0 };
  };
  onDomainEvent('supplierAdvance.applied', (ctx) => advanceEntry(ctx, false), 'accounting');
  onDomainEvent('supplierAdvance.cancelled', (ctx) => advanceEntry(ctx, true), 'accounting');

  onDomainEvent('expense.validated', async (ctx) => {
    const e = await Expense.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!e?.treasuryAccountId) return;
    const r = await recordMovement({ companyId: ctx.companyId, session: ctx.session, userId: ctx.userId, accountId: e.treasuryAccountId, direction: 'out', amountMinor: e.amountMinor, date: e.date, kind: 'expense',
      label: `Dépense ${e.number} — ${e.beneficiary ?? e.categoryName ?? ''}`, eventKey: `expense.validated:${e._id}`, source: { type: 'expense', id: e._id, number: e.number }, method: e.method, reference: e.reference ?? undefined });
    return { movements: r.duplicate ? 0 : 1 };
  }, 'treasury');
  onDomainEvent('expense.cancelled', async (ctx) => {
    const r = await reverseBySource(ctx.companyId, ctx.session, ctx.userId, `expense.validated:${ctx.documentId}`, `expense.cancelled:${ctx.documentId}`, 'Annulation d’une dépense');
    return { movements: r && !r.duplicate ? 1 : 0 };
  }, 'treasury');

  onDomainEvent('treasuryAdjustment.recorded', async (ctx) => {
    const a = await TreasuryAdjustment.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!a) return;
    const r = await recordMovement({ companyId: ctx.companyId, session: ctx.session, userId: ctx.userId, accountId: a.accountId, direction: a.direction, amountMinor: a.amountMinor, date: a.date, kind: 'adjustment',
      label: `Ajustement ${a.number} — ${a.reason}`, eventKey: `treasuryAdjustment.recorded:${a._id}`, source: { type: 'treasuryAdjustment', id: a._id, number: a.number }, reference: a.reference ?? undefined });
    return { movements: r.duplicate ? 0 : 1 };
  }, 'treasury');
  onDomainEvent('treasuryAdjustment.cancelled', async (ctx) => {
    const r = await reverseBySource(ctx.companyId, ctx.session, ctx.userId, `treasuryAdjustment.recorded:${ctx.documentId}`, `treasuryAdjustment.cancelled:${ctx.documentId}`, 'Annulation d’un ajustement');
    return { movements: r && !r.duplicate ? 1 : 0 };
  }, 'treasury');

  onDomainEvent('treasuryTransfer.recorded', async (ctx) => {
    const t = await TreasuryTransfer.findOne({ _id: ctx.documentId, companyId: ctx.companyId }).session(ctx.session).lean(); if (!t) return;
    const base = { companyId: ctx.companyId, session: ctx.session, userId: ctx.userId, amountMinor: t.amountMinor, date: t.date, kind: 'transfer' as const, source: { type: 'treasuryTransfer', id: t._id, number: t.number } };
    const a = await recordMovement({ ...base, accountId: t.fromAccountId, direction: 'out', method: t.method ?? undefined, reference: t.reference ?? undefined, label: `Virement ${t.number} (sortie)${t.note ? ` — ${t.note}` : ''}`, eventKey: `treasuryTransfer.recorded:${t._id}:out` });
    const b = await recordMovement({ ...base, accountId: t.toAccountId, direction: 'in', method: t.method ?? undefined, reference: t.reference ?? undefined, label: `Virement ${t.number} (entrée)${t.note ? ` — ${t.note}` : ''}`, eventKey: `treasuryTransfer.recorded:${t._id}:in` });
    return { movements: (a.duplicate ? 0 : 1) + (b.duplicate ? 0 : 1) };
  }, 'treasury');
  onDomainEvent('treasuryTransfer.cancelled', async (ctx) => {
    let k = 0;
    for (const side of ['out', 'in']) { const r = await reverseBySource(ctx.companyId, ctx.session, ctx.userId, `treasuryTransfer.recorded:${ctx.documentId}:${side}`, `treasuryTransfer.cancelled:${ctx.documentId}:${side}`, 'Annulation d’un virement interne'); if (r && !r.duplicate) k++; }
    return { movements: k };
  }, 'treasury');
}
export { startOfDay };
