/**
 * Onglet « Calcul de dédouanement » : saisie, aperçu, enregistrement et confirmation. La confirmation alimente le moteur de
 * frais existant ; elle ne crée aucune dette, aucun paiement, aucune dépense ni mouvement de stock.
 */
import { z } from 'zod';
import type { ClientSession, Types } from 'mongoose';
import { ImportFile, PurchaseInvoice } from '../../models/logistics.model.js';
import { User } from '../../models/user.model.js';
import { AppError } from '../../utils/errors.js';
import { objectId } from '../../utils/pagination.js';
import { withTransaction } from '../../utils/transaction.js';
import { once, type Idem } from '../../services/idempotency.js';
import { allocateProportional } from '../../services/calculation.service.js';
import { currencies, toBase } from '../purchases/purchase.money.js';
import { dossier } from './dossier.service.js';
import { storeTotals, type Charge, type Dossier } from './dossier.state.js';
import { customsState, isFrozen, type CustomsState } from './customs.state.js';
import { computeCustoms, TAXES, TAX_LABELS, type Tax, type Taxes } from './customs.calc.js';
import { FEE_LABELS, type FeeCategory } from './landed.calc.js';

type Id = Types.ObjectId;
const amount = z.number().int().min(0).max(1e15);
const pct = z.number().min(0).max(1000).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, '2 décimales maximum');
const shape = {
  revision: z.number().int().min(0).optional(),
  totalValueMinor: amount.nullable().optional(), totalForeignMinor: amount.nullable().optional(), customsRate: z.number().gt(0).max(1e6).nullable().optional(), rpdMinimumMinor: amount.nullable().optional(),
  declarationNumber: z.string().trim().max(80).optional(), declarationDate: z.coerce.date().nullable().optional(),
  lines: z.array(z.object({ lineId: objectId, position: z.number().int().min(1).max(999).nullable().optional(), amountMinor: amount.nullable().optional(),
    ddPct: pct.nullable().optional(), fodecPct: pct.nullable().optional(), tvaPct: pct.nullable().optional(), rpdPct: pct.nullable().optional() }).strict()).max(300).optional(),
  /** Montants réels de la déclaration ou de la quittance, quand ils diffèrent du calcul. */
  declared: z.object({ dd: amount.nullable().optional(), fodec: amount.nullable().optional(), tva: amount.nullable().optional(), rpd: amount.nullable().optional() }).strict().optional(),
  reason: z.string().trim().max(500).optional(),
};
export const customsBody = z.object(shape).strict();
export const confirmBody = z.object({ ...shape, vatTreatment: z.enum(['recoverable', 'capitalized']).optional(), acknowledge: z.array(z.string().max(60)).max(20).default([]) }).strict();
export type CustomsBody = z.infer<typeof customsBody>;

const FEE_OF: Record<Tax, FeeCategory> = { dd: 'customs_duty', fodec: 'tax', tva: 'vat', rpd: 'customs_fees' };
const DUTY_TYPES: string[] = Object.values(FEE_OF);
const userName = async (userId: Id, session: ClientSession) => (await User.findById(userId).session(session).select('name').lean())?.name ?? '';

type Doc = Awaited<ReturnType<typeof dossier>>;
/** Applique la saisie au document (sans l'enregistrer). Un champ absent est conservé, `null` revient à la valeur par défaut. */
function apply(f: Doc, b: CustomsBody) {
  const set = (path: string, v: unknown) => { if (v !== undefined) f.set(path, v === null ? undefined : v); };
  for (const k of ['totalValueMinor', 'totalForeignMinor', 'customsRate', 'rpdMinimumMinor'] as const) set(`customsCalc.${k}`, b[k]);
  for (const t of TAXES) set(`customsCalc.declared.${t}`, b.declared?.[t]);
  set('customsCalc.reason', b.reason);
  set('customsInfo.declarationNumber', b.declarationNumber); set('customsInfo.declarationDate', b.declarationDate);
  for (const x of b.lines ?? []) {
    const i = f.lines.findIndex((l) => String((l as unknown as { _id: Id })._id) === x.lineId);
    if (i < 0) throw AppError.badRequest('Ligne inconnue dans ce dossier');
    set(`lines.${i}.customs.position`, x.position); set(`lines.${i}.customs.amountMinor`, x.amountMinor);
    set(`lines.${i}.customs.ddPct`, x.ddPct); set(`lines.${i}.customs.fodecPct`, x.fodecPct); set(`lines.${i}.customs.vatPct`, x.tvaPct); set(`lines.${i}.customs.rpdPct`, x.rpdPct);
  }
}
async function open(companyId: Id, id: string, revision: number | undefined, session?: ClientSession) {
  const f = await dossier(companyId, id, session);
  if (isFrozen(f)) throw new AppError(409, 'Dossier finalisé ou annulé : son calcul douanier est figé', 'DOSSIER_FROZEN');
  if (revision !== undefined && revision !== (f.revision ?? 0)) throw new AppError(409, 'Le dossier a été modifié entre-temps : rechargez-le avant d’enregistrer', 'STALE_REVISION');
  return f;
}
const lean = (f: Doc) => f.toObject() as unknown as Dossier;

/** Simulation « tableur » : base douanière + droits + quote-parts du magasinage et du transitaire. Aucun effet sur le stock. */
function simulate(f: Dossier, r: CustomsState['result']) {
  const fees = (type: string) => (f.charges as unknown as Charge[]).filter((c) => c.type === type && (c.treatment ?? 'capitalized') === 'capitalized').reduce((a, c) => a + (c.amountBaseMinor ?? 0), 0);
  const shares = (total: number) => (total > 0 && r.totals.baseMinor ? allocateProportional(total, [...r.lines.map((l) => l.baseMinor ?? 0), r.unallocatedBaseMinor]).slice(0, r.lines.length) : r.lines.map(() => 0));
  const storage = shares(fees('storage')); const forwarder = shares(fees('forwarder'));
  const lines = r.lines.map((l, i) => { const costExclVat = l.total === null ? null : l.baseMinor! + l.dd! + l.fodec! + l.rpd! + storage[i]! + forwarder[i]!;
    return { lineId: l.key, reference: l.label, baseMinor: l.baseMinor, storageMinor: storage[i]!, forwarderMinor: forwarder[i]!, costExclVatMinor: costExclVat, costInclVatMinor: costExclVat === null ? null : costExclVat + l.tva! }; });
  const sim = (k: 'storageMinor' | 'forwarderMinor' | 'costExclVatMinor' | 'costInclVatMinor') => lines.reduce((a, x) => a + (x[k] ?? 0), 0);
  return { lines, totals: { storageMinor: sim('storageMinor'), forwarderMinor: sim('forwarderMinor'), costExclVatMinor: sim('costExclVatMinor'), costInclVatMinor: sim('costInclVatMinor') } };
}

/**
 * Tant que la valeur en douane n'est pas saisie : mêmes taux et même calcul, sur le montant facturé converti au taux comptable
 * du dossier. Affichage seul : jamais enregistré, jamais confirmé, sans effet sur les frais ni sur le coût de revient.
 */
async function estimateOf(companyId: Id, f: Dossier, s: CustomsState, session?: ClientSession) {
  if (s.totalValueMinor !== null || isFrozen(f) || !(f.exchangeRate > 0) || !s.result.totalForeignMinor) return null;
  const valueMinor = toBase(await currencies(companyId, session), s.result.totalForeignMinor, f.currency, f.exchangeRate);
  if (!valueMinor) return null;
  const e = computeCustoms(s.result.lines, valueMinor, s.totalForeignOverride, s.rpdMinimumMinor);
  return { valueMinor, totals: e.totals, simulation: simulate(f, e), lines: Object.fromEntries(e.lines.map((l) => [l.key, { baseMinor: l.baseMinor, ddMinor: l.dd, fodecMinor: l.fodec, tvaMinor: l.tva, rpdMinor: l.rpd, totalMinor: l.total }])) };
}

async function dto(companyId: Id, f: Dossier, s: CustomsState, session?: ClientSession) {
  const invoice = f.sourceInvoiceId ? await PurchaseInvoice.findOne({ _id: f.sourceInvoiceId, companyId }).session(session ?? null).lean() : null;
  const r = s.result; const confirmed = (f.customsCalc?.confirmed ?? null) as null | { at: Date; userName: string; hash: string; vatTreatment: string; calculated: Taxes; amounts: Taxes; reason: string | null };
  const stale = !!confirmed && confirmed.hash !== s.hash;
  const status = !r.complete ? 'incomplete' : confirmed && !stale ? 'confirmed' : stale || r.issues.length ? 'to_check' : 'computed';
  const simulation = simulate(f, r);
  const existing = (f.charges as unknown as Charge[]).filter((c) => DUTY_TYPES.includes(c.type) && c.source?.kind !== 'customs_calc');
  return {
    revision: f.revision ?? 0, status, frozen: isFrozen(f), complete: r.complete,
    header: { number: f.number, supplier: f.supplier?.name ?? '', currency: f.currency, invoiceId: invoice ? String(invoice._id) : null, invoiceNumber: invoice?.number ?? null, supplierInvoiceNumber: invoice?.supplierInvoiceNumber ?? null, invoiceDate: invoice?.invoiceDate ?? null,
      invoiceHtMinor: invoice?.totals.totalHtMinor ?? null, accountingRate: f.exchangeRate, declarationNumber: f.customsInfo?.declarationNumber ?? null, declarationDate: f.customsInfo?.declarationDate ?? null, positions: r.positions },
    inputs: { totalValueMinor: s.totalValueMinor, totalForeignMinor: s.totalForeignOverride, customsRate: f.customsCalc?.customsRate ?? null, rpdMinimumMinor: s.rpdMinimumMinor, declared: s.declared, reason: f.customsCalc?.reason ?? null },
    linesForeignMinor: r.linesForeignMinor, totalForeignMinor: r.totalForeignMinor, unallocatedBaseMinor: r.unallocatedBaseMinor,
    lines: r.lines.map((l, i) => ({ ...s.lines[i]!, position: l.position, amountMinor: l.amountMinor, ddPct: l.ddPct, fodecPct: l.fodecPct, tvaPct: l.tvaPct, rpdPct: l.rpdPct, baseMinor: l.baseMinor, ddMinor: l.dd, fodecMinor: l.fodec, tvaMinor: l.tva, rpdMinor: l.rpd, totalMinor: l.total })),
    totals: r.totals, estimate: await estimateOf(companyId, f, s, session),
    comparison: TAXES.map((t) => ({ key: t, label: TAX_LABELS[t], calculatedMinor: r.totals[t], declaredMinor: s.declared[t] ?? null, gapMinor: s.declared[t] === undefined ? null : s.declared[t]! - r.totals[t] })),
    simulation,
    issues: [...r.issues, ...(stale ? [{ code: 'STALE', message: 'Calcul modifié depuis sa confirmation : confirmez à nouveau pour mettre à jour les frais' }] : [])],
    existingFees: existing.map((c) => ({ id: String(c._id), label: c.label || FEE_LABELS[c.type as FeeCategory], amountBaseMinor: c.amountBaseMinor ?? 0 })),
    confirmation: confirmed ? { at: confirmed.at, userName: confirmed.userName, vatTreatment: confirmed.vatTreatment, calculated: confirmed.calculated, amounts: confirmed.amounts, reason: confirmed.reason, stale } : null,
  };
}

export async function view(companyId: Id, id: string) {
  const f = lean(await dossier(companyId, id)); return dto(companyId, f, await customsState(companyId, f));
}
/** Aperçu pendant la saisie : le même calcul que l'enregistrement, rien n'est écrit. */
export async function preview(companyId: Id, id: string, b: CustomsBody) {
  const f = await open(companyId, id, undefined); apply(f, b);
  return dto(companyId, lean(f), await customsState(companyId, lean(f)));
}
export async function save(companyId: Id, id: string, b: CustomsBody) {
  return withTransaction(async (session) => {
    const f = await open(companyId, id, b.revision, session); apply(f, b); f.set('customsCalc.savedAt', new Date()); f.revision = (f.revision ?? 0) + 1;
    await f.save({ session }); await storeTotals(companyId, f._id, session);
    const after = lean(await dossier(companyId, id, session)); return dto(companyId, after, await customsState(companyId, after, session), session);
  });
}

export async function confirm(companyId: Id, userId: Id, id: string, b: z.infer<typeof confirmBody>, idem?: Idem) {
  const r = await once(companyId, `import-customs:${id}`, idem, async (session) => {
    const f = await open(companyId, id, b.revision, session); apply(f, b);
    const s = await customsState(companyId, lean(f), session); const res = s.result;
    if (!res.complete) throw new AppError(422, `Calcul incomplet : ${res.issues[0]?.message ?? 'complétez les données'}`, 'CUSTOMS_INCOMPLETE', { issues: res.issues });
    const calculated = Object.fromEntries(TAXES.map((t) => [t, res.totals[t]])) as Taxes;
    const amounts = Object.fromEntries(TAXES.map((t) => [t, s.declared[t] ?? res.totals[t]])) as Taxes;
    const changed = TAXES.filter((t) => amounts[t] !== calculated[t]);
    const reason = f.customsCalc?.reason ?? null;
    if (changed.length && !reason) throw new AppError(422, `Montant réel différent du calcul (${changed.map((t) => TAX_LABELS[t]).join(', ')}) : indiquez le motif`, 'REASON_REQUIRED');
    if (amounts.tva && !b.vatTreatment) throw new AppError(422, 'TVA à l’importation : indiquez si elle est récupérable ou incorporée au coût', 'TREATMENT_REQUIRED');
    const charges = f.charges as unknown as Charge[];
    const warnings = [...res.issues.filter((x) => x.code !== 'NO_VALUE')];
    if (charges.some((c) => DUTY_TYPES.includes(c.type) && c.source?.kind !== 'customs_calc')) warnings.push({ code: 'EXISTING_DUTY_FEES', message: 'Des droits ou taxes sont déjà saisis dans les frais : vérifiez qu’ils ne font pas double emploi' });
    const missing = warnings.filter((w) => !b.acknowledge.includes(w.code));
    if (missing.length) throw new AppError(422, 'Confirmez les points signalés', 'WARNINGS_NOT_ACKNOWLEDGED', { warnings: missing });
    if (charges.some((c) => c.source?.kind === 'customs_calc' && c.version)) throw new AppError(409, 'Ces droits sont déjà figés dans un coût de revient', 'FEE_LOCKED');

    // Les taux et montants réellement utilisés sont figés sur le dossier : la fiche article peut changer ensuite
    res.lines.forEach((l, i) => { for (const [k, v] of [['position', l.position], ['ddPct', l.ddPct], ['fodecPct', l.fodecPct], ['vatPct', l.tvaPct], ['rpdPct', l.rpdPct]] as const) f.set(`lines.${i}.customs.${k}`, v); });
    f.set('customsCalc.rpdMinimumMinor', s.rpdMinimumMinor);
    const c = await currencies(companyId, session); const now = new Date(); const number = f.customsInfo?.declarationNumber ?? null;
    const productIds = s.lines.map((l) => l.productId);
    const fees = TAXES.filter((t) => amounts[t] > 0).map((t) => {
      // Le montant retenu (calculé ou réel) suit les lignes qui le génèrent
      const own = res.lines.map((l) => l[t]!); const parts = allocateProportional(amounts[t], own.some((x) => x > 0) ? own : res.lines.map((l) => l.baseMinor!));
      const byProduct = new Map<string, number>(); parts.forEach((p, i) => byProduct.set(productIds[i]!, (byProduct.get(productIds[i]!) ?? 0) + p));
      return { type: FEE_OF[t], label: `${TAX_LABELS[t]} — calcul de dédouanement`, amountMinor: amounts[t], currency: c.base, exchangeRate: 1, rateDate: now, amountBaseMinor: amounts[t], date: f.customsInfo?.declarationDate ?? now, allocation: 'manual',
        manual: [...byProduct].filter(([, v]) => v).map(([productId, amountMinor]) => ({ productId, amountMinor })),
        manualLines: parts.map((amountMinor, i) => ({ lineId: res.lines[i]!.key, productId: productIds[i]!, amountMinor })).filter((x) => x.amountMinor), treatment: t === 'tva' ? b.vatTreatment : 'capitalized', source: { kind: 'customs_calc', number: number ?? undefined, label: 'Calcul de dédouanement' }, createdBy: userId };
    });
    f.set('charges', [...charges.filter((x) => x.source?.kind !== 'customs_calc'), ...fees]);
    f.set('customsCalc.confirmed', { at: now, userId: String(userId), userName: await userName(userId, session), hash: s.hash, vatTreatment: b.vatTreatment ?? null, calculated, amounts, reason: changed.length ? reason : null,
      rpdMinimumMinor: s.rpdMinimumMinor, totalValueMinor: s.totalValueMinor, totalForeignMinor: res.totalForeignMinor, customsRate: f.customsCalc?.customsRate ?? null, declarationNumber: number, lines: res.lines });
    f.set('customsCalc.savedAt', now); f.revision = (f.revision ?? 0) + 1;
    await f.save({ session }); await storeTotals(companyId, f._id, session);
    return f._id;
  });
  return { replayed: r.replayed, view: await view(companyId, id) };
}
