/**
 * Today's collections typed in by the office attendant (`teller`) for the
 * collectors who brought the cash back, for trying the "entered for" screens
 * by hand: the money is filed under the collector, the teller is kept as the
 * person who entered it.
 *
 *   npx tsx src/scripts/seed-teller-entries.ts
 *
 * For each of the first two collectors: three susu deposits and two savings
 * deposits on their own customers, plus one cash loan repayment where one of
 * those customers has an open loan. Everything is posted through the real
 * HTTP API as the teller, so validation, ledgers and audit run for real.
 * Each run adds more.
 *
 * Development database only. Outside services are off for this process, so
 * nobody is texted.
 */
import 'dotenv/config';

for (const key of ['SMS_API_KEY', 'RESEND_API_KEY', 'PAYSTACK_SECRET_KEY', 'VAPID_PRIVATE_KEY']) {
  process.env[key] = '';
}

const { randomUUID } = await import('node:crypto');
const { default: jwt } = await import('jsonwebtoken');
const { createApp } = await import('../app.js');
const { env } = await import('../config/env.js');
const { connectDb, disconnectDb, databaseNameFromUri } = await import('../lib/db.js');
const { logger } = await import('../lib/logger.js');
const { CustomerModel, LoanModel, SavingsAccountModel, SmsLogModel, SusuAccountModel, UserModel } =
  await import('../models/index.js');
const { NOT_TRASHED } = await import('../models/shared.js');

if (env.NODE_ENV !== 'development' || databaseNameFromUri(env.MONGO_URI) !== 'yadah-dev') {
  throw new Error('seed-teller-entries only runs against the yadah-dev development database');
}

const GHS = (n: number): number => Math.round(n * 100);
const key = (): string => `seed-${randomUUID()}`;

logger.level = 'silent';
await connectDb();
const startedAt = new Date();
const app = createApp();
const server = await new Promise<import('node:http').Server>((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => {
    resolve(s);
  });
});
const base = `http://127.0.0.1:${String((server.address() as import('node:net').AddressInfo).port)}`;

try {
  const teller = await UserModel.findOne({ username: 'teller', role: 'teller', status: 'active' });
  if (!teller) throw new Error('No active user "teller" — run the full seed first');
  const token = jwt.sign(
    { sub: teller._id.toHexString(), role: 'teller', fam: 'seed', typ: 'staff' },
    env.JWT_ACCESS_SECRET,
    { expiresIn: '15m' },
  );

  /** Posts as the teller. A refusal by the business rules is reported, not fatal. */
  const post = async (path: string, body: unknown): Promise<boolean> => {
    const res = await fetch(`${base}/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return true;
    const data = (await res.json()) as { error?: { code?: string; message?: string } };
    if (res.status === 409 || res.status === 422) {
      console.log(`  skipped ${path}: ${data.error?.message ?? String(res.status)}`);
      return false;
    }
    throw new Error(`POST ${path} → ${String(res.status)}: ${JSON.stringify(data)}`);
  };
  const get = async (path: string): Promise<Record<string, unknown>> => {
    const res = await fetch(`${base}/api/v1${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`GET ${path} → ${String(res.status)}`);
    return (await res.json()) as Record<string, unknown>;
  };

  const collectors = await UserModel.find({ role: 'collector', status: 'active' })
    .sort({ _id: 1 })
    .limit(2);
  if (collectors.length === 0) throw new Error('No active collectors');

  for (const collector of collectors) {
    const collectorId = collector._id.toHexString();
    const customerIds = (
      await CustomerModel.find({
        assignedCollectorId: collector._id,
        status: 'active',
        ...NOT_TRASHED,
      }).select('_id')
    ).map((c) => c._id);
    const counts = { susu: 0, savings: 0, loan: 0 };

    const susu = await SusuAccountModel.find({
      customerId: { $in: customerIds },
      status: 'active',
      ...NOT_TRASHED,
    }).limit(8);
    for (const account of susu) {
      if (counts.susu === 3) break;
      const id = account._id.toHexString();
      const detail = await get(`/susu/accounts/${id}`);
      const daily = Number(((detail.account ?? detail) as { dailyTotal?: unknown }).dailyTotal);
      if (!Number.isInteger(daily) || daily <= 0) continue;
      const ok = await post(`/susu/accounts/${id}/deposits`, {
        amount: daily,
        idempotencyKey: key(),
        channel: 'cash',
        collectorId,
      });
      if (ok) counts.susu += 1;
    }

    const savings = await SavingsAccountModel.find({
      customerId: { $in: customerIds },
      status: 'active',
      ...NOT_TRASHED,
    }).limit(6);
    for (const account of savings) {
      if (counts.savings === 2) break;
      const ok = await post(`/savings/accounts/${account._id.toHexString()}/deposits`, {
        amount: GHS(50),
        idempotencyKey: key(),
        channel: 'cash',
        collectorId,
      });
      if (ok) counts.savings += 1;
    }

    const loan = await LoanModel.findOne({
      customerId: { $in: customerIds },
      status: { $in: ['active', 'arrears'] },
      ...NOT_TRASHED,
    });
    if (loan) {
      const left = loan.totalDue - loan.totalRepaid;
      const ok = await post(`/loans/${loan._id.toHexString()}/repayments`, {
        amount: Math.min(left, GHS(100)),
        idempotencyKey: key(),
        channel: 'cash',
        collectorId,
      });
      if (ok) counts.loan += 1;
    }

    console.log(
      `${collector.name} (${collector.username}): ${String(counts.susu)} susu deposits, ` +
        `${String(counts.savings)} savings deposits, ${String(counts.loan)} loan repayment — ` +
        `entered by ${teller.name}`,
    );
  }

  // These queued texts to made-up numbers. Let the attempts finish, then close
  // them so they can never go out if an SMS key is added later.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await SmsLogModel.updateMany(
    { status: 'queued', createdAt: { $gte: startedAt } },
    { $set: { status: 'failed', lastError: 'Seed data — never sent' } },
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  await disconnectDb();
}
