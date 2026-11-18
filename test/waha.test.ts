import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { parseWahaEvent, validWahaSignature, WahaSender } from '../src/waha.js';
import { BrainAgent } from '../src/agent.js';
import type { Journal } from '../src/action-journal.js';
import type { Workspace } from '../src/agent-contracts.js';

const event = {
  event: 'message',
  session: 'demo',
  payload: {
    id: 'false_12345@lid_FIXTURE',
    timestamp: 1_794_900_000,
    from: '12345@lid',
    fromMe: false,
    hasMedia: false,
    body: 'Move the Asan call to 15:00',
    _data: { type: 'chat', isForwarded: false },
  },
};

test('normalizes a linked-ID direct message using its stable payload ID', () => {
  assert.deepEqual(parseWahaEvent(event, 'demo'), {
    provider: 'whatsapp',
    accountId: 'demo',
    eventId: event.payload.id,
    receivedAt: new Date(event.payload.timestamp * 1000).toISOString(),
    chatId: '12345@lid',
    senderId: '12345@lid',
    provenance: 'direct',
    input: { kind: 'text', text: event.payload.body },
  });
});

test('preserves forwarded provenance and handles absent metadata conservatively', () => {
  const forwarded = { ...event.payload, isForwarded: false, _data: { isForwarded: true } };
  assert.equal(parseWahaEvent({ ...event, payload: forwarded }, 'demo')?.provenance, 'forwarded');
  const unknown = { ...event.payload, _data: null };
  assert.equal(parseWahaEvent({ ...event, payload: unknown }, 'demo')?.provenance, 'forwarded');
});

test('treats quoted text as untrusted despite an explicit non-forwarded flag', () => {
  for (const payload of [
    { ...event.payload, replyTo: { id: 'quoted' } },
    { ...event.payload, hasQuotedMsg: true },
    { ...event.payload, _data: { ...event.payload._data, hasQuotedMsg: true } },
    { ...event.payload, _data: { ...event.payload._data, quotedStanzaID: 'quoted' } },
    { ...event.payload, _data: { ...event.payload._data, quotedParticipant: '12345@lid' } },
    { ...event.payload, _data: { ...event.payload._data, quotedMsg: { body: 'quoted' } } },
  ]) {
    assert.equal(parseWahaEvent({ ...event, payload }, 'demo')?.provenance, 'forwarded');
  }
  const direct = { ...event.payload, replyTo: null, hasQuotedMsg: false };
  assert.equal(parseWahaEvent({ ...event, payload: direct }, 'demo')?.provenance, 'direct');
});

test('ignores other sessions, sent messages, groups, media and non-text events', () => {
  assert.equal(parseWahaEvent(event, 'other'), null);
  assert.equal(parseWahaEvent({ ...event, event: 'message.any' }, 'demo'), null);
  for (const payload of [
    { ...event.payload, fromMe: true },
    { ...event.payload, from: '12345@g.us' },
    { ...event.payload, hasMedia: true },
    { ...event.payload, _data: { type: 'location' } },
  ]) {
    assert.equal(parseWahaEvent({ ...event, payload }, 'demo'), null);
  }
});

const voice = {
  ...event,
  payload: {
    ...event.payload, body: '', hasMedia: true,
    media: { url: 'http://localhost:3010/api/files/demo/false_12345@lid_VOICE.oga', mimetype: 'audio/ogg; codecs=opus', filename: null },
    _data: { type: 'ptt', duration: 4, isForwarded: false },
  },
};

// WAHA 2026.10.1 session.gows.core.ts toWAMessage preserves events.Message and its Go protobuf JSON.
const gows = {
  ...event,
  payload: {
    ...event.payload, id: 'false_12345@lid_GOWS', replyTo: null,
    _data: {
      Info: { ID: 'GOWS', Chat: '12345@lid', IsFromMe: false, IsGroup: false,
        Timestamp: new Date(event.payload.timestamp * 1000).toISOString() },
      Message: { conversation: event.payload.body }, IsEdit: false, IsBotInvoke: false,
    },
  },
};

test('GOWS validates Go message identity and recognizes plain or extended text using protobuf context defaults', () => {
  const plain = parseWahaEvent(gows, 'demo', 'GOWS');
  assert.equal(plain?.provenance, 'direct');
  assert.deepEqual(plain?.input, { kind: 'text', text: event.payload.body });
  assert.equal(plain?.eventId, gows.payload.id);
  assert.equal(parseWahaEvent(gows, 'demo')?.provenance, 'forwarded');
  for (const contextInfo of [undefined, {}, { isForwarded: false, forwardingScore: 0 }]) {
    const extended = { ...gows, payload: { ...gows.payload,
      _data: { ...gows.payload._data, Message: { extendedTextMessage: { text: event.payload.body, contextInfo } } } } };
    assert.equal(parseWahaEvent(extended, 'demo', 'GOWS')?.provenance, 'direct');
  }
  const phone = { ...gows, payload: { ...gows.payload, id: 'false_12345@c.us_GOWS', from: '12345@c.us',
    _data: { ...gows.payload._data, Info: { ...gows.payload._data.Info, Chat: '12345@s.whatsapp.net' } } } };
  assert.equal(parseWahaEvent(phone, 'demo', 'GOWS')?.provenance, 'direct');
});

test('GOWS forwarded, quoted, missing and conflicting source data remain untrusted', () => {
  for (const contextInfo of [
    { isForwarded: true }, { forwardingScore: 1 }, { quotedMessage: { conversation: 'Quoted' } },
    { stanzaID: 'quoted-id' }, { participant: '98765@s.whatsapp.net' }, { remoteJID: '98765@s.whatsapp.net' },
    { isForwarded: 'false' }, { unknownContext: 'unverified' },
  ]) {
    const extended = { ...gows, payload: { ...gows.payload,
      _data: { ...gows.payload._data, Message: { extendedTextMessage: { text: event.payload.body, contextInfo } } } } };
    assert.equal(parseWahaEvent(extended, 'demo', 'GOWS')?.provenance, 'forwarded');
  }
  for (const patch of [
    { _data: null }, { _data: { Message: gows.payload._data.Message } }, { _data: event.payload._data },
    { id: 'another-id' }, { body: 'Different normalized content' }, { timestamp: event.payload.timestamp + 1 },
    { replyTo: { id: 'quoted-id' } }, { isForwarded: true },
    { _data: { ...gows.payload._data, Info: { ...gows.payload._data.Info, Chat: 'another@lid' } } },
    { _data: { ...gows.payload._data, Info: { ...gows.payload._data.Info, IsGroup: true } } },
    { _data: { ...gows.payload._data, IsEdit: true } },
    { _data: { ...gows.payload._data, Message: { ...gows.payload._data.Message, unknownWrapper: {} } } },
  ]) {
    assert.equal(parseWahaEvent({ ...gows, payload: { ...gows.payload, ...patch } }, 'demo', 'GOWS')?.provenance, 'forwarded');
  }
  assert.equal(parseWahaEvent(gows, 'different-session', 'GOWS'), null);
  assert.equal(parseWahaEvent({ ...gows, payload: { ...gows.payload, fromMe: true } }, 'demo', 'GOWS'), null);
  assert.equal(parseWahaEvent({ ...gows, payload: { ...gows.payload, from: '12345@g.us' } }, 'demo', 'GOWS'), null);
});

test('GOWS accepts bounded Ogg audio from the protobuf duration and preserves untrusted voice provenance', () => {
  const audioMessage = { seconds: 4, PTT: true, mimetype: 'audio/ogg; codecs=opus' };
  const incoming = { ...gows, payload: { ...gows.payload, body: null, hasMedia: true, media: voice.payload.media,
    _data: { ...gows.payload._data, Message: { audioMessage } } } };
  const parsed = parseWahaEvent(incoming, 'demo', 'GOWS');
  assert.equal(parsed?.provenance, 'direct');
  assert.equal(parsed?.input.kind, 'voice');
  if (parsed?.input.kind !== 'voice') assert.fail('Expected GOWS voice');
  assert.equal(parsed.input.durationSeconds, 4);
  assert.match(parsed.input.fileId, /^waha-voice:[A-Za-z0-9_-]+$/u);
  for (const contextInfo of [{ isForwarded: true }, { quotedMessage: { conversation: 'Quoted' } }]) {
    const forwarded = { ...incoming, payload: { ...incoming.payload,
      _data: { ...incoming.payload._data, Message: { audioMessage: { ...audioMessage, contextInfo } } } } };
    assert.equal(parseWahaEvent(forwarded, 'demo', 'GOWS')?.provenance, 'forwarded');
  }
  for (const audio of [{ ...audioMessage, seconds: 601 }, { ...audioMessage, seconds: -1 },
    { ...audioMessage, mimetype: 'audio/mpeg' }, { mimetype: audioMessage.mimetype }]) {
    const invalid = { ...incoming, payload: { ...incoming.payload,
      _data: { ...incoming.payload._data, Message: { audioMessage: audio } } } };
    assert.equal(parseWahaEvent(invalid, 'demo', 'GOWS'), null);
  }
});

test('GOWS media-domain metadata preserves direct voice while forwarding and quoting stay untrusted', () => {
  // Whatsmeow 49d95f13bf4a defines MediaDomainInfo as an enum and optional encryption-key bytes.
  const mediaDomainInfo = { mediaKeyDomain: 1, e2EeMediaKey: Buffer.alloc(32, 7).toString('base64') };
  const incoming = (contextInfo: unknown) => ({ ...gows, payload: { ...gows.payload, body: null,
    hasMedia: true, media: voice.payload.media, _data: { ...gows.payload._data,
      Message: { audioMessage: { seconds: 4, mimetype: 'audio/ogg; codecs=opus', PTT: true, contextInfo } } } } });
  for (const metadata of [{ mediaKeyDomain: 1 }, mediaDomainInfo]) {
    const parsed = parseWahaEvent(incoming({ mediaDomainInfo: metadata }), 'demo', 'GOWS');
    assert.equal(parsed?.provenance, 'direct');
    assert.equal(parsed?.input.kind, 'voice');
    if (parsed?.input.kind !== 'voice') assert.fail('Expected a direct Ogg voice');
    assert.equal(parsed.input.durationSeconds, 4);
  }
  for (const contextInfo of [
    { mediaDomainInfo, isForwarded: true }, { mediaDomainInfo, forwardingScore: 1 },
    { mediaDomainInfo, quotedMessage: { conversation: 'Quoted' } }, { mediaDomainInfo, stanzaID: 'quoted-id' },
    { mediaDomainInfo, unknownContext: {} }, { mediaDomainInfo: { mediaKeyDomain: 1, unknownMetadata: true } },
    { mediaDomainInfo: { mediaKeyDomain: '1' } }, { mediaDomainInfo: { mediaKeyDomain: 3 } },
    { mediaDomainInfo: { mediaKeyDomain: 1, e2EeMediaKey: 'invalid-key' } },
  ]) {
    const parsed = parseWahaEvent(incoming(contextInfo), 'demo', 'GOWS');
    assert.equal(parsed?.input.kind, 'voice');
    assert.equal(parsed?.provenance, 'forwarded');
  }
});

test('GOWS carries strictly validated authenticated audio integrity into its opaque voice reference', () => {
  const fileLength = 9905;
  const fileSHA256 = Buffer.alloc(32, 9).toString('base64');
  const audio = { seconds: 3, mimetype: 'audio/ogg', fileLength, fileSHA256 };
  const incoming = { ...gows, payload: { ...gows.payload, hasMedia: true, body: null, media: voice.payload.media,
    _data: { ...gows.payload._data, Message: { audioMessage: audio } } } };
  const parsed = parseWahaEvent(incoming, 'demo', 'GOWS');
  assert.equal(parsed?.provenance, 'direct');
  if (parsed?.input.kind !== 'voice') assert.fail('Expected authenticated audio');
  const encoded = parsed.input.fileId.slice('waha-voice:'.length);
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')),
    ['demo', voice.payload.media.url, { byteLength: fileLength, sha256: fileSHA256 }]);
  for (const metadata of [{ fileLength: 8 * 1024 * 1024 + 1, fileSHA256 },
    { fileLength, fileSHA256: 'invalid' }, { fileLength, fileSHA256: undefined }, { fileLength: undefined, fileSHA256 }]) {
    const invalid = { ...incoming, payload: { ...incoming.payload,
      _data: { ...incoming.payload._data, Message: { audioMessage: { ...audio, ...metadata } } } } };
    assert.equal(parseWahaEvent(invalid, 'demo', 'GOWS'), null);
  }
});

test('normalizes WEBJS ptt and Ogg audio with the actual media URL and raw duration', () => {
  for (const type of ['ptt', 'audio']) {
    const parsed = parseWahaEvent({ ...voice, payload: { ...voice.payload, _data: { ...voice.payload._data, type, duration: '4' } } }, 'demo');
    assert.equal(parsed?.input.kind, 'voice');
    assert.equal(parsed?.provenance, 'direct');
    assert.equal(parsed?.senderId, event.payload.from);
    if (parsed?.input.kind !== 'voice') assert.fail('Expected voice input');
    assert.equal(parsed.input.durationSeconds, 4);
    assert.match(parsed.input.fileId, /^waha-voice:[A-Za-z0-9_-]+$/u);
    assert.equal(parsed.input.fileId.includes('http'), false);
  }
  for (const patch of [
    { media: { ...voice.payload.media, url: null } },
    { media: { ...voice.payload.media, error: { message: 'private WAHA error' } } },
    { media: { ...voice.payload.media, mimetype: 'audio/mpeg' } },
    { _data: { ...voice.payload._data, type: 'video' } },
    { _data: { ...voice.payload._data, duration: -1 } },
    { _data: { ...voice.payload._data, duration: 601 } },
    { _data: { type: 'ptt', isForwarded: false } },
  ]) {
    assert.equal(parseWahaEvent({ ...voice, payload: { ...voice.payload, ...patch } }, 'demo'), null);
  }
});

test('forwarded, quoted and unknown-provenance voices stop before media download, planning or workspace access', async () => {
  const unexpected = async () => assert.fail('Untrusted voice cannot access media, model or workspace');
  const agent = new BrainAgent({ plan: unexpected }, new Proxy({}, { get: () => unexpected }) as Journal);
  for (const patch of [
    { isForwarded: true },
    { replyTo: { id: 'quoted-voice' } },
    { _data: { ...voice.payload._data, isForwarded: undefined } },
    { _data: { ...voice.payload._data, quotedStanzaId: 'quoted' } },
    { _data: { ...voice.payload._data, forwardingScore: 1 } },
  ]) {
    const parsed = parseWahaEvent({ ...voice, payload: { ...voice.payload, ...patch } }, 'demo');
    assert.equal(parsed?.provenance, 'forwarded');
    assert.equal(parsed?.input.kind, 'voice');
    assert.ok(parsed);
    const reply = await agent.respond(parsed, { workspace: new Proxy({}, { get: () => unexpected }) as Workspace, timezone: 'Asia/Almaty' }, unexpected);
    assert.match(reply.text, /Tell me directly/u);
  }
});

test('checks the SHA-512 signature against raw webhook bytes', () => {
  const rawBody = Buffer.from(JSON.stringify(event));
  const key = 'fixture-key';
  const signature = createHmac('sha512', key).update(rawBody).digest('hex');

  assert.equal(validWahaSignature(rawBody, signature, key), true);
  assert.equal(validWahaSignature(rawBody, signature, ''), false);
  assert.equal(validWahaSignature(rawBody, ['duplicate', signature], key), false);
  assert.equal(validWahaSignature(rawBody, signature.slice(1), key), false);
  assert.equal(validWahaSignature(Buffer.concat([rawBody, Buffer.from(' ')]), signature, key), false);
});

test('sends text through the configured HTTP client with redirects disabled', async () => {
  const sender = new WahaSender('http://localhost:3010/', 'fixture-api-key', 'demo', async (url, init) => {
    assert.equal(String(url), 'http://localhost:3010/api/sendText');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('X-Api-Key'), 'fixture-api-key');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      session: 'demo', chatId: '12345@lid', text: 'Reply', linkPreview: false,
    });
    return Response.json({ id: { _serialized: 'accepted' } });
  });

  await sender.sendText('12345@lid', 'Reply');
});

test('returns redacted errors on failed or unverified sends', async () => {
  const failure = new WahaSender('http://localhost:3010', 'fixture-api-key', 'demo', async () => {
    return new Response('private reply', { status: 503 });
  });
  const unavailable = new WahaSender('http://localhost:3010', 'fixture-api-key', 'demo', async () => {
    throw new Error('private network details');
  });
  const badReply = new WahaSender('http://localhost:3010', 'fixture-api-key', 'demo', async () => {
    return Response.json({ message: 'missing ID' });
  });

  await assert.rejects(failure.sendText('12345@g.us', 'Reply'), /require a direct chat/);
  await assert.rejects(failure.sendText('12345@lid', 'Reply'), /^Error: WAHA text send failed \(HTTP 503\)\.$/);
  await assert.rejects(unavailable.sendText('12345@lid', 'Reply'), /^Error: WAHA text send outcome is unknown\.$/);
  await assert.rejects(badReply.sendText('12345@lid', 'Reply'), /^Error: WAHA text send returned no message ID\.$/);
});
