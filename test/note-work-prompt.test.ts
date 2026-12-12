import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { ClarificationStore } from '../src/clarifications.js';
import { noteWorkPromptHeader, type NoteWorkPrompt } from '../src/note-work-command.js';
import { parseTelegramUpdate, TelegramBot, TelegramBotApiError } from '../src/telegram.js';

const sender = { id: 200 };
const chat = { id: sender.id, type: 'private' as const };
const botId = '900';
const promptId = 151;
const botMessage = {
  chat, from: { id: Number(botId), is_bot: true }, message_id: promptId,
  text: `${noteWorkPromptHeader}Ответь голосом или текстом.`,
};
const message = { chat, from: sender, date: 1_800_000_000, reply_to_message: botMessage };
const voice = { file_id: 'notework-fixture-audio', duration: 6 };
const envelope = (message: object) => ({ update_id: 45, message });

test('recognizes text and Telegram voice as replies to an exact private bot prompt', () => {
  for (const content of [{ text: 'Слайды, дедлайн завтра.' }, { voice }]) {
    const parsed = parseTelegramUpdate(envelope({ ...message, ...content }), 'local-test', botId);
    assert.equal(parsed?.noteWorkPromptMessageId, promptId);
    assert.equal(parsed?.input.kind, 'voice' in content ? 'voice' : 'text');
  }
});

test('legacy, forged, forwarded and other replies carry no note-work binding', () => {
  const replyVariations = [undefined, 'malformed', ...[
    { from: { id: sender.id, is_bot: false } }, { from: { id: Number(botId) } },
    { from: { id: Number(botId) + 1, is_bot: true } },
    { message_id: 0 }, { message_id: 1.5 }, { message_id: Number.MAX_SAFE_INTEGER + 1 },
    { chat: { id: chat.id + 1, type: 'private' } }, { chat: { ...chat, type: 'group' } },
    { text: 'a\n' + botMessage.text }, { text: noteWorkPromptHeader.trim() },
    { forward_origin: {} }, { forward_from: { id: 123 } }, { external_reply: {} },
    { sender_chat: chat }, { sender_business_bot: { id: 124 } }, { via_bot: { id: 125 } },
  ].map((variation) => ({ ...botMessage, ...variation }))];
  for (const reply_to_message of replyVariations) {
    const parsed = parseTelegramUpdate(envelope({ ...message, voice, reply_to_message }), 'local-test', botId);
    assert.equal(parsed?.input.kind, 'voice');
    assert.equal(parsed.noteWorkPromptMessageId, undefined);
  }
  for (const variation of [{ forward_origin: {} }, { external_reply: {} }, { sender_chat: chat },
    { from: { id: sender.id + 1 } }, { chat: { ...chat, type: 'group' } }]) {
    const parsed = parseTelegramUpdate(envelope({ ...message, ...variation, voice }), 'local-test', botId);
    assert.equal(parsed?.noteWorkPromptMessageId, undefined);
  }
  assert.equal(parseTelegramUpdate(envelope({ ...message, voice }), 'local-test')?.noteWorkPromptMessageId, undefined);
});

test('sends a native reply prompt and uses Telegram’s exact private message receipt', async () => {
  const payloads: unknown[] = [];
  const bot = new TelegramBot(`${botId}:fixture`, (async (url, options) => {
    assert.equal(new URL(String(url)).pathname.split('/').at(-1), 'sendMessage');
    payloads.push(JSON.parse(String(options?.body)));
    return Response.json({ ok: true, result: { chat, message_id: promptId } });
  }) as typeof fetch);
  assert.deepEqual(await bot.sendReplyPrompt(String(chat.id), botMessage.text), { messageId: promptId });
  assert.deepEqual(payloads, [{ chat_id: String(chat.id), text: botMessage.text,
    link_preview_options: { is_disabled: true }, reply_markup: { force_reply: true } }]);
  await assert.rejects(bot.sendReplyPrompt('group', botMessage.text), (error) => error instanceof TelegramBotApiError && error.status === 400);
  assert.equal(payloads.length, 1);
  const wrongRecipient = new TelegramBot(`${botId}:fixture`, (async () => Response.json({
    ok: true, result: { chat: { ...chat, id: chat.id + 1 }, message_id: promptId },
  })) as typeof fetch);
  await assert.rejects(wrongRecipient.sendReplyPrompt(String(chat.id), botMessage.text), TelegramBotApiError);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('private note-work prompt storage claims exact replies and expires or scrubs without affecting other drafts', { skip: !nativeUrl }, async () => {
  const schema = `test_note_work_prompt_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  const store = new ClarificationStore(pool, Buffer.alloc(32, 8));
  const subjectKey = 'test-note-work-subject';
  const noteId = randomUUID();
  const source: ChannelEvent = { provider: 'telegram', accountId: 'local-test', eventId: `${botId}:44`, subjectKey,
    chatId: String(sender.id), senderId: String(sender.id), receivedAt: '2026-11-25T12:00:00.000Z', provenance: 'direct',
    input: { kind: 'decision', callbackId: 'test-button', data: `n:w:${noteId}` } };
  const reply: ChannelEvent = { ...source, eventId: `${botId}:45`, noteWorkPromptMessageId: promptId,
    input: { kind: 'voice', fileId: voice.file_id, durationSeconds: voice.duration } };
  const prompt: NoteWorkPrompt = { noteId, lastEditedAt: source.receivedAt, timezone: 'Asia/Almaty',
    partial: { title: 'Expo private draft', dueDay: '2026-11-27' } };
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await pool.query(await readFile('migrations/008_clarifications.sql', 'utf8'));
    await pool.query(await readFile('migrations/018_second_brain.sql', 'utf8'));
    await pool.query('ALTER TABLE pending_clarifications ADD COLUMN subject_key text');
    await pool.query(`INSERT INTO second_brain_notes
      (subject_key, id, operation_key, sealed_note, search_keys, status, received_at, updated_at)
      VALUES ($1, $2, 'fixture', decode('00', 'hex'), '{}', 'open', $3, $3::timestamptz + interval '300 microseconds')`,
    [subjectKey, noteId, prompt.lastEditedAt]);

    await store.saveNoteWorkPrompt({ ...source, subjectKey: undefined }, promptId, prompt);
    await store.saveNoteWorkPrompt({ ...source, provenance: 'forwarded' }, promptId, prompt);
    await store.saveNoteWorkPrompt(source, promptId + 3, { ...prompt, lastEditedAt: '2026-11-25T11:59:00.000Z' });
    await store.saveNoteWorkPrompt(source, promptId, prompt);
    await store.saveNoteWorkPrompt(source, promptId, { ...prompt, partial: { title: 'replacement' } });
    const { rows } = await pool.query<{ payload: Buffer; request_key: string; expires_at: Date }>(
      'SELECT payload, request_key, expires_at FROM pending_clarifications');
    assert.equal(rows.length, 1);
    assert.match(rows[0]!.request_key, /^nw:[0-9a-f]{64}$/u);
    assert.doesNotMatch(rows[0]!.request_key, new RegExp(noteId, 'u'));
    assert.equal(rows[0]!.payload.includes('Expo private draft'), false);
    assert.ok(rows[0]!.expires_at.valueOf() - Date.now() > 9 * 60 * 1000);

    for (const variation of [{ noteWorkPromptMessageId: undefined }, { noteWorkPromptMessageId: promptId + 1 },
      { accountId: 'someone-else' }, { subjectKey: 'other-tenant' }, { chatId: '212' }, { eventId: '901:45' },
      { provenance: 'forwarded' as const }, { input: source.input }]) {
      assert.equal(await store.claimNoteWorkPrompt({ ...reply, ...variation }), null);
    }
    assert.equal(await store.claim(reply), null);
    assert.deepEqual(await store.claimNoteWorkPrompt(reply), prompt);
    assert.equal(await store.claimNoteWorkPrompt({ ...reply, eventId: `${botId}:46` }), null);
    assert.deepEqual(await store.claimNoteWorkPrompt(reply), prompt);

    const correction = { ...prompt, partial: { ...prompt.partial, startClock: '13:00' } };
    await store.saveNoteWorkPrompt(reply, promptId + 1, correction);
    assert.deepEqual(await store.claimNoteWorkPrompt({ ...reply, eventId: `${botId}:47`, noteWorkPromptMessageId: promptId + 1 }), correction);
    await pool.query(`UPDATE pending_clarifications SET expires_at = statement_timestamp() - interval '1 millisecond'`);
    assert.equal(await store.claimNoteWorkPrompt(reply), null);

    await store.save({ ...reply, eventId: 'normal-question', input: { kind: 'text', text: 'Ordinary schedule?' } }, 'Which day?');
    await store.saveNoteWorkPrompt(source, promptId + 2, prompt);
    assert.deepEqual(await store.claimNoteWorkPrompt({ ...reply, eventId: `${botId}:48`, noteWorkPromptMessageId: promptId + 2 }), prompt);
    await store.scrubNoteWorkPrompts(pool, subjectKey, noteId);
    assert.equal(await store.claimNoteWorkPrompt({ ...reply, eventId: `${botId}:48`, noteWorkPromptMessageId: promptId + 2 }), null);
    assert.equal((await store.claim({ ...reply, eventId: 'normal-question' }))?.question, 'Which day?');

    await pool.query('DELETE FROM second_brain_notes WHERE id = $1', [noteId]);
    await store.saveNoteWorkPrompt(source, promptId + 4, prompt);
    assert.equal(await store.claimNoteWorkPrompt({ ...reply, noteWorkPromptMessageId: promptId + 4 }), null);
  } finally {
    await pool.end();
    try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await admin.end(); }
  }
});
