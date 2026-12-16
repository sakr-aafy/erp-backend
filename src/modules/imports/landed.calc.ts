/**
 * Coût de revient d'un dossier d'importation (calcul pur, en unités entières de la devise de base).
 *
 *   coût = valeur comptable d'achat + frais directs + quote-part des frais communs + droits et taxes admissibles
 *
 * La valeur d'achat vient des documents (facture au taux comptable, ou valeur provisoire) : ni les paiements, ni les frais
 * bancaires, ni les écarts de change n'entrent dans ce calcul. Chaque frais est réparti selon SA méthode, au plus fort reste :
 * la somme des parts égale exactement le montant du frais. Une donnée manquante produit une anomalie, jamais une répartition
 * arbitraire.
 */
import { allocateProportional } from '../../services/calculation.service.js';

export const FEE_CATEGORIES = ['freight', 'insurance', 'port', 'handling', 'transit', 'customs_duty', 'customs_fees', 'tax', 'vat', 'forwarder', 'local_transport', 'storage', 'other'] as const;
export type FeeCategory = (typeof FEE_CATEGORIES)[number];
export const FEE_LABELS: Record<FeeCategory, string> = { freight: 'Fret international', insurance: 'Assurance', port: 'Frais portuaires', handling: 'Manutention', transit: 'Transit', customs_duty: 'Droits de douane', customs_fees: 'Frais de douane', tax: 'Autres taxes', vat: 'TVA', forwarder: 'Transitaire', local_transport: 'Transport local', storage: 'Magasinage', other: 'Autres frais attribuables' };
/** Colonne « droits et taxes » du coût de revient. */
export const DUTY_CATEGORIES: readonly string[] = ['customs_duty', 'tax', 'vat'];
/** Nature fiscale à qualifier explicitement : jamais de récupérabilité déduite automatiquement. */
export const TREATMENT_REQUIRED: readonly string[] = ['vat', 'tax'];
export const TREATMENTS = ['capitalized', 'recoverable', 'excluded'] as const;
export type Treatment = (typeof TREATMENTS)[number];
export const TREATMENT_LABELS: Record<Treatment, string> = { capitalized: 'Incorporé au coût', recoverable: 'Récupérable (hors coût)', excluded: 'Non admissible (hors coût)' };
export const METHODS = ['value', 'quantity', 'weight_net', 'weight_gross', 'volume', 'customs_value', 'manual', 'direct'] as const;
export type Method = (typeof METHODS)[number];
export const METHOD_LABELS: Record<Method, string> = { value: 'Valeur', quantity: 'Quantité', weight_net: 'Poids net', weight_gross: 'Poids brut', volume: 'Volume', customs_value: 'Valeur douanière', manual: 'Répartition manuelle', direct: 'Affectation directe' };

export interface CostItem {
  key: string; productId: string; reference: string; designation: string; unit: string; quantity: number;
  /** Valeur comptable d'achat de la quantité (devise de base). */
  purchaseMinor: number;
  /** Données PAR UNITÉ ; absentes : la méthode correspondante est refusée. */
  netWeightKg?: number | null | undefined; grossWeightKg?: number | null | undefined; volumeM3?: number | null | undefined;
  /** Base douanière de la quantité (devise de base) ; absente tant que le calcul de dédouanement est incomplet. */
  customsBaseMinor?: number | null | undefined;
  serials: string[];
  /** Ligne du dossier (ligne de dédouanement) dont provient la marchandise ; null si le rattachement n'est pas certain. */
  dossierLineId?: string | null | undefined;
}
export interface CostFee {
  id: string; category: string; label?: string | undefined; amountBaseMinor: number; method: Method; treatment: Treatment;
  direct?: { productId?: string | undefined; serial?: string | undefined } | undefined;
  manual?: { productId: string; amountMinor: number }[] | undefined;
  /** Droits et taxes du dédouanement : montant de chaque ligne du dossier. Absent sur les frais antérieurs, qui gardent la répartition par article. */
  manualLines?: { lineId: string; productId: string; amountMinor: number }[] | undefined;
}
export interface Issue { code: string; feeId?: string | undefined; message: string }
export interface SerialCost { serial: string; purchaseMinor: number; feesMinor: number; totalMinor: number }
export interface CostLine extends CostItem {
  directMinor: number; sharedMinor: number; dutiesMinor: number; feesMinor: number; totalMinor: number; unitMinor: number;
  byFee: { feeId: string; amountMinor: number }[]; serialCosts: SerialCost[];
}
export interface LandedResult {
  lines: CostLine[]; issues: Issue[];
  totals: { purchaseMinor: number; directMinor: number; sharedMinor: number; dutiesMinor: number; feesMinor: number; totalMinor: number; recoverableMinor: number; excludedMinor: number };
}

const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);
/** Plus fort reste, montant positif ou négatif (correction d'un frais). */
export const split = (amount: number, weights: number[]) => (amount < 0 ? allocateProportional(-amount, weights).map((x) => (x ? -x : 0)) : allocateProportional(amount, weights));

type Shares = { item: number[]; serial: Map<string, number> } | Issue;
function shareFee(items: CostItem[], fee: CostFee): Shares {
  const zero = () => items.map(() => 0); const bad = (code: string, message: string): Issue => ({ code, feeId: fee.id, message });
  const name = fee.label || FEE_LABELS[fee.category as FeeCategory] || fee.category;
  const byWeights = (weights: number[]): Shares => {
    if (!sum(weights)) return bad('ALLOCATION_IMPOSSIBLE', `« ${name} » : aucune base de répartition disponible`);
    return { item: split(fee.amountBaseMinor, weights), serial: new Map() };
  };
  const within = (indexes: number[], amount: number, out: number[]) => split(amount, indexes.map((i) => Math.round(items[i]!.quantity * 1000))).forEach((p, k) => { out[indexes[k]!]! += p; });
  if (fee.method === 'value') return byWeights(items.map((i) => i.purchaseMinor));
  if (fee.method === 'customs_value') {
    if (items.some((i) => i.customsBaseMinor === null || i.customsBaseMinor === undefined)) return bad('MISSING_DATA', `« ${name} » : base douanière manquante — complétez le calcul de dédouanement ou choisissez une autre méthode`);
    return byWeights(items.map((i) => i.customsBaseMinor!));
  }
  if (fee.method === 'quantity') {
    const units = [...new Set(items.map((i) => i.unit))];
    if (units.length > 1) return bad('UNIT_MIXED', `« ${name} » : répartition par quantité impossible entre unités différentes (${units.join(', ')}) — choisissez une autre méthode`);
    return byWeights(items.map((i) => Math.round(i.quantity * 1000)));
  }
  if (fee.method === 'weight_net' || fee.method === 'weight_gross' || fee.method === 'volume') {
    const field = fee.method === 'weight_net' ? 'netWeightKg' : fee.method === 'weight_gross' ? 'grossWeightKg' : 'volumeM3';
    const label = fee.method === 'weight_net' ? 'poids net' : fee.method === 'weight_gross' ? 'poids brut' : 'volume';
    const missing = [...new Set(items.filter((i) => !((i[field] ?? 0) > 0)).map((i) => i.reference))];
    if (missing.length) return bad('MISSING_DATA', `« ${name} » : ${label} manquant pour ${missing.join(', ')} — renseignez-le dans le dossier ou choisissez une autre méthode`);
    const scale = fee.method === 'volume' ? 1_000_000 : 1000;
    return byWeights(items.map((i) => Math.round(i[field]! * i.quantity * scale)));
  }
  const out = zero(); const serial = new Map<string, number>();
  if (fee.method === 'direct') {
    if (fee.direct?.serial) {
      const at = items.findIndex((i) => i.serials.includes(fee.direct!.serial!) && (!fee.direct!.productId || i.productId === fee.direct!.productId));
      if (at < 0) return bad('TARGET_MISSING', `« ${name} » : la machine ${fee.direct.serial} n’est pas dans les réceptions du dossier`);
      out[at] = fee.amountBaseMinor; serial.set(fee.direct.serial, fee.amountBaseMinor); return { item: out, serial };
    }
    const at = items.map((i, k) => (i.productId === fee.direct?.productId ? k : -1)).filter((k) => k >= 0);
    if (!at.length) return bad('TARGET_MISSING', `« ${name} » : l’article visé n’est pas dans le dossier`);
    within(at, fee.amountBaseMinor, out); return { item: out, serial };
  }
  const manual = fee.manual ?? [];
  if (sum(manual.map((m) => m.amountMinor)) !== fee.amountBaseMinor) return bad('MANUAL_MISMATCH', `« ${name} » : la répartition manuelle ne totalise pas exactement le montant du frais`);
  const lines = fee.manualLines ?? [];
  if (lines.length && sum(lines.map((m) => m.amountMinor)) === fee.amountBaseMinor) {
    // Le montant de chaque ligne de dédouanement va aux réceptions de CETTE ligne ; rattachement incertain : lignes de l'article
    for (const m of lines) {
      if (!m.amountMinor) continue;
      const ofProduct = items.map((i, k) => (i.productId === m.productId ? k : -1)).filter((k) => k >= 0);
      if (!ofProduct.length) return bad('TARGET_MISSING', `« ${name} » : un article du calcul de dédouanement n’est pas dans le dossier`);
      const linked = ofProduct.every((k) => items[k]!.dossierLineId) ? ofProduct.filter((k) => items[k]!.dossierLineId === m.lineId) : [];
      within(linked.length ? linked : ofProduct, m.amountMinor, out);
    }
    return { item: out, serial };
  }
  for (const m of manual) {
    const at = items.map((i, k) => (i.productId === m.productId ? k : -1)).filter((k) => k >= 0);
    if (!at.length) { if (m.amountMinor) return bad('TARGET_MISSING', `« ${name} » : un article de la répartition manuelle n’est pas dans le dossier`); continue; }
    within(at, m.amountMinor, out);
  }
  return { item: out, serial };
}

export function computeLanded(items: CostItem[], fees: CostFee[]): LandedResult {
  const lines: CostLine[] = items.map((i) => ({ ...i, directMinor: 0, sharedMinor: 0, dutiesMinor: 0, feesMinor: 0, totalMinor: 0, unitMinor: 0, byFee: [], serialCosts: [] }));
  const issues: Issue[] = []; const direct = items.map(() => new Map<string, number>()); let recoverableMinor = 0; let excludedMinor = 0;
  for (const fee of fees) {
    if (fee.treatment === 'recoverable') { recoverableMinor += fee.amountBaseMinor; continue; }
    if (fee.treatment === 'excluded') { excludedMinor += fee.amountBaseMinor; continue; }
    if (!items.length) { issues.push({ code: 'NO_ITEMS', feeId: fee.id, message: 'Aucun article à valoriser' }); continue; }
    const r = shareFee(items, fee);
    if ('code' in r) { issues.push(r); continue; }
    r.item.forEach((amount, k) => {
      if (!amount) return; const l = lines[k]!; l.byFee.push({ feeId: fee.id, amountMinor: amount });
      if (DUTY_CATEGORIES.includes(fee.category)) l.dutiesMinor += amount; else if (fee.method === 'direct') l.directMinor += amount; else l.sharedMinor += amount;
    });
    for (const [sn, amount] of r.serial) { const k = items.findIndex((i) => i.serials.includes(sn)); direct[k]!.set(sn, (direct[k]!.get(sn) ?? 0) + amount); }
  }
  lines.forEach((l, k) => {
    l.feesMinor = l.directMinor + l.sharedMinor + l.dutiesMinor; l.totalMinor = l.purchaseMinor + l.feesMinor; l.unitMinor = l.quantity ? Math.round(l.totalMinor / l.quantity) : 0;
    if (!l.serials.length) return;
    const equal = l.serials.map(() => 1); const own = direct[k]!;
    const purchase = split(l.purchaseMinor, equal); const common = split(l.feesMinor - sum([...own.values()]), equal);
    l.serialCosts = l.serials.map((serial, i) => { const feesMinor = common[i]! + (own.get(serial) ?? 0); return { serial, purchaseMinor: purchase[i]!, feesMinor, totalMinor: purchase[i]! + feesMinor }; });
  });
  const t = (f: (l: CostLine) => number) => sum(lines.map(f));
  return { lines, issues, totals: { purchaseMinor: t((l) => l.purchaseMinor), directMinor: t((l) => l.directMinor), sharedMinor: t((l) => l.sharedMinor), dutiesMinor: t((l) => l.dutiesMinor), feesMinor: t((l) => l.feesMinor), totalMinor: t((l) => l.totalMinor), recoverableMinor, excludedMinor } };
}
