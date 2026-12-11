import { normalizeCommandText, tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { expoRehearsalCommand } from '../src/expo-rehearsal.js';
import { parseNoteWork } from '../src/note-work-command.js';

const noteId = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const original = 'Private transcript content';
const timezone = 'Asia/Almaty';
type Options = Parameters<typeof expoRehearsalCommand>[1];
type Note = NonNullable<Awaited<ReturnType<Options['note']>>>;
const voiceNote: Note = {
  id: noteId, status: 'open', format: 'audio', mode: 'clean', transcript: original, tags: ['Expo', 'slides'],
};

function event(text: string, overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'test', chatId: '10', senderId: '10', eventId: 'expo-1',
    receivedAt: '2026-12-01T08:00:00.000Z', provenance: 'direct', input: { kind: 'text', text }, ...overrides };
}

function fixture(overrides: Partial<Options> = {}): Options {
  return { checkAccess: async () => {}, settings: async () => ({ timezone }),
    google: async () => 'unconfigured', note: async () => null, ...overrides };
}

test('Expo handles only its own private Telegram text and blocks forwarded commands without reading anything', async () => {
  const read = async () => { throw new Error('Unexpected dependency call'); };
  const options = { checkAccess: read, settings: read, google: read, note: read };
  for (const input of [
    event('/exponential'), event('/expo-other'), event('/note Expo'), event('/expo', { chatId: '-22' }),
    event('/expo', { provider: 'whatsapp' }), event('', { input: { kind: 'voice', fileId: 'voice', durationSeconds: 10 } }),
  ]) assert.equal(await expoRehearsalCommand(input, options), null);

  assert.deepEqual(await expoRehearsalCommand(event(`/expo ${noteId}`, {
    provenance: 'forwarded', languageHint: 'ru',
  }), options), { text: 'Отправь /expo напрямую в этом личном чате.' });
});

test('the general Expo guide displays the actual setup path, locale, and reminder clock', async () => {
  const states = {
    unconfigured: /Google setup is unavailable/u,
    loopback: /computer running brAIn/u,
    'public-https': /Use \/google to connect Google Tasks and Calendar/u,
    bound: /A Google connection is saved/u,
  } as const;
  for (const [setup, marker] of Object.entries(states)) {
    const options = fixture({ google: async () => setup as keyof typeof states, note: async () => assert.fail('Unexpected note read') });
    const reply = await expoRehearsalCommand(event('/expo'), options);
    assert.ok(reply);
    assert.match(reply.text, marker);
    assert.match(reply.text, /\/note_style clean/u);
    assert.match(reply.text, /18 декабря send three slides, егер макет дайын болса/u);
    assert.match(reply.text, /open the source/u);
    assert.match(reply.text, /\/remind YYYY-MM-DD HH:MM <message> in Asia\/Almaty.*your phone/u);
    assert.equal(reply.buttons, undefined);
  }

  const localized = await expoRehearsalCommand(event('/expo', { languageHint: 'kk' }), fixture());
  assert.match(localized?.text ?? '', /Expo дайындығы/u);
  const overridden = await expoRehearsalCommand(event('/expo', { languageHint: 'kk' }),
    fixture({ settings: async () => ({ language: 'ru', timezone: 'Asia/Qyzylorda' }) }));
  assert.match(overridden?.text ?? '', /Репетиция Expo.*Asia\/Qyzylorda/su);
});

test('the saved voice note card shows only readiness and working source and Google routes', async () => {
  const options = fixture({ google: async () => 'bound', note: async (id) => {
    assert.equal(id, noteId);
    return voiceNote;
  } });
  const reply = await expoRehearsalCommand(event(`/EXPO@demoBot ${noteId.toUpperCase()}`), options);
  assert.ok(reply);
  assert.match(reply.text, /Voice note · clean · Tags 2\nTranscript saved/u);
  assert.ok(reply.text.includes(`${tap('note_show', noteId)}\n${tap('note_original', noteId)}`));
  assert.ok(!reply.text.includes(original));
  const workLine = reply.text.split('\n').find((line) => line.startsWith('/note_work'));
  assert.ok(workLine);
  assert.equal(parseNoteWork(event(normalizeCommandText(workLine.replace('YYYY-MM-DD', '2026-12-05')
    .replace('YYYY-MM-DD HH:MM-HH:MM', '2026-12-04 10:00-11:00'))))?.kind, 'plan');

  const oldVoice = await expoRehearsalCommand(event(`/expo ${noteId}`), fixture({
    note: async () => ({ ...voiceNote, transcript: undefined, tags: undefined, mode: 'verbatim' }),
  }));
  assert.match(oldVoice?.text ?? '', /Voice note · verbatim · Tags 0\nTranscript unavailable/u);
  assert.doesNotMatch(oldVoice?.text ?? '', /\/note_work/u);
  const textNote = await expoRehearsalCommand(event(`/expo ${noteId}`), fixture({
    note: async () => ({ ...voiceNote, format: 'text', transcript: undefined, mode: 'polished' }),
  }));
  assert.match(textNote?.text ?? '', /Text note · polished · Tags 2\nOriginal text.*Record a voice note/su);
});

test('malformed, missing, archived and foreign notes never generate source or work routes', async () => {
  const deniedRead = async () => assert.fail('Unexpected read');
  for (const argument of ['foo', `${noteId} ${noteId}`, `${noteId} extra`]) {
    const invalid = await expoRehearsalCommand(event(`/expo ${argument}`), fixture({ note: deniedRead, google: deniedRead }));
    assert.equal(invalid?.text, 'Use /expo or /expo <note ID>. Find the ID in /notes.');
  }

  for (const note of [null, { ...voiceNote, status: 'cancelled' } as const]) {
    const unavailable = await expoRehearsalCommand(event(`/expo ${noteId}`), fixture({ note: async () => note, google: deniedRead }));
    assert.equal(unavailable?.text, 'That note is unavailable. Choose one from /notes.');
  }
});

test('Expo checks authorization before reading and after each private read', async () => {
  for (const revokeDuring of ['before', 'settings', 'note', 'google']) {
    let active = revokeDuring !== 'before';
    const reads: string[] = [];
    const read = <T>(key: string, value: T) => async () => {
      reads.push(key);
      if (key === revokeDuring) active = false;
      return value;
    };
    await assert.rejects(expoRehearsalCommand(event(`/expo ${noteId}`), fixture({
      checkAccess: async () => { if (!active) throw new Error('Access revoked'); },
      settings: read('settings', { timezone }),
      note: read('note', voiceNote),
      google: read('google', 'bound' as const),
    })), /Access revoked/u);
    assert.deepEqual(reads, ['settings', 'note', 'google'].slice(0, ['before', 'settings', 'note', 'google'].indexOf(revokeDuring)));
  }
});
