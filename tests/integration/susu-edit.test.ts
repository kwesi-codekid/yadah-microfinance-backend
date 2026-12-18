import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  AuditLogModel,
  CommissionModel,
  SusuCycleModel,
  SusuDepositModel,
} from '../../src/models/index.js';
import { accraDay } from '../../src/lib/time.js';
import * as susu from '../../src/modules/susu/susu.service.js';
import { asOfficer, makeCollector, makeCustomer, setupDb, teardownDb } from './helpers.js';

beforeAll(setupDb);
afterAll(teardownDb);

const officer = asOfficer();
const oid = (id: string): Types.ObjectId => new Types.ObjectId(id);
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (n: number) => accraDay(new Date(Date.now() - n * DAY_MS));

async function accountWith(daily: number) {
  const { account } = await susu.openAccount(officer, await makeCustomer(), daily);
  return oid(account.id);
}

async function pay(accountId: Types.ObjectId, amount: number, payments?: number) {
  // Without a split a deposit pays one day and keeps the rest in the balance.
  const planId = (await susu.getAccount(officer, accountId)).plans[0]!.id;
  const r = await susu.recordDeposit(
    officer,
    accountId,
    amount,
    randomUUID(),
    'cash',
    undefined,
    undefined,
    payments === undefined ? undefined : [{ planId, payments }],
  );
  return oid(r.deposit.id);
}

describe('the office editing a susu deposit (client request, 18 Dec 2026)', () => {
  it('moves an older deposit to another day without touching the money', async () => {
    const accountId = await accountWith(1_000);
    const first = await pay(accountId, 2_000);
    await pay(accountId, 1_000);
    const before = await susu.getAccount(officer, accountId);

    const day = daysAgo(3);
    const r = await susu.editDeposit(officer, accountId, first, { occurredOn: day });
    expect(accraDay(new Date(r.deposit.createdAt))).toBe(day);
    expect(r.deposit.amount).toBe(2_000);
    expect(r.account.balance).toBe(before.balance);
    expect(r.account.plans[0]?.paidInCycle).toBe(before.plans[0]?.paidInCycle);

    const logged = await AuditLogModel.findOne({ action: 'susu.deposit.edit', entityId: first });
    expect(logged?.after).toMatchObject({ accraDay: day, amount: 2_000 });
  });

  it('changes the channel and the collector, and files it back under the office', async () => {
    const accountId = await accountWith(1_000);
    const collector = await makeCollector('Hannah Esi Morgan');
    const depositId = await pay(accountId, 1_000);

    await susu.editDeposit(officer, accountId, depositId, {
      channel: 'momo',
      collectorId: oid(collector.sub),
    });
    let stored = await SusuDepositModel.findById(depositId);
    expect(stored?.channel).toBe('momo');
    expect(stored?.collectorId.toHexString()).toBe(collector.sub);
    expect(stored?.enteredById?.toHexString()).toBe(officer.sub);

    await susu.editDeposit(officer, accountId, depositId, { collectorId: null });
    stored = await SusuDepositModel.findById(depositId);
    expect(stored?.collectorId.toHexString()).toBe(officer.sub);
    expect(stored?.enteredById).toBeUndefined();
  });

  it('carries a completed cycle and its commission to the new day', async () => {
    const accountId = await accountWith(1_000);
    const depositId = await pay(accountId, 31_000, 31); // the whole cycle at once
    const day = daysAgo(2);
    await susu.editDeposit(officer, accountId, depositId, { occurredOn: day, channel: 'momo' });

    const cycle = await SusuCycleModel.findOne({ completedByDepositId: depositId });
    expect(accraDay(cycle!.endedAt)).toBe(day);
    const commission = await CommissionModel.findOne({ depositId });
    expect(accraDay(commission!.takenAt)).toBe(day);
    expect(commission?.channel).toBe('momo');
  });

  it('changes amount and day together on the newest deposit', async () => {
    const accountId = await accountWith(1_000);
    await pay(accountId, 2_000);
    const latest = await pay(accountId, 1_000);
    const day = daysAgo(1);
    const r = await susu.editDeposit(officer, accountId, latest, {
      amount: 3_000,
      occurredOn: day,
    });
    expect(r.deposit.amount).toBe(3_000);
    expect(accraDay(new Date(r.deposit.createdAt))).toBe(day);
    expect(r.account.balance).toBe(5_000);
    // One day from the first deposit (its other 1,000 kept over), three from this.
    expect(r.account.plans[0]?.paidInCycle).toBe(4);
  });

  it('keeps the newest-only rule for a new amount, and changes nothing when refused', async () => {
    const accountId = await accountWith(1_000);
    const older = await pay(accountId, 2_000);
    await pay(accountId, 1_000);
    await expect(
      susu.editDeposit(officer, accountId, older, { amount: 5_000, occurredOn: daysAgo(1) }),
    ).rejects.toMatchObject({ code: 'CANNOT_TRASH' });
    const stored = await SusuDepositModel.findById(older);
    expect(stored?.amount).toBe(2_000);
    expect(accraDay(stored!.createdAt)).toBe(accraDay());
  });

  it('refuses a future day', async () => {
    const accountId = await accountWith(1_000);
    const depositId = await pay(accountId, 1_000);
    await expect(
      susu.editDeposit(officer, accountId, depositId, {
        occurredOn: accraDay(new Date(Date.now() + 2 * DAY_MS)),
      }),
    ).rejects.toMatchObject({ code: 'DATE_IN_FUTURE' });
  });
});
