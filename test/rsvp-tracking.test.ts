import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleEventRsvp } from '../src/google-api.js';
import { nextPollDelayMs, pollRsvps, rsvpNotification, rsvpRescheduleCommand, RsvpStore, whenPhrase,
  type RsvpPayload, type RsvpWatch } from '../src/rsvp-tracking.js';

const identity = { accountId: 'rsvp-bot', senderId: '501' };
const id = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const start = '2026-11-27T10:00:00.000Z'; // Friday 15:00 in Asia/Almaty
const end = '2026-11-27T10:30:00.000Z';
const base: RsvpPayload = { kind: 'group', meetingId: id, eventId: 'event-1', binding: 'binding-1', title: 'Sync', timezone: 'Asia/Almaty',
  start, end, attendees: [
    { email: 'aidar@example.com', label: 'Aidar', status: 'needsAction' },
    { email: 'dinara@example.com', label: 'Dinara', status: 'needsAction' } ] };
const minute = 60_000;

/** In-memory stand-in for the table, with the same claim and version rules. */
function memoryStore(initial: RsvpPayload = base) {
  let row = { ...initial, id, version: 1, step: 0, failures: 0, done: false, nextAt: 0 };
  return {
    row: () => row,
    claimDue: async (_identity: unknown, now: Date): Promise<RsvpWatch[]> => {
      if (row.done || row.nextAt > now.getTime()) return [];
      row = { ...row, version: row.version + 1, nextAt: now.getTime() + 5 * minute };
      const { done: _d, nextAt: _n, ...watch } = row;
      return [JSON.parse(JSON.stringify(watch)) as RsvpWatch];
    },
    record: async (_identity: unknown, watch: RsvpWatch, outcome: { payload: RsvpPayload; done: boolean; step: number; failures: number; nextAt: Date }) => {
      if (watch.version !== row.version) return false;
      row = { ...row, ...outcome.payload, version: row.version + 1, step: outcome.step, failures: outcome.failures, done: outcome.done,
        nextAt: outcome.nextAt.getTime() };
      return true;
    },
  };
}

function harness(answers: Array<GoogleEventRsvp | Error>, store = memoryStore()) {
  const sent: Array<{ text: string; buttons?: Array<{ text: string; data: string }> }> = [];
  let reads = 0;
  let failSend = false;
  const run = (at: string) => pollRsvps({
    store, identity, language: 'ru', now: () => new Date(at), canSend: async () => true,
    google: async () => ({ binding: 'binding-1', readEventRsvp: async () => {
      const answer = answers[Math.min(reads++, answers.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return answer;
    } }),
    send: async (reply) => { if (failSend) throw new Error('telegram down'); sent.push(reply); },
  });
  return { store, sent, run, reads: () => reads, failSend: (value: boolean) => { failSend = value; } };
}

const active = (...attendees: Array<[string, 'accepted' | 'declined' | 'tentative' | 'needsAction', string?]>): GoogleEventRsvp => ({
  state: 'active', start, end, attendees: attendees.map(([email, status, name]) => ({ email, status, ...(name ? { name } : {}) })) });

test('a changed answer produces exactly one assistant-style message and repeated polls stay silent', async () => {
  const h = harness([
    active(['aidar@example.com', 'accepted', 'Айдар'], ['dinara@example.com', 'needsAction']),
    active(['aidar@example.com', 'accepted', 'Айдар'], ['dinara@example.com', 'needsAction']),
    active(['aidar@example.com', 'accepted', 'Айдар'], ['dinara@example.com', 'needsAction']),
  ]);
  assert.equal(await h.run('2026-11-23T08:00:00Z'), 1);
  assert.deepEqual(h.sent.map(({ text }) => text), ['Айдар принял(а) приглашение на пятницу 15:00']);
  // Not due yet right after a poll, and later polls with the same answers say nothing.
  assert.equal(await h.run('2026-11-23T08:01:00Z'), 0);
  assert.equal(await h.run('2026-11-23T09:00:00Z'), 0);
  assert.equal(await h.run('2026-11-23T20:00:00Z'), 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.row().attendees[0]!.status, 'accepted');
});

test('a decline names the person, offers another time and carries the reschedule button; later changes notify again', async () => {
  const h = harness([
    active(['aidar@example.com', 'accepted'], ['dinara@example.com', 'declined']),
    active(['aidar@example.com', 'tentative'], ['dinara@example.com', 'declined']),
  ]);
  assert.equal(await h.run('2026-11-23T08:00:00Z'), 2);
  assert.equal(h.sent[0]!.text, 'Aidar принял(а) приглашение на пятницу 15:00');
  assert.equal(h.sent[1]!.text, 'Dinara отклонил(а) приглашение на пятницу 15:00. Подобрать другое время?');
  assert.deepEqual(h.sent[1]!.buttons, [{ text: 'Подобрать другое время', data: `rv:${id}` }]);
  assert.equal(h.sent[0]!.buttons, undefined);
  assert.equal(await h.run('2026-11-23T12:00:00Z'), 1);
  assert.match(h.sent[2]!.text, /Aidar ответил\(а\) «возможно»/u);
  assert.equal(rsvpNotification({ ...base, id }, { email: 'a@x.com', name: 'Aidar', status: 'accepted' }, 'en', new Date('2026-11-23T00:00:00Z')).text,
    'Aidar accepted the invitation for Friday 15:00');
});

test('a failed send is retried at the next poll and then sent once; a reset to needsAction is silent', async () => {
  const h = harness([active(['aidar@example.com', 'accepted']), active(['aidar@example.com', 'accepted']),
    active(['aidar@example.com', 'needsAction'])]);
  h.failSend(true);
  assert.equal(await h.run('2026-11-23T08:00:00Z'), 0);
  assert.equal(h.store.row().failures, 1);
  assert.equal(h.store.row().attendees[0]!.status, 'needsAction');
  h.failSend(false);
  assert.equal(await h.run('2026-11-23T08:20:00Z'), 1);
  assert.equal(await h.run('2026-11-23T14:00:00Z'), 0);
  assert.equal(h.sent.length, 1);
});

test('polling stops when the event is over, cancelled, gone, or the calendar account changed', async () => {
  const over = harness([active(['aidar@example.com', 'accepted'])]);
  assert.equal(await over.run('2026-11-27T10:31:00Z'), 0);
  assert.equal(over.reads(), 0);
  assert.equal(over.store.row().done, true);

  for (const answer of [{ state: 'cancelled' as const }, { state: 'gone' as const }]) {
    const h = harness([answer]);
    assert.equal(await h.run('2026-11-23T08:00:00Z'), 0);
    assert.equal(h.store.row().done, true);
    assert.equal(await h.run('2026-11-23T20:00:00Z'), 0);
    assert.equal(h.reads(), 1);
  }

  const moved = memoryStore();
  let reads = 0;
  await pollRsvps({ store: moved, identity, language: 'ru', now: () => new Date('2026-11-23T08:00:00Z'), canSend: async () => true,
    google: async () => ({ binding: 'another-account', readEventRsvp: async () => { reads++; return { state: 'gone' }; } }), send: async () => {} });
  assert.equal(reads, 0);
  assert.equal(moved.row().done, true);
});

test('Google errors back off exponentially, quiet polls back off along the ladder, and the last day is polled more often', async () => {
  const h = harness([new GoogleApiError(503)]);
  await h.run('2026-11-23T08:00:00Z');
  await h.run('2026-11-23T08:05:00Z');
  assert.equal(h.store.row().failures, 2);
  assert.equal(h.store.row().nextAt, Date.parse('2026-11-23T08:05:00Z') + 10 * minute);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 9].map((step) => nextPollDelayMs(step, Date.parse(start), 0) / minute), [10, 15, 30, 60, 120, 240, 360, 360]);
  assert.equal(nextPollDelayMs(6, Date.parse(start), Date.parse(start) - 3 * 3600_000), 30 * minute);
  assert.equal(nextPollDelayMs(0, 0, 0, 20), 360 * minute);
});

test('the answer time is shown in the event’s own zone and an untrusted display name is cleaned', () => {
  assert.equal(whenPhrase(start, 'Asia/Almaty', 'ru', new Date('2026-11-23T00:00:00Z')), 'пятницу 15:00');
  assert.equal(whenPhrase(start, 'America/New_York', 'en', new Date('2026-11-23T00:00:00Z')), 'Friday 05:00');
  assert.equal(whenPhrase(start, 'Asia/Almaty', 'ru', new Date('2026-10-01T00:00:00Z')), 'пятницу 27.11 15:00');
  const text = rsvpNotification({ ...base, id }, { email: 'a@x.com', name: 'Aidar\n<b>/start</b>', status: 'accepted' }, 'ru', new Date('2026-11-23T00:00:00Z')).text;
  assert.equal(text, 'Aidar<b>/start</b> принял(а) приглашение на пятницу 15:00'.replace(/[<>/]/gu, ''));
});

function button(data: string): ChannelEvent {
  return { provider: 'telegram', accountId: identity.accountId, eventId: '9', receivedAt: '2026-11-23T08:00:00Z', chatId: identity.senderId,
    senderId: identity.senderId, provenance: 'direct', input: { kind: 'decision', callbackId: 'cb', data } };
}

test('the decline button reuses the existing move command for that meeting and only answers its owner in private', async () => {
  const watch: RsvpWatch = { ...base, id, version: 1, step: 0, failures: 0 };
  const options = { store: { get: async (who: { senderId: string }, wanted: string) => who.senderId === identity.senderId && wanted === id ? watch : null },
    checkLease: async () => {}, isActive: async () => true, language: async () => 'ru' as const,
    suggest: async () => [{ date: '2026-11-25', time: '09:00' }] };
  const reply = await rsvpRescheduleCommand(button(`rv:${id}`), options);
  assert.match(reply?.text ?? '', new RegExp(`/meet_group_move ${id} 2026-11-25 09:00`, 'u'));
  const single = await rsvpRescheduleCommand(button(`rv:${id}`), { ...options,
    store: { get: async () => ({ ...watch, kind: 'single' as const }) }, suggest: async () => [] });
  assert.match(single?.text ?? '', new RegExp(`${tap('meet_move', id)}`, 'u'));
  assert.equal(await rsvpRescheduleCommand({ ...button(`rv:${id}`), senderId: '502', chatId: '502' }, options).then((r) => r?.text), 'Эта встреча больше не отслеживается. Перенеси её обычной командой.');
  assert.equal(await rsvpRescheduleCommand({ ...button(`rv:${id}`), chatId: '-100' }, options), null);
  assert.equal(await rsvpRescheduleCommand({ ...button(`rv:${id}`), provenance: 'forwarded' }, options), null);
  assert.equal(await rsvpRescheduleCommand(button('mv:abc'), options), null);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('the table stores sealed, owner-scoped watches, claims them once and purges old ones', async () => {
    const schema = `test_rsvp_${randomUUID().replaceAll('-', '')}`;
    const db = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await db.query(`CREATE SCHEMA ${schema}`);
      const migration = await readFile(new URL('../../migrations/051_calendar_rsvp_watches.sql', import.meta.url), 'utf8');
      await pool.query(migration);
      await pool.query(migration);
      const store = new RsvpStore(pool, Buffer.alloc(32, 5));
      const at = new Date('2026-11-23T08:00:00Z');
      const { attendees: _a, ...input } = base;
      const watchId = await store.watch(identity, { ...input, emails: ['Aidar@Example.com', 'dinara@example.com'] }, at);
      assert.ok(watchId);
      assert.equal(await store.watch(identity, { ...input, end: '2026-11-01T00:00:00Z', emails: ['x@example.com'] }, at), null);
      const { rows: [row] } = await pool.query<{ sealed_payload: Buffer }>('SELECT sealed_payload FROM calendar_rsvp_watches');
      assert.equal(row!.sealed_payload.includes(Buffer.from('example.com')), false);
      assert.equal(await store.get({ ...identity, senderId: '502' }, watchId!), null);
      assert.deepEqual(await store.claimDue(identity, at), []);
      const later = new Date(at.getTime() + 11 * minute);
      const [claimed] = await store.claimDue(identity, later);
      assert.equal(claimed?.attendees[0]?.email, 'aidar@example.com');
      assert.deepEqual(await store.claimDue(identity, later), []);
      assert.equal(await store.record(identity, { ...claimed!, version: claimed!.version - 1 }, { payload: claimed!, done: false, step: 1, failures: 0, nextAt: later }), false);
      const refreshed = await store.get(identity, watchId!);
      assert.equal(await store.record(identity, refreshed!, { payload: { ...refreshed!, attendees: refreshed!.attendees.map((p) => ({ ...p, status: 'accepted' as const })) },
        done: true, step: 1, failures: 0, nextAt: later }), true);
      assert.deepEqual(await store.claimDue(identity, new Date(later.getTime() + 999 * minute)), []);
      // Re-registering keeps already-notified statuses for the same event.
      await store.watch(identity, { ...input, emails: ['aidar@example.com'] }, at);
      assert.equal((await store.get(identity, watchId!))?.attendees[0]?.status, 'accepted');
      assert.equal(await store.purge(new Date('2026-12-30T00:00:00Z')), 1);
    } finally {
      await pool.end();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
  });
}
