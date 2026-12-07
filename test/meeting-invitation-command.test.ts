import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError, type GoogleEvent, type GoogleMeetingInvitationTarget } from '../src/google-api.js';
import { meetingCoordinationCommand } from '../src/meeting-coordination.js';

type Options = Parameters<typeof meetingCoordinationCommand>[1];
type Store = Options['store'];
type Calendar = NonNullable<Awaited<ReturnType<Options['google']>>>;
type Proposal = NonNullable<Awaited<ReturnType<Store['get']>>>;

const now = new Date('2026-11-22T08:00:00.000Z');
const owner = { accountId: 'fixture-bot', senderId: '101' };
const guest = { accountId: 'fixture-bot', senderId: '202' };
const stranger = { accountId: 'fixture-bot', senderId: '303' };
const meetingId = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const token = Buffer.alloc(24, 17).toString('base64url');
const slot = { start: '2026-11-23T04:00:00.000Z', end: '2026-11-23T04:30:00.000Z' };
const title = 'Expo rehearsal';
const timezone = 'Asia/Almaty';
const expiry = new Date('2026-11-23T03:00:00Z');
const holdId = 'disposable-hold';
const binding = 'fixture-google-binding';
const email = 'guest@example.invalid';
const invitationCommand = `/meet-invite ${meetingId}`;
const emailCommand = `/slot-email ${token} ${email}`;
const withdrawCommand = `/slot-withdraw ${token}`;
const picked = { title, timezone, slots: [slot], expiresAt: expiry, state: 'answered' as const, selectedSlot: 0 };

function message(text: string, identity = owner): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId: '700', receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function confirm(data: string, identity = owner): ChannelEvent {
  return { ...message('', identity), eventId: '701', input: { kind: 'decision', callbackId: 'invite-click', data } };
}

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return { id: meetingId, token, title, timezone, slots: [slot], state: 'booked', version: 4,
    selectedSlot: 0, calendarBinding: binding, expiresAt: expiry, booking: { id: holdId }, ...overrides };
}

function options(overrides: Partial<Options> = {}): Options {
  const store = {
    prepare: async () => assert.fail('Unexpected proposal write'),
    findByRequest: async () => assert.fail('Unexpected proposal replay lookup'),
    get: async () => assert.fail('Unexpected proposal lookup'),
    cancel: async () => assert.fail('Unexpected cancellation'),
    view: async () => assert.fail('Unexpected guest read'),
    guestStatus: async () => assert.fail('Unexpected retained guest read'),
    vote: async () => assert.fail('Unexpected guest vote'),
    beginBooking: async () => assert.fail('Unexpected booking claim'),
    finishBooking: async () => assert.fail('Unexpected booking confirmation'),
    resetBooking: async () => assert.fail('Unexpected booking reset'),
    setInvitationAddress: async () => assert.fail('Unexpected guest consent write'),
    prepareInvitation: async () => assert.fail('Unexpected invitation preview write'),
    claimInvitation: async () => assert.fail('Unexpected invitation claim'),
    finishInvitation: async () => assert.fail('Unexpected invitation confirmation'),
    resetInvitation: async () => assert.fail('Unexpected invitation reset'),
    prepareMeetingChange: async () => assert.fail('Unexpected meeting change preview'),
    claimMeetingChange: async () => assert.fail('Unexpected meeting change claim'),
    finishMeetingChange: async () => assert.fail('Unexpected meeting change confirmation'),
    resetMeetingChange: async () => assert.fail('Unexpected meeting change reset'),
  };
  return { store, checkLease: async () => {}, isActive: async () => true,
    settings: async () => ({ timezone, language: 'en' }),
    google: async () => assert.fail('Unexpected Calendar access'), now, ...overrides };
}

test('handles invitation commands and approval only in direct private Telegram', async () => {
  const config = options({
    isActive: async () => assert.fail('Unrelated input must skip organizer access checks'),
    settings: async () => assert.fail('Unrelated input must skip organizer settings'),
  });
  for (const event of [
    { ...message(emailCommand, guest), provenance: 'forwarded' as const },
    { ...message(withdrawCommand, guest), chatId: '-1001234' },
    { ...message(invitationCommand), provider: 'whatsapp' as const },
    { ...confirm(`mi:${meetingId}:5`), chatId: '-1001234' },
    message(`mi:${meetingId}:5`),
  ]) {
    assert.equal(await meetingCoordinationCommand(event, config), null);
  }
});

test('voting offers optional address sharing to the guest and invalid addresses cause no writes', async () => {
  const config = options({
    isActive: async () => assert.fail('Guest commands must skip organizer access checks'),
    settings: async () => assert.fail('Guest commands must skip organizer settings'),
  });
  config.store.vote = async (identity, offeredToken, selected) => {
    assert.deepEqual(identity, guest);
    assert.equal(offeredToken, token);
    return { ...picked, selectedSlot: selected };
  };
  const reply = await meetingCoordinationCommand(message(`/slot-vote ${token} 1`, guest), config);
  assert.ok(reply);
  assert.ok(reply.text.includes(`/slot-email ${token} name@example.com`));
  assert.match(reply.text, /organizer.*see your email.*Google Calendar/iu);
  const declined = await meetingCoordinationCommand(message(`/slot-vote ${token} no`, guest), config);
  assert.ok(declined?.text);
  assert.doesNotMatch(declined.text, /\/slot-email/u);

  for (const text of [
    `/slot-email ${token} not-an-email`, `/slot-email ${token} ${email},other@example.invalid`,
    `/slot-email ${token} ${email} other@example.invalid`, `/slot-email ${token} name@example.com`, `/slot-withdraw ${token} extra`,
  ]) {
    const invalid = await meetingCoordinationCommand(message(text, guest), config);
    assert.ok(invalid?.text);
    assert.equal(invalid.buttons?.length ?? 0, 0);
  }
});

function invitationFixture(initial: Partial<Proposal> = {}, nowOverride?: Date) {
  let current = proposal(initial);
  let withdrew = false;
  let attemptCount = 0;
  let etag = '"version-one"';
  let connection = binding;
  let dispatchError: GoogleApiError | undefined;
  let readback: 'missing' | 'mismatch' | 'matching' = 'matching';
  const writes: Array<{ target: GoogleMeetingInvitationTarget; etag: string; attemptId: string }> = [];
  let finished = 0;
  let prepareCount = 0;
  const target = (address = email): GoogleMeetingInvitationTarget => ({
    holdId, holdOperationId: `meeting-hold:${meetingId}`, title, ...slot, timeZone: timezone, email: address,
  });

  const google = {
    prepare: async (input: GoogleMeetingInvitationTarget) => {
      assert.deepEqual(input, target(current.invitation?.email));
      prepareCount++;
      return etag;
    },
    dispatch: async (input: GoogleMeetingInvitationTarget, expectedEtag: string, attemptId: string) => {
      assert.deepEqual(input, target(current.invitation?.email));
      assert.equal(expectedEtag, current.invitation?.attempt?.etag);
      assert.equal(attemptId, current.invitation?.attempt?.id);
      writes.push({ target: input, etag: expectedEtag, attemptId });
      if (dispatchError) throw dispatchError;
    },
    verify: async (input: GoogleMeetingInvitationTarget, expectedEtag: string, attemptId: string): Promise<GoogleEvent | null> => {
      assert.deepEqual(input, target(current.invitation?.email));
      assert.equal(expectedEtag, current.invitation?.attempt?.etag);
      assert.equal(attemptId, current.invitation?.attempt?.id);
      if (readback === 'missing' || !writes.some((write) => write.attemptId === attemptId)) return null;
      return { id: holdId, title: readback === 'matching' ? title : 'A different meeting', ...slot,
        timeZone: timezone, visibility: 'private', status: 'confirmed' };
    },
  };
  const config = options({
    google: async (): Promise<Calendar> => ({
      binding: connection, meetingInvitations: google,
      createEvent: async () => assert.fail('Inviting to the existing hold must never create a new event'),
      findEventByOperation: async () => assert.fail('Invitation reconciliation must check the invitation attempt'),
    }),
    ...(nowOverride ? { now: nowOverride } : {}),
  });
  function belongsToOwner(identity: typeof owner, id: string) {
    return identity.accountId === owner.accountId && identity.senderId === owner.senderId && id === meetingId;
  }
  const snapshot = () => structuredClone(current);
  config.store.get = async (identity, id) => belongsToOwner(identity, id) ? snapshot() : null;
  config.store.setInvitationAddress = async (identity, offeredToken, address, receivedAt) => {
    assert.equal(receivedAt, now.toISOString());
    if (identity.accountId !== guest.accountId || identity.senderId !== guest.senderId || offeredToken !== token) return 'unavailable';
    if (current.invitation?.attempt && current.invitation.attempt.stage !== 'preview') return 'locked';
    if (address === null) {
      withdrew = true;
      current = { ...current, version: current.version + 1, invitation: undefined };
      return 'withdrawn';
    }
    if (withdrew) return 'unavailable';
    current = { ...current, version: current.version + 1, invitation: { email: address } };
    return 'saved';
  };
  config.store.prepareInvitation = async (identity, id, expectedVersion, preparedEtag) => {
    if (!belongsToOwner(identity, id) || !current.invitation || current.version !== expectedVersion) return null;
    assert.equal(current.state, 'booked');
    assert.equal(preparedEtag, etag);
    assert.ok(!current.invitation.attempt || current.invitation.attempt.stage === 'preview');
    const attempt = { id: `disposable-attempt-${++attemptCount}`, etag: preparedEtag,
      approvalVersion: current.version + 1, stage: 'preview' as const };
    current = { ...current, version: attempt.approvalVersion, invitation: { email: current.invitation.email, attempt } };
    return snapshot();
  };
  config.store.claimInvitation = async (identity, id, approvalVersion) => {
    const attempt = current.invitation?.attempt;
    if (!belongsToOwner(identity, id) || !attempt || attempt.approvalVersion !== approvalVersion) return null;
    const claimed = attempt.stage === 'preview';
    if (claimed) attempt.stage = 'dispatching';
    return { proposal: snapshot(), claimed };
  };
  config.store.finishInvitation = async (identity, id, approvalVersion) => {
    assert.ok(belongsToOwner(identity, id));
    const attempt = current.invitation?.attempt;
    assert.ok(attempt);
    assert.equal(attempt.approvalVersion, approvalVersion);
    if (attempt.stage !== 'verified') finished++;
    attempt.stage = 'verified';
    return snapshot();
  };
  config.store.resetInvitation = async (identity, id, approvalVersion) => {
    assert.ok(belongsToOwner(identity, id));
    const invitation = current.invitation;
    assert.ok(invitation);
    assert.equal(invitation.attempt?.approvalVersion, approvalVersion);
    current = { ...current, version: current.version + 1, invitation: { email: invitation.email } };
  };
  return {
    config, writes, target,
    get finished() { return finished; }, get prepares() { return prepareCount; },
    laterEtag(value: string) { etag = value; }, relink() { connection = 'new-google-binding'; },
    failDispatch(error?: GoogleApiError) { dispatchError = error; }, providerReadback(value: typeof readback) { readback = value; },
  };
}

async function preview(config: Options, recipient = email) {
  const reply = await meetingCoordinationCommand(message(invitationCommand), config);
  assert.ok(reply);
  for (const visible of [recipient, title, '2026-11-23', '09:00', '09:30', timezone]) assert.ok(reply.text.includes(visible), reply.text);
  assert.match(reply.text, /Google Calendar.*notify/iu);
  const button = reply.buttons?.find(({ data }) => data.startsWith(`mi:${meetingId}:`));
  assert.ok(button);
  assert.ok(Buffer.byteLength(button.data, 'utf8') <= 64);
  return button.data;
}

test('bound guest consent permits an exact owner preview and only the approved callback dispatches', async () => {
  const fixture = invitationFixture();
  const { config, writes } = fixture;
  for (const identity of [owner, stranger, { ...guest, accountId: 'other-bot' }]) {
    const rejected = await meetingCoordinationCommand(message(emailCommand, identity), config);
    assert.ok(rejected?.text);
    assert.ok(!rejected.text.includes(email));
  }
  const noAddress = await meetingCoordinationCommand(message(invitationCommand), config);
  assert.ok(noAddress?.text);
  assert.equal(noAddress.buttons?.length ?? 0, 0);
  assert.equal(fixture.prepares, 0);
  assert.equal(writes.length, 0);

  const accepted = await meetingCoordinationCommand(message(emailCommand, guest), config);
  assert.ok(accepted?.text);
  assert.match(accepted.text, /organizer|withdraw/iu);
  assert.equal(fixture.prepares, 0);
  const button = await preview(config);
  assert.equal(fixture.prepares, 1);
  assert.equal(writes.length, 0);

  const crossOwner = await meetingCoordinationCommand(confirm(button, stranger), config);
  assert.ok(crossOwner?.text);
  assert.ok(!crossOwner.text.includes(email));
  assert.equal(writes.length, 0);

  const [first, replay] = await Promise.all([
    meetingCoordinationCommand(confirm(button), config),
    meetingCoordinationCommand(confirm(button), config),
  ]);
  assert.ok(first?.text && replay?.text);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.target, fixture.target());
  assert.equal(writes[0]?.etag, '"version-one"');
  assert.equal(fixture.finished, 1);
  const recorded = await meetingCoordinationCommand(message(invitationCommand), config);
  assert.ok(recorded?.text);
  assert.match(recorded.text, /Google Calendar.*recorded/iu);
  assert.doesNotMatch(recorded.text, /delivered|received by/iu);
  assert.ok(recorded.text.includes(email));
  assert.equal(recorded.buttons?.length ?? 0, 0);
  assert.equal(writes.length, 1);
});

test('withdrawal or a replaced address invalidates the displayed confirmation', async () => {
  const fixture = invitationFixture({ invitation: { email } });
  const { config, writes } = fixture;
  const first = await preview(config);
  const changed = 'new-address@example.invalid';
  assert.ok((await meetingCoordinationCommand(message(`/slot-email ${token} ${changed}`, guest), config))?.text);
  assert.ok((await meetingCoordinationCommand(confirm(first), config))?.text);
  assert.deepEqual(writes, []);
  const second = await preview(config, changed);
  assert.notEqual(first, second);
  const withdrawn = await meetingCoordinationCommand(message(withdrawCommand, guest), config);
  assert.ok(withdrawn?.text);
  assert.match(withdrawn.text, /withdrawn/iu);
  assert.ok((await meetingCoordinationCommand(confirm(second), config))?.text);
  const missing = await meetingCoordinationCommand(message(invitationCommand), config);
  assert.ok(missing?.text);
  assert.equal(missing.buttons?.length ?? 0, 0);
  assert.ok(!missing.text.includes(changed));
  assert.deepEqual(writes, []);
});

test('organizer approval stops on lost access, a relinked Calendar or an outdated hold', async () => {
  const fixture = invitationFixture({ invitation: { email } });
  const { config, writes } = fixture;
  const approval = await preview(config);
  assert.ok((await meetingCoordinationCommand(confirm(approval), { ...config, isActive: async () => false }))?.text);
  fixture.relink();
  assert.ok((await meetingCoordinationCommand(confirm(approval), config))?.text);
  assert.deepEqual(writes, []);

  const passed = invitationFixture({ invitation: { email } }, new Date('2026-11-23T04:01:00Z'));
  const expired = await meetingCoordinationCommand(message(invitationCommand), passed.config);
  assert.ok(expired?.text);
  assert.equal(expired.buttons?.length ?? 0, 0);
  assert.equal(passed.prepares, 0);
  assert.deepEqual(passed.writes, []);
});

test('a definitive stale ETag requires a fresh preview and a new owner approval', async () => {
  const fixture = invitationFixture({ invitation: { email } });
  const { config, writes } = fixture;
  const old = await preview(config);
  fixture.failDispatch(new GoogleApiError(412, 'stale'));
  const stale = await meetingCoordinationCommand(confirm(old), config);
  assert.ok(stale?.text);
  assert.match(stale.text, /review.*again/iu);
  assert.equal(writes.length, 1);
  assert.equal(fixture.finished, 0);
  fixture.failDispatch();
  fixture.laterEtag('"version-two"');
  assert.ok((await meetingCoordinationCommand(confirm(old), config))?.text);
  assert.equal(writes.length, 1);
  const fresh = await preview(config);
  assert.notEqual(old, fresh);
  assert.equal(writes.length, 1);
  assert.ok((await meetingCoordinationCommand(confirm(fresh), config))?.text);
  assert.deepEqual(writes.map(({ etag }) => etag), ['"version-one"', '"version-two"']);
  assert.notEqual(writes[0]?.attemptId, writes[1]?.attemptId);
  assert.equal(fixture.finished, 1);
});

test('a lost dispatch response is reconciled by provider readback without another invitation', async () => {
  const fixture = invitationFixture({ invitation: { email } });
  const { config, writes } = fixture;
  const approval = await preview(config);
  const status = `/meet-status ${meetingId}`;
  fixture.failDispatch(new GoogleApiError(502, 'uncertain'));
  for (const [event, readback] of [
    [confirm(approval), 'missing'], [confirm(approval), 'missing'], [message(status), 'mismatch'],
  ] as const) {
    fixture.providerReadback(readback);
    const uncertain = await meetingCoordinationCommand(event, config);
    assert.ok(uncertain?.text);
    assert.match(uncertain.text, /verification/iu);
    assert.equal(uncertain.buttons?.length ?? 0, 0);
    assert.equal(writes.length, 1);
    assert.equal(fixture.finished, 0);
  }
  fixture.providerReadback('matching');
  const reconciled = await meetingCoordinationCommand(message(status), config);
  assert.ok(reconciled?.text);
  assert.match(reconciled.text, /Google Calendar.*recorded/iu);
  assert.equal(writes.length, 1);
  assert.equal(fixture.prepares, 2);
  assert.equal(fixture.finished, 1);
  config.google = async () => assert.fail('A verified invitation uses its stored receipt');
  const persisted = await meetingCoordinationCommand(message(status), config);
  assert.match(persisted?.text ?? '', /Google Calendar.*recorded/iu);
  assert.match(persisted?.text ?? '', /\/meet-move/u);
});
