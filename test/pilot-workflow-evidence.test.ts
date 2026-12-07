import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Journal, JournalAction } from '../src/action-journal.js';
import type { Entry, Plan, Workspace } from '../src/agent-contracts.js';
import { NotionWorkspaceError } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';

const authoredAt = '2026-11-23T23:58:00.000Z';
const confirmedAt = '2026-11-24T00:01:00.000Z';
const actionId = '48caecb3-7e72-4206-80b5-efac73e19f12';
const task = { kind: 'task', title: 'Draft the report', scheduledAt: null, body: null } as const;

function fixture(plan: Plan, options: { approval?: boolean; fail?: (title: string) => void } = {}) {
  let authoredEventId: string | undefined;
  let action: JournalAction | null = null;
  const journal: Journal = {
    async find(event) { return event.eventId === authoredEventId ? structuredClone(action) : null; },
    async get(_event, id) { return id === actionId ? structuredClone(action) : null; },
    async prepare(event, data) {
      assert.equal(action, null);
      authoredEventId = event.eventId;
      action = { ...data, id: actionId, version: 0, ownerKey: 'fixture' };
      return structuredClone(action);
    },
    async save(current, data) {
      assert.equal(current.version, action?.version);
      action = { ...data, id: current.id, version: current.version + 1, ownerKey: current.ownerKey };
      return structuredClone(action);
    },
  };
  const records = new Map<string, Entry>();
  let createCount = 0;
  let providerReadVisible = false;
  const workspace: Workspace = {
    async findByTitle() { return []; },
    async findByAction(_kind, key) { return providerReadVisible ? structuredClone(records.get(key) ?? null) : null; },
    async create(input, key) {
      const entry: Entry = { ...input, id: String(++createCount), status: 'open' };
      records.set(key, entry);
      options.fail?.(input.title);
      return structuredClone(entry);
    },
    async get(kind, id) {
      return structuredClone([...records.values()].find((entry) => entry.kind === kind && entry.id === id) ?? null);
    },
    async update() { assert.fail('Unexpected update'); },
    async archive(entry) {
      const match = [...records].find(([, value]) => value.id === entry.id);
      assert.ok(match);
      records.delete(match[0]);
    },
    async query() { return []; },
  };
  const seen: string[] = [];
  const account: AgentAccount = { workspace, timezone: 'UTC', requireApproval: options.approval, supportsPeople: true,
    onWorkflowApplied: (timestamp) => seen.push(timestamp) };
  const agent = new BrainAgent({ plan: async () => plan }, journal, () => Date.parse(confirmedAt));
  const send = (eventId: string, input: ChannelEvent['input'], receivedAt = authoredAt) => agent.respond({
    provider: 'telegram', accountId: 'fixture', chatId: '1234', senderId: '1234',
    eventId, receivedAt, provenance: 'direct', input,
  }, account, async () => assert.fail('Unexpected voice load'));
  const request = (text: string) => send('original', { kind: 'text', text });
  const click = (eventId: string, data: string) => send(eventId, { kind: 'decision', data, callbackId: eventId }, confirmedAt);
  return { request, click, seen, get createCount() { return createCount; }, exposeProviderRead: () => { providerReadVisible = true; } };
}

test('counts a confirmed personal write once on its authored date across midnight', async () => {
  const run = fixture({ kind: 'create', entry: task }, { approval: true });
  const preview = await run.request('Create a task to draft the report');
  assert.deepEqual(run.seen, []);
  assert.equal(run.createCount, 0);

  const confirmation = preview.buttons?.find(({ data }) => data.startsWith('c:'));
  assert.ok(confirmation);
  const receipt = await run.click('confirm', confirmation.data);
  assert.match(receipt.text, /Added.*Draft the report/u);
  assert.deepEqual(run.seen, [authoredAt]);
  assert.deepEqual(await run.click('replay-approval', confirmation.data), receipt);
  assert.deepEqual(await run.request('Create a task to draft the report'), receipt);
  const undo = receipt.buttons?.find(({ data }) => data.startsWith('u:'));
  assert.ok(undo);
  await run.click('undo', undo.data);
  assert.equal(run.createCount, 1);
  assert.deepEqual(run.seen, [authoredAt]);
});

test('counts a lost write only when its provider read is later reconciled', async () => {
  const run = fixture({ kind: 'create', entry: task }, { fail: () => { throw new Error('Lost write response'); } });
  const pending = await run.request('Create a task to draft the report');
  assert.match(pending.text, /couldn’t confirm the result/iu);
  assert.deepEqual(run.seen, []);
  run.exposeProviderRead();
  const receipt = await run.request('Create a task to draft the report');
  assert.match(receipt.text, /Added.*Draft the report/u);
  assert.deepEqual(run.seen, [authoredAt]);
  assert.deepEqual(await run.request('Create a task to draft the report'), receipt);
  assert.equal(run.createCount, 1);
  assert.deepEqual(run.seen, [authoredAt]);
});

test('excludes contact-only writes, declined previews and rejected personal writes', async () => {
  const contact = fixture({ kind: 'create', entry: { kind: 'person', title: 'Alex', scheduledAt: null, body: null } });
  await contact.request('Add Alex as a person');
  assert.equal(contact.createCount, 1);
  assert.deepEqual(contact.seen, []);

  const decline = fixture({ kind: 'create', entry: task }, { approval: true });
  const preview = await decline.request('Create a task to draft the report');
  const choice = preview.buttons?.find(({ data }) => data.startsWith('d:'));
  assert.ok(choice);
  await decline.click('decline', choice.data);
  assert.equal(decline.createCount, 0);
  assert.deepEqual(decline.seen, []);

  const rejected = fixture({ kind: 'create', entry: task }, { fail: () => { throw new NotionWorkspaceError('rejected'); } });
  await rejected.request('Create a task to draft the report');
  assert.equal(rejected.createCount, 1);
  assert.deepEqual(rejected.seen, []);
});

test('a batch creates one observation when one personal write applies and another is rejected', async () => {
  const secondTask = { ...task, title: 'Review slides' };
  const run = fixture({ kind: 'batch', entries: [task, secondTask] }, {
    fail: (title) => { if (title === secondTask.title) throw new NotionWorkspaceError('rejected'); },
  });
  const preview = await run.request('Create a task to draft the report and a task to review slides');
  const confirmation = preview.buttons?.find(({ data }) => data.startsWith('c:'));
  assert.ok(confirmation);
  assert.deepEqual(run.seen, []);
  const receipt = await run.click('confirm', confirmation.data);
  assert.match(receipt.text, /Added.*Draft the report/u);
  assert.match(receipt.text, /didn’t accept the change to “Review slides”/iu);
  assert.equal(run.createCount, 2);
  assert.deepEqual(run.seen, [authoredAt]);
  assert.deepEqual(await run.click('replay-approval', confirmation.data), receipt);
  assert.deepEqual(run.seen, [authoredAt]);
});
