/**
 * Devise de paiement des fournisseurs qui n'en ont pas : renseignée UNIQUEMENT lorsque toutes leurs transactions enregistrées
 * désignent la même devise. Sans transaction, ou avec des devises différentes, rien n'est attribué : le fournisseur est signalé
 * pour être complété à la main dans sa fiche. Un document sans devise est antérieur aux devises et exprimé en devise de base.
 *
 * NON DESTRUCTIVE et rejouable : seul un champ « devise » vide est rempli ; aucun document, montant ni solde n'est modifié.
 */
import type { Types } from 'mongoose';
import { Company } from '../../models/company.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseOrder } from '../../models/logistics.model.js';
import { SupplierPayment } from '../../models/finance.model.js';
import { currencies } from '../purchases/purchase.money.js';

type Id = Types.ObjectId;
export interface SupplierCurrencyReport {
  company: string; withoutCurrency: number;
  assigned: { supplier: string; currency: string; documents: number }[];
  undetermined: { supplier: string; reason: string }[];
}

async function usedBy(companyId: Id, supplierId: Id, base: string) {
  const found = new Map<string, number>();
  for (const m of [PurchaseOrder, PurchaseInvoice, GoodsReceipt, ImportFile, SupplierPayment] as const) {
    const rows = await (m as typeof PurchaseOrder).aggregate<{ _id: string | null; n: number }>([{ $match: { companyId, supplierId } }, { $group: { _id: '$currency', n: { $sum: 1 } } }]);
    for (const r of rows) found.set(r._id || base, (found.get(r._id || base) ?? 0) + r.n);
  }
  return found;
}

export async function migrateSupplierCurrency(opts: { dryRun: boolean }) {
  const companies: SupplierCurrencyReport[] = [];
  for (const company of await Company.find().select('name').lean()) {
    const companyId = company._id as Id; const { base } = await currencies(companyId);
    const list = await Supplier.find({ companyId, $or: [{ currency: null }, { currency: '' }] }).select('code name isForeign').sort({ name: 1 }).lean();
    const report: SupplierCurrencyReport = { company: company.name, withoutCurrency: list.length, assigned: [], undetermined: [] };
    for (const s of list) {
      const label = `${s.code ?? '—'} ${s.name}`; const used = await usedBy(companyId, s._id as Id, base);
      const codes = [...used.keys()].sort();
      if (!codes.length) report.undetermined.push({ supplier: label, reason: 'aucune transaction enregistrée' });
      else if (codes.length > 1) report.undetermined.push({ supplier: label, reason: `transactions en plusieurs devises : ${codes.map((c) => `${c} (${used.get(c)})`).join(', ')}` });
      else if (s.isForeign && codes[0] === base) report.undetermined.push({ supplier: label, reason: `fournisseur étranger dont les transactions sont en devise de base (${base}) : à confirmer` });
      else {
        report.assigned.push({ supplier: label, currency: codes[0]!, documents: used.get(codes[0]!)! });
        if (!opts.dryRun) await Supplier.updateOne({ _id: s._id, companyId, $or: [{ currency: null }, { currency: '' }] }, { $set: { currency: codes[0] } });
      }
    }
    companies.push(report);
  }
  return { dryRun: opts.dryRun, companies };
}
