import { shortId } from '../src/commands.js';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ChannelEvent } from '../src/channels.js';
import { GoogleApiError } from '../src/google-api.js';
import { MeetingCoordinationStore } from '../src/meeting-coordination-store.js';
import { meetingCoordinationCommand } from '../src/meeting-coordination.js';
import { schedulingPreferences } from '../src/user-memory-rules.js';

type Options = Parameters<typeof meetingCoordinationCommand>[1];
type Store = Options['store'];
type Calendar = NonNullable<Awaited<ReturnType<Options['google']>>>;
type Proposal = NonNullable<Awaited<ReturnType<Store['get']>>>;

const now = new Date('2026-11-22T08:00:00.000Z');
const meetingId = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const token = Buffer.alloc(24, 13).toString('base64url');
const proposalCommand = '/meet 2026-11-23 09:00-11:00 30 Team синк';
const slots = [
  { start: '2026-11-23T04:00:00.000Z', end: '2026-11-23T04:30:00.000Z' },
  { start: '2026-11-23T04:45:00.000Z', end: '2026-11-23T05:15:00.000Z' },
  { start: '2026-11-23T05:30:00.000Z', end: '2026-11-23T06:00:00.000Z' },
];

function message(text: string, senderId = '101', eventId = '1'): ChannelEvent {
  return { provider: 'telegram', accountId: 'fixture-bot', eventId, receivedAt: now.toISOString(),
    chatId: senderId, senderId, provenance: 'direct', input: { kind: 'text', text } };
}

function button(data: string, senderId = '202'): ChannelEvent {
  return { ...message('', senderId, '2'), input: { kind: 'decision', callbackId: 'fixture-callback', data } };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    store: {
      prepare: async () => assert.fail('Unexpected proposal write'),
      findByRequest: async () => null,
      get: async () => assert.fail('Unexpected owner read'),
      cancel: async () => assert.fail('Unexpected cancellation'),
      view: async () => assert.fail('Unexpected guest read'),
      guestStatus: async () => assert.fail('Unexpected retained guest read'),
      vote: async () => assert.fail('Unexpected guest vote'),
      beginBooking: async () => assert.fail('Unexpected booking claim'),
      finishBooking: async () => assert.fail('Unexpected booking confirmation'),
      resetBooking: async () => assert.fail('Unexpected booking reset'),
      setInvitationAddress: async () => assert.fail('Unexpected invitation consent'),
      prepareInvitation: async () => assert.fail('Unexpected invitation preview'),
      claimInvitation: async () => assert.fail('Unexpected invitation claim'),
      finishInvitation: async () => assert.fail('Unexpected invitation confirmation'),
      resetInvitation: async () => assert.fail('Unexpected invitation reset'),
      prepareMeetingChange: async () => assert.fail('Unexpected meeting change preview'),
      claimMeetingChange: async () => assert.fail('Unexpected meeting change claim'),
      finishMeetingChange: async () => assert.fail('Unexpected meeting change confirmation'),
      resetMeetingChange: async () => assert.fail('Unexpected meeting change reset'),
    },
    checkLease: async () => {},
    isActive: async () => true,
    settings: async () => ({ timezone: 'Asia/Almaty', language: 'en' }),
    google: async () => assert.fail('Unexpected Calendar access'),
    now,
    ...overrides,
  };
}

function calendar(overrides: Partial<Calendar> = {}): Calendar {
  return {
    binding: 'fixture-calendar-binding',
    readPrimaryBusy: async () => assert.fail('Unexpected availability read'),
    createEvent: async () => assert.fail('Unexpected event creation'),
    findEventByOperation: async () => assert.fail('Unexpected booking reconciliation'),
    ...overrides,
  };
}

function proposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: meetingId, token, state: 'open', title: 'Team синк', timezone: 'Asia/Almaty',
    calendarBinding: 'fixture-calendar-binding', slots, version: 1, expiresAt: new Date('2026-11-23T03:00:00Z'),
    ...overrides,
  };
}

test('handles meeting coordination only in direct private Telegram', async () => {
  const settings = options({
    isActive: async () => assert.fail('Unrelated input must skip owner access checks'),
    settings: async () => assert.fail('Unrelated input must skip owner settings'),
  });
  const natural = 'find free slots tomorrow from 14:00 to 18:00 for 30 minutes';
  for (const event of [
    { ...message(proposalCommand), provider: 'whatsapp' as const },
    { ...message(proposalCommand), provenance: 'forwarded' as const },
    { ...message(proposalCommand), chatId: '-1001234' },
    { ...message(natural), provider: 'whatsapp' as const },
    { ...message(natural), provenance: 'forwarded' as const },
    { ...message(natural), chatId: '-1001234' },
    { ...message(`/slot-vote ${token} 1`, '202'), provenance: 'forwarded' as const },
    { ...button(`mv:${token}:1`), chatId: '-1001234' },
    { ...message(''), input: { kind: 'voice' as const, fileId: 'fixture-audio', durationSeconds: 4 } },
    message('/start'), message('/tasks'), message('Move the meeting to 16:00'), message('/free-not-a-command 09:00'),
  ]) {
    assert.equal(await meetingCoordinationCommand(event, settings), null);
  }
});

test('checks organizer access before using Calendar or storing a proposal', async () => {
  const denied = options({ isActive: async () => false });
  for (const text of [proposalCommand, `/meet-status ${meetingId}`, `/meet-cancel ${meetingId}`, `/meet-book ${meetingId}`,
    '/free 2026-11-23 14:00-18:00 30', 'find free slots tomorrow from 14:00 to 18:00 for 30 minutes']) {
    assert.ok((await meetingCoordinationCommand(message(text), denied))?.text);
  }
  assert.ok((await meetingCoordinationCommand(button(`mb:${meetingId}`), denied))?.text);
});

test('a guest can reopen the original link for the last verified slot without provider access', async () => {
  const config = options({
    isActive: async () => assert.fail('A participant needs no pilot membership'),
    guestLanguage: async () => 'kk',
  });
  config.store.view = async () => null;
  config.store.vote = async () => null;
  let reads = 0;
  config.store.guestStatus = async ({ accountId, senderId }, offeredToken) => {
    assert.equal(accountId, 'fixture-bot');
    assert.equal(offeredToken, token);
    reads++;
    return senderId === '202' ? { title: 'Expo sync', timezone: 'Asia/Almaty', state: 'change-pending', slot: slots[0] } : null;
  };
  const reply = await meetingCoordinationCommand({ ...message(`/start slot_${token}`, '202'), languageHint: 'ru' }, config);
  assert.deepEqual(reply, { text: 'Expo sync\nGoogle Calendar өзгерісі тексеріліп жатыр.\nСоңғы расталған уақыт · 2026-11-23 09:00–09:30 Asia/Almaty' });
  const unrelated = await meetingCoordinationCommand(message(`/slot-view ${token}`, '303'), config);
  assert.doesNotMatch(unrelated?.text ?? '', /Expo sync|09:00/u);
  const vote = await meetingCoordinationCommand(message(`/slot-vote ${token} 1`, '202'), config);
  assert.doesNotMatch(vote?.text ?? '', /Expo sync|09:00/u);
  assert.equal(reads, 2);
});

test('rejects invalid durations, windows and local times before reading Calendar', async () => {
  for (const text of [
    '/meet 2026-11-23 09:00-11:00 20 Unsupported duration',
    '/meet 2026-11-23 09:00-11:00 135 Above duration limit',
    '/meet 2026-11-23 11:00-09:00 30 End before start',
    '/meet 2026-11-23 00:00-13:00 30 Above window limit',
    '/meet 2026-11-23 09:00-11:00 30',
    '/meet 2026-11-31 09:00-11:00 30 Invalid date',
    '/meet 2026-11-21 09:00-11:00 30 In the past',
    '/meet 2026-12-15 09:00-11:00 30 Outside the proposal horizon',
    '/free 2026-11-23 09:00-11:00 30 Extra title',
    '/free 2026-11-23 09:00-11:00 20',
    '/free 2026-11-23 11:00-09:00 30',
    '/free 2026-11-23 00:00-13:00 30',
  ]) {
    assert.ok((await meetingCoordinationCommand(message(text), options()))?.text, text);
  }

  const spring = options({ now: new Date('2027-03-13T15:00:00Z'), settings: async () => ({ timezone: 'America/New_York' }) });
  const springEvent = { ...message('/meet 2027-03-14 02:30-04:00 30 Ambiguous local time'), receivedAt: spring.now!.toISOString() };
  assert.ok((await meetingCoordinationCommand(springEvent, spring))?.text);
  const springFree = { ...message('/free 2027-03-14 02:30-04:00 30'), receivedAt: spring.now!.toISOString() };
  assert.match((await meetingCoordinationCommand(springFree, spring))?.text ?? '', /\/free/u);
});

test('free slot requests resolve their authored window and never read or write proposals', async () => {
  let reads = 0;
  const config = options({
    now: new Date('2026-11-23T08:00:00.000Z'),
    settings: async () => ({ timezone: 'Asia/Almaty' }),
    google: async () => calendar({ readPrimaryBusy: async (start, end) => {
      assert.equal(start, '2026-11-23T09:00:00.000Z');
      assert.equal(end, '2026-11-23T13:00:00.000Z');
      reads++;
      return [
        { start: '2026-11-23T09:30:00.000Z', end: '2026-11-23T10:00:00.000Z', summary: 'Private Calendar title' },
        { start: '2026-11-23T10:30:00.000Z', end: '2026-11-23T11:30:00.000Z' },
      ];
    } }),
  });
  config.store.findByRequest = async () => assert.fail('Free slot search has no proposal replay lookup');
  for (const [text, caption] of [
    ['/free@brain_fixture_bot 2026-11-23 14:00-18:00 30', /Checked window/u],
    ['find free slots tomorrow from 14:00 to 18:00 for 30 minutes', /Checked window/u],
    ['Ертең 14:00-ден 18:00-ге дейін 30 минутқа бос уақыт тап', /Тексерілген аралық/u],
  ] as const) {
    const reply = await meetingCoordinationCommand(message(text), config);
    assert.ok(reply, text);
    assert.match(reply.text, caption);
    assert.match(reply.text, /2026-11-23 14:00–18:00 Asia\/Almaty/u);
    assert.match(reply.text, /1\. 2026-11-23 14:00–14:30 Asia\/Almaty/u);
    assert.match(reply.text, /2\. 2026-11-23 15:00–15:30 Asia\/Almaty/u);
    assert.match(reply.text, /3\. 2026-11-23 16:30–17:00 Asia\/Almaty/u);
    assert.doesNotMatch(reply.text, /4\. |slot_|Private Calendar title|t\.me/u);
    assert.equal(reply.buttons, undefined);
  }
  assert.equal(reads, 3);
});

test('free slot responses distinguish a fully busy window from an unchecked calendar', async () => {
  const request = message('/free 2026-11-23 14:00-18:00 30');
  const config = options({ google: async () => calendar({ readPrimaryBusy: async (start, end) => [{ start, end }] }) });
  config.store.findByRequest = async () => assert.fail('Free slot search has no proposal replay lookup');
  const busy = await meetingCoordinationCommand(request, config);
  assert.match(busy?.text ?? '', /2026-11-23 14:00–18:00 Asia\/Almaty\nThere are no available slots/u);
  config.google = async () => calendar({ readPrimaryBusy: async () => { throw new GoogleApiError(502, 'uncertain'); } });
  const failed = await meetingCoordinationCommand(request, config);
  assert.match(failed?.text ?? '', /availability could not be verified/u);
  assert.doesNotMatch(failed?.text ?? '', /no available slots/u);
  let activeChecks = 0;
  config.google = async () => calendar({ readPrimaryBusy: async () => [] });
  config.isActive = async () => ++activeChecks === 1;
  const revoked = await meetingCoordinationCommand(request, config);
  assert.match(revoked?.text ?? '', /inactive/u);
  assert.doesNotMatch(revoked?.text ?? '', /14:00/u);
});

test('a natural meeting proposal saves only the explicit meeting title and requires a complete window', async () => {
  let previous: Proposal | null = null;
  let reads = 0;
  let writes = 0;
  const config = options({ settings: async () => ({ timezone: 'Asia/Almaty' }), google: async () => calendar({
    readPrimaryBusy: async (start, end) => {
      reads++;
      assert.equal(start, '2026-11-23T09:00:00.000Z');
      assert.equal(end, '2026-11-23T13:00:00.000Z');
      return [];
    },
  }) });
  config.store.findByRequest = async () => previous;
  config.store.prepare = async (_identity, id, input, receivedAt) => {
    assert.equal(id, 'natural-meet');
    assert.equal(receivedAt, now.toISOString());
    assert.equal(input.title, 'Синк');
    writes++;
    return previous = proposal(input);
  };
  const incomplete = await meetingCoordinationCommand(message('Подбери время для встречи Синк завтра'), config);
  assert.match(incomplete?.text ?? '', /Формат \/meet/u);
  assert.equal(reads, 0);
  assert.equal(writes, 0);

  const event = message('Подбери время для встречи Синк завтра с 14:00 до 18:00 на 30 минут', '101', 'natural-meet');
  const reply = await meetingCoordinationCommand(event, config);
  assert.match(reply?.text ?? '', /Варианты по основному Google Calendar · Синк/u);
  assert.match(reply?.text ?? '', new RegExp(`/slot_view ${token}`, 'u'));
  assert.deepEqual(await meetingCoordinationCommand(event, config), reply);
  assert.equal(reads, 1);
  assert.equal(writes, 1);
});

test('treats an unavailable or fully busy calendar as zero offered slots', async () => {
  for (const readPrimaryBusy of [
    async () => { throw new GoogleApiError(502, 'uncertain'); },
    async () => [{ start: '2026-11-23T04:00:00.000Z', end: '2026-11-23T06:00:00.000Z' }],
  ]) {
    const reply = await meetingCoordinationCommand(message(proposalCommand), options({
      google: async () => calendar({ readPrimaryBusy }),
    }));
    assert.ok(reply?.text);
    assert.equal(reply.buttons?.length ?? 0, 0);
    assert.doesNotMatch(reply.text, /slot_vote|t\.me\//u);
  }
});

test('offers only available organizer times and shares a proposal without writing Calendar', async () => {
  let prepared = 0;
  let previous: Proposal | null = null;
  const config = options({
    botUsername: 'brain_fixture_bot',
    google: async () => calendar({
      readPrimaryBusy: async (start, end) => {
        assert.equal(Date.parse(start), Date.parse(slots[0]!.start));
        assert.equal(Date.parse(end), Date.parse(slots[2]!.end));
        return [
          { start: slots[0]!.end, end: slots[1]!.start, summary: 'Private Calendar title' },
          { start: slots[1]!.end, end: slots[2]!.start },
        ];
      },
    }),
  });
  config.store.findByRequest = async (identity, eventId) => {
    assert.deepEqual(identity, { accountId: 'fixture-bot', senderId: '101' });
    assert.equal(eventId, '42');
    return previous;
  };
  config.store.prepare = async (identity, eventId, input, receivedAt) => {
    assert.deepEqual(identity, { accountId: 'fixture-bot', senderId: '101' });
    assert.equal(eventId, '42');
    assert.equal(receivedAt, now.toISOString());
    assert.equal(input.calendarBinding, 'fixture-calendar-binding');
    assert.equal(input.title, 'Team синк');
    assert.equal(input.timezone, 'Asia/Almaty');
    assert.deepEqual(input.slots.map(({ start, end }) => [Date.parse(start), Date.parse(end)]),
      slots.map(({ start, end }) => [Date.parse(start), Date.parse(end)]));
    assert.ok(input.expiresAt.getTime() > now.getTime());
    prepared += 1;
    return previous = proposal(input);
  };
  const reply = await meetingCoordinationCommand(message(proposalCommand, '101', '42'), config);
  assert.ok(reply);
  assert.equal(prepared, 1);
  assert.match(reply.text, /Team синк/u);
  assert.match(reply.text, /Asia\/Almaty/u);
  assert.doesNotMatch(reply.text, /Private Calendar title/u);
  assert.ok(reply.text.includes(`https://t.me/brain_fixture_bot?start=slot_${token}`));
  assert.ok(reply.text.includes(shortId(meetingId)));
  for (const time of ['09:00', '09:45', '10:30']) assert.ok(reply.text.includes(time));
  config.google = async () => assert.fail('A repeated request must reuse the proposal without a Calendar read');
  assert.deepEqual(await meetingCoordinationCommand(message(proposalCommand, '101', '42'), config), reply);
  assert.equal(prepared, 1);
});

test('an invited guest can view and vote in private chat without organizer access', async () => {
  const config = options({
    isActive: async () => assert.fail('Guest actions must not check organizer subscription'),
    settings: async () => assert.fail('Guest actions must not read organizer settings'),
  });
  const guestIdentity = { accountId: 'fixture-bot', senderId: '202' };
  const { title, timezone, expiresAt } = proposal();
  const shared = { title, timezone, expiresAt, slots, state: 'open' as const };
  const votes: Array<number | null> = [];
  config.store.view = async (identity, offeredToken) => {
    assert.deepEqual(identity, guestIdentity);
    assert.equal(offeredToken, token);
    return shared;
  };
  config.store.vote = async (identity, offeredToken, selectedSlot, receivedAt) => {
    assert.deepEqual(identity, guestIdentity);
    assert.equal(offeredToken, token);
    assert.equal(receivedAt, now.toISOString());
    votes.push(selectedSlot);
    return { ...shared, state: 'answered', selectedSlot };
  };

  for (const text of [`/slot-view ${token}`, `/start slot_${token}`]) {
    const reply = await meetingCoordinationCommand(message(text, '202'), config);
    assert.ok(reply);
    assert.ok(reply.text.includes(title));
    assert.ok(reply.text.includes(timezone));
    assert.ok(!reply.text.includes(shortId(meetingId)));
    assert.ok(!reply.text.includes('fixture-calendar-binding'));
    assert.ok(reply.buttons?.some(({ data }) => data === `mv:${token}:2`));
  }
  assert.ok((await meetingCoordinationCommand(button(`mv:${token}:2`), config))?.text);
  assert.ok((await meetingCoordinationCommand(message(`/slot-vote ${token} no`, '202'), config))?.text);
  assert.deepEqual(votes, [1, null]);
});

test('unavailable guest proposals and owner actions from another identity reveal no meeting details', async () => {
  const config = options();
  config.store.view = async () => null;
  config.store.guestStatus = async () => null;
  config.store.vote = async () => null;
  const guest = await meetingCoordinationCommand(message(`/start slot_${token}`, '202'), config);
  assert.ok(guest?.text);
  assert.equal(guest.buttons?.length ?? 0, 0);
  const vote = await meetingCoordinationCommand(button(`mv:${token}:2`), config);
  assert.ok(vote?.text);
  assert.equal(vote.buttons?.length ?? 0, 0);
  config.store.get = async (identity, id) => {
    assert.equal(identity.senderId, '303');
    assert.equal(id, meetingId);
    return null;
  };
  config.store.cancel = config.store.get;
  for (const verb of ['/meet-status', '/meet-cancel', '/meet-book']) {
    const reply = await meetingCoordinationCommand(message(`${verb} ${meetingId}`, '303'), config);
    assert.ok(reply?.text);
    assert.doesNotMatch(reply.text, /Team синк|2026-11-23|fixture-calendar-binding/u);
    assert.equal(reply.buttons?.length ?? 0, 0);
  }
});

function bookingFixture(overrides: Partial<Calendar> = {}) {
  let current = proposal({ state: 'answered', selectedSlot: 1 });
  const confirms: Array<{ id: string; url?: string }> = [];
  const config = options({ google: async () => calendar(overrides) });
  const assertOwner = (identity: { accountId: string; senderId: string }, id: string) => {
    assert.deepEqual(identity, { accountId: 'fixture-bot', senderId: '101' });
    assert.equal(id, meetingId);
  };
  config.store.get = async (identity, id) => {
    assertOwner(identity, id);
    return structuredClone(current);
  };
  config.store.beginBooking = async (identity, id) => {
    assertOwner(identity, id);
    if (current.state !== 'answered') return current.state === 'booking' || current.state === 'booked'
      ? { proposal: structuredClone(current), claimed: false } : null;
    current = { ...current, state: 'booking', version: current.version + 1 };
    return { proposal: structuredClone(current), claimed: true };
  };
  config.store.resetBooking = async (identity, id) => {
    assertOwner(identity, id);
    assert.equal(current.state, 'booking');
    current = { ...current, state: 'answered', version: current.version + 1 };
  };
  config.store.finishBooking = async (identity, id, booking) => {
    assertOwner(identity, id);
    assert.equal(current.state, 'booking');
    confirms.push(booking);
    current = { ...current, state: 'booked', version: current.version + 1, booking };
    return structuredClone(current);
  };
  return { config, confirms, set: (values: Partial<Proposal>) => { current = { ...current, ...values }; } };
}

test('organizer booking rechecks the selected time and writes once when the conflict clears', async () => {
  let busy = true;
  const reads: Array<[string, string]> = [];
  const writes: string[] = [];
  const selected = slots[1]!;
  const eventUrl = 'https://calendar.google.com/calendar/event?eid=fixture-hold';
  let found: Awaited<ReturnType<Calendar['findEventByOperation']>> = null;
  const fixture = bookingFixture({
    readPrimaryBusy: async (start, end) => {
      reads.push([start, end]);
      assert.equal(Date.parse(start), Date.parse(selected.start));
      assert.equal(Date.parse(end), Date.parse(selected.end));
      return busy ? [selected] : [];
    },
    createEvent: async (input, operation) => {
      assert.ok(operation);
      assert.equal(input.title, 'Team синк');
      assert.equal(input.timeZone, 'Asia/Almaty');
      assert.equal(Date.parse(input.start), Date.parse(selected.start));
      assert.equal(Date.parse(input.end), Date.parse(selected.end));
      assert.equal('attendees' in input, false);
      assert.equal(input.visibility, 'private');
      writes.push(operation);
      return found = { id: 'fixture-hold', title: input.title, start: input.start, end: input.end, url: eventUrl, status: 'confirmed', visibility: input.visibility };
    },
    findEventByOperation: async (operation) => {
      assert.equal(operation, writes[0]);
      return found;
    },
  });
  const booking = (eventId: string) => meetingCoordinationCommand(message(`/meet-book ${meetingId}`, '101', eventId), fixture.config);

  const status = await meetingCoordinationCommand(message(`/meet-status ${meetingId}`), fixture.config);
  assert.ok(status?.text);
  assert.deepEqual(writes, []);
  assert.deepEqual(reads, []);
  assert.ok((await booking('7'))?.text);
  assert.deepEqual(writes, []);
  assert.equal(fixture.confirms.length, 0);
  busy = false;
  assert.ok((await booking('8'))?.text);
  assert.equal(writes.length, 1);
  assert.ok(reads.length >= 2);
  assert.deepEqual(fixture.confirms, [{ id: 'fixture-hold', url: eventUrl }]);
  const replay = await booking('9');
  assert.equal(writes.length, 1);
  assert.equal(fixture.confirms.length, 1);
  // The Calendar event is a tappable title; its URL is never printed.
  assert.doesNotMatch(replay?.text ?? '', /https?:/u);
  assert.deepEqual(replay?.links?.map((link) => link.url), [eventUrl]);
});

test('a lost booking response can be reconciled without a second Calendar create', async () => {
  const reads: string[] = [];
  const writes: string[] = [];
  const selected = slots[1]!;
  let visible: 'missing' | 'mismatch' | 'verified' = 'missing';
  const fixture = bookingFixture({
    readPrimaryBusy: async () => [],
    createEvent: async (_input, operation) => {
      assert.ok(operation);
      writes.push(operation);
      throw new GoogleApiError(502, 'uncertain');
    },
    findEventByOperation: async (operation) => {
      reads.push(operation);
      if (visible === 'missing') return null;
      return { id: 'recovered-hold', title: 'Team синк', ...(visible === 'verified' ? selected : slots[0]!), status: 'confirmed', visibility: 'private' };
    },
  });
  const attempt = (eventId: string) => meetingCoordinationCommand(message(`/meet-book ${meetingId}`, '101', eventId), fixture.config);
  assert.ok((await attempt('7'))?.text);
  assert.equal(writes.length, 1);
  assert.equal(fixture.confirms.length, 0);
  visible = 'mismatch';
  assert.ok((await attempt('8'))?.text);
  assert.equal(fixture.confirms.length, 0);
  visible = 'verified';
  assert.ok((await attempt('9'))?.text);
  assert.equal(writes.length, 1);
  assert.ok(reads.length > 0);
  assert.ok(reads.every((operation) => operation === writes[0]));
  assert.equal(fixture.confirms[0]?.id, 'recovered-hold');
});

test('booking rejects an expired proposal and a different Google connection', async () => {
  const fixture = bookingFixture({ binding: 'changed-calendar-binding' });
  assert.ok((await meetingCoordinationCommand(message(`/meet-book ${meetingId}`), fixture.config))?.text);
  assert.equal(fixture.confirms.length, 0);
  fixture.set({ state: 'expired', expiresAt: new Date(now.getTime() - 1) });
  fixture.config.google = async () => assert.fail('Expired proposal must skip provider access');
  assert.ok((await meetingCoordinationCommand(message(`/meet-book ${meetingId}`), fixture.config))?.text);
  assert.equal(fixture.confirms.length, 0);
});

test('cancellation during the fresh availability read prevents the calendar write', async () => {
  const fixture = bookingFixture({
    readPrimaryBusy: async () => {
      fixture.set({ state: 'cancelled' });
      return [];
    },
  });
  const reply = await meetingCoordinationCommand(message(`/meet-book ${meetingId}`), fixture.config);
  assert.ok(reply?.text);
  assert.equal(fixture.confirms.length, 0);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  test('native command flow survives a store restart from slot proposal to private Calendar hold', async () => {
    const schema = `test_coordination_command_${randomUUID().replaceAll('-', '')}`;
    const admin = new pg.Pool({ connectionString: nativeUrl });
    const database = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    const owner = { accountId: 'fixture-bot', senderId: '101' };
    const eventNow = new Date();
    const meetingDay = new Date(eventNow.getTime() + 2 * 86_400_000).toISOString().slice(0, 10);
    const eventAt = (text: string, sender = owner.senderId, id = randomUUID()) => ({ ...message(text, sender, id), receivedAt: eventNow.toISOString() });
    const key = Buffer.alloc(32, 11);
    try {
      await admin.query(`CREATE SCHEMA ${schema}`);
      await database.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      await database.query(await readFile(new URL('../../migrations/022_meeting_coordination.sql', import.meta.url), 'utf8'));
      const store = new MeetingCoordinationStore(database, key);
      const busy = async () => [];
      const preview = await meetingCoordinationCommand(eventAt(`/meet ${meetingDay} 09:00-10:00 30 Native fixture`), options({
        store, now: eventNow, settings: async () => ({ timezone: 'UTC' }), botUsername: 'brain_fixture_bot',
        google: async () => calendar({ readPrimaryBusy: busy }),
      }));
      assert.ok(preview);
      const publicToken = /\?start=slot_([A-Za-z0-9_-]{32})/u.exec(preview.text)?.[1];
      // The proposal prints a tappable command with the short id only. The owner's own store resolves it to the full id.
      const ownerShort = /\/meet_[a-z]+_([\da-f]{8})\b/iu.exec(preview.text)?.[1];
      const ownerId = ownerShort ? (await store.idsByPrefix(owner, ownerShort))[0] : undefined;
      assert.ok(publicToken && ownerId);

      const restarted = new MeetingCoordinationStore(database, key);
      const selected = await meetingCoordinationCommand(eventAt(`/slot-vote ${publicToken} 1`, '202'), options({
        store: restarted, now: eventNow, isActive: async () => assert.fail('Guest subscription check'),
        settings: async () => assert.fail('Guest profile lookup'),
      }));
      assert.ok(selected?.text);
      assert.equal((await restarted.get(owner, ownerId))?.selectedSlot, 0);
      assert.equal(await restarted.get({ ...owner, senderId: '202' }, ownerId), null);

      let creates = 0;
      let found: Awaited<ReturnType<Calendar['findEventByOperation']>> = null;
      const bookingOptions = options({ store: restarted, now: eventNow, settings: async () => ({ timezone: 'UTC' }),
        google: async () => calendar({ readPrimaryBusy: busy, findEventByOperation: async () => found, createEvent: async (input) => {
          creates += 1;
          return found = { id: 'native-fixture-event', title: input.title, start: input.start, end: input.end, status: 'confirmed', visibility: input.visibility };
        } }),
      });
      await Promise.all([
        meetingCoordinationCommand(eventAt(`/meet-book ${ownerId}`), bookingOptions),
        meetingCoordinationCommand(eventAt(`/meet-book ${ownerId}`), bookingOptions),
      ]);
      assert.equal(creates, 1);
      assert.equal((await restarted.get(owner, ownerId))?.booking?.id, 'native-fixture-event');
    } finally {
      await database.end();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
}

test('offered slots respect the organizer’s remembered day off and earliest meeting time', async () => {
  const offered: Array<Array<{ start: string; end: string }>> = [];
  const config = options({
    settings: async () => ({ timezone: 'Asia/Almaty', language: 'ru' }),
    google: async () => calendar({ readPrimaryBusy: async () => [] }),
    schedulingPreferences: async () => schedulingPreferences(['я не работаю по воскресеньям', 'встречи не раньше 10']),
  });
  config.store.prepare = async (_identity, _id, input) => {
    offered.push(input.slots);
    return proposal(input);
  };
  assert.equal(new Date('2026-11-29T12:00:00Z').getUTCDay(), 0);
  const sunday = await meetingCoordinationCommand(message('/meet 2026-11-29 09:00-11:00 30 Team синк'), config);
  assert.equal(sunday?.text, 'В этом окне нет свободных интервалов такой длины. Укажи другое время или дату.\n'
    + 'Учёл твои предпочтения из памяти и убрал неподходящее время (см. /memory).');
  assert.equal(offered.length, 0);

  const monday = await meetingCoordinationCommand(message(proposalCommand, '101', 'monday'), config);
  assert.ok(offered[0]?.length);
  assert.ok(offered[0]!.every(({ start }) => Date.parse(start) >= Date.parse('2026-11-23T05:00:00.000Z')));
  assert.match(monday?.text ?? '', /Учёл твои предпочтения из памяти/u);

  const unconstrained = await meetingCoordinationCommand(message(proposalCommand, '101', 'plain'), { ...config,
    schedulingPreferences: async () => schedulingPreferences(['я люблю зелёный чай']) });
  assert.equal(offered[1]?.[0]?.start, '2026-11-23T04:00:00.000Z');
  assert.doesNotMatch(unconstrained?.text ?? '', /памяти/u);
});
