import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatActionHistory, isActionHistoryCommand } from '../src/action-history.js';
import type { ActionData, JournalAction } from '../src/action-journal.js';
import type { ChannelEvent } from '../src/channels.js';

const event: ChannelEvent = {
  provider: 'whatsapp', accountId: 'pilot', eventId: 'one', receivedAt: '2026-11-17T09:00:00Z',
  chatId: 'user:creator', senderId: 'user:creator', provenance: 'direct', input: { kind: 'text', text: ' /history ' },
};

function action(approval: ActionData['approval'], stage: ActionData['results'][number]['stage'], title: string): JournalAction {
  return {
    id: title, ownerKey: 'synthetic', version: 1, approval, confirmBy: 1_800_000_000_000,
    mutations: [{ kind: 'create', input: { kind: 'meeting', title, body: 'Private details', scheduledAt: '2026-11-20T14:00:00+05:00' } }],
    results: [{ stage }],
  };
}

test('history requires an exact direct command in either channel', () => {
  assert.equal(isActionHistoryCommand(event), true);
  const addressed = { ...event, input: { kind: 'text' as const, text: '/history@brain_bot' } };
  assert.equal(isActionHistoryCommand(addressed), false);
  assert.equal(isActionHistoryCommand({ ...addressed, provider: 'telegram' }), true);
  assert.equal(isActionHistoryCommand({ ...event, provenance: 'forwarded' }), false);
  assert.equal(isActionHistoryCommand({ ...event, input: { kind: 'text', text: '/history please' } }), false);
});

test('history shows the recorded outcome and a one-line title without snapshot details', () => {
  assert.equal(formatActionHistory([]), 'No recent Notion actions.');
  assert.equal(formatActionHistory([
    action('accepted', 'applied', 'Added\nmeeting'), action('accepted', 'undone', 'Undone meeting'),
    action('pending', 'prepared', 'Pending meeting'), action('declined', 'prepared', 'Declined meeting'),
    action('accepted', 'dispatched', 'Unverified meeting'),
  ]), ['Last 24 hours', '• Done · Added · Added meeting', '• Undone · Added · Undone meeting',
    '• Awaiting approval · Added · Pending meeting', '• Declined · Added · Declined meeting',
    '• Unverified · Added · Unverified meeting'].join('\n'));
  const rows = Array.from({ length: 11 }, (_, i) => action('accepted', 'applied', `Meeting ${i + 1}`));
  assert.equal(formatActionHistory(rows).split('\n').length, 11);
});
