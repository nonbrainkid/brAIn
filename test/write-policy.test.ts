import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideWrite, type ProposedWrite } from '../src/write-policy.js';

const clearEvent: ProposedWrite = {
  subscriptionActive: true,
  senderAuthorized: true,
  origin: 'direct',
  intent: 'clear-user-command',
  // Friday at 15:00 has been resolved in the user's timezone, with valid event fields.
  validatedFieldsAndTarget: true,
  operation: 'create',
  recordCount: 1,
};

test('a clear event creation executes without a separate approval', () => {
  assert.equal(decideWrite(clearEvent), 'execute');
});

test('a missing date or conflicting target gets one clarification', () => {
  assert.equal(decideWrite({ ...clearEvent, validatedFieldsAndTarget: false }), 'clarify');
});

test('cancellations and fixed batches require approval', () => {
  assert.equal(decideWrite({ ...clearEvent, operation: 'cancel' }), 'confirm');
  assert.equal(decideWrite({ ...clearEvent, recordCount: 2 }), 'confirm');
});

test('inactive access, forwarded instructions, and hard deletion stay blocked', () => {
  assert.equal(decideWrite({ ...clearEvent, subscriptionActive: false }), 'deny');
  assert.equal(decideWrite({ ...clearEvent, origin: 'forwarded' }), 'deny');
  assert.equal(decideWrite({ ...clearEvent, senderAuthorized: false }), 'deny');
  assert.equal(decideWrite({ ...clearEvent, operation: 'delete' }), 'deny');
});
