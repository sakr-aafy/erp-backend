import { Schema, model, type InferSchemaType } from 'mongoose';

const oid = (ref: string, required = false) => ({ type: Schema.Types.ObjectId, ref, required });
const company = oid('Company', true);

/**
 * Instantané d'un coût de revient finalisé (version 1) puis de chaque régularisation de frais tardifs. Jamais modifié :
 * il conserve les valeurs, les frais, les méthodes de répartition, l'auteur et les anomalies acceptées.
 */
const finalizationSchema = new Schema({
  companyId: company, importFileId: oid('ImportFile', true), version: { type: Number, required: true }, kind: { type: String, enum: ['final', 'adjustment'], required: true },
  userId: oid('User'), userName: String, note: String,
  /** Anomalies non bloquantes acceptées explicitement. */
  acknowledged: [new Schema({ code: String, message: String }, { _id: false })],
  lines: { type: [Schema.Types.Mixed], default: [] }, fees: { type: [Schema.Types.Mixed], default: [] }, totals: Schema.Types.Mixed, customs: Schema.Types.Mixed,
  /** Écarts de valorisation de cette version : part ajoutée au stock et part des unités déjà sorties. */
  appliedMinor: { type: Number, default: 0 }, varianceMinor: { type: Number, default: 0 },
}, { timestamps: { createdAt: true, updatedAt: false } });
finalizationSchema.index({ companyId: 1, importFileId: 1, version: 1 }, { unique: true });
export type FinalizationDoc = InferSchemaType<typeof finalizationSchema>;
export const ImportFinalization = model('ImportFinalization', finalizationSchema);

// ---- Fiche machine : documents techniques et photos (fichiers dans GridFS « machineFiles ») ----
export const MACHINE_DOC_TYPES = ['photo', 'datasheet', 'manual', 'certificate', 'warranty', 'invoice', 'other'] as const;
const machineDocumentSchema = new Schema({
  companyId: company, serialId: oid('ProductSerial', true), type: { type: String, enum: MACHINE_DOC_TYPES, required: true }, description: { type: String, trim: true },
  originalName: { type: String, required: true }, fileId: { type: Schema.Types.ObjectId, required: true }, mime: String, size: { type: Number, default: 0 }, uploadedBy: oid('User'), uploadedByName: String,
}, { timestamps: true });
machineDocumentSchema.index({ companyId: 1, serialId: 1, createdAt: -1 });
export const MachineDocument = model('MachineDocument', machineDocumentSchema);
