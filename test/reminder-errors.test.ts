import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotionWorkspaceError } from '../src/agent-contracts.js';
import { GoogleApiError } from '../src/google-api.js';
import { GoogleOAuthError } from '../src/google-oauth.js';
import { errorClass, isGoogleReconnectRequired, ReminderCheckLog, ReminderSkipError } from '../src/reminder-errors.js';
import { TelegramBotApiError } from '../src/telegram.js';

test('error classes name the failure without its message', () => {
  assert.equal(errorClass(new GoogleApiError(401, 'unlinked')), 'GoogleApiError:401:unlinked');
  assert.equal(errorClass(new GoogleOAuthError('revoked')), 'GoogleOAuthError:revoked');
  assert.equal(errorClass(new TelegramBotApiError('Telegram sendMessage returned an error', 403)), 'TelegramBotApiError:403');
  assert.equal(errorClass(new NotionWorkspaceError('rejected')), 'NotionWorkspaceError:rejected');
  assert.equal(errorClass(new ReminderSkipError('subscription-expired')), 'ReminderSkipError:subscription-expired');
  assert.equal(errorClass(Object.assign(new Error('connect ECONNREFUSED 10.0.0.5:5432 user=brain'), { code: 'ECONNREFUSED' })), 'Error:ECONNREFUSED');
  assert.equal(errorClass(Object.assign(new Error('relation "x" does not exist'), { code: '42P01' })), 'Error:42P01');
  assert.equal(errorClass(new Error('token=secret chat text')), 'Error');
  assert.equal(errorClass('a string with secret'), 'non-error');
});

test('a hostile name or code never reaches the log', () => {
  const error = Object.assign(new Error('x'), { name: 'secret token 123 with spaces', code: 'bot123:AAH-secret value' });
  assert.equal(errorClass(error), 'Error');
});

test('expired or revoked Google access is recognised as a reconnect, not a scheduler fault', () => {
  assert.equal(isGoogleReconnectRequired(new GoogleApiError(401, 'unlinked')), true);
  assert.equal(isGoogleReconnectRequired(new GoogleOAuthError('revoked')), true);
  assert.equal(isGoogleReconnectRequired(new GoogleApiError(503)), false);
  assert.equal(isGoogleReconnectRequired(new Error('boom')), false);
});

test('real failures are counted and logged with their class on every pass', () => {
  const log = new ReminderCheckLog();
  for (let pass = 0; pass < 3; pass++) {
    const outcome = log.report('121', new GoogleApiError(503), pass * 30_000);
    assert.equal(outcome.counted, true);
    assert.equal(outcome.line, 'Telegram reminders could not be checked for a user (GoogleApiError:503:provider)');
  }
});

test('expected skips are logged once an hour per person and are not counted as errors', () => {
  const log = new ReminderCheckLog();
  const expired = new ReminderSkipError('google-reconnect');
  const first = log.report('121', expired, 0);
  assert.equal(first.counted, false);
  assert.match(first.line ?? '', /ReminderSkipError:google-reconnect/u);
  assert.equal(log.report('121', expired, 30_000).line, null);
  assert.equal(log.report('121', expired, 59 * 60_000).line, null);
  assert.notEqual(log.report('122', expired, 30_000).line, null, 'another person is throttled separately');
  assert.notEqual(log.report('121', expired, 61 * 60_000).line, null, 'the reminder repeats after an hour');
  const oauth = log.report('130', new GoogleOAuthError('revoked'), 0);
  assert.equal(oauth.counted, false);
  assert.match(oauth.line ?? '', /Google access must be reconnected \(GoogleOAuthError:revoked\)/u);
  for (const line of [first.line, oauth.line]) assert.doesNotMatch(line ?? '', /121|130/u, 'no identifier in the log');
});
