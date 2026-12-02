import type { Request, Response } from 'express';
import { Setting } from '../../models/setting.model.js';
import { TreasuryAccount } from '../../models/finance.model.js';
import { vatCatalog } from '../../services/fiscal.service.js';
import { audit } from '../../services/audit.service.js';
import { estimateRatesOf } from '../products/estimate-rate.js';
import { AppError } from '../../utils/errors.js';

export async function get(req: Request, res: Response) {
  const s = await Setting.findOneAndUpdate({ companyId: req.auth!.companyId }, { $setOnInsert: { companyId: req.auth!.companyId } }, { upsert: true, returnDocument: 'after' }).lean();
  res.json(s);
}
export async function update(req: Request, res: Response) {
  const { supplierBlockThresholdMinor, documentBankAccountId, ...rest } = req.body as { supplierBlockThresholdMinor?: number | null; documentBankAccountId?: string | null };
  if (documentBankAccountId && !(await TreasuryAccount.exists({ _id: documentBankAccountId, companyId: req.auth!.companyId, type: 'bank', isActive: true }))) throw AppError.badRequest('Compte bancaire introuvable ou inactif');
  const update: Record<string, unknown> = { $set: { ...rest, ...(typeof supplierBlockThresholdMinor === 'number' && { supplierBlockThresholdMinor }), ...(documentBankAccountId && { documentBankAccountId }) } };
  // null = retirer le réglage
  const unset = { ...(supplierBlockThresholdMinor === null && { supplierBlockThresholdMinor: 1 }), ...(documentBankAccountId === null && { documentBankAccountId: 1 }) };
  if (Object.keys(unset).length) update.$unset = unset;
  const s = await Setting.findOneAndUpdate({ companyId: req.auth!.companyId }, update, { returnDocument: 'after', upsert: true, runValidators: true }).lean();
  await audit(req, { action: 'update', resource: 'settings', resourceId: s._id, meta: { fields: Object.keys(req.body) } });
  res.json(s);
}

/** Comptes bancaires proposés pour le pied de page : coordonnées uniquement, jamais de solde. */
export async function bankAccounts(req: Request, res: Response) {
  const list = await TreasuryAccount.find({ companyId: req.auth!.companyId, type: 'bank', isActive: true }).select('name bankName rib iban bic').sort({ code: 1 }).lean();
  res.json(list.map((a) => ({ id: a._id.toString(), name: a.name, bankName: a.bankName ?? null, rib: a.rib ?? null, iban: a.iban ?? null, bic: a.bic ?? null })));
}

export async function reference(req: Request, res: Response) {
  const s = await Setting.findOne({ companyId: req.auth!.companyId }).lean();
  const base = s?.currencies.find((c) => c.code === s.baseCurrency);
  res.json({
    baseCurrency: s?.baseCurrency ?? 'TND', baseDecimals: base?.decimals ?? 3, baseSymbol: base?.symbol ?? null,
    currencies: s?.currencies ?? [], vatRates: await vatCatalog(req.auth!.companyId), estimateRates: estimateRatesOf(s),
  });
}


export async function updateEstimateRate(req: Request, res: Response) {
  const companyId = req.auth!.companyId; const { currency, rate } = req.body as { currency: string; rate: number };
  const current = await Setting.findOne({ companyId }).lean();
  const rates = estimateRatesOf(current); const target = rates.find((r) => r.currency === currency && r.targetCurrency === (current?.baseCurrency ?? 'TND'));
  if (!target) throw AppError.badRequest(`Aucun taux estimatif n’est paramétré pour la devise « ${currency} »`);
  const next = rates.map((r) => (r === target ? { ...r, rate, updatedAt: new Date(), updatedBy: req.auth!.userId } : r));
  const s = await Setting.findOneAndUpdate({ companyId }, { $set: { estimateRates: next } }, { returnDocument: 'after', upsert: true, runValidators: true }).lean();
  await audit(req, { action: 'update', resource: 'estimate-rate', resourceId: s!._id, meta: { currency, targetCurrency: target.targetCurrency, from: target.rate, to: rate } });
  res.json({ estimateRates: estimateRatesOf(s) });
}
