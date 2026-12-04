import { Schema, model, type InferSchemaType } from 'mongoose';
import { PAYMENT_METHODS } from './sales.model.js';

const oid = (ref: string, required = false) => ({ type: Schema.Types.ObjectId, ref, required });
const company = oid('Company', true);
/** Modes d'un mouvement ou d'un virement : les modes de règlement, plus le dépôt d'espèces en banque. */
export const MOVEMENT_METHODS = [...PAYMENT_METHODS, 'deposit'] as const;

// ---- Trésorerie : comptes (banque / caisse) ----
/** `balanceMinor` = solde courant tenu atomiquement ($inc) ; contrôlé contre ouverture + Σ mouvements. */
const treasuryAccountSchema = new Schema({
  companyId: company, code: { type: String, required: true, trim: true, uppercase: true }, name: { type: String, required: true, trim: true },
  type: { type: String, enum: ['bank', 'cash'], required: true }, bankName: { type: String, trim: true }, iban: { type: String, trim: true },
  /** RIB et code BIC/SWIFT, imprimés au pied des devis et factures du compte choisi. */
  rib: { type: String, trim: true }, bic: { type: String, trim: true },
  /** Code comptable (non inventé : saisi par la société). */
  accountCode: { type: String, trim: true },
  openingBalanceMinor: { type: Number, default: 0 }, balanceMinor: { type: Number, default: 0 },
  allowNegative: { type: Boolean, default: false }, isActive: { type: Boolean, default: true },
  /** Verrou de période : plus aucun mouvement daté ≤ cette date (dernier relevé rapproché). */
  lastReconciledDate: Date, lastReconciledBalanceMinor: Number,
}, { timestamps: true });
treasuryAccountSchema.index({ companyId: 1, code: 1 }, { unique: true });
export type TreasuryAccountDoc = InferSchemaType<typeof treasuryAccountSchema>;
export const TreasuryAccount = model('TreasuryAccount', treasuryAccountSchema);

export const MOVEMENT_KINDS = ['customer_receipt', 'supplier_payment', 'expense', 'transfer', 'adjustment', 'reversal'] as const;
/**
 * Mouvement de trésorerie : IMMUABLE (aucune route de modification ; correction = mouvement inverse `reversalOf`).
 * Seuls les marqueurs posés par le système (`reversedById`, `reconciledAt`, `reconciliationId`) évoluent.
 */
const movementSchema = new Schema({
  companyId: company, accountId: oid('TreasuryAccount', true), direction: { type: String, enum: ['in', 'out'], required: true },
  amountMinor: { type: Number, required: true, min: 1 }, date: { type: Date, required: true },
  kind: { type: String, enum: MOVEMENT_KINDS, required: true }, label: { type: String, required: true },
  source: new Schema({ type: String, id: Schema.Types.ObjectId, number: String }, { _id: false }),
  thirdParty: new Schema({ type: { type: String, enum: ['customer', 'supplier'] }, id: Schema.Types.ObjectId, name: String }, { _id: false }),
  method: { type: String, enum: MOVEMENT_METHODS }, reference: String,
  balanceAfterMinor: Number, reversalOf: oid('TreasuryMovement'), reversedById: oid('TreasuryMovement'),
  reconciledAt: Date, reconciliationId: oid('BankReconciliation'),
  eventKey: { type: String, required: true }, createdBy: oid('User'),
}, { timestamps: true });
movementSchema.index({ companyId: 1, eventKey: 1 }, { unique: true });
movementSchema.index({ companyId: 1, accountId: 1, date: -1, _id: -1 });
movementSchema.index({ companyId: 1, date: -1 }); // rapports : flux par période
movementSchema.index({ companyId: 1, accountId: 1, reconciledAt: 1 });
movementSchema.index({ companyId: 1, 'source.id': 1 });
export type TreasuryMovementDoc = InferSchemaType<typeof movementSchema>;
export const TreasuryMovement = model('TreasuryMovement', movementSchema);

const transferSchema = new Schema({
  companyId: company, number: { type: String, required: true }, fromAccountId: oid('TreasuryAccount', true), toAccountId: oid('TreasuryAccount', true),
  amountMinor: { type: Number, required: true, min: 1 }, date: { type: Date, required: true }, note: String, method: { type: String, enum: MOVEMENT_METHODS }, reference: String,
  status: { type: String, enum: ['active', 'cancelled'], default: 'active' }, cancelledAt: Date, cancelledBy: oid('User'), cancelReason: String, createdBy: oid('User'),
}, { timestamps: true });
transferSchema.index({ companyId: 1, number: 1 }, { unique: true });
transferSchema.index({ companyId: 1, date: -1 });
export type TreasuryTransferDoc = InferSchemaType<typeof transferSchema>;
export const TreasuryTransfer = model('TreasuryTransfer', transferSchema);

/** Ajustement de solde (écart de caisse, erreur de relevé) : jamais de modification directe du solde ; motivé, tracé, annulable par mouvement inverse. */
const adjustmentSchema = new Schema({
  companyId: company, number: { type: String, required: true }, accountId: oid('TreasuryAccount', true), direction: { type: String, enum: ['in', 'out'], required: true },
  amountMinor: { type: Number, required: true, min: 1 }, date: { type: Date, required: true }, reason: { type: String, required: true }, reference: String,
  status: { type: String, enum: ['active', 'cancelled'], default: 'active' }, cancelledAt: Date, cancelledBy: oid('User'), cancelReason: String, createdBy: oid('User'),
}, { timestamps: true });
adjustmentSchema.index({ companyId: 1, number: 1 }, { unique: true });
adjustmentSchema.index({ companyId: 1, date: -1 });
export type TreasuryAdjustmentDoc = InferSchemaType<typeof adjustmentSchema>;
export const TreasuryAdjustment = model('TreasuryAdjustment', adjustmentSchema);

/** Rapprochement validé (définitif : aucune annulation, les mouvements pointés sont verrouillés). */
const reconciliationSchema = new Schema({
  companyId: company, number: { type: String, required: true }, accountId: oid('TreasuryAccount', true), statementDate: { type: Date, required: true },
  statementBalanceMinor: { type: Number, required: true }, previousBalanceMinor: { type: Number, required: true },
  movementIds: [oid('TreasuryMovement')], totalMinor: { type: Number, required: true }, note: String, createdBy: oid('User'),
}, { timestamps: true });
reconciliationSchema.index({ companyId: 1, number: 1 }, { unique: true });
reconciliationSchema.index({ companyId: 1, accountId: 1, statementDate: -1 });
export type ReconciliationDoc = InferSchemaType<typeof reconciliationSchema>;
export const BankReconciliation = model('BankReconciliation', reconciliationSchema);

// ---- Règlements fournisseurs et avances ----
/** Affectations ou imputations non annulées (les annulées restent dans l'historique). */
export const liveAllocations = <T extends { status?: string | null | undefined }>(a: readonly T[] | null | undefined): T[] => (a ?? []).filter((x) => x.status !== 'cancelled');
export const CHEQUE_STATUSES = ['issued', 'deposited', 'cashed', 'rejected', 'cancelled'] as const;
/**
 * Montants : `foreignAmountMinor` en devise du règlement ; `amountMinor` sa contre-valeur en devise de base au taux RÉEL du paiement
 * (hors frais) ; frais bancaires à part. `baseAtInvoiceMinor` : dette éteinte au taux comptable de la facture ; l'écart est le
 * change réalisé (positif = perte). La part non affectée est une avance.
 */
const supplierPaymentSchema = new Schema({
  companyId: company, number: { type: String, required: true }, supplierId: oid('Supplier', true), supplier: new Schema({ name: String }, { _id: false }),
  treasuryAccountId: oid('TreasuryAccount', true), amountMinor: { type: Number, required: true, min: 1 }, method: { type: String, enum: PAYMENT_METHODS, required: true },
  currency: { type: String, uppercase: true }, exchangeRate: Number, foreignAmountMinor: Number, bankFeesMinor: { type: Number, default: 0 },
  /** Dossier d'importation auquel le règlement ou l'avance est rattaché. */
  importDossierId: oid('ImportFile'),
  paidAt: { type: Date, required: true }, reference: String, note: String,
  /** Affectation aux factures d'achat saisie avec le règlement (partiel ou groupé). Annulée : conservée, son montant rejoint l'avance. */
  allocations: [new Schema({ purchaseInvoiceId: oid('PurchaseInvoice', true), number: String, amountMinor: { type: Number, required: true, min: 1 }, baseAtInvoiceMinor: Number, basePaidMinor: Number, fxMinor: Number,
    status: { type: String, enum: ['active', 'cancelled'] }, cancelledAt: Date, cancelledBy: oid('User'), cancelledByName: String, cancelReason: String }, { _id: false })],
  unallocatedMinor: { type: Number, default: 0 }, unallocatedBaseMinor: { type: Number, default: 0 },
  /** Imputations ultérieures de l'avance sur des factures (jamais effacées : annulation tracée). */
  applications: [new Schema({ purchaseInvoiceId: oid('PurchaseInvoice', true), number: String, amountMinor: { type: Number, required: true, min: 1 }, baseAtInvoiceMinor: Number, baseAtAdvanceMinor: Number, fxMinor: Number,
    date: Date, status: { type: String, enum: ['active', 'cancelled'], default: 'active' }, userId: oid('User'), userName: String, cancelledAt: Date, cancelReason: String }, { _id: true, timestamps: { createdAt: true, updatedAt: false } })],
  /** Chèque émis au fournisseur : la banque n'est débitée qu'à l'encaissement. */
  cheque: new Schema({ number: String, bank: String, issueDate: Date, dueDate: Date, depositedAt: Date, cashedAt: Date, status: { type: String, enum: CHEQUE_STATUSES },
    /** Débit réel à l'encaissement (base) : peut différer du montant à l'émission pour un chèque en devise. */
    cashedAmountMinor: Number,
    history: [new Schema({ status: String, date: Date, userId: oid('User'), userName: String, note: String, at: Date }, { _id: false })] }, { _id: false }),
  attachments: [new Schema({ originalName: String, storedName: String, ext: String, size: Number, uploadedAt: Date }, { _id: true })],
  status: { type: String, enum: ['active', 'cancelled', 'rejected'], default: 'active' }, cancelledAt: Date, cancelledBy: oid('User'), cancelReason: String, createdBy: oid('User'),
}, { timestamps: true });
supplierPaymentSchema.index({ companyId: 1, number: 1 }, { unique: true });
supplierPaymentSchema.index({ companyId: 1, supplierId: 1, paidAt: -1 });
supplierPaymentSchema.index({ companyId: 1, status: 1, paidAt: -1 }); // rapports : décaissements par période
supplierPaymentSchema.index({ companyId: 1, 'allocations.purchaseInvoiceId': 1 });
supplierPaymentSchema.index({ companyId: 1, 'applications.purchaseInvoiceId': 1 });
supplierPaymentSchema.index({ companyId: 1, 'cheque.status': 1, 'cheque.dueDate': 1 });
/** Un numéro de chèque d'une banque ne sert qu'à un règlement actif. */
supplierPaymentSchema.index({ companyId: 1, treasuryAccountId: 1, 'cheque.number': 1 }, { unique: true, partialFilterExpression: { 'cheque.number': { $type: 'string' }, status: 'active' } });
export type SupplierPaymentDoc = InferSchemaType<typeof supplierPaymentSchema>;
export const SupplierPayment = model('SupplierPayment', supplierPaymentSchema);

// ---- Dépenses ----
const expenseCategorySchema = new Schema({ companyId: company, name: { type: String, required: true, trim: true }, accountCode: { type: String, trim: true }, isActive: { type: Boolean, default: true },
  /** Nom sans casse, accents ni espaces superflus : unicité par société (absent des catégories antérieures, contrôlées à l'écriture). */
  nameKey: String, archivedAt: Date,
  history: [new Schema({ action: String, detail: String, userId: oid('User'), userName: String, at: Date }, { _id: false })] }, { timestamps: true });
expenseCategorySchema.index({ companyId: 1, name: 1 }, { unique: true });
expenseCategorySchema.index({ companyId: 1, nameKey: 1 }, { unique: true, partialFilterExpression: { nameKey: { $type: 'string' } } });
export type ExpenseCategoryDoc = InferSchemaType<typeof expenseCategorySchema>;
export const ExpenseCategory = model('ExpenseCategory', expenseCategorySchema);

export const EXPENSE_STATUSES = ['draft', 'submitted', 'validated', 'rejected', 'cancelled'] as const;
const expenseSchema = new Schema({
  companyId: company, number: { type: String, required: true }, categoryId: oid('ExpenseCategory', true), categoryName: String, categoryAccountCode: String,
  amountMinor: { type: Number, required: true, min: 1 }, date: { type: Date, required: true }, beneficiary: { type: String, trim: true },
  /** Dépense directe : saisie et payée en une seule opération, sans circuit brouillon → validation. */
  direct: Boolean,
  method: { type: String, enum: PAYMENT_METHODS, required: true }, reference: { type: String, trim: true }, description: { type: String, trim: true },
  treasuryAccountId: oid('TreasuryAccount'),
  attachments: [new Schema({ originalName: String, storedName: String, ext: String, size: Number, uploadedAt: Date }, { _id: true })],
  /** Part incorporée à des coûts de revient d'importation (jamais au-delà du montant). */
  importedMinor: Number,
  status: { type: String, enum: EXPENSE_STATUSES, default: 'draft' },
  createdBy: oid('User'), submittedAt: Date, submittedBy: oid('User'), validatedAt: Date, validatedBy: oid('User'), rejectedAt: Date, rejectedBy: oid('User'), rejectReason: String,
  cancelledAt: Date, cancelledBy: oid('User'), cancelReason: String,
}, { timestamps: true });
expenseSchema.index({ companyId: 1, number: 1 }, { unique: true });
expenseSchema.index({ companyId: 1, status: 1, date: -1 });
expenseSchema.index({ companyId: 1, categoryId: 1, date: -1 });
export type ExpenseDoc = InferSchemaType<typeof expenseSchema>;
export const Expense = model('Expense', expenseSchema);

// ---- Comptabilité de base ----
export const JOURNALS = ['sales', 'purchases', 'cash', 'bank'] as const;
export type Journal = (typeof JOURNALS)[number];
/** Rôles fonctionnels des lignes ; le code comptable (facultatif) vient de la correspondance configurée par la société. */
export const ENTRY_ROLES = ['customer', 'sales', 'vat_collected', 'withholding', 'stamp', 'supplier', 'purchases', 'vat_deductible', 'cash', 'bank', 'expense', 'internal_transfer', 'supplier_advance', 'cheques_payable', 'bank_fees', 'fx_gain', 'fx_loss', 'customer_advance', 'cheques_receivable', 'treasury_difference'] as const;
const entryLineSchema = new Schema({
  role: { type: String, enum: ENTRY_ROLES, required: true }, accountCode: String, label: String, debitMinor: { type: Number, default: 0 }, creditMinor: { type: Number, default: 0 },
  thirdPartyId: Schema.Types.ObjectId, treasuryAccountId: Schema.Types.ObjectId,
}, { _id: false });
/** Écriture : IMMUABLE, équilibrée (Σ débit = Σ crédit), liée à son document source. `eventKey` unique = jamais deux écritures pour un même événement. */
const journalEntrySchema = new Schema({
  companyId: company, journal: { type: String, enum: JOURNALS, required: true }, number: { type: String, required: true }, date: { type: Date, required: true }, label: { type: String, required: true },
  source: new Schema({ type: String, id: Schema.Types.ObjectId, number: String }, { _id: false }), eventKey: { type: String, required: true },
  lines: { type: [entryLineSchema], default: [] }, totalMinor: { type: Number, required: true }, reversal: { type: Boolean, default: false },
}, { timestamps: true });
journalEntrySchema.index({ companyId: 1, eventKey: 1 }, { unique: true });
journalEntrySchema.index({ companyId: 1, journal: 1, number: 1 }, { unique: true });
journalEntrySchema.index({ companyId: 1, journal: 1, date: -1 });
journalEntrySchema.index({ companyId: 1, 'source.id': 1 });
export type JournalEntryDoc = InferSchemaType<typeof journalEntrySchema>;
export const JournalEntry = model('JournalEntry', journalEntrySchema);

/** Paramètres comptables : correspondance rôle → code, option de validation des dépenses. */
const accountingSettingsSchema = new Schema({
  companyId: { type: Schema.Types.ObjectId, ref: 'Company', required: true, unique: true },
  accounts: { type: Map, of: String, default: {} }, allowExpenseSelfValidation: { type: Boolean, default: false },
}, { timestamps: true });
export type AccountingSettingsDoc = InferSchemaType<typeof accountingSettingsSchema>;
export const AccountingSettings = model('AccountingSettings', accountingSettingsSchema);
