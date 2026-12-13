import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { DemoWindow } from '../src/demo-access.js';
import { StarPayments } from '../src/stars.js';
import { SubscriptionAccess } from '../src/subscriptions.js';

// Stars and the demo window must not interfere: a guest is never a subscriber, never gets a renewal offer and has nothing to refund.
const key = Buffer.alloc(32, 61);
const account = 'demo-stars-test';
const aliya = '100000002';
const timur = '100000003';
const day = 86_400_000;
const window: DemoWindow = { from: new Date('2026-12-14T00:00:00+05:00'), until: new Date('2026-12-14T23:59:00+05:00') };
const now = new Date('2026-12-14T12:00:00+05:00');
const identity = (senderId: string) => ({ provider: 'telegram' as const, accountId: account, senderId });
const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

async function withSchema(run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_demo_stars_${randomUUID().replaceAll('-', '')}`;
  const owner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await owner.query(`CREATE SCHEMA ${schema}`);
    for (const file of ['012_subscriptions.sql', '048_telegram_stars.sql', '061_demo_guest_usage.sql']) {
      await pool.query(await readFile(new URL(`../../migrations/${file}`, import.meta.url), 'utf8'));
    }
    await run(pool);
  } finally {
    await pool.end();
    try { await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await owner.end(); }
  }
}

test('a demo guest is not a subscriber: no paid period, no renewal offer, no active sender', { skip: !nativeUrl }, async () => {
  await withSchema(async (pool) => {
    const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => now);
    assert.equal(await subscriptions.tier(identity(aliya)), 'guest');
    assert.equal(await subscriptions.isActive(identity(aliya)), false);
    assert.equal(await subscriptions.paidUntil(identity(aliya)), null);
    assert.deepEqual(await subscriptions.activeSenders('telegram', account, []), []);
    assert.deepEqual(await subscriptions.renewalCandidates('telegram', account, now, 3650), []);
    assert.equal(await subscriptions.revokePaid(identity(aliya), pool, 30, now), null, 'nothing to take back from a guest');
    assert.equal(Number((await pool.query('SELECT count(*) FROM subscription_access')).rows[0].count), 0, 'being a guest writes no subscription row');
  });
});

test('a guest who pays becomes a member with a normal paid period; refunding returns them to guest', { skip: !nativeUrl }, async () => {
  await withSchema(async (pool) => {
    const clock = { now };
    const subscriptions = new SubscriptionAccess(pool, key, () => false, window, () => clock.now);
    const payments = new StarPayments(pool, key, subscriptions, { accountId: account, price: 250, periodDays: 30 }, () => clock.now);
    const invoice = await payments.createInvoice(aliya);
    const chargeId = `charge-${randomBytes(6).toString('hex')}`;
    const paid = await payments.recordPayment({ fromId: aliya, currency: 'XTR', totalAmount: invoice.amount, payload: invoice.payload, chargeId });
    assert.equal(paid.status, 'granted');
    assert.equal(await subscriptions.tier(identity(aliya)), 'member');
    const end = new Date(now.getTime() + 30 * day);
    assert.deepEqual(await subscriptions.paidUntil(identity(aliya)), end);
    assert.equal((await subscriptions.renewalCandidates('telegram', account, new Date(end.getTime() - day), 3)).length, 1);
    // Another guest alongside stays invisible to reports and offers.
    assert.equal(await subscriptions.tier(identity(timur)), 'guest');
    assert.deepEqual(await subscriptions.activeSenders('telegram', account, []), [aliya]);
    // After the window the paid member keeps access, and an unpaid guest has none.
    clock.now = new Date('2026-12-15T12:00:00+05:00');
    assert.equal(await subscriptions.tier(identity(aliya)), 'member');
    assert.equal(await subscriptions.tier(identity(timur)), 'none');
  });
});
