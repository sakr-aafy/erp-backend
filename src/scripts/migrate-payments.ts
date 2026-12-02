import { writeFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { connectDb, disconnectDb } from '../config/db.js';
import { env } from '../config/env.js';
import '../models/index.js';
import { migratePayments } from '../modules/migrations/payments.migration.js';

/**
 * Usage : npm run db:migrate-payments -- --dry-run [--report rapport.json]
 *         npm run db:migrate-payments -- --backup-done [--report rapport.json]
 * Après les migrations Achats. Sans --dry-run, exige --backup-done (infra/backup.sh). Ensuite : `npm run db:indexes`.
 * Code de sortie 1 si un montant de contrôle a changé : restaurer la sauvegarde.
 */
const dryRun = process.argv.includes('--dry-run');
if (!dryRun && !process.argv.includes('--backup-done')) {
  console.error('Refusé : sauvegardez d’abord la base (infra/backup.sh) puis relancez avec --backup-done (ou essayez --dry-run).');
  process.exit(2);
}
// Simulation : aucune collection ni aucun index créé à la connexion
if (dryRun) { mongoose.set('strictQuery', true); await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false }); } else await connectDb();
console.log(`Base : ${mongoose.connection.name}${dryRun ? ' (simulation, aucune écriture)' : ''}`);
const report = await migratePayments({ dryRun });
const i = process.argv.indexOf('--report'); if (i > 0 && process.argv[i + 1]) writeFileSync(process.argv[i + 1]!, JSON.stringify(report, null, 2));
for (const c of report.companies) console.log(JSON.stringify(c, null, 2));
await disconnectDb();
if (report.companies.some((c) => c.identical === false)) { console.error('Les montants de contrôle ont changé : restaurez la sauvegarde.'); process.exit(1); }
