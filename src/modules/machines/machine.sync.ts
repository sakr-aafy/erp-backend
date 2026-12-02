/**
 * Fiche individuelle d'une machine = son numéro de série (référentiel existant). L'origine et le coût individuel sont déduits
 * de la réception, des factures rapprochées et du coût de revient finalisé du dossier. Chaque changement de coût est historisé ;
 * le coût d'une machine est distinct du coût moyen (CMP) de l'article.
 */
import type { ClientSession, Types } from 'mongoose';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseLink } from '../../models/logistics.model.js';
import { ProductSerial } from '../../models/product.model.js';
import { ImportFinalization } from '../../models/costing.model.js';
import { split } from '../imports/landed.calc.js';

type Id = Types.ObjectId;
const EPS = 1e-9;
export type CostOrigin = 'receipt' | 'invoice' | 'import_final' | 'import_adjustment' | 'migration';
export interface SyncContext { reason: CostOrigin; userId?: Id | undefined; source?: { type: string; id: Id; number?: string | undefined } | undefined; claim?: boolean;
  /** Migration : se limite aux numéros `article|série` dont l'origine est certaine. */
  only?: ReadonlySet<string> }

/** Met à jour l'origine et le coût des numéros de série des réceptions indiquées. Idempotent. */
export async function syncMachines(companyId: Id, receiptIds: (Id | string)[], session: ClientSession | null, ctx: SyncContext) {
  if (!receiptIds.length) return 0;
  const receipts = await GoodsReceipt.find({ companyId, _id: { $in: receiptIds }, status: 'validated', 'lines.serials.0': { $exists: true } }).session(session).lean();
  let changed = 0;
  for (const r of receipts) {
    const dossierId = r.importDossierId ?? r.importFileId;
    const [links, dossier, finalization] = await Promise.all([
      PurchaseLink.find({ companyId, kind: 'invoice_receipt', status: 'active', receiptId: r._id }).sort({ createdAt: 1 }).session(session).lean(),
      dossierId ? ImportFile.findOne({ _id: dossierId, companyId }).select('number flow').session(session).lean() : null,
      r.importDossierId ? ImportFinalization.findOne({ companyId, importFileId: r.importDossierId }).sort({ version: -1 }).session(session).lean() : null,
    ]);
    const invoices = new Map((await PurchaseInvoice.find({ companyId, _id: { $in: links.map((l) => l.invoiceId!) } }).session(session).lean()).map((i) => [String(i._id), i]));
    for (const l of r.lines) {
      const serials = [...(l.serials ?? [])]; if (!serials.length || !(l.quantity > 0)) continue;
      const lineId = String((l as unknown as { _id: Id })._id); const mine = links.filter((x) => String(x.receiptLineId) === lineId);
      const value = (l.valueMinor ?? 0) + mine.reduce((s, x) => s + (x.valuation?.finalMinor ?? 0) - (x.valuation?.provisionalMinor ?? 0), 0);
      const equal = serials.map(() => 1);
      // Ancienne intégration d'importation : la valeur d'entrée est déjà le coût rendu (achat + frais)
      const legacy = !!r.importFileId; const purchaseTotal = legacy ? Math.min(value, Math.round((l.unitCostMinor ?? 0) * l.quantity)) : value;
      const purchase = split(purchaseTotal, equal); const legacyFees = split(value - purchaseTotal, equal);
      const finals = (finalization?.lines as { key: string; serialCosts?: { serial: string; feesMinor: number }[] }[] | undefined)?.find((x) => x.key === lineId)?.serialCosts ?? [];
      const invoiced = (l.invoicedQty ?? 0) >= l.quantity - EPS;
      const link = mine[0]; const inv = link ? invoices.get(String(link.invoiceId)) : undefined;
      const il = inv?.lines.find((x) => String((x as unknown as { _id: Id })._id) === String(link!.invoiceLineId));
      const status = legacy ? 'final' : r.importDossierId ? (finalization && invoiced ? 'final' : 'provisional') : invoiced || l.valuation?.basis === 'invoice' || r.flow !== 2 ? 'final' : 'provisional';
      for (let k = 0; k < serials.length; k++) {
        if (ctx.only && !ctx.only.has(`${String(l.productId)}|${serials[k]}`)) continue;
        const row = await ProductSerial.findOne({ companyId, productId: l.productId, serialNumber: serials[k] }).session(session);
        if (!row || (!ctx.claim && row.receiptLineId && String(row.receiptLineId) !== lineId)) continue;
        const feesMinor = legacy ? legacyFees[k]! : finals.find((x) => x.serial === serials[k])?.feesMinor ?? 0;
        const cost = { purchaseMinor: purchase[k]!, feesMinor, totalMinor: purchase[k]! + feesMinor, status };
        const same = String(row.receiptLineId ?? '') === lineId && row.cost?.totalMinor === cost.totalMinor && row.cost?.status === cost.status && row.cost?.feesMinor === cost.feesMinor;
        row.set({ supplierId: r.supplierId, receiptId: r._id, receiptLineId: lineId, importDossierId: dossier ? dossier._id : undefined, receivedAt: r.receiptDate,
          invoiceId: inv?._id, invoiceLineId: link?.invoiceLineId, purchaseDate: inv?.invoiceDate,
          origin: { currency: inv?.currency ?? l.valuation?.currency ?? r.currency, unitPriceMinor: il?.unitPriceMinor ?? l.valuation?.unitPriceMinor ?? undefined, rate: inv?.exchangeRate ?? l.valuation?.rate ?? undefined }, cost });
        if (!same) { row.costHistory.push({ at: new Date(), reason: ctx.reason, ...cost, source: ctx.source ?? { type: 'goodsReceipt', id: r._id, number: r.number }, userId: ctx.userId } as never); changed++; }
        await row.save({ session });
      }
    }
  }
  return changed;
}
