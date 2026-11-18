import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { ConversationMemory } from '../src/conversation-memory.js';

type Row = {
  owner_key: string;
  event_key: string;
  sealed_exchange: Buffer;
  received_at: string;
  stored_at: number;
  expires_at: number;
  subject_key: string | null;
};

class MemoryDatabase {
  readonly rows: Row[] = [];
  readonly statements: string[] = [];
  now = Date.parse('2026-11-17T12:00:00Z');

  async query(sql: string, values: unknown[] = []) {
    this.statements.push(sql);
    const [owner, request, sealed, receivedAt, subject] = values;
    if (sql.includes('INSERT INTO conversation_memory')) {
      assert.match(sql, /ON CONFLICT \(owner_key, event_key\) DO NOTHING/u);
      if (!this.rows.some((row) => row.owner_key === owner && row.event_key === request)) {
        this.rows.push({ owner_key: String(owner), event_key: String(request), sealed_exchange: Buffer.from(sealed as Buffer),
          received_at: String(receivedAt), stored_at: this.now, expires_at: this.now + 86_400_000,
          subject_key: subject as string | null });
      }
      return { rows: [] };
    }
    if (sql.startsWith('DELETE FROM conversation_memory')) {
      assert.match(sql, /expires_at <= statement_timestamp\(\)/u);
      for (let i = this.rows.length - 1; i >= 0; i--) {
        if (this.rows[i]!.expires_at <= this.now) this.rows.splice(i, 1);
      }
      return { rows: [] };
    }
    assert.match(sql, /owner_key = \$1 AND event_key <> \$2 AND expires_at > statement_timestamp\(\)/u);
    assert.match(sql, /ORDER BY received_at DESC, stored_at DESC, event_key DESC LIMIT 6/u);
    assert.match(sql, /ORDER BY received_at, stored_at, event_key/u);
    const chronological = (left: Row, right: Row) => Date.parse(left.received_at) - Date.parse(right.received_at)
      || left.stored_at - right.stored_at || left.event_key.localeCompare(right.event_key);
    const selected = this.rows.filter((row) => row.owner_key === owner && row.event_key !== request && row.expires_at > this.now)
      .sort((left, right) => -chronological(left, right)).slice(0, 6).sort(chronological);
    return { rows: selected.map((row) => ({ event_key: row.event_key, sealed_exchange: Buffer.from(row.sealed_exchange) })) };
  }

  pool(): Pool { return this as unknown as Pool; }
}

const key = Buffer.alloc(32, 71);
const event: ChannelEvent = { provider: 'telegram', accountId: 'account', chatId: 'private-chat', senderId: 'sender',
  eventId: 'event-1', receivedAt: '2026-11-17T11:00:00.000Z', provenance: 'direct',
  input: { kind: 'text', text: 'The raw input must not be copied automatically.' }, subjectKey: 'privacy-subject' };
const next = { ...event, eventId: 'event-2' };

test('exchanges are scoped by provider, account, workspace, chat and sender with no plaintext content keys', async () => {
  const db = new MemoryDatabase();
  const store = new ConversationMemory(db.pool(), key);
  await store.save(event, 'Private meeting topic', 'Saved your private topic');
  assert.deepEqual(await store.recent(next), [
    { role: 'user', text: 'Private meeting topic', receivedAt: event.receivedAt },
    { role: 'assistant', text: 'Saved your private topic', receivedAt: event.receivedAt },
  ]);
  assert.deepEqual(await store.recent(event), []);
  for (const changed of [
    { provider: 'whatsapp' as const }, { accountId: 'other-account' }, { accountId: JSON.stringify(['account', 'new-workspace']) },
    { chatId: 'other-chat' }, { senderId: 'other-sender' },
  ]) {
    assert.deepEqual(await store.recent({ ...next, ...changed }), []);
  }
  const row = db.rows[0]!;
  assert.match(row.owner_key, /^[a-f0-9]{64}$/u);
  assert.match(row.event_key, /^[a-f0-9]{64}$/u);
  assert.equal(row.subject_key, event.subjectKey);
  assert.equal(row.sealed_exchange.includes('Private meeting topic'), false);
  assert.equal(row.sealed_exchange.includes('Saved your private topic'), false);
  assert.equal(JSON.stringify(row).includes(event.input.kind === 'text' ? event.input.text : 'unexpected'), false);
});

test('replaying an exchange cannot replace its text, reset storage time or extend retention', async () => {
  const db = new MemoryDatabase();
  const store = new ConversationMemory(db.pool(), key);
  await store.save(event, 'Original user', 'Original assistant');
  const original = structuredClone(db.rows[0]);
  db.now += 60_000;
  await Promise.all([store.save(event, 'Replacement user', 'Replacement assistant'), store.save(event, 'Third user', 'Third assistant')]);
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0]!.stored_at, original!.stored_at);
  assert.equal(db.rows[0]!.expires_at, original!.expires_at);
  assert.equal((await store.recent(next))[0]!.text, 'Original user');
});

test('recent returns at most six prior exchanges in chronological order and expiry never exposes old text', async () => {
  const db = new MemoryDatabase();
  const store = new ConversationMemory(db.pool(), key);
  for (let i = 8; i >= 1; i--) {
    await store.save({ ...event, eventId: String(i), receivedAt: new Date(Date.parse(event.receivedAt) + i * 1000).toISOString() },
      'user ' + i, 'assistant ' + i);
  }
  const recent = await store.recent({ ...next, eventId: '99' });
  assert.equal(recent.length, 12);
  assert.deepEqual(recent.filter(({ role }) => role === 'user').map(({ text }) => text),
    ['user 3', 'user 4', 'user 5', 'user 6', 'user 7', 'user 8']);
  const excluding = await store.recent({ ...event, eventId: '8' });
  assert.equal(excluding.at(-1)!.text, 'assistant 7');
  db.now += 86_400_000;
  assert.deepEqual(await store.recent(next), []);
  await store.purge();
  assert.equal(db.rows.length, 0);
});

test('text bounds do not split Unicode pairs and an empty exchange is omitted', async () => {
  const db = new MemoryDatabase();
  const store = new ConversationMemory(db.pool(), key);
  await store.save(event, 'u'.repeat(1999) + '😀end', 'r'.repeat(1799) + '😀end');
  const recent = await store.recent(next);
  assert.equal(recent[0]!.text, 'u'.repeat(1999));
  assert.equal(recent[1]!.text, 'r'.repeat(1799));
  await store.save({ ...event, eventId: 'empty' }, '', 'Ignored reply');
  await store.save({ ...event, eventId: 'blank' }, 'User text', ' ');
  assert.equal(db.rows.length, 1);
});

test('ciphertext corruption, cross-event replacement and an incorrect encryption key all fail authentication', async () => {
  for (const tamper of ['ciphertext', 'event', 'key']) {
    const db = new MemoryDatabase();
    const store = new ConversationMemory(db.pool(), key);
    await store.save(event, 'Confidential source text', 'Assistant result');
    if (tamper === 'ciphertext') db.rows[0]!.sealed_exchange[28]! ^= 1;
    if (tamper === 'event') db.rows[0]!.event_key = '0'.repeat(64);
    const reader = tamper === 'key' ? new ConversationMemory(db.pool(), Buffer.alloc(32, 72)) : store;
    if (tamper === 'key') {
      // Simulate a row substituted under the new owner's index, so AEAD must still reject it.
      const ownDb = new MemoryDatabase();
      await new ConversationMemory(ownDb.pool(), Buffer.alloc(32, 72)).save(event, 'Other user', 'Other assistant');
      db.rows[0]!.owner_key = ownDb.rows[0]!.owner_key;
    }
    await assert.rejects(reader.recent(next), /^Error: Conversation memory could not be read\.$/u);
  }
});
