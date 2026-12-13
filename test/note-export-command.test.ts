import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { noteExportCommand } from '../src/note-export-command.js';
import type { NoteExportSnapshot, SecondBrainNote } from '../src/second-brain.js';

const first = 'f6109043-33a5-4fca-97c5-3270a4724a23';
const second = 'a3720667-a4c8-465c-a009-d7892dfa8ed6';
const revision = '2026-11-25T00:00:01.000Z';
const note: SecondBrainNote = {
  id: first, title: 'План выставки', body: 'Проверить материалы.', source: 'Оригинал для проверки.',
  transcript: 'Расшифровка для проверки.', format: 'audio', mode: 'clean', status: 'open',
  tags: ['Экспо'], receivedAt: '2026-11-25T00:00:00.000Z', lastEditedAt: revision,
};

function event(input: ChannelEvent['input'], overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'test', eventId: '42', chatId: '123', senderId: '123',
    receivedAt: revision, provenance: 'direct', input, ...overrides };
}

const message = (text: string, overrides: Partial<ChannelEvent> = {}) => event({ kind: 'text', text }, overrides);
const callback = (data: string, overrides: Partial<ChannelEvent> = {}) => event({ kind: 'decision', data, callbackId: 'c' }, overrides);

function fixture(initial: NoteExportSnapshot | null) {
  let current = initial;
  const trace: string[] = [];
  const options: Parameters<typeof noteExportCommand>[1] = {
    subject: 'test-owner',
    checkAccess: async () => { trace.push('access'); },
    store: { exportNotes: async (subject, ids) => {
      trace.push(`snapshot ${subject} ${ids.join(' ')}`);
      return current;
    } },
  };
  return { options, trace, replace: (next: NoteExportSnapshot | null) => { current = next; } };
}

test('the private note-card callback exports the body without the original', async () => {
  const { options, trace } = fixture({ notes: [note], links: [] });
  const reply = await noteExportCommand(callback(`n:x:${first.toUpperCase()}`), options);
  assert.ok(reply?.document);
  assert.match(reply.text, /Markdown/u);
  assert.equal(reply.document.mimeType, 'text/markdown');
  assert.equal(reply.document.filename, `note-${first}.md`);
  const body = new TextDecoder().decode(reply.document.bytes);
  assert.match(body, /Проверить материалы/u);
  assert.doesNotMatch(body, /Оригинал для проверки|Расшифровка для проверки/u);
  assert.equal(await reply.beforeDocumentSend?.(), true);
  const accessAndRead = ['access', `snapshot test-owner ${first}`, 'access'];
  assert.deepEqual(trace, [...accessAndRead, ...accessAndRead]);
});

test('explicit export follows normalized selection and includes original only with the flag', async () => {
  const single = fixture({ notes: [note], links: [] });
  const withOriginal = await noteExportCommand(message(`/NOTE-EXPORT@testBot ${first.toUpperCase()} --original`), single.options);
  assert.ok(withOriginal?.document);
  assert.match(new TextDecoder().decode(withOriginal.document.bytes), /Расшифровка для проверки/u);
  assert.match(withOriginal.text, /исходный текст или расшифровка/u);

  const two = fixture({ notes: [note, { ...note, id: second }], links: [{ from: first, to: second }] });
  const archive = await noteExportCommand(message(`/note-export ${first} ${second}`), two.options);
  assert.equal(archive?.document?.mimeType, 'application/zip');
  assert.ok(two.trace.includes(`snapshot test-owner ${first} ${second}`));
});

test('group, forwarded, unrelated, and malformed requests do not read any notes', async () => {
  const { options, trace } = fixture(null);
  const request = `/note-export ${first}`;
  assert.equal(await noteExportCommand(message(request, { chatId: 'other' }), options), null);
  assert.equal(await noteExportCommand(message(request, { provider: 'whatsapp' }), options), null);
  assert.equal(await noteExportCommand(message('/export'), options), null);
  assert.equal(await noteExportCommand(callback(`n:s:${first}`), options), null);
  assert.equal(await noteExportCommand(callback(`n:x:${first}`, { provenance: 'forwarded' }), options), null);
  assert.match((await noteExportCommand(message(request, { provenance: 'forwarded' }), options))!.text, /напрямую/u);
  const tooMany = Array.from({ length: 11 }, (_, i) => 'f6109043-33a5-4fca-97c5-' + String(i).padStart(12, '0')).join(' ');
  for (const malformed of ['/note-export', `${request} unknown`, `${request} ${first.toUpperCase()}`,
    `/note-export --original ${first}`, `${request} --original --original`, `/note-export ${tooMany}`]) {
    const reply = await noteExportCommand(message(malformed), options);
    assert.match(reply!.text, /Выбери до 10 заметок/u);
    assert.equal(reply!.document, undefined);
  }
  assert.deepEqual(trace, []);
});

test('an unavailable selection stays whole and the send gate rejects obsolete snapshots', async () => {
  const f = fixture(null);
  const request = message(`/note-export ${first} ${second}`);
  const unavailable = await noteExportCommand(request, f.options);
  assert.match(unavailable!.text, /недоступны/u);
  assert.equal(unavailable!.document, undefined);
  const notes = [note, { ...note, id: second }];
  const links = [{ from: first, to: second }];
  f.replace({ notes, links });
  const prepared = await noteExportCommand(request, f.options);
  assert.ok(prepared?.beforeDocumentSend);
  f.replace({ notes: [notes[1]!, notes[0]!], links });
  assert.equal(await prepared.beforeDocumentSend(), true);
  f.replace({ notes, links: [] });
  assert.equal(await prepared.beforeDocumentSend(), false);
  f.replace({ notes: [{ ...note, lastEditedAt: '2026-11-25T00:00:02.000Z' }, notes[1]!], links });
  assert.equal(await prepared.beforeDocumentSend(), false);
  f.replace(null);
  assert.equal(await prepared.beforeDocumentSend(), false);
});

test('a grant removed immediately before dispatch prevents a prepared export', async () => {
  const f = fixture({ notes: [note], links: [] });
  const revoked = new Error('access revoked');
  const request = message(`/note-export ${first}`);
  let checks = 0;
  const options = { ...f.options, checkAccess: async () => { if (++checks === 4) throw revoked; } };
  const prepared = await noteExportCommand(request, options);
  assert.ok(prepared?.beforeDocumentSend);
  await assert.rejects(prepared.beforeDocumentSend(), (error) => error === revoked);
  assert.equal(checks, 4);
});
