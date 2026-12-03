/** PDF des documents d'achat, produits par le moteur PDF commun à partir des données enregistrées (aucun recalcul). */
import type { Types } from 'mongoose';
import { Supplier } from '../../models/supplier.model.js';
import { Product } from '../../models/product.model.js';
import { renderDocumentPdf } from '../../services/document-pdf.service.js';

type Id = Types.ObjectId; type Any = Record<string, any>;

async function party(companyId: Id, d: Any) {
  const s = await Supplier.findOne({ _id: d.supplierId, companyId }).select('address').lean();
  return { name: d.supplier?.name, taxId: d.supplier?.taxId, address: d.supplierAddress ?? s?.address };
}
const receiving = (r: Any | null | undefined) => (r ? { label: r.name, street: r.address } : undefined);

export async function orderPdf(companyId: Id, o: Any) {
  const state: Record<string, string> = { draft: 'Brouillon (non confirmée)', cancelled: 'Annulée' };
  return renderDocumentPdf(companyId, { title: 'BON DE COMMANDE', number: o.number, date: o.orderDate, secondaryDateLabel: 'Livraison prévue', secondaryDate: o.expectedDate,
    customer: await party(companyId, o), deliveryAddress: receiving(o.receivingAddress), deliveryHeading: 'ADRESSE DE RÉCEPTION', currency: o.currency ? { code: o.currency } : undefined,
    lines: o.lines, totals: o.totals, notes: o.notes, paymentTerms: o.paymentTerms, extra: [...(o.currency ? [['Devise', o.currency] as [string, string]] : []), ...(state[o.status] ? [['Statut', state[o.status]!] as [string, string]] : [])] });
}

export async function receiptPdf(companyId: Id, r: Any, orderNumber: string | null) {
  const products = new Map((await Product.find({ companyId, _id: { $in: r.lines.map((l: Any) => l.productId) } }).select('reference name unitId').populate('unitId', 'code').lean()).map((p) => [String(p._id), p]));
  const q = (v: number) => String(v).replace('.', ',');
  const lines = r.lines.map((l: Any) => {
    const p = products.get(String(l.productId));
    const details = [l.rejectedQty && `Refusé : ${q(l.rejectedQty)}`, l.damagedQty && `Endommagé : ${q(l.damagedQty)}`, l.missingQty && `Manquant : ${q(l.missingQty)}`, l.reason, l.serials?.length && `N° de série : ${l.serials.join(', ')}`].filter(Boolean).join(' — ');
    return { reference: p?.reference, designation: l.designation ?? p?.name ?? '', unit: (p?.unitId as { code?: string } | undefined)?.code, quantity: l.quantity, unitPriceMinor: 0, vat: {}, ...(details && { details }) };
  });
  const extra: [string, string][] = [...(orderNumber ? [['Commande', orderNumber] as [string, string]] : []), ...(r.deliveryNoteRef ? [['BL fournisseur', r.deliveryNoteRef] as [string, string]] : []), ...(r.status === 'draft' ? [['Statut', 'Brouillon (non validée)'] as [string, string]] : [])];
  return renderDocumentPdf(companyId, { title: 'BON DE RÉCEPTION', number: r.number, date: r.receiptDate, customer: await party(companyId, r), deliveryAddress: receiving(r.receivingAddress), deliveryHeading: 'ADRESSE DE RÉCEPTION',
    lines, totals: {}, notes: r.notes, showPrices: false, extra });
}
