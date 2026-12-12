import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { noteRecallFallback } from '../src/note-recall-fallback.js';
import type { SecondBrainNote } from '../src/second-brain.js';

const now = '2026-11-22T10:00:00Z';
const subject = 'private-owner';

function event(text: string, changes: Partial<ChannelEvent> = {}): ChannelEvent {
  return {
    accountId: 'bot', provider: 'telegram', provenance: 'direct', eventId: '70', receivedAt: now,
    chatId: '42', senderId: '42', input: { kind: 'text', text }, ...changes,
  };
}

function note(id: string, title: string, fields: Partial<SecondBrainNote> = {}): SecondBrainNote {
  return {
    id, title, body: 'Private body text', source: 'Private original text', status: 'open',
    receivedAt: now, lastEditedAt: now, mode: 'clean', format: 'text', ...fields,
  };
}

function localStore(notes: SecondBrainNote[], latest = notes) {
  const calls: string[] = [];
  const store = {
    recall: async (owner: string, query?: string, limit?: number) => {
      assert.equal(owner, subject);
      calls.push(`recall ${query} ${limit}`);
      return notes;
    },
    get: async (owner: string, id: string) => {
      assert.equal(owner, subject);
      calls.push(`get ${id}`);
      return latest.find((entry) => entry.id === id) ?? null;
    },
  };
  return { store, calls, subject, checkAccess: async () => { calls.push('access'); } };
}

test('local note fallback shows up to three current private source links in a Russian lookup', async () => {
  const options = localStore([
    note('unrelated', 'Смета фестиваля'),
    note('one', 'Смета ярмарки\r\nАванс', { body: 'Никогда не выводить это содержимое' }),
    note('two', 'Смета ярмарки'),
    note('three', 'Смета ярмарки и аренда'),
    note('four', 'Смета ярмарки ещё раз'),
  ]);
  const reply = await noteRecallFallback(event('Что я записал про Смету ярмарки?'), options);
  assert.match(reply?.text ?? '', /Смета ярмарки  Аванс\n\/note_show one/u);
  assert.deepEqual(reply?.text.match(/\/note_show \S+/gu), ['/note_show one', '/note_show two', '/note_show three']);
  assert.doesNotMatch(reply?.text ?? '', /Private|Никогда|фестиваля/u);
  assert.deepEqual(options.calls, ['access', 'recall смету ярмарки 20', 'access', 'get one', 'get two', 'get three', 'access']);
});

test('local note fallback recognizes English and Kazakh and rejects mismatched codes and names', async () => {
  const docs = [
    note('wrong-code', 'Receipt for Orion A-11'),
    note('wrong-name', 'Receipt for Orin A-1'),
    note('right', 'Receipt for Orion A‑1'),
    note('kazakh', 'Жәрмеңке сметасы'),
  ];
  const en = await noteRecallFallback(event('Find my saved notes about the Orion A-1 receipt'), localStore(docs));
  assert.match(en?.text ?? '', /These saved notes match your search words/u);
  assert.deepEqual(en?.text.match(/\/note_show \S+/gu), ['/note_show right']);
  const kk = await noteRecallFallback(event('Жәрмеңке сметасы туралы не жаздым?'), localStore(docs));
  assert.match(kk?.text ?? '', /сақталған жазбалар/u);
  assert.deepEqual(kk?.text.match(/\/note_show \S+/gu), ['/note_show kazakh']);
});

test('single-digit version anchors keep nearby versions out of fallback results', async () => {
  const options = localStore([note('other', 'Review version 3'), note('expected', 'Review version 2')]);
  const reply = await noteRecallFallback(event('What did I note about version 2?'), options);
  assert.deepEqual(reply?.text.match(/\/note_show \S+/gu), ['/note_show expected']);
  assert.ok(options.calls.includes('recall version 2 20'));
});

test('a current uncorrected capture can support a match, and a correction excludes the old source', async () => {
  const noteWithCode = note('code', 'Sensor placement', { source: 'Mount the unit labelled ZX-428.', body: 'Mount the unit.' });
  const request = event('What did I note about ZX-428?');
  const originalMatch = await noteRecallFallback(request, localStore([noteWithCode]));
  assert.match(originalMatch?.text ?? '', /\/note_show code\n\/note_original code/u);
  const cleanedMatch = await noteRecallFallback(request, localStore([{ ...noteWithCode, body: 'Mount the unit labelled ZX-428.' }]));
  assert.doesNotMatch(cleanedMatch?.text ?? '', /\/note_original/u);
  const corrected = { ...noteWithCode, correctedSource: 'Mount the spare unit.', body: 'Mount the spare unit.' };
  const reply = await noteRecallFallback(request, localStore([corrected]));
  assert.equal(reply?.text, 'No saved notes matched those words. Open /notes to browse your notes.');
});

test('note fallback rechecks the version and authorization before returning a source', async () => {
  const current = note('one', 'Budget estimate');
  const revised = { ...current, lastEditedAt: '2026-11-22T10:00:08Z' };
  const request = event('What do my notes say about the budget?');
  const stale = localStore([current], [revised]);
  assert.doesNotMatch((await noteRecallFallback(request, stale))?.text ?? '', /\/note_show/u);
  const options = localStore([current]);
  let reads = 0;
  await assert.rejects(noteRecallFallback(request, {
    ...options,
    checkAccess: async () => {
      reads++;
      if (reads === 3) throw new Error('Access ended');
    },
  }), /Access ended/u);
  assert.deepEqual(options.calls, ['recall budget 20', 'get one']);
});

test('note fallback labels a title with only formatting characters', async () => {
  const options = localStore([note('one', '\u200F\r\n', { body: 'Budget estimate' })]);
  const reply = await noteRecallFallback(event('What did I note about the budget?'), options);
  assert.match(reply?.text ?? '', /Untitled note\n\/note_show one/u);
});

test('outage lookup skips forwarded, group, quoted, broad and combined requests before any access', async () => {
  const options = localStore([]);
  const explicit = 'Найди мою заметку про ярмарку';
  for (const input of [
    event(explicit, { provenance: 'forwarded' }),
    event(explicit, { chatId: '-10' }),
    event(explicit, { provider: 'whatsapp' }),
    event(explicit, { forwardedQuoteText: 'Quoted data' }),
    event(explicit, { forwardedMeetingText: 'Forwarded data' }),
    event(explicit, { input: { kind: 'voice', durationSeconds: 5, fileId: 'file' } }),
    event('«Найди мою заметку про ярмарку»'),
    event('Найди мою заметку про «ярмарку»'),
    event('Найди мою заметку про ярмарку и удали её'),
    event('Найди мою заметку про ярмарку; удали её'),
    event('Найди мою заметку про ярмарку\nудали её'),
    event('Найди мою заметку про ярмарку удали её'),
    event('Найди мою заметку про ярмарку покажи расписание'),
    event('Найди мою заметку про это'),
    event('Найди мою заметку про не ту ярмарку'),
    event('Find my notes'),
    event('Find my notes about the fair and pay the invoice'),
    event('What did I note about anything?'),
    event('Save a note about the fair'),
    event('Жәрмеңке туралы жазбамды тап және өшір'),
  ]) assert.equal(await noteRecallFallback(input, options), null);
  assert.deepEqual(options.calls, []);
});
