import assert from 'node:assert/strict';
import { createHmac, hkdfSync, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { Inbox } from '../src/inbox.js';
import { ConversationMemory } from '../src/conversation-memory.js';
import { SecondBrain } from '../src/second-brain.js';
import { privacySubject, TelegramPrivacy } from '../src/telegram-privacy.js';

const key = Buffer.alloc(32, 23);
const sender = { accountId: 'test-bot', senderId: '121' };
const other = { accountId: sender.accountId, senderId: '122' };
const separateBot = { accountId: 'other-test-bot', senderId: sender.senderId };

function event(identity = sender, eventId = '1', input: ChannelEvent['input'] = { kind: 'text', text: '/delete-my-data' }): ChannelEvent {
  return { ...identity, provider: 'telegram', provenance: 'direct', chatId: identity.senderId,
    eventId, receivedAt: '2026-11-17T10:00:00Z', input };
}

function confirmation(identity: typeof sender, data: string, eventId = '2'): ChannelEvent {
  return event(identity, eventId, { kind: 'decision', callbackId: `fixture-${eventId}`, data });
}

test('creates fresh nonstored erasure codes for direct private requests scoped to an account and sender', async () => {
  const attempts: unknown[][] = [];
  const pool = { query: async (_sql: string, values: unknown[]) => { attempts.push(values); } } as unknown as pg.Pool;
  const privacy = new TelegramPrivacy(pool, key);
  const first = await privacy.begin(event());
  const second = await privacy.begin(event());
  const separate = await privacy.begin(event(separateBot));
  assert.match(first.data, /^erase:[A-Za-z0-9_-]{22}$/);
  assert.notEqual(second.data, first.data);
  assert.notEqual(separate.data, second.data);
  assert.match(first.text, /notes and saved Google and Notion access/);
  assert.equal(attempts[0]?.[0], privacySubject(key, 'telegram', sender.accountId, sender.senderId));
  assert.equal(attempts[0]?.[0], attempts[1]?.[0]);
  assert.notEqual(attempts[0]?.[1], attempts[1]?.[1]);
  assert.notEqual(attempts[0]?.[0], attempts[2]?.[0]);
  assert.ok(attempts.flat().every((value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)));
  assert.notEqual(privacySubject(key, 'whatsapp', sender.accountId, sender.senderId), attempts[0]?.[0]);
});

test('rejects forwarded requests, mismatched callbacks and group contexts before touching storage', async () => {
  const inaccessible = { query: async () => assert.fail('Never query'), connect: async () => assert.fail('Never connect') } as unknown as pg.Pool;
  const privacy = new TelegramPrivacy(inaccessible, key);
  const callbackData = 'erase:abcdefghijklmnopqrstuv';
  await assert.rejects(privacy.begin({ ...event(), provenance: 'forwarded' }), /direct private/);
  await assert.rejects(privacy.begin(event(sender, '1', { kind: 'text', text: 'delete-my-data' })), /direct private/);
  assert.equal(await privacy.erase({ ...confirmation(sender, callbackData), chatId: '-1001234' }, callbackData, '1'), false);
  assert.equal(await privacy.erase(confirmation(sender, callbackData), callbackData + 'A', '1'), false);
  assert.equal(await privacy.erase(confirmation(sender, callbackData), callbackData, '9223372036854775808'), false);
});

function lookup(purpose: string, parts: string[]): string {
  const digestKey = Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
  return createHmac('sha256', digestKey).update(JSON.stringify(parts)).digest('hex');
}

async function seed(pool: pg.Pool, identity: typeof sender): Promise<void> {
  const { accountId, senderId } = identity;
  const oauth = lookup('brAIn Notion OAuth indexing v1', ['telegram', accountId, senderId]);
  const google = lookup('brAIn Google OAuth indexing v1', ['telegram', accountId, senderId]);
  const usage = lookup('brAIn usage owner v1', ['telegram', accountId, senderId]);
  const profile = lookup('brAIn profile owner v1', [accountId, senderId]);
  const subject = privacySubject(key, 'telegram', accountId, senderId);
  const workspaceScoped = ['telegram', JSON.stringify([accountId, 'workspace']), senderId, senderId];
  const actionOwner = lookup('brAIn action owner v1', workspaceScoped);
  const clarificationOwner = lookup('brAIn clarification owner v1', workspaceScoped);
  const synthetic = Buffer.from('ciphertext fixture');
  await pool.query('INSERT INTO notion_connections (owner_key, sealed_credentials) VALUES ($1,$2)', [oauth, synthetic]);
  await pool.query('INSERT INTO notion_connection_resources (owner_key, resource_key) VALUES ($1,$2)', [oauth, oauth]);
  await pool.query(`INSERT INTO notion_oauth_links (owner_key, state_hash, stage, sealed_payload, expires_at)
    VALUES ($1,$1,'awaiting_oauth',$2,statement_timestamp()+interval '3 minutes')`, [oauth, synthetic]);
  await pool.query('INSERT INTO google_connections (owner_key,binding,sealed_credentials) VALUES ($1,$1,$2)', [google, synthetic]);
  await pool.query(`INSERT INTO google_oauth_links (owner_key,state_hash,stage,sealed_payload,expires_at)
    VALUES ($1,$1,'awaiting_oauth',$2,statement_timestamp()+interval '3 minutes')`, [google, synthetic]);
  await pool.query("INSERT INTO google_creates (binding,kind,operation_key,sealed_result) VALUES ($1,'note','test-mirror',$2)", [google, synthetic]);
  const notes = new SecondBrain(pool, key);
  await notes.setStyle(subject, 'polished');
  await notes.create(subject, 'privacy-seed', {
    title: 'Private note', source: 'Um, private thought.', body: 'Private thought.', mode: 'clean', format: 'text',
  });
  await pool.query('INSERT INTO telegram_profiles (owner_key, settings) VALUES ($1,$2)', [profile, { timezone: 'Asia/Almaty' }]);
  await pool.query('INSERT INTO notion_actions (id,owner_key,source_key,encrypted_action,subject_key) VALUES ($1,$2,$2,$3,$4)',
    [randomUUID(), actionOwner, synthetic, subject]);
  await new ConversationMemory(pool, key).save({ ...event(identity), accountId: JSON.stringify([accountId, 'workspace']), subjectKey: subject },
    'Synthetic private conversation', 'Synthetic assistant response');
  await pool.query(`INSERT INTO pending_clarifications (owner_key,request_key,payload,expires_at,subject_key)
    VALUES ($1,$1,$2,statement_timestamp()+interval '3 minutes',$3)`, [clarificationOwner, synthetic, subject]);
  await pool.query(`INSERT INTO model_usage (owner_key,model,input_tokens,output_tokens,thinking_tokens,total_tokens)
    VALUES ($1,'gemini-fixture',1,1,0,2)`, [usage]);
  await pool.query(`INSERT INTO model_request_limits (owner_key,minute_bucket,attempts) VALUES ($1,statement_timestamp(),1)`, [usage]);
  await pool.query(`INSERT INTO reminder_deliveries (delivery_key,kind,state,attempts,updated_at,expires_at,subject_key)
    VALUES ($1,'briefing','sent',1,statement_timestamp(),statement_timestamp(),$1)`, [subject]);
}

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native erasure consumes one live confirmation and removes only the subject across all stores', async () => {
    const schema = `test_telegram_privacy_${randomUUID().replaceAll('-', '')}`;
    const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await schemaOwner.query(`CREATE SCHEMA ${schema}`);
      const migrations = new URL('../../migrations/', import.meta.url);
      for (const name of (await readdir(migrations)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort()) {
        await pool.query(await readFile(new URL(name, migrations), 'utf8'));
      }
      await seed(pool, sender);
      await seed(pool, other);
      await seed(pool, separateBot);
      const privacy = new TelegramPrivacy(pool, key);
      const inbox = new Inbox(pool, key);
      await inbox.enqueue(event());
      const { id: requestId, leaseId } = (await inbox.claim())!;
      await inbox.complete(requestId, leaseId);
      const issued = await privacy.begin(event());
      const approved = confirmation(sender, issued.data);
      await inbox.enqueue(approved);
      const job = (await inbox.claim())!;
      assert.equal(job.event.eventId, approved.eventId);
      await inbox.enqueue(event(sender, '3', { kind: 'text', text: 'Synthetic queued request' }));
      await inbox.enqueue(confirmation(other, issued.data, '4'));
      await inbox.enqueue(confirmation(separateBot, issued.data, '5'));
      const wrongSender = (await inbox.claim({ provider: 'telegram', accountId: sender.accountId }))!;
      const wrongAccount = (await inbox.claim({ provider: 'telegram', accountId: separateBot.accountId }))!;
      assert.equal(await privacy.erase(wrongSender.event, issued.data, wrongSender.id), false);
      assert.equal(await privacy.erase(wrongAccount.event, issued.data, wrongAccount.id), false);
      assert.equal(await privacy.erase(approved, issued.data, requestId), false);
      assert.equal(await privacy.hasErased(sender), false);

      const results = await Promise.all([privacy.erase(approved, issued.data, job.id), privacy.erase(approved, issued.data, job.id)]);
      assert.deepEqual(results.sort(), [false, true]);
      assert.equal(await privacy.hasErased(sender), true);
      assert.equal(await privacy.hasErased(other), false);
      assert.equal(await privacy.hasErased(separateBot), false);
      const cursor = await pool.query('SELECT event_id FROM ingress_inbox ORDER BY event_id');
      assert.deepEqual(cursor.rows.map(({ event_id }) => event_id), ['2', '4', '5']);
      for (const table of ['notion_actions', 'pending_clarifications', 'conversation_memory', 'model_usage', 'model_request_limits', 'telegram_profiles',
        'notion_connections', 'notion_connection_resources', 'notion_oauth_links', 'reminder_deliveries']) {
        assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount, 2, table);
      }
      const keptGoogleOwners = [other, separateBot]
        .map(({ accountId, senderId }) => lookup('brAIn Google OAuth indexing v1', ['telegram', accountId, senderId])).sort();
      for (const [table, column] of [['google_connections', 'owner_key'], ['google_oauth_links', 'owner_key'], ['google_creates', 'binding']]) {
        const rows = (await pool.query(`SELECT ${column} AS owner FROM ${table} ORDER BY ${column}`)).rows;
        assert.deepEqual(rows.map(({ owner }) => owner), keptGoogleOwners, table);
      }
      const keptNoteSubjects = [other, separateBot]
        .map(({ accountId, senderId }) => privacySubject(key, 'telegram', accountId, senderId)).sort();
      for (const table of ['second_brain_notes', 'second_brain_preferences']) {
        const rows = (await pool.query(`SELECT subject_key FROM ${table} ORDER BY subject_key`)).rows;
        assert.deepEqual(rows.map(({ subject_key }) => subject_key), keptNoteSubjects, table);
      }
      assert.equal((await pool.query('SELECT * FROM telegram_erasure_confirmations')).rowCount, 0);
      assert.deepEqual((await pool.query('SELECT subject_key FROM telegram_erased_subjects')).rows,
        [{ subject_key: privacySubject(key, 'telegram', sender.accountId, sender.senderId) }]);
      assert.ok((await privacy.erasedAt(sender)) instanceof Date);

      await inbox.complete(job.id, job.leaseId);
      await privacy.begin(event());
      await pool.query("UPDATE telegram_erasure_confirmations SET expires_at = statement_timestamp() - interval '1 second'");
      await privacy.purge();
      assert.equal((await pool.query('SELECT * FROM telegram_erasure_confirmations')).rowCount, 0);
    } finally {
      await pool.end();
      await schemaOwner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await schemaOwner.end();
    }
  });
}
