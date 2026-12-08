import type { VoiceCallSettings } from './config.js';
import type { BotLanguage } from './telegram-profiles.js';

export type PlaceCallResult = { ok: true } | { ok: false; reason: string };

/** Places one outbound phone call that reads TwiML. Implementations must never log the number or credentials. */
export interface VoiceCallProvider {
  readonly enabled: boolean;
  placeCall(call: { to: string; twiml: string }): Promise<PlaceCallResult>;
}

/** Default: calls are not available. Nothing is sent anywhere. */
export class DisabledVoiceCalls implements VoiceCallProvider {
  readonly enabled = false;
  async placeCall(): Promise<PlaceCallResult> {
    return { ok: false, reason: 'disabled' };
  }
}

/**
 * Twilio Voice REST API, called with fetch and Basic auth (Account SID + Auth Token), no SDK.
 * POST /2010-04-01/Accounts/{sid}/Calls.json with To, From and inline TwiML; Twilio answers 201.
 * https://www.twilio.com/docs/voice/api/call-resource
 */
export class TwilioVoiceCalls implements VoiceCallProvider {
  readonly enabled = true;
  readonly #authorization: string;
  readonly #endpoint: string;

  constructor(private readonly config: { accountSid: string; authToken: string; fromNumber: string },
    private readonly request: typeof fetch = globalThis.fetch) {
    this.#authorization = `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString('base64')}`;
    this.#endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Calls.json`;
  }

  async placeCall(call: { to: string; twiml: string }): Promise<PlaceCallResult> {
    if (!/^\+[1-9]\d{6,14}$/u.test(call.to) || call.twiml.length > 4000) return { ok: false, reason: 'invalid' };
    try {
      const response = await this.request(this.#endpoint, {
        method: 'POST',
        headers: { authorization: this.#authorization, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ To: call.to, From: this.config.fromNumber, Twiml: call.twiml, Timeout: '30' }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel().catch(() => undefined);
      return response.status === 201 ? { ok: true } : { ok: false, reason: `http-${response.status}` };
    } catch {
      // Never forward the error text: it could carry the number or the credentials.
      return { ok: false, reason: 'transport' };
    }
  }
}

export function configuredVoiceCalls(settings: VoiceCallSettings, request?: typeof fetch): VoiceCallProvider {
  return settings.enabled ? new TwilioVoiceCalls(settings, request) : new DisabledVoiceCalls();
}

export const maxSpokenReminderChars = 200;

export function escapeXml(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;').replace(/'/gu, '&apos;');
}

/** Reminder text safe to read aloud: no tags, no control characters, at most 200 characters. */
export function spokenReminderText(text: string): string {
  const plain = text.normalize('NFKC').replace(/<[^>]*>/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/gu, ' ').trim();
  const characters = Array.from(plain);
  return characters.length > maxSpokenReminderChars ? `${characters.slice(0, maxSpokenReminderChars - 1).join('').trimEnd()}…` : plain;
}

// Twilio <Say> has no Kazakh (kk-KZ) voice, so Kazakh users hear the Russian voice and the Russian wrapper text.
const voices = {
  ru: { language: 'ru-RU', voice: 'Google.ru-RU-Wavenet-A' },
  en: { language: 'en-US', voice: 'Polly.Joanna' },
} as const;
const lines = {
  ru: (text: string) => `Напоминание от брейн. ${text}. Откройте Телеграм и нажмите «Прочитано».`,
  en: (text: string) => `Reminder from brain. ${text}. Open Telegram and tap Read.`,
};

/** Inline TwiML for the Twilio Twiml parameter. The reminder text is stripped and XML-escaped, so it cannot add verbs. */
export function reminderTwiml(reminderText: string, language: BotLanguage): string {
  const spoken = language === 'en' ? 'en' : 'ru';
  const { language: lang, voice } = voices[spoken];
  const text = escapeXml(lines[spoken](spokenReminderText(reminderText)));
  return `<Response><Say language="${lang}" voice="${voice}">${text}</Say></Response>`;
}
