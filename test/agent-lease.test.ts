import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { Entry, Plan, Workspace } from '../src/agent-contracts.js';
import { NotionWorkspaceError } from '../src/agent-contracts.js';
import { BrainAgent } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import { JobLease, JobLeaseLostError } from '../src/job-lease.js';

const now = '2026-11-17T09:00:00.000Z';
const initial: Entry = { id: randomUUID(), kind: 'meeting', title: 'Lease test', body: null,
  scheduledAt: '2026-11-20T15:00:00+05:00', status: 'open' };
const movedAt = '2026-11-20T16:00:00+05:00';
const message: ChannelEvent = { provider: 'telegram', accountId: 'lease-test', chatId: '123', senderId: '123',
  eventId: '1', receivedAt: now, provenance: 'direct', input: { kind: 'text', text: 'Schedule the test on Friday at 15:00' } };

function fixture(plan: Plan, undo = false) {
  const create = plan.kind === 'create';
  const mutation: ActionData['mutations'][number] = plan.kind === 'create'
    ? { kind: 'create', input: plan.entry }
    : { kind: 'change', before: initial, changes: { scheduledAt: movedAt } };
  const after = create ? initial : { ...initial, scheduledAt: movedAt };
  let action: JournalAction | null = undo ? {
    id: randomUUID(), ownerKey: 'owner', version: 1, approval: 'accepted', confirmBy: Date.parse(now) + 600_000,
    mutations: [mutation], results: [{ stage: 'applied', after }],
  } : null;
  let beforeSave = async () => {};
  let beforeAccess = async () => {};
  let owned = true;
  let dispatches = 0;
  let accessChecks = 0;
  const journal: Journal = {
    find: async () => action && structuredClone(action),
    get: async () => action && structuredClone(action),
    prepare: async (_event, data) => {
      action = { ...structuredClone(data), id: randomUUID(), ownerKey: 'owner', version: 0 };
      return structuredClone(action);
    },
    save: async (previous, data) => {
      if (action?.version !== previous.version) return null;
      action = { ...structuredClone(data), id: previous.id, ownerKey: previous.ownerKey, version: previous.version + 1 };
      await beforeSave();
      return structuredClone(action);
    },
  };
  const workspace: Workspace = {
    findByTitle: async () => [initial],
    findByAction: async () => null,
    get: async () => undo ? after : initial,
    create: async () => { dispatches++; return initial; },
    update: async () => { dispatches++; return after; },
    archive: async () => { dispatches++; },
    query: async () => [],
  };
  const agent = new BrainAgent({ plan: async () => plan }, journal, () => Date.parse(now));
  const lease = new JobLease(async () => owned);
  const event: ChannelEvent = undo ? { ...message, input: { kind: 'decision', callbackId: 'callback',
    data: 'u:' + action!.id + ':0' } } : message;
  return {
    workspace,
    lease,
    counts: () => ({ dispatches, accessChecks }),
    loseLease: () => { owned = false; },
    onSave: (operation: () => Promise<void>) => { beforeSave = operation; },
    onAccess: (operation: () => Promise<void>) => { beforeAccess = operation; },
    send: () => agent.respond(event, {
      workspace, timezone: 'Asia/Almaty', checkLease: () => lease.check(),
      isActive: async () => { accessChecks++; await beforeAccess(); return true; },
    }, async () => assert.fail('Unexpected audio')),
  };
}

const plans: Plan[] = [
  { kind: 'create', entry: { kind: initial.kind, title: initial.title, body: null, scheduledAt: initial.scheduledAt, timeEvidence: { source: 'current', quote: '15:00' } } },
  { kind: 'update', recordKind: 'meeting', title: initial.title, scheduledAt: movedAt },
];

test('create, update and both undo paths stop if ownership is lost during the awaited journal transition', async () => {
  for (const plan of plans) for (const undo of [false, true]) {
    const run = fixture(plan, undo);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    run.onSave(async () => {
      entered.resolve();
      await released.promise;
    });
    const work = run.send();
    await entered.promise;
    run.loseLease();
    await assert.rejects(run.lease.check(), JobLeaseLostError);
    released.resolve();
    await assert.rejects(work, JobLeaseLostError);
    assert.equal(run.counts().dispatches, 0, plan.kind + ', undo=' + undo);
  }
});

test('create, update and both undo paths recheck ownership after the final awaited access check', async () => {
  for (const plan of plans) for (const undo of [false, true]) {
    const run = fixture(plan, undo);
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let transitioned = false;
    run.onSave(async () => { transitioned = true; });
    run.onAccess(async () => {
      if (!transitioned) return;
      entered.resolve();
      await released.promise;
    });
    const work = run.send();
    await entered.promise;
    run.loseLease();
    released.resolve();
    await assert.rejects(work, JobLeaseLostError);
    assert.equal(run.counts().dispatches, 0, plan.kind + ', undo=' + undo);
  }
});

test('a request guard failure translated by an adapter still stops mutation error reconciliation', async () => {
  for (const undo of [false, true]) {
    const run = fixture(plans[0]!, undo);
    let reconciliations = 0;
    run.workspace.findByAction = async () => { reconciliations++; return null; };
    const deniedByRequestGuard = async () => {
      run.loseLease();
      await run.lease.check().catch(() => undefined);
      throw new NotionWorkspaceError('unknown');
    };
    run.workspace.create = deniedByRequestGuard;
    run.workspace.archive = deniedByRequestGuard;
    await assert.rejects(run.send(), JobLeaseLostError);
    assert.equal(reconciliations, 0);
  }
});
