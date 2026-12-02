import type { Types } from 'mongoose';
import { renderDocumentPdf } from '../../services/document-pdf.service.js';

type Any = Record<string, any>;

/** Échéance d'une facture : la dernière de son échéancier. */
const lastDue = (schedule: Any[] | undefined) => schedule?.map((s) => new Date(s.dueDate)).sort((a, b) => b.getTime() - a.getTime())[0];

/** Rend le PDF d'un document à partir de son DTO. Mentions obligatoires : « PROFORMA » sur la facture proforma. */
export async function pdfOf(companyId: Types.ObjectId, kind: 'quotation' | 'proforma' | 'invoice' | 'deliveryNote', d: Any): Promise<Buffer> {
  // Document antérieur aux adresses multiples : l'adresse de livraison copiée dans le client reste imprimée
  const legacy = d.customer?.shippingAddress;
  const deliveryAddress = d.deliveryAddress ?? (legacy && (legacy.street || legacy.city) ? legacy : undefined);
  const lines = kind === 'quotation' ? d.lines : (d.lines as Any[]).map((l) => {
    const details = [kind === 'invoice' && l.delivery?.noteNumber && `Livré par ${l.delivery.noteNumber}`, l.serials?.length && `N° de série : ${l.serials.join(', ')}`].filter(Boolean).join(' — ');
    return details ? { ...l, details } : l;
  });
  const quote = (number?: string | null, version?: number | null): [string, string][] => (number ? [['Devis', `${number}${version ? ` (version ${version})` : ''}`]] : []);
  // Facture dont les coordonnées ont été corrigées : elles ne s'appliquent qu'à l'impression
  const customer = d.printedCustomer ? { ...d.customer, ...d.printedCustomer } : d.customer;
  const common = { legacyDiscountPct: d.globalDiscountPct, customer, lines, totals: d.totals ?? {}, notes: d.notes, terms: d.terms, paymentTerms: d.paymentTerms, deliveryTime: d.deliveryTime, deliveryAddress };
  switch (kind) {
    case 'quotation': return renderDocumentPdf(companyId, { ...common, layout: 'commercial', commercialKind: 'quotation', currency: d.currency, version: d.version, title: 'DEVIS', number: d.number, date: d.issueDate, secondaryDateLabel: 'Valable jusqu’au', secondaryDate: d.validUntil });
    case 'proforma': return renderDocumentPdf(companyId, { ...common, extra: quote(d.quotationNumber, d.quotationVersion), title: 'FACTURE PROFORMA', mention: 'PROFORMA', number: d.number, date: d.issueDate, secondaryDateLabel: 'Valable jusqu’au', secondaryDate: d.validUntil });
    case 'invoice': return renderDocumentPdf(companyId, { ...common, title: d.type === 'credit_note' ? 'FACTURE D’AVOIR' : 'FACTURE', number: d.number, draft: d.status === 'draft', date: d.issueDate,
      // La facture de vente utilise le modèle commercial ; l'avoir conserve son modèle
      ...(d.type !== 'credit_note' && { layout: 'commercial' as const, commercialKind: 'invoice' as const, secondaryDateLabel: 'Échéance', secondaryDate: lastDue(d.schedule) }),
      schedule: d.schedule?.length ? d.schedule : undefined, ...(d.withholding && { withholdingLabel: `Retenue à la source ${d.type === 'credit_note' ? d.withholding.ratePct : Number(d.withholding.ratePct).toLocaleString('fr-FR')} %` }),
      extra: [...(d.sourceRefs?.proformaNumber ? [['Proforma', d.sourceRefs.proformaNumber] as [string, string]] : []), ...quote(d.sourceRefs?.quotationNumber, d.sourceRefs?.quotationVersion), ...(d.creditReason ? [['Motif', d.creditReason] as [string, string]] : [])] });
    case 'deliveryNote': return renderDocumentPdf(companyId, { ...common, title: 'BON DE LIVRAISON', number: d.number, date: d.deliveryDate, showPrices: false,
      extra: [...(d.source?.number ? [['Réf.', d.source.number] as [string, string]] : []), ...(d.carrier ? [['Transporteur', d.carrier] as [string, string]] : [])] });
  }
}
