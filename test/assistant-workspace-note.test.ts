import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { ActionJournal } from '../src/action-journal.js';
import { BrainAgent } from '../src/agent.js';
import type { Planner } from '../src/agent-contracts.js';
import { noteCommand, notePlanning } from '../src/assistant-notes.js';
import { AssistantWorkspace, mirrorNote } from '../src/assistant-workspace.js';
import type { ChannelEvent } from '../src/channels.js';
import type { GoogleNote, GoogleWorkspace } from '../src/google-api.js';
import { GeminiNoteWriter, NoteCaptureError } from '../src/second-brain-gemini.js';
import { SecondBrain } from '../src/second-brain.js';

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('natural voice capture writes and recalls one scoped note, mirrors only cleaned text, and undoes under the original grant', async () => {
    const schema = 'test_assistant_notes_' + randomUUID().replaceAll('-', '');
    const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
    try {
      await schemaOwner.query('CREATE SCHEMA ' + schema);
      const journalMigration = new URL('../../migrations/002_actions.sql', import.meta.url);
      const noteMigration = new URL('../../migrations/018_second_brain.sql', import.meta.url);
      await pool.query(await readFile(journalMigration, 'utf8'));
      await pool.query(await readFile(noteMigration, 'utf8'));
      await pool.query(await readFile(new URL('../../migrations/032_second_brain_forget.sql', import.meta.url), 'utf8'));
      await pool.query('ALTER TABLE notion_actions ADD COLUMN subject_key text');
      await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      const key = randomBytes(32);
      const store = new SecondBrain(pool, key);
      const journal = new ActionJournal(pool, key);
      const vault = { store, subject: 'first-owner' };
      const now = new Date().toISOString();
      const timezone = 'Asia/Almaty';
      const source = 'Uh, we could, we could show the prototype on Friday if Maya is available.';
      const body = 'We could show the prototype on Friday if Maya is available.';
      const transcript = 'Take a note. ' + source;
      const title = 'Prototype demo';
      const writes: string[] = [];
      let copied: GoogleNote | null = null;
      const google = {
        binding: 'owner-grant-one',
        createNote: async (doc, operationId) => {
          assert.ok(operationId);
          assert.deepEqual(doc, { title, body });
          writes.push('create');
          copied = { ...doc, id: 'fake_document', url: 'https://docs.google.com/document/d/fake_document/edit', revision: 'original-revision' };
          return copied;
        },
        getNote: async (id) => copied?.id === id ? copied : null,
        updateNote: async (id, patch, expectedRevision) => {
          assert.equal(id, copied?.id);
          assert.equal(expectedRevision, copied?.revision);
          assert.ok(copied);
          writes.push('edit');
          copied = { ...copied, ...patch, revision: 'updated-revision' };
          return copied;
        },
        deleteNote: async (id) => {
          assert.equal(id, copied?.id);
          writes.push('delete');
          copied = null;
        },
      } satisfies Pick<GoogleWorkspace, 'binding' | 'createNote' | 'getNote' | 'deleteNote' | 'updateNote'>;
      const workspace = new AssistantWorkspace({ vault, timezone, now, google: google as GoogleWorkspace });
      let drafts = 0;
      let refused = false;
      const writer = new GeminiNoteWriter('fake', 'gemini-test', async (_url, request) => {
        drafts++;
        const userPart = JSON.parse(String(request?.body)).contents[0].parts[0].text;
        assert.ok(userPart.includes(transcript));
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
          usable: !refused, title, source, body, transcript: '',
        }) }] } }] });
      });
      const planner: Planner = { plan: async (input) => {
        if (input.content.kind === 'audio') {
          assert.equal(input.noteCapture, true);
          await input.reportTranscript?.(transcript);
          return { kind: 'create', entry: { kind: 'note', title, body, scheduledAt: null } };
        }
        const notes = await input.searchMemory!({ query: 'prototype Maya', kinds: ['note'] });
        const [match] = notes;
        assert.equal(notes.length, 1);
        assert.equal(match?.body, body);
        return { kind: 'answer', text: body, sourceIds: [match!.id, match!.id] };
      } };
      const agent = new BrainAgent(planner, journal);
      const seed = { provider: 'telegram' as const, accountId: 'demo', eventId: '7', receivedAt: now,
        chatId: '123', senderId: '123', provenance: 'direct' as const };
      const voice: ChannelEvent = { ...seed, input: { kind: 'voice', fileId: 'fixture-voice', durationSeconds: 5 } };
      const request = (eventId: string, input: ChannelEvent['input']): ChannelEvent => ({ ...seed, eventId, input });
      const loadVoice = async (fileId: string) => {
        assert.equal(fileId, 'fixture-voice');
        return { bytes: Buffer.from('OggS'), mimeType: 'audio/ogg' };
      };
      const send = (event: ChannelEvent, current = workspace) =>
        agent.respond(event, {
          workspace: current, timezone, subjectKey: vault.subject, language: 'en', isActive: async () => true,
          ...notePlanning(event, { store, subject: vault.subject, writer, workspace: current }),
        }, loadVoice);

      const first = await send(voice);
      assert.match(first.text, /^Saved your note “/);
      assert.doesNotMatch(first.text, /https?:/u);
      assert.match(first.links![0]!.url, /docs\.google\.com\/document\/d\/fake_document\/edit/);
      const [saved] = await store.recall(vault.subject);
      assert.doesNotMatch(first.text, /\/note-(?:show|original)/u);
      assert.deepEqual(first.buttons?.slice(0, 2), [
        { text: 'Open note', data: 'n:s:' + saved!.id }, { text: 'Transcript', data: 'n:o:' + saved!.id },
      ]);
      assert.ok(first.buttons?.[2]?.data.startsWith('u:'));
      assert.equal(saved?.transcript, transcript);
      assert.equal(saved?.source, source);
      assert.equal(saved?.body, body);
      assert.equal(saved?.documentBinding, google.binding);
      assert.deepEqual(await send(voice), first);
      assert.equal(drafts, 1);
      assert.deepEqual(writes, ['create']);
      assert.equal(await store.get('second-owner', saved!.id), null);

      const noteCommands = { store, vault, google: google as GoogleWorkspace, checkLease: async () => {} };
      const showOriginal = request('8', { kind: 'text', text: '/note-original ' + saved!.id });
      assert.ok((await noteCommand(showOriginal, noteCommands))?.text.includes(transcript));
      const recalled = await send(request('9', { kind: 'text', text: 'What did I say about the prototype?' }));
      assert.equal(recalled.text, body);
      assert.deepEqual(recalled.buttons, [{ text: 'Source · 1', data: 'n:s:' + saved!.id }]);
      const show = request('90', { kind: 'decision', callbackId: 'note-show', data: recalled.buttons![0]!.data });
      const shown = await noteCommand(show, noteCommands);
      assert.ok(shown?.text.includes(body));
      assert.ok(shown?.text.includes(tap('note_original', saved!.id)));
      assert.ok(!shown?.text.includes(source));
      const original = request('91', { kind: 'decision', callbackId: 'note-original', data: shown!.buttons![0]!.data });
      assert.ok((await noteCommand(original, noteCommands))?.text.includes(transcript));
      assert.match((await noteCommand(show, { ...noteCommands, vault: { ...vault, subject: 'second-owner' } }))?.text ?? '', /не найдена/);
      assert.equal(await noteCommand({ ...show, chatId: 'other-chat' }, noteCommands), null);

      refused = true;
      await assert.rejects(send({ ...voice, eventId: '10' }), NoteCaptureError);
      assert.equal(await journal.find({ ...voice, eventId: '10' }), null);
      assert.deepEqual(writes, ['create']);
      assert.equal((await store.recall(vault.subject)).length, 1);

      const undoButton = first.buttons!.find(({ data }) => data.startsWith('u:'))!;
      const undo = request('11', { kind: 'decision', callbackId: 'test-callback', data: undoButton.data });
      const changedBinding = new AssistantWorkspace({ vault, timezone, now,
        google: { ...google, binding: 'owner-grant-two' } as GoogleWorkspace });
      assert.match((await send(undo, changedBinding)).text, /Undo can be tried again/);
      assert.deepEqual(writes, ['create']);
      assert.equal((await store.recall(vault.subject)).length, 1);
      assert.equal((await send(undo)).text, `Undid the change to “${title}”.`);
      assert.deepEqual(writes, ['create', 'delete']);
      assert.equal((await store.get(vault.subject, saved!.id))?.status, 'cancelled');
      assert.deepEqual(await store.recall(vault.subject), []);

      const second = await store.create(vault.subject, 'second-capture', { title, body, source, transcript, mode: 'clean', format: 'audio' });
      await mirrorNote(vault, google as GoogleWorkspace, second);
      const rewrite = request('12', { kind: 'text', text: '/note-rewrite ' + second.id + ' verbatim' });
      const rewritten = await noteCommand(rewrite, noteCommands);
      assert.match(rewritten?.text ?? '', /verbatim[\s\S]*Открыть копию в Google Docs/);
      assert.doesNotMatch(rewritten?.text ?? '', /https?:/u);
      assert.match(rewritten?.links?.[0]?.url ?? '', /docs\.google\.com\/document\/d\/fake_document\/edit/);
      assert.equal(rewritten?.text.slice(rewritten.links![0]!.offset, rewritten.links![0]!.offset + rewritten.links![0]!.length), 'Открыть копию в Google Docs');
      const raw = await store.get(vault.subject, second.id);
      assert.equal(raw?.body, source);
      assert.equal(raw?.transcript, transcript);
      assert.equal((await google.getNote('fake_document'))?.body, source);
      assert.deepEqual(await noteCommand(rewrite, noteCommands), rewritten);
      assert.deepEqual(writes, ['create', 'delete', 'create', 'edit']);
      const tags = request('14', { kind: 'text', text: '/note-tags ' + second.id + ' Demo, Expo' });
      assert.match((await noteCommand(tags, noteCommands))?.text ?? '', /Теги · Demo · Expo/);
      const tagsSearch = request('15', { kind: 'text', text: '/notes Expo' });
      assert.ok((await noteCommand(tagsSearch, noteCommands))?.text.includes(tap('note_show', second.id)));
      const clear = request('16', { kind: 'text', text: '/note-tags ' + second.id + ' clear' });
      assert.match((await noteCommand(clear, noteCommands))?.text ?? '', /Теги удалены/);
      assert.match((await noteCommand(tagsSearch, noteCommands))?.text ?? '', /не найдены/);

      const document = await google.getNote('fake_document');
      assert.ok(document);
      copied = { ...document, revision: 'external-revision', body: 'Changed directly in Google Docs.' };
      const taggedNote = await store.get(vault.subject, second.id);
      await store.rewrite(vault.subject, second.id, { mode: 'clean', body }, taggedNote!.lastEditedAt);
      const sync = request('13', { kind: 'text', text: '/note-sync ' + second.id });
      assert.match((await noteCommand(sync, noteCommands))?.text ?? '', /отличается от последней сохранённой версии/);
      assert.equal((await google.getNote('fake_document'))?.body, 'Changed directly in Google Docs.');
      assert.equal((await store.get(vault.subject, second.id))?.body, body);
      assert.deepEqual(writes, ['create', 'delete', 'create', 'edit']);
    } finally {
      await pool.end();
      await schemaOwner.query('DROP SCHEMA ' + schema + ' CASCADE');
      await schemaOwner.end();
    }
  });
}
