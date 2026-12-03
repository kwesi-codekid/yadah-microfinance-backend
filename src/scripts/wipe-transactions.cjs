/**
 * Clean slate for the LOCAL dev database (3 Dec 2026): removes every money row
 * and everything built on one, and keeps customers, staff logins, hire-purchase
 * items and settings. Backs each collection up to a JSON file first.
 *
 *   node src/scripts/wipe-transactions.cjs            # backup only, prints the plan
 *   node src/scripts/wipe-transactions.cjs --delete   # backup, then delete
 *
 * Refuses anything that is not yadah-dev on this machine.
 */
const fs = require('node:fs');
const path = require('node:path');
const mongoose = require('mongoose');
const { EJSON } = require('bson');

const URI = 'mongodb://127.0.0.1:27017/yadah-dev?replicaSet=rs0';
const BACKUP_DIR = path.resolve(__dirname, '../../../backups/yadah-dev-2026-12-03');

const WIPE = [
  'susu-accounts', 'susu-plans', 'susu-cycles', 'susu-deposits', 'susu-payouts',
  'susu-loan-accounts', 'susu-loan-txns',
  'savings-accounts', 'savings-txns',
  'loans', 'loan-schedules', 'repayments',
  'hp-agreements', 'hp-schedules', 'hp-payments', 'hp-sales',
  'transfers', 'txn-corrections', 'payout-requests', 'paystack-charges',
  'commissions', 'commission-moves', 'reconciliations', 'expenses',
  'sms-logs', 'notifications', 'audit-logs',
];

(async () => {
  await mongoose.connect(URI);
  const db = mongoose.connection.db;
  if (db.databaseName !== 'yadah-dev') throw new Error('Not the dev database');

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const all = (await db.listCollections().toArray()).map((c) => c.name).sort();
  for (const name of all) {
    const docs = await db.collection(name).find({}).toArray();
    fs.writeFileSync(path.join(BACKUP_DIR, `${name}.json`), EJSON.stringify(docs, { relaxed: false }));
  }
  console.log(`Backed up ${all.length} collections to ${BACKUP_DIR}`);

  const doDelete = process.argv.includes('--delete');
  for (const name of all) {
    const wipe = WIPE.includes(name);
    const before = await db.collection(name).countDocuments();
    if (wipe && doDelete) await db.collection(name).deleteMany({});
    const after = await db.collection(name).countDocuments();
    console.log(`${wipe ? (doDelete ? 'wiped' : 'WILL WIPE') : 'kept '.padEnd(5)}  ${name.padEnd(22)} ${before} -> ${after}`);
  }
  await mongoose.disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
