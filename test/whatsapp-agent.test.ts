import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { WhatsAppAgent, WhatsAppAgentError } from '../src/whatsapp-agent.js';

const config = { accountId: '123456789', creatorId: 'user:50972923564215', token: 'synthetic-agent-token' };
const now = '1763456400';
const incoming = {
  from: config.creatorId, id: 'wamid.fixture-text', timestamp: now, type: 'text', text: { body: '  Add a meeting  ' },
};

function batch(messages: unknown[], offset = '1287', accountId = config.accountId) {
  const response = {
    object: 'whatsapp_agent_platform',
    entry: [{ id: accountId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', messages, statuses: [] } }] }],
  };
  return new Response(`${JSON.stringify(response).slice(0, -1)},"next_offset":${offset}}`);
}

test('polls the configured official agent and preserves every digit of its sequence pointer', async () => {
  const calls: string[] = [];
  const request: typeof fetch = async (input, options) => {
    calls.push(String(input));
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    return calls.length === 1 ? batch([incoming], '9223372036854775807') : new Response(null, { status: 204 });
  };
  const agent = new WhatsAppAgent(config, request);
  const first = await agent.poll('0');
  assert.deepEqual(first, {
    events: [{
      provider: 'whatsapp', accountId: config.accountId, eventId: incoming.id,
      receivedAt: new Date(Number(now) * 1000).toISOString(), chatId: config.creatorId, senderId: config.creatorId,
      provenance: 'direct', input: { kind: 'text', text: incoming.text.body },
    }],
    nextCursor: '9223372036854775807',
  });
  assert.deepEqual(await agent.poll(first.nextCursor), { events: [], nextCursor: '9223372036854775807' });
  assert.deepEqual(calls, [
    'https://api.whatsapp.com/agent/v1/updates?limit=50&timeout=15&offset=0',
    'https://api.whatsapp.com/agent/v1/updates?limit=50&timeout=15&offset=9223372036854775807',
  ]);
});

test('head polling emits no cursor if the first long poll returns empty', async () => {
  const agent = new WhatsAppAgent(config, async (input) => {
    assert.equal(new URL(String(input)).searchParams.has('offset'), false);
    return new Response(null, { status: 204 });
  });
  assert.deepEqual(await agent.poll(), { events: [], nextCursor: undefined });
});

test('keeps voice references and quoted provenance while skipping older and unsupported records', async () => {
  const voice = { id: 'opaque-media-id', voice: true, mime_type: 'audio/ogg' };
  const messages = [
    { ...incoming, id: 'wamid.old', timestamp: '1763456399' },
    { ...incoming, id: 'wamid.quote', context: { id: 'wamid.prior', from: 'agent:123456789' } },
    { ...incoming, id: 'wamid.note', type: 'audio', text: undefined, audio: voice },
    { ...incoming, id: 'wamid.attachment', type: 'audio', text: undefined, audio: { ...voice, voice: undefined } },
    { ...incoming, id: 'wamid.otherformat', type: 'audio', text: undefined, audio: { ...voice, mime_type: 'audio/mpeg' } },
    { ...incoming, id: 'wamid.reaction', type: 'reaction', text: undefined },
  ];
  const account = { ...config, acceptFrom: new Date(Number(now) * 1000).toISOString() };
  const { events, nextCursor } = await new WhatsAppAgent(account, async () => batch(messages)).poll('0');
  assert.equal(nextCursor, '1287');
  assert.deepEqual(events.map(({ eventId, input, provenance }) => ({ eventId, input, provenance })), [
    { eventId: 'wamid.quote', input: { kind: 'text', text: incoming.text.body }, provenance: 'forwarded' },
    { eventId: 'wamid.note', input: { kind: 'voice', fileId: 'opaque-media-id', durationSeconds: 0 }, provenance: 'direct' },
  ]);
});

test('rejects malformed and nonadvancing cursors or an unexpected agent or creator', async () => {
  const unexpected = [
    () => batch([incoming], '9223372036854775808'),
    () => batch([incoming], '10'),
    () => batch([incoming], '11', '987654321'),
    () => batch([incoming, { ...incoming, from: 'user:different-creator' }], '11'),
  ];
  for (const response of unexpected) {
    const agent = new WhatsAppAgent(config, async () => response());
    await assert.rejects(() => agent.poll('10'), WhatsAppAgentError);
  }
  const agent = new WhatsAppAgent(config, async () => assert.fail('Invalid cursor triggered a network request'));
  for (const bad of ['-1', '01', 'not-a-number']) await assert.rejects(() => agent.poll(bad), WhatsAppAgentError);
});

test('sends text with link previews disabled to the configured creator only', async () => {
  const calls: unknown[] = [];
  const agent = new WhatsAppAgent(config, async (url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    assert.equal(String(url), 'https://api.whatsapp.com/agent/v1/messages');
    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${config.token}`);
    return Response.json({ messaging_product: 'whatsapp', contacts: [{ input: config.creatorId, wa_id: config.creatorId }],
      messages: [{ id: 'wamid.fixture-sent' }] });
  });
  await assert.rejects(() => agent.sendText('user:different-creator', 'No'), WhatsAppAgentError);
  await agent.sendText(config.creatorId, 'Added the meeting');
  assert.deepEqual(calls, [{ messaging_product: 'whatsapp', to: config.creatorId, type: 'text',
    text: { body: 'Added the meeting', preview_url: false } }]);
});

test('reports retry status without exposing the provider body, and flags ambiguous sends', async () => {
  for (const [status, code, outcomeUnknown] of [[429, 2, false], [503, 131016, false], [503, 2, true], [500, 2, true]] as const) {
    const request: typeof fetch = async () => Response.json({ error: { code, message: config.token } }, {
      status, headers: { 'retry-after': '7' },
    });
    await assert.rejects(() => new WhatsAppAgent(config, request).sendText(config.creatorId, 'Done'), (error: unknown) => {
      assert.ok(error instanceof WhatsAppAgentError);
      assert.equal(error.status, status);
      assert.equal(error.retryAfterSeconds, 7);
      assert.equal(error.outcomeUnknown, outcomeUnknown);
      assert.doesNotMatch(String(error), /synthetic-agent-token/);
      return true;
    });
  }
  const malformed = new WhatsAppAgent(config, async () => Response.json({ message: config.token }));
  await assert.rejects(() => malformed.sendText(config.creatorId, 'Done'), { outcomeUnknown: true });
});

const voiceId = '5f637c19-4070-4385-ba83-297373444771';
const mediaPath = `/agent/v1/media/${voiceId}/content`;
const mediaUrl = `https://lookaside.fbsbx.com${mediaPath}`;
const voiceBytes = new Uint8Array(47);
voiceBytes.set(new TextEncoder().encode('OggS'));
voiceBytes[5] = 2;
voiceBytes[26] = 1;
voiceBytes[27] = 19;
voiceBytes.set(new TextEncoder().encode('OpusHead'), 28);

function voiceMetadata(overrides: Record<string, unknown> = {}) {
  return Response.json({ messaging_product: 'whatsapp', id: voiceId, url: mediaUrl,
    sha256: createHash('sha256').update(voiceBytes).digest('hex'), file_size: voiceBytes.length, mime_type: 'audio/ogg',
    ...overrides });
}

test('downloads and verifies Ogg Opus voice through the documented Agent Platform hosts', async () => {
  const calls: string[] = [];
  const request: typeof fetch = async (url, options) => {
    calls.push(String(url));
    assert.equal(new Headers(options?.headers).get('authorization'), `Bearer ${config.token}`);
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    if (calls.length === 1) return voiceMetadata({ mime_type: 'audio/ogg; codecs=opus', url: `${mediaUrl}?signed=fixture` });
    return new Response(voiceBytes, { headers: { 'content-type': 'application/octet-stream' } });
  };
  const agent = new WhatsAppAgent(config, request);
  assert.deepEqual(await agent.downloadVoice(voiceId), { bytes: voiceBytes, mimeType: 'audio/ogg' });
  assert.deepEqual(calls, [`https://api.whatsapp.com/agent/v1/media/${voiceId}`, `${mediaUrl}?signed=fixture`]);
});

test('keeps WhatsApp authorization off unapproved media URLs and rejects oversize metadata', async () => {
  for (const invalid of [
    { url: `https://lookaside.fbsbx.com.example.test${mediaPath}` },
    { url: `http://lookaside.fbsbx.com${mediaPath}` },
    { url: `https://lookaside.fbsbx.com:444${mediaPath}` },
    { url: `https://other@lookaside.fbsbx.com${mediaPath}` },
    { url: `https://lookaside.fbsbx.com/agent/v1/media/different-id/content` },
    { id: 'different-id' },
    { file_size: 8 * 1024 * 1024 + 1 },
    { mime_type: 'audio/mpeg' },
  ]) {
    let requests = 0;
    const agent = new WhatsAppAgent(config, async () => {
      requests++;
      return voiceMetadata(invalid);
    });
    await assert.rejects(() => agent.downloadVoice(voiceId), WhatsAppAgentError);
    assert.equal(requests, 1);
  }
  const agent = new WhatsAppAgent(config, async () => assert.fail('Invalid media ID triggered a provider request'));
  await assert.rejects(() => agent.downloadVoice('../messages'), { status: 400 });
});

test('cancels a WhatsApp media stream that exceeds the validated byte size', async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array(voiceBytes.length + 1)); },
    cancel() { cancelled = true; },
  });
  const agent = new WhatsAppAgent(config, async (url) => String(url) === mediaUrl
    ? new Response(stream, { headers: { 'content-length': String(voiceBytes.length) } })
    : voiceMetadata());
  await assert.rejects(() => agent.downloadVoice(voiceId), { status: 422 });
  assert.equal(cancelled, true);
});

test('rejects a mismatched voice digest, an incomplete file, and non-Ogg bytes', async () => {
  const malformed = new Uint8Array(voiceBytes.length);
  const examples = [
    { content: malformed, metadata: voiceMetadata(), status: 422 },
    { content: voiceBytes.subarray(0, 10), metadata: voiceMetadata(), status: 422 },
    { content: malformed, metadata: voiceMetadata({ sha256: createHash('sha256').update(malformed).digest('hex') }), status: 415 },
  ];
  for (const { content, metadata, status } of examples) {
    const agent = new WhatsAppAgent(config, async (url) => String(url) === mediaUrl ? new Response(content) : metadata);
    await assert.rejects(() => agent.downloadVoice(voiceId), { status });
  }
});
