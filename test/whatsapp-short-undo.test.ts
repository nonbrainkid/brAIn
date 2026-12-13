import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { Entry, Workspace } from '../src/agent-contracts.js';
import { BrainAgent } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import { decodeWhatsAppDecision, resolveWhatsAppShortUndo } from '../src/whatsapp-pilot.js';

const before: Entry = { id: randomUUID(), kind: 'meeting', title: 'Разбор проекта', body: null,
  scheduledAt: '2026-11-19T15:00:00+05:00', status: 'open' };
const after: Entry = { ...before, scheduledAt: '2026-11-19T16:00:00+05:00' };
const incoming: ChannelEvent = { provider: 'whatsapp', accountId: 'current-workspace-binding', chatId: '12345@lid',
  senderId: '12345@lid', eventId: 'provider-update', receivedAt: '2026-11-18T09:00:00Z',
  provenance: 'direct', input: { kind: 'text', text: '/undo' } };

function action(patch: Partial<JournalAction> = {}): JournalAction {
  return { id: randomUUID(), ownerKey: 'owner', version: 0, approval: 'accepted', confirmBy: Date.now() + 600_000,
    mutations: [{ kind: 'change', before, changes: { scheduledAt: after.scheduledAt } }],
    results: [{ stage: 'applied', after }], ...patch };
}

test('short undo resolves the latest accepted single action using the current owner/workspace event', async () => {
  const latest = action();
  const ignoredPreview = action({ approval: 'pending' });
  const older = action();
  for (const [text, expectedData] of [
    ['/undo', 'u:' + latest.id + ':0'], ['undo', 'u:' + latest.id + ':0'],
    ['undo last action', 'u:' + latest.id + ':0'], ['отмени последнее действие', 'u:' + latest.id + ':0'],
    ['отмени последнее', 'u:' + latest.id + ':0'], ['соңғы әрекетті қайтар', 'u:' + latest.id + ':0'],
  ] as const) {
    const event: ChannelEvent = { ...incoming, input: { kind: 'text', text } };
    const resolved = await resolveWhatsAppShortUndo(event, { recent: async (scope) => {
      assert.equal(scope, event);
      assert.equal(scope.accountId, 'current-workspace-binding');
      return [ignoredPreview, latest, older];
    } });
    assert.deepEqual(resolved, { event: { ...event, input: { kind: 'decision', callbackId: event.eventId, data: expectedData } } });
  }
});

test('the normal BrainAgent undo verifies current state and repeats never undo an older action', async () => {
  let latest = action();
  const older = action();
  let current = structuredClone(after);
  let writes = 0;
  let lookups = 0;
  const journal: Journal & { recent(event: ChannelEvent): Promise<JournalAction[]> } = {
    recent: async (scope) => {
      assert.equal(scope.accountId, incoming.accountId);
      assert.equal(scope.senderId, incoming.senderId);
      assert.equal(scope.chatId, incoming.chatId);
      return [structuredClone(latest), older];
    },
    find: async () => assert.fail('Undo must use the exact selected action'),
    get: async (scope, id) => {
      lookups++;
      assert.equal(scope.accountId, incoming.accountId);
      assert.equal(id, latest.id);
      return structuredClone(latest);
    },
    prepare: async () => assert.fail('Undo cannot prepare a new model action'),
    save: async (prior, data: ActionData) => {
      if (prior.version !== latest.version) return null;
      latest = { ...structuredClone(data), id: prior.id, ownerKey: prior.ownerKey, version: prior.version + 1 };
      return structuredClone(latest);
    },
  };
  const workspace = {
    get: async (kind: string, id: string) => {
      assert.equal(kind, before.kind);
      assert.equal(id, before.id);
      return structuredClone(current);
    },
    update: async (snapshot: Entry, changes: Partial<Entry>) => {
      assert.deepEqual(snapshot, after);
      assert.deepEqual(changes, { scheduledAt: before.scheduledAt });
      writes++;
      current = { ...current, ...changes };
      return structuredClone(current);
    },
  } as Workspace;
  const brain = new BrainAgent({ plan: async () => assert.fail('Short Undo never calls the model') }, journal);
  const resolved = await resolveWhatsAppShortUndo(incoming, journal);
  assert.ok(resolved && 'event' in resolved);
  const reply = await brain.respond(resolved.event, { workspace, timezone: 'Asia/Almaty', isActive: async () => true },
    async () => assert.fail('Short Undo never downloads media'));
  assert.match(reply.text, /^Undid the change to “Разбор проекта”\.$/u);
  assert.equal(current.scheduledAt, before.scheduledAt);
  assert.equal(writes, 1);
  assert.equal(lookups, 1);
  const repeat = await resolveWhatsAppShortUndo(incoming, journal);
  assert.deepEqual(repeat, { reply: { text: 'Already undone.' } });
  const newCommand = await resolveWhatsAppShortUndo({ ...incoming, eventId: 'next-undo' }, journal);
  assert.deepEqual(newCommand, repeat);
  assert.equal(writes, 1);
  assert.equal(older.results[0]?.stage, 'applied');
});

test('unknown, in-progress and multi-item actions never fall through to an older single action', async () => {
  const older = action();
  const pending = action({ results: [{ stage: 'undoing', after }] });
  const unverified = action({ results: [{ stage: 'dispatched' }] });
  const batch = action({ mutations: [older.mutations[0]!, older.mutations[0]!],
    results: [{ stage: 'applied', after }, { stage: 'applied', after }] });
  for (const latest of [pending, unverified, batch]) {
    const result = await resolveWhatsAppShortUndo(incoming, { recent: async () => [latest, older] });
    assert.ok(result && 'reply' in result);
    assert.ok(result.reply.text.length);
    assert.equal(result.reply.buttons, undefined);
  }
  const russian = await resolveWhatsAppShortUndo({ ...incoming, input: { kind: 'text', text: 'отмени последнее' } },
    { recent: async () => [batch, older] });
  assert.ok(russian && 'reply' in russian);
  assert.match(russian.reply.text, /Выберите команду/u);
  assert.deepEqual(await resolveWhatsAppShortUndo(incoming, { recent: async () => [] }),
    { reply: { text: 'Undo is unavailable.' } });
});

test('forwarded, group, other-provider and ordinary cancellation requests do not read the journal', async () => {
  const unavailable = { recent: async () => assert.fail('Ineligible requests cannot inspect the action journal') };
  for (const event of [
    { ...incoming, provenance: 'forwarded' as const },
    { ...incoming, chatId: '12345@g.us', senderId: '12345@g.us' },
    { ...incoming, chatId: '67890@lid' },
    { ...incoming, provider: 'telegram' as const },
    { ...incoming, input: { kind: 'voice' as const, fileId: 'voice', durationSeconds: 1 } },
    { ...incoming, input: { kind: 'text' as const, text: 'отмени встречу с Богданом' } },
    { ...incoming, input: { kind: 'text' as const, text: 'Please undo this and the previous one' } },
  ]) assert.equal(await resolveWhatsAppShortUndo(event, unavailable), null);
});

test('full UUID undo syntax continues through the existing decoder unchanged', async () => {
  const latest = action();
  const event = { ...incoming, input: { kind: 'text' as const, text: '/undo ' + latest.id + ':0' } };
  const decoded = decodeWhatsAppDecision(event);
  assert.deepEqual(decoded.input, { kind: 'decision', callbackId: event.eventId, data: 'u:' + latest.id + ':0' });
  assert.equal(await resolveWhatsAppShortUndo(decoded,
    { recent: async () => assert.fail('Full commands need no recent-action lookup') }), null);
});
