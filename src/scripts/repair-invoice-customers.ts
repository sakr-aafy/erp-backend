import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import '../models/index.js';
import { repairInvoiceCustomers } from '../modules/migrations/invoice-customer.migration.js';

/**
 * Usage : npm run db:repair-invoice-customers -- --dry-run
 *         npm run db:repair-invoice-customers -- --backup-done
 * Sans --dry-run, exige --backup-done (infra/backup.sh).
 */
const dryRun = process.argv.includes('--dry-run');
if (!dryRun && !process.argv.includes('--backup-done')) {
  console.error('Refusé : sauvegardez d’abord la base (infra/backup.sh) puis relancez avec --backup-done (ou essayez --dry-run).');
  process.exit(2);
}
// Simulation : aucune collection ni aucun index créé à la connexion
if (dryRun) { mongoose.set('strictQuery', true); await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false }); } else await connectDb();
console.log(`Base : ${mongoose.connection.name}${dryRun ? ' (simulation, aucune écriture)' : ''}`);
const report = await repairInvoiceCustomers({ dryRun });
console.log(JSON.stringify(report, null, 2));
await disconnectDb();
