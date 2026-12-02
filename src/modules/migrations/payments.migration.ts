/**
 * Migration Paiement : numérote les encaissements antérieurs (ENC-), fige le nom du client et rend explicite leur affectation
 * à la facture d'origine.
 *
 * NON DESTRUCTIVE et rejouable : identifiants, montants, dates, références, comptes, mouvements, écritures, soldes et journaux
 * d'audit restent inchangés ; les champs d'origine (`invoiceId`, `allocations`) sont conservés. Un encaissement dont la facture
 * ou le client est introuvable n'est pas touché : il est signalé, aucune affectation n'est inventée. L'application fonctionne
 * aussi sans cette migration.
 */
import type { Types } from 'mongoose';
import { Company } from '../../models/company.model.js';
import { Customer } from '../../models/customer.model.js';
import { Invoice, Payment } from '../../models/sales.model.js';
import { Expense, JournalEntry, SupplierPayment, TreasuryAccount, TreasuryMovement, TreasuryTransfer } from '../../models/finance.model.js';
import { ensureCounter, nextDocumentNumber } from '../../services/numbering.service.js';
import { withTransaction } from '../../utils/transaction.js';
import { ALLOCATED_EXPR, LINES_EXPR } from '../payments/receipt.lines.js';
import { accountsConsistency } from '../treasury/treasury.service.js';

type Id = Types.ObjectId; type Any = Record<string, any>;
export interface PaymentsMigrationReport {
  company: string; receipts: { legacy: number; converted: number; unreconstructable: number };
  notes: string[]; anomalies: string[]; control: Record<string, number>; controlAfter?: Record<string, number>; identical?: boolean;
}
const BATCH = 200;
async function control(companyId: Id) {
  const sum = async (m: Any, field: unknown, match: object = {}) => (await m.aggregate([{ $match: { companyId, ...match } }, { $group: { _id: null, s: { $sum: field } } }]))[0]?.s ?? 0;
  return {
    accountBalances: await sum(TreasuryAccount, '$balanceMinor'), movements: await TreasuryMovement.countDocuments({ companyId }), movementAmounts: await sum(TreasuryMovement, '$amountMinor'),
    journalEntries: await JournalEntry.countDocuments({ companyId }), journalTotals: await sum(JournalEntry, '$totalMinor'), customerBalances: await sum(Customer, '$balanceMinor'), invoicePaid: await sum(Invoice, '$paidMinor'),
    receipts: await Payment.countDocuments({ companyId }), receiptAmounts: await sum(Payment, '$amountMinor'), receiptAllocated: await sum(Payment, ALLOCATED_EXPR, { status: 'active' }),
    supplierPayments: await SupplierPayment.countDocuments({ companyId }), supplierPaymentAmounts: await sum(SupplierPayment, '$amountMinor'), expenses: await Expense.countDocuments({ companyId }), transfers: await TreasuryTransfer.countDocuments({ companyId }),
  };
}

async function inconsistencies(companyId: Id) {
  const anomalies: string[] = [];
  const paid = await Payment.aggregate<{ _id: Id; t: number }>([{ $match: { companyId, status: 'active' } }, { $project: { line: LINES_EXPR } }, { $unwind: '$line' }, { $group: { _id: '$line.invoiceId', t: { $sum: '$line.amountMinor' } } }]);
  const byInvoice = new Map(paid.map((p) => [String(p._id), p.t]));
  for (const i of await Invoice.find({ companyId, type: 'invoice', status: 'validated' }).select('number paidMinor').lean()) {
    const t = byInvoice.get(String(i._id)) ?? 0; if (t !== (i.paidMinor ?? 0)) anomalies.push(`Facture ${i.number} : réglé enregistré ${i.paidMinor ?? 0} ≠ affectations des encaissements ${t}`);
  }
  const moved = new Set((await TreasuryMovement.find({ companyId, eventKey: /^payment\.recorded:/ }).select('eventKey').lean()).map((m) => m.eventKey.split(':')[1]!));
  const missing = (await Payment.find({ companyId, status: 'active', treasuryAccountId: { $ne: null }, 'cheque.number': null }).select('_id paidAt amountMinor').lean()).filter((p) => !moved.has(String(p._id)));
  for (const p of missing.slice(0, 100)) anomalies.push(`Encaissement ${String(p._id)} (${p.paidAt.toISOString().slice(0, 10)}, ${p.amountMinor}) : compte renseigné sans mouvement de trésorerie — voir la reprise comptable`);
  const treasury = await accountsConsistency(companyId);
  for (const m of treasury.mismatches) anomalies.push(`Compte ${m.code} : solde ${m.balanceMinor} ≠ ouverture + mouvements ${m.expectedMinor}`);
  return anomalies;
}

async function migrateCompany(companyId: Id, name: string, dryRun: boolean): Promise<PaymentsMigrationReport> {
  const legacy = await Payment.find({ companyId, number: null }).sort({ paidAt: 1, createdAt: 1, _id: 1 }).lean() as unknown as Any[];
  const report: PaymentsMigrationReport = { company: name, receipts: { legacy: legacy.length, converted: 0, unreconstructable: 0 }, notes: [], anomalies: [], control: await control(companyId) };
  const invoices = new Map((await Invoice.find({ companyId, _id: { $in: legacy.map((p) => p['invoiceId']).filter(Boolean) } }).select('number customerId').lean()).map((i) => [String(i._id), i]));
  const customers = new Map((await Customer.find({ companyId, _id: { $in: legacy.map((p) => p['customerId']) } }).select('name').lean()).map((c) => [String(c._id), c.name]));
  const ready: Any[] = [];
  for (const p of legacy) {
    const inv = invoices.get(String(p['invoiceId'])); const customer = customers.get(String(p['customerId']));
    const reason = !customer ? 'client introuvable' : !p['applications']?.length && !inv ? 'facture d’origine introuvable' : inv && String(inv.customerId) !== String(p['customerId']) ? `facture ${inv.number} d’un autre client` : null;
    if (reason) { report.receipts.unreconstructable++; report.anomalies.push(`Encaissement ${String(p['_id'])} (${p['amountMinor']}) : ${reason} — laissé tel quel`); continue; }
    ready.push({ p, inv, customer });
  }
  const cheques = legacy.filter((p) => p['method'] === 'check').length;
  if (cheques) report.notes.push(`${cheques} ancien(s) encaissement(s) par chèque : conservés encaissés à leur date de saisie (aucun cycle de chèque reconstitué)`);
  const noAccount = legacy.filter((p) => !p['treasuryAccountId']).length;
  if (noAccount) report.notes.push(`${noAccount} ancien(s) encaissement(s) sans compte de trésorerie : conservés sans compte`);
  const oldSupplier = await SupplierPayment.countDocuments({ companyId, currency: null });
  if (oldSupplier) report.notes.push(`${oldSupplier} règlement(s) fournisseur sans devise : lancer d’abord db:migrate-purchases`);

  if (dryRun) report.receipts.converted = ready.length;
  else {
    for (const year of new Set(ready.map((x) => (x.p['paidAt'] as Date).getUTCFullYear()))) await ensureCounter(companyId, 'customerReceipt', new Date(Date.UTC(year, 0, 1)));
    for (let k = 0; k < ready.length; k += BATCH) {
      report.receipts.converted += await withTransaction(async (session) => {
        let n = 0;
        for (const { p, inv, customer } of ready.slice(k, k + BATCH)) {
          const number = await nextDocumentNumber(companyId, 'customerReceipt', session, p['paidAt'] as Date);
          // Écriture directe : aucun autre champ (ni la date de modification) n'est touché
          const r = await Payment.collection.updateOne({ _id: p['_id'], number: null }, { $set: { number, customer: { name: customer }, ...(!p['applications']?.length && { applications: [{ _id: p['_id'], invoiceId: p['invoiceId'], number: inv.number, amountMinor: p['amountMinor'], schedule: p['allocations'] ?? [], initial: true, date: p['paidAt'], status: 'active' }] }) } }, { session });
          n += r.modifiedCount;
        }
        return n;
      });
    }
  }
  report.anomalies.push(...await inconsistencies(companyId));
  if (!dryRun) { report.controlAfter = await control(companyId); report.identical = JSON.stringify(report.control) === JSON.stringify(report.controlAfter); }
  return report;
}

export async function migratePayments(o: { dryRun: boolean }) {
  const companies: PaymentsMigrationReport[] = [];
  for (const c of await Company.find().select('name').lean()) companies.push(await migrateCompany(c._id, c.name, o.dryRun));
  return { dryRun: o.dryRun, companies };
}
