/**
 * Données douanières d'un dossier : ses lignes (celles de la facture, jamais les réceptions), leurs taux et le calcul courant.
 * Les taux sont ceux enregistrés SUR LE DOSSIER ; à défaut, ceux de la fiche article tant que le dossier n'est pas finalisé.
 */
import { createHash } from 'node:crypto';
import type { ClientSession, Types } from 'mongoose';
import type { ImportFileDoc } from '../../models/logistics.model.js';
import { Product } from '../../models/product.model.js';
import { resolveVat } from '../../services/fiscal.service.js';
import { mulQty } from '../../services/calculation.service.js';
import { currencies } from '../purchases/purchase.money.js';
import { computeCustoms, DEFAULT_RPD_MINIMUM, TAXES, type CustomsResult, type Taxes } from './customs.calc.js';

type Id = Types.ObjectId; type Dossier = ImportFileDoc & { _id: Id };
export const isFrozen = (f: { status: string }) => ['finalized', 'cancelled'].includes(f.status);

export interface CustomsLineInfo {
  lineId: string; sourceInvoiceLineId: string | null; productId: string; reference: string; designation: string; quantity: number;
  tnHsCode: string | null; supplierHsCode: string | null; originCountry: string | null;
  netMinor: number; unitNetMinor: number; amountOverrideMinor: number | null;
}
export interface CustomsState {
  lines: CustomsLineInfo[]; result: CustomsResult; rpdMinimumMinor: number; totalValueMinor: number | null; totalForeignOverride: number | null;
  /** Empreinte de ce qui a été confirmé : un changement ultérieur rend la confirmation « à vérifier ». */
  hash: string; declared: Partial<Taxes>;
}

export async function customsState(companyId: Id, f: Dossier, session?: ClientSession): Promise<CustomsState> {
  const c = await currencies(companyId, session); const frozen = isFrozen(f);
  const products = new Map((await Product.find({ companyId, _id: { $in: f.lines.map((l) => l.productId!) } }).select('customs vatRateCode').session(session ?? null).lean()).map((p) => [String(p._id), p]));
  const rates = new Map<string, number | null>();
  const vatOf = async (code?: string | null) => {
    if (!code) return null;
    if (!rates.has(code)) rates.set(code, await resolveVat(companyId, code, f.orderDate, session).then((r) => r.ratePct, () => null));
    return rates.get(code)!;
  };
  const lines: CustomsLineInfo[] = []; const inputs = [];
  for (const [i, l] of f.lines.entries()) {
    const own = l.customs; const sheet = frozen ? undefined : products.get(String(l.productId))?.customs;
    const netMinor = l.netHtMinor ?? mulQty(l.unitPriceMinor, l.quantity);
    const info: CustomsLineInfo = { lineId: String((l as unknown as { _id: Id })._id), sourceInvoiceLineId: l.sourceInvoiceLineId ? String(l.sourceInvoiceLineId) : null, productId: String(l.productId), reference: l.reference ?? '', designation: l.designation ?? '', quantity: l.quantity,
      tnHsCode: own?.tnHsCode ?? sheet?.tnHsCode ?? null, supplierHsCode: own?.supplierHsCode ?? sheet?.supplierHsCode ?? null, originCountry: own?.originCountry ?? sheet?.originCountry ?? null,
      netMinor, unitNetMinor: l.quantity ? Math.round(netMinor / l.quantity) : 0, amountOverrideMinor: own?.amountMinor ?? null };
    lines.push(info);
    inputs.push({ key: info.lineId, label: info.reference, position: own?.position ?? i + 1, amountMinor: own?.amountMinor ?? netMinor,
      ddPct: own?.ddPct ?? sheet?.ddPct ?? null, fodecPct: own?.fodecPct ?? sheet?.fodecPct ?? null, rpdPct: own?.rpdPct ?? sheet?.rpdPct ?? null,
      tvaPct: own?.vatPct ?? await vatOf(own?.vatRateCode ?? (frozen ? null : products.get(String(l.productId))?.vatRateCode)) });
  }
  const k = f.customsCalc;
  const rpdMinimumMinor = k?.rpdMinimumMinor ?? DEFAULT_RPD_MINIMUM * 10 ** c.decimals(c.base);
  const totalValueMinor = k?.totalValueMinor ?? null; const totalForeignOverride = k?.totalForeignMinor ?? null;
  const declared = Object.fromEntries(TAXES.filter((t) => k?.declared?.[t] !== undefined && k.declared[t] !== null).map((t) => [t, k!.declared![t]!])) as Partial<Taxes>;
  const result = computeCustoms(inputs, totalValueMinor, totalForeignOverride, rpdMinimumMinor);
  const hash = createHash('sha256').update(JSON.stringify([result.lines.map((l) => [l.key, l.position, l.baseMinor, l.dd, l.fodec, l.tva, l.rpd]), TAXES.map((t) => declared[t] ?? null)])).digest('hex');
  return { lines, result, rpdMinimumMinor, totalValueMinor, totalForeignOverride, hash, declared };
}

/** Base douanière portée par chaque marchandise (répartition « valeur douanière ») ; null tant que le calcul est incomplet. */
export function customsBaseOf(s: CustomsState) {
  const rows = s.result.lines.map((l, i) => ({ ...s.lines[i]!, base: l.baseMinor }));
  return (key: { lineId?: string | null; sourceInvoiceLineId?: string | null; productId: string }, quantity: number): number | null => {
    let mine = rows.filter((r) => (key.lineId && r.lineId === key.lineId) || (key.sourceInvoiceLineId && r.sourceInvoiceLineId === key.sourceInvoiceLineId));
    if (!mine.length) mine = rows.filter((r) => r.productId === key.productId);
    const total = mine.reduce((a, r) => a + r.quantity, 0);
    return mine.length && total && mine.every((r) => r.base !== null) ? Math.round((mine.reduce((a, r) => a + r.base!, 0) * quantity) / total) : null;
  };
}
