import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { newSupplier, type MandatePayload } from '../src/negotiation-rules.js';
import { deleteNegotiations, NegotiationStore } from '../src/negotiation-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 53);
const owner = { accountId: 'nego-store-bot', senderId: '911' };
const other = { accountId: 'nego-store-bot', senderId: '912' };
const deadline = new Date(Date.now() + 5 * 86_400_000);
const payload = (to = 'hello@studio-secret.example'): MandatePayload => ({
  briefVersion: 1, briefTitle: 'Митап', role: 'photographer', channel: 'gmail', ceilingKzt: 150_000, totalBudgetKzt: 200_000,
  floorKzt: 120_000, counterPercent: 10, followUpHours: 24, language: 'ru',
  mustHave: { taxesIncluded: true, travelIncluded: false, maxDepositPercent: 30, notes: '100 обработанных фото' },
  suppliers: [newSupplier({ leadId: 'studio-a', leadName: 'Studio Secret', to, language: 'ru' })],
});

async function withSchema(name: string, run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_negotiation_${name}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../../migrations/053_supplier_negotiation.sql', import.meta.url), 'utf8'));
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

if (nativeUrl) {
  test('negotiation store seals mandates and audit, isolates owners, replaces proposals and compares versions', async () => {
    await withSchema('core', async (pool) => {
      const store = new NegotiationStore(pool, key);
      const briefId = randomUUID();
      const first = await store.propose(owner, { briefId, deadline, payload: payload() });
      assert.equal(first.kind, 'created');
      const raw = (await pool.query('SELECT sealed_payload FROM negotiation_mandates')).rows[0].sealed_payload as Buffer;
      for (const secret of ['studio-secret', 'Studio Secret', '150000', 'обработанных']) {
        assert.ok(!raw.toString('utf8').includes(secret), `${secret} is sealed`);
      }
      assert.equal(await store.get(other, first.kind === 'created' ? first.mandate.id : ''), null, 'another owner cannot read it');
      assert.equal(await store.get(owner, 'not-a-uuid'), null);

      // A second proposal for the same brief replaces the unconfirmed one.
      const second = await store.propose(owner, { briefId, deadline, payload: payload('sales@studio-b.example') });
      assert.equal(second.kind, 'created');
      if (first.kind !== 'created' || second.kind !== 'created') return;
      assert.equal(await store.get(owner, first.mandate.id), null);
      assert.equal(second.mandate.suppliers[0]!.to, 'sales@studio-b.example');
      assert.equal(second.mandate.state, 'proposed');
      assert.equal(second.mandate.confirmedAt, null);

      const active = (await store.update(owner, second.mandate.id, 1, { state: 'active', confirm: true }))!;
      assert.equal(active.version, 2);
      assert.ok(active.confirmedAt instanceof Date);
      assert.equal(await store.update(owner, second.mandate.id, 1, { state: 'stopped' }), null, 'a stale version changes nothing');
      assert.equal(await store.update(other, second.mandate.id, 2, { state: 'stopped' }), null, 'another owner changes nothing');
      const busy = await store.propose(owner, { briefId, deadline, payload: payload() });
      assert.equal(busy.kind, 'busy', 'an active mandate has to be stopped first');
      const parallel = await Promise.all([1, 2].map(() => store.update(owner, second.mandate.id, 2,
        { payload: { ...active, suppliers: active.suppliers.map((supplier) => ({ ...supplier, followUps: 1 })) } })));
      assert.equal(parallel.filter(Boolean).length, 1, 'exactly one concurrent writer wins');
      assert.equal((await store.get(owner, second.mandate.id))!.suppliers[0]!.followUps, 1);
      assert.deepEqual((await store.list(owner, ['active'])).map(({ id }) => id), [second.mandate.id]);
      assert.equal((await store.list(other, ['active'])).length, 0);
      await assert.rejects(store.update(owner, second.mandate.id, 3, { payload: { ...active, floorKzt: 190_000 } }),
        'a payload with the floor above the ceiling is never stored');

      // A row moved to another owner or another id cannot be opened.
      await pool.query(`INSERT INTO negotiation_mandates (owner_subject_key, id, brief_id, state, sealed_payload, deadline)
        SELECT owner_subject_key, $1, brief_id, 'stopped', sealed_payload, deadline FROM negotiation_mandates WHERE id = $2`,
      [randomUUID(), second.mandate.id]);
      await assert.rejects(store.list(owner, ['stopped']));
      await pool.query("DELETE FROM negotiation_mandates WHERE state = 'stopped'");

      await store.audit(owner, second.mandate.id, { kind: 'confirmed', autonomous: false });
      await store.audit(owner, second.mandate.id, { kind: 'request_sent', autonomous: true, sent: true,
        detail: { leadId: 'studio-a', leadName: 'Studio Secret', requestId: randomUUID() } });
      await store.audit(owner, second.mandate.id, { kind: 'counter_planned', autonomous: true, detail: { amountKzt: 145_000, quoteKzt: 160_000, round: 1 } });
      await assert.rejects(store.audit(owner, second.mandate.id, { kind: 'Drop Table', autonomous: true }));
      const log = await store.auditLog(owner, second.mandate.id);
      assert.deepEqual(log.map(({ kind, autonomous, sent }) => [kind, autonomous, sent]),
        [['confirmed', false, false], ['request_sent', true, true], ['counter_planned', true, false]]);
      assert.equal(log[2]!.detail.amountKzt, 145_000);
      assert.deepEqual((await store.auditLog(owner, second.mandate.id, 1)).map(({ kind }) => kind), ['counter_planned'], 'the latest entries');
      assert.equal((await store.auditLog(other, second.mandate.id)).length, 0);
      const details = (await pool.query('SELECT sealed_detail FROM negotiation_audit')).rows as Array<{ sealed_detail: Buffer }>;
      assert.ok(details.every(({ sealed_detail }) => !sealed_detail.toString('utf8').includes('Studio Secret')));
      assert.equal(await store.sentSince(owner, new Date(Date.now() - 3_600_000)), 1, 'only emails brAIn sent count');
      assert.equal(await store.sentSince(owner, new Date(Date.now() + 60_000)), 0);
      assert.equal(await store.sentSince(other, new Date(Date.now() - 3_600_000)), 0);

      const otherMandate = await store.propose(other, { briefId, deadline, payload: payload() });
      assert.equal(otherMandate.kind, 'created');
      await deleteNegotiations(pool, privacySubject(key, 'telegram', owner.accountId, owner.senderId));
      assert.equal((await store.list(owner, ['proposed', 'active', 'paused'])).length, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM negotiation_audit')).rows[0].n, 0);
      assert.equal((await store.list(other, ['proposed'])).length, 1, 'other people keep theirs');
    });
  });

  test('a person has at most 10 open mandates and old closed ones are purged with their audit', async () => {
    await withSchema('limits', async (pool) => {
      const store = new NegotiationStore(pool, key);
      for (let index = 0; index < 10; index += 1) {
        assert.equal((await store.propose(owner, { briefId: randomUUID(), deadline, payload: payload() })).kind, 'created');
      }
      assert.equal((await store.propose(owner, { briefId: randomUUID(), deadline, payload: payload() })).kind, 'limit');
      assert.equal((await store.propose(other, { briefId: randomUUID(), deadline, payload: payload() })).kind, 'created');

      const [kept] = await store.list(owner, ['proposed']);
      const active = (await store.update(owner, kept!.id, kept!.version, { state: 'active', confirm: true }))!;
      await store.audit(owner, active.id, { kind: 'confirmed', autonomous: false });
      const [closed] = (await store.list(owner, ['proposed'])).filter(({ id }) => id !== active.id);
      await store.update(owner, closed!.id, closed!.version, { state: 'stopped' });
      await store.audit(owner, closed!.id, { kind: 'stopped', autonomous: false });
      await pool.query(`UPDATE negotiation_mandates SET updated_at = now() - interval '31 days' WHERE id = $1`, [closed!.id]);
      await pool.query(`UPDATE negotiation_mandates SET created_at = now() - interval '2 days' WHERE state = 'proposed'`);
      await store.purge();
      assert.equal(await store.get(owner, closed!.id), null);
      assert.equal((await store.list(owner, ['proposed'])).length, 0, 'stale proposals go');
      assert.equal((await store.get(owner, active.id))!.state, 'active', 'an active mandate stays until its deadline');
      assert.deepEqual((await pool.query('SELECT DISTINCT mandate_id FROM negotiation_audit')).rows.map(({ mandate_id }) => mandate_id), [active.id]);
    });
  });
}
