import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JournalAction } from '../src/action-journal.js';
import type { ConversationTurn, Entry } from '../src/agent-contracts.js';
import { googleFollowupTarget, parseGoogleMeetingFollowup } from '../src/google-meeting-followup.js';

const requestAt = '2026-11-18T12:00:00.000Z';
const currentAt = '2026-11-18T12:04:00.000Z';
const entry: Entry = {
  id: 'gcal:example-grant:example-event', kind: 'meeting', title: 'Демо brAIn', body: null, status: 'open',
  scheduledAt: '2026-11-19T22:00:00.000Z', storageLabel: 'Google Calendar', lastEditedAt: 'test-version',
};
const previousUser: ConversationTurn = {
  role: 'user', text: 'Добавь «Демо brAIn» в Google Calendar.', receivedAt: requestAt,
};

function action(after: Entry = entry, overrides: Partial<JournalAction> = {}): JournalAction {
  return {
    id: 'example-action', ownerKey: 'example-chat', version: 2, approval: 'accepted',
    requestReceivedAt: requestAt, confirmBy: Date.parse(requestAt) + 10 * 60_000,
    mutations: [{ kind: 'create', input: after }], results: [{ stage: 'applied', after }],
    ...overrides,
  };
}

test('short Google meeting follow-ups admit unqualified 24-hour times in Russian, English and Kazakh', () => {
  for (const text of ['Перенеси её на 16:30', 'Сдвинь ее на 16:30!', 'Please reschedule it to 16:30.',
    'Move it to 16:30', 'Оны сағат 16:30-ға ауыстыр.']) {
    assert.deepEqual(parseGoogleMeetingFollowup(text), { hour: 16, minute: 30 }, text);
  }
  assert.deepEqual(parseGoogleMeetingFollowup('Передвинь его на 00:00'), { hour: 0, minute: 0 });
  for (const text of ['«Перенеси её на 16:30»', 'Кто-то сказал: перенеси её на 16:30', 'Не переноси её на 16:30',
    'Move them to 16:30', 'Move it to 4:30 pm', 'Move it to 12:30 UTC', 'Move it to 15:00 tomorrow',
    'Move it to 16:30 then send a message', 'Move it to 24:30', 'Перенеси её на 16:63', 'Move it to 16:30?',
    'Move it to\n16:30', 'Move it two hours later', 'Move Demo to 16:30', '16:30']) {
    assert.equal(parseGoogleMeetingFollowup(text), null, text);
  }
});

test('a clock-only follow-up keeps the local calendar day of the recently applied Google meeting', () => {
  assert.deepEqual(googleFollowupTarget({ hour: 16, minute: 30 }, action(), previousUser, currentAt, 'Asia/Almaty'),
    { before: entry, scheduledAt: '2026-11-20T11:30:00.000Z' });
  assert.deepEqual(googleFollowupTarget({ hour: 16, minute: 30 }, action(), previousUser, currentAt, 'Asia/Kathmandu'),
    { before: entry, scheduledAt: '2026-11-20T10:45:00.000Z' });
});

test('missing or stale provenance, unrelated records and non-applied actions have no target', () => {
  const time = { hour: 16, minute: 30 };
  const run = (latest: JournalAction | undefined, user: ConversationTurn | undefined = previousUser, now = currentAt) =>
    googleFollowupTarget(time, latest, user, now, 'Asia/Almaty');
  assert.equal(run(undefined), null);
  assert.equal(run(action(undefined, { requestReceivedAt: undefined })), null);
  assert.equal(run(action(undefined, { requestReceivedAt: '2026-11-18T12:00:05.000Z' })), null);
  assert.equal(run(action(), { ...previousUser, role: 'assistant' }), null);
  assert.equal(run(action(), { ...previousUser, text: 'Добавь «Демо brAInPlus».' }), null);
  assert.equal(run(action({ ...entry, title: 'Демо: brAIn' })), null);
  assert.equal(run(action(), previousUser, '2026-11-18T12:10:00.001Z'), null);
  assert.equal(run(action(), previousUser, '2026-11-18T11:59:59.000Z'), null);
  assert.equal(run(action(undefined, { approval: 'pending' })), null);
  assert.equal(run(action(undefined, { results: [{ stage: 'undoing', after: entry }] })), null);
  assert.equal(run(action(undefined, { results: [{ stage: 'applied', after: entry }, { stage: 'applied', after: entry }] })), null);
  assert.equal(run(action({ ...entry, status: 'cancelled' })), null);
  assert.equal(run(action({ ...entry, id: 'notion-record-id' })), null);
  assert.equal(run(action({ ...entry, scheduledAt: '2026-11-20' })), null);
  assert.equal(run(action({ ...entry, scheduledAt: '2026-11-18T11:00:00.000Z' })), null);
  assert.equal(run(action({ ...entry, scheduledAt: '2026-11-18T13:00:00.000Z' })), null);
});

test('resolving wall time rejects DST gaps and folds without guessing a new local time', () => {
  const dst = (start: string, now: string, hour: number, minute: number) => {
    const previousAt = new Date(Date.parse(now) - 60_000).toISOString();
    return googleFollowupTarget({ hour, minute }, action({ ...entry, scheduledAt: start }, { requestReceivedAt: previousAt }),
      { ...previousUser, receivedAt: previousAt }, now, 'America/New_York');
  };
  assert.equal(dst('2026-03-08T19:00:00.000Z', '2026-03-08T05:15:00.000Z', 2, 30), null);
  assert.equal(dst('2026-11-01T19:00:00.000Z', '2026-11-01T04:15:00.000Z', 1, 30), null);
  assert.equal(dst('2026-03-08T19:00:00.000Z', '2026-03-08T05:15:00.000Z', 3, 30)?.scheduledAt, '2026-03-08T07:30:00.000Z');
  assert.equal(googleFollowupTarget({ hour: 24, minute: 0 }, action(), previousUser, currentAt, 'Asia/Almaty'), null);
  assert.equal(googleFollowupTarget({ hour: 16, minute: 30 }, action(), previousUser, currentAt, 'Not/ATimezone'), null);
});
