import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { decodeWhatsAppDecision, pollWhatsAppOnce, renderWhatsAppReply } from '../src/whatsapp-pilot.js';

const token = '95fc88ef-0487-4def-bea0-3994dac16403';
const firstId = 'wamid.test-first';
const secondId = 'wamid.test-second';

function message(text: string, eventId = firstId): ChannelEvent {
  return {
    provider: 'whatsapp', accountId: '123456', eventId,
    receivedAt: '2026-11-17T09:00:00.000Z', chatId: 'user:creator', senderId: 'user:creator',
    provenance: 'direct', input: { kind: 'text', text },
  };
}

test('WhatsApp renders and round-trips exact confirmation, decline, and undo commands', () => {
  const text = renderWhatsAppReply({ text: 'Confirm in Notion?', buttons: [
    { text: 'Confirm', data: `c:${token}` },
    { text: 'Decline', data: `d:${token}` },
    { text: 'Undo 2', data: `u:${token}:1` },
    { text: 'Undo 8', data: `u:${token}:7` },
    { text: 'Ignore', data: `u:${token}:9` },
  ] });
  assert.equal(text, [
    'Confirm in Notion?', '', 'Send one of these commands:',
    `Confirm: /confirm ${token}`, `Decline: /decline ${token}`, `Undo 2: /undo ${token}:1`,
    `Undo 8: /undo ${token}:7`,
  ].join('\n'));

  for (const [command, data] of [
    [`/confirm ${token}`, `c:${token}`],
    [`/decline ${token}`, `d:${token}`],
    [`/undo ${token}:1`, `u:${token}:1`],
    [`/undo ${token}:7`, `u:${token}:7`],
  ] as const) {
    const event = message(command);
    assert.deepEqual(decodeWhatsAppDecision(event), {
      ...event, input: { kind: 'decision', callbackId: event.eventId, data },
    });
  }
  assert.equal(renderWhatsAppReply({ text: 'There are no matching meetings.' }), 'There are no matching meetings.');
});

test('WhatsApp keeps a saved note reachable by turning its Telegram buttons back into note commands', () => {
  const text = renderWhatsAppReply({ text: 'Saved your note “Expo plan”.', buttons: [
    { text: 'Open note', data: `n:s:${token}` },
    { text: 'Original', data: `n:o:${token}` },
    { text: 'Undo', data: `u:${token}:0` },
    { text: 'Ignore', data: `n:w:${token}` },
  ] });
  assert.equal(text, [
    'Saved your note “Expo plan”.', '', 'Send one of these commands:',
    `Open note: /note_show ${token}`, `Original: /note_original ${token}`, `Undo: /undo ${token}:0`,
  ].join('\n'));
});

test('WhatsApp ignores approval-shaped text from other routes, quoted messages and invalid commands', () => {
  const confirm = message(`/confirm ${token}`);
  const others: ChannelEvent[] = [
    { ...confirm, provenance: 'forwarded' },
    { ...confirm, provider: 'telegram' },
    message(`Please /confirm ${token}`),
    message(`/confirm ${token}:0`),
    message(`/decline ${token}\nAdditional text`),
    message(`/undo ${token}`),
    message(`/undo ${token}:8`),
  ];
  for (const event of others) assert.equal(decodeWhatsAppDecision(event), event);
});

test('WhatsApp saves the exact provider cursor after every event has committed', async () => {
  const work: string[] = [];
  const first = message('first');
  const second = message('second', secondId);
  const signal = new AbortController().signal;
  const nextCursor = '9223372036854775806';
  const cursor = await pollWhatsAppOnce({
    api: { poll: async (previous, sentSignal) => {
      assert.equal(previous, '0');
      assert.equal(sentSignal, signal);
      work.push('poll');
      return { events: [first, second], nextCursor };
    } },
    cursor: '0', signal,
    enqueue: async (event) => { await Promise.resolve(); work.push(event.eventId); },
    save: async (value) => { work.push(value); },
  });
  assert.equal(cursor, nextCursor);
  assert.deepEqual(work, ['poll', firstId, secondId, nextCursor]);
});

test('WhatsApp keeps its cursor on enqueue failure and idle polls', async () => {
  const signal = new AbortController().signal;
  const common = {
    cursor: '19', signal,
    save: async () => assert.fail('unexpected cursor write'),
    enqueue: async () => { throw new Error('Inbox unavailable'); },
  };
  await assert.rejects(pollWhatsAppOnce({
    ...common, api: { poll: async () => ({ events: [message('uncommitted')], nextCursor: '20' }) },
  }), /Inbox unavailable/);
  assert.equal(await pollWhatsAppOnce({
    ...common, api: { poll: async () => ({ events: [], nextCursor: '19' }) },
  }), '19');
});
