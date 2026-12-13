import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePlan } from '../src/agent-contracts.js';
import { historyContext, historyLabel, plannerResponseSchema, proposalSchema, recentHistoryText, validateFinalReferences,
  validateMemorySearch, type MemoryCandidate } from '../src/planner-context.js';

type Schema = { anyOf?: Schema[]; properties?: Record<string, Schema>; required?: string[]; enum?: string[];
  items?: Schema; additionalProperties?: boolean; maxLength?: number };
const schema = (canRead: boolean, candidates?: ReadonlyMap<string, MemoryCandidate>) =>
  proposalSchema(plannerResponseSchema, canRead, candidates) as Schema;
const kind = (branch: Schema) => branch.properties?.kind?.enum?.[0];
const branches = (value: Schema, target: string) => value.anyOf?.filter((branch) => kind(branch) === target) ?? [];
function one(value: Schema, target: string) {
  const found = branches(value, target);
  assert.equal(found.length, 1, target);
  return found[0]!;
}
function entry(id: string, kind: MemoryCandidate['kind'], status: MemoryCandidate['status'] = 'open', title = id): MemoryCandidate {
  return { id, kind, status, title, scheduledAt: kind === 'meeting' ? '2026-11-20T15:00:00+05:00' : null, body: null };
}
const candidates = (...entries: MemoryCandidate[]) => new Map(entries.map((record) => [record.id, record]));
const personId = 'f30717b4-0913-4bc8-ab58-2df027735839';
function queryTypes(value: Schema) {
  return one(value, 'query').properties!.query!.anyOf!.map((branch) => branch.properties!.query!.enum![0]);
}

test('initial memory schema exposes reads and clarification but no ungrounded references', () => {
  const initial = schema(true, candidates());
  assert.deepEqual(initial.anyOf?.map(kind), ['create', 'batch', 'query', 'notification-preference', 'clarify', 'memory-search']);
  const search = one(initial, 'memory-search').properties!.search!;
  assert.equal('personId' in search.properties!, false);
  assert.equal(search.additionalProperties, false);
  assert.deepEqual(queryTypes(initial), ['agenda', 'overdue']);
  assert.ok(one(initial, 'clarify').required?.includes('question'));
});

test('grounded mutations require enum IDs for exactly the open record kind', () => {
  const admitted = candidates(entry('open-meeting', 'meeting'), entry('cancelled-meeting', 'meeting', 'cancelled'),
    entry('done-meeting', 'meeting', 'done'), entry('open-task', 'task'), entry('done-task', 'task', 'done'),
    entry(personId, 'person'), entry('note', 'note'));
  const active = schema(true, admitted);
  const updates = branches(active, 'update');
  assert.equal(updates.length, 2);
  for (const [recordKind, id] of [['meeting', 'open-meeting'], ['task', 'open-task']]) {
    const update = updates.find((branch) => branch.properties!.recordKind!.enum?.[0] === recordKind);
    assert.ok(update);
    assert.deepEqual(update.properties!.targetId!.enum, [id]);
    assert.ok(update.required?.includes('targetId'));
    if (recordKind === 'task') assert.equal('personName' in update.properties!, false);
  }
  for (const target of ['edit', 'cancel']) {
    assert.deepEqual(one(active, target).properties!.targetId!.enum, ['open-meeting']);
    assert.ok(one(active, target).required?.includes('targetId'));
  }
  assert.deepEqual(one(active, 'complete').properties!.targetId!.enum, ['open-task']);
  assert.ok(one(active, 'complete').required?.includes('targetId'));
  assert.deepEqual(one(active, 'answer').properties!.sourceIds!.items!.enum, [...admitted.keys()]);
  const search = one(active, 'memory-search').properties!.search!;
  assert.deepEqual(search.properties!.personId!.enum, [personId]);
  assert.equal(search.required?.includes('personId'), false);
});

test('closed records allow factual answers while unavailable mutations remain absent', () => {
  const closed = schema(true, candidates(entry('cancelled', 'meeting', 'cancelled'), entry('completed', 'task', 'done'), entry('note', 'note')));
  for (const target of ['update', 'edit', 'cancel', 'complete']) assert.equal(branches(closed, target).length, 0);
  assert.deepEqual(one(closed, 'answer').properties!.sourceIds!.items!.enum, ['cancelled', 'completed', 'note']);
  assert.deepEqual(queryTypes(closed), ['agenda', 'overdue']);
});

test('last-meeting selectors preserve full admitted aliases and exclude unrelated kinds and cancelled meetings', () => {
  const person = { ...entry(personId, 'person', 'done', 'QA Богдан'), aliases: ['QA Даня', 'QA Богдан'] };
  const admitted = candidates(person, entry('past', 'meeting', 'done', 'QA past review'),
    entry('next', 'meeting', 'open', 'QA upcoming review'), entry('cancelled', 'meeting', 'cancelled', 'Даня'),
    entry('task', 'task', 'open', 'Unrelated task'), entry('note', 'note', 'open', 'Unrelated note'));
  const active = schema(true, admitted);
  const last = one(active, 'query').properties!.query!.anyOf!.find((branch) => branch.properties!.query!.enum?.[0] === 'last-meeting');
  assert.ok(last);
  assert.deepEqual(last.properties!.title!.enum, ['QA Богдан', 'QA Даня', 'QA past review', 'QA upcoming review']);
  assert.equal(last.properties!.title!.enum?.includes('Даня'), false);
  assert.deepEqual(queryTypes(active), ['agenda', 'overdue', 'last-meeting']);
  const valid = parsePlan({ kind: 'query', query: { query: 'last-meeting', title: 'QA Даня', before: '2026-11-18T09:00:00Z' } });
  assert.doesNotThrow(() => validateFinalReferences(valid, admitted, true));
  const shortened = parsePlan({ kind: 'query', query: { query: 'last-meeting', title: 'Даня', before: '2026-11-18T09:00:00Z' } });
  assert.throws(() => validateFinalReferences(shortened, admitted, true), /invalid memory reference/);
  assert.doesNotThrow(() => validateFinalReferences(shortened, candidates(), false));
});

test('budget exhaustion removes reads but keeps grounded finals and never picks an ambiguous target', () => {
  const admitted = candidates(entry('first', 'meeting'), entry('second', 'meeting'));
  const final = schema(false, admitted);
  assert.equal(branches(final, 'memory-search').length, 0);
  assert.deepEqual(one(final, 'cancel').properties!.targetId!.enum, ['first', 'second']);
  assert.equal(branches(final, 'clarify').length, 1);
  const emptyFinal = schema(false, candidates());
  assert.deepEqual(emptyFinal.anyOf?.map(kind), ['create', 'batch', 'query', 'notification-preference', 'clarify']);
  assert.deepEqual(queryTypes(emptyFinal), ['agenda', 'overdue']);
});

test('memory specialization never mutates static schemas or leaks enums across accounts/no-memory calls', () => {
  const original = JSON.stringify(plannerResponseSchema);
  const person = { ...entry(personId, 'person', 'open', 'Account one contact'), aliases: ['Account one alias'] };
  const first = schema(true, candidates(entry('account-one', 'meeting'), person));
  one(first, 'cancel').properties!.targetId!.enum!.push('mutated-copy');
  one(first, 'memory-search').properties!.search!.properties!.personId!.enum!.push('mutated-copy');
  one(first, 'query').properties!.query!.anyOf!.find((branch) => branch.properties!.query!.enum![0] === 'last-meeting')!
    .properties!.title!.enum!.push('mutated-copy');
  const second = schema(true, candidates(entry('account-two', 'meeting')));
  assert.deepEqual(one(second, 'cancel').properties!.targetId!.enum, ['account-two']);
  assert.equal('personId' in one(second, 'memory-search').properties!.search!.properties!, false);
  assert.doesNotMatch(JSON.stringify(second), /account-one|Account one|mutated-copy/);
  assert.equal(JSON.stringify(schema(false)), original);
  assert.equal(JSON.stringify(plannerResponseSchema), original);
  assert.strictEqual(proposalSchema(plannerResponseSchema, false), plannerResponseSchema);
});

test('providers ignoring enum restrictions still fail existing ID validation', () => {
  const admitted = candidates(entry('meeting', 'meeting'), entry('cancelled', 'meeting', 'cancelled'), entry('task', 'task'));
  for (const targetId of [undefined, 'invented', 'task', 'cancelled']) {
    const invalid = parsePlan({ kind: 'cancel', recordKind: 'meeting', title: 'Existing', ...(targetId ? { targetId } : {}) });
    assert.throws(() => validateFinalReferences(invalid, admitted, true), /invalid memory reference/);
  }
  assert.throws(() => validateMemorySearch({ query: '', personId }, admitted), /invalid memory reference/);
  assert.throws(() => validateFinalReferences(parsePlan({ kind: 'answer', text: 'Claim', sourceIds: ['invented'] }), admitted, true), /invalid memory reference/);
  assert.doesNotThrow(() => validateFinalReferences(parsePlan({ kind: 'cancel', recordKind: 'meeting', title: 'Existing', targetId: 'meeting' }), admitted, true));
  assert.doesNotThrow(() => validateFinalReferences(parsePlan({ kind: 'answer', text: 'Claim', sourceIds: ['cancelled'] }), admitted, true));
});

test('history turns are labelled by age so the planner never resumes an expired exchange', () => {
  const now = '2026-12-12T12:00:00.000Z';
  const ago = (minutes: number) => new Date(Date.parse(now) - minutes * 60_000).toISOString();
  const text = recentHistoryText({ content: { kind: 'text', text: 'Add it to my schedule' }, timezone: 'Asia/Almaty', now,
    conversation: [
      { role: 'user', text: 'Electronics in room 304 at 14:00', receivedAt: ago(22 * 60) },
      { role: 'assistant', text: 'What exact time should I use?', receivedAt: ago(22 * 60) },
      { role: 'user', text: 'Lab report', receivedAt: ago(90) },
      { role: 'user', text: 'Tomorrow at 10:00', receivedAt: ago(5) },
      { role: 'user', text: 'Malformed', receivedAt: 'not a time' },
    ] });
  assert.ok(text?.startsWith(historyLabel));
  const history = JSON.parse(text!.slice(historyLabel.length)) as Array<{ text: string; context: string }>;
  assert.deepEqual(history.map(({ context }) => context),
    ['earlier-background', 'earlier-background', 'closed-exchange', 'current-exchange', 'earlier-background']);
  assert.equal(historyContext(ago(60), now), 'current-exchange');
  assert.equal(historyContext(ago(61), now), 'closed-exchange');
  assert.equal(historyContext(ago(180), now), 'closed-exchange');
  assert.equal(historyContext(ago(181), now), 'earlier-background');
});

test('a meeting location is optional, bounded, meetings only, and offered in the create schema', () => {
  const meeting = { kind: 'meeting', title: 'Электроника: узнать у другой группы вопросы к файналу',
    scheduledAt: '2026-12-23T14:00:00+05:00', body: null, timeEvidence: { source: 'current', quote: '14:00' } };
  assert.deepEqual(parsePlan({ kind: 'create', entry: { ...meeting, location: ' кабинет 304 ' } }),
    { kind: 'create', entry: { ...meeting, location: 'кабинет 304' } });
  for (const location of ['', 'x'.repeat(201)]) {
    assert.throws(() => parsePlan({ kind: 'create', entry: { ...meeting, location } }));
  }
  assert.throws(() => parsePlan({ kind: 'create', entry: { kind: 'task', title: 'Lab', scheduledAt: null, body: null, location: 'room 304' } }));
  const entrySchema = one(schema(false), 'create').properties!.entry!;
  assert.equal(entrySchema.properties!.location!.maxLength, 200);
  assert.equal(entrySchema.required!.includes('location'), false);
  assert.deepEqual(entrySchema.properties!.timeEvidence!.anyOf!.map((branch) => branch.properties!.source!.enum),
    [['current', 'earlier', 'forwarded'], ['user-history'], ['continued']]);
});
