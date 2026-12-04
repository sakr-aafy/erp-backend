/**
 * Devises des achats : conversion vers la devise de base et valeurs comptables. Montants en plus petite unité de LEUR devise.
 * Le taux est toujours celui saisi pour l'opération (ou le taux enregistré du jour) : jamais le taux estimatif de la fiche article.
 */
import type { ClientSession, Types } from 'mongoose';
import { Setting } from '../../models/setting.model.js';
import { AppError } from '../../utils/errors.js';
import { toBaseMinor } from '../imports/import.calc.js';
import { resolveRate } from '../imports/import.service.js';

type Id = Types.ObjectId;
export interface Currencies { base: string; decimals: (code: string) => number; assert: (code: string) => void }
export async function currencies(companyId: Id, session?: ClientSession): Promise<Currencies> {
  const s = await Setting.findOne({ companyId }).session(session ?? null).lean();
  const base = s?.baseCurrency ?? 'TND';
  const find = (code: string) => s?.currencies.find((c) => c.code === code);
  return {
    base,
    decimals: (code) => find(code)?.decimals ?? (code === base ? 3 : 2),
    assert: (code) => { if (code !== base && !find(code)) throw new AppError(400, `Devise « ${code} » non configurée dans les paramètres`, 'UNKNOWN_CURRENCY'); },
  };
}
/** Taux à 6 décimales ; 1 pour la devise de base ; obligatoire pour une devise étrangère. */
export function rateFor(c: Currencies, currency: string, rate: number | null | undefined, label: string): number {
  if (currency === c.base) { if (rate !== undefined && rate !== null && rate !== 1) throw AppError.badRequest(`Aucun taux de change pour un montant en ${c.base}`); return 1; }
  if (!rate || !(rate > 0)) throw new AppError(422, `Saisissez le taux de change ${currency} → ${c.base} ${label}`, 'EXCHANGE_RATE_REQUIRED');
  return Math.round(rate * 1e6) / 1e6;
}
/**
 * Taux d'un document d'achat (réception, facture) : jamais saisi à l'écran, seul le paiement porte un taux saisi. Sans taux fourni,
 * dernier taux de la page « Taux de change » à la date du document ; 1 pour la devise de base.
 */
export async function documentRate(companyId: Id, c: Currencies, currency: string, given: number | null | undefined, date: Date, session?: ClientSession): Promise<number> {
  if (currency === c.base || given) return rateFor(c, currency, given, '');
  try { return rateFor(c, currency, (await resolveRate(companyId, currency, date, session)).rate, ''); }
  catch (e) {
    if (!(e instanceof AppError)) throw e;
    throw new AppError(422, `Aucun taux ${currency} → ${c.base} enregistré au ${date.toISOString().slice(0, 10).split('-').reverse().join('/')} ou avant : ajoutez-le dans Achats › Taux de change`, 'EXCHANGE_RATE_REQUIRED');
  }
}
export const toBase = (c: Currencies, amountMinor: number, currency: string, rate: number): number => (currency === c.base ? amountMinor : toBaseMinor(amountMinor, rate, c.decimals(currency), c.decimals(c.base)));
/** amount × num / den, arrondi au plus proche, sur des entiers (montants positifs). */
export const share = (amount: number, num: number, den: number): number => (den === 0 ? 0 : Number((BigInt(amount) * BigInt(num) * 2n + BigInt(den)) / (BigInt(den) * 2n)));
/** Part d'un montant pour `qty` unités sur `total`, la dernière fraction emportant le reliquat (aucune dérive d'arrondi). */
export function portion(amount: number, alreadyAmount: number, alreadyQty: number, qty: number, total: number): number {
  if (alreadyQty + qty >= total - 1e-9) return amount - alreadyAmount;
  return share(amount, Math.round(qty * 1000), Math.round(total * 1000));
}

interface Valued { currency?: string | null | undefined; totals: { totalTtcMinor?: number | null | undefined; totalHtMinor?: number | null | undefined; totalVatMinor?: number | null | undefined }; base?: { totalTtcMinor?: number | null | undefined; totalHtMinor?: number | null | undefined; totalVatMinor?: number | null | undefined } | null | undefined; paidMinor?: number | null | undefined; settledBaseMinor?: number | null | undefined }
/** Valeurs d'une facture d'achat, y compris antérieure aux devises (alors exprimée en devise de base). */
export const ttcOf = (i: Valued): number => i.totals.totalTtcMinor ?? 0;
export const openOf = (i: Valued): number => ttcOf(i) - (i.paidMinor ?? 0);
export const baseTtcOf = (i: Valued): number => i.base?.totalTtcMinor ?? ttcOf(i);
export const baseHtOf = (i: Valued): number => i.base?.totalHtMinor ?? i.totals.totalHtMinor ?? 0;
export const settledBaseOf = (i: Valued): number => i.settledBaseMinor ?? i.paidMinor ?? 0;
/** Dette restante en devise de base, au taux comptable de la facture. */
export const openBaseOf = (i: Valued): number => baseTtcOf(i) - settledBaseOf(i);
/** Expressions MongoDB équivalentes (rapports, agrégations). */
export const MONGO = {
  baseTtc: { $ifNull: ['$base.totalTtcMinor', '$totals.totalTtcMinor'] }, baseHt: { $ifNull: ['$base.totalHtMinor', '$totals.totalHtMinor'] }, baseVat: { $ifNull: ['$base.totalVatMinor', '$totals.totalVatMinor'] },
  settledBase: { $ifNull: ['$settledBaseMinor', { $ifNull: ['$paidMinor', 0] }] },
};
