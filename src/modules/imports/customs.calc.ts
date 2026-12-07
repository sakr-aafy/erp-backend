/**
 * Calcul de dédouanement (pur, en unités entières : millimes pour le dinar, centimes pour la devise).
 *
 *   base  = montant de la ligne en devise × valeur en douane totale / total facturé en devise
 *   DD    = base × taux DD            FODEC = base × taux FODEC
 *   TVA   = (base + DD + FODEC) × taux TVA
 *   RPD   = MAX(minimum ; (DD + FODEC + TVA) × taux RPD), UNE fois par position douanière
 *
 * Un taux absent n'est jamais lu comme 0 % : la ligne reste « à compléter ». Aucun écart n'est corrigé en silence.
 */
import { allocateProportional, pctOf, proportion } from '../../services/calculation.service.js';

export const TAXES = ['dd', 'fodec', 'tva', 'rpd'] as const;
export type Tax = (typeof TAXES)[number];
export type Taxes = Record<Tax, number>;
export const TAX_LABELS: Record<Tax, string> = { dd: 'Droits de douane (DD)', fodec: 'FODEC', tva: 'TVA à l’importation', rpd: 'RPD' };
export const DEFAULT_RPD_MINIMUM = 20; // en dinars

export interface CustomsInput { key: string; label: string; position: number; amountMinor: number; ddPct: number | null; fodecPct: number | null; tvaPct: number | null; rpdPct: number | null }
export interface CustomsOut extends CustomsInput { baseMinor: number | null; dd: number | null; fodec: number | null; tva: number | null; rpd: number | null; total: number | null }
export interface CustomsIssue { code: string; message: string }
export interface CustomsResult {
  lines: CustomsOut[]; issues: CustomsIssue[]; complete: boolean; positions: number;
  /** Somme des montants retenus sur les lignes et total facturé utilisé comme dénominateur (devise). */
  linesForeignMinor: number; totalForeignMinor: number;
  /** Part de la valeur en douane qu'aucune ligne ne porte (total facturé supérieur à la somme des lignes). */
  unallocatedBaseMinor: number;
  totals: Taxes & { baseMinor: number; total: number; totalExclVat: number };
}

const sum = (a: number[]) => a.reduce((s, x) => s + x, 0);

export function computeCustoms(input: CustomsInput[], totalValueMinor: number | null, totalForeignOverride: number | null, rpdMinimumMinor: number): CustomsResult {
  const issues: CustomsIssue[] = [];
  const linesForeignMinor = sum(input.map((l) => l.amountMinor)); const totalForeignMinor = totalForeignOverride ?? linesForeignMinor;
  let bases: (number | null)[] = input.map(() => null); let unallocatedBaseMinor = 0;
  if (!totalValueMinor) issues.push({ code: 'NO_VALUE', message: 'Valeur en douane totale non renseignée' });
  else if (!totalForeignMinor || !linesForeignMinor) issues.push({ code: 'NO_AMOUNT', message: 'Aucun montant en devise : la valeur en douane ne peut pas être répartie' });
  else {
    const rest = totalForeignMinor - linesForeignMinor;
    // La somme des bases égale exactement la valeur en douane (plus fort reste), sauf écart signalé ci-dessous
    const parts = allocateProportional(rest < 0 ? proportion(totalValueMinor, linesForeignMinor, totalForeignMinor) : totalValueMinor, [...input.map((l) => l.amountMinor), Math.max(0, rest)]);
    unallocatedBaseMinor = parts.pop()!; bases = parts;
    if (rest > 0) issues.push({ code: 'UNALLOCATED', message: 'Le total facturé dépasse la somme des lignes : une partie de la valeur en douane n’est portée par aucun article' });
    if (rest < 0) issues.push({ code: 'OVERALLOCATED', message: 'La somme des lignes dépasse le total facturé saisi : les bases dépassent la valeur en douane' });
  }
  const lines: CustomsOut[] = input.map((l, i) => {
    const baseMinor = bases[i]!;
    const ok = baseMinor !== null && l.ddPct !== null && l.fodecPct !== null && l.tvaPct !== null && l.rpdPct !== null;
    const dd = ok ? pctOf(baseMinor, l.ddPct!) : null; const fodec = ok ? pctOf(baseMinor, l.fodecPct!) : null;
    const tva = ok ? pctOf(baseMinor + dd! + fodec!, l.tvaPct!) : null;
    return { ...l, baseMinor, dd, fodec, tva, rpd: null, total: null };
  });
  const missing = input.filter((l) => l.ddPct === null || l.fodecPct === null || l.tvaPct === null || l.rpdPct === null).map((l) => l.label);
  if (missing.length) issues.push({ code: 'MISSING_RATE', message: `Taux non renseigné (0 % se saisit explicitement) : ${missing.join(', ')}` });
  const free = input.filter((l) => !l.amountMinor).map((l) => l.label);
  if (free.length) issues.push({ code: 'NO_CUSTOMS_AMOUNT', message: `Ligne sans valeur (gratuite) : ${free.join(', ')} — saisissez la valeur retenue par la douane, le cas échéant` });

  const positions = [...new Set(lines.map((l) => l.position))];
  for (const position of positions) {
    const group = lines.filter((l) => l.position === position);
    if (group.some((l) => l.dd === null)) continue;
    if (['ddPct', 'fodecPct', 'tvaPct', 'rpdPct'].some((k) => new Set(group.map((l) => l[k as 'ddPct'])).size > 1)) issues.push({ code: `MIXED_RATES:${position}`, message: `Position ${position} : ses lignes portent des taux différents` });
    const taxes = group.map((l) => l.dd! + l.fodec! + l.tva!);
    // Aucune valeur en douane sur toute la position : aucun minimum n'est perçu
    const due = sum(group.map((l) => l.baseMinor!)) ? Math.max(rpdMinimumMinor, sum(group.map((l, i) => pctOf(taxes[i]!, l.rpdPct!)))) : 0;
    const weights = sum(taxes) ? taxes : group.map((l) => l.baseMinor!);
    const shares = due ? allocateProportional(due, weights) : group.map(() => 0);
    group.forEach((l, i) => { l.rpd = shares[i]!; l.total = l.dd! + l.fodec! + l.tva! + l.rpd; });
  }
  const t = (k: 'baseMinor' | 'dd' | 'fodec' | 'tva' | 'rpd') => sum(lines.map((l) => l[k] ?? 0));
  const totals = { baseMinor: t('baseMinor'), dd: t('dd'), fodec: t('fodec'), tva: t('tva'), rpd: t('rpd'), total: 0, totalExclVat: 0 };
  totals.totalExclVat = totals.dd + totals.fodec + totals.rpd; totals.total = totals.totalExclVat + totals.tva;
  return { lines, issues, complete: !!lines.length && lines.every((l) => l.total !== null), positions: positions.length, linesForeignMinor, totalForeignMinor, unallocatedBaseMinor, totals };
}
