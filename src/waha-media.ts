import { createHash } from 'node:crypto';
import { z } from 'zod';

const maxVoiceBytes = 8 * 1024 * 1024;
const referencePrefix = 'waha-voice:';
export const wahaVoiceIntegritySchema = z.strictObject({
  byteLength: z.number().int().positive().max(maxVoiceBytes),
  sha256: z.string().refine((value) => Buffer.from(value, 'base64').length === 32
    && Buffer.from(value, 'base64').toString('base64') === value),
});
type VoiceIntegrity = z.infer<typeof wahaVoiceIntegritySchema>;

export class WahaMediaError extends Error {
  constructor(message: string, readonly status?: number, readonly retryAfterSeconds?: number) {
    super(message);
    this.name = 'WahaMediaError';
  }
}

export function wahaVoiceReference(session: string, url: string, integrity?: VoiceIntegrity): string {
  if (integrity !== undefined && !wahaVoiceIntegritySchema.safeParse(integrity).success) {
    throw new WahaMediaError('Invalid WAHA voice integrity metadata.', 400);
  }
  return referencePrefix + Buffer.from(JSON.stringify(integrity ? [session, url, integrity] : [session, url])).toString('base64url');
}

function mediaResource(reference: string, base: URL, session: string): { url: URL; integrity?: VoiceIntegrity } {
  try {
    if (!reference.startsWith(referencePrefix) || reference.length > 4096) throw new Error();
    const encoded = reference.slice(referencePrefix.length);
    const decoded = Buffer.from(encoded, 'base64url');
    if (decoded.toString('base64url') !== encoded) throw new Error();
    const value: unknown = JSON.parse(decoded.toString('utf8'));
    if (!Array.isArray(value) || (value.length !== 2 && value.length !== 3) || value[0] !== session || typeof value[1] !== 'string') throw new Error();
    const integrity = value.length === 3 ? wahaVoiceIntegritySchema.parse(value[2]) : undefined;
    const url = new URL(value[1]);
    const prefix = base.pathname.replace(/\/$/u, '') + '/api/files/' + encodeURIComponent(session) + '/';
    if (url.origin !== base.origin || url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)) {
      throw new Error();
    }
    const filename = decodeURIComponent(url.pathname.slice(prefix.length));
    if (!filename || filename === '.' || filename === '..' || /[/\\%\x00-\x1f\x7f]/u.test(filename)) throw new Error();
    return { url, integrity };
  } catch {
    throw new WahaMediaError('Invalid WAHA voice reference.', 400);
  }
}

function isOggOpus(bytes: Buffer, verifiedCompleteFile = false): boolean {
  if (bytes.length < 47 || bytes.toString('latin1', 0, 4) !== 'OggS' || bytes[4] !== 0 || bytes[5] !== 2) return false;
  const segments = bytes[26]!;
  const firstPacket = 27 + segments;
  if (!segments || bytes[27]! < 19 || firstPacket + bytes[27]! > bytes.length
    || bytes.toString('latin1', firstPacket, firstPacket + 8) !== 'OpusHead') return false;
  let offset = 0;
  let packetSize = 0;
  let packets = 0;
  let ended = false;
  while (offset < bytes.length) {
    if (ended || offset + 27 > bytes.length || bytes.toString('latin1', offset, offset + 4) !== 'OggS'
      || bytes[offset + 4] !== 0 || Boolean(bytes[offset + 5]! & 1) !== (packetSize > 0)) return false;
    const start = offset + 27 + bytes[offset + 26]!;
    if (start > bytes.length) return false;
    let pageSize = 0;
    for (const segment of bytes.subarray(offset + 27, start)) {
      pageSize += segment;
      packetSize += segment;
      if (segment === 255) continue;
      if (!packetSize) return false;
      packets++;
      packetSize = 0;
    }
    ended = Boolean(bytes[offset + 5]! & 4);
    offset = start + pageSize;
    if (offset > bytes.length) return false;
  }
  return (ended || verifiedCompleteFile) && !packetSize && packets >= 3;
}

async function readVoice(response: Response): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new WahaMediaError('WAHA voice download has no content.', 422);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  try {
    if (Number(response.headers.get('content-length')) > maxVoiceBytes) {
      throw new WahaMediaError('WAHA voice note is larger than 8 MiB.', 413);
    }
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) {
        ended = true;
        break;
      }
      size += chunk.value.byteLength;
      if (size > maxVoiceBytes) throw new WahaMediaError('WAHA voice note is larger than 8 MiB.', 413);
      chunks.push(chunk.value);
    }
  } catch (error) {
    if (error instanceof WahaMediaError) throw error;
    throw new WahaMediaError('WAHA voice download failed.', 503);
  } finally {
    if (!ended) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const declared = response.headers.get('content-length');
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) !== size)) {
    throw new WahaMediaError('WAHA voice download has an inconsistent length.', 415);
  }
  return Buffer.concat(chunks, size);
}

export async function downloadWahaVoice(reference: string, base: URL, session: string, apiKey: string,
  request: typeof fetch): Promise<{ bytes: Uint8Array; mimeType: 'audio/ogg' }> {
  const { url, integrity } = mediaResource(reference, base, session);
  let response: Response;
  try {
    response = await request(url, {
      method: 'GET', headers: { 'X-Api-Key': apiKey }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new WahaMediaError('WAHA voice download failed.', 503);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const retry = Number(response.headers.get('retry-after'));
    throw new WahaMediaError('WAHA voice download failed.', response.status,
      Number.isSafeInteger(retry) && retry > 0 ? retry : undefined);
  }
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (!['audio/ogg', 'application/ogg', 'audio/opus'].includes(mime ?? '')) {
    await response.body?.cancel().catch(() => undefined);
    throw new WahaMediaError('WAHA voice note must be Ogg Opus audio.', 415);
  }
  const bytes = await readVoice(response);
  if (integrity && (bytes.length !== integrity.byteLength || createHash('sha256').update(bytes).digest('base64') !== integrity.sha256)) {
    throw new WahaMediaError('WAHA voice download does not match its source metadata.', 415);
  }
  // RFC 7845 permits receivers to handle missing EOS. Require the complete authenticated file and packet boundaries.
  if (!isOggOpus(bytes, integrity !== undefined)) throw new WahaMediaError('WAHA voice note must be Ogg Opus audio.', 415);
  return { bytes, mimeType: 'audio/ogg' };
}
