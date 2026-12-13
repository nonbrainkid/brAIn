import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { databasePool, inboxKey, requireEnv, telegramActiveUsers } from './config.js';
import { GoogleApiError, googleAvailabilityFields, type GoogleWorkspace } from './google-api.js';
import { GoogleOnboarding } from './google-oauth.js';
import { SubscriptionAccess } from './subscriptions.js';

const minutes = 60_000;
const calendarPath = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const availabilityFields = googleAvailabilityFields();
const availabilityParameters = new Set(['timeMin', 'timeMax', 'singleEvents', 'showDeleted', 'showHiddenInvitations', 'maxResults', 'fields', 'pageToken']);

type Availability = 'verified' | 'not-connected' | 'reconnect-required' | 'provider-unavailable';
type CheckReceipt = { availability: Availability; refreshRequests: number; availabilityRequests: number };

function publicHostname(value: string): boolean {
  return value.length <= 253 && !isIP(value) && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value)
    && !/(?:^|\.)(?:example\.(?:com|org|net)|test|local|localhost|invalid|example)$/u.test(value);
}

export function googlePilotTarget(args: string[], active: readonly string[], redirectUri: string): {
  senderId: string; callback: 'loopback' | 'https' | 'other'; hostedReady: boolean | null;
} {
  if (args.length % 2 !== 0 || args.length > 4) throw new Error('Missing Google readiness check argument.');
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    if ((flag !== '--sender' && flag !== '--public-hostname') || options.has(flag)) throw new Error('Invalid Google readiness check argument.');
    options.set(flag, args[index + 1]!);
  }
  const senderId = options.get('--sender') ?? (active.length === 1 ? active[0] : undefined);
  if (!senderId || !/^[1-9]\d{0,19}$/u.test(senderId) || !active.includes(senderId)) {
    throw new Error('Select a currently active Telegram sender.');
  }
  const hostname = options.get('--public-hostname');
  if (hostname !== undefined && !publicHostname(hostname)) throw new Error('Use a bare public DNS hostname.');
  const redirect = new URL(redirectUri);
  const callback = loopback.has(redirect.hostname) ? 'loopback' : redirect.protocol === 'https:' ? 'https' : 'other';
  const hostedReady = hostname === undefined ? null : redirectUri === `https://${hostname}/oauth/google/callback`;
  return { senderId, callback, hostedReady };
}

export async function probePilotGoogleCalendar(
  connect: (request: typeof fetch) => Promise<Pick<GoogleWorkspace, 'readPrimaryBusy'> | null>,
  upstream: typeof fetch = fetch, now = new Date(),
): Promise<CheckReceipt> {
  const rounded = Math.floor(now.getTime() / 1000) * 1000;
  const start = new Date(rounded + 24 * 60 * minutes).toISOString();
  const end = new Date(rounded + 26 * 60 * minutes).toISOString();
  let refreshRequests = 0;
  let availabilityRequests = 0;
  const request: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    if (url.href === tokenEndpoint && method === 'POST' && init?.body instanceof URLSearchParams
      && init.body.get('grant_type') === 'refresh_token' && refreshRequests < 3) {
      refreshRequests += 1;
    } else if (`${url.origin}${url.pathname}` === calendarPath && !url.username && !url.password && !url.hash
      && method === 'GET' && init?.body == null && availabilityRequests < 6
      && url.searchParams.get('fields') === availabilityFields && url.searchParams.get('singleEvents') === 'true'
      && url.searchParams.get('timeMin') === start && url.searchParams.get('timeMax') === end
      && [...url.searchParams.keys()].every((key) => availabilityParameters.has(key) && url.searchParams.getAll(key).length === 1)) {
      availabilityRequests += 1;
    } else {
      throw new Error('Request is outside the Google Calendar readiness check.');
    }
    return upstream(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(9_000) });
  };

  let availability: Availability;
  try {
    const google = await connect(request);
    if (!google?.readPrimaryBusy) availability = 'not-connected';
    else {
      await google.readPrimaryBusy(start, end);
      availability = availabilityRequests > 0 ? 'verified' : 'provider-unavailable';
    }
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    availability = error.reason === 'unlinked' ? 'reconnect-required' : 'provider-unavailable';
  }
  return { availability, refreshRequests, availabilityRequests };
}

async function main(): Promise<void> {
  try {
    const accountId = requireEnv('TELEGRAM_ACCOUNT_ID');
    const key = inboxKey();
    const bootstrap = telegramActiveUsers();
    const redirectUri = requireEnv('GOOGLE_OAUTH_REDIRECT_URI');
    const pool = databasePool();
    try {
      const subscriptions = new SubscriptionAccess(pool, key, ({ senderId }) => bootstrap.has(senderId));
      const senders = await subscriptions.activeSenders('telegram', accountId, bootstrap);
      const { senderId, callback, hostedReady } = googlePilotTarget(process.argv.slice(2), senders, redirectUri);
      if (hostedReady === false) {
        console.log(JSON.stringify({ callback, callbackMatchesHost: hostedReady, availability: 'skipped' }));
        process.exitCode = 1;
        return;
      }
      const identity = { provider: 'telegram' as const, accountId, senderId };
      const checkAccess = async () => {
        if (!await subscriptions.isActive(identity)) throw new GoogleApiError(403, 'read-only');
      };
      const checked = await probePilotGoogleCalendar((request) => {
        const onboarding = new GoogleOnboarding(pool, key, {
          clientId: requireEnv('GOOGLE_OAUTH_CLIENT_ID'), clientSecret: requireEnv('GOOGLE_OAUTH_CLIENT_SECRET'), redirectUri,
        }, async (input, init) => {
          await checkAccess();
          return request(input, init);
        });
        return onboarding.get(identity);
      });
      console.log(JSON.stringify({ checkedAt: new Date().toISOString(), callback, callbackMatchesHost: hostedReady, ...checked }));
      if (checked.availability !== 'verified') process.exitCode = 1;
    } finally {
      await pool.end();
    }
  } catch {
    console.error('Could not check Google Calendar. Check pilot settings and use --sender <ID> if more than one Telegram account is active.');
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
