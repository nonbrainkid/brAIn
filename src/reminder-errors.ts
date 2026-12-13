import { NotionWorkspaceError } from './agent-contracts.js';
import { GoogleApiError } from './google-api.js';
import { GoogleOAuthError } from './google-oauth.js';
import { TelegramBotApiError } from './telegram.js';

/** Expected, harmless reasons to skip one person for one scheduler pass. Never carries user data. */
export type ReminderSkipCode = 'subscription-expired' | 'preferences-changed' | 'workspace-removed' | 'google-reconnect'
  | 'whatsapp-window-closed' | 'whatsapp-unavailable';

export class ReminderSkipError extends Error {
  constructor(readonly code: ReminderSkipCode) {
    super(`Reminder check skipped (${code})`);
    this.name = 'ReminderSkipError';
  }
}

const safeToken = /^[A-Za-z0-9_.-]{1,40}$/u;
const token = (value: unknown): string | undefined => typeof value === 'string' && safeToken.test(value) ? value : undefined;

/**
 * A short class for an error, safe to write to logs: the error name plus a status or code that comes from a
 * closed set. Messages are never included, because they can carry tokens, chat text or personal data.
 */
export function errorClass(error: unknown): string {
  if (error instanceof GoogleApiError) return `GoogleApiError:${error.status}:${error.reason}`;
  if (error instanceof GoogleOAuthError) return `GoogleOAuthError:${error.reason}`;
  if (error instanceof TelegramBotApiError) return `TelegramBotApiError:${error.status ?? 'none'}`;
  if (error instanceof NotionWorkspaceError) return `NotionWorkspaceError:${error.code}`;
  if (error instanceof ReminderSkipError) return `ReminderSkipError:${error.code}`;
  if (error instanceof Error) {
    const name = token(error.name) ?? 'Error';
    // PostgreSQL (five-character SQLSTATE) and Node network errors (ECONNRESET, ETIMEDOUT) put a code on the error.
    const code = token((error as { code?: unknown }).code);
    return code ? `${name}:${code}` : name;
  }
  return 'non-error';
}

/** The person's Google access has expired or was revoked. Nothing is wrong with the scheduler: they must reconnect. */
export function isGoogleReconnectRequired(error: unknown): boolean {
  return (error instanceof GoogleApiError && (error.reason === 'unlinked' || error.status === 401))
    || (error instanceof GoogleOAuthError && (error.reason === 'revoked' || error.reason === 'scope'));
}

export type ReminderCheckOutcome = { counted: boolean; line: string | null };

/**
 * Decides what one failed per-user check writes to the log. Expired Google access is the normal state of a
 * pilot account in Google's Testing mode (tokens last 7 days), so it is logged once an hour per person instead of
 * on every 30-second pass, and it does not count as a scheduler error.
 */
export class ReminderCheckLog {
  readonly #quietUntil = new Map<string, number>();

  constructor(private readonly quietMs = 60 * 60_000) {}

  /** `owner` only keys the throttle in memory. It is never written to the log. */
  report(owner: string, error: unknown, now = Date.now()): ReminderCheckOutcome {
    if (isGoogleReconnectRequired(error) || error instanceof ReminderSkipError) {
      const key = `${owner}:${errorClass(error)}`;
      if ((this.#quietUntil.get(key) ?? 0) > now) return { counted: false, line: null };
      this.#quietUntil.set(key, now + this.quietMs);
      if (this.#quietUntil.size > 1000) {
        for (const [entry, until] of this.#quietUntil) if (until <= now) this.#quietUntil.delete(entry);
      }
      return { counted: false, line: isGoogleReconnectRequired(error)
        ? `Telegram reminders skipped for a user: Google access must be reconnected (${errorClass(error)})`
        : `Telegram reminders skipped for a user (${errorClass(error)})` };
    }
    return { counted: true, line: `Telegram reminders could not be checked for a user (${errorClass(error)})` };
  }
}
