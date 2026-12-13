import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { whatsappCloudAccountId, whatsappCloudSettings } from '../src/config.js';
import {
  cloudPayload, maskWhatsAppAddress, parseWhatsAppCloudWebhook, renderWhatsAppCloudReply, splitWhatsAppText, verifyWhatsAppSignature,
  WhatsAppButtonBinder, WhatsAppCloudClient, WhatsAppCloudError, whatsappVerificationChallenge, withinServiceWindow,
} from '../src/whatsapp-cloud.js';

const appSecret = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const route = { accountId: whatsappCloudAccountId('106540352242922'), phoneNumberId: '106540352242922' };
const sender = { from: '77011234512', from_user_id: 'KZ.13491208655302741918' };

function cloudWebhook(messages: unknown[], statuses: unknown[] = [], phoneNumberId = route.phoneNumberId) {
  return { object: 'whatsapp_business_account', entry: [{ id: '102290129340398', changes: [{ field: 'messages', value: {
    messaging_product: 'whatsapp', metadata: { display_phone_number: '15550783881', phone_number_id: phoneNumberId },
    contacts: [{ profile: { name: 'Synthetic' }, wa_id: sender.from, user_id: sender.from_user_id }],
    ...(messages.length ? { messages } : {}), ...(statuses.length ? { statuses } : {}),
  } }] }] };
}

function sign(body: Buffer, secret = appSecret): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

test('signature: valid HMAC over the raw body passes; missing, malformed, wrong secret and tampered bodies fail', () => {
  const raw = Buffer.from(JSON.stringify(cloudWebhook([{ ...sender, id: 'wamid.A', timestamp: '1796000000', type: 'text', text: { body: 'привет' } }])));
  assert.equal(verifyWhatsAppSignature(raw, sign(raw), appSecret), true);
  assert.equal(verifyWhatsAppSignature(raw, sign(raw).toUpperCase().replace('SHA256=', 'sha256='), appSecret), true);
  assert.equal(verifyWhatsAppSignature(raw, undefined, appSecret), false);
  assert.equal(verifyWhatsAppSignature(raw, '', appSecret), false);
  assert.equal(verifyWhatsAppSignature(raw, sign(raw).replace('sha256=', 'sha1='), appSecret), false);
  assert.equal(verifyWhatsAppSignature(raw, `${sign(raw)}00`, appSecret), false);
  assert.equal(verifyWhatsAppSignature(raw, sign(raw, 'another-secret-value-1234567890'), appSecret), false);
  // Re-serializing the same JSON (whitespace, escaped unicode) is a different byte string and must fail.
  const reserialized = Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8')), null, 1));
  assert.equal(verifyWhatsAppSignature(reserialized, sign(raw), appSecret), false);
  const tampered = Buffer.from(raw.toString('utf8').replace('привет', 'привеТ'));
  assert.equal(verifyWhatsAppSignature(tampered, sign(raw), appSecret), false);
});

test('verification handshake echoes the challenge only for subscribe with the exact token', () => {
  const token = 'verify-token-0123456789';
  assert.equal(whatsappVerificationChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '1158201444' }, token), '1158201444');
  assert.equal(whatsappVerificationChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': `${token}x`, 'hub.challenge': '1' }, token), null);
  assert.equal(whatsappVerificationChallenge({ 'hub.mode': 'unsubscribe', 'hub.verify_token': token, 'hub.challenge': '1' }, token), null);
  assert.equal(whatsappVerificationChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': token }, token), null);
  assert.equal(whatsappVerificationChallenge({ 'hub.mode': 'subscribe', 'hub.verify_token': token, 'hub.challenge': '<script>' }, token), null);
  assert.equal(whatsappVerificationChallenge(null, token), null);
});

test('parses text, reply buttons, list replies, locations and voice into 1:1 inbox events keyed by the BSUID', () => {
  const at = { timestamp: '1796000000' };
  const batch = parseWhatsAppCloudWebhook(cloudWebhook([
    { ...sender, ...at, id: 'wamid.TEXT', type: 'text', text: { body: 'Встреча завтра в 15:00' } },
    { ...sender, ...at, id: 'wamid.BTN', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'c:abc~mac', title: 'Да' } } },
    { ...sender, ...at, id: 'wamid.LIST', type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'u:abc:0~mac', title: 'Отменить', description: 'x' } } },
    { ...sender, ...at, id: 'wamid.LOC', type: 'location', location: { latitude: 43.2389, longitude: 76.8897, name: 'Place', address: 'Street' } },
    { ...sender, ...at, id: 'wamid.VOICE', type: 'audio', audio: { id: '1234567890', mime_type: 'audio/ogg; codecs=opus', voice: true } },
    { ...sender, ...at, id: 'wamid.FWD', type: 'text', text: { body: 'forwarded' }, context: { forwarded: true } },
  ]), route);
  assert.equal(batch.events.length, 6);
  assert.equal(batch.ignored, 0);
  const [text, button, list, location, voice, forwarded] = batch.events;
  assert.deepEqual(text, {
    provider: 'whatsapp', accountId: route.accountId, eventId: 'wamid.TEXT', receivedAt: new Date(1796000000 * 1000).toISOString(),
    chatId: sender.from_user_id, senderId: sender.from_user_id, provenance: 'direct',
    whatsapp: { phone: sender.from, userId: sender.from_user_id }, input: { kind: 'text', text: 'Встреча завтра в 15:00' },
  });
  assert.deepEqual(button?.input, { kind: 'decision', callbackId: 'wamid.BTN', data: 'c:abc~mac' });
  assert.deepEqual(list?.input, { kind: 'decision', callbackId: 'wamid.LIST', data: 'u:abc:0~mac' });
  assert.deepEqual(location?.sharedLocation, { latitude: 43.2389, longitude: 76.8897 });
  assert.deepEqual(location?.input, { kind: 'text', text: '/location' });
  assert.deepEqual(voice?.input, { kind: 'voice', fileId: '1234567890', durationSeconds: 0 });
  assert.equal(forwarded?.provenance, 'forwarded');
});

test('a hidden phone number keys the sender by BSUID; a missing BSUID falls back to the phone number', () => {
  const batch = parseWhatsAppCloudWebhook(cloudWebhook([
    { from_user_id: sender.from_user_id, id: 'wamid.U', timestamp: '1796000000', type: 'text', text: { body: 'hi' } },
    { from: sender.from, id: 'wamid.P', timestamp: '1796000000', type: 'text', text: { body: 'hi' } },
    { id: 'wamid.NONE', timestamp: '1796000000', type: 'text', text: { body: 'hi' } },
  ]), route);
  assert.deepEqual(batch.events.map(({ senderId, whatsapp }) => [senderId, whatsapp]), [
    [sender.from_user_id, { userId: sender.from_user_id }], [sender.from, { phone: sender.from }],
  ]);
  assert.equal(batch.ignored, 1);
});

test('status callbacks are only counted; other numbers, groups, reactions and malformed messages are ignored', () => {
  const statuses = [{ id: 'wamid.S1', status: 'delivered', timestamp: '1796000000', recipient_id: sender.from },
    { id: 'wamid.S2', status: 'read', timestamp: '1796000001', recipient_id: sender.from }];
  const onlyStatuses = parseWhatsAppCloudWebhook(cloudWebhook([], statuses), route);
  assert.deepEqual(onlyStatuses, { events: [], statuses: 2, ignored: 0 });
  const message = { ...sender, id: 'wamid.X', timestamp: '1796000000', type: 'text', text: { body: 'hi' } };
  assert.deepEqual(parseWhatsAppCloudWebhook(cloudWebhook([message], [], '999999999'), route), { events: [], statuses: 0, ignored: 1 });
  const ignored = parseWhatsAppCloudWebhook(cloudWebhook([
    { ...message, id: 'wamid.G', group_id: '120363000000000000' },
    { ...message, id: 'wamid.R', type: 'reaction', reaction: { message_id: 'wamid.X', emoji: '👍' } },
    { ...message, id: 'wamid.E', text: { body: '   ' } },
    { ...message, id: 'wamid.T', timestamp: 'soon' },
    { ...message, id: 'wamid.L', text: { body: 'x'.repeat(4097) } },
  ]), route);
  assert.deepEqual(ignored, { events: [], statuses: 0, ignored: 5 });
  assert.deepEqual(parseWhatsAppCloudWebhook({ object: 'page', entry: [] }, route), { events: [], statuses: 0, ignored: 0 });
  assert.deepEqual(parseWhatsAppCloudWebhook({ ...cloudWebhook([message]), entry: [{ changes: [{ field: 'account_update', value: {} }] }] }, route),
    { events: [], statuses: 0, ignored: 0 });
});

test('images, documents, stickers and non-voice audio become one unsupported-message event', () => {
  const at = { ...sender, timestamp: '1796000000' };
  const batch = parseWhatsAppCloudWebhook(cloudWebhook([
    { ...at, id: 'wamid.I', type: 'image', image: { id: '1', mime_type: 'image/jpeg' } },
    { ...at, id: 'wamid.D', type: 'document', document: { id: '2' } },
    { ...at, id: 'wamid.S', type: 'sticker', sticker: { id: '3' } },
    { ...at, id: 'wamid.A', type: 'audio', audio: { id: '4', mime_type: 'audio/mpeg' } },
  ]), route);
  assert.equal(batch.events.length, 4);
  assert.ok(batch.events.every((event) => event.unsupportedMessage === true && event.input.kind === 'text'));
});

test('replies split within 4096 characters at paragraph boundaries', () => {
  const paragraph = 'а'.repeat(3000);
  const parts = splitWhatsAppText(`${paragraph}\n\n${paragraph}\n\n${paragraph}`);
  assert.equal(parts.length, 3);
  assert.ok(parts.every((part) => [...part].length <= 4096));
  assert.deepEqual(parts, [paragraph, paragraph, paragraph]);
  const hard = splitWhatsAppText('я'.repeat(9000));
  assert.deepEqual(hard.map((part) => [...part].length), [4096, 4096, 808]);
  assert.deepEqual(splitWhatsAppText('short'), ['short']);
  const rendered = renderWhatsAppCloudReply({ text: `${paragraph}\n${paragraph}` }, (data) => data);
  assert.deepEqual(rendered.messages.map(({ kind }) => kind), ['text', 'text']);
});

test('buttons map to reply buttons, then a list, then a numbered menu; Telegram-only parts degrade to text', () => {
  const bind = (data: string) => `${data}~sig`;
  const two = renderWhatsAppCloudReply({ text: 'Сохранить?', buttons: [{ text: 'Да', data: 'c:1' }, { text: 'Нет', data: 'd:1' }] }, bind);
  assert.deepEqual(two, { menu: null, messages: [{ kind: 'buttons', body: 'Сохранить?',
    buttons: [{ id: 'c:1~sig', title: 'Да' }, { id: 'd:1~sig', title: 'Нет' }] }] });

  const long = renderWhatsAppCloudReply({ text: 'Выбор', buttons: [{ text: 'Очень длинная подпись кнопки', data: 'x:1' }] }, bind);
  assert.equal(long.messages[0]?.kind, 'list');
  const row = long.messages[0]?.kind === 'list' ? long.messages[0].rows[0] : undefined;
  assert.equal([...(row?.title ?? '')].length <= 24, true);
  assert.equal(row?.description, 'Очень длинная подпись кнопки');

  const five = Array.from({ length: 5 }, (_, index) => ({ text: `Вариант ${index + 1}`, data: `o:${index}` }));
  const list = renderWhatsAppCloudReply({ text: 'Выберите', buttons: five }, bind);
  assert.equal(list.menu, null);
  assert.deepEqual(list.messages, [{ kind: 'list', body: 'Выберите', button: 'Выбрать',
    rows: five.map(({ text, data }) => ({ id: `${data}~sig`, title: text })) }]);

  const twelve = Array.from({ length: 12 }, (_, index) => ({ text: `Пункт ${index + 1}`, data: `o:${index}` }));
  const numbered = renderWhatsAppCloudReply({ text: 'Настройки', buttons: twelve }, bind);
  assert.deepEqual(numbered.menu, twelve.map(({ data }) => data));
  assert.equal(numbered.messages.length, 1);
  assert.equal(numbered.messages[0]?.kind, 'text');
  const menuText = numbered.messages[0]?.kind === 'text' ? numbered.messages[0].text : '';
  assert.match(menuText, /^Настройки\n\n1\. Пункт 1\n/u);
  assert.match(menuText, /12\. Пункт 12\n\nОтветьте номером от 1 до 12\.$/u);

  const stars = renderWhatsAppCloudReply({ text: 'Доступ закрыт', buttons: [{ text: 'Оплатить 100 ⭐', data: 'pay:buy' }] }, bind);
  assert.deepEqual(stars.messages, [{ kind: 'text', text: 'Доступ закрыт\n\nОплата через Telegram Stars доступна только в Telegram-боте brAIn.' }]);

  const contact = renderWhatsAppCloudReply({ text: 'Поделитесь номером', contactRequest: { button: 'Поделиться контактом' } }, bind, 'en');
  assert.equal(contact.messages[0]?.kind, 'text');
  assert.match(contact.messages[0]?.kind === 'text' ? contact.messages[0].text : '', /confirmed only in Telegram/u);

  const location = renderWhatsAppCloudReply({ text: 'Позвоните 112', locationRequest: { button: '📍' } }, bind);
  assert.deepEqual(location.messages, [{ kind: 'location-request', body: 'Позвоните 112' }]);

  const duplicates = renderWhatsAppCloudReply({ text: 'x', buttons: [{ text: 'A', data: 'a' }, { text: 'A', data: 'b' }] }, bind);
  assert.equal(duplicates.messages[0]?.kind, 'list');
  const longBody = renderWhatsAppCloudReply({ text: 'б'.repeat(1500), buttons: [{ text: 'Ок', data: 'ok' }] }, bind);
  assert.deepEqual(longBody.messages.map(({ kind }) => kind), ['list']);
});

test('button ids are bound to their recipient and cannot be forged or replayed by another chat', () => {
  const binder = new WhatsAppButtonBinder(Buffer.alloc(32, 7));
  const id = binder.bind('identity-a', 'c:7a1f');
  assert.ok(id.length <= 200);
  assert.equal(binder.verify('identity-a', id), 'c:7a1f');
  assert.equal(binder.verify('identity-b', id), null);
  assert.equal(binder.verify('identity-a', id.replace('c:7a1f', 'd:7a1f')), null);
  assert.equal(binder.verify('identity-a', 'c:7a1f'), null);
  assert.equal(binder.verify('identity-a', `${id}x`), null);
  assert.equal(new WhatsAppButtonBinder(Buffer.alloc(32, 8)).verify('identity-a', id), null);
});

test('the 24-hour customer service window closes free-form sends', () => {
  const now = new Date('2026-12-08T12:00:00Z');
  assert.equal(withinServiceWindow(new Date('2026-12-08T11:59:00Z'), now), true);
  assert.equal(withinServiceWindow('2026-12-07T12:10:00Z', now), true);
  assert.equal(withinServiceWindow('2026-12-07T12:00:00Z', now), false);
  assert.equal(withinServiceWindow('2026-12-07T12:04:00Z', now), false);
  assert.equal(withinServiceWindow(null, now), false);
  assert.equal(withinServiceWindow('not a date', now), false);
});

test('masks numbers as "+7 7•• ••• •• 12" and never shows the middle digits', () => {
  assert.equal(maskWhatsAppAddress({ phone: '77011234512' }), '+7 7•• ••• •• 12');
  assert.equal(maskWhatsAppAddress({ phone: '998901234567' }), '+99 8•• ••• •• 67');
  assert.equal(maskWhatsAppAddress({ userId: 'KZ.13491208655302741918' }), 'WhatsApp KZ …1918');
  assert.doesNotMatch(maskWhatsAppAddress({ phone: '77011234512' }), /0112345/u);
});

test('payloads follow the Cloud API shapes and refuse values over the interactive limits', () => {
  const to = { phone: '77011234512', userId: 'KZ.1' };
  assert.deepEqual(cloudPayload(to, { kind: 'text', text: 'hi' }), {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: '77011234512', type: 'text', text: { body: 'hi', preview_url: false } });
  assert.deepEqual(cloudPayload({ userId: 'KZ.1' }, { kind: 'location-request', body: 'Где вы?' }), {
    messaging_product: 'whatsapp', recipient_type: 'individual', recipient: 'KZ.1', type: 'interactive',
    interactive: { type: 'location_request_message', body: { text: 'Где вы?' }, action: { name: 'send_location' } } });
  assert.deepEqual(cloudPayload(to, { kind: 'buttons', body: 'b', buttons: [{ id: 'a~s', title: 'A' }] }).interactive, {
    type: 'button', body: { text: 'b' }, action: { buttons: [{ type: 'reply', reply: { id: 'a~s', title: 'A' } }] } });
  assert.throws(() => cloudPayload(to, { kind: 'buttons', body: 'b', buttons: Array.from({ length: 4 }, (_, i) => ({ id: `${i}`, title: `${i}` })) }));
  assert.throws(() => cloudPayload(to, { kind: 'buttons', body: 'b', buttons: [{ id: 'a', title: 'x'.repeat(21) }] }));
  assert.throws(() => cloudPayload(to, { kind: 'list', body: 'b', button: 'Go', rows: Array.from({ length: 11 }, (_, i) => ({ id: `${i}`, title: `${i}` })) }));
  assert.throws(() => cloudPayload(to, { kind: 'text', text: 'x'.repeat(4097) }));
  assert.throws(() => cloudPayload({}, { kind: 'text', text: 'hi' }));
});

function fakeGraph(responses: Array<{ status: number; body: unknown; headers?: Record<string, string> } | 'network'>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const request = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift();
    if (!next || next === 'network') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(next.body), { status: next.status, headers: next.headers });
  }) as typeof fetch;
  return { request, calls };
}
const settings = { phoneNumberId: '106540352242922', accessToken: 'EAAG-test-token-0123456789', apiVersion: 'v27.0' };
const ok = { status: 200, body: { messaging_product: 'whatsapp', contacts: [{ input: '77011234512', wa_id: '77011234512' }], messages: [{ id: 'wamid.SENT' }] } };

test('client posts to /{phone-number-id}/messages with the bearer token and returns the message id', async () => {
  const graph = fakeGraph([ok]);
  const client = new WhatsAppCloudClient(settings, { request: graph.request, sleep: async () => undefined });
  assert.equal(await client.send({ phone: '77011234512' }, { kind: 'text', text: 'hi' }), 'wamid.SENT');
  assert.equal(graph.calls[0]?.url, 'https://graph.facebook.com/v27.0/106540352242922/messages');
  assert.equal(new Headers(graph.calls[0]?.init.headers).get('authorization'), `Bearer ${settings.accessToken}`);
  assert.equal(graph.calls[0]?.init.redirect, 'error');
});

test('client retries 429, 5xx and rate-limit codes with backoff, but never a closed window or an unknown outcome', async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => { waits.push(ms); };
  const limited = fakeGraph([{ status: 429, body: { error: { code: 130429 } }, headers: { 'retry-after': '3' } },
    { status: 500, body: { error: { code: 131000 } } }, ok]);
  const client = new WhatsAppCloudClient(settings, { request: limited.request, sleep });
  assert.equal(await client.send({ phone: '77011234512' }, { kind: 'text', text: 'hi' }), 'wamid.SENT');
  assert.deepEqual(waits, [3000, 2000]);

  const pair = fakeGraph([{ status: 400, body: { error: { code: 131056 } } }, ok]);
  assert.equal(await new WhatsAppCloudClient(settings, { request: pair.request, sleep }).send({ phone: '1234567' }, { kind: 'text', text: 'x' }), 'wamid.SENT');

  const exhausted = fakeGraph([{ status: 503, body: {} }, { status: 503, body: {} }, { status: 503, body: {} }, ok]);
  await assert.rejects(new WhatsAppCloudClient(settings, { request: exhausted.request, sleep }).send({ phone: '1234567' }, { kind: 'text', text: 'x' }),
    (error: unknown) => error instanceof WhatsAppCloudError && error.status === 503);
  assert.equal(exhausted.calls.length, 3);

  const closed = fakeGraph([{ status: 400, body: { error: { code: 131047, message: 'Re-engagement message' } } }, ok]);
  await assert.rejects(new WhatsAppCloudClient(settings, { request: closed.request, sleep }).send({ phone: '1234567' }, { kind: 'text', text: 'x' }),
    (error: unknown) => error instanceof WhatsAppCloudError && error.code === 131047 && !error.message.includes('Re-engagement'));
  assert.equal(closed.calls.length, 1);

  const network = fakeGraph(['network', ok]);
  await assert.rejects(new WhatsAppCloudClient(settings, { request: network.request, sleep }).send({ phone: '1234567' }, { kind: 'text', text: 'x' }),
    (error: unknown) => error instanceof WhatsAppCloudError && error.outcomeUnknown);
  assert.equal(network.calls.length, 1);
});

test('client paces messages to one recipient locally before Meta’s pair rate limit', async () => {
  let clock = 0;
  const waits: number[] = [];
  const graph = fakeGraph(Array.from({ length: 4 }, () => ok));
  const client = new WhatsAppCloudClient(settings, { request: graph.request, now: () => clock, perRecipientPerMinute: 2,
    sleep: async (ms) => { waits.push(ms); clock += ms; } });
  await client.send({ phone: '1234567' }, { kind: 'text', text: '1' });
  await client.send({ phone: '1234567' }, { kind: 'text', text: '2' });
  await client.send({ phone: '7654321' }, { kind: 'text', text: 'other recipient is not delayed' });
  assert.deepEqual(waits, []);
  clock = 50_000;
  await client.send({ phone: '1234567' }, { kind: 'text', text: '3' });
  assert.deepEqual(waits, [10_000]);
});

test('settings: off by default and unchanged; on requires every credential and names only the variables', () => {
  assert.deepEqual(whatsappCloudSettings({}), { enabled: false });
  assert.deepEqual(whatsappCloudSettings({ WHATSAPP_CLOUD_ENABLED: 'yes', WHATSAPP_CLOUD_ACCESS_TOKEN: 'x' }), { enabled: false });
  const secret = 'EAAG-secret-token-value-0123456789';
  assert.throws(() => whatsappCloudSettings({ WHATSAPP_CLOUD_ENABLED: 'true', WHATSAPP_CLOUD_ACCESS_TOKEN: secret }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /WHATSAPP_CLOUD_PHONE_NUMBER_ID, WHATSAPP_CLOUD_APP_SECRET, WHATSAPP_CLOUD_VERIFY_TOKEN/u);
    assert.doesNotMatch(error.message, /EAAG-secret/u);
    return true;
  });
  const full = {
    WHATSAPP_CLOUD_ENABLED: 'true', WHATSAPP_CLOUD_PHONE_NUMBER_ID: '106540352242922', WHATSAPP_CLOUD_ACCESS_TOKEN: secret,
    WHATSAPP_CLOUD_APP_SECRET: appSecret, WHATSAPP_CLOUD_VERIFY_TOKEN: 'verify-token-0123456789',
  };
  assert.deepEqual(whatsappCloudSettings(full), { enabled: true, phoneNumberId: '106540352242922', accessToken: secret, appSecret,
    verifyToken: 'verify-token-0123456789', apiVersion: 'v27.0' });
  assert.equal((whatsappCloudSettings({ ...full, WHATSAPP_CLOUD_API_VERSION: 'v28.0', WHATSAPP_CLOUD_DISPLAY_NUMBER: '77001234567' }) as { apiVersion: string }).apiVersion, 'v28.0');
  assert.throws(() => whatsappCloudSettings({ ...full, WHATSAPP_CLOUD_API_VERSION: '27' }), /WHATSAPP_CLOUD_API_VERSION/u);
  assert.throws(() => whatsappCloudSettings({ ...full, WHATSAPP_CLOUD_VERIFY_TOKEN: 'short' }), /WHATSAPP_CLOUD_VERIFY_TOKEN/u);
});
