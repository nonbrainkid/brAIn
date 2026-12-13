import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Authentication of the brain map Mini App (docs/BRAIN_VIEW.md, stage B). The page sends Telegram.WebApp.initData, a query
 * string that Telegram signed with the bot token, and the server trusts nothing in it before this check passes.
 *
 * The check follows https://core.telegram.org/bots/webapps, "Validating data received via the Mini App", literally:
 *  - the data-check-string is every received field except `hash`, sorted alphabetically by key, each as `key=<value>`,
 *    joined with a line feed ("\n");
 *  - secret_key = HMAC_SHA256(<bot_token>, "WebAppData"): an HMAC-SHA-256 of the bot token keyed with the constant "WebAppData";
 *  - the hex HMAC-SHA-256 of the data-check-string under secret_key must equal `hash` (compared in constant time).
 * Then: `auth_date` at most one hour old and at most five minutes in the future, no group or channel launch, and a user id.
 */

/** Longest initData accepted. Telegram's is far shorter; anything longer is refused before any HMAC is computed. */
export const maxInitDataLength = 4096;
/** initData older than this is refused: a copied or logged initData stops working after an hour. */
export const initDataMaxAgeSeconds = 60 * 60;
/** Clock skew tolerated for an auth_date in the future. */
export const initDataMaxSkewSeconds = 5 * 60;

export type InitDataRefusal = 'malformed' | 'duplicate' | 'hash' | 'expired' | 'future' | 'chat' | 'user';
export type VerifiedInitData = { ok: true; userId: string; languageCode?: string; authDate: number };
export type InitDataCheck = VerifiedInitData | { ok: false; reason: InitDataRefusal };

const webAppUser = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  is_bot: z.boolean().optional(),
  language_code: z.string().max(35).optional(),
});

/** secret_key = HMAC_SHA256(<bot_token>, "WebAppData"): the constant string is the HMAC key, the bot token the message. */
function webAppSecret(botToken: string): Buffer {
  return createHmac('sha256', 'WebAppData').update(botToken).digest();
}

function refuse(reason: InitDataRefusal): InitDataCheck {
  return { ok: false, reason };
}

/**
 * Verifies Telegram Mini App initData. The result names the Telegram user only when every check passed; a refusal carries a
 * fixed reason for tests and never any of the data.
 */
export function verifyInitData(initData: string, botToken: string, now: Date = new Date()): InitDataCheck {
  if (typeof initData !== 'string' || !initData || initData.length > maxInitDataLength || !botToken) return refuse('malformed');
  const fields = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(initData)) {
    if (!key) return refuse('malformed');
    // A repeated field could be read one way here and another way by whoever signed it: refused outright.
    if (fields.has(key)) return refuse('duplicate');
    fields.set(key, value);
  }
  const hash = fields.get('hash');
  if (hash === undefined || !/^[0-9a-f]{64}$/u.test(hash)) return refuse('hash');
  fields.delete('hash');
  const dataCheckString = [...fields].sort(([first], [second]) => (first < second ? -1 : first > second ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`).join('\n');
  const expected = createHmac('sha256', webAppSecret(botToken)).update(dataCheckString).digest();
  const actual = Buffer.from(hash, 'hex');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return refuse('hash');

  // Only signed data is read from here on.
  const authDate = fields.get('auth_date');
  if (authDate === undefined || !/^[1-9]\d{0,11}$/u.test(authDate)) return refuse('malformed');
  const age = Math.floor(now.getTime() / 1000) - Number(authDate);
  if (age > initDataMaxAgeSeconds) return refuse('expired');
  if (age < -initDataMaxSkewSeconds) return refuse('future');
  // chat_type comes only with direct links; "sender" is the private chat with the user who opened it. A `chat` object is only
  // sent for an attachment-menu launch in a group, supergroup or channel.
  const chatType = fields.get('chat_type');
  if ((chatType !== undefined && chatType !== 'sender' && chatType !== 'private') || fields.has('chat')) return refuse('chat');
  const rawUser = fields.get('user');
  if (rawUser === undefined) return refuse('user');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawUser);
  } catch {
    return refuse('user');
  }
  const user = webAppUser.safeParse(parsed);
  if (!user.success || user.data.is_bot === true) return refuse('user');
  const languageCode = user.data.language_code?.trim().toLowerCase();
  return { ok: true, userId: String(user.data.id), authDate: Number(authDate),
    ...(languageCode && /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/u.test(languageCode) ? { languageCode } : {}) };
}
