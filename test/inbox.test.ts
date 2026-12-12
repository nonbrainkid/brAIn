import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { Inbox } from '../src/inbox.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('native inbox reserves one send without holding later jobs after a lost lease', { skip: !nativeUrl }, async () => {
  const schema = `test_inbox_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile(new URL('../../migrations/001_inbox.sql', import.meta.url), 'utf8'));
    const inbox = new Inbox(pool, randomBytes(32));
    const event = (eventId: string, senderId = '100'): ChannelEvent => ({ provider: 'telegram', accountId: 'fixture',
      eventId, senderId, chatId: senderId, provenance: 'direct', receivedAt: new Date().toISOString(),
      input: { kind: 'text', text: '/note-export' },
    });
    await inbox.enqueue(event('original'));
    await inbox.enqueue(event('later'));
    await inbox.enqueue(event('other-owner', '101'));
    const original = await inbox.claim();
    assert.equal(original?.event.eventId, 'original');
    assert.equal(await inbox.reserveReplyDispatch(original!.id, randomUUID()), false);
    assert.equal(await inbox.reserveReplyDispatch(original!.id, original!.leaseId), true);
    assert.equal(await inbox.reserveReplyDispatch(original!.id, original!.leaseId), false);

    const otherOwner = await inbox.claim();
    assert.equal(otherOwner?.event.eventId, 'other-owner');
    await inbox.complete(otherOwner!.id, otherOwner!.leaseId);
    assert.equal(await inbox.claim(), null, 'A live reservation preserves sender ordering.');

    await pool.query("UPDATE ingress_inbox SET lease_until = statement_timestamp() - interval '1 second' WHERE id = $1", [original!.id]);
    const later = await inbox.claim();
    assert.equal(later?.event.eventId, 'later', 'An abandoned export cannot replay or delay another command.');
    assert.equal(await inbox.reserveReplyDispatch(original!.id, original!.leaseId), false);
    assert.equal(await inbox.reserveReplyDispatch(later!.id, later!.leaseId), true);
    await inbox.enqueue(event('after-retry'));

    assert.equal(await inbox.retry(later!.id, later!.leaseId, 120), true);
    assert.equal(await inbox.claim(), null, 'A scheduled retry keeps normal sender ordering.');
    await pool.query("UPDATE ingress_inbox SET available_at = statement_timestamp() - interval '1 second' WHERE id = $1", [later!.id]);
    const retry = await inbox.claim();
    assert.equal(retry?.id, later?.id);
    assert.equal(await inbox.reserveReplyDispatch(retry!.id, retry!.leaseId), true);
    await pool.query("UPDATE ingress_inbox SET content_expires_at = statement_timestamp() + interval '60 seconds' WHERE id = $1", [retry!.id]);
    assert.equal(await inbox.retry(retry!.id, retry!.leaseId, 120), true);
    const next = await inbox.claim();
    assert.equal(next?.event.eventId, 'after-retry', 'A retry beyond the content lifetime is no longer claimable.');
    await inbox.complete(next!.id, next!.leaseId);
    assert.equal(await inbox.claim(), null);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
