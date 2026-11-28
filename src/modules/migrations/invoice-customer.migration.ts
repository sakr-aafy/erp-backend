/**
 * Rétablit la donnée client des factures corrigées avant la séparation « donnée / impression » : l'ancienne copie vient de la
 * première entrée de l'historique, les coordonnées corrigées restent celles du PDF. Montants intacts ; sans effet au second passage.
 */
import { Invoice } from '../../models/sales.model.js';
import { restoreUpdate } from '../invoices/customer-correction.js';

export async function repairInvoiceCustomers({ dryRun }: { dryRun: boolean }) {
  const found = await Invoice.find({ 'customerCorrections.0': { $exists: true }, printedCustomer: null }).sort({ number: 1 }).lean();
  const invoices: { number: string; printed: string; restored: string }[] = [];
  for (const inv of found) {
    const r = restoreUpdate(inv); if (!r) continue;
    if (!dryRun) await Invoice.updateOne({ _id: inv._id, updatedAt: inv.updatedAt }, { $set: r.$set, ...(Object.keys(r.$unset).length && { $unset: r.$unset }) });
    invoices.push({ number: inv.number ?? String(inv._id), printed: r.current.name, restored: r.original.name });
  }
  return { dryRun, invoices };
}
