import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteCommand } from '../src/assistant-notes.js';
import type { ChannelEvent } from '../src/channels.js';
import { noteWorkEntries, noteWorkUsage, parseNoteWork, type NoteWorkPlan } from '../src/note-work-command.js';
import type { SecondBrainNote } from '../src/second-brain.js';

const noteId = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const receivedAt = '2026-11-25T08:00:00.000Z';
const title = '«Айдана — café» / [Expo] 👩‍💻 + үш слайд';
const request = `/note-work ${noteId} | ${title} | 2026-12-04 | 2026-12-03 16:00–17:35`;

function message(text: string, overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'test', eventId: 'msg-1', receivedAt, chatId: '10', senderId: '10',
    provenance: 'direct', input: { kind: 'text', text }, ...overrides };
}

function plan(text = request): NoteWorkPlan {
  const parsed = parseNoteWork(message(text));
  assert.ok(parsed?.kind === 'plan');
  return parsed;
}

test('the note work command keeps the authored multilingual title, date, and complete local block', () => {
  const parsed = plan(request.replace('/note-work ', '/NOTE-WORK@testBot  ')
    .replace(noteId, noteId.toUpperCase()).replace('16:00–17:35', '16:00 — 17:35'));
  assert.deepEqual(parsed, { kind: 'plan', noteId, title, dueDay: '2026-12-04', blockDay: '2026-12-03',
    startClock: '16:00', endClock: '17:35' });
  assert.deepEqual(noteWorkEntries(parsed, 'Asia/Almaty', new Date(receivedAt)), [
    { kind: 'task', title, scheduledAt: '2026-12-04', body: null },
    { kind: 'meeting', title, scheduledAt: '2026-12-03T11:00:00.000Z', body: null, durationMinutes: 95, privateEvent: true },
  ]);
});

test('the note work route is private, does not handle a different command, and rejects forwarded instructions', () => {
  for (const other of [
    message('/note-work-remind ' + noteId),
    message('/notes'),
    message(request, { chatId: 'group' }),
    message(request, { provider: 'whatsapp' }),
    message('', { input: { kind: 'voice', fileId: 'fixture', durationSeconds: 10 } }),
    message('', { input: { kind: 'decision', callbackId: 'fixture', data: `n:x:${noteId}` } }),
  ]) assert.equal(parseNoteWork(other), null);
  assert.deepEqual(parseNoteWork(message(request, { provenance: 'forwarded' })), { kind: 'invalid' });

  const button = message('', { input: { kind: 'decision', callbackId: 'fixture', data: `n:w:${noteId}` } });
  assert.deepEqual(parseNoteWork(button), { kind: 'help', noteId });
  assert.deepEqual(parseNoteWork({ ...button, provenance: 'forwarded' }), { kind: 'invalid' });
  assert.equal(parseNoteWork({ ...button, chatId: 'group' }), null);
  assert.match(noteWorkUsage(noteId), new RegExp(`^/note_work ${noteId} \\|`));
  assert.match(noteWorkUsage(), /^\/note_work <ID заметки>/u);
});

test('malformed dates, clocks, titles and fields cannot create a plan', () => {
  for (const invalid of [
    '/note-work',
    request.replace(noteId, 'note'),
    request.replace(title, ''),
    request.replace(title, 'а'.repeat(181)),
    request.replace(title, 'Part one\nPart two'),
    request.replace(title, 'Fake time\u202e'),
    request.replace('2026-12-04', '2026-11-31'),
    request.replace('2026-12-03', '2026-02-29'),
    request.replace('16:00', '24:00'),
    request.replace('17:35', '17:61'),
    request + ' | extra',
  ]) assert.deepEqual(parseNoteWork(message(invalid)), { kind: 'invalid' }, invalid);
});

test('work entries reject a past, zero-length, reversed, or ambiguous local block', () => {
  const ordinary = plan();
  const now = new Date(receivedAt);
  assert.equal(noteWorkEntries(ordinary, 'Asia/Almaty', new Date('2026-12-03T11:00:00.000Z')), null);
  assert.equal(noteWorkEntries({ ...ordinary, endClock: ordinary.startClock }, 'Asia/Almaty', now), null);
  assert.equal(noteWorkEntries({ ...ordinary, endClock: '15:59' }, 'Asia/Almaty', now), null);
  assert.equal(noteWorkEntries({ ...ordinary, dueDay: '2026-02-29' }, 'Asia/Almaty', now), null);
  const newYork = 'America/New_York';
  const earlier = new Date('2026-01-01T00:00:00.000Z');
  assert.equal(noteWorkEntries({ ...ordinary, blockDay: '2026-03-08', startClock: '02:15', endClock: '04:00' }, newYork, earlier), null);
  assert.equal(noteWorkEntries({ ...ordinary, blockDay: '2026-11-01', startClock: '00:30', endClock: '01:30' }, newYork, earlier), null);
  const acrossClockChange = noteWorkEntries({ ...ordinary, blockDay: '2026-11-01', startClock: '00:30', endClock: '02:30' },
    newYork, earlier);
  assert.equal(acrossClockChange?.[1]?.durationMinutes, 180);
});

test('the private saved note card opens work instructions and the original transcript has no work button', async () => {
  const note: SecondBrainNote = { id: noteId, title: 'Project note', body: 'Saved body', source: 'Private source',
    transcript: 'Private recording', mode: 'clean', format: 'audio', receivedAt, lastEditedAt: receivedAt, status: 'open' };
  const unexpected = () => assert.fail('Reading a note card must not write or use the model');
  const store = {
    get: async (owner: string, id: string) => owner === 'owner' && id === noteId ? note : null,
    recall: unexpected, style: unexpected, setStyle: unexpected, correct: unexpected, rewrite: unexpected, setTags: unexpected,
    create: unexpected, findByOperation: unexpected, search: unexpected, update: unexpected, attachDocument: unexpected,
  };
  const options = { store, vault: { store, subject: 'owner' }, checkLease: async () => {}, allowModel: unexpected };
  const reply = await noteCommand(message('/note-show ' + noteId), options);
  const work = reply?.buttons?.find((button) => button.text === 'Задача и рабочий блок');
  assert.equal(work?.data, `n:w:${noteId}`);
  assert.deepEqual(parseNoteWork(message('', { input: { kind: 'decision', callbackId: 'fixture', data: work!.data } })),
    { kind: 'help', noteId });
  assert.ok(!(await noteCommand(message('/note-original ' + noteId), options))?.buttons);
  assert.ok(!(await noteCommand(message('/note-show ' + noteId, { provider: 'whatsapp' }), options))?.buttons);
  assert.ok(!(await noteCommand(message('/note-show ' + noteId), { ...options, vault: { store, subject: 'other' } }))?.buttons);
});
