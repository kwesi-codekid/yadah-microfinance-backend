import { z } from 'zod';
import { TXN_MODULES } from '../../domain/transactions.js';
import { booleanFlag, exportFormat, objectId, pagination } from '../../schemas/common.js';

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');

/** Accra-day range, inclusive on both ends. Defaults to the last 30 days. */
export const rangeQuery = z
  .object({
    from: isoDay.optional(),
    to: isoDay.optional(),
    format: exportFormat,
  })
  .check((ctx) => {
    if (ctx.value.from && ctx.value.to && ctx.value.from > ctx.value.to) {
      ctx.issues.push({
        code: 'custom',
        message: 'from must not be after to',
        path: ['from'],
        input: ctx.value.from,
      });
    }
  });
export type RangeQuery = z.infer<typeof rangeQuery>;

/** Unified transaction feed: Accra-day range + pagination + optional filters. */
export const transactionsQuery = pagination
  .extend({
    from: isoDay.optional(),
    to: isoDay.optional(),
    module: z.enum(TXN_MODULES).optional(),
    customerId: objectId.optional(),
    /**
     * Only rows this member of staff put on the ledger. Honoured for office
     * roles; everyone else is always narrowed to their own entries.
     */
    recordedById: objectId.optional(),
    /**
     * With `recordedById`: also list the entries this person typed in for a
     * collector. Off by default — that money is the collector's, and counting
     * it under the typist too is what made an attendant's totals look like
     * their own collections (client complaint, 22 Nov 2026).
     */
    includeEntered: booleanFlag,
    /**
     * Only what was typed in for this collector: the entries filed under them
     * that somebody else entered. With `recordedById` (or for anyone but the
     * office, who is always themselves) it is that one typist's entries for
     * the collector — the attendant picking one collector out of their day.
     */
    enteredForId: objectId.optional(),
    /**
     * Only what was typed in for collectors, whichever collector — the same
     * narrowing as `enteredForId` without naming one.
     */
    enteredOnly: booleanFlag,
    /**
     * Include Paystack charges that have not been applied yet. Off by default:
     * these rows are money that has not moved, and they are excluded from
     * `totals` even when shown.
     */
    includePending: booleanFlag,
    format: exportFormat,
  })
  .check((ctx) => {
    if (ctx.value.from && ctx.value.to && ctx.value.from > ctx.value.to) {
      ctx.issues.push({
        code: 'custom',
        message: 'from must not be after to',
        path: ['from'],
        input: ctx.value.from,
      });
    }
  });
export type TransactionsQuery = z.infer<typeof transactionsQuery>;
