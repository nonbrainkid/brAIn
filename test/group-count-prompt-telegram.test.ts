import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupGuestCountPromptHeader } from '../src/channels.js';
import { noteWorkPromptHeader } from '../src/note-work-command.js';
import { parseTelegramUpdate } from '../src/telegram.js';

const botId = '900';
const sender = { id: 200 };
const chat = { id: sender.id, type: 'private' };
const prompt = {
  from: { id: Number(botId), is_bot: true }, chat, message_id: 151,
  text: `${groupGuestCountPromptHeader}Скольким гостям нужны ссылки?`,
};
const incoming = { from: sender, chat, date: 1_800_000_000, reply_to_message: prompt };
const envelope = (message: object) => ({ update_id: 45, message });

test('recognizes only the group poll binding for an exact private reply to the current bot', () => {
  const voice = { file_id: 'fixture-audio', duration: 3 };
  for (const content of [{ text: 'үш' }, { voice }]) {
    const event = parseTelegramUpdate(envelope({ ...incoming, ...content }), 'local-test', botId);
    assert.equal(event?.groupGuestCountPromptMessageId, prompt.message_id);
    assert.equal(event?.noteWorkPromptMessageId, undefined);
    assert.deepEqual(event?.input, 'voice' in content
      ? { kind: 'voice', fileId: voice.file_id, durationSeconds: voice.duration }
      : { kind: 'text', text: content.text });
  }
  const reply_to_message = { ...prompt, text: `${noteWorkPromptHeader}Уточни срок.` };
  const note = parseTelegramUpdate(envelope({ ...incoming, text: 'Завтра.', reply_to_message }), 'local-test', botId);
  assert.equal(note?.groupGuestCountPromptMessageId, undefined);
  assert.equal(note?.noteWorkPromptMessageId, prompt.message_id);
});

test('ordinary messages, forwarded replies, and replies to non-matching prompts have no group poll binding', () => {
  const answer = { ...incoming, text: 'трое' };
  const invalidPrompts = [
    undefined,
    { ...prompt, text: groupGuestCountPromptHeader },
    { ...prompt, text: `${groupGuestCountPromptHeader}  ` },
    { ...prompt, text: `other\n${prompt.text}` },
    { ...prompt, text: `${groupGuestCountPromptHeader.trim()} Скольким гостям нужны ссылки?` },
    { ...prompt, from: { ...prompt.from, id: Number(botId) + 1 } },
    { ...prompt, from: { ...prompt.from, is_bot: false } },
    { ...prompt, chat: { ...chat, id: chat.id + 1 } },
    { ...prompt, message_id: 1.5 },
    { ...prompt, forward_origin: {} },
    { ...prompt, forward_from_chat: chat },
    { ...prompt, sender_business_bot: prompt.from },
    { ...prompt, external_reply: {} },
  ];
  for (const reply_to_message of invalidPrompts) {
    const event = parseTelegramUpdate(envelope({ ...answer, reply_to_message }), 'local-test', botId);
    assert.equal(event?.input.kind, 'text');
    assert.equal(event.groupGuestCountPromptMessageId, undefined);
  }
  for (const metadata of [{ forward_origin: {} }, { forward_date: incoming.date },
    { external_reply: {} }, { sender_chat: chat }, { from: { id: sender.id + 1 } }]) {
    const event = parseTelegramUpdate(envelope({ ...answer, ...metadata }), 'local-test', botId);
    assert.equal(event?.input.kind, 'text');
    assert.equal(event.groupGuestCountPromptMessageId, undefined);
  }
  assert.equal(parseTelegramUpdate(envelope(answer), 'local-test')?.groupGuestCountPromptMessageId, undefined);
});
