import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { SupplierEmailStore, type EmailDraftInput } from '../src/supplier-email-store.js';
import { privacySubject } from '../src/telegram-privacy.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
const key = Buffer.alloc(32, 52);
const owner = { accountId: 'email-bot', senderId: '901' };
const other = { accountId: 'email-bot', senderId: '902' };
const draft = (n = 0): EmailDraftInput => ({ briefId: randomUUID(), leadId: 'lead-1', leadName: 'Studio', to: `s${n}@studio.example`,
  subject: 'Запрос', body: 'Привет, сколько стоит?', replyTo: 'me@example.org', messageId: `<id${n}@brain.invalid>`,
  expiresAt: new Date(Date.now() + 7 * 86_400_000) });

if (nativeUrl) {
  test('supplier email store seals content, claims a send exactly once, enforces the daily limit and erases with the subject', async () => {
    const schema = `test_supplier_email_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/052_supplier_email.sql', import.meta.url), 'utf8'));
      const store = new SupplierEmailStore(pool, key);
      const created = (await store.createDraft(owner, draft(1)))!;
      assert.equal(created.state, 'draft');
      const stored = (await pool.query('SELECT sealed_payload FROM supplier_email_requests')).rows[0].sealed_payload as Buffer;
      assert.ok(!stored.toString('utf8').includes('studio.example') && !stored.toString('utf8').includes('Привет'));
      assert.equal(await store.get(other, created.id), null);
      assert.equal((await store.list(owner)).length, 1);

      const edited = (await store.edit(owner, created.id, 1, 'Новый текст'))!;
      assert.equal(edited.version, 2);
      assert.equal(await store.edit(owner, created.id, 1, 'stale'), null);
      assert.deepEqual((await store.claim(owner, created.id, 1, 20)).kind, 'stale');
      assert.deepEqual((await store.claim(other, created.id, 2, 20)).kind, 'stale');
      const claims = await Promise.all([store.claim(owner, created.id, 2, 20), store.claim(owner, created.id, 2, 20)]);
      assert.deepEqual(claims.map(({ kind }) => kind).sort(), ['claimed', 'stale']);
      await store.finish(owner, created.id, { state: 'sent', gmailId: 'g1', threadId: 't1' });
      const sent = (await store.get(owner, created.id))!;
      assert.equal(sent.state, 'sent');
      assert.equal(sent.threadId, 't1');
      assert.equal(await store.cancel(owner, created.id), false);

      // A failed send gives the allowance back, an unknown one keeps using it.
      const failed = (await store.createDraft(owner, draft(2)))!;
      assert.equal((await store.claim(owner, failed.id, 1, 2)).kind, 'claimed');
      await store.finish(owner, failed.id, { state: 'failed' });
      const third = (await store.createDraft(owner, draft(3)))!;
      assert.equal((await store.claim(owner, third.id, 1, 2)).kind, 'claimed');
      await store.finish(owner, third.id, { state: 'unknown' });
      const fourth = (await store.createDraft(owner, draft(4)))!;
      assert.equal((await store.claim(owner, fourth.id, 1, 2)).kind, 'limit');
      assert.equal((await store.get(owner, fourth.id))!.state, 'draft');
      assert.equal((await store.claim(other, (await store.createDraft(other, draft(5)))!.id, 1, 2)).kind, 'claimed', 'limits are per user');

      const inboundId = await store.saveInbound(owner, { text: 'reply text', source: 'telegram', candidates: [sent.id] });
      assert.equal((await store.getInbound(other, inboundId)), null);
      assert.equal(await store.bindInbound(owner, inboundId, sent.id, { amountKzt: 1 }), true);
      assert.deepEqual((await store.getInbound(owner, inboundId))!.terms, { amountKzt: 1 });
      await store.countReply(owner, sent.id);
      assert.equal((await store.get(owner, sent.id))!.replies, 1);
      await pool.query("UPDATE supplier_email_inbound SET expires_at = now() - interval '1 minute'");
      assert.equal(await store.getInbound(owner, inboundId), null);

      const subject = privacySubject(key, 'telegram', owner.accountId, owner.senderId);
      await pool.query('DELETE FROM supplier_email_requests WHERE owner_subject_key = $1', [subject]);
      assert.equal((await store.list(owner)).length, 0);
      assert.equal((await store.list(other)).length, 1);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  test('a person has at most 30 open email requests', async () => {
    const schema = `test_supplier_email_cap_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await pool.query(await readFile(new URL('../../migrations/052_supplier_email.sql', import.meta.url), 'utf8'));
      const store = new SupplierEmailStore(pool, key);
      for (let n = 0; n < 30; n += 1) assert.ok(await store.createDraft(owner, draft(n)));
      assert.equal(await store.createDraft(owner, draft(31)), null);
    } finally {
      await pool.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
}
