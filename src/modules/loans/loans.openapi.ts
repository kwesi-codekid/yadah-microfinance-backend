import { z } from 'zod';
import type { ZodOpenApiPathsObject } from 'zod-openapi';
import { errorResponse, jsonBody, jsonResponse } from '../../openapi/shared.js';
import { REPAYMENT_SOURCES } from '../../models/repayment.model.js';
import {
  correctionPathsFor,
  proposeCorrectionPathFor,
} from '../corrections/corrections.openapi.js';
import {
  applyBody,
  collateralRepayBody,
  editLoanBody,
  paperLoanBody,
  listLoansQuery,
  loanTrashQuery,
  putConfigBody,
  rejectBody,
  repayBody,
  returnCollateralBody,
  susuRepayBody,
  trashBody,
} from './loans.schemas.js';

const publicLoan = z
  .object({
    id: z.string(),
    customerId: z.string(),
    customerName: z.string().optional().describe('On list responses'),
    tier: z.enum(['small', 'big']),
    principal: z.number().int().describe('Pesewas, immutable'),
    durationMonths: z.number().int(),
    ratePercent: z
      .number()
      .int()
      .describe('Current rate — raised by the office when the loan is due (rateIncreaseDue)'),
    interestAmount: z.number().int(),
    totalDue: z.number().int().describe('principal + interest at the CURRENT rate'),
    totalRepaid: z.number().int(),
    remaining: z.number().int(),
    status: z.enum(['pending', 'active', 'repaid', 'rejected', 'arrears']),
    frozen: z.boolean().describe('True once escalation is exhausted'),
    appliedAt: z.iso.datetime(),
    approvedAt: z.iso.datetime().optional(),
    disbursedAt: z.iso.datetime().optional(),
    dueDate: z.iso.datetime().optional(),
    escalatedAt: z.iso.datetime().optional(),
    closedAt: z.iso.datetime().optional(),
    repaidOnTime: z.boolean().optional().describe('Set at settlement; unlocks the big tier'),
    rejectionReason: z.string().optional(),
    signatureUrl: z
      .string()
      .optional()
      .describe("A picture of the customer's signature on the application"),
    guarantorId: z
      .string()
      .optional()
      .describe(
        'The customer standing behind the loan. Absent on loans written before guarantors.',
      ),
    guarantor: z
      .object({
        fullName: z.string(),
        phone: z.string(),
        idType: z.string().optional(),
        idNumber: z.string().optional(),
      })
      .optional()
      .describe('The guarantor as they were when the application was signed'),
    processingFee: z
      .number()
      .int()
      .optional()
      .describe('Pesewas. Paid on top of the loan the day it goes out; income, not in totalDue'),
    collateralAmount: z
      .number()
      .int()
      .optional()
      .describe('Pesewas. Cash left as security; held (a liability) until handed back'),
    collateralUsed: z
      .number()
      .int()
      .optional()
      .describe('Pesewas of the collateral put toward the loan (with collateralAmount)'),
    collateralHeld: z
      .number()
      .int()
      .optional()
      .describe('Pesewas the branch still holds: collateral less what was used; 0 once returned'),
    collateralReturnedAt: z.iso
      .datetime()
      .optional()
      .describe('When the cash collateral was handed back'),
    collateralReturnedAmount: z
      .number()
      .int()
      .optional()
      .describe('Pesewas handed back (with collateralReturnedAt)'),
    rateIncreaseDue: z
      .object({ toRatePercent: z.number().int(), totalDue: z.number().int() })
      .optional()
      .describe(
        'On the detail and list only: the loan has run past its rate window and the office ' +
          'should raise it (POST /loans/{id}/raise-rate) to this rate, owing this in total',
      ),
  })
  .meta({ id: 'Loan' });

const loanResult = z.object({ loan: publicLoan });
const repaymentResult = z.object({
  repayment: z.object({ id: z.string(), amount: z.number().int(), source: z.string() }),
  loan: publicLoan,
  replayed: z.boolean(),
  susuWithdrawal: z
    .object({ accountId: z.string(), amount: z.number().int(), balanceAfter: z.number().int() })
    .optional()
    .describe('Present when the repayment was taken from the customer’s susu balance'),
});
const security = [{ bearerAuth: [] }];
const idParam = z.object({ id: z.string().describe('Loan id') });
const repaymentIdParam = z.object({
  id: z.string().describe('Loan id'),
  repaymentId: z.string().describe('Repayment id'),
});
/** One repayment, as a correction answers with it. */
const repaymentTxn = z.object({
  id: z.string(),
  amount: z.number().int(),
  source: z.enum(REPAYMENT_SOURCES),
  channel: z.string(),
  recordedById: z.string(),
  createdAt: z.iso.datetime(),
});

/** Public shape + trash metadata, inlined (kept out of the shared Loan component). */
const trashedLoan = publicLoan.extend({
  deletedAt: z.iso.datetime(),
  deletedById: z.string().optional(),
  deleteReason: z.string().optional(),
});

export const loanPaths: ZodOpenApiPathsObject = {
  '/loans/config': {
    get: {
      tags: ['Loans'],
      summary: 'Current tiers, rates, durations',
      security,
      responses: { '200': jsonResponse('Active config', z.object({ config: z.unknown() })) },
    },
    put: {
      tags: ['Loans'],
      summary: 'Update loan parameters (office)',
      description: 'Applies to NEW applications/approvals only; running loans are untouched.',
      security,
      requestBody: jsonBody(putConfigBody),
      responses: { '200': jsonResponse('Updated config', z.object({ config: z.unknown() })) },
    },
  },
  '/loans/eligibility/{customerId}': {
    get: {
      tags: ['Loans'],
      summary: 'History summary for the human loan decision',
      description:
        'The API summarizes ~4 months of susu/savings history; a human admin decides. ' +
        'No auto-approval exists.',
      security,
      requestParams: { path: z.object({ customerId: z.string() }) },
      responses: {
        '200': jsonResponse(
          'Summary',
          z.object({
            customer: z.object({
              id: z.string(),
              fullName: z.string(),
              hasGhanaCard: z
                .boolean()
                .describe('Informational only — any ID type may back a loan'),
              hasId: z.boolean().describe('An ID type and number are recorded'),
              hasIdDocument: z
                .boolean()
                .describe('Both sides of the ID uploaded — required to apply and to approve'),
            }),
            firstActivityAt: z.iso.datetime().nullable(),
            monthsOfHistory: z.number().int(),
            susu: z.object({
              accounts: z.number(),
              activeAccounts: z.number(),
              balance: z.number().describe('What the susu account holds now'),
            }),
            savings: z.object({ accounts: z.number(), totalBalance: z.number() }),
            openLoan: publicLoan.nullable(),
            bigTierUnlocked: z.boolean(),
          }),
        ),
        '404': errorResponse('NOT_FOUND'),
      },
    },
  },
  '/loans/paper': {
    post: {
      tags: ['Loans'],
      summary: 'Record a loan made on paper before the system existed',
      description:
        'Only while ALLOW_BACKDATED_ENTRY is on, and never by a collector (BACKDATING_DISABLED, ' +
        'FORBIDDEN). Written as history: dated on disbursedOn, at the rate the paper says is ' +
        'owed now, with each repayment on the day it was paid. No limit on how far back. ' +
        'Created active, or repaid when the payments cover the total. Still refused when it ' +
        'would be a second open loan (LOAN_EXISTS) or sit beside open hire purchase (HP_EXISTS). ' +
        'The ID scans, signature and saving history are not required. Marked origin=paper.',
      security,
      requestBody: jsonBody(paperLoanBody),
      responses: {
        '201': jsonResponse('Paper loan recorded', loanResult),
        '409': errorResponse(
          'LOAN_EXISTS, HP_EXISTS, or PAPER_DUPLICATE (paperRef already entered)',
        ),
        '422': errorResponse(
          'BACKDATING_DISABLED, DATE_IN_FUTURE, PAPER_DATES, PAPER_RATE, or EXCEEDS_BALANCE',
        ),
      },
    },
  },
  '/loans/paper/import/template': {
    get: {
      tags: ['Loans'],
      summary: 'Blank sheet for importing paper loans — one row per payment',
      security,
      responses: { '200': { description: 'The template (xlsx or csv)' } },
    },
  },
  '/loans/paper/import/preview': {
    post: {
      tags: ['Loans'],
      summary: 'Check a paper-loan sheet (multipart field "file"). Writes nothing.',
      security,
      responses: { '200': { description: 'Rows, the loans they make up, and what blocks each' } },
    },
  },
  '/loans/paper/import': {
    post: {
      tags: ['Loans'],
      summary: 'Record the loans a paper-loan sheet describes, loan by loan',
      security,
      responses: { '201': { description: 'What was recorded, and what failed and why' } },
    },
  },
  '/loans/applications': {
    post: {
      tags: ['Loans'],
      summary: 'Apply for a loan (office records the application)',
      description:
        'Tiers: small 1,000–20,000, big to 50,000 GHS. Requires a Ghana Card and both ' +
        'sides of the ID document on the profile (ID_DOCUMENT_REQUIRED; checked again at ' +
        'approval). One open loan per customer — a second application is always ' +
        'refused. Big tier requires a previous small loan repaid on time. ' +
        'A GUARANTOR is required, given one of two ways. `guarantorId`: a registered ' +
        'customer who is active, is not the borrower, and is identified as fully as ' +
        'the borrower — an ID recorded and both sides of it photographed. Or ' +
        '`guarantor`: anybody at all, by full name and phone (ID number optional), ' +
        'taken as written. Exactly one of the two. The guarantor is snapshotted onto ' +
        'the loan, so the undertaking keeps the name, phone and ID it was signed against.',
      security,
      requestBody: jsonBody(applyBody),
      responses: {
        '201': jsonResponse('Application recorded (pending)', loanResult),
        '409': errorResponse('LOAN_EXISTS — customer already has an open loan'),
        '404': errorResponse('NOT_FOUND, or GUARANTOR_NOT_FOUND'),
        '422': errorResponse(
          'ID_REQUIRED, ID_DOCUMENT_REQUIRED, PRINCIPAL_OUT_OF_RANGE, BIG_TIER_LOCKED, ' +
            'CUSTOMER_INACTIVE, GUARANTOR_IS_BORROWER, GUARANTOR_INACTIVE, or ' +
            'GUARANTOR_ID_INCOMPLETE (details.missing names which halves of the ID are ' +
            'absent)',
        ),
      },
    },
  },
  '/loans': {
    get: {
      tags: ['Loans'],
      summary: 'List loans',
      description:
        'Pass format=csv or format=xlsx to download the filtered list as a ' +
        'spreadsheet (pagination is ignored; capped at 10,000 rows). `totals` covers the ' +
        'whole filter rather than the page, and counts only disbursed loans ' +
        '(active, arrears, repaid) — pending and rejected applications moved no cash. ' +
        '`rateDue=true` lists only loans the office should raise the rate on today; ' +
        '`collateralHeld=true` only loans whose cash collateral is still held.',
      security,
      requestParams: { query: listLoansQuery },
      responses: {
        '200': jsonResponse(
          'Paginated loans',
          z.object({
            items: z.array(publicLoan),
            page: z.number(),
            limit: z.number(),
            total: z.number(),
            totals: z.object({
              disbursed: z.number().int().describe('Principal disbursed, pesewas'),
              disbursedCount: z.number().int(),
              repaid: z.number().int().describe('Collected against those loans, pesewas'),
              outstanding: z.number().int().describe('Owed on active + arrears loans, pesewas'),
              outstandingCount: z.number().int(),
              outstandingInterest: z
                .number()
                .int()
                .describe('The interest inside `outstanding`, not yet earned, pesewas'),
              arrears: z.number().int().describe('Owed on arrears loans alone, pesewas'),
              arrearsCount: z.number().int(),
              collateralHeld: z
                .number()
                .int()
                .describe('Cash collateral still held on these loans, pesewas'),
              collateralHeldCount: z.number().int(),
              rateIncreaseDueCount: z
                .number()
                .int()
                .describe('Open loans the office should raise the rate on today'),
            }),
          }),
        ),
      },
    },
  },
  '/loans/trash': {
    get: {
      tags: ['Loans'],
      summary: 'List trashed loan applications',
      description: 'Soft-deleted applications, newest first. Restore via POST /loans/{id}/restore.',
      security,
      requestParams: { query: loanTrashQuery },
      responses: {
        '200': jsonResponse(
          'Paginated trash',
          z.object({
            items: z.array(trashedLoan),
            page: z.number(),
            limit: z.number(),
            total: z.number(),
          }),
        ),
      },
    },
  },
  '/loans/{id}': {
    patch: {
      tags: ['Loans'],
      summary: 'Change any term of a loan (office)',
      description:
        'Only the fields sent change. On a disbursed loan the totals, schedule, processing fee ' +
        'and status are worked out afresh in one transaction; repayments stay and are laid over ' +
        'the new schedule, oldest instalment first. Refused below what has been repaid ' +
        '(BELOW_REPAID), on a rejected application (LOAN_NOT_EDITABLE), for a customer change ' +
        'once anything has been repaid (LOAN_HAS_REPAYMENTS), and for a collateral change once ' +
        'it has been handed back (COLLATERAL_RETURNED).',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(editLoanBody),
      responses: {
        '200': jsonResponse('Changed', z.object({ loan: publicLoan })),
        '403': errorResponse('FORBIDDEN'),
        '404': errorResponse('NOT_FOUND'),
        '409': errorResponse('CONFLICT, LOAN_EXISTS, HP_EXISTS or PAPER_DUPLICATE'),
        '422': errorResponse('The new terms are refused; the code and message say why'),
      },
    },
    get: {
      tags: ['Loans'],
      summary: 'Loan detail with schedule and repayment history',
      security,
      requestParams: { path: idParam },
      responses: {
        '200': jsonResponse(
          'Detail',
          z.object({
            loan: publicLoan,
            schedule: z.array(
              z.object({
                installmentNumber: z.number().int(),
                dueDate: z.iso.datetime(),
                amountDue: z.number().int(),
                amountPaid: z.number().int(),
                status: z.string(),
              }),
            ),
            repayments: z.array(
              z.object({
                id: z.string(),
                amount: z.number().int(),
                source: z.string(),
                susuAccountId: z.string().optional(),
                recordedById: z.string(),
                createdAt: z.iso.datetime(),
              }),
            ),
            trashedRepayments: z.array(
              z.object({
                id: z.string(),
                amount: z.number().int(),
                source: z.string(),
                recordedById: z.string(),
                createdAt: z.iso.datetime(),
                deletedAt: z.iso.datetime(),
                deletedById: z.string().optional(),
                deleteReason: z.string().optional(),
              }),
            ),
          }),
        ),
        '404': errorResponse('NOT_FOUND'),
      },
    },
    delete: {
      tags: ['Loans'],
      summary: 'Move a loan to the trash (soft delete, office)',
      description:
        'Any loan. One that went out is deleted as if it never happened: its ' +
        'disbursement, processing fee, collateral and repayments leave the books. ' +
        'Repayments from savings or loan savings go back to that account, and ' +
        'repayments from susu go back as a deposit in whole rounds, each dated ' +
        'today. Cash and Paystack repayments are the office’s to hand back. A ' +
        'deleted disbursed loan cannot be restored. Optional reason is recorded.',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(trashBody),
      responses: {
        '200': jsonResponse('Trashed', z.object({ loan: trashedLoan })),
        '404': errorResponse('NOT_FOUND'),
        '409': errorResponse('CONFLICT — the loan moved meanwhile; retry'),
        '422': errorResponse(
          'CANNOT_TRASH — a repayment cannot go back to the account it came from ' +
            '(closed, or less than one susu round)',
        ),
      },
    },
  },
  '/loans/{id}/restore': {
    post: {
      tags: ['Loans'],
      summary: 'Restore a loan application from the trash',
      description:
        'A pending application re-checks the one-open-loan rule and the ID document rule ' +
        'before restoring; rejected applications restore unconditionally.',
      security,
      requestParams: { path: idParam },
      responses: {
        '200': jsonResponse('Restored', loanResult),
        '404': errorResponse('NOT_FOUND'),
        '409': errorResponse('NOT_TRASHED, or LOAN_EXISTS — customer already has an open loan'),
        '422': errorResponse('ID_DOCUMENT_REQUIRED'),
      },
    },
  },
  '/loans/{id}/approve': {
    post: {
      tags: ['Loans'],
      summary: 'Approve a pending loan (the human decision)',
      description:
        'Activates the loan, locks rate/interest from current config, generates the ' +
        'monthly schedule (remainder folds into the last instalment), sends the ' +
        'approval SMS.',
      security,
      requestParams: { path: idParam },
      responses: {
        '200': jsonResponse('Approved and active', loanResult),
        '409': errorResponse('NOT_PENDING'),
        '422': errorResponse('ID_DOCUMENT_REQUIRED — both sides of the ID must be on the profile'),
      },
    },
  },
  '/loans/{id}/reject': {
    post: {
      tags: ['Loans'],
      summary: 'Reject a pending loan',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(rejectBody),
      responses: {
        '200': jsonResponse('Rejected', loanResult),
        '409': errorResponse('NOT_PENDING'),
      },
    },
  },
  '/loans/{id}/repayments': {
    post: {
      tags: ['Loans'],
      summary: 'Record a cash repayment',
      description:
        'Allocated to instalments oldest-first. Overpayment is refused with the ' +
        'exact remaining balance. Settling exactly flips the loan to repaid and ' +
        'stamps repaidOnTime. Idempotency key required. `paidOn` dates it on the day the ' +
        'customer paid (office only; empty = now); repaidOnTime is judged by that day.',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(repayBody),
      responses: {
        '201': jsonResponse('Recorded', repaymentResult),
        '200': jsonResponse('Replay of an earlier request', repaymentResult),
        '403': errorResponse('FORBIDDEN — paidOn given by a teller or collector'),
        '422': errorResponse(
          'EXCEEDS_BALANCE (details.remaining), LOAN_NOT_OPEN, DATE_IN_FUTURE, DATE_TOO_OLD ' +
            'or DATE_BEFORE_LOAN',
        ),
      },
    },
  },
  '/loans/{id}/repayments/susu': {
    post: {
      tags: ['Loans'],
      summary: 'Repay from the customer’s susu balance (atomic across modules)',
      description:
        'One transaction: the amount leaves the susu account as a withdrawal — no ' +
        'commission, cycles untouched, and never below the account’s lock — and is ' +
        'applied to the loan. At most the loan’s remaining balance and at most the ' +
        'account’s availableToWithdraw.',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(susuRepayBody),
      responses: {
        '201': jsonResponse('Applied', repaymentResult),
        '200': jsonResponse('Replay of an earlier request', repaymentResult),
        '409': errorResponse('ALREADY_CLOSED'),
        '422': errorResponse(
          'EXCEEDS_BALANCE (details.remaining), EXCEEDS_AVAILABLE (details.available, ' +
            'details.locked), CUSTOMER_MISMATCH, or LOAN_NOT_OPEN',
        ),
      },
    },
  },
  '/loans/{id}/repayments/collateral': {
    post: {
      tags: ['Loans'],
      summary: 'Repay from the loan’s own cash collateral (office)',
      description:
        'Any amount up to what is still held of the collateral and up to what the loan still ' +
        'owes. No cash moves: the feed shows an internal loan-repayment (source `collateral`), ' +
        'and the balance sheet holds that much less collateral. Whatever is not used stays ' +
        'held and is handed back once the loan is repaid. Deleting such a repayment puts it ' +
        'back into the collateral (refused once the rest has been handed back).',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(collateralRepayBody),
      responses: {
        '201': jsonResponse('Applied', repaymentResult),
        '200': jsonResponse('Replay of an earlier request', repaymentResult),
        '403': errorResponse('FORBIDDEN'),
        '409': errorResponse('COLLATERAL_RETURNED or CONFLICT'),
        '422': errorResponse(
          'NO_COLLATERAL, COLLATERAL_SHORT (details.held), EXCEEDS_BALANCE (details.remaining) ' +
            'or LOAN_NOT_OPEN',
        ),
      },
    },
  },
  '/loans/{id}/raise-rate': {
    post: {
      tags: ['Loans'],
      summary: 'Raise the rate on a loan that is due for it (office)',
      description:
        'Rates are no longer raised automatically (client decision, 22 Nov 2026): a loan past ' +
        'its rate window shows `rateIncreaseDue`, and this applies it — the rate the ladder ' +
        'would have reached by now, on the ORIGINAL principal. The schedule is left as it ' +
        'was. Arrears stay automatic: an open loan past 12 months from its start is frozen ' +
        'whatever its rate.',
      security,
      requestParams: { path: idParam },
      responses: {
        '200': jsonResponse('Raised', loanResult),
        '403': errorResponse('FORBIDDEN'),
        '409': errorResponse('CONFLICT'),
        '422': errorResponse('NO_RATE_INCREASE_DUE'),
      },
    },
  },
  '/loans/{id}/collateral/return': {
    post: {
      tags: ['Loans'],
      summary: 'Hand the cash collateral back (office)',
      description:
        'Only once the loan is repaid, and only once; hands back what is left after any of it ' +
        'went to the loan (NO_COLLATERAL when none is). `returnedOn` dates it (default today) — ' +
        'not in the future, not before the loan went out. The cash book shows a ' +
        '`loan-collateral-return` row on that day and the balance sheet stops holding it.',
      security,
      requestParams: { path: idParam },
      requestBody: jsonBody(returnCollateralBody),
      responses: {
        '200': jsonResponse('Returned', loanResult),
        '409': errorResponse('COLLATERAL_RETURNED'),
        '422': errorResponse('NO_COLLATERAL, LOAN_NOT_REPAID, DATE_BEFORE_LOAN, DATE_IN_FUTURE'),
      },
    },
  },
  '/loans/{id}/disbursement/receipt': {
    get: {
      tags: ['Loans'],
      summary: 'Printable disbursement receipt',
      description:
        'Proof the customer received the money. The boxed headline is the PRINCIPAL handed ' +
        'over, not the total repayable — a disbursement receipt records what left the ' +
        'drawer, with what is owed back stated underneath so the difference is never ' +
        'ambiguous. Binary response (application/pdf).' +
        '\n\n' +
        'Office-only, like the rest of this router: loans are collected at the counter, ' +
        'never on a round.',
      security,
      requestParams: { path: z.object({ id: z.string().describe('Loan id') }) },
      responses: {
        '200': {
          description: 'The receipt',
          content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
        },
        '422': errorResponse('NOT_DISBURSED — the loan has not been paid out yet'),
        '404': errorResponse('NOT_FOUND'),
      },
    },
  },
  '/loans/{id}/repayments/{repaymentId}': {
    ...correctionPathsFor(
      'Loans',
      'a cash repayment',
      'Only the newest repayment can change, and only one paid as cash: repayments paid ' +
        'by a susu closure or a transfer, and Paystack charges, cannot (CANNOT_CORRECT). ' +
        'The new amount may not exceed what the loan owed before the repayment landed ' +
        '(EXCEEDS_BALANCE, details.remaining). The schedule is rebuilt from the new total, ' +
        'oldest instalment first. A repayment corrected to exactly what was owed settles ' +
        'the loan; a settlement corrected down reopens it as active.',
      repaymentIdParam,
      repaymentTxn,
      publicLoan,
    ),
    delete: {
      tags: ['Loans'],
      summary: 'Delete a single repayment, reversing its money (office)',
      description:
        'Any repayment, not only the newest. Its amount comes off the loan; a loan it had ' +
        'settled reopens as active, and the schedule is rebuilt from the new total, oldest ' +
        'instalment first. Money paid from the customer’s susu, savings or loan savings goes ' +
        'back to that account as a deposit dated today (a susu refund must cover at least one ' +
        'whole round); cash and Paystack repayments leave the books for the office to hand ' +
        'back. Refused while a correction request is waiting on the repayment.',
      security,
      requestParams: { path: repaymentIdParam },
      requestBody: jsonBody(trashBody),
      responses: {
        '200': jsonResponse('Deleted', loanResult),
        '404': errorResponse('NOT_FOUND'),
        '409': errorResponse('CONFLICT — the loan or repayment moved meanwhile; retry'),
        '422': errorResponse(
          'CANNOT_TRASH — the loan has no repayments to remove, a correction request is ' +
            'pending on it, or a susu refund is less than one round',
        ),
      },
    },
  },
  '/loans/{id}/repayments/{repaymentId}/corrections': proposeCorrectionPathFor(
    'Loans',
    'a repayment',
    repaymentIdParam,
  ),
  '/loans/{id}/repayments/{repaymentId}/receipt': {
    get: {
      tags: ['Loans'],
      summary: 'Printable repayment receipt',
      description:
        'Proof the customer paid. Balances are rebuilt as at THIS repayment rather than ' +
        'read off the loan, so reprinting an old receipt shows the position at the time it ' +
        'was issued rather than the position today: a receipt records a moment, and a ' +
        'reprint must ' +
        'not silently rewrite it. Binary response (application/pdf).',
      security,
      requestParams: {
        path: z.object({ id: z.string().describe('Loan id'), repaymentId: z.string() }),
      },
      responses: {
        '200': {
          description: 'The receipt',
          content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } },
        },
        '404': errorResponse('NOT_FOUND'),
      },
    },
  },
};
