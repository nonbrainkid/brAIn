import assert from 'node:assert/strict';
import test from 'node:test';
import { JobLease, JobLeaseLostError } from '../src/job-lease.js';

test('a rejected renewal or database error permanently loses job ownership', async () => {
  for (const renewal of [async () => false, async () => { throw new Error('private database connection details'); }]) {
    let attempts = 0;
    const lease = new JobLease(async () => { attempts++; return renewal(); });
    await assert.rejects(lease.check(), JobLeaseLostError);
    assert.throws(() => lease.assertOwned(), JobLeaseLostError);
    await assert.rejects(lease.check(), /^JobLeaseLostError: The queue job lease is no longer owned\.$/);
    assert.equal(attempts, 1);
  }
});

test('a late successful renewal cannot revive ownership lost by a concurrent heartbeat', async () => {
  const renewal = Promise.withResolvers<boolean>();
  let attempts = 0;
  const lease = new JobLease(() => ++attempts === 1 ? renewal.promise : Promise.resolve(false));
  const earlier = lease.check();
  await assert.rejects(lease.check(), JobLeaseLostError);
  renewal.resolve(true);
  await assert.rejects(earlier, JobLeaseLostError);
  assert.throws(() => lease.assertOwned(), JobLeaseLostError);
});

test('a lost heartbeat suppresses a delayed job result before the caller can send it', async () => {
  const pending = Promise.withResolvers<string>();
  const entered = Promise.withResolvers<void>();
  let owned = true;
  const lease = new JobLease(async () => owned);
  const delivered: string[] = [];
  const work = lease.run(async () => {
    entered.resolve();
    return pending.promise;
  }).then((reply) => { delivered.push(reply); });
  await entered.promise;
  owned = false;
  await assert.rejects(lease.check(), JobLeaseLostError);
  pending.resolve('Added the meeting');
  await assert.rejects(work, JobLeaseLostError);
  assert.deepEqual(delivered, []);
});

test('a post-processing renewal detects expiration even before the next heartbeat', async () => {
  let owned = true;
  const lease = new JobLease(async () => owned);
  await assert.rejects(lease.run(async () => { owned = false; return 'stale result'; }), JobLeaseLostError);
});
