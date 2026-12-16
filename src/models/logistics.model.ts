import { Schema, model, type InferSchemaType } from 'mongoose';
import { lineSchema, totalsSchema } from './sales.model.js';
import { addressSnapshotSchema } from '../modules/parties/delivery-address.js';
import { FEE_CATEGORIES, METHODS, TREATMENTS } from '../modules/imports/landed.calc.js';

const oid = (ref: string, required = false) => ({ type: Schema.Types.ObjectId, ref, required });
const company = oid('Company', true);

// ---- Magasins et stock ----
const warehouseSchema = new Schema({
  companyId: company, code: { type: String, required: true, trim: true, uppercase: true }, name: { type: String, required: true, trim: true }, address: { type: String, trim: true },
  isDefault: { type: Boolean, default: false }, isActive: { type: Boolean, default: true },
}, { timestamps: true });
warehouseSchema.index({ companyId: 1, code: 1 }, { unique: true });
export type WarehouseDoc = InferSchemaType<typeof warehouseSchema>;
export const Warehouse = model('Warehouse', warehouseSchema);

/** Niveau de stock par article et magasin. CMP = valueMinor / qty (valeur totale entière : pas de dérive d'arrondi). */
const stockLevelSchema = new Schema({ companyId: company, productId: oid('Product', true), warehouseId: oid('Warehouse', true), qty: { type: Number, default: 0 }, valueMinor: { type: Number, default: 0 } }, { timestamps: true });
stockLevelSchema.index({ companyId: 1, productId: 1, warehouseId: 1 }, { unique: true });
stockLevelSchema.index({ companyId: 1, warehouseId: 1 });
export type StockLevelDoc = InferSchemaType<typeof stockLevelSchema>;
export const StockLevel = model('StockLevel', stockLevelSchema);

export const MOVEMENT_REASONS = ['receipt', 'import', 'delivery', 'delivery_cancel', 'transfer_out', 'transfer_in', 'inventory_in', 'inventory_out', 'manual_in', 'manual_out', 'customer_return', 'valuation_adjustment'] as const;
/** Mouvement de stock : IMMUABLE (aucune route de modification ; correction = mouvement inverse). `eventKey` unique = idempotence. */
const movementSchema = new Schema({
  companyId: company, productId: oid('Product', true), warehouseId: oid('Warehouse', true), direction: { type: String, enum: ['in', 'out'], required: true },
  reason: { type: String, enum: MOVEMENT_REASONS, required: true }, quantity: { type: Number, required: true }, unitCostMinor: { type: Number, default: 0 }, valueMinor: { type: Number, default: 0 },
  qtyBefore: Number, qtyAfter: Number, valueBefore: Number, valueAfter: Number,
  source: new Schema({ type: String, id: Schema.Types.ObjectId, number: String }, { _id: false }), serials: [String], note: String, forced: { type: Boolean, default: false },
  eventKey: { type: String, required: true }, userId: oid('User'),
}, { timestamps: { createdAt: true, updatedAt: false } });
movementSchema.index({ companyId: 1, eventKey: 1 }, { unique: true });
movementSchema.index({ companyId: 1, productId: 1, createdAt: -1 });
movementSchema.index({ companyId: 1, warehouseId: 1, createdAt: -1 });
movementSchema.index({ companyId: 1, createdAt: -1 }); // rapports : mouvements par période
movementSchema.index({ companyId: 1, 'source.id': 1 });
export type MovementDoc = InferSchemaType<typeof movementSchema>;
export const StockMovement = model('StockMovement', movementSchema);

/** Journal des traitements d'événements : idempotence (clé unique) + traçabilité des succès et des échecs (reprise). */
const eventLogSchema = new Schema({
  companyId: company, event: { type: String, required: true }, documentId: { type: Schema.Types.ObjectId, required: true }, handler: { type: String, required: true }, key: { type: String, required: true },
  status: { type: String, enum: ['processed', 'failed'], required: true }, attempts: { type: Number, default: 0 }, error: String, movements: { type: Number, default: 0 }, payload: Schema.Types.Mixed, processedAt: Date,
  documentNumber: String,
}, { timestamps: true });
eventLogSchema.index({ companyId: 1, key: 1 }, { unique: true });
eventLogSchema.index({ companyId: 1, status: 1, updatedAt: -1 });
export type EventLogDoc = InferSchemaType<typeof eventLogSchema>;
export const EventLog = model('EventLog', eventLogSchema);

// ---- Achats ----
const purchaseLineSchema = new Schema({
  productId: oid('Product'), reference: String, designation: { type: String, required: true }, unit: String, quantity: { type: Number, required: true }, unitPriceMinor: { type: Number, required: true, min: 0 }, discountPct: { type: Number, default: 0 },
  vat: lineSchema.path('vat').schema ?? new Schema({ ruleId: oid('FiscalRule'), code: String, regime: String, ratePct: Number }, { _id: false }),
  grossMinor: Number, discountMinor: Number, netHtMinor: Number, globalShareMinor: { type: Number, default: 0 }, receivedQty: { type: Number, default: 0 }, receivedValueMinor: { type: Number, default: 0 }, invoicedQty: { type: Number, default: 0 },
  orderLineId: Schema.Types.ObjectId,
  /** Facture (frais, services) : montants HT et TVA déjà incorporés à des coûts de revient (devise de base), tous dossiers confondus. */
  importedMinor: Number, importedVatMinor: Number,
  /** Facture : ligne entrant en stock (article stockable) ; les services et frais n'ont aucune réception. */
  stockable: Boolean,
  /** Facture : net HT de la ligne en devise de base, au taux comptable de la facture. */
  baseNetMinor: Number,
  /** Facture en brouillon : réceptions que la ligne facture (transformées en liens à l'enregistrement). */
  receipts: [new Schema({ receiptId: { type: Schema.Types.ObjectId, required: true }, receiptLineId: { type: Schema.Types.ObjectId, required: true }, quantity: { type: Number, required: true } }, { _id: false })],
}, { _id: true });
const baseTotals = new Schema({ totalHtMinor: Number, totalVatMinor: Number, totalTtcMinor: Number }, { _id: false });
/** Devise d'origine du document et taux vers la devise de base. `flow: 2` : document suivi par liens de lignes. */
const currencyFields = { currency: { type: String, uppercase: true }, exchangeRate: Number, flow: Number };
export const PURCHASE_TYPES = ['local', 'import'] as const;
/** Classification EXPLICITE (jamais déduite de la devise) et dossier d'importation suivi. `purchaseTypeInferred` : reprise à vérifier. */
const classificationFields = { purchaseType: { type: String, enum: PURCHASE_TYPES }, purchaseTypeInferred: Boolean, importDossierId: oid('ImportFile') };
const supplierSnapshot = new Schema({ name: String, taxId: String }, { _id: false });
/** Adresse de réception de l'entreprise (magasin), copiée sur la commande et la réception. */
const receivingSnapshot = new Schema({ warehouseId: oid('Warehouse'), code: String, name: String, address: String }, { _id: false });
const purchaseAddresses = { supplierAddress: { type: addressSnapshotSchema }, receivingAddress: { type: receivingSnapshot } };

const purchaseOrderSchema = new Schema({
  ...purchaseAddresses, companyId: company, number: { type: String, required: true }, supplierId: oid('Supplier', true), supplier: supplierSnapshot, orderDate: { type: Date, required: true }, expectedDate: Date,
  status: { type: String, enum: ['draft', 'confirmed', 'partially_received', 'received', 'cancelled'], default: 'draft' },
  lines: [purchaseLineSchema], totals: { type: totalsSchema, required: true }, notes: String,
  /** Conditions de paiement convenues, copiées de la fiche fournisseur à la création (modifiables en brouillon). */
  paymentTerms: String, createdBy: oid('User'), confirmedAt: Date, cancelledAt: Date, cancelReason: String, ...currencyFields, ...classificationFields,
}, { timestamps: true });
purchaseOrderSchema.index({ companyId: 1, number: 1 }, { unique: true });
purchaseOrderSchema.index({ companyId: 1, status: 1, orderDate: -1 });
purchaseOrderSchema.index({ companyId: 1, supplierId: 1 });
purchaseOrderSchema.index({ companyId: 1, importDossierId: 1 });
purchaseOrderSchema.index({ companyId: 1, 'lines.productId': 1 });
export type PurchaseOrderDoc = InferSchemaType<typeof purchaseOrderSchema>;
export const PurchaseOrder = model('PurchaseOrder', purchaseOrderSchema);

const receiptLineSchema = new Schema({ orderLineId: Schema.Types.ObjectId, importLineId: Schema.Types.ObjectId, productId: oid('Product', true), designation: String,
  /** Quantité ACCEPTÉE : la seule qui entre en stock. */
  quantity: { type: Number, required: true, min: 0 },
  /** Contrôle de réception : attendu (si connu), refusé, endommagé non accepté, manquant. Reçu physiquement = accepté + refusé + endommagé. */
  expectedQty: Number, rejectedQty: { type: Number, default: 0 }, damagedQty: { type: Number, default: 0 }, missingQty: { type: Number, default: 0 }, reason: String,
  /** Réception créée depuis une facture : ligne facturée visée. */
  invoiceId: Schema.Types.ObjectId, invoiceLineId: Schema.Types.ObjectId,
  /** Quantité déjà facturée (liens actifs) et part de la valeur d'entrée déjà rapprochée d'une facture. */
  invoicedQty: { type: Number, default: 0 }, invoicedValueMinor: { type: Number, default: 0 },
  unitCostMinor: { type: Number, default: 0 }, extraUnitCostMinor: { type: Number, default: 0 }, valueMinor: { type: Number, default: 0 }, serials: [String],
  /** Prix saisi (devise de la réception) en l'absence de commande et de facture. */
  unitPriceMinor: Number,
  /** Origine de la valeur d'entrée : provisoire tant qu'aucune facture ne la couvre. */
  valuation: new Schema({ status: { type: String, enum: ['provisional', 'final'] }, basis: { type: String, enum: ['invoice', 'order', 'manual', 'import'] }, currency: String, rate: Number, unitPriceMinor: Number }, { _id: false }),
}, { _id: true });
const goodsReceiptSchema = new Schema({
  ...purchaseAddresses, companyId: company, number: { type: String, required: true }, purchaseOrderId: oid('PurchaseOrder'), purchaseInvoiceId: oid('PurchaseInvoice'), importFileId: oid('ImportFile'), supplierId: oid('Supplier', true), supplier: supplierSnapshot,
  warehouseId: oid('Warehouse', true), receiptDate: { type: Date, required: true }, status: { type: String, enum: ['draft', 'validated'], default: 'draft' }, lines: [receiptLineSchema], notes: String,
  deliveryNoteRef: String, deliveryNoteKey: String, createdBy: oid('User'), validatedAt: Date, validatedBy: oid('User'), ...currencyFields, ...classificationFields,
  /** Dernière version du coût de revient qui a lu cette réception (conflit d'écriture avec un changement simultané). */
  costingVersion: Number,
}, { timestamps: true });
goodsReceiptSchema.index({ companyId: 1, number: 1 }, { unique: true });
goodsReceiptSchema.index({ companyId: 1, purchaseOrderId: 1 });
goodsReceiptSchema.index({ companyId: 1, importFileId: 1 });
goodsReceiptSchema.index({ companyId: 1, importDossierId: 1 });
goodsReceiptSchema.index({ companyId: 1, supplierId: 1, status: 1, receiptDate: -1 });
goodsReceiptSchema.index({ companyId: 1, 'lines.productId': 1 });
/** Un même bon de livraison fournisseur ne s'enregistre définitivement qu'une fois. */
goodsReceiptSchema.index({ companyId: 1, supplierId: 1, deliveryNoteKey: 1 }, { unique: true, partialFilterExpression: { deliveryNoteKey: { $type: 'string' } } });
export type GoodsReceiptDoc = InferSchemaType<typeof goodsReceiptSchema>;
export const GoodsReceipt = model('GoodsReceipt', goodsReceiptSchema);

const purchaseInvoiceSchema = new Schema({
  companyId: company, number: String, supplierInvoiceNumber: { type: String, required: true, trim: true }, supplierId: oid('Supplier', true), supplier: supplierSnapshot, purchaseOrderId: oid('PurchaseOrder'),
  invoiceDate: { type: Date, required: true }, dueDate: Date, status: { type: String, enum: ['draft', 'validated'], default: 'draft' }, lines: [purchaseLineSchema], totals: { type: totalsSchema, required: true },
  /** Écarts constatés à la validation (prix / quantités vs commande et réceptions). */
  variances: [new Schema({ lineId: Schema.Types.ObjectId, type: String, message: String, ordered: Number, received: Number, invoiced: Number, orderPriceMinor: Number, invoicePriceMinor: Number }, { _id: false })],
  /** Réglé en devise de la facture ; `settledBaseMinor` : la même dette éteinte, valorisée au taux comptable de la facture. */
  paidMinor: { type: Number, default: 0 }, settledBaseMinor: Number, paymentStatus: { type: String, enum: ['unpaid', 'partial', 'paid'], default: 'unpaid' },
  /** Taux comptable initial (jamais modifié par les paiements) et valeur comptable en devise de base. */
  ...currencyFields, exchangeRateDate: Date, base: baseTotals,
  /** Échéances : montants en devise de la facture ; les règlements les soldent dans l'ordre. */
  schedule: [new Schema({ dueDate: { type: Date, required: true }, amountMinor: { type: Number, required: true } }, { _id: false })],
  /** Conditions de paiement convenues, copiées à la saisie. */
  paymentTerms: String,
  /** N° fournisseur normalisé (casse et espaces) : unicité par fournisseur et société. */
  supplierRefKey: String,
  /** Facture antérieure dont l'entrée en stock est à vérifier manuellement : plus aucune réception ne s'y rattache. */
  receivingClosed: Boolean, ...classificationFields,
  notes: String, createdBy: oid('User'), validatedAt: Date, validatedBy: oid('User'),
}, { timestamps: true });
purchaseInvoiceSchema.index({ companyId: 1, number: 1 }, { unique: true, partialFilterExpression: { number: { $type: 'string' } } });
purchaseInvoiceSchema.index({ companyId: 1, supplierId: 1, supplierInvoiceNumber: 1 }, { unique: true });
purchaseInvoiceSchema.index({ companyId: 1, supplierId: 1, supplierRefKey: 1 }, { unique: true, partialFilterExpression: { supplierRefKey: { $type: 'string' } } });
purchaseInvoiceSchema.index({ companyId: 1, status: 1, invoiceDate: -1 });
purchaseInvoiceSchema.index({ companyId: 1, importDossierId: 1 });
purchaseInvoiceSchema.index({ companyId: 1, 'lines.productId': 1 });
export type PurchaseInvoiceDoc = InferSchemaType<typeof purchaseInvoiceSchema>;
export const PurchaseInvoice = model('PurchaseInvoice', purchaseInvoiceSchema);

// ---- Rapprochements entre documents d'achat ----
export const LINK_KINDS = ['order_invoice', 'order_receipt', 'invoice_receipt'] as const;
/**
 * Lien entre deux LIGNES de documents d'achat, avec la quantité affectée. Les documents ne sont pas réécrits : seul leur suivi
 * de quantités évolue. Un lien retiré est conservé (historique).
 */
const purchaseLinkSchema = new Schema({
  companyId: company, supplierId: oid('Supplier', true), productId: oid('Product'), kind: { type: String, enum: LINK_KINDS, required: true },
  orderId: oid('PurchaseOrder'), orderLineId: Schema.Types.ObjectId, invoiceId: oid('PurchaseInvoice'), invoiceLineId: Schema.Types.ObjectId, receiptId: oid('GoodsReceipt'), receiptLineId: Schema.Types.ObjectId,
  quantity: { type: Number, required: true }, status: { type: String, enum: ['active', 'removed'], default: 'active' },
  /** auto : déduit d'un autre lien ; migrated : reconstitué à la migration (répartition présumée). */
  auto: Boolean, migrated: Boolean,
  /** Régularisation de la valeur de stock lorsque la facture couvre une réception provisoire (devise de base). */
  valuation: new Schema({ provisionalMinor: Number, finalMinor: Number, appliedMinor: Number, varianceMinor: Number }, { _id: false }),
  createdBy: oid('User'), removedAt: Date, removedBy: oid('User'), removeReason: String,
}, { timestamps: true });
purchaseLinkSchema.index({ companyId: 1, orderId: 1, status: 1 });
purchaseLinkSchema.index({ companyId: 1, invoiceId: 1, status: 1 });
purchaseLinkSchema.index({ companyId: 1, receiptId: 1, status: 1 });
export type PurchaseLinkDoc = InferSchemaType<typeof purchaseLinkSchema>;
export const PurchaseLink = model('PurchaseLink', purchaseLinkSchema);

/** Clé d'idempotence d'une demande : un rejeu renvoie le document déjà créé. */
const idempotencySchema = new Schema({ companyId: company, scope: { type: String, required: true }, key: { type: String, required: true }, hash: { type: String, required: true }, resourceId: { type: Schema.Types.ObjectId, required: true } }, { timestamps: { createdAt: true, updatedAt: false } });
idempotencySchema.index({ companyId: 1, scope: 1, key: 1 }, { unique: true });
export const IdempotencyKey = model('IdempotencyKey', idempotencySchema);

// ---- Transferts et inventaires ----
const transferSchema = new Schema({
  companyId: company, number: { type: String, required: true }, fromWarehouseId: oid('Warehouse', true), toWarehouseId: oid('Warehouse', true), date: { type: Date, required: true },
  status: { type: String, enum: ['draft', 'validated'], default: 'draft' }, lines: [new Schema({ productId: oid('Product', true), designation: String, quantity: { type: Number, required: true }, serials: [String], valueMinor: { type: Number, default: 0 } }, { _id: true })],
  notes: String, createdBy: oid('User'), validatedAt: Date, validatedBy: oid('User'),
}, { timestamps: true });
transferSchema.index({ companyId: 1, number: 1 }, { unique: true });
transferSchema.index({ companyId: 1, status: 1, date: -1 });
export type TransferDoc = InferSchemaType<typeof transferSchema>;
export const StockTransfer = model('StockTransfer', transferSchema);

const inventorySchema = new Schema({
  companyId: company, number: { type: String, required: true }, warehouseId: oid('Warehouse', true), status: { type: String, enum: ['draft', 'validated'], default: 'draft' }, date: { type: Date, required: true },
  lines: [new Schema({ productId: oid('Product', true), designation: String, reference: String, systemQty: { type: Number, default: 0 }, countedQty: { type: Number, default: null }, appliedDelta: { type: Number, default: 0 } }, { _id: true })],
  reason: String, notes: String, createdBy: oid('User'), validatedAt: Date, validatedBy: oid('User'),
}, { timestamps: true });
inventorySchema.index({ companyId: 1, number: 1 }, { unique: true });
inventorySchema.index({ companyId: 1, warehouseId: 1, status: 1 });
export type InventoryDoc = InferSchemaType<typeof inventorySchema>;
export const Inventory = model('Inventory', inventorySchema);

// ---- Importations ----
export const CHARGE_TYPES = FEE_CATEGORIES;
/** « closed » et « integrated » : anciens dossiers (intégration au coût rendu) ; « finalized » : coût de revient finalisé. */
export const IMPORT_STATUSES = ['draft', 'ordered', 'shipped', 'customs', 'arrived', 'closed', 'integrated', 'finalized', 'cancelled'] as const;
const importFileSchema = new Schema({
  companyId: company, number: { type: String, required: true }, supplierId: oid('Supplier', true), supplier: supplierSnapshot, currency: { type: String, required: true, uppercase: true },
  exchangeRate: { type: Number, required: true }, exchangeRateDate: { type: Date, required: true }, orderDate: { type: Date, required: true }, reference: String,
  status: { type: String, enum: IMPORT_STATUSES, default: 'draft' },
  lines: [new Schema({ productId: oid('Product', true), reference: String, designation: String, quantity: { type: Number, required: true }, unitPriceMinor: { type: Number, required: true, min: 0 }, // en devise étrangère (plus petite unité)
    fobBaseMinor: { type: Number, default: 0 }, allocatedChargesMinor: { type: Number, default: 0 }, landedTotalMinor: { type: Number, default: 0 }, unitLandedMinor: { type: Number, default: 0 }, serials: [String],
    /** Ligne de la facture d'achat source (dossier ouvert depuis une facture) : remise et net HT de la facture. */
    sourceInvoiceLineId: Schema.Types.ObjectId, discountPct: Number, netHtMinor: Number,
    /** Valeurs douanières et logistiques de l'article À LA DATE d'ajout au dossier (instantané : une modification ultérieure de l'article ne change jamais un dossier). */
    customs: { type: new Schema({ supplierHsCode: String, tnHsCode: String, ddPct: Number, fodecPct: Number, rpdPct: Number, originCountry: String, provenanceCountry: String, specialRegulation: String, vatRateCode: String, capturedAt: Date,
      /** Saisie propre au dossier : taux de TVA retenu, position douanière et montant (devise) retenu par la douane. */
      vatPct: Number, position: Number, amountMinor: Number }, { _id: false }) },
    packaging: { type: new Schema({ unitVolumeM3: Number, unitNetWeightKg: Number, unitGrossWeightKg: Number, packagingType: String, parcelCount: Number }, { _id: false }) } }, { _id: true })],
  charges: [new Schema({ type: { type: String, enum: CHARGE_TYPES, required: true }, label: String, amountMinor: { type: Number, required: true }, currency: { type: String, uppercase: true, required: true }, exchangeRate: { type: Number, required: true },
    rateDate: Date, amountBaseMinor: { type: Number, default: 0 }, allocation: { type: String, enum: METHODS, default: 'value' }, date: Date,
    /** Nouveau suivi : traitement (absent = incorporé), cible, répartition manuelle, source financière existante, version qui l'a figé. */
    treatment: { type: String, enum: TREATMENTS }, direct: { type: new Schema({ productId: oid('Product'), serial: String }, { _id: false }) },
    manual: { type: [new Schema({ productId: oid('Product', true), amountMinor: Number }, { _id: false })], default: undefined },
    manualLines: { type: [new Schema({ lineId: Schema.Types.ObjectId, productId: oid('Product', true), amountMinor: Number }, { _id: false })], default: undefined },
    source: { type: new Schema({ kind: { type: String, enum: ['purchase_invoice', 'expense', 'customs_calc'] }, invoiceId: oid('PurchaseInvoice'), lineId: Schema.Types.ObjectId, part: { type: String, enum: ['ht', 'vat'] }, expenseId: oid('Expense'), number: String, label: String, supplierId: oid('Supplier') }, { _id: false }) },
    justification: String, version: Number, correctsId: Schema.Types.ObjectId, createdBy: oid('User') }, { _id: true })],
  documents: [new Schema({ name: { type: String, required: true }, kind: { type: String, default: 'other' }, status: { type: String, enum: ['pending', 'received'], default: 'pending' }, fileName: String, storedName: String, mime: String, size: Number, uploadedAt: Date,
    /** Fichier en base (GridFS) ; les anciens fichiers restent sur le disque (`storedName`). */
    fileId: Schema.Types.ObjectId, uploadedBy: oid('User'), uploadedByName: String,
    linked: { type: new Schema({ type: { type: String, enum: ['order', 'invoice', 'receipt', 'payment', 'fee'] }, id: Schema.Types.ObjectId, number: String }, { _id: false }) } }, { _id: true })],
  totals: new Schema({ fobBaseMinor: { type: Number, default: 0 }, chargesBaseMinor: { type: Number, default: 0 }, landedMinor: { type: Number, default: 0 }, basis: String }, { _id: false }),
  /** Facture d'achat à l'origine du dossier. */
  sourceInvoiceId: oid('PurchaseInvoice'),
  /** `flow: 2` : documents d'achat rattachés, réceptions indépendantes et finalisation du coût (aucune intégration au stock). */
  flow: Number, revision: Number, currentVersion: Number, finalizedAt: Date,
  originCountry: String, shippingCountry: String, supplierProformaRef: String, commercialRef: String, shipmentDate: Date, arrivalDate: Date, warehouseDate: Date,
  logistics: { type: new Schema({ carrier: String, insurer: String, insurancePolicy: String, departurePort: String, arrivalPort: String, transit: String, forwarder: String, localCarrier: String }, { _id: false }) },
  customsInfo: { type: new Schema({ declarationNumber: String, declarationDate: Date, receiptRefs: String, tariffNotes: String }, { _id: false }) },
  /** Calcul de dédouanement : saisies de la déclaration et dernière confirmation (figée). */
  customsCalc: { type: new Schema({ totalValueMinor: Number, totalForeignMinor: Number, customsRate: Number, rpdMinimumMinor: Number, reason: String, savedAt: Date,
    declared: { type: new Schema({ dd: Number, fodec: Number, tva: Number, rpd: Number }, { _id: false }) }, confirmed: Schema.Types.Mixed }, { _id: false }) },
  /** Données réelles d'expédition par unité (priment sur la fiche article pour la répartition). */
  shipment: { type: [new Schema({ productId: oid('Product', true), unitNetWeightKg: Number, unitGrossWeightKg: Number, unitVolumeM3: Number }, { _id: false })], default: undefined },
  warehouseId: oid('Warehouse'), receiptId: oid('GoodsReceipt'), notes: String, createdBy: oid('User'), closedAt: Date, integratedAt: Date, cancelledAt: Date,
}, { timestamps: true });
importFileSchema.index({ companyId: 1, number: 1 }, { unique: true });
importFileSchema.index({ companyId: 1, status: 1, orderDate: -1 });
importFileSchema.index({ companyId: 1, supplierId: 1 });
importFileSchema.index({ companyId: 1, 'lines.productId': 1 });
importFileSchema.index({ companyId: 1, 'charges.source.invoiceId': 1 });
export type ImportFileDoc = InferSchemaType<typeof importFileSchema>;
export const ImportFile = model('ImportFile', importFileSchema);

const exchangeRateSchema = new Schema({ companyId: company, currency: { type: String, required: true, uppercase: true }, date: { type: Date, required: true }, rate: { type: Number, required: true, min: 0 }, source: String }, { timestamps: true });
exchangeRateSchema.index({ companyId: 1, currency: 1, date: -1 }, { unique: true });
export const ExchangeRate = model('ExchangeRate', exchangeRateSchema);

// ---- Coût de revient ----
export const COST_REASONS = ['goods_receipt', 'import_integration', 'manual_recalculation', 'initial', 'invoice_adjustment', 'import_costing'] as const;
const costHistorySchema = new Schema({
  companyId: company, productId: oid('Product', true), at: { type: Date, default: Date.now }, previousCostMinor: Number, newCostMinor: { type: Number, required: true },
  purchaseUnitCostMinor: { type: Number, default: 0 }, extraUnitCostMinor: { type: Number, default: 0 }, quantity: Number, reason: { type: String, enum: COST_REASONS, required: true }, justification: String,
  source: new Schema({ type: String, id: Schema.Types.ObjectId, number: String }, { _id: false }), userId: oid('User'),
});
costHistorySchema.index({ companyId: 1, productId: 1, at: -1 });
costHistorySchema.index({ companyId: 1, at: -1 }); // rapports : historique de valorisation par période
export type CostHistoryDoc = InferSchemaType<typeof costHistorySchema>;
export const CostHistory = model('CostHistory', costHistorySchema);
