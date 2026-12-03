import { writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import '../models/index.js';
import { migrateSupplierCurrency } from '../modules/migrations/supplier-currency.migration.js';

/**
 * Usage : npm run db:migrate-supplier-currency -- --dry-run [--report rapport.json]
 *         npm run db:migrate-supplier-currency -- --backup-done [--report rapport.json]
 * Sans --dry-run, exige --backup-done (infra/backup.sh). Les fournisseurs « undetermined » sont à compléter dans leur fiche.
 */
const dryRun = process.argv.includes('--dry-run');
if (!dryRun && !process.argv.includes('--backup-done')) {
  console.error('Refusé : sauvegardez d’abord la base (infra/backup.sh) puis relancez avec --backup-done (ou essayez --dry-run).');
  process.exit(2);
}
if (dryRun) { mongoose.set('strictQuery', true); await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false }); } else await connectDb();
console.log(`Base : ${mongoose.connection.name}${dryRun ? ' (simulation, aucune écriture)' : ''}`);
const report = await migrateSupplierCurrency({ dryRun });
const i = process.argv.indexOf('--report'); if (i > 0 && process.argv[i + 1]) writeFileSync(process.argv[i + 1]!, JSON.stringify(report, null, 2));
for (const c of report.companies) console.log(JSON.stringify(c, null, 2));
await disconnectDb();
