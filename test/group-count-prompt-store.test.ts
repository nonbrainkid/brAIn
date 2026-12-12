import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { ClarificationStore, type GroupGuestCountPrompt } from '../src/clarifications.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('group guest-count prompts are private, expire and accept only one reply event', { skip: !nativeUrl }, async () => {
  const schema = `test_group_count_prompt_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  const store = new ClarificationStore(pool, Buffer.alloc(32, 9));
  const subjectKey = 'group-prompt-subject';
  const source: ChannelEvent = {
    provider: 'telegram', accountId: 'fixture-account', chatId: '300', senderId: '300',
    subjectKey, eventId: '900:40', receivedAt: '2026-12-01T18:59:55.000Z', provenance: 'direct',
    input: { kind: 'text', text: 'Find slots for a group meeting tomorrow from 14:00 to 17:00 for 30 minutes' },
  };
  const prompt: GroupGuestCountPrompt = {
    sourceEventId: source.eventId, window: '2026-12-03 14:00-17:00 30 Private Expo review',
    timezone: 'Asia/Almaty', language: 'en',
  };
  const messageId = 151;
  const reply: ChannelEvent = {
    ...source, eventId: '900:41', receivedAt: '2026-12-01T19:00:05.000Z',
    groupGuestCountPromptMessageId: messageId, input: { kind: 'text', text: 'трое' },
  };
  const decision: ChannelEvent['input'] = { kind: 'decision', callbackId: 'fixture', data: 'fixture' };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const migration of ['002_actions', '004_reminders', '008_clarifications', '010_privacy']) {
      await pool.query(await readFile(`migrations/${migration}.sql`, 'utf8'));
    }

    for (const variation of [{ subjectKey: undefined }, { chatId: '301' }, { provider: 'whatsapp' },
      { provenance: 'forwarded' }, { eventId: '40' }, { receivedAt: 'invalid' }, { input: decision }] satisfies Partial<ChannelEvent>[]) {
      const invalid = { ...source, ...variation };
      await store.saveGroupGuestCountPrompt(invalid, messageId, { ...prompt, sourceEventId: invalid.eventId });
    }
    await store.saveGroupGuestCountPrompt(source, 0, prompt);
    await store.saveGroupGuestCountPrompt(source, messageId, { ...prompt, sourceEventId: '900:50' });
    assert.equal((await pool.query('SELECT 1 FROM pending_clarifications')).rowCount, 0);

    await store.saveGroupGuestCountPrompt(source, messageId, prompt);
    await store.saveGroupGuestCountPrompt(source, messageId, { ...prompt, window: 'replacement' });
    const { rows: [saved] } = await pool.query<{ payload: Buffer; request_key: string; expires_at: Date }>(
      'SELECT payload, request_key, expires_at FROM pending_clarifications');
    assert.ok(saved);
    assert.match(saved.request_key, /^gp:[0-9a-f]{64}$/u);
    assert.equal(saved.payload.includes(prompt.window), false);
    assert.ok(saved.expires_at.getTime() - Date.now() > 9 * 60_000);
    assert.equal(await store.claim(reply), null);
    assert.equal(await store.claimNoteWorkPrompt({ ...reply, noteWorkPromptMessageId: messageId }), null);

    for (const variation of [{ groupGuestCountPromptMessageId: undefined }, { groupGuestCountPromptMessageId: messageId + 1 },
      { accountId: 'other-account' }, { subjectKey: 'other-subject' }, { chatId: '301' }, { chatId: '301', senderId: '301' },
      { eventId: '901:41' }, { eventId: '41' }, { provider: 'whatsapp' }, { provenance: 'forwarded' },
      { input: decision }] satisfies Partial<ChannelEvent>[]) {
      assert.equal(await store.readGroupGuestCountPrompt({ ...reply, ...variation }), null);
      assert.equal(await store.claimGroupGuestCountPrompt({ ...reply, ...variation }), null);
    }
    const invalidAnswer: ChannelEvent = { ...reply, eventId: '900:42', input: { kind: 'text', text: 'two or three' } };
    assert.deepEqual(await store.readGroupGuestCountPrompt(invalidAnswer), prompt);
    const voiceReply: ChannelEvent = { ...reply, eventId: '900:43', input: { kind: 'voice', fileId: 'fixture', durationSeconds: 2 } };
    assert.deepEqual(await store.readGroupGuestCountPrompt(voiceReply), prompt);
    assert.equal(await store.claimGroupGuestCountPrompt(voiceReply), null);

    const competingReply: ChannelEvent = { ...reply, eventId: '900:44', input: { kind: 'text', text: 'four' } };
    const [first, second] = await Promise.all([
      store.claimGroupGuestCountPrompt(reply), store.claimGroupGuestCountPrompt(competingReply),
    ]);
    assert.ok(Boolean(first) !== Boolean(second));
    const winner = first ? reply : competingReply;
    const loser = first ? competingReply : reply;
    assert.deepEqual(await store.claimGroupGuestCountPrompt(winner), prompt);
    assert.deepEqual(await store.readGroupGuestCountPrompt(winner), prompt);
    assert.equal(await store.claimGroupGuestCountPrompt(loser), null);
    assert.equal(await store.readGroupGuestCountPrompt(loser), null);

    const genericEvent = { ...source, eventId: '900:45' };
    await store.save(genericEvent, 'What day?');
    await pool.query("UPDATE pending_clarifications SET expires_at = statement_timestamp() - interval '1 second' WHERE request_key LIKE 'gp:%'");
    assert.equal(await store.readGroupGuestCountPrompt(winner), null);
    assert.equal(await store.claimGroupGuestCountPrompt(winner), null);
    await store.purge();
    assert.equal((await store.claim(genericEvent))?.question, 'What day?');

    await pool.query('INSERT INTO telegram_erased_subjects (subject_key, erased_at) VALUES ($1, $2)', [subjectKey, source.receivedAt]);
    await store.saveGroupGuestCountPrompt(source, messageId, prompt);
    assert.equal(await store.readGroupGuestCountPrompt(reply), null);
    assert.equal((await pool.query("SELECT 1 FROM pending_clarifications WHERE request_key LIKE 'gp:%'")).rowCount, 0);
    const freshSource = { ...source, eventId: '900:46', receivedAt: reply.receivedAt };
    await store.saveGroupGuestCountPrompt(freshSource, messageId + 1, { ...prompt, sourceEventId: freshSource.eventId });
    assert.equal((await store.claimGroupGuestCountPrompt({ ...reply, eventId: '900:47',
      groupGuestCountPromptMessageId: messageId + 1 }))?.sourceEventId, freshSource.eventId);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  }
});
