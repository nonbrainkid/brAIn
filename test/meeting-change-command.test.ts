import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleInvitedMeetingChange, type GoogleInvitedMeetingTarget } from '../src/google-api.js';
import { meetingCoordinationCommand } from '../src/meeting-coordination.js';

type Options = Parameters<typeof meetingCoordinationCommand>[1];
type Store = Options['store'];
type Calendar = NonNullable<Awaited<ReturnType<Options['google']>>>;
type Proposal = NonNullable<Awaited<ReturnType<Store['get']>>>;

const now = new Date('2026-11-22T08:00:00.000Z');
const owner = { accountId: 'fixture-bot', senderId: '101' };
const stranger = { accountId: 'fixture-bot', senderId: '202' };
const id = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const slot = { start: '2026-11-24T12:00:00.000Z', end: '2026-11-24T12:45:00.000Z' };
const movedSlot = { start: '2026-11-24T13:30:00.000Z', end: '2026-11-24T14:15:00.000Z' };
const title = 'Expo rehearsal';
const timeZone = 'Asia/Almaty';
const email = 'invitee@example.invalid';
const holdId = 'disposable-hold';
const binding = 'fixture-binding';
const invitationId = 'ad711857-e23c-4d50-8cc8-eb326d6a9af1';
const invitationEtag = '"before-invite"';
const move = `/meet-move ${id} 2026-11-24 18:30`;
const cancel = `/meet-cancel ${id}`;
const status = `/meet-status ${id}`;

function message(text: string, identity = owner): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId: '900', receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function confirm(data: string, identity = owner): ChannelEvent {
  return { ...message('', identity), eventId: '901', input: { kind: 'decision', callbackId: 'change-click', data } };
}

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return { id, token: Buffer.alloc(24, 21).toString('base64url'), title, timezone: timeZone, slots: [slot], state: 'booked',
    version: 7, selectedSlot: 0, calendarBinding: binding, expiresAt: new Date('2026-11-23T03:00:00Z'), booking: { id: holdId },
    invitation: { email, attempt: { id: invitationId, etag: invitationEtag, approvalVersion: 5, stage: 'verified' } }, ...overrides };
}

function options(overrides: Partial<Options> = {}): Options {
  const store = {
    prepare: async () => assert.fail('Unexpected proposal write'),
    findByRequest: async () => assert.fail('Unexpected proposal lookup'),
    get: async () => assert.fail('Unexpected owner read'),
    cancel: async () => assert.fail('Unexpected proposal cancellation'),
    view: async () => assert.fail('Unexpected guest read'),
    guestStatus: async () => assert.fail('Unexpected retained guest read'),
    vote: async () => assert.fail('Unexpected guest vote'),
    beginBooking: async () => assert.fail('Unexpected hold claim'),
    finishBooking: async () => assert.fail('Unexpected hold confirmation'),
    resetBooking: async () => assert.fail('Unexpected hold reset'),
    setInvitationAddress: async () => assert.fail('Unexpected guest consent change'),
    prepareInvitation: async () => assert.fail('Unexpected invitation preview'),
    claimInvitation: async () => assert.fail('Unexpected invitation claim'),
    finishInvitation: async () => assert.fail('Unexpected invitation verification'),
    resetInvitation: async () => assert.fail('Unexpected invitation reset'),
    prepareMeetingChange: async () => assert.fail('Unexpected meeting change preview'),
    claimMeetingChange: async () => assert.fail('Unexpected meeting change claim'),
    finishMeetingChange: async () => assert.fail('Unexpected meeting change verification'),
    resetMeetingChange: async () => assert.fail('Unexpected meeting change reset'),
  };
  return { store, checkLease: async () => {}, isActive: async () => true,
    settings: async () => ({ timezone: timeZone, language: 'en' }),
    google: async () => assert.fail('Unexpected Calendar access'), now, ...overrides };
}

test('meeting changes are limited to direct private Telegram actions', async () => {
  const config = options({ isActive: async () => assert.fail('Filtered input must skip organizer access checks') });
  const data = `mc:${id}:8`;
  for (const event of [
    { ...message(move), provenance: 'forwarded' as const }, { ...message(cancel), provider: 'whatsapp' as const },
    { ...message(move), chatId: '-1001234' }, { ...confirm(data), chatId: '-1001234' }, message(data),
  ]) {
    assert.equal(await meetingCoordinationCommand(event, config), null);
  }
});

test('move rejects invalid, past, unchanged and out-of-horizon dates before the provider', async () => {
  const config = options();
  config.store.get = async () => proposal();
  for (const local of ['2026-11-31 18:30', '2026-11-21 18:30', '2026-11-24 17:00', '2026-12-10 18:30', '2026-11-24 24:00']) {
    const reply = await meetingCoordinationCommand(message(`/meet-move ${id} ${local}`), config);
    assert.ok(reply?.text, local);
    assert.equal(reply.buttons?.length ?? 0, 0, local);
  }
});

function fixture(initial: Partial<Proposal> = {}) {
  let current = proposal(initial);
  let connection = binding;
  let etag = '"hold-v1"';
  let staleDispatch: GoogleApiError | undefined;
  let conflict: GoogleApiError | undefined;
  let visible = true;
  let attempts = 0;
  let finished = 0;
  const previews: Array<{ target: GoogleInvitedMeetingTarget; change: GoogleInvitedMeetingChange }> = [];
  const writes: Array<(typeof previews)[number] & { etag: string; operationId: string }> = [];
  const readbacks: string[] = [];

  const targetFor = (times = slot): GoogleInvitedMeetingTarget => ({ holdId, holdOperationId: `meeting-hold:${id}`,
    title, ...times, timeZone, email, invitedStart: slot.start, invitedEnd: slot.end, invitationEtag, invitationId });
  const timesFor = () => {
    const times = current.meetingChange?.current;
    assert.ok(!times || 'start' in times);
    return times ?? slot;
  };
  const config = options({ google: async (): Promise<Calendar> => ({
    binding: connection,
    createEvent: async () => assert.fail('Meeting changes must use the existing invited event'),
    findEventByOperation: async () => assert.fail('Meeting changes verify the specific conditional operation'),
    invitedMeetingChanges: {
      prepare: async (target, change) => {
        assert.deepEqual(target, targetFor(timesFor()));
        previews.push({ target, change });
        if (conflict) throw conflict;
        return etag;
      },
      dispatch: async (target, change, expectedEtag, operationId) => {
        const attempt = current.meetingChange?.attempt;
        assert.ok(attempt);
        assert.deepEqual(target, targetFor(attempt.from));
        assert.deepEqual(change, attempt.change);
        assert.equal(expectedEtag, attempt.etag);
        assert.equal(operationId, attempt.id);
        writes.push({ target, change, etag: expectedEtag, operationId });
        if (staleDispatch) throw staleDispatch;
      },
      verify: async (target, change, expectedEtag, operationId) => {
        readbacks.push(operationId);
        const write = writes.find((write) => write.operationId === operationId);
        if (!visible || !write) return false;
        assert.deepEqual(target, write.target);
        assert.deepEqual(change, write.change);
        assert.equal(expectedEtag, write.etag);
        return true;
      },
    },
  }) });

  const owned = (identity: typeof owner, proposalId: string) => identity.accountId === owner.accountId
    && identity.senderId === owner.senderId && proposalId === id;
  const snapshot = () => structuredClone(current);
  config.store.get = async (identity, proposalId) => owned(identity, proposalId) ? snapshot() : null;
  config.store.cancel = async () => null;
  config.store.prepareMeetingChange = async (identity, proposalId, expectedVersion, preparedEtag, change) => {
    if (!owned(identity, proposalId) || expectedVersion !== current.version) return null;
    assert.equal(preparedEtag, etag);
    const attempt = { id: `change-operation-${++attempts}`, from: timesFor(), change, etag: preparedEtag,
      approvalVersion: current.version + 1, stage: 'preview' as const };
    current = { ...current, version: attempt.approvalVersion, meetingChange: { ...current.meetingChange, attempt } };
    return snapshot();
  };
  config.store.claimMeetingChange = async (identity, proposalId, approvalVersion) => {
    const attempt = current.meetingChange?.attempt;
    if (!owned(identity, proposalId) || attempt?.approvalVersion !== approvalVersion) return null;
    const claimed = attempt.stage === 'preview';
    if (claimed) attempt.stage = 'dispatching';
    return { proposal: snapshot(), claimed };
  };
  config.store.finishMeetingChange = async (identity, proposalId, approvalVersion) => {
    assert.ok(owned(identity, proposalId));
    const attempt = current.meetingChange?.attempt;
    assert.ok(attempt);
    assert.equal(attempt.approvalVersion, approvalVersion);
    if (attempt.stage !== 'verified') finished++;
    attempt.stage = 'verified';
    const change = attempt.change;
    current.meetingChange = { attempt, current: change.kind === 'cancel' ? { cancelled: true } : { start: change.start, end: change.end } };
    return snapshot();
  };
  config.store.resetMeetingChange = async (identity, proposalId, approvalVersion) => {
    assert.ok(owned(identity, proposalId));
    assert.equal(current.meetingChange?.attempt?.approvalVersion, approvalVersion);
    current = { ...current, version: current.version + 1, meetingChange: { current: current.meetingChange?.current } };
  };
  return { config, previews, writes, readbacks, targetFor, get finished() { return finished; },
    setEtag: (value: string) => { etag = value; }, setConflict: (error?: GoogleApiError) => { conflict = error; },
    setDispatchError: (error?: GoogleApiError) => { staleDispatch = error; }, setReadback: (value: boolean) => { visible = value; },
    relink: (value: string) => { connection = value; } };
}

async function preview(config: Options, command: string, visibleTimes: string[]) {
  const reply = await meetingCoordinationCommand(message(command), config);
  assert.ok(reply);
  for (const visible of [title, email, timeZone, ...visibleTimes]) assert.ok(reply.text.includes(visible), reply.text);
  assert.match(reply.text, /Google Calendar[^\n]*notif/iu);
  const button = reply.buttons?.find(({ data }) => data.startsWith(`mc:${id}:`));
  assert.ok(button);
  assert.ok(Buffer.byteLength(button.data, 'utf8') <= 64);
  return button.data;
}

test('moving keeps the duration and original invite evidence across two approved changes', async () => {
  const flow = fixture({ expiresAt: new Date('2026-11-22T07:00:00Z') });
  const { config, writes, previews } = flow;
  const first = await preview(config, move, ['2026-11-24', '17:00', '17:45', '18:30', '19:15']);
  assert.deepEqual(previews[0], { target: flow.targetFor(), change: { kind: 'move', ...movedSlot } });
  assert.equal(writes.length, 0);
  const clicks = await Promise.all([
    meetingCoordinationCommand(confirm(first), config), meetingCoordinationCommand(confirm(first), config),
  ]);
  assert.ok(clicks.every((reply) => reply?.text));
  assert.equal(writes.length, 1);
  assert.equal(flow.finished, 1);
  assert.deepEqual(writes[0]?.change, { kind: 'move', ...movedSlot });
  assert.equal(writes[0]?.etag, '"hold-v1"');
  const recorded = await meetingCoordinationCommand(message(status), config);
  assert.ok(recorded?.text);
  assert.match(recorded.text, /Moved on Google Calendar/iu);
  assert.ok(recorded.text.includes('18:30'));

  flow.setEtag('"hold-v2"');
  const second = await preview(config, `/meet-move ${id} 2026-11-25 10:15`, ['18:30', '19:15', '10:15', '11:00']);
  assert.notEqual(first, second);
  assert.equal(writes.length, 1);
  assert.ok((await meetingCoordinationCommand(confirm(second), config))?.text);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1]?.target, flow.targetFor(movedSlot));
  assert.deepEqual(writes[1]?.change, { kind: 'move', start: '2026-11-25T05:15:00.000Z', end: '2026-11-25T06:00:00.000Z' });
  assert.notEqual(writes[0]?.operationId, writes[1]?.operationId);
});

test('a move across local midnight shows both dates and preserves the duration', async () => {
  const flow = fixture();
  await preview(flow.config, `/meet-move ${id} 2026-11-24 23:45`, ['2026-11-24 23:45', '2026-11-25 00:30']);
  assert.deepEqual(flow.previews[0]?.change,
    { kind: 'move', start: '2026-11-24T18:45:00.000Z', end: '2026-11-24T19:30:00.000Z' });
  assert.equal(flow.writes.length, 0);
});

test('guest and foreign callbacks cannot approve and revoked or relinked access stops dispatch', async () => {
  const flow = fixture();
  const { config, writes } = flow;
  const approval = await preview(config, move, ['17:00', '18:30']);
  for (const identity of [stranger, { ...owner, accountId: 'other-bot' }]) {
    const denied = await meetingCoordinationCommand(confirm(approval, identity), config);
    assert.ok(denied?.text);
    assert.ok(!denied.text.includes(email) && !denied.text.includes(title));
  }
  assert.ok((await meetingCoordinationCommand(confirm(approval), { ...config, isActive: async () => false }))?.text);
  flow.relink('alternate-binding');
  assert.ok((await meetingCoordinationCommand(confirm(approval), config))?.text);
  assert.equal(writes.length, 0);
  assert.equal(flow.finished, 0);
});

test('a busy target and a definitive stale ETag never trigger an automatic Calendar retry', async () => {
  const flow = fixture();
  const { config, writes } = flow;
  flow.setConflict(new GoogleApiError(409, 'busy'));
  const busy = await meetingCoordinationCommand(message(move), config);
  assert.ok(busy?.text);
  assert.match(busy.text, /conflict|busy/iu);
  assert.equal(busy.buttons?.length ?? 0, 0);
  assert.equal(writes.length, 0);

  flow.setConflict();
  const old = await preview(config, move, ['18:30', '19:15']);
  flow.setDispatchError(new GoogleApiError(412, 'stale'));
  const stale = await meetingCoordinationCommand(confirm(old), config);
  assert.ok(stale?.text);
  assert.equal(stale.buttons?.length ?? 0, 0);
  assert.equal(writes.length, 1);
  assert.equal(flow.finished, 0);

  flow.setDispatchError();
  flow.setEtag('"hold-v2"');
  assert.ok((await meetingCoordinationCommand(confirm(old), config))?.text);
  assert.equal(writes.length, 1);
  const fresh = await preview(config, move, ['18:30', '19:15']);
  assert.notEqual(fresh, old);
  assert.equal(writes.length, 1);
  assert.ok((await meetingCoordinationCommand(confirm(fresh), config))?.text);
  assert.deepEqual(writes.map(({ etag }) => etag), ['"hold-v1"', '"hold-v2"']);
  assert.equal(flow.finished, 1);
});

test('invited cancellation stays pending on a lost response and status reconciles without resending', async () => {
  const flow = fixture();
  const { config, previews, writes, readbacks } = flow;
  const approval = await preview(config, cancel, ['2026-11-24', '17:00', '17:45']);
  assert.deepEqual(previews[0], { target: flow.targetFor(), change: { kind: 'cancel' } });
  assert.equal(writes.length, 0);
  flow.setDispatchError(new GoogleApiError(502, 'uncertain'));
  flow.setReadback(false);
  for (const event of [confirm(approval), confirm(approval), message(move), message(status)]) {
    const pending = await meetingCoordinationCommand(event, config);
    assert.ok(pending?.text);
    assert.match(pending.text, /awaiting verification/iu);
    assert.doesNotMatch(pending.text, /Cancelled on Google Calendar/iu);
    assert.equal(pending.buttons?.length ?? 0, 0);
    assert.equal(writes.length, 1);
    assert.equal(flow.finished, 0);
  }

  flow.setReadback(true);
  const reconciled = await meetingCoordinationCommand(message(status), config);
  assert.ok(reconciled?.text);
  assert.match(reconciled.text, /Cancelled on Google Calendar/iu);
  assert.ok(readbacks.length > 1 && readbacks.every((operation) => operation === writes[0]?.operationId));
  assert.equal(writes.length, 1);
  assert.equal(flow.finished, 1);
  const laterMove = await meetingCoordinationCommand(message(move), config);
  assert.ok(laterMove?.text);
  assert.equal(laterMove.buttons?.length ?? 0, 0);
  assert.equal(writes.length, 1);
});

test('an unanswered proposal can still be cancelled without inviting or changing Google Calendar', async () => {
  const config = options();
  let cancelled = 0;
  config.store.get = async () => proposal({ state: 'open', invitation: undefined, booking: undefined, selectedSlot: undefined });
  config.store.cancel = async (identity, proposalId) => {
    assert.deepEqual(identity, owner);
    assert.equal(proposalId, id);
    cancelled++;
    return proposal({ state: 'cancelled', invitation: undefined, booking: undefined, selectedSlot: undefined });
  };
  const reply = await meetingCoordinationCommand(message(cancel), config);
  assert.ok(reply?.text);
  assert.match(reply.text, /proposal cancelled/iu);
  assert.equal(cancelled, 1);
  assert.equal(reply.buttons?.length ?? 0, 0);
});
