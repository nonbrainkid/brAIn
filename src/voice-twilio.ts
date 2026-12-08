/**
 * Twilio pieces of the voice agent, with fetch and node:crypto only (no SDK, no new dependency):
 * - X-Twilio-Signature validation of every webhook (https://www.twilio.com/docs/usage/security),
 * - TwiML built from escaped text only (https://www.twilio.com/docs/voice/twiml/gather, /say, /hangup, /reject, /redirect),
 * - placing an outbound call that fetches TwiML from our webhook (https://www.twilio.com/docs/voice/api/call-resource).
 * Numbers, credentials and spoken text are never logged here.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { escapeXml } from './voice-calls.js';

export type TwilioParams = ReadonlyArray<readonly [string, string]>;

/** Body of an application/x-www-form-urlencoded Twilio webhook, in arrival order. Values are decoded ("+" is a space). */
export function parseTwilioForm(raw: string): Array<[string, string]> {
  return [...new URLSearchParams(raw).entries()];
}

export function twilioParam(params: TwilioParams, name: string): string | undefined {
  return params.find(([key]) => key === name)?.[1];
}

/**
 * The signature Twilio puts in X-Twilio-Signature: base64(HMAC-SHA1(authToken, url + name1 + value1 + name2 + value2 ...)),
 * POST parameter names sorted in case-sensitive (code unit) order. A repeated name contributes every value, values sorted,
 * as Twilio's own validator does. url is the full URL Twilio requested, query string included.
 */
export function twilioSignature(authToken: string, url: string, params: TwilioParams): string {
  const names = [...new Set(params.map(([name]) => name))].sort();
  let data = url;
  for (const name of names) {
    const values = params.filter(([key]) => key === name).map(([, value]) => value).sort();
    for (const value of values) data += name + value;
  }
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

/** Constant-time comparison of the header with the expected signature. Missing, repeated or malformed headers fail. */
export function validTwilioSignature(authToken: string, url: string, params: TwilioParams, header: unknown): boolean {
  if (typeof header !== 'string' || !header || header.length > 128 || !authToken) return false;
  const expected = Buffer.from(twilioSignature(authToken, url, params), 'utf8');
  const given = Buffer.from(header.trim(), 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// ---------- TwiML ----------

export type VoiceLanguage = 'ru' | 'en';

/**
 * Twilio <Say> has no Kazakh voice and the documented phone_call speech model has no kk-KZ, so Kazakh speakers get the
 * Russian voice and Russian recognition. phone_call is a generic model (Twilio may fail over between providers) and
 * needs an integer speechTimeout.
 */
const speech = {
  ru: { say: 'ru-RU', voice: 'Google.ru-RU-Wavenet-A', gather: 'ru-RU' },
  en: { say: 'en-US', voice: 'Polly.Joanna', gather: 'en-US' },
} as const;

/** Plain spoken text: no tags, no control or format characters, bounded. Escaped again when it becomes TwiML. */
export function speakable(text: string, limit = 600): string {
  const plain = text.normalize('NFKC').replace(/<[^>]*>/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  const characters = Array.from(plain);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('').trimEnd()}…` : plain;
}

function say(text: string, language: VoiceLanguage): string {
  const { say: lang, voice } = speech[language];
  return `<Say language="${lang}" voice="${voice}">${escapeXml(speakable(text))}</Say>`;
}

/**
 * Speaks the lines, then listens for one spoken answer that Twilio posts to action (also when nothing was said).
 * `dtmfDigits` also accepts that many keypad digits (the call code of /call-me), posted as Digits.
 */
export function gatherTwiml(options: { lines: readonly string[]; action: string; language: VoiceLanguage; timeoutSeconds?: number;
  dtmfDigits?: number }): string {
  const lines = options.lines.map((line) => speakable(line)).filter(Boolean);
  const { gather } = speech[options.language];
  const timeout = Math.max(2, Math.min(15, Math.trunc(options.timeoutSeconds ?? 6)));
  return '<Response>'
    + `<Gather input="${options.dtmfDigits ? 'speech dtmf' : 'speech'}"${options.dtmfDigits ? ` numDigits="${Math.max(1, Math.min(8, Math.trunc(options.dtmfDigits)))}"` : ''} action="${escapeXml(options.action)}" method="POST" language="${gather}" speechModel="phone_call"`
    + ` speechTimeout="2" timeout="${timeout}" actionOnEmptyResult="true">`
    + lines.map((line) => say(line, options.language)).join('')
    + '</Gather></Response>';
}

const digitWords = new Map<string, string>([
  ['ноль', '0'], ['нуль', '0'], ['один', '1'], ['одна', '1'], ['два', '2'], ['две', '2'], ['три', '3'], ['четыре', '4'],
  ['пять', '5'], ['шесть', '6'], ['семь', '7'], ['восемь', '8'], ['девять', '9'],
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'], ['five', '5'], ['six', '6'], ['seven', '7'],
  ['eight', '8'], ['nine', '9'],
]);

/**
 * The 4-digit call code of /call-me from a Gather result: keypad Digits, or recognised speech ("1 2 3 4", "1234",
 * "один два три четыре"). Anything that is not exactly four digits is null: a wrong answer, never a partial match.
 */
export function spokenCode(params: TwilioParams): string | null {
  const keyed = twilioParam(params, 'Digits')?.trim();
  if (keyed !== undefined && keyed !== '') return /^\d{4}$/u.test(keyed) ? keyed : null;
  const heard = twilioParam(params, 'SpeechResult');
  if (!heard) return null;
  const digits = heard.normalize('NFKC').toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map((token) => /^\d+$/u.test(token) ? token : digitWords.get(token) ?? '').join('');
  return /^\d{4}$/u.test(digits) ? digits : null;
}

/** Speaks the lines and hangs up. */
export function hangupTwiml(lines: readonly string[], language: VoiceLanguage): string {
  return `<Response>${lines.map((line) => speakable(line)).filter(Boolean).map((line) => say(line, language)).join('')}<Hangup/></Response>`;
}

/** Keeps the caller on the line while the worker answers, then asks the same webhook family again. */
export function redirectTwiml(url: string, options: { line?: string; language: VoiceLanguage; pauseSeconds?: number }): string {
  const pause = Math.max(1, Math.min(5, Math.trunc(options.pauseSeconds ?? 1)));
  const spoken = options.line ? say(options.line, options.language) : '';
  return `<Response>${spoken}<Pause length="${pause}"/><Redirect method="POST">${escapeXml(url)}</Redirect></Response>`;
}

/** Declines an inbound call without answering it: the caller hears a busy or rejected signal, no conversation starts. */
export function rejectTwiml(): string {
  return '<Response><Reject reason="rejected"/></Response>';
}

export function emptyTwiml(): string {
  return '<Response/>';
}

// ---------- outbound calls ----------

export type StartCallResult = { ok: true; callSid: string } | { ok: false; reason: string };

export interface VoiceCallStarter {
  startCall(call: {
    to: string;
    /** Our webhook that returns the first TwiML when the call is answered. */
    url: string;
    statusCallback: string;
    timeLimitSeconds: number;
    /** Twilio answering-machine detection: the answer webhook then carries AnsweredBy. */
    machineDetection?: boolean;
  }): Promise<StartCallResult>;
}

const callSidPattern = /^CA[0-9a-fA-F]{32}$/u;

/** POST /2010-04-01/Accounts/{sid}/Calls.json with Url, StatusCallback and TimeLimit; Twilio answers 201 with the call sid. */
export class TwilioCallStarter implements VoiceCallStarter {
  readonly #authorization: string;
  readonly #endpoint: string;

  constructor(private readonly config: { accountSid: string; authToken: string; fromNumber: string; baseUrl: string },
    private readonly request: typeof fetch = globalThis.fetch) {
    this.#authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`;
    this.#endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Calls.json`;
  }

  async startCall(call: Parameters<VoiceCallStarter['startCall']>[0]): Promise<StartCallResult> {
    const ours = (url: string) => url.startsWith(`${this.config.baseUrl}/voice/`);
    if (!/^\+[1-9]\d{6,14}$/u.test(call.to) || !ours(call.url) || !ours(call.statusCallback)
      || !Number.isInteger(call.timeLimitSeconds) || call.timeLimitSeconds < 30 || call.timeLimitSeconds > 3600) {
      return { ok: false, reason: 'invalid' };
    }
    const body = new URLSearchParams({
      To: call.to, From: this.config.fromNumber, Url: call.url, Method: 'POST',
      StatusCallback: call.statusCallback, StatusCallbackMethod: 'POST',
      TimeLimit: String(call.timeLimitSeconds), Timeout: '30',
      ...(call.machineDetection ? { MachineDetection: 'Enable' } : {}),
    });
    try {
      const response = await this.request(this.#endpoint, {
        method: 'POST',
        headers: { authorization: this.#authorization, 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(), redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 201) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: `http-${response.status}` };
      }
      const payload = await response.json().catch(() => null) as { sid?: unknown } | null;
      const sid = typeof payload?.sid === 'string' && callSidPattern.test(payload.sid) ? payload.sid : null;
      return sid ? { ok: true, callSid: sid } : { ok: false, reason: 'invalid-response' };
    } catch {
      // Never forward the error text: it could carry the number or the credentials.
      return { ok: false, reason: 'transport' };
    }
  }
}

export function validCallSid(value: unknown): value is string {
  return typeof value === 'string' && callSidPattern.test(value);
}
