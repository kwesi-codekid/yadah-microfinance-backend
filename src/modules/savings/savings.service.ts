import mongoose, { Types } from 'mongoose';
import { MongoServerError } from 'mongodb';
import { nextAccountNumber } from '../../lib/account-number.js';
import { audit } from '../../lib/audit.js';
import { reattribute, resolveAttribution } from '../../lib/attribution.js';
import {
  resolveOccurredAt,
  resolveOfficeDate,
  resolveRoundEntryDate,
} from '../../lib/backdating.js';
import type { CorrectionPlan, CorrectionPreparer } from '../../lib/corrections.js';
import { fuzzyCustomerIds } from '../../lib/fuzzy.js';
import { AppError } from '../../lib/errors.js';
import { formatGhs } from '../../lib/money.js';
import { emitAdminEvent } from '../../lib/realtime.js';
import { enqueueSms } from '../../lib/sms.js';
import { accraDay, createdAtFilter } from '../../lib/time.js';
import { assertCanActOnCustomer, withCustomerScope } from '../../lib/customer-scope.js';
import {
  CommissionModel,
  CustomerModel,
  SavingsAccountModel,
  SavingsTxnModel,
  TxnCorrectionModel,
  UserModel,
  type Customer,
  type SavingsAccount,
  type SavingsAccountType,
  type SavingsTxn,
} from '../../models/index.js';
import { buildReceiptPdf, receiptNumber, type ReceiptLine } from '../../lib/receipt-pdf.js';
import {
  FIXED_MIN_MONTHS,
  MIN_DEPOSIT,
  availableToWithdraw,
  computeSavingsClosure,
  computeWithdrawal,
  maturityAfter,
  isLoanSavings,
  isMatured,
} from '../../domain/savings.js';
import { isMinor } from '../../lib/age.js';
import type { AccessTokenPayload } from '../auth/auth.service.js';
import {
  NOT_TRASHED,
  requireDeletedAt,
  type Channel,
  type CollectedBy,
} from '../../models/shared.js';
import type { ListAccountsQuery, ListTrashQuery, ListTxnsQuery } from './savings.schemas.js';
import {
  cashChannel,
  recordSavingsFee,
  removeSavingsFee,
} from '../commissions/commissions.ledger.js';

// ---------------------------------------------------------------- shapes

export interface PublicSavingsAccount {
  id: string;
  accountNumber: string;
  customerId: string;
  /** Present on list responses for display; joined from the customer. */
  customerName?: string;
  /** Standard and student are labels only; a fixed deposit matures. */
  accountType: SavingsAccountType;
  /** Fixed deposit: the Accra day withdrawals turn free. */
  maturesOn?: string;
  /** Fixed deposit: the term chosen at opening, in months. */
  termMonths?: number;
  /** A fixed deposit on or past its maturity day. False for every other type. */
  matured: boolean;
  /** Fixed deposit: the adult customer paid out of it. */
  guardianId?: string;
  /** Joined where the caller can use it — the account page, the listing. */
  guardianName?: string;
  balance: number;
  /** balance − 50 − 10, never negative (rule 4 — always exposed); all of a matured fixed deposit. */
  availableToWithdraw: number;
  status: 'active' | 'closed';
  openedAt: Date;
  closedAt?: Date;
}

export function toPublicSavingsAccount(a: SavingsAccount): PublicSavingsAccount {
  const matured = isMatured(a, accraDay());
  return {
    id: a._id.toHexString(),
    accountNumber: a.accountNumber,
    customerId: a.customerId.toHexString(),
    accountType: a.accountType,
    ...(a.maturesOn !== undefined ? { maturesOn: a.maturesOn } : {}),
    ...(a.termMonths !== undefined ? { termMonths: a.termMonths } : {}),
    matured,
    ...(a.guardianId !== undefined ? { guardianId: a.guardianId.toHexString() } : {}),
    balance: a.balance,
    // Loan savings is never withdrawn — its money only goes to the loan.
    availableToWithdraw:
      a.status === 'active' && !isLoanSavings(a) ? availableToWithdraw(a.balance, matured) : 0,
    status: a.status,
    openedAt: a.createdAt,
    ...(a.closedAt !== undefined ? { closedAt: a.closedAt } : {}),
  };
}

/** Flat spreadsheet row for account listing exports (csv/xlsx). */
export function toSavingsAccountExportRow(a: PublicSavingsAccount): Record<string, unknown> {
  return {
    id: a.id,
    accountNumber: a.accountNumber,
    customerName: a.customerName ?? '',
    customerId: a.customerId,
    accountType: a.accountType,
    termMonths: a.termMonths ?? null,
    maturesOn: a.maturesOn ?? null,
    guardianName: a.guardianName ?? null,
    balance: a.balance,
    availableToWithdraw: a.availableToWithdraw,
    status: a.status,
    openedAt: a.openedAt,
    closedAt: a.closedAt ?? null,
  };
}

export interface PublicSavingsTxn {
  id: string;
  accountId: string;
  customerId: string;
  type: 'deposit' | 'withdrawal' | 'closure';
  amount: number;
  fee?: number;
  balanceAfter: number;
  channel: string;
  accraDay: string;
  /** Someone the account holder sent to collect; absent when they came themselves. */
  collectedBy?: CollectedBy;
  recordedById: string;
  /** Who typed it in, when that was not the person it is filed under. */
  enteredById?: string;
  createdAt: Date;
}

export function toPublicTxn(t: SavingsTxn): PublicSavingsTxn {
  return {
    id: t._id.toHexString(),
    accountId: t.accountId.toHexString(),
    customerId: t.customerId.toHexString(),
    type: t.type,
    amount: t.amount,
    ...(t.fee !== undefined ? { fee: t.fee } : {}),
    balanceAfter: t.balanceAfter,
    channel: t.channel,
    accraDay: t.accraDay,
    ...(t.collectedBy
      ? { collectedBy: { name: t.collectedBy.name, phone: t.collectedBy.phone } }
      : {}),
    recordedById: t.recordedById.toHexString(),
    ...(t.enteredById ? { enteredById: t.enteredById.toHexString() } : {}),
    createdAt: t.createdAt,
  };
}

/** Flat spreadsheet row for transaction statement exports (csv/xlsx). */
export function toSavingsTxnExportRow(t: PublicSavingsTxn): Record<string, unknown> {
  return {
    id: t.id,
    type: t.type,
    amount: t.amount,
    fee: t.fee ?? null,
    balanceAfter: t.balanceAfter,
    channel: t.channel,
    accraDay: t.accraDay,
    collectedByName: t.collectedBy?.name ?? null,
    collectedByPhone: t.collectedBy?.phone ?? null,
    recordedById: t.recordedById,
    createdAt: t.createdAt,
  };
}

// ---------------------------------------------------------------- helpers

async function loadCustomer(customerId: Types.ObjectId): Promise<Customer> {
  const customer = await CustomerModel.findById(customerId);
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', 404);
  return customer;
}

/**
 * What the account held at an instant, read off the statement rather than the
 * account.
 *
 * `SavingsAccount.balance` is only ever the balance NOW. A transaction typed
 * in for last Tuesday belongs between the rows either side of it, and what it
 * leaves behind is last Tuesday's balance plus its own effect — so the figure
 * it is built from has to be found where it sits, not at the end.
 */
async function balanceAsOf(
  session: mongoose.ClientSession,
  accountId: Types.ObjectId,
  at: Date,
): Promise<number> {
  const last = await SavingsTxnModel.findOne(
    { accountId, createdAt: { $lte: at }, ...NOT_TRASHED },
    { balanceAfter: 1 },
  )
    .sort({ createdAt: -1, _id: -1 })
    .session(session);
  return last?.balanceAfter ?? 0;
}

/**
 * Moves the running balance of everything recorded after an instant.
 *
 * Every savings row carries the balance the account stood at once it landed,
 * and the statement is read down that column. Insert a row into the middle of
 * that history and every figure below it is out by the amount inserted, so
 * they are all moved together, inside the same transaction that writes the
 * row. Appending to the end — the ordinary case — finds nothing to move.
 *
 * Money going out is checked before it is applied: history that has already
 * happened cannot be made to show an overdrawn account by something typed in
 * underneath it.
 */
async function shiftBalancesAfter(
  session: mongoose.ClientSession,
  accountId: Types.ObjectId,
  at: Date,
  delta: number,
): Promise<void> {
  if (delta === 0) return;
  const later = { accountId, createdAt: { $gt: at }, ...NOT_TRASHED };
  if (delta < 0) {
    const lowest = await SavingsTxnModel.findOne(later, { balanceAfter: 1 })
      .sort({ balanceAfter: 1 })
      .session(session);
    if (lowest && lowest.balanceAfter + delta < 0) {
      throw new AppError(
        'BACKDATE_OVERDRAWS',
        'Taking that out on that day would leave the account overdrawn later in its history',
        422,
        {
          lowestBalanceAfter: lowest.balanceAfter,
          shortfall: -(lowest.balanceAfter + delta),
        },
      );
    }
  }
  await SavingsTxnModel.updateMany(later, { $inc: { balanceAfter: delta } }, { session });
}

/**
 * Refuses taking money out of a loan savings account by any road but the
 * loan: a cash withdrawal, a portal request, a transfer to another product.
 * Exported for the transfers and portal modules, which reach savings balances
 * on their own.
 */
export function assertNotLoanSavings(account: { accountType: string }): void {
  if (isLoanSavings(account)) {
    throw new AppError(
      'LOAN_SAVINGS_LOCKED',
      'Money in a loan savings account can only be used to repay the loan',
      422,
    );
  }
}

/**
 * Takes money out of a loan savings account to repay its holder's loan, INSIDE
 * the caller's transaction — the loan side is written in the same one, so the
 * money is never out of the account without being on the loan.
 *
 * No fee, no floor and no once-a-day limit: none of the withdrawal rules are
 * about this, because nothing is being withdrawn. The row reads as a transfer
 * leg (`channel: 'transfer'`), which keeps it out of the cash totals — the
 * cash arrived when it was deposited — and out of reach of the trash.
 */
export async function debitLoanSavingsInTxn(
  session: mongoose.ClientSession,
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  amount: number,
  loanId: Types.ObjectId,
  idempotencyKey: string,
  requestId?: string,
): Promise<{ balanceAfter: number }> {
  const account = await SavingsAccountModel.findOne({
    _id: accountId,
    status: 'active',
    ...NOT_TRASHED,
  }).session(session);
  if (!account) throw new AppError('ACCOUNT_NOT_ACTIVE', 'Loan savings account is not active', 422);
  if (!isLoanSavings(account)) {
    throw new AppError('NOT_LOAN_SAVINGS', 'That is not a loan savings account', 422);
  }
  if (amount > account.balance) {
    throw new AppError(
      'EXCEEDS_AVAILABLE',
      `Only ${formatGhs(account.balance)} is in the loan savings account`,
      422,
      { available: account.balance },
    );
  }
  const balanceAfter = account.balance - amount;
  const upd = await SavingsAccountModel.updateOne(
    { _id: account._id, status: 'active', balance: account.balance, ...NOT_TRASHED },
    { $inc: { balance: -amount } },
    { session },
  );
  if (upd.modifiedCount !== 1) {
    throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
  }
  await SavingsTxnModel.create(
    [
      {
        accountId: account._id,
        customerId: account.customerId,
        type: 'withdrawal',
        amount,
        fee: 0,
        balanceAfter,
        channel: 'transfer',
        accraDay: accraDay(),
        recordedById: new Types.ObjectId(actor.sub),
        idempotencyKey: `loan-savings:${idempotencyKey}`,
      },
    ],
    { session },
  );
  await audit(
    {
      actorId: actor.sub,
      action: 'savings.withdrawal.record',
      entityType: 'savings-account',
      entityId: account._id,
      amountBefore: account.balance,
      amountAfter: balanceAfter,
      after: { amount, fee: 0, via: 'loan-repayment', loanId: loanId.toHexString() },
      ...(requestId !== undefined ? { requestId } : {}),
    },
    session,
  );
  return { balanceAfter };
}

/**
 * Puts money that repaid a loan back into the savings account it came from,
 * INSIDE the caller's transaction, when that loan is deleted. A new deposit
 * dated today rather than an erased withdrawal: every later row's
 * `balanceAfter` stays true. A transfer leg, so it stays out of the cash
 * totals — no cash crossed the counter. Any withdrawal fee the original
 * transfer charged is not refunded.
 */
export async function refundToSavingsInTxn(
  session: mongoose.ClientSession,
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  amount: number,
  loanId: Types.ObjectId,
  requestId?: string,
): Promise<{ balanceAfter: number }> {
  const account = await SavingsAccountModel.findOne({
    _id: accountId,
    status: 'active',
    ...NOT_TRASHED,
  }).session(session);
  if (!account) {
    throw new AppError(
      'ACCOUNT_NOT_ACTIVE',
      'The savings account that repaid this loan is no longer open',
      422,
    );
  }
  const balanceAfter = account.balance + amount;
  const upd = await SavingsAccountModel.updateOne(
    { _id: account._id, status: 'active', balance: account.balance, ...NOT_TRASHED },
    { $inc: { balance: amount } },
    { session },
  );
  if (upd.modifiedCount !== 1) {
    throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
  }
  await SavingsTxnModel.create(
    [
      {
        accountId: account._id,
        customerId: account.customerId,
        type: 'deposit',
        amount,
        balanceAfter,
        channel: 'transfer',
        accraDay: accraDay(),
        recordedById: new Types.ObjectId(actor.sub),
        idempotencyKey: `loan-trash:${loanId.toHexString()}:${account._id.toHexString()}`,
      },
    ],
    { session },
  );
  await audit(
    {
      actorId: actor.sub,
      action: 'savings.deposit.record',
      entityType: 'savings-account',
      entityId: account._id,
      amountBefore: account.balance,
      amountAfter: balanceAfter,
      after: { amount, via: 'loan-deleted', loanId: loanId.toHexString() },
      ...(requestId !== undefined ? { requestId } : {}),
    },
    session,
  );
  return { balanceAfter };
}

function mapDuplicateKey(err: unknown): never {
  if (err instanceof MongoServerError && err.code === 11000) {
    const keys = Object.keys((err.keyPattern as Record<string, unknown> | undefined) ?? {});
    if (keys.includes('accraDay')) {
      throw new AppError(
        'WITHDRAWAL_LIMIT',
        'Only one withdrawal (or closure) is allowed per day on an account',
        409,
      );
    }
  }
  throw err as Error;
}

/**
 * The terms a fixed deposit is opened on (client decision, 6 Oct 2026): it is
 * a child's account — the holder under 18 that day — kept for them by an
 * adult customer, and it runs at least six months.
 */
async function assertFixedDepositTerms(
  holder: Customer,
  terms: { guardianId: Types.ObjectId; termMonths: number },
): Promise<void> {
  if (!isMinor(holder.dateOfBirth)) {
    throw new AppError(
      'FIXED_DEPOSIT_CHILDREN_ONLY',
      'A fixed deposit is opened for a child — this customer is 18 or older, or has no date of birth on file',
      422,
    );
  }
  if (terms.guardianId.equals(holder._id)) {
    throw new AppError('GUARDIAN_INVALID', 'A child cannot be their own guardian', 422);
  }
  const guardian = await CustomerModel.findOne({ _id: terms.guardianId, ...NOT_TRASHED });
  if (!guardian) throw new AppError('GUARDIAN_NOT_FOUND', 'That guardian is not on our books', 404);
  if (guardian.status !== 'active') {
    throw new AppError('GUARDIAN_INVALID', `${guardian.fullName} is deactivated`, 422);
  }
  if (isMinor(guardian.dateOfBirth)) {
    throw new AppError(
      'GUARDIAN_INVALID',
      `${guardian.fullName} is under 18 and cannot be a guardian`,
      422,
    );
  }
  if (!Number.isInteger(terms.termMonths) || terms.termMonths < FIXED_MIN_MONTHS) {
    throw new AppError(
      'TERM_TOO_SHORT',
      `A fixed deposit runs at least ${String(FIXED_MIN_MONTHS)} months`,
      422,
      { minimum: FIXED_MIN_MONTHS },
    );
  }
}

/** Guardian names by id, for the accounts that have one. */
async function guardianNames(accounts: SavingsAccount[]): Promise<Map<string, string>> {
  const ids = [
    ...new Set(accounts.flatMap((a) => (a.guardianId ? [a.guardianId.toHexString()] : []))),
  ];
  if (ids.length === 0) return new Map();
  const people = await CustomerModel.find({ _id: { $in: ids } }, { fullName: 1 });
  return new Map(people.map((c) => [c._id.toHexString(), c.fullName]));
}

/** Where a fixed deposit's messages go: to the guardian, who is the one paid. */
async function smsRecipient(
  account: SavingsAccount,
  holder: Customer | null,
): Promise<string | undefined> {
  if (account.guardianId) {
    const guardian = await CustomerModel.findById(account.guardianId, { phone: 1 });
    if (guardian) return guardian.phone;
  }
  return holder?.phone;
}

// ---------------------------------------------------------------- accounts

export async function openAccount(
  actor: AccessTokenPayload,
  customerId: Types.ObjectId,
  initialDeposit: number | undefined,
  idempotencyKey: string | undefined,
  channel: Channel,
  accountType: SavingsAccountType = 'standard',
  requestId?: string,
  /** Required for, and only for, a fixed deposit. */
  fixed?: { guardianId: Types.ObjectId; termMonths: number },
  /**
   * The collector the first deposit was taken by, when the office is opening
   * the account with money a collector brought back. Filed under them, the
   * attendant kept as who typed it — as on any deposit.
   */
  collectorId?: Types.ObjectId,
): Promise<{ account: PublicSavingsAccount; initialTxn?: PublicSavingsTxn }> {
  const attribution = await resolveAttribution(actor, collectorId);
  const customer = await CustomerModel.findOne({ _id: customerId, ...NOT_TRASHED });
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', 404);
  if (customer.status !== 'active') {
    throw new AppError('CUSTOMER_INACTIVE', 'Customer is not active', 422);
  }
  if (accountType === 'fixed') {
    if (!fixed) {
      throw new AppError(
        'FIXED_DEPOSIT_INCOMPLETE',
        'A fixed deposit needs a guardian and a term',
        422,
      );
    }
    await assertFixedDepositTerms(customer, fixed);
  }
  // Loan savings is retired (client decision, 23 Oct 2026).
  if (accountType === 'loan') {
    throw new AppError('LOAN_SAVINGS_RETIRED', 'Loan savings accounts are no longer opened', 422);
  }

  // Reserved before the session opens: the counter must not join the money
  // transaction (see lib/account-number.ts). A rolled-back opening leaves a
  // gap in the sequence, which is harmless.
  let accountNumber = await nextAccountNumber('SV');

  const session = await mongoose.startSession();
  let account!: SavingsAccount;
  let initialTxn: SavingsTxn | undefined;
  try {
    await session.withTransaction(async () => {
      let created;
      for (let attempt = 0; ; attempt++) {
        try {
          [created] = await SavingsAccountModel.create(
            [
              {
                accountNumber,
                customerId,
                accountType,
                ...(accountType === 'fixed' && fixed
                  ? {
                      guardianId: fixed.guardianId,
                      termMonths: fixed.termMonths,
                      // Counted from the day it opens, as the term was agreed.
                      maturesOn: maturityAfter(accraDay(), fixed.termMonths),
                    }
                  : {}),
                balance: initialDeposit ?? 0,
                openedById: new Types.ObjectId(actor.sub),
              },
            ],
            { session },
          );
          break;
        } catch (err) {
          // Sequential numbers shouldn't collide, but a concurrent migration or
          // a stale counter could — take the next one rather than fail the open.
          if (err instanceof MongoServerError && err.code === 11000 && attempt < 5) {
            accountNumber = await nextAccountNumber('SV');
            continue;
          }
          throw err;
        }
      }
      account = created as SavingsAccount;

      await audit(
        {
          actorId: actor.sub,
          action: 'savings.account.open',
          entityType: 'savings-account',
          entityId: account._id,
          amountAfter: initialDeposit ?? 0,
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );

      if (initialDeposit !== undefined) {
        const [txn] = await SavingsTxnModel.create(
          [
            {
              accountId: account._id,
              customerId,
              type: 'deposit',
              amount: initialDeposit,
              balanceAfter: initialDeposit,
              channel,
              accraDay: accraDay(),
              recordedById: attribution.recordedById,
              ...(attribution.enteredById ? { enteredById: attribution.enteredById } : {}),
              ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            },
          ],
          { session },
        );
        initialTxn = txn;
      }
    });
  } finally {
    await session.endSession();
  }

  emitAdminEvent('savings.account.opened', {
    id: account._id.toHexString(),
    customerId: customerId.toHexString(),
    customerName: customer.fullName,
    balance: account.balance,
  });
  return {
    account: toPublicSavingsAccount(account),
    ...(initialTxn ? { initialTxn: toPublicTxn(initialTxn) } : {}),
  };
}

export async function listAccounts(
  actor: AccessTokenPayload,
  query: ListAccountsQuery,
): Promise<{
  items: PublicSavingsAccount[];
  page: number;
  limit: number;
  total: number;
  totals: SavingsTotals;
}> {
  const filter: Record<string, unknown> = { ...NOT_TRASHED };
  if (query.customerId) filter.customerId = query.customerId;
  if (query.guardianId) filter.guardianId = query.guardianId;
  if (query.accountType) filter.accountType = query.accountType;
  if (query.status) filter.status = query.status;
  if (query.accountNumber !== undefined) filter.accountNumber = query.accountNumber;
  const dateFilter = createdAtFilter(query.from, query.to);
  if (dateFilter) filter.createdAt = dateFilter;

  // Fuzzy: match by customer (typo-tolerant name/phone) or account number prefix.
  if (query.search !== undefined) {
    const customerIds = await fuzzyCustomerIds(query.search);
    const or: Record<string, unknown>[] = [{ customerId: { $in: customerIds } }];
    if (/^\d{2,10}$/.test(query.search)) {
      or.push({ accountNumber: { $regex: `^${query.search}` } });
    }
    filter.$or = or;
  }

  // Top-level customerId condition — ANDed with the search $or by Mongo, so an
  // account-number search cannot reach outside the collector's round.
  const scoped = await withCustomerScope(actor, filter);

  const [accounts, total, totals] = await Promise.all([
    SavingsAccountModel.find(scoped)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    SavingsAccountModel.countDocuments(scoped),
    savingsTotals(scoped),
  ]);

  const unique = [...new Set(accounts.map((a) => a.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: unique } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  const guardians = await guardianNames(accounts);
  return {
    items: accounts.map((a) => ({
      ...toPublicSavingsAccount(a),
      customerName: names.get(a.customerId.toHexString()) ?? '',
      ...(a.guardianId ? { guardianName: guardians.get(a.guardianId.toHexString()) ?? '' } : {}),
    })),
    page: query.page,
    limit: query.limit,
    total,
    totals,
  };
}

/**
 * The book in money, across the whole filter rather than the page: what the
 * open accounts hold, how many are open, and what went in and out of every
 * account in the filter, with the fees kept.
 */
export interface SavingsTotals {
  /** Held on the open accounts in the filter. */
  balance: number;
  activeCount: number;
  /** Paid in, ever, to the accounts in the filter. */
  deposited: number;
  /** Handed out (withdrawals and closures), fees not included. */
  withdrawn: number;
  /** The GHS 10 withdrawal fees kept. */
  fees: number;
}

async function savingsTotals(filter: Record<string, unknown>): Promise<SavingsTotals> {
  const [held] = await SavingsAccountModel.aggregate<{ balance: number; count: number }>([
    // ANDed, not spread: a filter already on `status: 'closed'` must hold nothing.
    { $match: { $and: [filter, { status: 'active' }] } },
    { $group: { _id: null, balance: { $sum: '$balance' }, count: { $sum: 1 } } },
  ]);
  const ids = await SavingsAccountModel.distinct('_id', filter);
  const moved = await SavingsTxnModel.aggregate<{ _id: string; amount: number; fee: number }>([
    { $match: { accountId: { $in: ids }, ...NOT_TRASHED } },
    {
      $group: {
        _id: '$type',
        amount: { $sum: '$amount' },
        fee: { $sum: { $ifNull: ['$fee', 0] } },
      },
    },
  ]);
  const by = (type: string) => moved.find((m) => m._id === type);
  return {
    balance: held?.balance ?? 0,
    activeCount: held?.count ?? 0,
    deposited: by('deposit')?.amount ?? 0,
    withdrawn: (by('withdrawal')?.amount ?? 0) + (by('closure')?.amount ?? 0),
    fees: moved.reduce((sum, m) => sum + m.fee, 0),
  };
}

export async function getAccount(
  actor: AccessTokenPayload,
  id: Types.ObjectId,
): Promise<PublicSavingsAccount> {
  const account = await SavingsAccountModel.findOne({ _id: id, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  await assertCanActOnCustomer(actor, account.customerId);
  const guardians = await guardianNames([account]);
  const guardianName = account.guardianId
    ? guardians.get(account.guardianId.toHexString())
    : undefined;
  return {
    ...toPublicSavingsAccount(account),
    ...(guardianName !== undefined ? { guardianName } : {}),
  };
}

export async function listTransactions(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  query: ListTxnsQuery,
): Promise<{ items: PublicSavingsTxn[]; page: number; limit: number; total: number }> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  await assertCanActOnCustomer(actor, account.customerId);

  const txnFilter: Record<string, unknown> = { accountId, ...NOT_TRASHED };
  const txnDateFilter = createdAtFilter(query.from, query.to);
  if (txnDateFilter) txnFilter.createdAt = txnDateFilter;
  const [txns, total] = await Promise.all([
    SavingsTxnModel.find(txnFilter)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    SavingsTxnModel.countDocuments(txnFilter),
  ]);
  return { items: txns.map(toPublicTxn), page: query.page, limit: query.limit, total };
}

// ---------------------------------------------------------------- deposit

export interface TxnResult {
  txn: PublicSavingsTxn;
  account: PublicSavingsAccount;
  replayed: boolean;
}

export async function deposit(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  amount: number,
  idempotencyKey: string,
  channel: Channel,
  requestId?: string,
  occurredOn?: string,
  /** The collector this was taken by, when the office is entering it for them. */
  collectorId?: Types.ObjectId,
): Promise<TxnResult> {
  // The day the money changed hands. Resolved before anything is read, so a
  // date the server will not accept costs nothing.
  const at = collectorId
    ? resolveRoundEntryDate(actor, occurredOn)
    : resolveOccurredAt(actor, occurredOn);
  const attribution = await resolveAttribution(actor, collectorId);
  const existing = await SavingsTxnModel.findOne({ idempotencyKey });
  if (existing) {
    if (existing.deletedAt) {
      throw new AppError(
        'CONFLICT',
        'The original transaction was moved to the trash — use a new idempotency key',
        409,
      );
    }
    const account = await SavingsAccountModel.findById(existing.accountId);
    if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
    return { txn: toPublicTxn(existing), account: toPublicSavingsAccount(account), replayed: true };
  }

  const pre = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Account not found', 404);
  await assertCanActOnCustomer(actor, pre.customerId);
  await loadCustomer(pre.customerId);

  const backdated = occurredOn !== undefined;
  const session = await mongoose.startSession();
  let txn!: SavingsTxn;
  try {
    await session.withTransaction(async () => {
      const account = await SavingsAccountModel.findOne({
        _id: accountId,
        status: 'active',
        ...NOT_TRASHED,
      }).session(session);
      if (!account) throw new AppError('ACCOUNT_NOT_ACTIVE', 'Account is not active', 422);

      const upd = await SavingsAccountModel.updateOne(
        { _id: account._id, status: 'active', balance: account.balance, ...NOT_TRASHED },
        { $inc: { balance: amount } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }

      // Where this row sits in the statement. Dated now — every ordinary
      // deposit — that is the end of it and the account's own balance is the
      // answer; dated back, it is whatever the account held that day.
      const opening = backdated ? await balanceAsOf(session, account._id, at) : account.balance;
      // Only a dated-back row has anything below it to move. Skipped outright
      // otherwise, so the path every ordinary deposit takes is the one it
      // always took.
      if (backdated) await shiftBalancesAfter(session, account._id, at, amount);

      const [created] = await SavingsTxnModel.create(
        [
          {
            accountId: account._id,
            customerId: account.customerId,
            type: 'deposit',
            amount,
            balanceAfter: opening + amount,
            channel,
            accraDay: accraDay(at),
            recordedById: attribution.recordedById,
            ...(attribution.enteredById ? { enteredById: attribution.enteredById } : {}),
            idempotencyKey,
            // `createdAt` is the day the money moved and is what the ledger,
            // the dashboard and the statement read; `updatedAt` is when the
            // row was written. The two differ only on a backdated entry.
            createdAt: at,
            updatedAt: new Date(),
          },
        ],
        { session, timestamps: false },
      );
      txn = created as SavingsTxn;

      await audit(
        {
          actorId: actor.sub,
          action: 'savings.deposit.record',
          entityType: 'savings-account',
          entityId: account._id,
          amountBefore: account.balance,
          amountAfter: account.balance + amount,
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const after = await SavingsAccountModel.findById(accountId);
  if (!after) throw new AppError('NOT_FOUND', 'Account not found', 404);

  emitAdminEvent('savings.txn', {
    accountId: accountId.toHexString(),
    customerId: pre.customerId.toHexString(),
    type: 'deposit',
    amount,
    balance: after.balance,
  });
  return { txn: toPublicTxn(txn), account: toPublicSavingsAccount(after), replayed: false };
}

// ---------------------------------------------------------------- withdrawal

export async function withdraw(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  amount: number,
  idempotencyKey: string,
  requestId?: string,
  occurredOn?: string,
  collectedBy?: CollectedBy,
): Promise<TxnResult> {
  // The day the customer was handed the cash.
  const at = resolveOccurredAt(actor, occurredOn);
  const backdated = occurredOn !== undefined;
  const existing = await SavingsTxnModel.findOne({ idempotencyKey });
  if (existing) {
    if (existing.deletedAt) {
      throw new AppError(
        'CONFLICT',
        'The original transaction was moved to the trash — use a new idempotency key',
        409,
      );
    }
    const account = await SavingsAccountModel.findById(existing.accountId);
    if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
    return { txn: toPublicTxn(existing), account: toPublicSavingsAccount(account), replayed: true };
  }

  const pre = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Account not found', 404);
  assertNotLoanSavings(pre);
  const customer = await CustomerModel.findById(pre.customerId);

  const session = await mongoose.startSession();
  let txn!: SavingsTxn;
  try {
    await session.withTransaction(async () => {
      const account = await SavingsAccountModel.findOne({
        _id: accountId,
        status: 'active',
        ...NOT_TRASHED,
      }).session(session);
      if (!account) throw new AppError('ACCOUNT_NOT_ACTIVE', 'Account is not active', 422);

      // One withdrawal per account per day, on the day it is dated — which on
      // a backdated entry is not today. The unique index enforces the same
      // rule underneath, so a race arrives as a duplicate key rather than a
      // second withdrawal.
      const day = accraDay(at);
      const dayCashOut = await SavingsTxnModel.findOne({
        accountId: account._id,
        accraDay: day,
        countsTowardDailyLimit: true,
      }).session(session);
      if (dayCashOut) {
        throw new AppError(
          'WITHDRAWAL_LIMIT',
          'Only one withdrawal is allowed per day on an account',
          409,
        );
      }

      // What the account could give up THAT day: the minimum balance and the
      // fee are the rules that applied then, so they are applied to the
      // balance as it stood then rather than to today's.
      const opening = backdated ? await balanceAsOf(session, account._id, at) : account.balance;
      // A fixed deposit pays out free from its maturity day — the day this is
      // dated, like everything else here.
      const matured = isMatured(account, day);
      let computation;
      try {
        computation = computeWithdrawal(opening, amount, matured);
      } catch (err) {
        if (err instanceof RangeError) {
          throw new AppError('EXCEEDS_AVAILABLE', 'Amount exceeds the available balance', 422, {
            available: availableToWithdraw(opening, matured),
          });
        }
        throw err;
      }

      const upd = await SavingsAccountModel.updateOne(
        { _id: account._id, status: 'active', balance: account.balance, ...NOT_TRASHED },
        { $inc: { balance: -computation.totalDebit } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }

      // Everything recorded after it drops by what left the account. Nothing
      // is below an ordinary withdrawal, so it is skipped there.
      if (backdated) {
        await shiftBalancesAfter(session, account._id, at, -computation.totalDebit);
      }

      const [created] = await SavingsTxnModel.create(
        [
          {
            accountId: account._id,
            customerId: account.customerId,
            type: 'withdrawal',
            amount,
            fee: computation.fee,
            balanceAfter: computation.balanceAfter,
            channel: 'cash',
            accraDay: day,
            countsTowardDailyLimit: true,
            ...(collectedBy ? { collectedBy } : {}),
            recordedById: new Types.ObjectId(actor.sub),
            idempotencyKey,
            createdAt: at,
            updatedAt: new Date(),
          },
        ],
        { session, timestamps: false },
      );
      txn = created as SavingsTxn;
      // The flat fee is Yadah's: it goes to the commission account.
      await recordSavingsFee(session, txn);

      await audit(
        {
          actorId: actor.sub,
          action: 'savings.withdrawal.record',
          entityType: 'savings-account',
          entityId: account._id,
          amountBefore: account.balance,
          amountAfter: computation.balanceAfter,
          after: { amount, fee: computation.fee, ...(collectedBy ? { collectedBy } : {}) },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } catch (err) {
    mapDuplicateKey(err);
  } finally {
    await session.endSession();
  }

  const after = await SavingsAccountModel.findById(accountId);
  if (!after) throw new AppError('NOT_FOUND', 'Account not found', 404);

  const withdrawalTo = await smsRecipient(after, customer);
  if (withdrawalTo) {
    await enqueueSms({
      to: withdrawalTo,
      template: 'savings-withdrawal',
      message:
        `Yadah: withdrawal of ${formatGhs(txn.amount)} processed on acct ${after.accountNumber} ` +
        `(fee ${formatGhs(txn.fee ?? 0)}). New balance: ${formatGhs(after.balance)}.` +
        // Told to the holder, so a collection they never sent anyone for is noticed.
        (collectedBy ? ` Collected by ${collectedBy.name} (${collectedBy.phone}).` : ''),
      relatedEntityType: 'savings-txn',
      relatedEntityId: txn._id,
    });
  }
  emitAdminEvent('savings.txn', {
    accountId: accountId.toHexString(),
    customerId: pre.customerId.toHexString(),
    type: 'withdrawal',
    amount,
    balance: after.balance,
  });
  return { txn: toPublicTxn(txn), account: toPublicSavingsAccount(after), replayed: false };
}

// ---------------------------------------------------------------- closure

export interface SavingsClosureResult {
  account: PublicSavingsAccount;
  fee: number;
  payout: number;
  flagged: boolean;
}

/**
 * Give an account a different number, by hand. Office only, audited, and the
 * number must be free. A stop-gap (1 Oct 2026) for numbers issued under the
 * monthly-restart rule before the sequence script has run, and the fix for a
 * number quoted wrongly at opening. Nothing else about the account changes.
 */
export async function changeAccountNumber(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  accountNumber: string,
  requestId?: string,
): Promise<PublicSavingsAccount> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const before = account.accountNumber;
  if (before === accountNumber) return getAccount(actor, accountId);

  const taken = await SavingsAccountModel.findOne({ accountNumber }, { _id: 1 });
  if (taken) {
    throw new AppError('NUMBER_TAKEN', `${accountNumber} is already another account's number`, 409);
  }
  try {
    const upd = await SavingsAccountModel.updateOne(
      { _id: accountId, accountNumber: before },
      { $set: { accountNumber } },
      { runValidators: true },
    );
    if (upd.matchedCount !== 1)
      throw new AppError('CONFLICT', 'Account was updated concurrently', 409);
  } catch (err) {
    // The unique index is the last word on "free": two offices racing for the
    // same number both pass the check above and one loses here.
    if (err instanceof MongoServerError && err.code === 11000) {
      throw new AppError(
        'NUMBER_TAKEN',
        `${accountNumber} is already another account's number`,
        409,
      );
    }
    throw err;
  }
  await audit({
    actorId: actor.sub,
    action: 'savings.account.renumber',
    entityType: 'savings-account',
    entityId: accountId,
    before: { accountNumber: before },
    after: { accountNumber },
    ...(requestId !== undefined ? { requestId } : {}),
  });
  return getAccount(actor, accountId);
}

export async function closeAccount(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  requestId?: string,
): Promise<SavingsClosureResult> {
  const pre = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Account not found', 404);
  if (pre.status === 'closed')
    throw new AppError('ALREADY_CLOSED', 'Account is already closed', 409);
  // A loan savings account closes only once there is nothing in it: closing
  // pays the balance out, and its money goes to the loan or nowhere.
  if (isLoanSavings(pre) && pre.balance > 0) {
    throw new AppError(
      'LOAN_SAVINGS_LOCKED',
      `${formatGhs(pre.balance)} is still in this loan savings account — it can only go to the loan`,
      422,
    );
  }
  const customer = await CustomerModel.findById(pre.customerId);

  const session = await mongoose.startSession();
  let result!: SavingsClosureResult;
  try {
    await session.withTransaction(async () => {
      const account = await SavingsAccountModel.findOne({
        _id: accountId,
        status: 'active',
        ...NOT_TRASHED,
      }).session(session);
      if (!account) throw new AppError('ALREADY_CLOSED', 'Account is already closed', 409);

      const today = accraDay();
      const todayCashOut = await SavingsTxnModel.findOne({
        accountId: account._id,
        accraDay: today,
        countsTowardDailyLimit: true,
      }).session(session);
      if (todayCashOut) {
        throw new AppError(
          'WITHDRAWAL_LIMIT',
          'Only one withdrawal (or closure) is allowed per day on an account',
          409,
        );
      }

      // An empty loan savings account closes free, like a matured one.
      const { fee, payout, flagged } = computeSavingsClosure(
        account.balance,
        isMatured(account, today) || isLoanSavings(account),
      );
      const now = new Date();
      const upd = await SavingsAccountModel.updateOne(
        { _id: account._id, status: 'active', balance: account.balance, ...NOT_TRASHED },
        {
          $set: {
            status: 'closed',
            balance: 0,
            closedAt: now,
            closedById: new Types.ObjectId(actor.sub),
          },
        },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }

      const [closure] = await SavingsTxnModel.create(
        [
          {
            accountId: account._id,
            customerId: account.customerId,
            type: 'closure',
            amount: payout,
            fee,
            balanceAfter: 0,
            channel: 'cash',
            accraDay: today,
            countsTowardDailyLimit: true,
            recordedById: new Types.ObjectId(actor.sub),
          },
        ],
        { session },
      );
      if (closure) await recordSavingsFee(session, closure);

      await audit(
        {
          actorId: actor.sub,
          action: 'savings.account.close',
          entityType: 'savings-account',
          entityId: account._id,
          amountBefore: account.balance,
          amountAfter: payout,
          after: { fee, payout, flagged },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );

      account.status = 'closed';
      account.balance = 0;
      account.closedAt = now;
      result = { account: toPublicSavingsAccount(account), fee, payout, flagged };
    });
  } catch (err) {
    mapDuplicateKey(err);
  } finally {
    await session.endSession();
  }

  const closureTo = await smsRecipient(pre, customer);
  if (closureTo) {
    await enqueueSms({
      to: closureTo,
      template: 'savings-closure',
      message:
        `Yadah: savings acct ${pre.accountNumber} has been closed. Payout: ${formatGhs(result.payout)} ` +
        `(fee ${formatGhs(result.fee)}). Please collect at the office.`,
      relatedEntityType: 'savings-account',
      relatedEntityId: accountId,
    });
  }
  emitAdminEvent('savings.account.closed', {
    id: accountId.toHexString(),
    customerId: pre.customerId.toHexString(),
    customerName: customer?.fullName ?? '',
    payout: result.payout,
    fee: result.fee,
    flagged: result.flagged,
  });
  return result;
}

// ---------------------------------------------------------------- trash

export interface TrashedSavingsAccount extends PublicSavingsAccount {
  deletedAt: Date;
  deletedById?: string;
  deleteReason?: string;
}

/** Only called on docs known to be trashed, so deletedAt is set. */
function toTrashedSavingsAccount(a: SavingsAccount): TrashedSavingsAccount {
  return {
    ...toPublicSavingsAccount(a),
    deletedAt: requireDeletedAt(a.deletedAt),
    ...(a.deletedById !== undefined ? { deletedById: a.deletedById.toHexString() } : {}),
    ...(a.deleteReason !== undefined ? { deleteReason: a.deleteReason } : {}),
  };
}

/**
 * Delete a savings account, reversing its money (admin/manager, client
 * decision 23 Oct 2026). Any account, whatever it holds: the account and all
 * its live transactions go to the trash together, so every deposit and
 * withdrawal leaves the books and the withdrawal fees come back out of the
 * commission account. The standing balance is the customer's own money, cash
 * for the office to hand back. The balance is left on the record untouched so
 * a restore brings the account back exactly as it was. All in one transaction.
 */
export async function trashSavingsAccount(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  reason: string | undefined,
  requestId?: string,
): Promise<{ account: TrashedSavingsAccount }> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);

  const now = new Date();
  const deleted = {
    deletedAt: now,
    deletedById: new Types.ObjectId(actor.sub),
    ...(reason !== undefined ? { deleteReason: reason } : {}),
  };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const live = await SavingsTxnModel.find({ accountId, ...NOT_TRASHED }, { _id: 1 }).session(
        session,
      );
      const acctUpd = await SavingsAccountModel.updateOne(
        { _id: account._id, ...NOT_TRASHED },
        { $set: deleted },
        { session },
      );
      if (acctUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }
      if (live.length > 0) {
        // The txns are trashed on the SAME instant as the account, which is
        // how a restore tells them apart from one trashed on its own earlier.
        await SavingsTxnModel.updateMany(
          { accountId, ...NOT_TRASHED },
          { $set: deleted, $unset: { countsTowardDailyLimit: '' } },
          { session },
        );
        // Every withdrawal fee this account earned leaves the commission account.
        await CommissionModel.deleteMany(
          { savingsTxnId: { $in: live.map((t) => t._id) } },
          { session },
        );
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'savings.account.trash',
          entityType: 'savings-account',
          entityId: account._id,
          amountBefore: account.balance,
          amountAfter: 0,
          before: { status: account.status, deletedAt: null },
          after: {
            status: account.status,
            deletedAt: now.toISOString(),
            txnsRemoved: live.length,
            ...(reason !== undefined ? { reason } : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  account.deletedAt = now;
  account.deletedById = new Types.ObjectId(actor.sub);
  if (reason !== undefined) account.deleteReason = reason;
  emitAdminEvent('savings.account.trashed', {
    id: account._id.toHexString(),
    accountNumber: account.accountNumber,
    customerId: account.customerId.toHexString(),
  });
  return { account: toTrashedSavingsAccount(account) };
}

export async function restoreSavingsAccount(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  requestId?: string,
): Promise<{ account: PublicSavingsAccount }> {
  const account = await SavingsAccountModel.findById(accountId);
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  if (!account.deletedAt) {
    throw new AppError('NOT_TRASHED', 'Savings account is not in the trash', 409);
  }
  const owner = await CustomerModel.findOne({ _id: account.customerId, ...NOT_TRASHED });
  if (!owner) {
    throw new AppError(
      'CANNOT_RESTORE',
      'The customer is in the trash — restore the customer first',
      422,
    );
  }

  // The transactions trashed with the account (same instant) come back with it;
  // one trashed on its own earlier, at a different instant, stays in the trash.
  const deletedAt = account.deletedAt;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await SavingsAccountModel.updateOne(
        { _id: account._id },
        { $set: { deletedAt: null }, $unset: { deletedById: '', deleteReason: '' } },
        { session },
      );
      const txns = await SavingsTxnModel.find({ accountId, deletedAt }).session(session);
      for (const txn of txns) {
        await SavingsTxnModel.updateOne(
          { _id: txn._id },
          {
            $set: {
              deletedAt: null,
              // Re-claims the 1-per-day slot these held; at most one a day, so
              // they cannot collide with each other.
              ...(txn.type === 'withdrawal' || txn.type === 'closure'
                ? { countsTowardDailyLimit: true }
                : {}),
            },
            $unset: { deletedById: '', deleteReason: '' },
          },
          { session },
        );
        // The fee each one kept goes back onto the commission account.
        await recordSavingsFee(session, txn);
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'savings.account.restore',
          entityType: 'savings-account',
          entityId: account._id,
          before: { status: account.status, deletedAt },
          after: { status: account.status, deletedAt: null, txnsRestored: txns.length },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } catch (err) {
    // A withdrawal's day may have been claimed by another account meanwhile.
    mapDuplicateKey(err);
  } finally {
    await session.endSession();
  }
  account.deletedAt = null;

  emitAdminEvent('savings.account.restored', {
    id: account._id.toHexString(),
    accountNumber: account.accountNumber,
    customerId: account.customerId.toHexString(),
  });
  return { account: toPublicSavingsAccount(account) };
}

export async function listSavingsAccountTrash(
  _actor: AccessTokenPayload,
  query: ListTrashQuery,
): Promise<{ items: TrashedSavingsAccount[]; page: number; limit: number; total: number }> {
  const filter = { deletedAt: { $ne: null } };
  const [accounts, total] = await Promise.all([
    SavingsAccountModel.find(filter)
      .sort({ deletedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    SavingsAccountModel.countDocuments(filter),
  ]);

  const unique = [...new Set(accounts.map((a) => a.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: unique } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  return {
    items: accounts.map((a) => ({
      ...toTrashedSavingsAccount(a),
      customerName: names.get(a.customerId.toHexString()) ?? '',
    })),
    page: query.page,
    limit: query.limit,
    total,
  };
}

/** A deleted savings transaction with the account and customer it belonged to,
 *  for the whole-branch trash list. */
export interface TrashedSavingsTxnRow {
  id: string;
  accountId: string;
  accountNumber: string;
  customerId: string;
  customerName: string;
  type: string;
  amount: number;
  fee: number;
  deletedAt: Date;
  deleteReason?: string;
}

/** Every deleted savings transaction across every account, newest first. Backs
 *  the branch-wide trash; restore is still per account. */
export async function listSavingsTxnTrashAll(
  query: ListTrashQuery,
): Promise<{ items: TrashedSavingsTxnRow[]; page: number; limit: number; total: number }> {
  // A trashed account's transactions went to the trash with it and come back
  // with it, so only the account is listed — not each of its transactions.
  const trashedAccountIds = await SavingsAccountModel.distinct('_id', { deletedAt: { $ne: null } });
  const filter = { deletedAt: { $ne: null }, accountId: { $nin: trashedAccountIds } };
  const [txns, total] = await Promise.all([
    SavingsTxnModel.find(filter)
      .sort({ deletedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    SavingsTxnModel.countDocuments(filter),
  ]);
  const accountIds = [...new Set(txns.map((t) => t.accountId.toHexString()))];
  const accounts = await SavingsAccountModel.find(
    { _id: { $in: accountIds } },
    { accountNumber: 1, customerId: 1 },
  );
  const acctById = new Map(accounts.map((a) => [a._id.toHexString(), a]));
  const custIds = [...new Set(accounts.map((a) => a.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: custIds } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  return {
    items: txns.map((t) => {
      const acct = acctById.get(t.accountId.toHexString());
      const customerId = acct?.customerId.toHexString() ?? '';
      return {
        id: t._id.toHexString(),
        accountId: t.accountId.toHexString(),
        accountNumber: acct?.accountNumber ?? '',
        customerId,
        customerName: names.get(customerId) ?? '',
        type: t.type,
        amount: t.amount,
        fee: t.fee ?? 0,
        deletedAt: requireDeletedAt(t.deletedAt),
        ...(t.deleteReason !== undefined ? { deleteReason: t.deleteReason } : {}),
      };
    }),
    page: query.page,
    limit: query.limit,
    total,
  };
}

// ---------------------------------------------------------------- txn trash

export interface TrashedSavingsTxn extends PublicSavingsTxn {
  deletedAt: Date;
  deletedById?: string;
  deleteReason?: string;
}

function toTrashedTxn(t: SavingsTxn): TrashedSavingsTxn {
  return {
    ...toPublicTxn(t),
    deletedAt: requireDeletedAt(t.deletedAt),
    ...(t.deletedById !== undefined ? { deletedById: t.deletedById.toHexString() } : {}),
    ...(t.deleteReason !== undefined ? { deleteReason: t.deleteReason } : {}),
  };
}

type BalanceTxn = Pick<SavingsTxn, '_id' | 'type' | 'amount' | 'fee' | 'createdAt'>;

/** One live transaction's effect on the balance: a deposit adds; a withdrawal
 *  takes the money and its fee. A closure never sits among an active account's
 *  live transactions. */
function balanceDelta(t: Pick<SavingsTxn, 'type' | 'amount' | 'fee'>): number {
  return t.type === 'deposit' ? t.amount : -(t.amount + (t.fee ?? 0));
}

/** The order the ledger reads in: when it happened, then the id as a tiebreak —
 *  the same ordering Mongo's `{ createdAt: 1, _id: 1 }` gives. */
function byLedgerOrder(a: BalanceTxn, b: BalanceTxn): number {
  return (
    a.createdAt.getTime() - b.createdAt.getTime() ||
    a._id.toHexString().localeCompare(b._id.toHexString())
  );
}

/**
 * Replays a set of live transactions in ledger order and returns the balance
 * each one leaves. Refuses (422) if the running balance ever drops below zero:
 * the account would have been overdrawn, so this is not a history that could
 * have happened, and the delete or restore that produced it is rejected.
 */
function replayBalances(
  ordered: readonly BalanceTxn[],
  code: string,
  message: string,
): { balances: Map<string, number>; final: number } {
  const balances = new Map<string, number>();
  let bal = 0;
  for (const t of [...ordered].sort(byLedgerOrder)) {
    bal += balanceDelta(t);
    if (bal < 0) throw new AppError(code, message, 422);
    balances.set(t._id.toHexString(), bal);
  }
  return { balances, final: bal };
}

/**
 * Move a transaction to the trash, reversing its balance effect (admin/manager,
 * client decision 23 Oct 2026). Any transaction, not only the newest: the
 * account's remaining transactions are replayed in ledger order and every later
 * running balance is rewritten, so removing one from the middle leaves the
 * history consistent. Refused when that replay would overdraw the account at
 * some later point — a position that could never have happened. Trashing a
 * withdrawal frees its 1-per-day slot; its fee leaves the commission account.
 */
export async function trashSavingsTxn(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  txnId: Types.ObjectId,
  reason: string | undefined,
  requestId?: string,
): Promise<{ txn: TrashedSavingsTxn; account: PublicSavingsAccount }> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const txn = await SavingsTxnModel.findOne({ _id: txnId, accountId, ...NOT_TRASHED });
  if (!txn) throw new AppError('NOT_FOUND', 'Transaction not found', 404);

  if (txn.type === 'closure') {
    throw new AppError('CANNOT_TRASH', 'Closure transactions cannot be moved to the trash', 422);
  }
  if (txn.channel === 'transfer') {
    throw new AppError(
      'CANNOT_TRASH',
      'Transactions created by a transfer cannot be trashed on their own',
      422,
    );
  }
  if (account.status !== 'active') {
    throw new AppError('CANNOT_TRASH', 'Only transactions on active accounts can be trashed', 422);
  }
  // An open correction request on this transaction must be decided first, or it
  // would be left pointing at nothing.
  const openRequest = await TxnCorrectionModel.exists({ txnId, status: 'pending' });
  if (openRequest) {
    throw new AppError(
      'CANNOT_TRASH',
      'A correction request is waiting on this transaction — decide it first',
      422,
    );
  }

  const now = new Date();
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const live = await SavingsTxnModel.find({ accountId, ...NOT_TRASHED })
        .sort({ createdAt: 1, _id: 1 })
        .session(session);
      const remaining = live.filter((t) => !t._id.equals(txnId));
      const { balances, final } = replayBalances(
        remaining,
        'CANNOT_TRASH',
        'Deleting this would overdraw the account at a later point',
      );

      const upd = await SavingsAccountModel.updateOne(
        { _id: accountId, status: 'active', balance: account.balance, ...NOT_TRASHED },
        { $set: { balance: final } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }
      // Every later transaction's running balance shifts by what this one moved.
      for (const t of remaining) {
        const b = balances.get(t._id.toHexString()) ?? 0;
        if (b !== t.balanceAfter) {
          await SavingsTxnModel.updateOne(
            { _id: t._id },
            { $set: { balanceAfter: b } },
            { session },
          );
        }
      }
      const txnUpd = await SavingsTxnModel.updateOne(
        { _id: txnId, deletedAt: null },
        {
          $set: {
            deletedAt: now,
            deletedById: new Types.ObjectId(actor.sub),
            ...(reason !== undefined ? { deleteReason: reason } : {}),
          },
          $unset: { countsTowardDailyLimit: '' },
        },
        { session },
      );
      if (txnUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Transaction changed concurrently — retry', 409);
      }
      // The fee was never really kept: it leaves the commission account too.
      await removeSavingsFee(session, txnId);
      await audit(
        {
          actorId: actor.sub,
          action: 'savings.txn.trash',
          entityType: 'savings-txn',
          entityId: txnId,
          amountBefore: account.balance,
          amountAfter: final,
          before: { type: txn.type, amount: txn.amount, deletedAt: null },
          after: {
            type: txn.type,
            amount: txn.amount,
            deletedAt: now,
            ...(reason !== undefined ? { reason } : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const [afterTxn, afterAccount] = await Promise.all([
    SavingsTxnModel.findById(txnId),
    SavingsAccountModel.findById(accountId),
  ]);
  if (!afterTxn || !afterAccount) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  emitAdminEvent('savings.txn.trashed', {
    accountId: accountId.toHexString(),
    txnId: txnId.toHexString(),
    type: txn.type,
    amount: txn.amount,
    balance: afterAccount.balance,
  });
  return { txn: toTrashedTxn(afterTxn), account: toPublicSavingsAccount(afterAccount) };
}

export async function restoreSavingsTxn(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  txnId: Types.ObjectId,
  requestId?: string,
): Promise<{ txn: PublicSavingsTxn; account: PublicSavingsAccount }> {
  const account = await SavingsAccountModel.findById(accountId);
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  if (account.deletedAt) {
    throw new AppError(
      'CANNOT_RESTORE',
      'The account is in the trash — restore the account and its transactions come back with it',
      422,
    );
  }
  const txn = await SavingsTxnModel.findOne({ _id: txnId, accountId });
  if (!txn) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  if (!txn.deletedAt) {
    throw new AppError('NOT_TRASHED', 'Transaction is not in the trash', 409);
  }
  if (account.status !== 'active') {
    throw new AppError('CANNOT_RESTORE', 'Only active accounts can take a restore', 422);
  }

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const live = await SavingsTxnModel.find({ accountId, ...NOT_TRASHED })
        .sort({ createdAt: 1, _id: 1 })
        .session(session);
      // Replay with this transaction back in its place among the live ones.
      const { balances, final } = replayBalances(
        [...live, txn],
        'CANNOT_RESTORE',
        'Restoring this would overdraw the account at a later point',
      );

      const upd = await SavingsAccountModel.updateOne(
        { _id: accountId, status: 'active', balance: account.balance, ...NOT_TRASHED },
        { $set: { balance: final } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }
      for (const t of live) {
        const b = balances.get(t._id.toHexString()) ?? 0;
        if (b !== t.balanceAfter) {
          await SavingsTxnModel.updateOne(
            { _id: t._id },
            { $set: { balanceAfter: b } },
            { session },
          );
        }
      }
      const txnUpd = await SavingsTxnModel.updateOne(
        { _id: txnId, deletedAt: { $ne: null } },
        {
          $set: {
            deletedAt: null,
            balanceAfter: balances.get(txnId.toHexString()) ?? txn.balanceAfter,
            ...(txn.type === 'withdrawal' || txn.type === 'closure'
              ? { countsTowardDailyLimit: true }
              : {}),
          },
          $unset: { deletedById: '', deleteReason: '' },
        },
        { session },
      );
      if (txnUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Transaction changed concurrently — retry', 409);
      }
      await recordSavingsFee(session, txn);
      await audit(
        {
          actorId: actor.sub,
          action: 'savings.txn.restore',
          entityType: 'savings-txn',
          entityId: txnId,
          amountBefore: account.balance,
          amountAfter: final,
          before: { type: txn.type, amount: txn.amount, deletedAt: txn.deletedAt },
          after: { type: txn.type, amount: txn.amount, deletedAt: null },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } catch (err) {
    // Restoring a withdrawal re-claims its accraDay — taken meanwhile → 409.
    mapDuplicateKey(err);
  } finally {
    await session.endSession();
  }

  const [afterTxn, afterAccount] = await Promise.all([
    SavingsTxnModel.findById(txnId),
    SavingsAccountModel.findById(accountId),
  ]);
  if (!afterTxn || !afterAccount) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  emitAdminEvent('savings.txn.restored', {
    accountId: accountId.toHexString(),
    txnId: txnId.toHexString(),
    type: txn.type,
    amount: txn.amount,
    balance: afterAccount.balance,
  });
  return { txn: toPublicTxn(afterTxn), account: toPublicSavingsAccount(afterAccount) };
}

// ---------------------------------------------------------------- corrections

/**
 * Correcting the amount on a deposit or withdrawal, for the corrections module
 * (see lib/corrections.ts): outright for the office, or after a teller asked
 * and the office approved.
 *
 * Only the newest live transaction of an active account qualifies, for the
 * same reason only that one can be trashed: every later running balance is
 * built on it. A withdrawal keeps its flat fee and is checked against what
 * the account held before it, exactly as it was when first recorded; a
 * deposit keeps the floor every deposit has. Transfer legs, Paystack charges
 * and closures are not data entry and cannot be corrected here.
 */
export const prepareTxnCorrection: CorrectionPreparer = async (accountId, txnId) => {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const txn = await SavingsTxnModel.findOne({ _id: txnId, accountId, ...NOT_TRASHED });
  if (!txn) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  const newest = await SavingsTxnModel.findOne({ accountId, ...NOT_TRASHED }).sort({
    createdAt: -1,
    _id: -1,
  });
  const isNewest = newest?._id.equals(txn._id) ?? false;
  const fee = txn.fee ?? 0;
  // What the account held before this transaction — the figure a corrected
  // withdrawal is checked against, as the original was.
  const balanceBefore =
    txn.type === 'deposit' ? txn.balanceAfter - txn.amount : txn.balanceAfter + txn.amount + fee;

  const plan = (amount: number): CorrectionPlan => {
    if (txn.type === 'closure') {
      throw new AppError('CANNOT_CORRECT', 'A closure is final and cannot be changed', 422);
    }
    if (txn.channel === 'transfer') {
      throw new AppError(
        'CANNOT_CORRECT',
        'Transactions created by a transfer cannot be changed on their own',
        422,
      );
    }
    if (txn.channel === 'paystack') {
      throw new AppError(
        'CANNOT_CORRECT',
        'This was paid through Paystack, so the amount is what was charged',
        422,
      );
    }
    if (account.status !== 'active') {
      throw new AppError(
        'CANNOT_CORRECT',
        `Account is ${account.status} — closed accounts keep their history`,
        422,
      );
    }
    if (!isNewest) {
      throw new AppError(
        'CANNOT_CORRECT',
        'Only the most recent transaction can be changed — correct from the end of the statement',
        422,
      );
    }
    if (txn.type === 'deposit') {
      if (amount < MIN_DEPOSIT) {
        throw new AppError('AMOUNT_TOO_SMALL', `Deposits start at ${formatGhs(MIN_DEPOSIT)}`, 422, {
          minimum: MIN_DEPOSIT,
        });
      }
    } else {
      // A matured fixed deposit held nothing back on the day it was dated.
      const available = availableToWithdraw(balanceBefore, isMatured(account, txn.accraDay));
      if (amount > available) {
        throw new AppError('EXCEEDS_AVAILABLE', 'Amount exceeds the available balance', 422, {
          available,
        });
      }
    }
    return {};
  };

  return {
    kind: 'savings-txn',
    targetId: accountId,
    txnId,
    customerId: txn.customerId,
    amount: txn.amount,
    plan,
    apply: async (session, actor, amount, requestId, origin) => {
      plan(amount);
      const balanceAfter =
        txn.type === 'deposit' ? balanceBefore + amount : balanceBefore - amount - fee;
      const delta = balanceAfter - txn.balanceAfter;
      // The newest transaction's running balance IS the account's balance, so
      // guarding on it guards against anything having moved since.
      const upd = await SavingsAccountModel.updateOne(
        { _id: accountId, status: 'active', balance: txn.balanceAfter, ...NOT_TRASHED },
        { $inc: { balance: delta } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }
      const txnUpd = await SavingsTxnModel.updateOne(
        { _id: txnId, deletedAt: null, amount: txn.amount },
        { $set: { amount, balanceAfter } },
        { session },
      );
      if (txnUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Transaction changed concurrently — retry', 409);
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'savings.txn.update',
          entityType: 'savings-txn',
          entityId: txnId,
          amountBefore: txn.balanceAfter,
          amountAfter: balanceAfter,
          before: { type: txn.type, amount: txn.amount },
          after: {
            type: txn.type,
            amount,
            ...(origin
              ? {
                  correctionId: origin.correctionId.toHexString(),
                  requestedById: origin.requestedById.toHexString(),
                }
              : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    },
    result: async () => {
      const [afterTxn, afterAccount] = await Promise.all([
        SavingsTxnModel.findById(txnId),
        SavingsAccountModel.findById(accountId),
      ]);
      if (!afterTxn || !afterAccount) {
        throw new AppError('NOT_FOUND', 'Transaction not found', 404);
      }
      return { target: toPublicSavingsAccount(afterAccount), txn: toPublicTxn(afterTxn) };
    },
  };
};

// ---------------------------------------------------------------- editing

/** What the office may change on a deposit or withdrawal. Only what is set changes. */
export interface SavingsTxnEdit {
  amount?: number | undefined;
  occurredOn?: string | undefined;
  channel?: 'cash' | 'momo' | undefined;
  /** `null`: filed under whoever typed it in, with no collector. */
  collectorId?: Types.ObjectId | null | undefined;
}

/**
 * The office editing a deposit or withdrawal — amount, day, channel and the
 * collector it is filed under (client request, 18 Dec 2026: a manager edits
 * all of it, the date included). Unlike the amount correction, any live row
 * qualifies, not only the newest: the account's live transactions are replayed
 * in ledger order with this one changed, exactly as a delete or restore does,
 * so every running balance after it is rewritten in the same transaction.
 *
 * Refused where the record is not data entry (closure, transfer leg, Paystack
 * charge), while a teller's correction request is waiting on it, when the
 * replay would overdraw the account at any point, and — for a withdrawal —
 * when the amount is more than the account could give up on its (new) day,
 * or that day already has a withdrawal. The flat fee stays as charged; its
 * commission entry moves with the day, channel and collector.
 */
export async function editSavingsTxn(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  txnId: Types.ObjectId,
  edit: SavingsTxnEdit,
  requestId?: string,
): Promise<{ txn: PublicSavingsTxn; account: PublicSavingsAccount }> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const txn = await SavingsTxnModel.findOne({ _id: txnId, accountId, ...NOT_TRASHED });
  if (!txn) throw new AppError('NOT_FOUND', 'Transaction not found', 404);

  if (txn.type === 'closure') {
    throw new AppError('CANNOT_EDIT', 'A closure is final and cannot be changed', 422);
  }
  if (txn.channel === 'transfer') {
    throw new AppError(
      'CANNOT_EDIT',
      'Transactions created by a transfer cannot be changed on their own',
      422,
    );
  }
  if (txn.channel === 'paystack') {
    throw new AppError(
      'CANNOT_EDIT',
      'This was paid through Paystack, so it stays as Paystack recorded it',
      422,
    );
  }
  if (account.status !== 'active') {
    throw new AppError(
      'CANNOT_EDIT',
      `Account is ${account.status} — closed accounts keep their history`,
      422,
    );
  }
  const openRequest = await TxnCorrectionModel.exists({ txnId, status: 'pending' });
  if (openRequest) {
    throw new AppError(
      'CANNOT_EDIT',
      'A correction request is waiting on this transaction — decide it first',
      422,
    );
  }

  // The new values, each falling back to what the row holds now.
  const amount = edit.amount ?? txn.amount;
  if (txn.type === 'deposit' && amount < MIN_DEPOSIT) {
    throw new AppError('AMOUNT_TOO_SMALL', `Deposits start at ${formatGhs(MIN_DEPOSIT)}`, 422, {
      minimum: MIN_DEPOSIT,
    });
  }
  // A new day is placed at the clock time of the edit, as a backdated entry
  // is; the same day keeps the row exactly where it was in the statement.
  const moved = edit.occurredOn !== undefined && edit.occurredOn !== txn.accraDay;
  const at = moved ? resolveOfficeDate(actor, edit.occurredOn) : txn.createdAt;
  const day = moved ? accraDay(at) : txn.accraDay;
  const channel = edit.channel ?? txn.channel;
  const attribution = await reattribute(
    {
      recordedById: txn.recordedById,
      ...(txn.enteredById ? { enteredById: txn.enteredById } : {}),
    },
    edit.collectorId,
  );
  const fee = txn.fee ?? 0;

  const session = await mongoose.startSession();
  let balance = account.balance;
  try {
    await session.withTransaction(async () => {
      if (moved && txn.type === 'withdrawal') {
        const taken = await SavingsTxnModel.exists({
          accountId,
          accraDay: day,
          countsTowardDailyLimit: true,
          _id: { $ne: txnId },
        }).session(session);
        if (taken) {
          throw new AppError(
            'WITHDRAWAL_LIMIT',
            'That day already has a withdrawal on this account — only one is allowed per day',
            409,
          );
        }
      }

      const live = await SavingsTxnModel.find({ accountId, ...NOT_TRASHED })
        .sort({ createdAt: 1, _id: 1 })
        .session(session);
      const others = live.filter((t) => !t._id.equals(txnId));
      const edited = { _id: txn._id, type: txn.type, amount, fee, createdAt: at };

      if (txn.type === 'withdrawal') {
        // What the account could give up that day, from what it held just
        // before this row in its new place — as when it was first recorded.
        const before = others
          .filter((t) => byLedgerOrder(t, edited) < 0)
          .reduce((sum, t) => sum + balanceDelta(t), 0);
        const available = availableToWithdraw(before, isMatured(account, day));
        if (amount > available) {
          throw new AppError('EXCEEDS_AVAILABLE', 'Amount exceeds the available balance', 422, {
            available,
          });
        }
      }

      const { balances, final } = replayBalances(
        [...others, edited],
        'EDIT_OVERDRAWS',
        'That change would leave the account overdrawn at a later point in its history',
      );

      const upd = await SavingsAccountModel.updateOne(
        { _id: accountId, status: 'active', balance: account.balance, ...NOT_TRASHED },
        { $set: { balance: final } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Account was updated concurrently — retry', 409);
      }
      balance = final;
      for (const t of others) {
        const b = balances.get(t._id.toHexString()) ?? 0;
        if (b !== t.balanceAfter) {
          await SavingsTxnModel.updateOne(
            { _id: t._id },
            { $set: { balanceAfter: b } },
            { session },
          );
        }
      }

      const txnUpd = await SavingsTxnModel.updateOne(
        { _id: txnId, deletedAt: null, amount: txn.amount, createdAt: txn.createdAt },
        {
          $set: {
            amount,
            balanceAfter: balances.get(txnId.toHexString()) ?? txn.balanceAfter,
            channel,
            accraDay: day,
            createdAt: at,
            recordedById: attribution.recordedById,
            ...(attribution.enteredById ? { enteredById: attribution.enteredById } : {}),
            updatedAt: new Date(),
          },
          ...(attribution.enteredById ? {} : { $unset: { enteredById: '' } }),
        },
        // `createdAt` is the day the money moved (see deposit), and Mongoose
        // drops an immutable timestamp from an update unless told otherwise.
        { session, timestamps: false, overwriteImmutable: true },
      );
      if (txnUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Transaction changed concurrently — retry', 409);
      }
      // The fee was earned when, how and by whom the withdrawal was made.
      if (fee > 0) {
        await CommissionModel.updateOne(
          { savingsTxnId: txnId },
          {
            $set: {
              takenAt: at,
              channel: cashChannel(channel),
              recordedById: attribution.recordedById,
            },
          },
          { session },
        );
      }

      await audit(
        {
          actorId: actor.sub,
          action: 'savings.txn.edit',
          entityType: 'savings-txn',
          entityId: txnId,
          amountBefore: account.balance,
          amountAfter: final,
          before: {
            type: txn.type,
            amount: txn.amount,
            accraDay: txn.accraDay,
            channel: txn.channel,
            recordedById: txn.recordedById.toHexString(),
            ...(txn.enteredById ? { enteredById: txn.enteredById.toHexString() } : {}),
          },
          after: {
            type: txn.type,
            amount,
            accraDay: day,
            channel,
            recordedById: attribution.recordedById.toHexString(),
            ...(attribution.enteredById
              ? { enteredById: attribution.enteredById.toHexString() }
              : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } catch (err) {
    // Two edits racing a withdrawal onto the same day meet at the unique index.
    mapDuplicateKey(err);
  } finally {
    await session.endSession();
  }

  const [afterTxn, afterAccount] = await Promise.all([
    SavingsTxnModel.findById(txnId),
    SavingsAccountModel.findById(accountId),
  ]);
  if (!afterTxn || !afterAccount) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  emitAdminEvent('savings.txn.edited', {
    accountId: accountId.toHexString(),
    txnId: txnId.toHexString(),
    type: txn.type,
    amount,
    balance,
  });
  return { txn: toPublicTxn(afterTxn), account: toPublicSavingsAccount(afterAccount) };
}

export async function listSavingsTxnTrash(
  _actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  query: ListTrashQuery,
): Promise<{ items: TrashedSavingsTxn[]; page: number; limit: number; total: number }> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  const filter = { accountId, deletedAt: { $ne: null } };
  const [txns, total] = await Promise.all([
    SavingsTxnModel.find(filter)
      .sort({ deletedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    SavingsTxnModel.countDocuments(filter),
  ]);
  return { items: txns.map(toTrashedTxn), page: query.page, limit: query.limit, total };
}

// ---------------------------------------------------------------- receipts

export interface ReceiptFile {
  buffer: Buffer;
  filename: string;
}

const TXN_TITLES: Record<SavingsTxn['type'], string> = {
  deposit: 'Savings Deposit',
  withdrawal: 'Savings Withdrawal',
  closure: 'Savings Account Closure',
};

/**
 * Receipt for one savings movement. balanceAfter is read straight off the
 * stored transaction, so a receipt reprinted later still shows the balance as
 * it stood that day.
 */
export async function txnReceipt(
  actor: AccessTokenPayload,
  accountId: Types.ObjectId,
  txnId: Types.ObjectId,
): Promise<ReceiptFile> {
  const account = await SavingsAccountModel.findOne({ _id: accountId, ...NOT_TRASHED });
  if (!account) throw new AppError('NOT_FOUND', 'Account not found', 404);
  await assertCanActOnCustomer(actor, account.customerId);

  const txn = await SavingsTxnModel.findOne({ _id: txnId, accountId, ...NOT_TRASHED });
  if (!txn) throw new AppError('NOT_FOUND', 'Transaction not found', 404);
  const customer = await CustomerModel.findById(account.customerId);
  const staff = await UserModel.findById(txn.recordedById).select('name');

  const lines: ReceiptLine[] = [];
  if (txn.fee !== undefined && txn.fee > 0) {
    lines.push({ label: 'Withdrawal fee', value: formatGhs(txn.fee) });
    lines.push({ label: 'Total debited', value: formatGhs(txn.amount + txn.fee) });
  }
  lines.push({ label: 'Balance after', value: formatGhs(txn.balanceAfter), emphasis: true });
  if (txn.collectedBy) {
    lines.push({
      label: 'Collected on behalf by',
      value: `${txn.collectedBy.name} · ${txn.collectedBy.phone}`,
    });
  }
  if (txn.type === 'deposit') {
    lines.push({ label: 'Payment method', value: txn.channel });
  }
  if (txn.type === 'closure') {
    lines.push({ label: 'Account status', value: 'Closed' });
  } else {
    // The minimum balance only comes out on closure, so it is worth stating.
    lines.push({
      label: 'Withdrawable now',
      value: formatGhs(availableToWithdraw(txn.balanceAfter, isMatured(account, txn.accraDay))),
    });
  }
  lines.push({
    label: 'Account type',
    value: account.accountType === 'fixed' ? 'fixed deposit' : account.accountType,
  });
  if (account.accountType === 'fixed') {
    // A child's account: the money goes out to the parent standing for them.
    const guardian = account.guardianId
      ? await CustomerModel.findById(account.guardianId, { fullName: 1 })
      : null;
    if (guardian) {
      lines.push({
        label: txn.type === 'deposit' ? 'Guardian' : 'Paid to guardian',
        value: guardian.fullName,
      });
    }
    if (account.maturesOn) {
      lines.push({
        label: isMatured(account, txn.accraDay) ? 'Matured' : 'Matures',
        value: account.maturesOn,
      });
    }
  }

  const prefix = txn.type === 'deposit' ? 'VD' : 'VW';
  const buffer = await buildReceiptPdf({
    receiptNo: receiptNumber(prefix, txn._id),
    kind: txn.type === 'deposit' ? 'deposit' : 'withdrawal',
    title: TXN_TITLES[txn.type],
    customerName: customer?.fullName ?? 'Customer',
    ...(customer?.phone !== undefined ? { customerPhone: customer.phone } : {}),
    accountNumber: account.accountNumber,
    amount: txn.amount,
    lines,
    recordedByName: staff?.name ?? 'Yadah staff',
    at: txn.createdAt,
    reference: txn._id.toHexString(),
  });
  return { buffer, filename: `savings-${txn.type}-${receiptNumber(prefix, txn._id)}.pdf` };
}
