import { Router } from 'express';
import { getAuth, requireAuth } from '../../middleware/auth.js';
import { requireCounter, requireOffice } from '../../middleware/rbac.js';
import { getValidated, validate } from '../../middleware/validate.js';
import {
  accountIdParams,
  accountNumberBody,
  renumberBody,
  depositBody,
  editTxnBody,
  listAccountsQuery,
  listTrashQuery,
  listTxnsQuery,
  openAccountBody,
  trashBody,
  txnIdParams,
  withdrawalBody,
  type AccountIdParams,
  type AccountNumberBody,
  type RenumberBody,
  type DepositBody,
  type EditTxnBody,
  type ListAccountsQuery,
  type ListTrashQuery,
  type ListTxnsQuery,
  type OpenAccountBody,
  type TrashBody,
  type TxnIdParams,
  type WithdrawalBody,
} from './savings.schemas.js';
import {
  correctionBody,
  proposeCorrectionBody,
  type CorrectionBody,
  type ProposeCorrectionBody,
} from '../corrections/corrections.schemas.js';
import * as corrections from '../corrections/corrections.service.js';
import { renumberThisMonth } from './savings.renumber.js';
import * as savingsService from './savings.service.js';
import { EXPORT_MAX_ROWS, sendExport } from '../../lib/exports.js';

export const savingsRouter = Router();
savingsRouter.use(requireAuth);

// Opened at the counter, like the susu book beside it.
savingsRouter.post(
  '/accounts',
  requireCounter,
  validate({ body: openAccountBody }),
  (req, res, next) => {
    const { body } = getValidated<{ body: OpenAccountBody }>(req);
    savingsService
      .openAccount(
        getAuth(req),
        body.customerId,
        body.initialDeposit,
        body.idempotencyKey,
        body.channel,
        body.accountType,
        req.id as string,
        body.guardianId !== undefined && body.termMonths !== undefined
          ? { guardianId: body.guardianId, termMonths: body.termMonths }
          : undefined,
        body.collectorId,
      )
      .then((result) => res.status(201).json(result))
      .catch(next);
  },
);

savingsRouter.get('/accounts', validate({ query: listAccountsQuery }), (req, res, next) => {
  const { query } = getValidated<{ query: ListAccountsQuery }>(req);
  if (query.format !== 'json') {
    savingsService
      .listAccounts(getAuth(req), { ...query, page: 1, limit: EXPORT_MAX_ROWS })
      .then((list) =>
        sendExport(res, {
          format: query.format,
          filename: 'savings-accounts',
          payload: null,
          rows: list.items.map(savingsService.toSavingsAccountExportRow),
          moneyKeys: ['balance', 'availableToWithdraw'],
          sheet: 'Savings accounts',
        }),
      )
      .catch(next);
    return;
  }
  savingsService
    .listAccounts(getAuth(req), query)
    .then((list) => res.json(list))
    .catch(next);
});

// Registered BEFORE /accounts/:id so 'trash' is not captured as an id.
savingsRouter.get(
  '/accounts/trash',
  requireOffice,
  validate({ query: listTrashQuery }),
  (req, res, next) => {
    const { query } = getValidated<{ query: ListTrashQuery }>(req);
    savingsService
      .listSavingsAccountTrash(getAuth(req), query)
      .then((list) => res.json(list))
      .catch(next);
  },
);

// Every deleted savings transaction across all accounts (office), for the
// branch-wide trash. Restore stays per account.
savingsRouter.get(
  '/transactions/trash',
  requireOffice,
  validate({ query: listTrashQuery }),
  (req, res, next) => {
    const { query } = getValidated<{ query: ListTrashQuery }>(req);
    savingsService
      .listSavingsTxnTrashAll(query)
      .then((list) => res.json(list))
      .catch(next);
  },
);

savingsRouter.get('/accounts/:id', validate({ params: accountIdParams }), (req, res, next) => {
  const { params } = getValidated<{ params: AccountIdParams }>(req);
  savingsService
    .getAccount(getAuth(req), params.id)
    .then((account) => res.json({ account }))
    .catch(next);
});

// Delete a savings account, reversing its money (office only).
savingsRouter.delete(
  '/accounts/:id',
  requireOffice,
  validate({ params: accountIdParams, body: trashBody.optional() }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: AccountIdParams; body?: TrashBody }>(req);
    savingsService
      .trashSavingsAccount(getAuth(req), params.id, body?.reason, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

savingsRouter.post(
  '/accounts/:id/restore',
  requireOffice,
  validate({ params: accountIdParams }),
  (req, res, next) => {
    const { params } = getValidated<{ params: AccountIdParams }>(req);
    savingsService
      .restoreSavingsAccount(getAuth(req), params.id, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

savingsRouter.get(
  '/accounts/:id/transactions',
  validate({ params: accountIdParams, query: listTxnsQuery }),
  (req, res, next) => {
    const { params, query } = getValidated<{ params: AccountIdParams; query: ListTxnsQuery }>(req);
    if (query.format !== 'json') {
      savingsService
        .listTransactions(getAuth(req), params.id, { ...query, page: 1, limit: EXPORT_MAX_ROWS })
        .then((list) =>
          sendExport(res, {
            format: query.format,
            filename: 'savings-transactions',
            payload: null,
            rows: list.items.map(savingsService.toSavingsTxnExportRow),
            moneyKeys: ['amount', 'fee', 'balanceAfter'],
            sheet: 'Savings transactions',
          }),
        )
        .catch(next);
      return;
    }
    savingsService
      .listTransactions(getAuth(req), params.id, query)
      .then((list) => res.json(list))
      .catch(next);
  },
);

// Trashed transactions of one account (office only).
savingsRouter.get(
  '/accounts/:id/transactions/trash',
  requireOffice,
  validate({ params: accountIdParams, query: listTrashQuery }),
  (req, res, next) => {
    const { params, query } = getValidated<{ params: AccountIdParams; query: ListTrashQuery }>(req);
    savingsService
      .listSavingsTxnTrash(getAuth(req), params.id, query)
      .then((list) => res.json(list))
      .catch(next);
  },
);

// Trash a mistaken deposit/withdrawal — reverses the balance atomically.
savingsRouter.delete(
  '/accounts/:id/transactions/:txnId',
  requireOffice,
  validate({ params: txnIdParams, body: trashBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: TxnIdParams; body: TrashBody }>(req);
    savingsService
      .trashSavingsTxn(getAuth(req), params.id, params.txnId, body.reason, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

// Bring this month's savings numbers into the continuing sequence. Office only.
savingsRouter.post(
  '/renumber',
  requireOffice,
  validate({ body: renumberBody }),
  (req, res, next) => {
    const { body } = getValidated<{ body: RenumberBody }>(req);
    renumberThisMonth(getAuth(req), body.apply, req.id as string)
      .then((report) => res.json(report))
      .catch(next);
  },
);

// Give the account a different number, by hand. Office only; the number must be free.
savingsRouter.patch(
  '/accounts/:id/number',
  requireOffice,
  validate({ params: accountIdParams, body: accountNumberBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: AccountIdParams; body: AccountNumberBody }>(
      req,
    );
    savingsService
      .changeAccountNumber(getAuth(req), params.id, body.accountNumber, req.id as string)
      .then((account) => res.json({ account }))
      .catch(next);
  },
);

// Correct the newest transaction's amount. Office only: a figure already on
// the ledger is changed by a decision. The counter's door is the request
// below, which the office applies through this same correction.
savingsRouter.patch(
  '/accounts/:id/transactions/:txnId',
  requireOffice,
  validate({ params: txnIdParams, body: correctionBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: TxnIdParams; body: CorrectionBody }>(req);
    corrections
      .correct(getAuth(req), 'savings-txn', params.id, params.txnId, body.amount, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

// Edit a deposit or withdrawal outright: amount, day, channel, collector.
// Office only (client request, 18 Dec 2026). Any live row, not only the newest.
savingsRouter.put(
  '/accounts/:id/transactions/:txnId',
  requireOffice,
  validate({ params: txnIdParams, body: editTxnBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: TxnIdParams; body: EditTxnBody }>(req);
    savingsService
      .editSavingsTxn(getAuth(req), params.id, params.txnId, body, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

// A teller may not correct a transaction, but may ask the office to. Decided
// under /corrections, which runs the same correction as the PATCH above.
savingsRouter.post(
  '/accounts/:id/transactions/:txnId/corrections',
  requireCounter,
  validate({ params: txnIdParams, body: proposeCorrectionBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{
      params: TxnIdParams;
      body: ProposeCorrectionBody;
    }>(req);
    corrections
      .propose(getAuth(req), 'savings-txn', params.id, params.txnId, body, req.id as string)
      .then((correction) => res.status(201).json({ correction }))
      .catch(next);
  },
);

savingsRouter.post(
  '/accounts/:id/transactions/:txnId/restore',
  requireOffice,
  validate({ params: txnIdParams }),
  (req, res, next) => {
    const { params } = getValidated<{ params: TxnIdParams }>(req);
    savingsService
      .restoreSavingsTxn(getAuth(req), params.id, params.txnId, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);

// Printable receipt for any recorded movement. Not office-only: a collector
// who took the cash in the field must be able to hand over a receipt for it.
savingsRouter.get(
  '/accounts/:id/txns/:txnId/receipt',
  validate({ params: txnIdParams }),
  (req, res, next) => {
    const { params } = getValidated<{ params: TxnIdParams }>(req);
    savingsService
      .txnReceipt(getAuth(req), params.id, params.txnId)
      .then(({ buffer, filename }) => {
        res.type('application/pdf').attachment(filename).send(buffer);
      })
      .catch(next);
  },
);

// Any collector or office staff records deposits.
savingsRouter.post(
  '/accounts/:id/deposits',
  validate({ params: accountIdParams, body: depositBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: AccountIdParams; body: DepositBody }>(req);
    savingsService
      .deposit(
        getAuth(req),
        params.id,
        body.amount,
        body.idempotencyKey,
        body.channel,
        req.id as string,
        body.occurredOn,
        body.collectorId,
      )
      .then((result) => res.status(result.replayed ? 200 : 201).json(result))
      .catch(next);
  },
);

// Withdrawals are processed at the office only.
// Money out across the counter. The API already fences it — one a day, capped
// at what is available, flat fee — so a teller cannot exceed the rules.
savingsRouter.post(
  '/accounts/:id/withdrawals',
  requireCounter,
  validate({ params: accountIdParams, body: withdrawalBody }),
  (req, res, next) => {
    const { params, body } = getValidated<{ params: AccountIdParams; body: WithdrawalBody }>(req);
    savingsService
      .withdraw(
        getAuth(req),
        params.id,
        body.amount,
        body.idempotencyKey,
        req.id as string,
        body.occurredOn,
        body.collectedBy,
      )
      .then((result) => res.status(result.replayed ? 200 : 201).json(result))
      .catch(next);
  },
);

savingsRouter.post(
  '/accounts/:id/close',
  requireCounter,
  validate({ params: accountIdParams }),
  (req, res, next) => {
    const { params } = getValidated<{ params: AccountIdParams }>(req);
    savingsService
      .closeAccount(getAuth(req), params.id, req.id as string)
      .then((result) => res.json(result))
      .catch(next);
  },
);
