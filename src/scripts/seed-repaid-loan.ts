/**
 * Two repaid loans whose cash collateral the branch still holds, for trying
 * the "Pay out collateral" screens by hand.
 *
 *   npx tsx src/scripts/seed-repaid-loan.ts
 *
 *   1. repaid in cash — the whole GHS 500 collateral is still held;
 *   2. finished off with GHS 300 of its collateral — GHS 200 is still held.
 *
 * Both go in through the paper-loan service, dated in the past, so the
 * schedule, repayments, ledgers and audit are written by the application
 * itself. Each run adds two more, on customers with no open loan.
 *
 * Development database only. Outside services are off for this process, so
 * nobody is texted.
 */
import 'dotenv/config';

for (const key of ['SMS_API_KEY', 'RESEND_API_KEY', 'PAYSTACK_SECRET_KEY', 'VAPID_PRIVATE_KEY']) {
  process.env[key] = '';
}
// Paper loans are entered behind this switch. It only affects this process.
process.env.ALLOW_BACKDATED_ENTRY = 'true';

const { randomUUID } = await import('node:crypto');
const { Types } = await import('mongoose');
const { env } = await import('../config/env.js');
const { connectDb, disconnectDb, databaseNameFromUri } = await import('../lib/db.js');
const { computeInterest } = await import('../domain/loans.js');
const { CustomerModel, HpAgreementModel, LoanModel, SmsLogModel, UserModel } =
  await import('../models/index.js');
const { getLoanConfig, repayFromCollateral } = await import('../modules/loans/loans.service.js');
const { recordPaperLoan } = await import('../modules/loans/paper-loans.service.js');
const { isMinor } = await import('../lib/age.js');
const { NOT_TRASHED } = await import('../models/shared.js');
const { OPEN_HP_STATUSES } = await import('../modules/hire-purchase/hp.service.js');

const GHS = (n: number): number => Math.round(n * 100);
const DAY_MS = 86_400_000;
const daysAgo = (n: number): string => new Date(Date.now() - n * DAY_MS).toISOString().slice(0, 10);

if (env.NODE_ENV !== 'development' || databaseNameFromUri(env.MONGO_URI) !== 'yadah-dev') {
  throw new Error('seed-repaid-loan only runs against the yadah-dev development database');
}

await connectDb();
const startedAt = new Date();
try {
  const admin = await UserModel.findOne({ role: 'admin' });
  if (!admin) throw new Error('No admin user — run `npm run seed` first');
  const actor = { sub: admin._id.toHexString(), role: 'admin' as const };

  // Customers free to carry a loan: adults with no open loan or hire purchase.
  const busy = new Set(
    [
      ...(await LoanModel.distinct('customerId', {
        status: { $in: ['pending', 'active', 'arrears'] },
        ...NOT_TRASHED,
      })),
      ...(await HpAgreementModel.distinct('customerId', {
        status: { $in: OPEN_HP_STATUSES },
        ...NOT_TRASHED,
      })),
    ].map(String),
  );
  const free = (
    await CustomerModel.find({ status: 'active', ...NOT_TRASHED }).sort({ _id: 1 })
  ).filter((c) => !busy.has(c._id.toHexString()) && !isMinor(c.dateOfBirth));
  if (free.length < 2) throw new Error('Need two active adult customers with no open loan');
  const [first, second] = free;

  const config = await getLoanConfig();
  const ratePercent = config.rates[3] as 10 | 20 | 30;
  const principal = GHS(2_000);
  const totalDue = principal + computeInterest(principal, ratePercent);
  const third = Math.floor(totalDue / 3);
  const base = {
    principal,
    durationMonths: 3 as const,
    ratePercent,
    disbursedOn: daysAgo(100),
    guarantors: [{ fullName: 'Test Guarantor', phone: '0209002999' }],
    collateralAmount: GHS(500),
  };

  // 1. Repaid in cash: all of the collateral is still held.
  const cashLoan = await recordPaperLoan(actor, {
    ...base,
    customerId: first!._id,
    repayments: [
      { paidOn: daysAgo(70), amount: third },
      { paidOn: daysAgo(40), amount: third },
      { paidOn: daysAgo(10), amount: totalDue - 2 * third },
    ],
  });

  // 2. GHS 300 short on paper, then finished from its own collateral.
  const fromCollateral = GHS(300);
  const partLoan = await recordPaperLoan(actor, {
    ...base,
    customerId: second!._id,
    repayments: [
      { paidOn: daysAgo(70), amount: third },
      { paidOn: daysAgo(40), amount: totalDue - third - fromCollateral },
    ],
  });
  await repayFromCollateral(
    actor,
    new Types.ObjectId(partLoan.id),
    fromCollateral,
    `seed-${randomUUID()}`,
  );

  for (const [label, id, customer] of [
    ['Repaid in cash, GHS 500 held', cashLoan.id, first!],
    ['Finished from collateral, GHS 200 held', partLoan.id, second!],
  ] as const) {
    const loan = await LoanModel.findById(id);
    console.log(
      `${label}\n  customer: ${customer.fullName}\n  loan:     ${loan?.accountNumber ?? id}` +
        `  status=${loan?.status ?? 'missing'}\n  page:     /loans/${id}\n`,
    );
  }

  // The repayment queued a text to a made-up number. Let the attempt finish,
  // then close it so it can never go out if an SMS key is added later.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await SmsLogModel.updateMany(
    { status: 'queued', createdAt: { $gte: startedAt } },
    { $set: { status: 'failed', lastError: 'Seed data — never sent' } },
  );
} finally {
  await disconnectDb();
}
