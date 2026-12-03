import mongoose, { Types } from 'mongoose';
import { nextAccountNumber } from '../../lib/account-number.js';
import { audit } from '../../lib/audit.js';
import { resolveAttribution, type Attribution } from '../../lib/attribution.js';
import { resolveOfficeDate, resolveRoundEntryDate } from '../../lib/backdating.js';
import type { CorrectionPlan, CorrectionPreparer } from '../../lib/corrections.js';
import { isMinor, minorCreditRefused } from '../../lib/age.js';
import { AppError } from '../../lib/errors.js';
import { formatGhs } from '../../lib/money.js';
import { emitAdminEvent } from '../../lib/realtime.js';
import { enqueueSms } from '../../lib/sms.js';
import { fuzzyCustomerIds } from '../../lib/fuzzy.js';
import { hasIdDocument, idDocumentRequired, missingIdParts } from '../../lib/id-document.js';
import { buildReceiptPdf, receiptNumber, type ReceiptLine } from '../../lib/receipt-pdf.js';
import {
  CustomerModel,
  LoanConfigModel,
  LoanModel,
  LoanScheduleModel,
  RepaymentModel,
  SavingsAccountModel,
  SavingsTxnModel,
  SusuAccountModel,
  SusuDepositModel,
  TransferModel,
  TxnCorrectionModel,
  UserModel,
  type Customer,
  type Loan,
  type Repayment,
} from '../../models/index.js';
import { refundToSavingsInTxn } from '../savings/savings.service.js';
import { interestPortion } from '../accounting/income.service.js';
import { accraDay, createdAtFilter } from '../../lib/time.js';
import {
  DEFAULT_RATES,
  DEFAULT_TIERS,
  allocateRepayment,
  addMonthsClamped,
  buildSchedule,
  computeInterest,
  rateIncreaseDue,
  tierFor,
  type LoanDuration,
  type LoanRates,
  type TierLimits,
} from '../../domain/loans.js';
import type { PlanSplit } from '../../domain/susu-plans.js';
import { depositWithin, roundsSplit, withdrawWithin } from '../susu/susu.service.js';
import type { AccessTokenPayload } from '../auth/auth.service.js';
import { NOT_TRASHED, requireDeletedAt, type Channel } from '../../models/shared.js';
import type {
  GuarantorDetails,
  ListLoansQuery,
  LoanTrashQuery,
  PutConfigBody,
} from './loans.schemas.js';
import { recordLoanFee, removeLoanFee } from '../commissions/commissions.ledger.js';

// ---------------------------------------------------------------- config

export interface ActiveLoanConfig {
  rates: LoanRates;
  tiers: TierLimits;
}

export async function getLoanConfig(): Promise<ActiveLoanConfig> {
  const doc = await LoanConfigModel.findOne().sort({ updatedAt: -1 });
  if (!doc) return { rates: DEFAULT_RATES, tiers: DEFAULT_TIERS };
  return {
    rates: { 3: doc.ratePercent3, 6: doc.ratePercent6, 12: doc.ratePercent12 },
    tiers: {
      smallMin: doc.smallMinPesewas,
      smallMax: doc.smallMaxPesewas,
      bigMax: doc.bigMaxPesewas,
    },
  };
}

export async function putLoanConfig(
  actor: AccessTokenPayload,
  body: PutConfigBody,
  requestId?: string,
): Promise<ActiveLoanConfig> {
  const before = await getLoanConfig();
  await LoanConfigModel.findOneAndUpdate(
    {},
    { ...body, updatedById: new Types.ObjectId(actor.sub) },
    { upsert: true, sort: { updatedAt: -1 } },
  );
  const after = await getLoanConfig();
  await audit({
    actorId: actor.sub,
    action: 'loan.config.update',
    entityType: 'loan-config',
    entityId: new Types.ObjectId(actor.sub), // singleton; actor doubles as anchor
    before: before,
    after: after,
    ...(requestId !== undefined ? { requestId } : {}),
  });
  return after;
}

// ---------------------------------------------------------------- shapes

export interface PublicLoan {
  id: string;
  /** LN + YYMM + sequence. Absent on loans predating the numbering scheme. */
  accountNumber?: string;
  customerId: string;
  customerName?: string;
  /** Who stands behind it. Absent on loans written before guarantors existed. */
  guarantorId?: string;
  /** The guarantor as they were when the application was signed. */
  guarantor?: {
    fullName: string;
    phone: string;
    idType?: string;
    idNumber?: string;
  };
  /** Anybody else standing behind it, after the first (paper loans may name several). */
  moreGuarantors?: { fullName: string; phone: string; idNumber?: string }[];
  tier: 'small' | 'big';
  principal: number;
  durationMonths: number;
  ratePercent: number;
  interestAmount: number;
  totalDue: number;
  totalRepaid: number;
  remaining: number;
  status: string;
  frozen: boolean;
  appliedAt: Date;
  approvedAt?: Date;
  disbursedAt?: Date;
  dueDate?: Date;
  escalatedAt?: Date;
  closedAt?: Date;
  repaidOnTime?: boolean;
  rejectionReason?: string;
  /** A picture of the customer's signature on the application. */
  signatureUrl?: string;
  /** `paper` for a loan copied in from the branch's pre-system records. */
  origin?: 'paper';
  paperRef?: string;
  paperPhotoUrl?: string;
  /** Paid on top of the loan, never out of the principal. */
  processingFee?: number;
  /** Cash left as security, held until handed back. */
  collateralAmount?: number;
  /** How much of the collateral has gone toward the loan. */
  collateralUsed?: number;
  /** What the branch still holds: the collateral less what went to the loan, 0 once handed back. */
  collateralHeld?: number;
  collateralReturnedAt?: Date;
  /** What was handed back, when it was. */
  collateralReturnedAmount?: number;
  /**
   * Set when the loan has run past its rate's window and the office should
   * raise it (client decision, 22 Nov 2026): the rate it should now carry and
   * what it would then owe in total. Only on screens that read the loan's rate
   * config — the detail and the listing.
   */
  rateIncreaseDue?: { toRatePercent: number; totalDue: number };
}

/** What the branch still holds of a loan's collateral. */
export function collateralHeldOn(
  l: Pick<Loan, 'collateralAmount' | 'collateralUsed' | 'collateralReturnedAt'>,
): number {
  if (!l.collateralAmount || l.collateralReturnedAt) return 0;
  return l.collateralAmount - (l.collateralUsed ?? 0);
}

/** Where a loan's rate clock starts: a paper loan may carry its own. */
function rateClockStart(l: Loan): Date | undefined {
  return l.escalationFrom ?? l.disbursedAt ?? l.approvedAt;
}

/** The increase the office should make on this loan today, if any. */
export function rateIncreaseFor(
  l: Loan,
  rates: LoanRates,
  now: Date = new Date(),
): { toRatePercent: number; totalDue: number } | null {
  if (l.status !== 'active' || l.frozen) return null;
  const start = rateClockStart(l);
  if (!start) return null;
  let toRatePercent: number | null;
  try {
    toRatePercent = rateIncreaseDue(l.ratePercent, start, now, rates);
  } catch {
    // A rate the current config no longer lists has no ladder to climb.
    return null;
  }
  if (toRatePercent === null) return null;
  return { toRatePercent, totalDue: l.principal + computeInterest(l.principal, toRatePercent) };
}

function withRateDue(p: PublicLoan, l: Loan, rates: LoanRates, now: Date): PublicLoan {
  const due = rateIncreaseFor(l, rates, now);
  return due ? { ...p, rateIncreaseDue: due } : p;
}

export function toPublicLoan(l: Loan): PublicLoan {
  return {
    id: l._id.toHexString(),
    ...(l.accountNumber !== undefined ? { accountNumber: l.accountNumber } : {}),
    customerId: l.customerId.toHexString(),
    ...(l.guarantorId !== undefined ? { guarantorId: l.guarantorId.toHexString() } : {}),
    ...(l.guarantorSnapshot !== undefined ? { guarantor: l.guarantorSnapshot } : {}),
    ...(l.moreGuarantors?.length ? { moreGuarantors: l.moreGuarantors } : {}),
    tier: l.tier,
    principal: l.principal,
    durationMonths: l.durationMonths,
    ratePercent: l.ratePercent,
    interestAmount: l.interestAmount,
    totalDue: l.totalDue,
    totalRepaid: l.totalRepaid,
    remaining: l.totalDue - l.totalRepaid,
    status: l.status,
    frozen: l.frozen,
    appliedAt: l.appliedAt,
    ...(l.approvedAt !== undefined ? { approvedAt: l.approvedAt } : {}),
    ...(l.disbursedAt !== undefined ? { disbursedAt: l.disbursedAt } : {}),
    ...(l.dueDate !== undefined ? { dueDate: l.dueDate } : {}),
    ...(l.escalatedAt !== undefined ? { escalatedAt: l.escalatedAt } : {}),
    ...(l.closedAt !== undefined ? { closedAt: l.closedAt } : {}),
    ...(l.repaidOnTime !== undefined ? { repaidOnTime: l.repaidOnTime } : {}),
    ...(l.rejectionReason !== undefined ? { rejectionReason: l.rejectionReason } : {}),
    ...(l.signatureUrl !== undefined ? { signatureUrl: l.signatureUrl } : {}),
    ...(l.origin !== undefined ? { origin: l.origin } : {}),
    ...(l.paperRef !== undefined ? { paperRef: l.paperRef } : {}),
    ...(l.paperPhotoUrl !== undefined ? { paperPhotoUrl: l.paperPhotoUrl } : {}),
    ...(l.processingFee !== undefined ? { processingFee: l.processingFee } : {}),
    ...(l.collateralAmount !== undefined
      ? {
          collateralAmount: l.collateralAmount,
          collateralUsed: l.collateralUsed ?? 0,
          collateralHeld: collateralHeldOn(l),
        }
      : {}),
    ...(l.collateralReturnedAt !== undefined
      ? {
          collateralReturnedAt: l.collateralReturnedAt,
          collateralReturnedAmount:
            l.collateralReturnedAmount ?? (l.collateralAmount ?? 0) - (l.collateralUsed ?? 0),
        }
      : {}),
  };
}

/** Flat spreadsheet row for the loans listing export (csv/xlsx). */
export function toLoanExportRow(item: PublicLoan): Record<string, unknown> {
  return {
    id: item.id,
    customerName: item.customerName ?? '',
    // Appended at the end would read oddly beside the borrower; the guarantor
    // belongs next to the person they are standing behind.
    guarantorName: item.guarantor?.fullName ?? '',
    guarantorPhone: item.guarantor?.phone ?? '',
    tier: item.tier,
    principal: item.principal,
    durationMonths: item.durationMonths,
    ratePercent: item.ratePercent,
    interestAmount: item.interestAmount,
    totalDue: item.totalDue,
    totalRepaid: item.totalRepaid,
    remaining: item.remaining,
    processingFee: item.processingFee ?? 0,
    collateralAmount: item.collateralAmount ?? 0,
    collateralHeld: item.collateralHeld ?? 0,
    status: item.status,
    frozen: item.frozen,
    appliedAt: item.appliedAt,
    disbursedAt: item.disbursedAt ?? null,
    dueDate: item.dueDate ?? null,
  };
}

/** Loan states that count as "the customer already has a loan". */
export const OPEN_LOAN_STATUSES = ['pending', 'active', 'arrears'] as const;

/** The processing fee and cash collateral agreed for a loan (client decision, 6 Oct 2026). */
export interface LoanCharges {
  processingFee?: number | undefined;
  collateralAmount?: number | undefined;
}

/**
 * The charges as they are stored: a zero is the same as none, so neither the
 * reports nor the receipt ever show a line for nothing.
 */
export function chargeFields(charges: LoanCharges): {
  processingFee?: number;
  collateralAmount?: number;
} {
  return {
    ...(charges.processingFee ? { processingFee: charges.processingFee } : {}),
    ...(charges.collateralAmount ? { collateralAmount: charges.collateralAmount } : {}),
  };
}

// ---------------------------------------------------------------- eligibility

export interface EligibilitySummary {
  customer: {
    id: string;
    fullName: string;
    /** Informational only — any ID type may back a loan. */
    hasGhanaCard: boolean;
    /** An ID type and number are recorded. */
    hasId: boolean;
    /** Both sides of the ID are photographed. */
    hasIdDocument: boolean;
    /** Under 18 today — no loan, whatever else is in order. */
    isMinor: boolean;
  };
  firstActivityAt: Date | null;
  monthsOfHistory: number;
  susu: { accounts: number; activeAccounts: number; balance: number };
  savings: { accounts: number; totalBalance: number };
  openLoan: PublicLoan | null;
  bigTierUnlocked: boolean;
}

export async function isBigTierUnlocked(customerId: Types.ObjectId): Promise<boolean> {
  const graduated = await LoanModel.findOne({
    customerId,
    tier: 'small',
    status: 'repaid',
    repaidOnTime: true,
    ...NOT_TRASHED,
  });
  return graduated !== null;
}

export async function eligibilitySummary(customerId: Types.ObjectId): Promise<EligibilitySummary> {
  const customer = await CustomerModel.findOne({ _id: customerId, ...NOT_TRASHED });
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', 404);

  const [firstSusu, firstSavings, susuAccounts, savingsAccounts, openLoan, bigTierUnlocked] =
    await Promise.all([
      SusuDepositModel.findOne({ customerId, ...NOT_TRASHED }).sort({ createdAt: 1 }),
      SavingsTxnModel.findOne({ customerId, ...NOT_TRASHED }).sort({ createdAt: 1 }),
      SusuAccountModel.find({ customerId, ...NOT_TRASHED }),
      SavingsAccountModel.find({ customerId, ...NOT_TRASHED }),
      LoanModel.findOne({ customerId, status: { $in: OPEN_LOAN_STATUSES }, ...NOT_TRASHED }),
      isBigTierUnlocked(customerId),
    ]);

  const firsts = [firstSusu?.createdAt, firstSavings?.createdAt].filter(
    (d): d is Date => d !== undefined,
  );
  const firstActivityAt =
    firsts.length > 0 ? new Date(Math.min(...firsts.map((d) => d.getTime()))) : null;
  const monthsOfHistory = firstActivityAt
    ? Math.floor((Date.now() - firstActivityAt.getTime()) / (30.44 * 24 * 60 * 60 * 1000))
    : 0;

  return {
    customer: {
      id: customer._id.toHexString(),
      fullName: customer.fullName,
      // Kept for the screens that still read it, but no longer a condition of
      // lending: any ID type is accepted.
      hasGhanaCard: customer.identification?.idType === 'ghana-card',
      hasId: Boolean(customer.identification?.idNumber),
      hasIdDocument: hasIdDocument(customer),
      isMinor: isMinor(customer.dateOfBirth),
    },
    firstActivityAt,
    monthsOfHistory,
    susu: {
      accounts: susuAccounts.length,
      activeAccounts: susuAccounts.filter((a) => a.status === 'active').length,
      balance: susuAccounts.reduce((sum, a) => sum + a.balance, 0),
    },
    savings: {
      accounts: savingsAccounts.length,
      totalBalance: savingsAccounts.reduce((sum, a) => sum + a.balance, 0),
    },
    openLoan: openLoan ? toPublicLoan(openLoan) : null,
    bigTierUnlocked,
  };
}

// ---------------------------------------------------------------- application

/**
 * The guarantor: another registered customer who stands behind the loan.
 *
 * Held to the same identification bar as the borrower — an ID recorded and both
 * sides of it photographed — because a guarantor nobody can identify is not a
 * guarantor. Any of the four ID types will do; which document it is has never
 * been the point.
 *
 * Returns the snapshot the loan stores, so the undertaking keeps the details it
 * was signed against even if the guarantor later changes them.
 */
async function resolveGuarantor(
  borrowerId: Types.ObjectId,
  guarantorId: Types.ObjectId,
): Promise<NonNullable<Loan['guarantorSnapshot']>> {
  if (guarantorId.equals(borrowerId)) {
    throw new AppError(
      'GUARANTOR_IS_BORROWER',
      'A customer cannot guarantee their own loan — choose somebody else',
      422,
    );
  }
  const guarantor = await CustomerModel.findOne({ _id: guarantorId, ...NOT_TRASHED });
  if (!guarantor) {
    throw new AppError('GUARANTOR_NOT_FOUND', 'That guarantor is not on our books', 404);
  }
  if (guarantor.status !== 'active') {
    throw new AppError(
      'GUARANTOR_INACTIVE',
      `${guarantor.fullName} is deactivated and cannot stand behind a loan`,
      422,
    );
  }
  // A child cannot stand behind somebody else's debt any more than their own.
  if (isMinor(guarantor.dateOfBirth)) {
    throw minorCreditRefused(`${guarantor.fullName} is under 18 and cannot guarantee a loan`);
  }
  const missing = missingIdParts(guarantor);
  if (missing.length > 0) {
    throw new AppError(
      'GUARANTOR_ID_INCOMPLETE',
      `${guarantor.fullName} cannot guarantee a loan yet — ${missing.join(' and ')} ` +
        'is missing from their profile',
      422,
      { guarantorId: guarantorId.toHexString(), missing },
    );
  }
  return {
    fullName: guarantor.fullName,
    phone: guarantor.phone,
    ...(guarantor.identification?.idType !== undefined
      ? { idType: guarantor.identification.idType }
      : {}),
    ...(guarantor.identification?.idNumber !== undefined
      ? { idNumber: guarantor.identification.idNumber }
      : {}),
  };
}

export async function applyForLoan(
  actor: AccessTokenPayload,
  customerId: Types.ObjectId,
  principal: number,
  durationMonths: LoanDuration,
  /** A registered customer, or anybody at all by name and phone. */
  guarantor: Types.ObjectId | GuarantorDetails | GuarantorDetails[],
  signatureUrl?: string,
  requestId?: string,
  /** The processing fee and cash collateral agreed for this loan, if any. */
  charges: LoanCharges = {},
): Promise<PublicLoan> {
  const customer = await CustomerModel.findOne({ _id: customerId, ...NOT_TRASHED });
  if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', 404);
  if (customer.status !== 'active') {
    throw new AppError('CUSTOMER_INACTIVE', 'Customer is not active', 422);
  }
  // No credit for children (client decision, 5 Oct 2026). Read off the date of
  // birth today, so it lifts on the 18th birthday without anyone editing them.
  if (isMinor(customer.dateOfBirth)) throw minorCreditRefused();
  // Any of the four ID types is accepted (client decision, 12 Sep 2026 — this
  // used to demand a Ghana Card). What a loan turns on is that the borrower is
  // identified at all: an ID recorded, and both sides of it photographed. The
  // customer service refuses to remove either while this loan stays open.
  if (!customer.identification?.idNumber) {
    throw new AppError(
      'ID_REQUIRED',
      'No ID on the customer profile — record the ID type and number first',
      422,
    );
  }
  if (!hasIdDocument(customer)) throw idDocumentRequired();

  // One open loan per customer — always refused, no exception paths (rule 7).
  const open = await LoanModel.findOne({
    customerId,
    status: { $in: OPEN_LOAN_STATUSES },
    ...NOT_TRASHED,
  });
  if (open) {
    throw new AppError('LOAN_EXISTS', 'Customer already has a pending or active loan', 409);
  }
  // Loans and hire purchase block each other (HP guide, client-confirmed).
  const { HpAgreementModel } = await import('../../models/index.js');
  const { OPEN_HP_STATUSES } = await import('../hire-purchase/hp.service.js');
  const openHp = await HpAgreementModel.exists({
    customerId,
    status: { $in: OPEN_HP_STATUSES },
    ...NOT_TRASHED,
  });
  if (openHp) {
    throw new AppError(
      'HP_EXISTS',
      'Customer has an open hire purchase agreement — loans and HP block each other',
      409,
    );
  }

  // Checked before the numbers are worked out: a loan with no valid guarantor
  // is not going to be written, and the counter should hear about the guarantor
  // rather than about the tier.
  // A guarantor off the books is taken as written: there is no record to hold
  // them to, and the paper they signed is the evidence.
  // Several may be named: the first goes where every screen, receipt and
  // export already reads the guarantor, the rest beside it.
  const typed = (g: GuarantorDetails): NonNullable<Loan['guarantorSnapshot']> => ({
    fullName: g.fullName,
    phone: g.phone,
    ...(g.idNumber !== undefined ? { idNumber: g.idNumber } : {}),
  });
  const guarantorId = guarantor instanceof Types.ObjectId ? guarantor : undefined;
  const named = guarantor instanceof Types.ObjectId ? [] : [guarantor].flat().map(typed);
  const [firstNamed, ...moreGuarantors] = named;
  let guarantorSnapshot: NonNullable<Loan['guarantorSnapshot']>;
  if (guarantor instanceof Types.ObjectId) {
    guarantorSnapshot = await resolveGuarantor(customerId, guarantor);
  } else if (firstNamed) {
    guarantorSnapshot = firstNamed;
  } else {
    throw new AppError('VALIDATION_ERROR', 'Give the guarantor', 400);
  }

  const config = await getLoanConfig();
  const tier = tierFor(principal, config.tiers);
  if (!tier) {
    throw new AppError(
      'PRINCIPAL_OUT_OF_RANGE',
      `Principal must be between ${formatGhs(config.tiers.smallMin)} and ${formatGhs(config.tiers.bigMax)}`,
      422,
    );
  }
  if (tier === 'big' && !(await isBigTierUnlocked(customerId))) {
    throw new AppError(
      'BIG_TIER_LOCKED',
      'The big tier requires a previous small loan repaid on time',
      422,
    );
  }

  const ratePercent = config.rates[durationMonths];
  const interestAmount = computeInterest(principal, ratePercent);
  const loan = await LoanModel.create({
    accountNumber: await nextAccountNumber('LN'),
    customerId,
    ...(guarantorId !== undefined ? { guarantorId } : {}),
    guarantorSnapshot,
    ...(moreGuarantors.length > 0 ? { moreGuarantors } : {}),
    tier,
    principal,
    durationMonths,
    ratePercent,
    interestAmount,
    totalDue: principal + interestAmount,
    appliedAt: new Date(),
    ...(signatureUrl !== undefined ? { signatureUrl } : {}),
    ...chargeFields(charges),
  });

  await audit({
    actorId: actor.sub,
    action: 'loan.apply',
    entityType: 'loan',
    entityId: loan._id,
    amountAfter: loan.totalDue,
    after: {
      principal,
      durationMonths,
      tier,
      ratePercent,
      ...(guarantorId !== undefined ? { guarantorId: guarantorId.toHexString() } : {}),
      guarantorName: guarantorSnapshot.fullName,
      ...chargeFields(charges),
    },
    ...(requestId !== undefined ? { requestId } : {}),
  });
  // A loan texts the customer twice over: here, and on every repayment
  // (client decision, 7 Nov 2026). Approval is silent. The total due is left
  // out on purpose: approval re-reads the rate, so it may not be final yet.
  await enqueueSms({
    to: customer.phone,
    template: 'loan-applied',
    message:
      `Yadah: your loan application ${loan.accountNumber ?? ''} for ${formatGhs(principal)} ` +
      `over ${String(durationMonths)} months has been received.`,
    relatedEntityType: 'loan',
    relatedEntityId: loan._id,
  });
  emitAdminEvent('loan.applied', {
    id: loan._id.toHexString(),
    customerId: customerId.toHexString(),
    customerName: customer.fullName,
    principal,
    tier,
  });
  return toPublicLoan(loan);
}

// ---------------------------------------------------------------- approval

export async function approveLoan(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  requestId?: string,
): Promise<PublicLoan> {
  const pre = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  if (pre.status !== 'pending') {
    throw new AppError('NOT_PENDING', `Loan is ${pre.status}, not pending`, 409);
  }
  const customer = await CustomerModel.findById(pre.customerId);
  // Money leaves here, so the ID rule is checked again — an application that
  // predates it, or one restored from the trash, must not slip through.
  if (customer && !hasIdDocument(customer)) throw idDocumentRequired();

  const config = await getLoanConfig();
  const now = new Date();
  const ratePercent = config.rates[pre.durationMonths];
  const interestAmount = computeInterest(pre.principal, ratePercent);
  const totalDue = pre.principal + interestAmount;
  const dueDate = addMonthsClamped(now, pre.durationMonths);
  const schedule = buildSchedule(totalDue, pre.durationMonths, now);

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const upd = await LoanModel.updateOne(
        { _id: loanId, status: 'pending' },
        {
          $set: {
            status: 'active',
            ratePercent,
            interestAmount,
            totalDue,
            approvedById: new Types.ObjectId(actor.sub),
            approvedAt: now,
            disbursedAt: now,
            dueDate,
          },
        },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('NOT_PENDING', 'Loan is no longer pending', 409);
      }
      // The processing fee is paid as the money goes out — Yadah's from then.
      await recordLoanFee(session, {
        _id: loanId,
        customerId: pre.customerId,
        ...(pre.processingFee !== undefined ? { processingFee: pre.processingFee } : {}),
        disbursedAt: now,
        approvedById: new Types.ObjectId(actor.sub),
      });
      await LoanScheduleModel.create(
        schedule.map((line) => ({
          loanId,
          customerId: pre.customerId,
          installmentNumber: line.installmentNumber,
          dueDate: line.dueDate,
          amountDue: line.amountDue,
        })),
        { session, ordered: true },
      );
      await audit(
        {
          actorId: actor.sub,
          action: 'loan.approve',
          entityType: 'loan',
          entityId: loanId,
          amountAfter: totalDue,
          after: { ratePercent, dueDate: dueDate.toISOString() },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const loan = await LoanModel.findById(loanId);
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);

  // No SMS on approval — the customer hears at application and on each
  // repayment only (client decision, 7 Nov 2026).
  emitAdminEvent('loan.approved', {
    id: loanId.toHexString(),
    customerId: pre.customerId.toHexString(),
    customerName: customer?.fullName ?? '',
    principal: pre.principal,
    totalDue,
  });
  return toPublicLoan(loan);
}

export async function rejectLoan(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  reason: string,
  requestId?: string,
): Promise<PublicLoan> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  if (loan.status !== 'pending') {
    throw new AppError('NOT_PENDING', `Loan is ${loan.status}, not pending`, 409);
  }
  loan.status = 'rejected';
  loan.rejectionReason = reason;
  loan.closedAt = new Date();
  await loan.save();

  await audit({
    actorId: actor.sub,
    action: 'loan.reject',
    entityType: 'loan',
    entityId: loan._id,
    after: { reason },
    ...(requestId !== undefined ? { requestId } : {}),
  });
  emitAdminEvent('loan.rejected', { id: loan._id.toHexString(), reason });
  return toPublicLoan(loan);
}

// ---------------------------------------------------------------- listing

/**
 * The book in money, across the whole filter rather than the page. Only loans
 * that were actually disbursed count — pending and rejected applications never
 * moved cash.
 */
export interface LoanTotals {
  /** Principal handed out, and how many loans that was. */
  disbursed: number;
  disbursedCount: number;
  /** Cash collected against those loans. */
  repaid: number;
  /** Still owed on active and arrears loans. */
  outstanding: number;
  outstandingCount: number;
  /**
   * The interest inside `outstanding` — what is not yet earned on those loans,
   * split the way the balance sheet splits it. `outstanding` less this is the
   * principal still out.
   */
  outstandingInterest: number;
  /** Still owed on loans in arrears alone. */
  arrears: number;
  arrearsCount: number;
  /** Cash collateral the branch holds on these loans, and on how many. */
  collateralHeld: number;
  collateralHeldCount: number;
  /** Open loans the office should raise the rate on. Across the filter. */
  rateIncreaseDueCount: number;
}

/** How many open loans the office should raise the rate on today. */
export async function countLoansDueForIncrease(): Promise<number> {
  const { rates } = await getLoanConfig();
  return (await loansDueForIncrease(rates, new Date())).length;
}

/** Ids of the open loans due for a rate increase today. */
async function loansDueForIncrease(rates: LoanRates, now: Date): Promise<Types.ObjectId[]> {
  const open = await LoanModel.find({ status: 'active', frozen: false, ...NOT_TRASHED });
  return open.filter((l) => rateIncreaseFor(l, rates, now) !== null).map((l) => l._id);
}

export async function listLoans(query: ListLoansQuery): Promise<{
  items: PublicLoan[];
  page: number;
  limit: number;
  total: number;
  totals: LoanTotals;
}> {
  const filter: Record<string, unknown> = { ...NOT_TRASHED };
  if (query.customerId) filter.customerId = query.customerId;
  if (query.status) filter.status = query.status;
  if (query.search !== undefined) {
    filter.customerId = { $in: await fuzzyCustomerIds(query.search) };
  }
  const dateFilter = createdAtFilter(query.from, query.to);
  if (dateFilter) filter.createdAt = dateFilter;
  const { rates } = await getLoanConfig();
  const now = new Date();
  const dueIds = await loansDueForIncrease(rates, now);
  // "Due for a rate increase" is worked out from the clock, not stored.
  if (query.rateDue) filter._id = { $in: dueIds };
  if (query.collateralHeld) {
    filter.collateralAmount = { $gt: 0 };
    filter.collateralReturnedAt = { $exists: false };
    filter.status = query.status ?? { $in: ['active', 'arrears', 'repaid'] };
    filter.$expr = { $gt: ['$collateralAmount', { $ifNull: ['$collateralUsed', 0] }] };
  }

  const [loans, total, byStatus, collateral, dueInFilter, open] = await Promise.all([
    LoanModel.find(filter)
      .sort({ createdAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    LoanModel.countDocuments(filter),
    LoanModel.aggregate<{
      _id: string;
      count: number;
      principal: number;
      repaid: number;
      owed: number;
    }>([
      { $match: filter },
      { $match: { status: { $in: ['active', 'arrears', 'repaid'] } } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          principal: { $sum: '$principal' },
          repaid: { $sum: '$totalRepaid' },
          owed: { $sum: { $subtract: ['$totalDue', '$totalRepaid'] } },
        },
      },
    ]),
    // Held from the day the loan goes out until it is handed back, less what
    // went to the loan.
    LoanModel.aggregate<{ count: number; held: number }>([
      { $match: filter },
      {
        $match: {
          status: { $in: ['active', 'arrears', 'repaid'] },
          collateralAmount: { $gt: 0 },
          collateralReturnedAt: { $exists: false },
        },
      },
      {
        $project: {
          held: { $subtract: ['$collateralAmount', { $ifNull: ['$collateralUsed', 0] }] },
        },
      },
      { $match: { held: { $gt: 0 } } },
      { $group: { _id: null, count: { $sum: 1 }, held: { $sum: '$held' } } },
    ]),
    LoanModel.countDocuments({ ...filter, _id: { $in: dueIds } }),
    // The open loans' own figures: the interest share is rounded per loan,
    // as the balance sheet does it, so the two agree to the pesewa.
    LoanModel.find(
      { $and: [filter, { status: { $in: ['active', 'arrears'] } }] },
      { interestAmount: 1, totalDue: 1, totalRepaid: 1 },
    ).lean(),
  ]);
  const totals: LoanTotals = {
    disbursed: 0,
    disbursedCount: 0,
    repaid: 0,
    outstanding: 0,
    outstandingCount: 0,
    outstandingInterest: open.reduce(
      (sum, l) =>
        sum + l.interestAmount - interestPortion(l.totalRepaid, l.interestAmount, l.totalDue),
      0,
    ),
    arrears: 0,
    arrearsCount: 0,
    collateralHeld: collateral[0]?.held ?? 0,
    collateralHeldCount: collateral[0]?.count ?? 0,
    rateIncreaseDueCount: dueInFilter,
  };
  for (const g of byStatus) {
    totals.disbursed += g.principal;
    totals.disbursedCount += g.count;
    totals.repaid += g.repaid;
    if (g._id === 'repaid') continue;
    totals.outstanding += g.owed;
    totals.outstandingCount += g.count;
    if (g._id === 'arrears') {
      totals.arrears = g.owed;
      totals.arrearsCount = g.count;
    }
  }
  const unique = [...new Set(loans.map((l) => l.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: unique } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  return {
    items: loans.map((l) => ({
      ...withRateDue(toPublicLoan(l), l, rates, now),
      customerName: names.get(l.customerId.toHexString()) ?? '',
    })),
    page: query.page,
    limit: query.limit,
    total,
    totals,
  };
}

export interface LoanDetail {
  loan: PublicLoan;
  schedule: {
    installmentNumber: number;
    dueDate: Date;
    amountDue: number;
    amountPaid: number;
    status: string;
  }[];
  repayments: {
    id: string;
    amount: number;
    source: string;
    susuAccountId?: string;
    savingsAccountId?: string;
    susuLoanAccountId?: string;
    recordedById: string;
    /** Who typed it in, when that was not the person it is filed under. */
    enteredById?: string;
    recordedByName?: string;
    enteredByName?: string;
    createdAt: Date;
  }[];
  /** Repayments deleted on their own (not restorable — the money was reversed). */
  trashedRepayments: {
    id: string;
    amount: number;
    source: string;
    recordedById: string;
    createdAt: Date;
    deletedAt: Date;
    deletedById?: string;
    deleteReason?: string;
  }[];
}

export async function getLoan(loanId: Types.ObjectId): Promise<LoanDetail> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  const [schedule, repayments, trashedRepayments] = await Promise.all([
    LoanScheduleModel.find({ loanId }).sort({ installmentNumber: 1 }),
    RepaymentModel.find({ loanId, ...NOT_TRASHED }).sort({ createdAt: -1 }),
    RepaymentModel.find({ loanId, deletedAt: { $ne: null } }).sort({ deletedAt: -1 }),
  ]);
  const staff = await UserModel.find(
    {
      _id: {
        $in: repayments.flatMap((r) => [r.recordedById, ...(r.enteredById ? [r.enteredById] : [])]),
      },
    },
    { name: 1 },
  );
  const staffNames = new Map(staff.map((u) => [u._id.toHexString(), u.name]));
  const nameFields = (r: Repayment) => {
    const recordedByName = staffNames.get(r.recordedById.toHexString());
    const enteredByName = r.enteredById ? staffNames.get(r.enteredById.toHexString()) : undefined;
    return {
      ...(recordedByName ? { recordedByName } : {}),
      ...(enteredByName ? { enteredByName } : {}),
    };
  };
  const { rates } = await getLoanConfig();
  return {
    loan: withRateDue(toPublicLoan(loan), loan, rates, new Date()),
    schedule: schedule.map((s) => ({
      installmentNumber: s.installmentNumber,
      dueDate: s.dueDate,
      amountDue: s.amountDue,
      amountPaid: s.amountPaid,
      status: s.status,
    })),
    repayments: repayments.map((r) => ({
      id: r._id.toHexString(),
      amount: r.amount,
      source: r.source,
      channel: r.channel,
      ...(r.susuAccountId ? { susuAccountId: r.susuAccountId.toHexString() } : {}),
      ...(r.savingsAccountId ? { savingsAccountId: r.savingsAccountId.toHexString() } : {}),
      ...(r.susuLoanAccountId ? { susuLoanAccountId: r.susuLoanAccountId.toHexString() } : {}),
      recordedById: r.recordedById.toHexString(),
      ...(r.enteredById ? { enteredById: r.enteredById.toHexString() } : {}),
      ...nameFields(r),
      createdAt: r.createdAt,
    })),
    trashedRepayments: trashedRepayments.map((r) => ({
      id: r._id.toHexString(),
      amount: r.amount,
      source: r.source,
      recordedById: r.recordedById.toHexString(),
      createdAt: r.createdAt,
      deletedAt: requireDeletedAt(r.deletedAt),
      ...(r.deletedById ? { deletedById: r.deletedById.toHexString() } : {}),
      ...(r.deleteReason !== undefined ? { deleteReason: r.deleteReason } : {}),
    })),
  };
}

// ---------------------------------------------------------------- repayments

export interface RepaymentResult {
  repayment: { id: string; amount: number; source: string };
  loan: PublicLoan;
  replayed: boolean;
  /** Present when the repayment was taken from the customer's susu balance. */
  susuWithdrawal?: { accountId: string; amount: number; balanceAfter: number };
}

async function replayIfExists(idempotencyKey: string): Promise<RepaymentResult | null> {
  const existing = await RepaymentModel.findOne({ idempotencyKey });
  if (!existing) return null;
  const loan = await LoanModel.findById(existing.loanId);
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  return {
    repayment: { id: existing._id.toHexString(), amount: existing.amount, source: existing.source },
    loan: toPublicLoan(loan),
    replayed: true,
  };
}

/**
 * Core repayment writer — runs INSIDE the caller's transaction. Applies
 * amount to the loan + schedule, flips to repaid when settled.
 *
 * `extra.at` is the day the customer paid, when the office has said it was
 * earlier than now. The repayment is dated then — its `createdAt`, which is
 * what the cash book, the P&L and the statement all read, exactly as a
 * backdated savings deposit is — and "repaid on time" is judged by that day,
 * not by the day it was typed in.
 */
export async function applyRepaymentInTxn(
  actor: AccessTokenPayload,
  loan: Loan,
  amount: number,
  source: Repayment['source'],
  channel: Channel,
  idempotencyKey: string,
  session: mongoose.ClientSession,
  susuAccountId?: Types.ObjectId,
  requestId?: string,
  extra: {
    at?: Date;
    savingsAccountId?: Types.ObjectId;
    attribution?: Attribution;
  } = {},
): Promise<Repayment> {
  const remaining = loan.totalDue - loan.totalRepaid;
  if (amount > remaining) {
    throw new AppError(
      'EXCEEDS_BALANCE',
      `Amount exceeds the remaining balance (${formatGhs(remaining)})`,
      422,
      { remaining, amount },
    );
  }

  const fullyRepaid = amount === remaining;
  const now = extra.at ?? new Date();
  if (loan.disbursedAt && accraDay(now) < accraDay(loan.disbursedAt)) {
    throw new AppError(
      'DATE_BEFORE_LOAN',
      `A repayment cannot be dated before the loan went out (${accraDay(loan.disbursedAt)})`,
      422,
    );
  }
  const upd = await LoanModel.updateOne(
    { _id: loan._id, status: loan.status, totalRepaid: loan.totalRepaid, ...NOT_TRASHED },
    {
      $inc: { totalRepaid: amount },
      ...(fullyRepaid
        ? {
            $set: {
              status: 'repaid',
              closedAt: now,
              frozen: false,
              repaidOnTime: loan.dueDate !== undefined && now.getTime() <= loan.dueDate.getTime(),
            },
          }
        : {}),
    },
    { session },
  );
  if (upd.modifiedCount !== 1) {
    throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);
  }

  // Allocate to instalments, oldest first.
  const schedule = await LoanScheduleModel.find({ loanId: loan._id })
    .sort({ installmentNumber: 1 })
    .session(session);
  const additions = allocateRepayment(
    schedule.map((s) => ({ amountDue: s.amountDue, amountPaid: s.amountPaid })),
    amount,
  );
  for (const [i, line] of schedule.entries()) {
    const add = additions[i] ?? 0;
    if (add === 0) continue;
    const paid = line.amountPaid + add;
    await LoanScheduleModel.updateOne(
      { _id: line._id },
      { $set: { amountPaid: paid, status: paid >= line.amountDue ? 'paid' : 'partial' } },
      { session },
    );
  }

  const [repayment] = await RepaymentModel.create(
    [
      {
        loanId: loan._id,
        customerId: loan.customerId,
        amount,
        source,
        channel,
        ...(susuAccountId ? { susuAccountId } : {}),
        ...(extra.savingsAccountId ? { savingsAccountId: extra.savingsAccountId } : {}),
        recordedById: extra.attribution?.recordedById ?? new Types.ObjectId(actor.sub),
        ...(extra.attribution?.enteredById ? { enteredById: extra.attribution.enteredById } : {}),
        idempotencyKey,
        // The day it was paid; `_id` still carries when it was typed in.
        createdAt: now,
        updatedAt: new Date(),
      },
    ],
    { session, timestamps: false },
  );

  await audit(
    {
      actorId: actor.sub,
      action: 'loan.repayment',
      entityType: 'loan',
      entityId: loan._id,
      amountBefore: loan.totalRepaid,
      amountAfter: loan.totalRepaid + amount,
      after: {
        source,
        fullyRepaid,
        ...(susuAccountId ? { susuAccountId: susuAccountId.toHexString() } : {}),
        ...(extra.savingsAccountId
          ? { savingsAccountId: extra.savingsAccountId.toHexString() }
          : {}),
        ...(extra.at ? { paidOn: accraDay(now) } : {}),
      },
      ...(requestId !== undefined ? { requestId } : {}),
    },
    session,
  );
  return repayment as Repayment;
}

async function loadOpenLoanForRepayment(
  loanId: Types.ObjectId,
): Promise<{ loan: Loan; customer: Customer | null }> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  if (loan.status !== 'active' && loan.status !== 'arrears') {
    throw new AppError('LOAN_NOT_OPEN', `Loan is ${loan.status} — nothing to repay`, 422);
  }
  const customer = await CustomerModel.findById(loan.customerId);
  return { loan, customer };
}

async function notifyRepayment(
  customer: Customer | null,
  loanId: Types.ObjectId,
  amount: number,
  loanAfter: Loan,
): Promise<void> {
  if (customer) {
    const settled = loanAfter.status === 'repaid';
    await enqueueSms({
      to: customer.phone,
      template: 'loan-repayment',
      message: settled
        ? `Yadah: ${formatGhs(amount)} received. Your loan is fully repaid. Thank you!`
        : `Yadah: ${formatGhs(amount)} received on your loan. Balance: ${formatGhs(loanAfter.totalDue - loanAfter.totalRepaid)}.`,
      relatedEntityType: 'loan',
      relatedEntityId: loanId,
    });
  }
  emitAdminEvent('loan.repayment', {
    id: loanId.toHexString(),
    customerId: loanAfter.customerId.toHexString(),
    customerName: customer?.fullName ?? '',
    amount,
    remaining: loanAfter.totalDue - loanAfter.totalRepaid,
    repaid: loanAfter.status === 'repaid',
  });
}

export async function repayCash(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  amount: number,
  idempotencyKey: string,
  channel: Channel,
  requestId?: string,
  /** The Accra day the customer paid, when not today. Office only, unless entering for a collector. */
  paidOn?: string,
  /** The collector this was taken by, when the office is entering it for them. */
  collectorId?: Types.ObjectId,
): Promise<RepaymentResult> {
  // Resolved first, so a date the caller may not use costs nothing.
  const at =
    paidOn === undefined
      ? undefined
      : collectorId
        ? resolveRoundEntryDate(actor, paidOn)
        : resolveOfficeDate(actor, paidOn);
  const attribution = await resolveAttribution(actor, collectorId);
  const replayed = await replayIfExists(idempotencyKey);
  if (replayed) return replayed;

  const { loan, customer } = await loadOpenLoanForRepayment(loanId);
  const session = await mongoose.startSession();
  let repayment!: Repayment;
  try {
    await session.withTransaction(async () => {
      repayment = await applyRepaymentInTxn(
        actor,
        loan,
        amount,
        'cash',
        channel,
        idempotencyKey,
        session,
        undefined,
        requestId,
        { ...(at ? { at } : {}), attribution },
      );
    });
  } finally {
    await session.endSession();
  }

  const after = await LoanModel.findById(loanId);
  if (!after) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  await notifyRepayment(customer, loanId, amount, after);
  return {
    repayment: { id: repayment._id.toHexString(), amount, source: 'cash' },
    loan: toPublicLoan(after),
    replayed: false,
  };
}

// ---------------------------------------------------------------- corrections

/**
 * Correcting the amount on a cash repayment, for the corrections module (see
 * lib/corrections.ts): outright for the office, or after a teller asked and
 * the office approved.
 *
 * Only the newest repayment qualifies: the schedule is filled oldest
 * instalment first, so its state depends only on the total repaid, and the
 * newest is the one whose amount can move without a later one having been
 * built on it. The schedule is rebuilt from the new total rather than
 * adjusted, which is the same arithmetic the original allocation did. A
 * repayment that settled the loan and no longer does reopens it as active —
 * the escalation worker decides arrears on its own schedule, from the due
 * date, and needs no guess here. Repayments paid from a susu closure or a
 * transfer, and Paystack charges, are not data entry and cannot be corrected.
 */
export const prepareRepaymentCorrection: CorrectionPreparer = async (loanId, repaymentId) => {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  const repayment = await RepaymentModel.findOne({ _id: repaymentId, loanId, ...NOT_TRASHED });
  if (!repayment) throw new AppError('NOT_FOUND', 'Repayment not found', 404);
  const newest = await RepaymentModel.findOne({ loanId, ...NOT_TRASHED }).sort({
    createdAt: -1,
    _id: -1,
  });
  const isNewest = newest?._id.equals(repayment._id) ?? false;
  // What the loan still owed before this repayment landed.
  const remainingBefore = loan.totalDue - (loan.totalRepaid - repayment.amount);

  const plan = (amount: number): CorrectionPlan => {
    if (repayment.source !== 'cash') {
      throw new AppError(
        'CANNOT_CORRECT',
        `A repayment paid ${
          repayment.source === 'transfer'
            ? 'by transfer'
            : repayment.source === 'collateral'
              ? 'from the collateral'
              : 'from a susu account'
        } cannot be changed on its own — delete it and enter it again`,
        422,
      );
    }
    if (repayment.channel === 'paystack') {
      throw new AppError(
        'CANNOT_CORRECT',
        'This was paid through Paystack, so the amount is what was charged',
        422,
      );
    }
    if (loan.status !== 'active' && loan.status !== 'arrears' && loan.status !== 'repaid') {
      throw new AppError('CANNOT_CORRECT', `Loan is ${loan.status} — nothing has been repaid`, 422);
    }
    if (!isNewest) {
      throw new AppError(
        'CANNOT_CORRECT',
        'Only the most recent repayment can be changed — correct from the end',
        422,
      );
    }
    if (amount > remainingBefore) {
      throw new AppError(
        'EXCEEDS_BALANCE',
        `Amount exceeds the remaining balance (${formatGhs(remainingBefore)})`,
        422,
        { remaining: remainingBefore, amount },
      );
    }
    return {};
  };

  return {
    kind: 'loan-repayment',
    targetId: loanId,
    txnId: repaymentId,
    customerId: repayment.customerId,
    amount: repayment.amount,
    plan,
    apply: async (session, actor, amount, requestId, origin) => {
      plan(amount);
      const delta = amount - repayment.amount;
      const totalRepaid = loan.totalRepaid + delta;
      const settles = amount === remainingBefore;
      const wasRepaid = loan.status === 'repaid';
      const now = new Date();
      const upd = await LoanModel.updateOne(
        { _id: loanId, status: loan.status, totalRepaid: loan.totalRepaid, ...NOT_TRASHED },
        {
          $inc: { totalRepaid: delta },
          ...(settles && !wasRepaid
            ? {
                $set: {
                  status: 'repaid',
                  closedAt: now,
                  frozen: false,
                  repaidOnTime:
                    loan.dueDate !== undefined && now.getTime() <= loan.dueDate.getTime(),
                },
              }
            : {}),
          ...(!settles && wasRepaid
            ? { $set: { status: 'active' }, $unset: { closedAt: '', repaidOnTime: '' } }
            : {}),
        },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);
      }

      // The schedule as the new total fills it, oldest instalment first.
      const schedule = await LoanScheduleModel.find({ loanId })
        .sort({ installmentNumber: 1 })
        .session(session);
      const filled = allocateRepayment(
        schedule.map((line) => ({ amountDue: line.amountDue, amountPaid: 0 })),
        totalRepaid,
      );
      for (const [i, line] of schedule.entries()) {
        const paid = filled[i] ?? 0;
        const status =
          paid >= line.amountDue
            ? 'paid'
            : paid > 0
              ? 'partial'
              : line.status === 'overdue'
                ? 'overdue'
                : 'pending';
        if (paid === line.amountPaid && status === line.status) continue;
        await LoanScheduleModel.updateOne(
          { _id: line._id },
          { $set: { amountPaid: paid, status } },
          { session },
        );
      }

      const repUpd = await RepaymentModel.updateOne(
        { _id: repaymentId, amount: repayment.amount },
        { $set: { amount } },
        { session },
      );
      if (repUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Repayment changed concurrently — retry', 409);
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'loan.repayment.update',
          entityType: 'repayment',
          entityId: repaymentId,
          amountBefore: loan.totalRepaid,
          amountAfter: totalRepaid,
          before: { amount: repayment.amount },
          after: {
            amount,
            settles,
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
      const [afterLoan, afterRepayment] = await Promise.all([
        LoanModel.findById(loanId),
        RepaymentModel.findById(repaymentId),
      ]);
      if (!afterLoan || !afterRepayment) {
        throw new AppError('NOT_FOUND', 'Repayment not found', 404);
      }
      return {
        target: toPublicLoan(afterLoan),
        txn: {
          id: afterRepayment._id.toHexString(),
          amount: afterRepayment.amount,
          source: afterRepayment.source,
          channel: afterRepayment.channel,
          recordedById: afterRepayment.recordedById.toHexString(),
          createdAt: afterRepayment.createdAt,
        },
      };
    },
  };
};

/**
 * Repayment from the customer's susu balance: one transaction takes the money
 * out of the account (no commission — the cycles are untouched, the lock is
 * respected) and applies it to the loan. All-or-nothing across both modules
 * (rule 2). Nothing is ever left over: only what the loan can absorb leaves
 * the susu account.
 */
export async function repayFromSusu(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  susuAccountId: Types.ObjectId,
  amount: number,
  idempotencyKey: string,
  requestId?: string,
): Promise<RepaymentResult> {
  const replayed = await replayIfExists(idempotencyKey);
  if (replayed) return replayed;

  const { loan, customer } = await loadOpenLoanForRepayment(loanId);
  const susuPre = await SusuAccountModel.findOne({ _id: susuAccountId, ...NOT_TRASHED });
  if (!susuPre) throw new AppError('NOT_FOUND', 'Susu account not found', 404);
  if (!susuPre.customerId.equals(loan.customerId)) {
    throw new AppError('CUSTOMER_MISMATCH', 'Susu account belongs to a different customer', 422);
  }
  if (susuPre.status !== 'active') {
    throw new AppError('ALREADY_CLOSED', 'Susu account is closed', 409);
  }
  const remaining = loan.totalDue - loan.totalRepaid;
  if (amount > remaining) {
    throw new AppError(
      'EXCEEDS_BALANCE',
      `Only ${formatGhs(remaining)} is left on this loan`,
      422,
      {
        remaining,
      },
    );
  }

  const session = await mongoose.startSession();
  let repayment!: Repayment;
  let balanceAfter = 0;
  try {
    await session.withTransaction(async () => {
      repayment = await applyRepaymentInTxn(
        actor,
        loan,
        amount,
        'susu',
        'transfer',
        idempotencyKey,
        session,
        susuAccountId,
        requestId,
      );
      const out = await withdrawWithin(session, actor, susuAccountId, amount, {
        destination: 'loan',
        destinationId: loanId,
        idempotencyKey: `loan:${idempotencyKey}`,
        ...(requestId !== undefined ? { requestId } : {}),
      });
      balanceAfter = out.balanceAfter;
    });
  } finally {
    await session.endSession();
  }

  const after = await LoanModel.findById(loanId);
  if (!after) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  await notifyRepayment(customer, loanId, amount, after);
  emitAdminEvent('susu.withdrawal', {
    id: susuAccountId.toHexString(),
    customerId: loan.customerId.toHexString(),
    customerName: customer?.fullName ?? '',
    amount,
    balance: balanceAfter,
    appliedToLoan: loanId.toHexString(),
  });
  return {
    repayment: { id: repayment._id.toHexString(), amount, source: 'susu' },
    loan: toPublicLoan(after),
    replayed: false,
    susuWithdrawal: { accountId: susuAccountId.toHexString(), amount, balanceAfter },
  };
}

// ---------------------------------------------------------------- collateral

/**
 * Repayment out of the cash collateral held on the loan itself (client
 * decision, 22 Nov 2026). Any amount up to what is still held and up to what
 * the loan still owes; whatever is not used stays held, to be handed back once
 * the loan is repaid. No cash moves — the collateral came in as cash the day
 * the loan went out — so the feed reads it as an internal move, and the
 * balance sheet holds that much less collateral and is owed that much less.
 */
export async function repayFromCollateral(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  amount: number,
  idempotencyKey: string,
  requestId?: string,
): Promise<RepaymentResult> {
  const replayed = await replayIfExists(idempotencyKey);
  if (replayed) return replayed;

  const { loan, customer } = await loadOpenLoanForRepayment(loanId);
  if (!loan.collateralAmount) {
    throw new AppError('NO_COLLATERAL', 'No cash collateral was taken on this loan', 422);
  }
  if (loan.collateralReturnedAt) {
    throw new AppError(
      'COLLATERAL_RETURNED',
      `The collateral was already handed back on ${accraDay(loan.collateralReturnedAt)}`,
      409,
    );
  }
  const held = collateralHeldOn(loan);
  if (amount > held) {
    throw new AppError(
      'COLLATERAL_SHORT',
      held === 0
        ? 'All the collateral has already gone to the loan'
        : `Only ${formatGhs(held)} of the collateral is left`,
      422,
      { held, amount },
    );
  }

  const session = await mongoose.startSession();
  let repayment!: Repayment;
  try {
    await session.withTransaction(async () => {
      repayment = await applyRepaymentInTxn(
        actor,
        loan,
        amount,
        'collateral',
        'transfer',
        idempotencyKey,
        session,
        undefined,
        requestId,
      );
      // Guarded on what is held, so two at once cannot spend it twice.
      const upd = await LoanModel.updateOne(
        {
          _id: loanId,
          collateralReturnedAt: { $exists: false },
          $expr: {
            $lte: [{ $add: [{ $ifNull: ['$collateralUsed', 0] }, amount] }, '$collateralAmount'],
          },
        },
        { $inc: { collateralUsed: amount } },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'The collateral changed at the same time — retry', 409);
      }
    });
  } finally {
    await session.endSession();
  }

  const after = await LoanModel.findById(loanId);
  if (!after) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  await notifyRepayment(customer, loanId, amount, after);
  return {
    repayment: { id: repayment._id.toHexString(), amount, source: 'collateral' },
    loan: toPublicLoan(after),
    replayed: false,
  };
}

/**
 * Raises a loan to the rate the ladder says it should now carry, on the
 * ORIGINAL principal (client decision, 22 Nov 2026: the office does this, not
 * a worker). Only when an increase is due — the loan is flagged first — and
 * only up to the rate it is due for. The schedule is left as it was, exactly
 * as the automatic escalation always left it: the extra interest is owed on
 * top of the instalments.
 */
export async function raiseLoanRate(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  requestId?: string,
): Promise<PublicLoan> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  const { rates } = await getLoanConfig();
  const now = new Date();
  const due = rateIncreaseFor(loan, rates, now);
  if (!due) {
    throw new AppError(
      'NO_RATE_INCREASE_DUE',
      loan.status === 'active' && !loan.frozen
        ? `This loan is not yet due for a higher rate — it stays at ${String(loan.ratePercent)}%`
        : `Loan is ${loan.status} — its rate is not raised`,
      422,
    );
  }
  const interestAmount = computeInterest(loan.principal, due.toRatePercent);

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const upd = await LoanModel.updateOne(
        { _id: loanId, status: 'active', frozen: false, ratePercent: loan.ratePercent },
        {
          $set: {
            ratePercent: due.toRatePercent,
            interestAmount,
            totalDue: due.totalDue,
            escalatedAt: now,
          },
        },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'loan.escalate',
          entityType: 'loan',
          entityId: loanId,
          amountBefore: loan.totalDue,
          amountAfter: due.totalDue,
          before: { ratePercent: loan.ratePercent },
          after: { fromRate: loan.ratePercent, toRate: due.toRatePercent, by: 'office' },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const after = await LoanModel.findById(loanId);
  if (!after) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  emitAdminEvent('loan.escalated', {
    id: loanId.toHexString(),
    customerId: loan.customerId.toHexString(),
    fromRate: loan.ratePercent,
    toRate: due.toRatePercent,
    totalDue: due.totalDue,
  });
  return toPublicLoan(after);
}

/**
 * Hands the cash collateral back to the customer — what is left of it once
 * any of it went to the loan. Only once the loan is repaid: until then it is
 * the branch's security. The day may be named — an old paper loan's
 * collateral went back long before it was typed in — and the cash book reads
 * the hand-back on that day.
 */
export async function returnCollateral(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  returnedOn?: string,
  requestId?: string,
): Promise<PublicLoan> {
  const at = resolveOfficeDate(actor, returnedOn);
  const pre = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  if (!pre.collateralAmount) {
    throw new AppError('NO_COLLATERAL', 'No cash collateral was taken on this loan', 422);
  }
  if (pre.collateralReturnedAt) {
    throw new AppError(
      'COLLATERAL_RETURNED',
      `The collateral was already handed back on ${accraDay(pre.collateralReturnedAt)}`,
      409,
    );
  }
  const handBack = collateralHeldOn(pre);
  if (handBack === 0) {
    throw new AppError(
      'NO_COLLATERAL',
      'All the collateral went to the loan — there is nothing to hand back',
      422,
    );
  }
  if (pre.status !== 'repaid') {
    throw new AppError(
      'LOAN_NOT_REPAID',
      'The collateral is handed back once the loan is fully repaid',
      422,
    );
  }
  if (pre.disbursedAt && accraDay(at) < accraDay(pre.disbursedAt)) {
    throw new AppError(
      'DATE_BEFORE_LOAN',
      `The collateral cannot be handed back before the loan went out (${accraDay(pre.disbursedAt)})`,
      422,
    );
  }

  const loan = await LoanModel.findOneAndUpdate(
    {
      _id: loanId,
      collateralReturnedAt: { $exists: false },
      // What was used is what this hand-back was worked out from.
      ...(pre.collateralUsed ? { collateralUsed: pre.collateralUsed } : {}),
      ...NOT_TRASHED,
    },
    {
      $set: {
        collateralReturnedAt: at,
        collateralReturnedById: new Types.ObjectId(actor.sub),
        collateralReturnedAmount: handBack,
      },
    },
    { returnDocument: 'after' },
  );
  if (!loan) throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);

  await audit({
    actorId: actor.sub,
    action: 'loan.collateral.return',
    entityType: 'loan',
    entityId: loanId,
    amountBefore: handBack,
    amountAfter: 0,
    after: { returnedOn: accraDay(at) },
    ...(requestId !== undefined ? { requestId } : {}),
  });
  return toPublicLoan(loan);
}

// ---------------------------------------------------------------- trash

export interface TrashedLoan extends PublicLoan {
  deletedAt: Date;
  deletedById?: string;
  deleteReason?: string;
}

function toTrashedLoan(l: Loan): TrashedLoan {
  return {
    ...toPublicLoan(l),
    deletedAt: requireDeletedAt(l.deletedAt),
    ...(l.deletedById !== undefined ? { deletedById: l.deletedById.toHexString() } : {}),
    ...(l.deleteReason !== undefined ? { deleteReason: l.deleteReason } : {}),
  };
}

/**
 * Where a deleted loan's repayments go back to, keyed by account id: what each
 * of the customer's susu and savings accounts paid in. Cash and Paystack
 * repayments go nowhere — they simply leave the books, and the office hands
 * that money back. So do repayments that came from a susu loan account: that
 * product was taken down (21 Nov 2026) and there is no account to put them in.
 */
interface LoanRefunds {
  susu: Map<string, number>;
  savings: Map<string, number>;
}

async function refundsFor(loanId: Types.ObjectId, repayments: Repayment[]): Promise<LoanRefunds> {
  const refunds: LoanRefunds = { susu: new Map(), savings: new Map() };
  const add = (into: Map<string, number>, id: Types.ObjectId, amount: number): void => {
    into.set(id.toHexString(), (into.get(id.toHexString()) ?? 0) + amount);
  };
  for (const r of repayments) {
    if (r.source === 'cash' || r.source === 'susu-loan') continue;
    // Goes back to the loan's own collateral: trashRepayment puts it there,
    // and a deleted loan takes its collateral with it.
    if (r.source === 'collateral') continue;
    if ((r.source === 'susu' || r.source === 'susu-closure') && r.susuAccountId) {
      add(refunds.susu, r.susuAccountId, r.amount);
    } else if (r.source === 'loan-savings' && r.savingsAccountId) {
      add(refunds.savings, r.savingsAccountId, r.amount);
    } else if (r.source === 'transfer') {
      // A transfer from savings records the account on the transfer, not here.
      const t = r.idempotencyKey
        ? await TransferModel.findOne({
            toType: 'loan',
            toId: loanId,
            idempotencyKey: r.idempotencyKey,
          })
        : null;
      if (t?.fromType !== 'savings') {
        throw new AppError(
          'CANNOT_TRASH',
          `Cannot tell which account the ${formatGhs(r.amount)} transfer onto this loan came from`,
          422,
          { repaymentId: r._id.toHexString() },
        );
      }
      add(refunds.savings, t.fromId, r.amount);
    } else {
      throw new AppError(
        'CANNOT_TRASH',
        `Cannot tell which account the ${formatGhs(r.amount)} repayment came from`,
        422,
        { repaymentId: r._id.toHexString() },
      );
    }
  }
  return refunds;
}

/**
 * Soft delete — any loan, office only (client decision, 23 Oct 2026).
 *
 * A loan that went out is deleted as if it never happened: the disbursement,
 * the processing fee, the collateral and every repayment leave the books
 * together (each report already skips a trashed loan, and the repayments are
 * trashed with it). Money that repaid it from the customer's own accounts goes
 * back there as a new deposit dated today: into the savings account it came
 * from, and into the susu account as whole rounds on its plans, where it
 * counts toward the cycles like any deposit. Cash and Paystack repayments,
 * and collateral still held, are the office's to hand back. All in one
 * transaction (rule 2). Such a loan cannot be restored — re-enter it instead.
 */
export async function trashLoan(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  reason?: string,
  requestId?: string,
): Promise<TrashedLoan> {
  const pre = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!pre) throw new AppError('NOT_FOUND', 'Loan not found', 404);

  const repayments = await RepaymentModel.find({ loanId, ...NOT_TRASHED });
  const refunds = await refundsFor(loanId, repayments);
  // Worked out before the transaction, so a refund susu refuses says why
  // before anything is written.
  const susuSplits = new Map<string, PlanSplit[]>();
  for (const [accountId, amount] of refunds.susu) {
    try {
      const { split } = await roundsSplit(new Types.ObjectId(accountId), amount);
      susuSplits.set(accountId, split);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      throw new AppError(
        'CANNOT_TRASH',
        `${formatGhs(amount)} of this loan was repaid from susu and cannot go back: ${err.message}`,
        422,
        { susuAccountId: accountId, amount },
      );
    }
  }

  const now = new Date();
  const deleted = {
    deletedAt: now,
    deletedById: new Types.ObjectId(actor.sub),
    ...(reason !== undefined ? { deleteReason: reason } : {}),
  };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const upd = await LoanModel.updateOne(
        { _id: loanId, status: pre.status, totalRepaid: pre.totalRepaid, ...NOT_TRASHED },
        { $set: deleted },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);
      }
      if (repayments.length > 0) {
        const reps = await RepaymentModel.updateMany(
          { loanId, ...NOT_TRASHED },
          { $set: deleted },
          { session },
        );
        if (reps.modifiedCount !== repayments.length) {
          throw new AppError('CONFLICT', 'Loan was repaid concurrently — retry', 409);
        }
      }
      await removeLoanFee(session, loanId);
      for (const [accountId, amount] of refunds.susu) {
        await depositWithin(
          session,
          actor,
          new Types.ObjectId(accountId),
          amount,
          susuSplits.get(accountId),
          {
            channel: 'transfer',
            idempotencyKey: `loan-trash:${loanId.toHexString()}:${accountId}`,
            ...(requestId !== undefined ? { requestId } : {}),
          },
        );
      }
      for (const [accountId, amount] of refunds.savings) {
        await refundToSavingsInTxn(
          session,
          actor,
          new Types.ObjectId(accountId),
          amount,
          loanId,
          requestId,
        );
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'loan.trash',
          entityType: 'loan',
          entityId: pre._id,
          ...(pre.disbursedAt ? { amountBefore: pre.totalRepaid, amountAfter: 0 } : {}),
          before: { status: pre.status, deletedAt: null },
          after: {
            status: pre.status,
            deletedAt: now.toISOString(),
            ...(reason !== undefined ? { reason } : {}),
            ...(repayments.length > 0 ? { repaymentsRemoved: repayments.length } : {}),
            ...(refunds.susu.size > 0 ? { refundedToSusu: Object.fromEntries(refunds.susu) } : {}),
            ...(refunds.savings.size > 0
              ? { refundedToSavings: Object.fromEntries(refunds.savings) }
              : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const loan = await LoanModel.findById(loanId);
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  emitAdminEvent('loan.trashed', {
    id: pre._id.toHexString(),
    customerId: pre.customerId.toHexString(),
    status: pre.status,
    principal: pre.principal,
  });
  return toTrashedLoan(loan);
}

export async function restoreLoan(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  requestId?: string,
): Promise<PublicLoan> {
  const pre = await LoanModel.findById(loanId);
  if (!pre) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  if (!pre.deletedAt) throw new AppError('NOT_TRASHED', 'Loan is not in the trash', 409);
  // Its money was reversed when it was deleted; bringing it back would mean
  // taking the refunds out of the customer's accounts again.
  if (pre.disbursedAt) {
    throw new AppError(
      'CANNOT_RESTORE',
      'A loan that went out cannot be restored — its money was reversed. Enter it again instead.',
      422,
    );
  }

  // A restored pending application re-enters the open set, so the one-open-
  // loan rule must still hold. Rejected loans restore unconditionally.
  if (pre.status === 'pending') {
    const open = await LoanModel.findOne({
      customerId: pre.customerId,
      status: { $in: OPEN_LOAN_STATUSES },
      ...NOT_TRASHED,
    });
    if (open) {
      throw new AppError('LOAN_EXISTS', 'Customer already has a pending or active loan', 409);
    }
    // The scans may have been cleared while the application sat in the trash.
    const customer = await CustomerModel.findById(pre.customerId);
    if (customer && !hasIdDocument(customer)) throw idDocumentRequired();
  }

  const loan = await LoanModel.findOneAndUpdate(
    { _id: loanId, deletedAt: { $ne: null } },
    { $set: { deletedAt: null }, $unset: { deletedById: '', deleteReason: '' } },
    { returnDocument: 'after' },
  );
  if (!loan) throw new AppError('NOT_TRASHED', 'Loan is not in the trash', 409);

  await audit({
    actorId: actor.sub,
    action: 'loan.restore',
    entityType: 'loan',
    entityId: pre._id,
    before: { status: pre.status, deletedAt: pre.deletedAt.toISOString() },
    after: { status: loan.status, deletedAt: null },
    ...(requestId !== undefined ? { requestId } : {}),
  });
  emitAdminEvent('loan.restored', {
    id: pre._id.toHexString(),
    customerId: pre.customerId.toHexString(),
    status: loan.status,
  });
  return toPublicLoan(loan);
}

/**
 * Delete a single repayment, reversing just its money (admin/manager, client
 * decision 23 Oct 2026). Any repayment, not only the newest: the schedule is
 * filled oldest instalment first, so what it shows depends only on the total
 * repaid, and every repayment's running balance is derived afresh on read — so
 * removing one from the middle leaves the rest consistent.
 *
 * The amount comes off the loan's total; a loan that this repayment had
 * settled reopens as active (the escalation worker decides arrears on its own,
 * from the due date). Money paid from the customer's own susu, savings or loan
 * savings goes back there as a deposit dated today; cash and Paystack leave the
 * books for the office to hand back. All in one transaction (rule 2).
 */
export async function trashRepayment(
  actor: AccessTokenPayload,
  loanId: Types.ObjectId,
  repaymentId: Types.ObjectId,
  reason?: string,
  requestId?: string,
): Promise<{ loan: PublicLoan }> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  const repayment = await RepaymentModel.findOne({ _id: repaymentId, loanId, ...NOT_TRASHED });
  if (!repayment) throw new AppError('NOT_FOUND', 'Repayment not found', 404);
  if (loan.status !== 'active' && loan.status !== 'arrears' && loan.status !== 'repaid') {
    throw new AppError('CANNOT_TRASH', `Loan is ${loan.status} — nothing has been repaid`, 422);
  }
  // A repayment with an open correction request must be decided first: removing
  // it would leave the request pointing at nothing.
  const openRequest = await TxnCorrectionModel.exists({ txnId: repaymentId, status: 'pending' });
  if (openRequest) {
    throw new AppError(
      'CANNOT_TRASH',
      'A correction request is waiting on this repayment — decide it first',
      422,
    );
  }
  // Paid out of the collateral: it goes back into the collateral, which must
  // still be held to take it.
  const fromCollateral = repayment.source === 'collateral';
  if (fromCollateral && loan.collateralReturnedAt) {
    throw new AppError(
      'CANNOT_TRASH',
      'This was paid from the collateral, and the rest of the collateral has already been ' +
        'handed back — there is nothing for it to go back into',
      422,
    );
  }

  // Where the money goes back, worked out (and refused) before the transaction.
  const refunds = await refundsFor(loanId, [repayment]);
  const susuSplits = new Map<string, PlanSplit[]>();
  for (const [accountId, amount] of refunds.susu) {
    try {
      const { split } = await roundsSplit(new Types.ObjectId(accountId), amount);
      susuSplits.set(accountId, split);
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      throw new AppError(
        'CANNOT_TRASH',
        `${formatGhs(amount)} was repaid from susu and cannot go back: ${err.message}`,
        422,
        { susuAccountId: accountId, amount },
      );
    }
  }

  const totalRepaid = loan.totalRepaid - repayment.amount;
  const wasRepaid = loan.status === 'repaid';
  const now = new Date();
  const deleted = {
    deletedAt: now,
    deletedById: new Types.ObjectId(actor.sub),
    ...(reason !== undefined ? { deleteReason: reason } : {}),
  };
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const upd = await LoanModel.updateOne(
        { _id: loanId, status: loan.status, totalRepaid: loan.totalRepaid, ...NOT_TRASHED },
        {
          $inc: {
            totalRepaid: -repayment.amount,
            ...(fromCollateral ? { collateralUsed: -repayment.amount } : {}),
          },
          // A loan this repayment had settled is open again; otherwise the
          // escalation worker is left to judge arrears from the due date.
          ...(wasRepaid
            ? { $set: { status: 'active' }, $unset: { closedAt: '', repaidOnTime: '' } }
            : {}),
        },
        { session },
      );
      if (upd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Loan was updated concurrently — retry', 409);
      }
      const repUpd = await RepaymentModel.updateOne(
        { _id: repaymentId, ...NOT_TRASHED },
        { $set: deleted },
        { session },
      );
      if (repUpd.modifiedCount !== 1) {
        throw new AppError('CONFLICT', 'Repayment changed concurrently — retry', 409);
      }

      // The schedule as the reduced total fills it, oldest instalment first —
      // the same arithmetic the original allocation did.
      const schedule = await LoanScheduleModel.find({ loanId })
        .sort({ installmentNumber: 1 })
        .session(session);
      const filled = allocateRepayment(
        schedule.map((line) => ({ amountDue: line.amountDue, amountPaid: 0 })),
        totalRepaid,
      );
      for (const [i, line] of schedule.entries()) {
        const paid = filled[i] ?? 0;
        const status =
          paid >= line.amountDue
            ? 'paid'
            : paid > 0
              ? 'partial'
              : line.status === 'overdue'
                ? 'overdue'
                : 'pending';
        if (paid === line.amountPaid && status === line.status) continue;
        await LoanScheduleModel.updateOne(
          { _id: line._id },
          { $set: { amountPaid: paid, status } },
          { session },
        );
      }

      for (const [accountId, amount] of refunds.susu) {
        await depositWithin(
          session,
          actor,
          new Types.ObjectId(accountId),
          amount,
          susuSplits.get(accountId),
          {
            channel: 'transfer',
            idempotencyKey: `repayment-trash:${repaymentId.toHexString()}:${accountId}`,
            ...(requestId !== undefined ? { requestId } : {}),
          },
        );
      }
      for (const [accountId, amount] of refunds.savings) {
        await refundToSavingsInTxn(
          session,
          actor,
          new Types.ObjectId(accountId),
          amount,
          loanId,
          requestId,
        );
      }
      await audit(
        {
          actorId: actor.sub,
          action: 'loan.repayment.trash',
          entityType: 'repayment',
          entityId: repaymentId,
          amountBefore: loan.totalRepaid,
          amountAfter: totalRepaid,
          before: { amount: repayment.amount, source: repayment.source },
          after: {
            deletedAt: now.toISOString(),
            ...(reason !== undefined ? { reason } : {}),
            ...(refunds.susu.size > 0 ? { refundedToSusu: Object.fromEntries(refunds.susu) } : {}),
            ...(refunds.savings.size > 0
              ? { refundedToSavings: Object.fromEntries(refunds.savings) }
              : {}),
          },
          ...(requestId !== undefined ? { requestId } : {}),
        },
        session,
      );
    });
  } finally {
    await session.endSession();
  }

  const after = await LoanModel.findById(loanId);
  if (!after) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  emitAdminEvent('loan.repayment.trashed', {
    id: loanId.toHexString(),
    customerId: loan.customerId.toHexString(),
    repaymentId: repaymentId.toHexString(),
    amount: repayment.amount,
    remaining: after.totalDue - after.totalRepaid,
  });
  return { loan: toPublicLoan(after) };
}

export async function listLoanTrash(
  query: LoanTrashQuery,
): Promise<{ items: TrashedLoan[]; page: number; limit: number; total: number }> {
  const filter = { deletedAt: { $ne: null } };
  const [loans, total] = await Promise.all([
    LoanModel.find(filter)
      .sort({ deletedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    LoanModel.countDocuments(filter),
  ]);
  const unique = [...new Set(loans.map((l) => l.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: unique } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  return {
    items: loans.map((l) => ({
      ...toTrashedLoan(l),
      customerName: names.get(l.customerId.toHexString()) ?? '',
    })),
    page: query.page,
    limit: query.limit,
    total,
  };
}

/** A deleted loan repayment with the loan and customer it belonged to, for the
 *  whole-branch trash list. Not restorable — shown for the record. */
export interface TrashedRepaymentRow {
  id: string;
  loanId: string;
  loanAccountNumber: string;
  customerId: string;
  customerName: string;
  amount: number;
  source: string;
  deletedAt: Date;
  deleteReason?: string;
}

/** Every deleted loan repayment across every loan, newest first. These are not
 *  restorable (their money was reversed); the branch-wide trash shows them so a
 *  deletion is never invisible. */
export async function listRepaymentTrashAll(
  query: LoanTrashQuery,
): Promise<{ items: TrashedRepaymentRow[]; page: number; limit: number; total: number }> {
  const filter = { deletedAt: { $ne: null } };
  const [reps, total] = await Promise.all([
    RepaymentModel.find(filter)
      .sort({ deletedAt: -1 })
      .skip((query.page - 1) * query.limit)
      .limit(query.limit),
    RepaymentModel.countDocuments(filter),
  ]);
  const loanIds = [...new Set(reps.map((r) => r.loanId.toHexString()))];
  const loans = await LoanModel.find(
    { _id: { $in: loanIds } },
    { accountNumber: 1, customerId: 1 },
  );
  const loanById = new Map(loans.map((l) => [l._id.toHexString(), l]));
  const custIds = [...new Set(loans.map((l) => l.customerId.toHexString()))];
  const customers = await CustomerModel.find({ _id: { $in: custIds } }, { fullName: 1 });
  const names = new Map(customers.map((c) => [c._id.toHexString(), c.fullName]));
  return {
    items: reps.map((r) => {
      const loan = loanById.get(r.loanId.toHexString());
      const customerId = loan?.customerId.toHexString() ?? '';
      return {
        id: r._id.toHexString(),
        loanId: r.loanId.toHexString(),
        loanAccountNumber: loan?.accountNumber ?? '',
        customerId,
        customerName: names.get(customerId) ?? '',
        amount: r.amount,
        source: r.source,
        deletedAt: requireDeletedAt(r.deletedAt),
        ...(r.deleteReason !== undefined ? { deleteReason: r.deleteReason } : {}),
      };
    }),
    page: query.page,
    limit: query.limit,
    total,
  };
}

// ---------------------------------------------------------------- receipts

export interface ReceiptFile {
  buffer: Buffer;
  filename: string;
}

/** The customer, staff name and display reference every loan receipt needs. */
async function loanReceiptContext(
  loanId: Types.ObjectId,
): Promise<{ loan: Loan; customer: Customer | null; reference: string }> {
  const loan = await LoanModel.findOne({ _id: loanId, ...NOT_TRASHED });
  if (!loan) throw new AppError('NOT_FOUND', 'Loan not found', 404);
  const customer = await CustomerModel.findById(loan.customerId);
  // Loans written before the numbering scheme have no reference of their own.
  const reference = loan.accountNumber ?? loan._id.toHexString().slice(-8).toUpperCase();
  return { loan, customer, reference };
}

async function staffName(id: Types.ObjectId | null | undefined): Promise<string> {
  if (!id) return 'Yadah staff';
  const user = await UserModel.findById(id).select('name');
  return user?.name ?? 'Yadah staff';
}

/**
 * Proof the customer received the money.
 *
 * The figure is the PRINCIPAL handed over, not the total repayable — a
 * disbursement receipt records what left the drawer. What is owed back is
 * stated underneath so there is no ambiguity about the difference.
 */
export async function disbursementReceipt(loanId: Types.ObjectId): Promise<ReceiptFile> {
  const { loan, customer, reference } = await loanReceiptContext(loanId);
  if (!loan.disbursedAt) {
    throw new AppError('NOT_DISBURSED', 'This loan has not been disbursed yet', 422);
  }

  const lines: ReceiptLine[] = [
    { label: 'Loan tier', value: loan.tier === 'big' ? 'Big' : 'Small' },
    { label: 'Duration', value: `${String(loan.durationMonths)} months` },
    { label: 'Interest rate', value: `${String(loan.ratePercent)}% flat on principal` },
    { label: 'Interest', value: formatGhs(loan.interestAmount) },
    { label: 'Total repayable', value: formatGhs(loan.totalDue), emphasis: true },
    ...(loan.dueDate ? [{ label: 'Due by', value: accraDay(loan.dueDate) }] : []),
    // Paid and left on top of the loan, so stated apart from it.
    ...(loan.processingFee
      ? [{ label: 'Processing fee paid', value: formatGhs(loan.processingFee) }]
      : []),
    ...(loan.collateralAmount
      ? [{ label: 'Cash collateral held', value: formatGhs(loan.collateralAmount) }]
      : []),
    // On the receipt because it is on the paper: the guarantor's copy of who
    // stood behind this money is the whole point of taking one.
    ...(loan.guarantorSnapshot
      ? [
          { label: 'Guarantor', value: loan.guarantorSnapshot.fullName },
          { label: 'Guarantor phone', value: loan.guarantorSnapshot.phone },
          ...(loan.guarantorSnapshot.idNumber
            ? [{ label: 'Guarantor ID', value: loan.guarantorSnapshot.idNumber }]
            : []),
        ]
      : []),
  ];

  const buffer = await buildReceiptPdf({
    receiptNo: receiptNumber('LD', loan._id),
    kind: 'withdrawal',
    title: 'Loan Disbursement',
    customerName: customer?.fullName ?? 'Customer',
    ...(customer?.phone !== undefined ? { customerPhone: customer.phone } : {}),
    accountNumber: reference,
    amount: loan.principal,
    lines,
    recordedByName: await staffName(loan.approvedById),
    at: loan.disbursedAt,
    reference: loan._id.toHexString(),
  });
  return { buffer, filename: `loan-disbursement-${receiptNumber('LD', loan._id)}.pdf` };
}

/**
 * Proof the customer paid.
 *
 * Balances are rebuilt as at THIS repayment rather than read off the loan, so
 * a reprint of an old receipt shows the position at the time it was issued —
 * not today's. A receipt is a record of a moment, and reprinting one must not
 * silently rewrite it.
 */
export async function repaymentReceipt(
  loanId: Types.ObjectId,
  repaymentId: Types.ObjectId,
): Promise<ReceiptFile> {
  const { loan, customer, reference } = await loanReceiptContext(loanId);
  const repayment = await RepaymentModel.findOne({ _id: repaymentId, loanId, ...NOT_TRASHED });
  if (!repayment) throw new AppError('NOT_FOUND', 'Repayment not found', 404);

  const [{ paid } = { paid: 0 }] = await RepaymentModel.aggregate<{ paid: number }>([
    { $match: { loanId, deletedAt: null, createdAt: { $lte: repayment.createdAt } } },
    { $group: { _id: null, paid: { $sum: '$amount' } } },
  ]);

  const SOURCE_LABELS: Record<Repayment['source'], string> = {
    cash: 'Cash',
    susu: 'From susu balance',
    'susu-closure': 'Susu account closure',
    transfer: 'Internal transfer',
    'loan-savings': 'From loan savings',
    'susu-loan': 'From susu loan account (retired)',
    collateral: 'From the cash collateral',
  };

  const lines: ReceiptLine[] = [
    { label: 'Paid by', value: SOURCE_LABELS[repayment.source] },
    { label: 'Total repayable', value: formatGhs(loan.totalDue) },
    { label: 'Repaid to date', value: formatGhs(paid) },
    {
      label: 'Remaining after this',
      value: formatGhs(Math.max(0, loan.totalDue - paid)),
      emphasis: true,
    },
    { label: 'Payment method', value: repayment.channel },
  ];

  const buffer = await buildReceiptPdf({
    receiptNo: receiptNumber('LR', repayment._id),
    kind: 'deposit',
    title: 'Loan Repayment',
    customerName: customer?.fullName ?? 'Customer',
    ...(customer?.phone !== undefined ? { customerPhone: customer.phone } : {}),
    accountNumber: reference,
    amount: repayment.amount,
    lines,
    recordedByName: await staffName(repayment.recordedById),
    at: repayment.createdAt,
    reference: repayment._id.toHexString(),
  });
  return { buffer, filename: `loan-repayment-${receiptNumber('LR', repayment._id)}.pdf` };
}
