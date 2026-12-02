/**
 * Migration Achats 2 : classification explicite local / import des documents, et fiches machines des numéros de série dont la
 * réception d'origine est certaine.
 *
 * NON DESTRUCTIVE et rejouable : aucun montant, solde, taux, mouvement de stock, coût d'article, écriture ni dossier
 * d'importation n'est modifié. Les anciens dossiers gardent leur fonctionnement (conversion volontaire, un par un). La
 * classification reprise de la fiche fournisseur est marquée « à vérifier » ; un coût inconnu n'est jamais inventé.
 */
import type { Types } from 'mongoose';
import { Company } from '../../models/company.model.js';
import { GoodsReceipt, ImportFile, PurchaseInvoice, PurchaseOrder, StockLevel, StockMovement } from '../../models/logistics.model.js';
import { JournalEntry } from '../../models/finance.model.js';
import { Product, ProductSerial } from '../../models/product.model.js';
import { Supplier } from '../../models/supplier.model.js';
import { withTransaction } from '../../utils/transaction.js';
import { syncMachines } from '../machines/machine.sync.js';

type Id = Types.ObjectId; type Any = Record<string, any>;
export interface LandedMigrationReport {
  company: string; classified: { orders: number; invoices: number; receipts: number; import: number; local: number };
  machines: { linked: number; ambiguous: number; unknown: number }; dossiers: { legacyOpen: string[]; legacyDone: number };
  anomalies: string[]; control: Record<string, number>; controlAfter?: Record<string, number>;
}
async function control(companyId: Id) {
  const sum = async (m: Any, field: string) => (await m.aggregate([{ $match: { companyId } }, { $group: { _id: null, s: { $sum: field } } }]))[0]?.s ?? 0;
  return { supplierBalances: await sum(Supplier, '$balanceMinor'), invoiceTtc: await sum(PurchaseInvoice, '$totals.totalTtcMinor'), stockQty: await sum(StockLevel, '$qty'), stockValue: await sum(StockLevel, '$valueMinor'), stockMovements: await StockMovement.countDocuments({ companyId }),
    journalEntries: await JournalEntry.countDocuments({ companyId }), productCosts: await sum(Product, '$costPriceMinor'), serials: await ProductSerial.countDocuments({ companyId }), importFiles: await ImportFile.countDocuments({ companyId }), importLanded: await sum(ImportFile, '$totals.landedMinor') };
}

async function migrateCompany(companyId: Id, name: string, dryRun: boolean): Promise<LandedMigrationReport> {
  const report: LandedMigrationReport = { company: name, classified: { orders: 0, invoices: 0, receipts: 0, import: 0, local: 0 }, machines: { linked: 0, ambiguous: 0, unknown: 0 }, dossiers: { legacyOpen: [], legacyDone: 0 }, anomalies: [], control: await control(companyId) };
  const foreign = new Set((await Supplier.find({ companyId, isForeign: true }).select('_id').lean()).map((s) => String(s._id)));
  for (const [key, model] of [['orders', PurchaseOrder], ['invoices', PurchaseInvoice], ['receipts', GoodsReceipt]] as const) {
    const docs = await (model as typeof PurchaseOrder).find({ companyId, purchaseType: null }).select('supplierId importFileId').lean() as unknown as Any[];
    const groups = { import: [] as Id[], local: [] as Id[] };
    for (const d of docs) groups[d['importFileId'] || foreign.has(String(d['supplierId'])) ? 'import' : 'local'].push(d['_id'] as Id);
    report.classified[key] = docs.length; report.classified.import += groups.import.length; report.classified.local += groups.local.length;
    if (!dryRun) for (const type of ['import', 'local'] as const) if (groups[type].length) await (model as typeof PurchaseOrder).collection.updateMany({ _id: { $in: groups[type] }, purchaseType: null }, { $set: { purchaseType: type, purchaseTypeInferred: true } });
  }

  const files = await ImportFile.find({ companyId, flow: { $ne: 2 }, status: { $ne: 'cancelled' } }).select('number status supplierId createdAt lines.productId').lean() as unknown as Any[];
  for (const f of files) {
    if (f['status'] === 'integrated') { report.dossiers.legacyDone++; continue; }
    report.dossiers.legacyOpen.push(`${f['number']} (${f['status']})`);
    const doubled = await GoodsReceipt.find({ companyId, supplierId: f['supplierId'], importFileId: null, status: 'validated', createdAt: { $gte: f['createdAt'] }, 'lines.productId': { $in: (f['lines'] as Any[]).map((l) => l['productId']) } }).select('number').lean();
    if (doubled.length) report.anomalies.push(`Dossier ${f['number']} non intégré : des réceptions du même fournisseur (${doubled.map((r) => r.number).join(', ')}) portent les mêmes articles — vérifier avant toute intégration (risque de double entrée)`);
  }

  // Numéros de série : origine certaine = une seule réception validée les contient
  const serials = await ProductSerial.find({ companyId, receiptId: null }).select('productId serialNumber').lean();
  const receipts = await GoodsReceipt.find({ companyId, status: 'validated', 'lines.serials.0': { $exists: true } }).select('lines.productId lines.serials').lean();
  const found = new Map<string, Set<string>>();
  for (const r of receipts) for (const l of r.lines) for (const sn of l.serials ?? []) { const k = `${String(l.productId)}|${sn}`; (found.get(k) ?? found.set(k, new Set()).get(k)!).add(String(r._id)); }
  const certain = new Set<string>(); const targets = new Set<string>(); const ambiguous: string[] = [];
  for (const s of serials) {
    const k = `${String(s.productId)}|${s.serialNumber}`; const from = found.get(k);
    if (!from) report.machines.unknown++;
    else if (from.size > 1) { report.machines.ambiguous++; ambiguous.push(s.serialNumber); }
    else { report.machines.linked++; certain.add(k); targets.add([...from][0]!); }
  }
  if (ambiguous.length) report.anomalies.push(`Numéros de série reçus plusieurs fois, origine à choisir manuellement : ${ambiguous.slice(0, 20).join(', ')}${ambiguous.length > 20 ? '…' : ''}`);
  if (report.machines.unknown) report.anomalies.push(`${report.machines.unknown} numéro(s) de série sans réception enregistrée (saisie manuelle ou stock initial) : coût individuel inconnu`);
  if (!dryRun && targets.size) await withTransaction(async (session) => { await syncMachines(companyId, [...targets], session, { reason: 'migration', only: certain }); });
  if (!dryRun) report.controlAfter = await control(companyId);
  return report;
}

export async function migrateLanded({ dryRun }: { dryRun: boolean }) {
  const companies: LandedMigrationReport[] = [];
  for (const c of await Company.find().select('name').lean()) companies.push(await migrateCompany(c._id, c.name, dryRun));
  return { dryRun, companies };
}
