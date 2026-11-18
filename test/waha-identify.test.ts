import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifyWahaChat, WahaIdentifyError, wahaTestMarker } from '../src/waha-identify.js';

const checkedAt = Date.parse('2026-11-17T09:00:00Z');
const acceptFrom = '2026-11-17T08:45:00Z';
const chatId = '12345@lid';
const options = { baseUrl: 'http://127.0.0.1:3010', apiKey: 'fixture-waha-secret', session: 'default', acceptFrom };
const now = () => checkedAt;
const message = (overrides: Record<string, unknown> = {}) => ({
  id: 'false_12345@lid_SYNTHETIC', timestamp: checkedAt / 1000 - 1, from: chatId, fromMe: false,
  hasMedia: false, body: wahaTestMarker, _data: { type: 'chat', isForwarded: false }, ...overrides,
});
const reason = (expected: WahaIdentifyError['reason']) => (error: unknown) => error instanceof WahaIdentifyError && error.reason === expected;

test('an unpaired session stops before chats or account messages are read', async () => {
  for (const status of ['SCAN_QR_CODE', 'SCANNING', 'STARTING', 'STOPPED', 'FAILED']) {
    let calls = 0;
    await assert.rejects(identifyWahaChat(options, async (url) => {
      calls += 1;
      assert.equal(String(url), `${options.baseUrl}/api/sessions/default`);
      return Response.json({ name: 'default', status, me: { id: 'unrelated-account' } });
    }, now), (error) => error instanceof WahaIdentifyError && error.reason === 'not-working' && error.sessionStatus === status);
    assert.equal(calls, 1);
  }
});

test('identifies only the exact recent direct marker in a private chat and sends credentials only in a nonredirecting GET', async () => {
  const paths: string[] = [];
  const found = await identifyWahaChat(options, async (input, init) => {
    const url = new URL(String(input));
    paths.push(url.pathname);
    assert.equal(url.origin, options.baseUrl);
    assert.equal(url.href.includes(options.apiKey), false);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.body, undefined);
    assert.equal(new Headers(init?.headers).get('X-Api-Key'), options.apiKey);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    if (url.pathname.endsWith('/sessions/default')) return Response.json({ name: 'default', status: 'WORKING' });
    if (url.pathname.endsWith('/chats')) {
      assert.equal(url.search, '?limit=10&offset=0&sortBy=conversationTimestamp&sortOrder=desc');
      return Response.json([{ id: '123@g.us' }, { id: chatId }, { id: chatId }, { id: 'status@broadcast' }]);
    }
    assert.equal(url.pathname, '/api/default/chats/12345%40lid/messages');
    assert.equal(url.searchParams.get('limit'), '5');
    assert.equal(url.searchParams.get('downloadMedia'), 'false');
    assert.equal(url.searchParams.get('filter.fromMe'), 'false');
    assert.equal(url.searchParams.get('filter.timestamp.gte'), String(Date.parse(acceptFrom) / 1000));
    return Response.json([message(), message()]);
  }, now);
  assert.equal(found, chatId);
  assert.equal(paths.length, 3);
});

test('forwarded, quoted, old, sent, future, media, mismatched-chat and partial markers never identify a chat', async () => {
  const invalid = [
    message({ isForwarded: true }), message({ _data: null }), message({ replyTo: { id: 'quoted' } }),
    message({ hasQuotedMsg: true }), message({ timestamp: Date.parse(acceptFrom) / 1000 - 1 }),
    message({ fromMe: true }), message({ timestamp: checkedAt / 1000 + 121 }), message({ hasMedia: true }),
    message({ from: '98765@c.us' }), message({ body: `Please ${wahaTestMarker}` }), message({ body: ` ${wahaTestMarker} ` }),
  ];
  for (const payload of invalid) {
    let calls = 0;
    await assert.rejects(identifyWahaChat(options, async () => {
      calls += 1;
      if (calls === 1) return Response.json({ name: 'default', status: 'WORKING' });
      if (calls === 2) return Response.json([{ id: chatId }]);
      return Response.json([payload]);
    }, now), reason('not-found'));
    assert.equal(calls, 3);
  }
});

test('the marker must identify exactly one chat', async () => {
  const otherChat = '98765@c.us';
  await assert.rejects(identifyWahaChat(options, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/sessions/default')) return Response.json({ name: 'default', status: 'WORKING' });
    if (url.pathname.endsWith('/chats')) return Response.json([{ id: chatId }, { id: otherChat }]);
    const from = decodeURIComponent(url.pathname.split('/')[4]!);
    return Response.json([message({ from })]);
  }, now), reason('ambiguous'));
});

test('candidate fetches stop at ten listed chats and five messages per chat', async () => {
  let reads = 0;
  await assert.rejects(identifyWahaChat(options, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/sessions/default')) return Response.json({ name: 'default', status: 'WORKING' });
    if (url.pathname.endsWith('/chats')) return Response.json(Array.from({ length: 15 }, (_, index) => ({ id: `${10000 + index}@c.us` })));
    reads += 1;
    const from = decodeURIComponent(url.pathname.split('/')[4]!);
    return Response.json([...Array.from({ length: 5 }, () => message({ from, body: 'Other synthetic text' })), message({ from })]);
  }, now), reason('not-found'));
  assert.equal(reads, 10);
});

test('provider and configuration failures expose sanitized reasons without response content or secrets', async () => {
  const sensitive = 'private provider body fixture-waha-secret';
  for (const request of [
    async () => new Response(sensitive, { status: 401 }),
    async () => { throw new Error(sensitive); },
    async () => new Response(sensitive, { status: 200 }),
  ]) {
    await assert.rejects(identifyWahaChat(options, request, now), (error) => {
      assert.ok(error instanceof WahaIdentifyError);
      assert.equal(JSON.stringify([error.message, error.reason, error.status, error.sessionStatus]).includes(options.apiKey), false);
      assert.equal(error.message.includes('private provider body'), false);
      return true;
    });
  }
  for (const patch of [
    { baseUrl: 'http://user:secret@127.0.0.1:3010' }, { baseUrl: 'http://127.0.0.1:3010?key=secret' },
    { session: '../other' }, { acceptFrom: 'invalid' }, { acceptFrom: '2026-11-18T00:00:00Z' },
  ]) {
    await assert.rejects(identifyWahaChat({ ...options, ...patch }, async () => assert.fail('Invalid settings made a request'), now),
      reason('configuration'));
  }
});

test('identifies a direct GOWS marker from its validated protobuf data without WEBJS forwarding fields', async () => {
  const timestamp = checkedAt / 1000 - 1;
  const payload = message({ id: `false_${chatId}_GOWS`, timestamp,
    _data: { Info: { ID: 'GOWS', Chat: chatId, IsGroup: false, IsFromMe: false,
      Timestamp: new Date(timestamp * 1000).toISOString() }, Message: { conversation: wahaTestMarker } } });
  for (const forwarded of [false, true]) {
    let calls = 0;
    const request: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) return Response.json({ name: 'default', status: 'WORKING' });
      if (calls === 2) return Response.json([{ id: chatId }]);
      const input = forwarded ? { ...payload, _data: { ...payload._data,
        Message: { extendedTextMessage: { text: wahaTestMarker, contextInfo: { isForwarded: true } } } } } : payload;
      return Response.json([input]);
    };
    const found = identifyWahaChat({ ...options, engine: 'GOWS' }, request, now);
    if (forwarded) await assert.rejects(found, reason('not-found'));
    else assert.equal(await found, chatId);
  }
});

test('a verified incoming GOWS phone alias identifies the actual LID webhook route', async () => {
  const listedChat = '98765@c.us';
  const timestamp = checkedAt / 1000 - 1;
  const info = { ID: 'GOWS', Chat: chatId, Sender: chatId, SenderAlt: '98765@s.whatsapp.net',
    RecipientAlt: '', IsGroup: false, IsFromMe: false, Timestamp: new Date(timestamp * 1000).toISOString() };
  const payload = message({ id: `false_${chatId}_GOWS`, timestamp,
    _data: { Info: info, Message: { conversation: wahaTestMarker } } });
  const identify = async (incoming: unknown) => {
    let calls = 0;
    return identifyWahaChat({ ...options, engine: 'GOWS' }, async () => {
      calls += 1;
      if (calls === 1) return Response.json({ name: 'default', status: 'WORKING' });
      if (calls === 2) return Response.json([{ id: listedChat }]);
      return Response.json([incoming]);
    }, now);
  };
  assert.equal(await identify(payload), chatId);
  for (const patch of [
    { Info: { ...info, SenderAlt: undefined } }, { Info: { ...info, SenderAlt: '54321@s.whatsapp.net' } },
    { Info: { ...info, Sender: '54321@lid' } },
    { Info: { ...info, SenderAlt: undefined, RecipientAlt: '98765@s.whatsapp.net' } },
    { Info: { ...info, IsFromMe: true } }, { Info: { ...info, IsGroup: true } },
  ]) {
    await assert.rejects(identify({ ...payload, _data: { ...payload._data, ...patch } }), reason('not-found'));
  }
  await assert.rejects(identify({ ...payload, replyTo: { id: 'quoted' } }), reason('not-found'));
  await assert.rejects(identify({ ...payload, timestamp: Date.parse(acceptFrom) / 1000 - 1 }), reason('not-found'));
});
