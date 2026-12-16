/**
 * Récapitulatif du coût de revient d'UNE unité d'une ligne : présentation des montants déjà affectés à la ligne par le moteur.
 * Aucun taux n'est appliqué et aucun minimum n'est recalculé ici : montant unitaire = montant affecté à la ligne ÷ quantité retenue.
 * L'écart entre la somme des composantes arrondies et le coût unitaire du moteur est affiché sur sa propre ligne.
 */
import { computeLanded, DUTY_CATEGORIES, type CostFee, type CostItem } from './landed.calc.js';

type Share = { id: string; category: string; label: string; duty: boolean; treatment: string; treatmentLabel: string; methodLabel: string; shareMinor: number; amountBaseMinor: number;
  proof: { document: { type: string; id: string; number: string } | null; justification: string | null; kind: string | null; supplier: string | null } | null };
type CustomsLine = { linked: boolean; quantity: number; baseMinor: number; ddPct: number; fodecPct: number; tvaPct: number; rpdPct: number };
type Difference = { label: string; calculatedMinor: number; retainedMinor: number };

const TAX = [
  { key: 'dd', category: 'customs_duty', label: 'Droits de douane (DD)', pct: 'ddPct', difference: 'Droits de douane (DD)' },
  { key: 'fodec', category: 'tax', label: 'FODEC', pct: 'fodecPct', difference: 'FODEC' },
  { key: 'tva', category: 'vat', label: 'TVA à l’importation', pct: 'tvaPct', difference: 'TVA à l’importation' },
  { key: 'rpd', category: 'customs_fees', label: 'RPD', pct: 'rpdPct', difference: 'RPD' },
] as const;

export interface RecapRow {
  key: string; label: string; rate: string | null; lineMinor: number; unitMinor: number; treatment: string; treatmentLabel: string;
  sources: { label: string; document: { type: string; id: string; number: string } | null; reference: string | null; supplier: string | null; initialMinor: number; methodLabel: string; lineMinor: number }[];
  adjustment: { calculatedMinor: number; retainedMinor: number; reason: string | null } | null;
}

export function unitRecap(input: {
  items: CostItem[]; index: number; fees: { id: string; fee: CostFee }[]; shares: Share[];
  quantity: number; purchaseMinor: number; totalMinor: number; unitMinor: number;
  customsLines: CustomsLine[]; differences: Difference[]; reason: string | null; netForeignMinor: number | null; unitPriceMinor: number | null; discountPct: number | null;
}) {
  const q = input.quantity; const per = (minor: number) => (q > 0 ? Math.round(minor / q) : 0);
  // Frais hors coût : part de la ligne obtenue du même moteur, pour information
  const outside = input.fees.filter((f) => f.fee.treatment !== 'capitalized');
  const outsideLine = computeLanded(input.items, outside.map((f) => ({ ...f.fee, treatment: 'capitalized' as const }))).lines[input.index]!;
  const amountOf = (s: Share) => (s.treatment === 'capitalized' ? s.shareMinor : outsideLine.byFee.find((b) => b.feeId === s.id)?.amountMinor ?? 0);
  const source = (s: Share) => ({ label: s.label, document: s.proof?.document ?? null, reference: s.proof?.justification ?? (s.proof?.kind === 'customs_calc' ? 'Calcul de dédouanement' : null), supplier: s.proof?.supplier ?? null, initialMinor: s.amountBaseMinor, methodLabel: s.methodLabel, lineMinor: amountOf(s) });
  const linked = input.customsLines.find((l) => l.linked) ?? (input.customsLines.length === 1 ? input.customsLines[0]! : null);

  const taxes: RecapRow[] = []; const used = new Set<string>();
  for (const t of TAX) {
    const mine = input.shares.filter((s) => s.duty && s.proof?.kind === 'customs_calc' && s.category === t.category);
    if (!mine.length) {
      // Taxe à 0 % du calcul confirmé : aucun frais n'est créé, la ligne reste affichée à zéro
      if (linked && linked[t.pct] === 0 && input.shares.some((s) => s.proof?.kind === 'customs_calc') && !input.differences.some((x) => x.label === t.difference))
        taxes.push({ key: t.key, label: t.label, rate: '0 %', lineMinor: 0, unitMinor: 0, treatment: 'capitalized', treatmentLabel: 'Taux nul', sources: [], adjustment: null });
      continue;
    }
    mine.forEach((s) => used.add(s.id));
    const lineMinor = mine.reduce((a, s) => a + amountOf(s), 0); const d = input.differences.find((x) => x.label === t.difference);
    taxes.push({ key: t.key, label: t.label, rate: linked ? `${linked[t.pct].toLocaleString('fr-FR')} %` : null, lineMinor, unitMinor: per(lineMinor), treatment: mine[0]!.treatment, treatmentLabel: mine[0]!.treatmentLabel,
      sources: mine.map(source), adjustment: d ? { calculatedMinor: d.calculatedMinor, retainedMinor: d.retainedMinor, reason: input.reason } : null });
  }
  const row = (s: Share): RecapRow => { const lineMinor = amountOf(s);
    return { key: s.id, label: s.label, rate: s.methodLabel, lineMinor, unitMinor: per(lineMinor), treatment: s.treatment, treatmentLabel: s.treatmentLabel, sources: [source(s)], adjustment: null }; };
  taxes.push(...input.shares.filter((s) => s.duty && !used.has(s.id) && (DUTY_CATEGORIES.includes(s.category) || s.proof?.kind === 'customs_calc')).map(row));
  const fees = input.shares.filter((s) => !s.duty).map(row);

  const sum = (rows: RecapRow[], f: (r: RecapRow) => boolean, k: 'lineMinor' | 'unitMinor') => rows.filter(f).reduce((a, r) => a + r[k], 0);
  const inCost = (r: RecapRow) => r.treatment === 'capitalized'; const recoverable = (r: RecapRow) => r.treatment === 'recoverable';
  const both = (rows: RecapRow[], f: (r: RecapRow) => boolean) => { const lineMinor = sum(rows, f, 'lineMinor'); return { lineMinor, unitMinor: per(lineMinor) }; };
  const dutiesIncorporated = both(taxes, inCost); const feesIncorporated = both(fees, inCost);
  const recoverableTotal = both([...taxes, ...fees], recoverable);
  const purchase = { lineMinor: input.purchaseMinor, unitMinor: per(input.purchaseMinor) };
  const shown = purchase.unitMinor + sum(taxes, inCost, 'unitMinor') + sum(fees, inCost, 'unitMinor');
  const base = linked && linked.quantity > 0 ? { lineMinor: Math.round((linked.baseMinor * q) / linked.quantity), unitMinor: Math.round(linked.baseMinor / linked.quantity) } : null;
  return {
    purchase: { ...purchase, unitPriceMinor: input.unitPriceMinor, discountPct: input.discountPct || null,
      netUnitForeignMinor: input.netForeignMinor !== null && q > 0 ? Math.round(input.netForeignMinor / q) : input.discountPct ? null : input.unitPriceMinor, netLineForeignMinor: input.netForeignMinor },
    customsBase: base, taxes: taxes.filter((r) => r.treatment !== 'excluded'), fees: fees.filter(inCost),
    outside: [...taxes, ...fees].filter((r) => r.treatment === 'excluded' || (recoverable(r) && fees.includes(r))),
    totals: { duties: both(taxes, (r) => r.treatment !== 'excluded'), dutiesRecoverable: both(taxes, recoverable), dutiesIncorporated, fees: feesIncorporated, recoverable: recoverableTotal,
      costHt: { lineMinor: input.totalMinor, unitMinor: input.unitMinor }, costTtc: { lineMinor: input.totalMinor + recoverableTotal.lineMinor, unitMinor: per(input.totalMinor + recoverableTotal.lineMinor) } },
    unitRoundingMinor: input.unitMinor - shown,
  };
}
