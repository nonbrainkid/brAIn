import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { groupMeetingCommand } from '../src/group-meeting-command.js';
import type { GroupMeeting, GroupMeetingGuestView } from '../src/group-meeting-store.js';

type Options = Parameters<typeof groupMeetingCommand>[1];
const now = new Date('2026-11-22T08:00:00.000Z');
const meetingId = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const organizer = { accountId: 'fixture-bot', senderId: '101' };
const guest = { accountId: 'fixture-bot', senderId: '202' };
const title = 'Team синк';
const timeZone = 'Asia/Almaty';
const tokens = [13, 14, 15].map((byte) => Buffer.alloc(24, byte).toString('base64url'));
const command = `/meet-group 3 2026-11-23 09:00-11:00 30 ${title}`;
const slots = [
  { start: '2026-11-23T04:30:00.000Z', end: '2026-11-23T05:00:00.000Z' },
  { start: '2026-11-23T05:00:00.000Z', end: '2026-11-23T05:30:00.000Z' },
  { start: '2026-11-23T05:30:00.000Z', end: '2026-11-23T06:00:00.000Z' },
];

function message(text: string, senderId = organizer.senderId): ChannelEvent {
  return { provider: 'telegram', accountId: organizer.accountId, eventId: '1', receivedAt: now.toISOString(),
    chatId: senderId, senderId, provenance: 'direct', input: { kind: 'text', text } };
}

function callback(data: string, senderId = guest.senderId): ChannelEvent {
  return { ...message('', senderId), eventId: '2', input: { kind: 'decision', callbackId: 'fixture-callback', data } };
}

function proposal(overrides: Partial<GroupMeeting> = {}): GroupMeeting {
  return { id: meetingId, tokens, title, timezone: timeZone, calendarBinding: 'fixture-binding', slots, size: 3,
    replied: 0, availableBySlot: [0, 0, 0], state: 'open', version: 1, expiresAt: new Date(slots[0]!.start), ...overrides };
}

function fixture(store: Partial<Options['store']> = {}, overrides: Partial<Omit<Options, 'store'>> = {}): Options {
  return {
    store: {
      prepare: async () => assert.fail('Unexpected poll write'),
      findByRequest: async () => null,
      get: async () => assert.fail('Unexpected owner read'),
      close: async () => assert.fail('Unexpected poll closing'),
      view: async () => assert.fail('Unexpected guest read'),
      vote: async () => assert.fail('Unexpected guest vote'),
      ...store,
    },
    checkLease: async () => {},
    isActive: async () => true,
    settings: async () => ({ timezone: timeZone, language: 'en' }),
    google: async () => assert.fail('Unexpected Calendar access'),
    reserve: async () => assert.fail('Unexpected Calendar reservation'),
    now,
    ...overrides,
  };
}

test('group meeting commands are limited to authored private Telegram events', async () => {
  const settings = fixture({}, {
    isActive: async () => assert.fail('Unrelated input must skip owner access checks'),
    checkLease: async () => assert.fail('Unrelated input must skip leases'),
  });
  for (const event of [
    { ...message(command), provider: 'whatsapp' as const },
    { ...message(command), provenance: 'forwarded' as const },
    { ...message(command), chatId: '-1001234' },
    { ...message(command, 'garbled') },
    { ...callback(`mgv:${tokens[0]}:1,2`), provenance: 'forwarded' as const },
    { ...callback(`mgb:${meetingId}:1:4`, organizer.senderId), chatId: '-1001234' },
    message('/start'), message('/meet-group-other'), message('/meet'), message('/slot-view'),
  ]) assert.equal(await groupMeetingCommand(event, settings), null);
});

test('creates an owner-scoped poll from free slots and replays the original links', async () => {
  let writes = 0;
  let availabilityReads = 0;
  let saved: GroupMeeting | null = null;
  const settings = fixture({
    findByRequest: async (identity, eventId) => {
      assert.deepEqual(identity, organizer);
      assert.equal(eventId, '1');
      return saved;
    },
    prepare: async (identity, eventId, input, receivedAt) => {
      writes += 1;
      assert.deepEqual(identity, organizer);
      assert.equal(eventId, '1');
      assert.equal(receivedAt, now.toISOString());
      assert.deepEqual(input, { title, timezone: timeZone, size: 3, calendarBinding: 'fixture-binding',
        slots, expiresAt: new Date(slots[0]!.start) });
      saved = proposal();
      return saved;
    },
  }, { botUsername: 'fixture_brain_bot', google: async () => ({
    binding: 'fixture-binding', readPrimaryBusy: async (start, end) => {
      availabilityReads += 1;
      assert.deepEqual([start, end], ['2026-11-23T04:00:00.000Z', '2026-11-23T06:00:00.000Z']);
      return [{ start, end: slots[0]!.start }];
    },
  }) });
  const response = await groupMeetingCommand(message(command), settings);
  assert.ok(response);
  assert.match(response.text, /Guest responses · 0\/3/u);
  assert.ok(response.text.includes(`${tap('meet_group_status', meetingId)}`));
  for (const token of tokens) assert.ok(response.text.includes(`https://t.me/fixture_brain_bot?start=group_${token}`));
  assert.equal(response.buttons, undefined);
  assert.deepEqual(await groupMeetingCommand(message(command), { ...settings, now: new Date('2026-12-01') }), response);
  assert.equal(writes, 1);
  assert.equal(availabilityReads, 1);
  const manual = await groupMeetingCommand(message(command), { ...settings, botUsername: undefined });
  for (const token of tokens) assert.ok(manual?.text.includes(`/meet_group_view ${token}`));
});

test('guest view and voting bypass membership and show only that guest’s selected times', async () => {
  const token = tokens[0]!;
  let choice: number[] | undefined;
  let guestReads = 0;
  let guestWrites = 0;
  const view: GroupMeetingGuestView = { title, timezone: timeZone, slots, state: 'open' };
  const settings = fixture({
    view: async (identity, usedToken) => {
      guestReads += 1;
      assert.deepEqual(identity, guest);
      assert.equal(usedToken, token);
      return { ...view, choices: choice };
    },
    vote: async (identity, usedToken, choices, receivedAt) => {
      guestWrites += 1;
      assert.deepEqual(identity, guest);
      assert.equal(usedToken, token);
      assert.equal(receivedAt, now.toISOString());
      choice = choices;
      return { ...view, choices };
    },
  }, { isActive: async () => assert.fail('Guests do not need organizer membership'), guestLanguage: async () => 'ru' });
  const initial = await groupMeetingCommand(message(`/start group_${token}`, guest.senderId), settings);
  assert.match(initial?.text ?? '', /Выбери все подходящие варианты/u);
  assert.deepEqual(initial?.buttons?.map(({ data }) => data), ['1', '2', '3', '1,2', '1,3', '2,3', '1,2,3', 'no']
    .map((value) => `mgv:${token}:${value}`));
  assert.ok(initial?.buttons?.every(({ data }) => Buffer.byteLength(data) <= 64));
  assert.ok(!initial?.text.includes(meetingId) && !initial?.text.includes(tokens[1]!));

  const answered = await groupMeetingCommand(callback(`mgv:${token}:1,3`), settings);
  assert.match(answered?.text ?? '', /Твой ответ · 1, 3/u);
  assert.deepEqual(choice, [0, 2]);
  const revised = await groupMeetingCommand(message(`/meet-group-vote ${token} no`, guest.senderId), settings);
  assert.match(revised?.text ?? '', /Твой ответ · Ни один вариант/u);
  assert.deepEqual(choice, []);
  for (const invalid of ['3,1', '1,1', '1,2,4', '2 extra', '']) {
    assert.match((await groupMeetingCommand(message(`/meet-group-vote ${token} ${invalid}`, guest.senderId), settings))?.text ?? '', /Ссылка недоступна/u);
  }
  assert.equal(guestReads, 1);
  assert.equal(guestWrites, 2);
});

test('owner booking requires unanimous approval at the current vote version', async () => {
  let current = proposal({ replied: 2, availableBySlot: [1, 2, 0], version: 3 });
  let writes = 0;
  const settings = fixture({ get: async (identity, id) => {
    assert.equal(id, meetingId);
    return identity.senderId === organizer.senderId ? current : null;
  } }, { reserve: async (identity, certain, approval, receivedAt) => {
    writes += 1;
    assert.deepEqual(identity, organizer);
    assert.equal(certain, current);
    assert.deepEqual(approval, { slot: 1, version: 5 });
    assert.equal(receivedAt, now.toISOString());
    return { kind: 'busy' };
  } });
  const status = message(`/meet-group-status ${meetingId}`);
  const partial = await groupMeetingCommand(status, settings);
  assert.match(partial?.text ?? '', /2\/3/u);
  assert.equal(partial?.buttons, undefined);
  const premature = await groupMeetingCommand(callback(`mgb:${meetingId}:2:3`, organizer.senderId), settings);
  assert.match(premature?.text ?? '', /poll or its responses changed/u);

  current = proposal({ replied: 3, availableBySlot: [2, 2, 1], version: 4 });
  assert.match((await groupMeetingCommand(status, settings))?.text ?? '', /no common time/u);
  current = proposal({ replied: 3, availableBySlot: [2, 3, 1], version: 5 });
  const agreed = await groupMeetingCommand(status, settings);
  assert.deepEqual(agreed?.buttons, [{ text: 'Reserve option 2', data: `mgb:${meetingId}:2:5` }]);
  assert.match((await groupMeetingCommand(callback(`mgb:${meetingId}:2:4`, organizer.senderId), settings))?.text ?? '', /changed/u);
  assert.match((await groupMeetingCommand(message(`/meet-group-book ${meetingId} 1 5`), settings))?.text ?? '', /changed/u);
  assert.match((await groupMeetingCommand(callback(`mgb:${meetingId}:2:5`, guest.senderId), settings))?.text ?? '', /unavailable/u);
  assert.equal(writes, 0);
  const busy = await groupMeetingCommand(callback(`mgb:${meetingId}:2:5`, organizer.senderId), settings);
  assert.match(busy?.text ?? '', /now busy/u);
  assert.equal(writes, 1);
});

test('only owner status reconciles a pending booking and neither booked nor pending guest views reveal Calendar details', async () => {
  const visible = { title, timezone: timeZone, slots, selectedSlot: 1 };
  let guestState: 'booking' | 'booked' = 'booking';
  const booking = { id: 'private-event-id', url: 'https://calendar.google.com/calendar/event?eid=private' };
  const pending = proposal({ replied: 3, availableBySlot: [2, 3, 1], version: 5, state: 'booking', selectedSlot: 1 });
  let reconciles = 0;
  const settings = fixture({
    get: async () => pending,
    view: async () => ({ ...visible, state: guestState }),
    close: async () => null,
  }, { guestLanguage: async () => 'kk', reserve: async (identity, _proposal, approval) => {
    reconciles += 1;
    assert.deepEqual(identity, organizer);
    assert.equal(approval, undefined);
    guestState = 'booked';
    return { kind: 'booked', proposal: { ...pending, state: 'booked', booking } };
  } });
  const guestLink = message(`/meet-group-view ${tokens[0]}`, guest.senderId);
  assert.match((await groupMeetingCommand(guestLink, settings))?.text ?? '', /әлі тексеріліп жатыр/u);
  assert.match((await groupMeetingCommand(message(`/meet-group-close ${meetingId}`), settings))?.text ?? '', /Only an open poll/u);
  assert.match((await groupMeetingCommand(callback(`mgb:${meetingId}:2:4`, organizer.senderId), settings))?.text ?? '', /awaiting verification/u);
  assert.equal(reconciles, 0);
  const verified = await groupMeetingCommand(message(`/meet-group-status ${meetingId}`), settings);
  assert.ok(!verified?.text.includes(booking.url));
  assert.equal(verified?.links?.length, 1);
  assert.equal(verified?.links?.[0]?.url, booking.url);
  assert.equal(verified?.text.slice(verified.links[0]!.offset, verified.links[0]!.offset + verified.links[0]!.length), title);
  const receipt = await groupMeetingCommand(guestLink, settings);
  assert.match(receipt?.text ?? '', /Ұйымдастырушы осы уақытты брондады.*10:00/su);
  for (const secret of [booking.id, booking.url, meetingId, ...tokens]) assert.ok(!receipt?.text.includes(secret));
  assert.equal(receipt?.buttons, undefined);
  assert.equal(reconciles, 1);
});

test('a deactivated organizer cannot read polls, use Calendar, or finish creating after access changes', async () => {
  const disabled = fixture({}, {
    isActive: async () => false,
    settings: async () => assert.fail('Inactive owner attempted a settings read'),
  });
  assert.match((await groupMeetingCommand(message(command), disabled))?.text ?? '', /access is inactive/iu);
  assert.match((await groupMeetingCommand(message(`/meet-group-status ${meetingId}`), disabled))?.text ?? '', /access is inactive/iu);
  let active = true;
  const revoked = fixture({}, {
    isActive: async () => active,
    google: async () => ({ binding: 'fixture-binding', readPrimaryBusy: async () => { active = false; return []; } }),
  });
  assert.match((await groupMeetingCommand(message(command), revoked))?.text ?? '', /access is inactive/iu);
});
