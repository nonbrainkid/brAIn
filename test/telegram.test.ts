import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTelegramUpdate, TelegramBot, TelegramBotApiError, validTelegramSecret } from '../src/telegram.js';

const chat = { type: 'private', id: 2 ** 51 + 12_345 };
const from = { id: chat.id, is_bot: false };

test('normalizes Telegram private messages with large IDs and preserves text', () => {
  const event = parseTelegramUpdate({
    update_id: 16,
    message: { chat, from, date: 1_800_000_000, text: '  Перенеси call на четверг' },
  }, 'bot-1');

  assert.deepEqual(event, {
    provider: 'telegram',
    accountId: 'bot-1',
    eventId: '16',
    receivedAt: new Date(1_800_000_000_000).toISOString(),
    chatId: String(chat.id),
    senderId: String(from.id),
    provenance: 'direct',
    input: { kind: 'text', text: '  Перенеси call на четверг' },
  });
});

test('retains forwarding provenance and a voice reference without downloading it', () => {
  const event = parseTelegramUpdate({
    update_id: 17,
    message: {
      chat,
      from,
      date: 1_800_000_000,
      voice: { file_id: 'opaque-file-id', duration: 42 },
      forward_origin: { type: 'hidden_user', sender_user_name: 'Someone' },
    },
  }, 'bot-1');

  assert.equal(event?.provenance, 'forwarded');
  assert.deepEqual(event.input, { kind: 'voice', fileId: 'opaque-file-id', durationSeconds: 42 });
  assert.equal(event.senderId, String(from.id));
});

const forwardedInvite = {
  chat,
  message_id: 4567,
  text: 'Planning call on Thursday at 14:30.',
  forward_origin: { type: 'hidden_user', sender_user_name: 'Private example sender' },
};

test('attaches only the text from a same-chat forwarded invitation to an explicit calendar reply', () => {
  for (const text of [
    'Add this to my calendar',
    '  ADD THAT TO MY CALENDAR.  ',
    'Add this invitation to the calendar!',
    'Добавь эту встречу в календарь.',
    'Осы кездесуді күнтізбеме қос',
  ]) {
    const event = parseTelegramUpdate({
      update_id: 17,
      message: { chat, from, date: 1_800_000_000, text, reply_to_message: forwardedInvite },
    }, 'bot-1');
    assert.deepEqual(event, {
      provider: 'telegram',
      accountId: 'bot-1',
      eventId: '17',
      receivedAt: new Date(1_800_000_000_000).toISOString(),
      chatId: String(chat.id),
      senderId: String(from.id),
      provenance: 'direct',
      input: { kind: 'text', text },
      forwardedMeetingText: forwardedInvite.text,
    });
  }
});

test('preserves ordinary commands and rejects ineligible forwarded meeting context', () => {
  const text = 'Add this to my calendar';
  const textMessage = { chat, from, date: 1_800_000_000, text };
  const replies = [
    { reply_to_message: 'malformed' },
    { reply_to_message: { ...forwardedInvite, chat: { ...chat, id: chat.id + 1 } } },
    { reply_to_message: { ...forwardedInvite, chat: { ...chat, type: 'group' } } },
    { reply_to_message: { ...forwardedInvite, forward_origin: undefined } },
    { reply_to_message: { ...forwardedInvite, forward_origin: 'malformed' } },
    { reply_to_message: { ...forwardedInvite, text: ' ' } },
    { reply_to_message: { ...forwardedInvite, text: 'a'.repeat(2001) } },
    { reply_to_message: { ...forwardedInvite, text: undefined, voice: { file_id: 'voice', duration: 1 } } },
    { external_reply: forwardedInvite },
  ];
  for (const reply of replies) {
    const event = parseTelegramUpdate({ update_id: 17, message: { ...textMessage, ...reply } }, 'bot-1');
    assert.deepEqual(event?.input, { kind: 'text', text });
    assert.equal(Object.hasOwn(event, 'forwardedMeetingText'), false);
  }

  for (const otherText of ['What is my agenda?', 'She asked: Add this to my calendar', 'Add that to my calendar. Then cancel Monday.']) {
    const event = parseTelegramUpdate({
      update_id: 17, message: { ...textMessage, text: otherText, reply_to_message: forwardedInvite },
    }, 'bot-1');
    assert.deepEqual(event?.input, { kind: 'text', text: otherText });
    assert.equal(Object.hasOwn(event, 'forwardedMeetingText'), false);
  }
  const exactLimit = parseTelegramUpdate({
    update_id: 17, message: { ...textMessage, reply_to_message: { ...forwardedInvite, text: 'a'.repeat(2000) } },
  }, 'bot-1');
  assert.equal(exactLimit?.forwardedMeetingText?.length, 2000);
});

test('a forwarded message, voice note or callback never attaches forwarded meeting context', () => {
  const message = { chat, from, date: 1_800_000_000, text: 'Add this to my calendar', reply_to_message: forwardedInvite };
  const forward = parseTelegramUpdate({
    update_id: 17, message: { ...message, forward_origin: forwardedInvite.forward_origin },
  }, 'bot-1');
  const voice = parseTelegramUpdate({
    update_id: 17, message: { ...message, voice: { file_id: 'voice', duration: 1 } },
  }, 'bot-1');
  const decision = parseTelegramUpdate({
    update_id: 17, callback_query: { id: 'callback', from, data: 'abc', message },
  }, 'bot-1');
  assert.equal(forward?.provenance, 'forwarded');
  assert.equal(voice?.input.kind, 'voice');
  assert.equal(decision?.input.kind, 'decision');
  assert.equal(forward.forwardedMeetingText, undefined);
  assert.equal(voice.forwardedMeetingText, undefined);
  assert.equal(decision.forwardedMeetingText, undefined);
});

test('preserves the actual callback sender and private chat', () => {
  const event = parseTelegramUpdate({
    update_id: 18,
    callback_query: {
      id: 'provider-callback-id',
      from,
      message: { chat, from: { id: 111, is_bot: true }, date: 0 },
      data: 'confirm_OpaqueID',
    },
  }, 'bot-1');

  assert.equal(event?.provenance, 'direct');
  assert.equal(event.chatId, String(chat.id));
  assert.equal(event.senderId, String(from.id));
  assert.deepEqual(event.input, { kind: 'decision', callbackId: 'provider-callback-id', data: 'confirm_OpaqueID' });
});

test('ignores unsupported, malformed and non-private updates', () => {
  const badUpdates = [
    null,
    { update_id: 19, edited_message: { chat, from, date: 1, text: 'hello' } },
    { update_id: 19, message: { chat: { ...chat, type: 'group' }, from, date: 1, text: 'hello' } },
    { update_id: 19, message: { chat, from: { ...from, is_bot: true }, date: 1, text: 'hello' } },
    { update_id: 19, message: { chat, from, date: 9_999_999_999_999, text: 'hello' } },
    { update_id: 19, message: { chat, from, date: 1, voice: { file_id: 42, duration: 1 } } },
    { update_id: 19, callback_query: { id: 'click', from, inline_message_id: 'inline', data: 'abc' } },
    { update_id: 19, callback_query: { id: 'click', from, message: { chat }, data: 'ә'.repeat(33) } },
  ];

  for (const badUpdate of badUpdates) assert.equal(parseTelegramUpdate(badUpdate, 'bot-1'), null);
});

test('authenticates only a matching well-formed webhook secret', () => {
  assert.equal(validTelegramSecret('bot_secret-4', 'bot_secret-4'), true);
  assert.equal(validTelegramSecret('bot_secret-5', 'bot_secret-4'), false);
  assert.equal(validTelegramSecret('different_length', 'bot_secret-4'), false);
  assert.equal(validTelegramSecret(['bot_secret-4'], 'bot_secret-4'), false);
  assert.equal(validTelegramSecret('', ''), false);
  assert.equal(validTelegramSecret('invalid secret', 'invalid secret'), false);
});

test('sends a plain-text reply and acknowledges the callback at the official Bot API', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    return Response.json({ ok: true, result: true });
  };
  const bot = new TelegramBot('12345:fake_token', request);
  await bot.sendText(String(chat.id), 'Preview: *literal text*');
  await bot.answerCallback('click-1');

  assert.deepEqual(calls.map(({ url, init }) => ({
    url,
    method: init?.method,
    body: JSON.parse(String(init?.body)),
  })), [
    {
      url: 'https://api.telegram.org/bot12345:fake_token/sendMessage',
      method: 'POST',
      body: { chat_id: String(chat.id), text: 'Preview: *literal text*', link_preview_options: { is_disabled: true } },
    },
    {
      url: 'https://api.telegram.org/bot12345:fake_token/answerCallbackQuery',
      method: 'POST',
      body: { callback_query_id: 'click-1' },
    },
  ]);
});

test('surfaces a rate limit and preserves retry_after without leaking provider error details', async () => {
  const token = '12345:fake_token';
  const request: typeof fetch = async () => Response.json({
    ok: false, error_code: 429, description: `Provider error with ${token}`, parameters: { retry_after: 4 },
  }, { status: 429 });

  await assert.rejects(() => new TelegramBot(token, request).sendText('100', 'hi'), (error: unknown) => {
    assert.ok(error instanceof TelegramBotApiError);
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 4);
    assert.ok(!String(error).includes(token));
    return true;
  });
});

test('redacts network error details and rejects malformed success responses', async () => {
  const token = '12345:fake_token';
  const request: typeof fetch = async (url) => { throw new Error(`fetch failed: ${String(url)}`); };
  await assert.rejects(() => new TelegramBot(token, request).sendText('100', 'hi'), (error: unknown) => {
    assert.ok(error instanceof TelegramBotApiError);
    assert.ok(!String(error).includes(token));
    return true;
  });
  const malformed: typeof fetch = async () => new Response('bad JSON');
  await assert.rejects(() => new TelegramBot(token, malformed).answerCallback('click'), TelegramBotApiError);
});

test('sends inline buttons and rejects callback payloads above 64 bytes locally', async () => {
  const calls: unknown[] = [];
  const request: typeof fetch = async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true, result: true });
  };
  const bot = new TelegramBot('12345:fake_token', request);
  await bot.sendText('100', 'Move this meeting?', [{ text: 'Confirm', data: 'confirm:id' }, { text: 'Cancel', data: 'cancel:id' }]);
  await assert.rejects(() => bot.sendText('100', 'Bad button', [{ text: 'Undo', data: 'ә'.repeat(33) }]), TelegramBotApiError);
  assert.deepEqual(calls, [{
    chat_id: '100', text: 'Move this meeting?', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [
      [{ text: 'Confirm', callback_data: 'confirm:id' }],
      [{ text: 'Cancel', callback_data: 'cancel:id' }],
    ] },
  }]);
});

test('downloads Ogg Opus from Telegram without trusting the response MIME header', async () => {
  const voice = new Uint8Array(47);
  voice.set(new TextEncoder().encode('OggS'));
  voice[5] = 2;
  voice[26] = 1;
  voice[27] = 19;
  voice.set(new TextEncoder().encode('OpusHead'), 28);
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.redirect, 'error');
    if (calls.length === 1) {
      assert.deepEqual(JSON.parse(String(init?.body)), { file_id: 'opaque-file-id' });
      return Response.json({ ok: true, result: { file_path: 'voice/file_1.oga', file_size: voice.length } });
    }
    return new Response(voice, { headers: { 'content-type': 'application/octet-stream' } });
  };
  const result = await new TelegramBot('12345:fake_token', request).downloadVoice('opaque-file-id');
  assert.equal(result.mimeType, 'audio/ogg');
  assert.deepEqual(new Uint8Array(result.bytes), voice);
  assert.deepEqual(calls, [
    'https://api.telegram.org/bot12345:fake_token/getFile',
    'https://api.telegram.org/file/bot12345:fake_token/voice/file_1.oga',
  ]);
});

test('stops before following invalid file references or oversized metadata', async () => {
  for (const reference of [
    { file_path: 'https://example.org/voice.ogg' },
    { file_path: 'voice/../voice.ogg' },
    { file_path: 'voice/%2e%2e/voice.ogg' },
    { file_path: '/voice/test.ogg' },
    { file_path: 'voice/test.ogg', file_size: 8 * 1024 * 1024 + 1 },
  ]) {
    let requests = 0;
    const request: typeof fetch = async () => {
      requests++;
      return Response.json({ ok: true, result: reference });
    };
    await assert.rejects(() => new TelegramBot('12345:fake_token', request).downloadVoice('opaque-file-id'), TelegramBotApiError);
    assert.equal(requests, 1);
  }
});

test('enforces the voice download limit against a misleading length and cancels the stream', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  const request: typeof fetch = async (url) => String(url).endsWith('/getFile')
    ? Response.json({ ok: true, result: { file_path: 'voice/file_1.oga' } })
    : new Response(body, { headers: { 'content-length': '2' } });
  await assert.rejects(() => new TelegramBot('12345:fake_token', request).downloadVoice('opaque-file-id'), {
    name: 'TelegramBotApiError', status: 413,
  });
  assert.equal(cancelled, true);
});

test('rejects non-Opus content and strips token details from download errors', async () => {
  const token = '12345:fake_token';
  const file = { ok: true, result: { file_path: 'voice/file_1.oga' } };
  const wrongFormat: typeof fetch = async (url) => String(url).endsWith('/getFile')
    ? Response.json(file)
    : new Response('OggS without an Opus header', { headers: { 'content-type': 'audio/ogg' } });
  await assert.rejects(() => new TelegramBot(token, wrongFormat).downloadVoice('opaque-file-id'), {
    name: 'TelegramBotApiError', status: 415,
  });

  const fails: typeof fetch = async (url) => {
    if (String(url).endsWith('/getFile')) return Response.json(file);
    throw new Error(`provider included ${url}`);
  };
  await assert.rejects(() => new TelegramBot(token, fails).downloadVoice('opaque-file-id'), (error: unknown) => {
    assert.ok(error instanceof TelegramBotApiError);
    assert.ok(!String(error).includes(token));
    return true;
  });
});
