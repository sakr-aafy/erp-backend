/**
 * Marge brute d'une machine vendue : prix de vente net HT (facture validée, remises déduites, avoirs imputés) − coût de revient
 * individuel. Aucune facture n'est modifiée. Une marge n'est « définitive » que si le coût l'est.
 */
import type { Types } from 'mongoose';
import { Invoice } from '../../models/sales.model.js';

type Id = Types.ObjectId;
export interface Sale {
  invoiceId: string; invoiceNumber: string; date: Date; customerId: string; customerName: string;
  grossMinor: number; discountMinor: number; netMinor: number; creditedMinor: number;
}
export interface Margin { state: 'sold' | 'delivered' | 'invoiced_only' | 'in_stock' | 'returned' | 'unknown_cost' | 'out'; sale: Sale | null; costMinor: number | null; marginMinor: number | null; rateOnCostPct: number | null; rateOnPricePct: number | null; provisional: boolean }
export interface MachineRef { productId: unknown; serialNumber: string; status?: string | null | undefined; cost?: { totalMinor?: number | null | undefined; status?: string | null | undefined } | null | undefined }

const share = (amount: number, index: number, quantity: number) => (quantity <= 1 ? amount : Math.floor(amount / quantity) + (index < amount - Math.floor(amount / quantity) * quantity ? 1 : 0));
export const pct2 = (a: number, b: number) => (b ? Math.round((a / b) * 10000) / 100 : null);

/** Vente (dernière facture validée non entièrement créditée) de chaque machine demandée. Clé : `productId|numéro de série`. */
export async function salesOf(companyId: Id, machines: MachineRef[]): Promise<Map<string, Sale>> {
  const out = new Map<string, Sale>(); if (!machines.length) return out;
  const wanted = new Set(machines.map((m) => `${String(m.productId)}|${m.serialNumber}`));
  const invoices = await Invoice.find({ companyId, type: 'invoice', status: 'validated', 'lines.serials': { $in: machines.map((m) => m.serialNumber) } }).sort({ validatedAt: 1, _id: 1 }).lean();
  if (!invoices.length) return out;
  const credits = await Invoice.find({ companyId, type: 'credit_note', status: 'validated', creditedInvoiceId: { $in: invoices.map((i) => i._id) } }).lean();
  for (const inv of invoices) for (const line of inv.lines) {
    const serials = line.serials ?? []; if (!serials.length || !line.productId) continue;
    const lineId = String((line as unknown as { _id: Id })._id);
    const mineCredits = credits.filter((c) => String(c.creditedInvoiceId) === String(inv._id)).flatMap((c) => c.lines.filter((l) => String(l.sourceLineId) === lineId));
    serials.forEach((serial, index) => {
      const key = `${String(line.productId)}|${serial}`; if (!wanted.has(key)) return;
      const net = share((line.netHtMinor ?? 0) - (line.globalShareMinor ?? 0), index, line.quantity); const gross = share(line.grossMinor ?? 0, index, line.quantity);
      // Avoir désignant la machine : sa part ; avoir sans numéro de série : réparti sur les unités de la ligne
      let credited = 0; let cancelled = false;
      for (const c of mineCredits) {
        const named = c.serials ?? [];
        if (named.length) { if (!named.includes(serial)) continue; const part = Math.round((c.netHtMinor ?? 0) / c.quantity); credited += part; if (part >= net) cancelled = true; }
        else credited += share(c.netHtMinor ?? 0, index, line.quantity);
      }
      if (cancelled || credited >= net && credited > 0) { out.delete(key); return; }
      out.set(key, { invoiceId: String(inv._id), invoiceNumber: inv.number!, date: inv.issueDate, customerId: String(inv.customerId), customerName: inv.customerSnapshot?.name ?? '', grossMinor: gross, discountMinor: gross - net, netMinor: net - credited, creditedMinor: credited });
    });
  }
  return out;
}

export function marginOf(m: MachineRef, sale: Sale | undefined): Margin {
  const costMinor = m.cost?.totalMinor ?? null; const provisional = m.cost?.status !== 'final';
  const none = (state: Margin['state'], s: Sale | null = null): Margin => ({ state, sale: s, costMinor, marginMinor: null, rateOnCostPct: null, rateOnPricePct: null, provisional });
  if (!sale) return none(m.status === 'sold' ? 'delivered' : m.status === 'returned' ? 'returned' : m.status === 'scrapped' ? 'out' : 'in_stock');
  // Machine revenue en stock après facturation : retour physique ou livraison à venir — pas de marge réalisée
  if (m.status !== 'sold') return none('invoiced_only', sale);
  if (costMinor === null) return none('unknown_cost', sale);
  const marginMinor = sale.netMinor - costMinor;
  return { state: 'sold', sale, costMinor, marginMinor, rateOnCostPct: pct2(marginMinor, costMinor), rateOnPricePct: pct2(marginMinor, sale.netMinor), provisional };
}
export const MARGIN_STATE: Record<Margin['state'], string> = { sold: 'Vendue', delivered: 'Livrée, non facturée', invoiced_only: 'Facturée, en stock', in_stock: 'En stock', returned: 'Retournée', unknown_cost: 'Vendue, coût inconnu', out: 'Sortie (rebut)' };
