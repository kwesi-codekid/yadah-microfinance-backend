import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  AuditLogModel,
  CommissionModel,
  SavingsAccountModel,
  SavingsTxnModel,
} from '../../src/models/index.js';
import { accraDay } from '../../src/lib/time.js';
import { MIN_BALANCE, WITHDRAWAL_FEE } from '../../src/domain/savings.js';
import * as savings from '../../src/modules/savings/savings.service.js';
import { asOfficer, makeCollector, makeCustomer, setupDb, teardownDb } from './helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const officer = asOfficer();
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => accraDay(new Date(Date.now() - n * DAY_MS));

async function openWith(amount: number): Promise<Types.ObjectId> {
  const opened = await savings.openAccount(
    officer,
    await makeCustomer(),
    amount,
    randomUUID(),
    'cash',
  );
  return new Types.ObjectId(opened.account.id);
}

async function statement(accountId: Types.ObjectId) {
  return SavingsTxnModel.find({ accountId, deletedAt: null }).sort({ createdAt: 1, _id: 1 });
}

describe('the office editing a savings transaction (client request, 18 Dec 2026)', () => {
  it('changes the amount and day of an older row and rewrites every balance after it', async () => {
    const accountId = await openWith(10_000);
    const first = await savings.deposit(officer, accountId, 2_000, randomUUID(), 'cash');
    await savings.deposit(officer, accountId, 3_000, randomUUID(), 'cash');

    const day = daysAgo(2);
    const r = await savings.editSavingsTxn(officer, accountId, new Types.ObjectId(first.txn.id), {
      amount: 5_000,
      occurredOn: day,
    });
    expect(r.txn).toMatchObject({ amount: 5_000, accraDay: day, balanceAfter: 5_000 });
    expect(r.account.balance).toBe(18_000);

    // Now first in the statement, and every running balance follows it.
    const rows = await statement(accountId);
    expect(rows.map((t) => [t.amount, t.balanceAfter])).toEqual([
      [5_000, 5_000],
      [10_000, 15_000],
      [3_000, 18_000],
    ]);
    expect((await SavingsAccountModel.findById(accountId))?.balance).toBe(18_000);

    const logged = await AuditLogModel.findOne({
      action: 'savings.txn.edit',
      entityId: new Types.ObjectId(first.txn.id),
    });
    expect(logged?.before).toMatchObject({ amount: 2_000, accraDay: accraDay() });
    expect(logged?.after).toMatchObject({ amount: 5_000, accraDay: day });
  });

  it('changes the channel and the collector, and files it back under the office', async () => {
    const accountId = await openWith(10_000);
    const collector = await makeCollector('Hannah Esi Morgan');
    const d = await savings.deposit(officer, accountId, 2_000, randomUUID(), 'cash');
    const txnId = new Types.ObjectId(d.txn.id);

    const filed = await savings.editSavingsTxn(officer, accountId, txnId, {
      channel: 'momo',
      collectorId: new Types.ObjectId(collector.sub),
    });
    expect(filed.txn).toMatchObject({
      channel: 'momo',
      recordedById: collector.sub,
      enteredById: officer.sub,
      amount: 2_000,
      balanceAfter: 12_000,
    });

    const back = await savings.editSavingsTxn(officer, accountId, txnId, { collectorId: null });
    expect(back.txn.recordedById).toBe(officer.sub);
    expect(back.txn.enteredById).toBeUndefined();

    await expect(
      savings.editSavingsTxn(officer, accountId, txnId, {
        collectorId: new Types.ObjectId(),
      }),
    ).rejects.toMatchObject({ code: 'COLLECTOR_NOT_FOUND' });
  });

  it('moves a withdrawal’s fee with it, and keeps one withdrawal per day', async () => {
    const accountId = await openWith(50_000);
    // The money has to be there on the day a withdrawal is moved to.
    const [opening] = await statement(accountId);
    await savings.editSavingsTxn(officer, accountId, opening!._id, { occurredOn: daysAgo(3) });
    const w1 = await savings.withdraw(officer, accountId, 1_000, randomUUID());
    const yesterday = daysAgo(1);
    await savings.editSavingsTxn(officer, accountId, new Types.ObjectId(w1.txn.id), {
      occurredOn: yesterday,
    });
    const fee = await CommissionModel.findOne({ savingsTxnId: new Types.ObjectId(w1.txn.id) });
    expect(fee?.amount).toBe(WITHDRAWAL_FEE);
    expect(accraDay(fee!.takenAt)).toBe(yesterday);

    // Today is free again, so a second withdrawal lands — and cannot join the first.
    const w2 = await savings.withdraw(officer, accountId, 1_000, randomUUID());
    await expect(
      savings.editSavingsTxn(officer, accountId, new Types.ObjectId(w2.txn.id), {
        occurredOn: yesterday,
      }),
    ).rejects.toMatchObject({ code: 'WITHDRAWAL_LIMIT', status: 409 });
  });

  it('refuses a withdrawal larger than the account could give up', async () => {
    const accountId = await openWith(10_000);
    const w = await savings.withdraw(officer, accountId, 1_000, randomUUID());
    const available = 10_000 - MIN_BALANCE - WITHDRAWAL_FEE;
    await expect(
      savings.editSavingsTxn(officer, accountId, new Types.ObjectId(w.txn.id), {
        amount: available + 1,
      }),
    ).rejects.toMatchObject({ code: 'EXCEEDS_AVAILABLE', details: { available } });

    const ok = await savings.editSavingsTxn(officer, accountId, new Types.ObjectId(w.txn.id), {
      amount: available,
    });
    expect(ok.account.balance).toBe(MIN_BALANCE);
  });

  it('refuses a change that would overdraw the account later in its history', async () => {
    const accountId = await openWith(5_000);
    const d = await savings.deposit(officer, accountId, 20_000, randomUUID(), 'cash');
    await savings.withdraw(officer, accountId, 15_000, randomUUID());

    await expect(
      savings.editSavingsTxn(officer, accountId, new Types.ObjectId(d.txn.id), { amount: 5_000 }),
    ).rejects.toMatchObject({ code: 'EDIT_OVERDRAWS' });
    // Nothing moved.
    expect((await SavingsAccountModel.findById(accountId))?.balance).toBe(
      25_000 - 15_000 - WITHDRAWAL_FEE,
    );
    expect((await SavingsTxnModel.findById(d.txn.id))?.amount).toBe(20_000);
  });

  it('refuses moving a withdrawal to before the money was there', async () => {
    const accountId = await openWith(50_000);
    const w = await savings.withdraw(officer, accountId, 1_000, randomUUID());
    await expect(
      savings.editSavingsTxn(officer, accountId, new Types.ObjectId(w.txn.id), {
        occurredOn: daysAgo(1),
      }),
    ).rejects.toMatchObject({ code: 'EXCEEDS_AVAILABLE', details: { available: 0 } });
  });

  it('refuses a future day and a deposit under the floor', async () => {
    const accountId = await openWith(10_000);
    const d = await savings.deposit(officer, accountId, 2_000, randomUUID(), 'cash');
    const txnId = new Types.ObjectId(d.txn.id);
    await expect(
      savings.editSavingsTxn(officer, accountId, txnId, {
        occurredOn: accraDay(new Date(Date.now() + 2 * DAY_MS)),
      }),
    ).rejects.toMatchObject({ code: 'DATE_IN_FUTURE' });
    await expect(
      savings.editSavingsTxn(officer, accountId, txnId, { amount: 1 }),
    ).rejects.toMatchObject({ code: 'AMOUNT_TOO_SMALL' });
  });
});
