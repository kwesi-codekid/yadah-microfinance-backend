import { accraDay, accraMonthKey } from '../../lib/time.js';
import { NOT_TRASHED } from '../../models/shared.js';
import {
  CustomerModel,
  HpAgreementModel,
  LoanModel,
  SavingsAccountModel,
  SusuAccountModel,
  SusuPlanModel,
} from '../../models/index.js';
import { remainingOn } from '../hire-purchase/hp.service.js';
import { commissionEarned } from '../reports/reports.service.js';
import { interestEarned } from '../accounting/income.service.js';
import { transactionGroups, type TxnGroupSummary } from '../reports/transactions.service.js';
import { isWhollyRevenue, revenueInCash, type TxnType } from '../../domain/transactions.js';

/**
 * The admin dashboard summary. One REST endpoint, computed fresh on every call
 * — Socket.io money events tell the frontend WHEN to refetch, this endpoint is
 * WHAT the numbers are (sockets are never the source of truth).
 * All amounts are integer pesewas.
 *
 * `kpis` is a flattened read of the headline tiles: every value in it is
 * derived from `today` and `portfolio` below, and is repeated there only so
 * the frontend does not have to re-do the arithmetic per tile.
 */

interface CountAmount {
  count: number;
  amount: number;
}

/** The headline tiles, flattened. Every field is derived from the blocks below. */
export interface DashboardKpis {
  /** Customers with status 'active'. */
  totalCustomers: number;
  /** Open susu accounts + active savings + open loans + open HP agreements. */
  activeAccounts: number;
  /** Active susu plans across all open accounts. */
  activeSusuPlans: number;
  /** Today's cash in, pesewas. Internal transfers excluded. */
  amountCollectedToday: number;
  /**
   * Change against yesterday's cash in, as a percentage. Null when yesterday
   * took nothing — there is no percentage change from zero, and rendering one
   * as +100% or ∞ would be a lie.
   */
  amountCollectedChangePercent: number | null;
  /** Loans in arrears + HP agreements in arrears. */
  inArrears: number;
}

export interface DashboardMetrics {
  kpis: DashboardKpis;
  /** Cash movement for the current Accra day. Internal transfers excluded. */
  today: {
    day: string;
    cashIn: CountAmount;
    cashOut: CountAmount;
    internalMoves: CountAmount;
    in: {
      susuDeposits: CountAmount;
      savingsDeposits: CountAmount;
      loanRepayments: CountAmount;
      /** Cash collateral taken as loans went out. Processing fees are revenue, not here. */
      loanCharges: CountAmount;
      hpPayments: CountAmount;
      /** Outright counter sales. */
      counterSales: CountAmount;
    };
    out: {
      susuPayouts: CountAmount;
      savingsWithdrawals: CountAmount;
      loanDisbursements: CountAmount;
      /** Cash collateral handed back. */
      collateralReturned: CountAmount;
    };
  };
  /** Yesterday's cash in, for the day-on-day comparison on the collected tile. */
  yesterday: {
    day: string;
    cashIn: CountAmount;
  };
  /** Revenue for the current Accra month (1st → today). */
  monthToDate: {
    from: string;
    to: string;
    susuCommission: CountAmount;
    savingsFees: CountAmount;
    /** Margin on outright counter sales, voided ones excluded. */
    outrightSalesProfit: CountAmount;
    /** Processing fees on loans that went out this month. */
    loanProcessingFees: CountAmount;
    /**
     * Interest repaid this month on loans and HP agreements, recognised as
     * repaid. Revenue, so it is left out of cash in (client decision, 4 Dec 2026).
     */
    interest: number;
    totalRevenue: number;
  };
  /** Live position — computed from account state, not from the feed. */
  portfolio: {
    customersActive: number;
    susu: {
      activeAccounts: number;
      activePlans: number;
      /** Sum of balances on open accounts. */
      valueHeld: number;
    };
    savings: {
      activeAccounts: number;
      totalBalance: number;
      byType: { standard: CountAmount; student: CountAmount; fixed: CountAmount };
    };
    loans: {
      active: number;
      arrears: number;
      /** Sum of totalDue − totalRepaid over open loans. */
      outstanding: number;
    };
    hirePurchase: {
      active: number;
      inArrears: number;
      /** Sum of remaining balances (flat-interest remainingOn). */
      outstanding: number;
    };
  };
  generatedAt: Date;
}

const zero = (): CountAmount => ({ count: 0, amount: 0 });

/** Which `today` bucket each transaction type belongs to (internal rows excluded). */
const IN_BUCKET: Partial<Record<TxnType, keyof DashboardMetrics['today']['in']>> = {
  'susu-deposit': 'susuDeposits',
  'savings-deposit': 'savingsDeposits',
  'loan-repayment': 'loanRepayments',
  // The processing fee is revenue, not cash in (client decision, 4 Dec 2026):
  // it shows in monthToDate.loanProcessingFees, never here.
  'loan-collateral': 'loanCharges',
  'hp-sale': 'counterSales',
  'hp-deposit': 'hpPayments',
  'hp-installment': 'hpPayments',
  'hp-redemption': 'hpPayments',
};
const OUT_BUCKET: Partial<Record<TxnType, keyof DashboardMetrics['today']['out']>> = {
  'susu-payout': 'susuPayouts',
  'susu-withdrawal': 'susuPayouts',
  'savings-withdrawal': 'savingsWithdrawals',
  'savings-closure': 'savingsWithdrawals',
  'loan-disbursement': 'loanDisbursements',
  'loan-collateral-return': 'collateralReturned',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Cash in with the revenue taken out (client decision, 4 Dec 2026): what
 * customers paid in that is theirs or repays what they owe. A loan processing
 * fee is revenue in full, so its row adds nothing to the count either.
 */
function cashInLessRevenue(summary: TxnGroupSummary): CountAmount {
  const wholeRevenueRows = summary.groups
    .filter((g) => g.direction === 'in' && isWhollyRevenue(g.type))
    .reduce((sum, g) => sum + g.count, 0);
  return {
    count: summary.totals.in.count - wholeRevenueRows,
    amount: summary.totals.in.amount - summary.totals.revenueIn,
  };
}

/**
 * Day-on-day change as a percentage, rounded to one decimal. Null when the
 * previous day took nothing: a change from zero has no percentage.
 */
function changePercent(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

export async function dashboardMetrics(): Promise<DashboardMetrics> {
  const day = accraDay();
  const priorDay = accraDay(new Date(Date.now() - DAY_MS));
  const monthStart = `${accraMonthKey()}-01`;

  const [
    todayGroups,
    priorGroups,
    revenue,
    customersActive,
    susuOpen,
    susuPlans,
    savingsGroups,
    loanGroups,
    openHp,
    interest,
  ] = await Promise.all([
    transactionGroups(day, day),
    transactionGroups(priorDay, priorDay),
    commissionEarned(monthStart, day),
    CustomerModel.countDocuments({ status: 'active', ...NOT_TRASHED }),
    SusuAccountModel.aggregate<{ count: number; balance: number }>([
      { $match: { status: 'active', ...NOT_TRASHED } },
      { $group: { _id: null, count: { $sum: 1 }, balance: { $sum: '$balance' } } },
    ]),
    // Plans running on open books only: a closed or deleted account's plans
    // are not running, whatever their own status says.
    SusuAccountModel.distinct('_id', { status: 'active', ...NOT_TRASHED }).then((ids) =>
      SusuPlanModel.countDocuments({ status: 'active', accountId: { $in: ids } }),
    ),
    SavingsAccountModel.aggregate<{ _id: string; count: number; balance: number }>([
      { $match: { status: 'active', ...NOT_TRASHED } },
      { $group: { _id: '$accountType', count: { $sum: 1 }, balance: { $sum: '$balance' } } },
    ]),
    LoanModel.aggregate<{ _id: string; count: number; outstanding: number }>([
      { $match: { status: { $in: ['active', 'arrears'] }, ...NOT_TRASHED } },
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
          outstanding: { $sum: { $subtract: ['$totalDue', '$totalRepaid'] } },
        },
      },
    ]),
    HpAgreementModel.find({ status: { $in: ['active', 'in-arrears'] }, ...NOT_TRASHED }),
    interestEarned(monthStart, day),
  ]);

  // ---- today's cash movement, bucketed by source
  const today: DashboardMetrics['today'] = {
    day,
    cashIn: cashInLessRevenue(todayGroups),
    cashOut: { ...todayGroups.totals.out },
    internalMoves: { ...todayGroups.totals.internal },
    in: {
      susuDeposits: zero(),
      savingsDeposits: zero(),
      loanRepayments: zero(),
      loanCharges: zero(),
      hpPayments: zero(),
      counterSales: zero(),
    },
    out: {
      susuPayouts: zero(),
      savingsWithdrawals: zero(),
      loanDisbursements: zero(),
      collateralReturned: zero(),
    },
  };
  for (const g of todayGroups.groups) {
    if (g.direction === 'in') {
      const bucket = IN_BUCKET[g.type];
      if (bucket) {
        today.in[bucket].count += g.count;
        // A susu deposit's commission, a repayment's interest and a counter
        // sale's profit are revenue, not cash in.
        today.in[bucket].amount += g.amount - revenueInCash(g.type, g.direction, g);
      }
    } else if (g.direction === 'out') {
      const bucket = OUT_BUCKET[g.type];
      if (bucket) {
        today.out[bucket].count += g.count;
        today.out[bucket].amount += g.amount;
      }
    }
  }

  // ---- portfolio position

  const savingsByType = new Map(savingsGroups.map((g) => [g._id, g]));
  const standard = savingsByType.get('standard');
  const student = savingsByType.get('student');
  const fixed = savingsByType.get('fixed');

  const loanByStatus = new Map(loanGroups.map((g) => [g._id, g]));

  const portfolio: DashboardMetrics['portfolio'] = {
    customersActive,
    susu: {
      activeAccounts: susuOpen[0]?.count ?? 0,
      activePlans: susuPlans,
      valueHeld: susuOpen[0]?.balance ?? 0,
    },
    savings: {
      // Every open savings account, whatever its type — a retired loan savings
      // account still open is still money held, and the balance sheet counts it.
      activeAccounts: savingsGroups.reduce((sum, g) => sum + g.count, 0),
      totalBalance: savingsGroups.reduce((sum, g) => sum + g.balance, 0),
      byType: {
        standard: { count: standard?.count ?? 0, amount: standard?.balance ?? 0 },
        student: { count: student?.count ?? 0, amount: student?.balance ?? 0 },
        fixed: { count: fixed?.count ?? 0, amount: fixed?.balance ?? 0 },
      },
    },
    loans: {
      active: loanByStatus.get('active')?.count ?? 0,
      arrears: loanByStatus.get('arrears')?.count ?? 0,
      outstanding:
        (loanByStatus.get('active')?.outstanding ?? 0) +
        (loanByStatus.get('arrears')?.outstanding ?? 0),
    },
    hirePurchase: {
      active: openHp.filter((a) => a.status === 'active').length,
      inArrears: openHp.filter((a) => a.status === 'in-arrears').length,
      outstanding: openHp.reduce((sum, a) => sum + remainingOn(a), 0),
    },
  };

  const yesterday = { day: priorDay, cashIn: cashInLessRevenue(priorGroups) };

  return {
    kpis: {
      totalCustomers: customersActive,
      // Every open account the customer can transact on, across all products.
      activeAccounts:
        portfolio.susu.activeAccounts +
        portfolio.savings.activeAccounts +
        portfolio.loans.active +
        portfolio.loans.arrears +
        portfolio.hirePurchase.active +
        portfolio.hirePurchase.inArrears,
      activeSusuPlans: portfolio.susu.activePlans,
      amountCollectedToday: today.cashIn.amount,
      amountCollectedChangePercent: changePercent(today.cashIn.amount, yesterday.cashIn.amount),
      inArrears: portfolio.loans.arrears + portfolio.hirePurchase.inArrears,
    },
    today,
    yesterday,
    monthToDate: {
      from: revenue.from,
      to: revenue.to,
      susuCommission: revenue.susuCommission,
      savingsFees: revenue.savingsFees,
      outrightSalesProfit: revenue.outrightSalesProfit,
      loanProcessingFees: revenue.loanProcessingFees,
      interest: interest.total,
      totalRevenue: revenue.totalRevenue + interest.total,
    },
    portfolio,
    generatedAt: new Date(),
  };
}
