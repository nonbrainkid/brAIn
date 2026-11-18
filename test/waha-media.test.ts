import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { WahaSender, WahaMediaError } from '../src/waha.js';
import { wahaVoiceReference } from '../src/waha-media.js';

const origin = 'http://127.0.0.1:3010';
const mediaUrl = origin + '/api/files/demo/false_12345@lid_VOICE.oga';
const reference = wahaVoiceReference('demo', mediaUrl);
const sample = () => readFile(new URL('../../evals/audio/en-23.ogg', import.meta.url));
const integrity = (bytes: Buffer) => ({ byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('base64') });

function withoutEndMarker(source: Buffer): { bytes: Buffer<ArrayBuffer>; lastPage: number } {
  const bytes = Buffer.from(source);
  let offset = 0;
  let lastPage = 0;
  while (offset < bytes.length) {
    lastPage = offset;
    const start = offset + 27 + bytes[offset + 26]!;
    const size = [...bytes.subarray(offset + 27, start)].reduce((total, segment) => total + segment, 0);
    offset = start + size;
  }
  assert.equal(offset, bytes.length);
  assert.ok(bytes[lastPage + 5]! & 4);
  bytes[lastPage + 5] = bytes[lastPage + 5]! & ~4;
  bytes.writeUInt32LE(0, lastPage + 22);
  let crc = 0;
  for (const byte of bytes.subarray(lastPage)) {
    crc = (crc ^ (byte << 24)) >>> 0;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x80000000) ? 0x04c11db7 : 0)) >>> 0;
  }
  bytes.writeUInt32LE(crc, lastPage + 22);
  return { bytes, lastPage };
}

test('voice GET authenticates only the configured local media route and returns verified Ogg Opus', async () => {
  const bytes = await sample();
  const api = new WahaSender(origin, 'fixture-key', 'demo', async (input, init) => {
    assert.equal(String(input), mediaUrl);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('x-api-key'), 'fixture-key');
    return new Response(bytes, { headers: { 'content-type': 'audio/ogg; codecs=opus', 'content-length': String(bytes.length) } });
  });
  const downloaded = await api.downloadVoice(reference);
  assert.equal(downloaded.mimeType, 'audio/ogg');
  assert.deepEqual(downloaded.bytes, bytes);
});

test('unsafe references never make a request or disclose credentials', async () => {
  const api = new WahaSender(origin, 'fixture-key', 'demo', async () => assert.fail('Unsafe URL reached fetch'));
  for (const url of [
    'http://169.254.169.254/api/files/demo/voice.ogg',
    'http://127.0.0.1:3000/api/files/demo/voice.ogg',
    'https://127.0.0.1:3010/api/files/demo/voice.ogg',
    'http://user:password@127.0.0.1:3010/api/files/demo/voice.ogg',
    origin + '/api/sessions/demo',
    origin + '/api/files/other/voice.ogg',
    origin + '/api/files/demo/../../sessions',
    origin + '/api/files/demo/file%2fother.ogg',
    origin + '/api/files/demo/%252e%252e',
    mediaUrl + '?x-api-key=private',
    mediaUrl + '#fragment',
  ]) {
    await assert.rejects(api.downloadVoice(wahaVoiceReference('demo', url)),
      (error) => error instanceof WahaMediaError && error.status === 400 && !String(error).includes('fixture-key'));
  }
  await assert.rejects(api.downloadVoice(wahaVoiceReference('other', mediaUrl)), WahaMediaError);
  await assert.rejects(api.downloadVoice('not-a-reference'), WahaMediaError);
});

test('redirect and network failures are redacted and an explicit rate limit retains its delay', async () => {
  let attempts = 0;
  const unavailable = new WahaSender(origin, 'fixture-key', 'demo', async (_input, init) => {
    attempts++;
    assert.equal(init?.redirect, 'error');
    throw new Error('redirect to https://private.example with fixture-key');
  });
  await assert.rejects(unavailable.downloadVoice(reference),
    (error) => error instanceof WahaMediaError && error.status === 503 && !String(error).includes('private'));
  assert.equal(attempts, 1);
  const limited = new WahaSender(origin, 'fixture-key', 'demo', async () =>
    new Response('private provider body', { status: 429, headers: { 'retry-after': '4' } }));
  await assert.rejects(limited.downloadVoice(reference),
    (error) => error instanceof WahaMediaError && error.status === 429 && error.retryAfterSeconds === 4 && !String(error).includes('provider body'));
});

test('oversized declared or streamed voice content cancels the response at eight MiB', async () => {
  for (const declared of [String(8 * 1024 * 1024 + 1), '1']) {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
      cancel() { cancelled = true; },
    });
    const api = new WahaSender(origin, 'fixture-key', 'demo', async () =>
      new Response(stream, { headers: { 'content-type': 'audio/ogg', 'content-length': declared } }));
    await assert.rejects(api.downloadVoice(reference), (error) => error instanceof WahaMediaError && error.status === 413);
    assert.equal(cancelled, true);
  }
});

test('HTML, a disguised non-Opus file and truncated Ogg data cannot enter planning', async () => {
  const bytes = await sample();
  for (const [body, type] of [
    [bytes, 'text/html'],
    [Buffer.from('OggS with no valid Opus header'), 'audio/ogg'],
    [bytes.subarray(0, bytes.length - 1), 'audio/ogg'],
    [Buffer.alloc(64), 'audio/ogg'],
  ] as const) {
    const api = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(body, { headers: { 'content-type': type } }));
    await assert.rejects(api.downloadVoice(reference), (error) => error instanceof WahaMediaError && error.status === 415);
  }
});

test('a complete no-EOS Ogg voice requires exact authenticated source length and SHA256', async () => {
  const { bytes } = withoutEndMarker(await sample());
  const api = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(bytes,
    { headers: { 'content-type': 'audio/ogg', 'content-length': String(bytes.length) } }));
  const checked = wahaVoiceReference('demo', mediaUrl, integrity(bytes));
  assert.deepEqual((await api.downloadVoice(checked)).bytes, bytes);
  await assert.rejects(api.downloadVoice(reference), (error) => error instanceof WahaMediaError && error.status === 415);
  for (const wrong of [
    { ...integrity(bytes), byteLength: bytes.length - 1 },
    { ...integrity(bytes), sha256: Buffer.alloc(32).toString('base64') },
  ]) {
    await assert.rejects(api.downloadVoice(wahaVoiceReference('demo', mediaUrl, wrong)),
      (error) => error instanceof WahaMediaError && error.status === 415);
  }
});

test('authenticated metadata cannot authorize cut pages, incomplete packets, or a shortened download', async () => {
  const { bytes, lastPage } = withoutEndMarker(await sample());
  const expected = wahaVoiceReference('demo', mediaUrl, integrity(bytes));
  for (const received of [bytes.subarray(0, -1), bytes.subarray(0, lastPage)]) {
    const api = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(received,
      { headers: { 'content-type': 'audio/ogg', 'content-length': String(received.length) } }));
    await assert.rejects(api.downloadVoice(expected), (error) => error instanceof WahaMediaError && error.status === 415);
  }
  const partial = bytes.subarray(0, -1);
  const partialApi = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(partial,
    { headers: { 'content-type': 'audio/ogg', 'content-length': String(partial.length) } }));
  await assert.rejects(partialApi.downloadVoice(wahaVoiceReference('demo', mediaUrl, integrity(partial))),
    (error) => error instanceof WahaMediaError && error.status === 415);
  const lastSegment = lastPage + 27 + bytes[lastPage + 26]! - 1;
  const openPacket = Buffer.concat([bytes, Buffer.alloc(255 - bytes[lastSegment]!)]);
  openPacket[lastSegment] = 255;
  const openPacketApi = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(openPacket,
    { headers: { 'content-type': 'audio/ogg', 'content-length': String(openPacket.length) } }));
  await assert.rejects(openPacketApi.downloadVoice(wahaVoiceReference('demo', mediaUrl, integrity(openPacket))),
    (error) => error instanceof WahaMediaError && error.status === 415);
  const badLength = new WahaSender(origin, 'fixture-key', 'demo', async () => new Response(bytes,
    { headers: { 'content-type': 'audio/ogg', 'content-length': String(bytes.length + 1) } }));
  await assert.rejects(badLength.downloadVoice(expected), (error) => error instanceof WahaMediaError && error.status === 415);
});

test('invalid or oversized integrity metadata is rejected before fetching', async () => {
  const bytes = await sample();
  const api = new WahaSender(origin, 'fixture-key', 'demo', async () => assert.fail('Invalid metadata reached fetch'));
  for (const metadata of [
    { byteLength: bytes.length, sha256: 'invalid' }, { byteLength: 8 * 1024 * 1024 + 1, sha256: integrity(bytes).sha256 },
    { byteLength: bytes.length }, { sha256: integrity(bytes).sha256 },
    { ...integrity(bytes), extra: true },
  ]) {
    const malformed = 'waha-voice:' + Buffer.from(JSON.stringify(['demo', mediaUrl, metadata])).toString('base64url');
    await assert.rejects(api.downloadVoice(malformed), (error) => error instanceof WahaMediaError && error.status === 400);
  }
});
