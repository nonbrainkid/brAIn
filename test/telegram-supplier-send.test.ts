import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTelegramUpdate, TelegramBot, TelegramBotApiError } from '../src/telegram.js';

const token = '12345:fixture_token';
const recipient = 2 ** 51 + 27;
const chat = { id: recipient, type: 'private' };

test('supplier send returns the message ID for the exact private chat', async () => {
  const text = 'Confirm: a literal *asterisk* and https://example.com';
  let calls = 0;
  const request: typeof fetch = async (url, init) => {
    calls++;
    assert.equal(String(url), `https://api.telegram.org/bot${token}/sendMessage`);
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      chat_id: String(recipient), text, link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true, result: { message_id: 2457, chat, text } });
  };
  const bot = new TelegramBot(token, request);
  assert.deepEqual(await bot.sendTextWithReceipt(String(recipient), text), { messageId: 2457 });
  assert.equal(calls, 1);
});

test('supplier send rejects an invalid private destination before sending', async () => {
  const request: typeof fetch = async () => assert.fail('Invalid destinations must never reach fetch');
  const bot = new TelegramBot(token, request);
  for (const badId of ['@recipient', '-100', '0', '0100', '9007199254740992']) {
    await assert.rejects(() => bot.sendTextWithReceipt(badId, 'Inquiry'), (error: unknown) => {
      assert.ok(error instanceof TelegramBotApiError);
      assert.equal(error.status, 400);
      return true;
    });
  }
});

test('supplier send classifies malformed, missing and mismatched receipts as unknown', async () => {
  const resultOptions = [
    undefined,
    true,
    { message_id: 0, chat },
    { message_id: -1, chat },
    { message_id: '2457', chat },
    { message_id: 2457, chat: { ...chat, id: recipient + 1 } },
    { message_id: 2457, chat: { ...chat, type: 'group' } },
    { message_id: 2457 },
  ];
  for (const result of resultOptions) {
    const request: typeof fetch = async () => Response.json({ ok: true, result });
    await assert.rejects(() => new TelegramBot(token, request).sendTextWithReceipt(String(recipient), 'Inquiry'), unknownDelivery);
  }
});

function unknownDelivery(error: unknown): boolean {
  assert.ok(error instanceof TelegramBotApiError);
  assert.equal(error.status, undefined);
  assert.equal(error.retryAfterSeconds, undefined);
  assert.ok(!error.message.includes(token));
  return true;
}

test('supplier send preserves structured rejection statuses and rate limit delay', async () => {
  for (const code of [400, 401, 403, 404, 429]) {
    const request: typeof fetch = async () => Response.json({
      ok: false, error_code: code, description: `Provider error with ${token}`,
      ...(code === 429 ? { parameters: { retry_after: 12 } } : {}),
    }, { status: code });
    await assert.rejects(() => new TelegramBot(token, request).sendTextWithReceipt(String(recipient), 'Inquiry'), (error: unknown) => {
      assert.ok(error instanceof TelegramBotApiError);
      assert.equal(error.status, code);
      assert.equal(error.retryAfterSeconds, code === 429 ? 12 : undefined);
      assert.ok(!error.message.includes(token));
      return true;
    });
  }
});

test('supplier send treats ambiguous responses as unknown without retrying', async () => {
  const responses = [
    new Response('broken success'),
    new Response('gateway rejection', { status: 429 }),
    Response.json({ ok: true, error_code: 403, result: { message_id: 2457, chat } }),
    Response.json({ ok: true, error_code: 403, result: { message_id: 2457, chat } }, { status: 403 }),
    Response.json({ ok: false, error_code: 429, parameters: { retry_after: 12 } }, { status: 502 }),
    Response.json({ ok: false, error_code: 500 }, { status: 500 }),
  ];
  for (const response of responses) {
    let calls = 0;
    const request: typeof fetch = async () => { calls++; return response; };
    await assert.rejects(() => new TelegramBot(token, request).sendTextWithReceipt(String(recipient), 'Inquiry'), unknownDelivery);
    assert.equal(calls, 1);
  }
  const disconnected: typeof fetch = async () => { throw new Error(`Fail after send with ${token}`); };
  await assert.rejects(() => new TelegramBot(token, disconnected).sendTextWithReceipt(String(recipient), 'Inquiry'), unknownDelivery);
});

test('supplier approval callbacks require an original private bot message', () => {
  const from = { id: recipient };
  for (const data of ['sj:abcdefghijklmnopqrstuv0123456789', 'ss:aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa']) {
    const callback_query = { id: 'button', from, data, message: { chat } };
    assert.equal(parseTelegramUpdate({ update_id: 17, callback_query }, 'bot-1')?.input.kind, 'decision');
    assert.equal(parseTelegramUpdate({ update_id: 18, callback_query: {
      ...callback_query, message: { chat, forward_origin: { type: 'user' } },
    } }, 'bot-1'), null);
  }
});
