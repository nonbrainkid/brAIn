import { tap } from '../src/commands.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelEvent } from '../src/channels.js';
import { eventSourcingCommand } from '../src/event-sourcing.js';

type Options = Parameters<typeof eventSourcingCommand>[1];
type Store = Options['store'];
type Brief = NonNullable<Awaited<ReturnType<Store['get']>>>;
type Lead = Brief['leads'][number];

const now = new Date('2026-11-22T08:00:00.000Z');
const owner = { accountId: 'fixture-bot', senderId: '101' };
const stranger = { accountId: 'fixture-bot', senderId: '202' };
const id = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const title = 'Demo meetup';
const city = 'Almaty';
const timezone = 'Asia/Almaty';
const schedule = '2026-12-03 18:00-20:00 2026-12-01 18:00 85000';
const fields = `${schedule} | ${city} | ${title} | 30 edited event photos`;
const lead: Lead = { id: 'portfolio-fixture', name: 'Fixture Photo Studio', sourceUrl: 'https://portfolio.example.invalid/events',
  sourceKind: 'portfolio', observedOn: '2026-11-22', city, evidence: 'Public portfolio shows event photography.' };
const data = {
  title, city, timezone, role: 'photographer' as const, start: '2026-12-03T13:00:00.000Z', end: '2026-12-03T15:00:00.000Z',
  replyBy: '2026-12-01T13:00:00.000Z', budgetKzt: 85_000, deliverables: '30 edited event photos',
};

function message(text: string, identity = owner, eventId = '900'): ChannelEvent {
  return { provider: 'telegram', ...identity, eventId, receivedAt: now.toISOString(), chatId: identity.senderId,
    provenance: 'direct', input: { kind: 'text', text } };
}

function confirm(data: string, identity = owner): ChannelEvent {
  return { ...message('', identity, '901'), input: { kind: 'decision', callbackId: 'delete-brief-click', data } };
}

function brief(overrides: Partial<Brief> = {}): Brief {
  return { ...data, id, version: 1, leads: [], ...overrides };
}

function options(overrides: Partial<Options> = {}): Options {
  const store = {
    create: async () => assert.fail('Unexpected brief creation'),
    get: async () => assert.fail('Unexpected brief read'),
    list: async () => assert.fail('Unexpected brief list'),
    update: async () => assert.fail('Unexpected brief edit'),
    addLeads: async () => assert.fail('Unexpected lead write'),
    removeLead: async () => assert.fail('Unexpected lead removal'),
    delete: async () => assert.fail('Unexpected brief deletion'),
  };
  const search = () => assert.fail('Unexpected directory lookup');
  return { store, checkLease: async () => {}, isActive: async () => true,
    settings: async () => ({ timezone, language: 'en' as const }), now, search, ...overrides };
}

test('handles event sourcing only in direct private Telegram with active access', async () => {
  const config = options({ isActive: async () => assert.fail('Filtered input must skip access checks') });
  for (const event of [
    { ...message(`/event-brief ${fields}`), provenance: 'forwarded' as const },
    { ...message(`/event-find ${id}`), provider: 'whatsapp' as const },
    { ...message('/events'), chatId: '-1001234' },
    { ...confirm(`eb:${id}:1`), chatId: '-1001234' },
    message(`eb:${id}:1`), message('I need a photographer'),
  ]) assert.equal(await eventSourcingCommand(event, config), null);

  const inactive = options({ isActive: async () => false });
  for (const event of [message(`/event-brief ${fields}`), message(`/event-find ${id}`), confirm(`eb:${id}:1`)]) {
    assert.ok((await eventSourcingCommand(event, inactive))?.text);
  }
});

test('rejects incomplete or invalid local event schedules before any write', async () => {
  const config = options();
  for (const bad of [
    `/event-brief ${schedule} | ${city} | ${title}`,
    `/event-brief ${fields.replace('2026-12-03', '2026-11-31')}`,
    `/event-brief ${fields.replace('18:00-20:00', '20:00-18:00')}`,
    `/event-brief ${fields.replace('2026-12-01 18:00', '2026-12-03 18:00')}`,
    `/event-brief ${fields.replace('2026-12-01 18:00', '2026-11-21 18:00')}`,
    `/event-brief ${fields.replace('85000', '0')}`,
    `/event-brief ${fields.replace('85000', '85000 USD')}`,
  ]) {
    const reply = await eventSourcingCommand(message(bad), config);
    assert.ok(reply?.text, bad);
    assert.equal(reply.buttons?.length ?? 0, 0, bad);
  }
});

test('a complete brief retains exact timing, scope and replay identity', async () => {
  const config = options();
  const created = new Map<string, Brief>();
  config.store.create = async (identity, sourceEventId, input, receivedAt) => {
    assert.deepEqual(identity, owner);
    assert.equal(receivedAt, now.toISOString());
    assert.deepEqual(input, data);
    const prior = created.get(sourceEventId);
    if (prior) return prior;
    const saved = brief();
    created.set(sourceEventId, saved);
    return saved;
  };
  const command = message(`/event-brief ${fields}`, owner, '1001');
  const first = await eventSourcingCommand(command, config);
  assert.ok(first?.text);
  assert.ok(first.text.includes(tap('event_show', id)));
  assert.ok(first.text.includes(title));
  assert.deepEqual(await eventSourcingCommand(command, config), first);
  assert.deepEqual([...created.keys()], ['1001']);
});

function fixture(initial: Partial<Brief> = {}, overrides: Partial<Options> = {}) {
  let current: Brief | null = brief(initial);
  const added: Lead[][] = [];
  const deleted: number[] = [];
  const config = options(overrides);
  const owned = (identity: typeof owner) => identity.accountId === owner.accountId && identity.senderId === owner.senderId;
  config.store.get = async (identity, briefId) => owned(identity) && briefId === id ? structuredClone(current) : null;
  config.store.list = async (identity) => owned(identity) && current ? [structuredClone(current)] : [];
  config.store.update = async (identity, briefId, expectedVersion, input) => {
    if (!owned(identity) || briefId !== id || current?.version !== expectedVersion) return null;
    current = { ...current, ...input, version: expectedVersion + 1 };
    return structuredClone(current);
  };
  config.store.addLeads = async (identity, briefId, expectedVersion, leads) => {
    if (!owned(identity) || briefId !== id || current?.version !== expectedVersion) return null;
    added.push(leads);
    const combined = new Map(current.leads.map((item) => [item.id, item]));
    for (const item of leads) combined.set(item.id, item);
    current = { ...current, version: expectedVersion + 1, leads: [...combined.values()] };
    return structuredClone(current);
  };
  config.store.removeLead = async (identity, briefId, expectedVersion, leadId) => {
    if (!owned(identity) || briefId !== id || current?.version !== expectedVersion) return null;
    current = { ...current, version: expectedVersion + 1, leads: current.leads.filter((item) => item.id !== leadId) };
    return structuredClone(current);
  };
  config.store.delete = async (identity, briefId, expectedVersion) => {
    if (!owned(identity) || briefId !== id || current?.version !== expectedVersion) return false;
    deleted.push(expectedVersion);
    current = null;
    return true;
  };
  return { config, added, deleted, current: () => structuredClone(current) };
}

test('read, edit, scouting, saved links and erase previews remain owner scoped', async () => {
  const flow = fixture({ leads: [lead] });
  const { config } = flow;
  const own = await eventSourcingCommand(message('/events'), config);
  assert.ok(own?.text.includes(title));
  for (const identity of [stranger, { ...owner, accountId: 'other-bot' }]) {
    for (const text of [
      '/events', `/event-show ${id}`, `/event-edit ${id} ${fields}`, `/event-find ${id}`,
      `/event-link ${id} | Other Studio | https://other.example.invalid`, `/event-unlink ${id} ${lead.id}`, `/event-delete ${id}`,
    ]) {
      const foreign = await eventSourcingCommand(message(text, identity), config);
      assert.ok(foreign?.text);
      for (const secret of [title, lead.name, lead.sourceUrl]) assert.ok(!foreign.text.includes(secret));
      assert.equal(foreign.buttons?.length ?? 0, 0);
    }
  }
  assert.deepEqual(flow.current(), brief({ leads: [lead] }));
  assert.equal(flow.added.length, 0);
  assert.equal(flow.deleted.length, 0);
});

test('scouting sends only city and role and presents evidence without a quote or availability claim', async () => {
  let lookups = 0;
  const flow = fixture({}, { search: (input, asOf) => {
    assert.deepEqual(input, { city, role: 'photographer' });
    assert.equal(asOf.getTime(), now.getTime());
    lookups++;
    return [lead];
  } });
  const { config, added } = flow;
  const reply = await eventSourcingCommand(message(`/event-find ${id}`), config);
  assert.ok(reply?.text);
  for (const visible of [lead.name, lead.sourceUrl, lead.observedOn]) assert.ok(reply.text.includes(visible));
  assert.match(reply.text, /price|quote/iu);
  assert.match(reply.text, /availab/iu);
  assert.match(reply.text, /unknown|unverified|verify|confirm|require a provider reply/iu);
  assert.equal(lookups, 1);
  assert.deepEqual(added, [[lead]]);

  const saved = await eventSourcingCommand(message(`/event-show ${id}`), config);
  assert.ok(saved);
  assert.ok(saved.text.includes(lead.sourceUrl));
  assert.ok(saved.text.includes(`${tap('event_status', id)}`));
  assert.deepEqual(saved.buttons, [{ text: 'Event status', data: `es:${id}` }]);
  assert.equal(lookups, 1);
});

test('natural English, Russian and Kazakh scouting shows cited leads without saving a brief', async () => {
  let lookups = 0;
  const config = options({ search: (input, asOf) => {
    assert.deepEqual(input, { city, role: 'photographer' });
    assert.equal(asOf.getTime(), now.getTime());
    lookups++;
    return [lead];
  } });
  for (const [phrase, language] of [
    ['Find me an event photographer in Almaty.', 'en'],
    ['Найди мне фотографа на мероприятие в Алматы.', 'ru'],
    ['Алматыдан фотограф тауып бер.', 'kk'],
  ] as const) {
    const reply = await eventSourcingCommand(message(phrase), { ...config, settings: async () => ({ timezone, language }) });
    assert.ok(reply?.text);
    for (const visible of [lead.name, lead.sourceUrl, lead.observedOn, '/event_brief']) assert.ok(reply.text.includes(visible));
    assert.ok(!reply.text.includes(lead.id));
  }
  assert.equal(lookups, 3);
});

test('typed and multilingual Almaty AV searches show reviewed AV services and contact pages', async () => {
  const avNow = new Date('2026-12-01T12:00:00+05:00');
  const config = options({ now: avNow, search: undefined });
  for (const [phrase, language, heading] of [
    ['/event-search av | Almaty', 'en', /Event AV equipment and crew/u],
    ['Find me an event AV supplier in Almaty.', 'en', /Event AV equipment and crew/u],
    ['Найди звук и свет для мероприятия в Алматы.', 'ru', /Звук, свет и экраны для мероприятия/u],
    ['Алматыда іс-шараға дыбыс пен жарық жабдығын тап.', 'kk', /Іс-шараға дыбыс, жарық және экран жабдықтары/u],
  ] as const) {
    const reply = await eventSourcingCommand(message(phrase), { ...config, settings: async () => ({ timezone, language }) });
    assert.match(reply?.text ?? '', heading);
    assert.match(reply?.text ?? '', /https:\/\/mlrental\.asia\/kontakty\//u);
    assert.doesNotMatch(reply?.text ?? '', /Darya Fyodorova|Goodfilm/u);
  }
  assert.equal(await eventSourcingCommand(message('Найди фотографа и звук в Алматы'), config), null);
});

test('natural provider lookup normalizes city inflections and mixed service names without changing data', async () => {
  for (const [text, city, role] of [
    ['Найди видеографа в Астане', 'Astana', 'videographer'],
    ['Find me an event videographer in Astana', 'Astana', 'videographer'],
    ['Астанада videographer тауып бер!', 'Astana', 'videographer'],
    ['Найди event photographer в Шымкенте', 'Shymkent', 'photographer'],
    ['Шымкентте іс-шараға дыбыс пен жарық жабдығын тап', 'Shymkent', 'av'],
  ] as const) {
    let queries = 0;
    const config = options({ search: () => [], listings: async (query) => {
      assert.deepEqual(query, { city, role });
      queries++;
      return [{ city, role, name: 'Fixture Studio', sourceUrl: 'https://example.com/studio', expiresAt: '2026-12-01T00:00:00Z' }];
    } });
    assert.match((await eventSourcingCommand(message(text), config))?.text ?? '', /Fixture Studio/u);
    assert.equal(queries, 1);
  }
  for (const text of ['Найди фотографа и видеографа в Астане', 'Найди видеографа в Астане и забронируй',
    'Найди видеографа в Астане завтра', 'Find me a videographer']) {
    assert.equal(await eventSourcingCommand(message(text), options()), null);
  }
});

test('access revoked during a directory search stops shortlist writes', async () => {
  let active = true;
  const flow = fixture({}, { isActive: async () => active, search: () => { active = false; return [lead]; } });
  assert.ok((await eventSourcingCommand(message(`/event-find ${id}`), flow.config))?.text);
  assert.equal(flow.added.length, 0);
  assert.deepEqual(flow.current()?.leads, []);
});

test('provider directory outage leaves reviewed leads available', async () => {
  const config = options({ search: () => [lead], listings: async () => { throw new Error('Temporary outage'); } });
  const reply = await eventSourcingCommand(message('/event-search photographer | Almaty'), config);
  assert.match(reply?.text ?? '', /Public portfolio reviewed/u);
  assert.match(reply?.text ?? '', /The provider source is unavailable/u);
  assert.ok(reply?.text.includes(lead.sourceUrl));
});

test('wrong city, stale evidence, an empty directory and a failed lookup do not create leads', async () => {
  const cases = [
    fixture({ city: 'Astana' }, { search: undefined }),
    fixture({ start: '2027-01-16T13:00:00Z', end: '2027-01-16T15:00:00Z', replyBy: '2027-01-14T13:00:00Z' },
      { now: new Date('2027-01-12T08:00:00Z'), search: undefined }),
    fixture({}, { search: () => [] }),
    fixture({}, { search: () => { throw new Error('private provider debug stack'); } }),
  ];
  const replies: string[] = [];
  for (const flow of cases) {
    const reply = await eventSourcingCommand(message(`/event-find ${id}`), flow.config);
    assert.ok(reply?.text);
    assert.doesNotMatch(reply.text, /Darya Fyodorova|Jora Abramov|private provider debug stack/iu);
    assert.equal(flow.added.length, 0);
    assert.equal(flow.current()?.leads.length, 0);
    replies.push(reply.text);
  }
  assert.notEqual(replies[2], replies[3]);
});

test('an owner can attach and remove a source link without scouting or validating a quote', async () => {
  const flow = fixture();
  const { config, added } = flow;
  for (const address of ['http://example.invalid/album', 'javascript:alert(1)', 'https://a:b@example.invalid/album']) {
    const blocked = await eventSourcingCommand(message(`/event-link ${id} | Owner lead | ${address}`), config);
    assert.ok(blocked?.text);
    assert.equal(added.length, 0);
  }
  const link = 'https://example.invalid/album';
  const attached = await eventSourcingCommand(message(`/event-link ${id} | Owner lead | ${link}`), config);
  assert.ok(attached?.text);
  assert.equal(added.length, 1);
  const manual = flow.current()?.leads[0];
  assert.ok(manual?.id);
  assert.equal(manual.sourceKind, 'owner');
  assert.equal(manual.name, 'Owner lead');
  assert.equal(manual.sourceUrl, link);
  assert.equal(manual.evidence, undefined);
  const shown = await eventSourcingCommand(message(`/event-show ${id}`), config);
  assert.ok(shown?.text.includes('Owner lead') && shown.text.includes(link));
  const removed = await eventSourcingCommand(message(`/event-unlink ${id} ${manual.id}`), config);
  assert.ok(removed?.text);
  assert.deepEqual(flow.current()?.leads, []);
});

async function erasePreview(config: Options) {
  const reply = await eventSourcingCommand(message(`/event-delete ${id}`), config);
  assert.ok(reply);
  const button = reply.buttons?.find(({ data }) => data.startsWith(`eb:${id}:`));
  assert.ok(button);
  assert.ok(Buffer.byteLength(button.data, 'utf8') <= 64);
  return button.data;
}

test('erasure requires the owner to confirm the current brief version and a replay does nothing', async () => {
  const flow = fixture({ leads: [lead] });
  const { config, deleted } = flow;
  const earlier = await erasePreview(config);
  assert.equal(deleted.length, 0);
  for (const identity of [stranger, { ...owner, accountId: 'other-bot' }]) {
    const denied = await eventSourcingCommand(confirm(earlier, identity), config);
    assert.ok(denied?.text);
    assert.ok(!denied.text.includes(title));
  }
  assert.equal(deleted.length, 0);

  const edited = await eventSourcingCommand(message(`/event-edit ${id} ${fields.replace('85000', '92000').replace('30 edited', '40 edited')}`), config);
  assert.ok(edited?.text);
  assert.equal(flow.current()?.budgetKzt, 92_000);
  assert.equal(flow.current()?.deliverables, '40 edited event photos');
  assert.ok((await eventSourcingCommand(confirm(earlier), config))?.text);
  assert.equal(deleted.length, 0);
  const latest = await erasePreview(config);
  assert.notEqual(earlier, latest);
  assert.equal(deleted.length, 0);

  assert.ok((await eventSourcingCommand(confirm(latest), config))?.text);
  assert.deepEqual(deleted, [2]);
  assert.equal(flow.current(), null);
  const replay = await eventSourcingCommand(confirm(latest), config);
  assert.ok(replay?.text);
  assert.deepEqual(deleted, [2]);
  const gone = await eventSourcingCommand(message(`/event-show ${id}`), config);
  assert.ok(gone?.text);
  assert.ok(!gone.text.includes(title) && !gone.text.includes(lead.sourceUrl));
});
