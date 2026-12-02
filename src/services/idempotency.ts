/**
 * Rejeu d'une demande : le client fournit une clé (en-tête `Idempotency-Key`). La clé est écrite dans la même transaction que le
 * document ; un rejeu renvoie le document déjà créé, une clé réutilisée pour une autre demande est refusée.
 */
import crypto from 'node:crypto';
import type { ClientSession, Types } from 'mongoose';
import type { Request } from 'express';
import { IdempotencyKey } from '../models/logistics.model.js';
import { AppError } from '../utils/errors.js';
import { withTransaction } from '../utils/transaction.js';

type Id = Types.ObjectId;
export interface Idem { key: string; body: unknown }
export function idemOf(req: Request): Idem | undefined {
  const key = req.header('Idempotency-Key')?.trim();
  if (!key) return undefined;
  if (!/^[\w.:-]{8,100}$/.test(key)) throw AppError.badRequest('En-tête Idempotency-Key invalide (8 à 100 caractères alphanumériques)');
  return { key, body: req.body };
}
/** Exécute `fn` en transaction une seule fois par clé ; `replayed` indique qu'aucune nouvelle écriture n'a eu lieu. */
export async function once(companyId: Id, scope: string, idem: Idem | undefined, fn: (session: ClientSession) => Promise<Id>): Promise<{ id: Id; replayed: boolean }> {
  if (!idem) return { id: await withTransaction(fn), replayed: false };
  const hash = crypto.createHash('sha256').update(JSON.stringify(idem.body ?? null)).digest('hex');
  const previous = async () => {
    const found = await IdempotencyKey.findOne({ companyId, scope, key: idem.key }).lean();
    if (!found) return null;
    if (found.hash !== hash) throw new AppError(409, 'Clé de demande déjà utilisée pour un autre contenu', 'IDEMPOTENCY_MISMATCH');
    return { id: found.resourceId as Id, replayed: true };
  };
  const before = await previous(); if (before) return before;
  try {
    return { id: await withTransaction(async (session) => { const id = await fn(session); await IdempotencyKey.create([{ companyId, scope, key: idem.key, hash, resourceId: id }], { session }); return id; }), replayed: false };
  } catch (e) {
    const done = await previous(); // la même demande a abouti en parallèle
    if (done) return done;
    throw e;
  }
}
