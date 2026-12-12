import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { EventBookingStore } from '../dist/src/event-booking-store.js';
import { EventSourcingStore } from '../dist/src/event-sourcing-store.js';
import { EventSupplierStore } from '../dist/src/event-supplier-store.js';
import { configuredGoogleOnboarding, GOOGLE_SCOPES } from '../dist/src/google-oauth.js';
import { Inbox } from '../dist/src/inbox.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--supplier-directory'),
  'Usage: node scripts/rehearse-event-av.mjs [--supplier-directory].');
const supplierDirectory = args.length === 1;
const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55245'
  && database.username === 'qa_event_av' && database.pathname === '/brain_event_av'
  && database.password && !database.search && !database.hash, 'Use the dedicated event AV fixture database.');

const key = randomBytes(32);
const accountId = `event-av-fixture-${randomUUID()}`;
const identity = (senderId) => ({ accountId, senderId });
const owner = identity('7941');
const suppliers = [identity('7942'), identity('7943')];
const outsider = identity('7944');
const participants = [owner, ...suppliers, outsider];
const botId = '88245';
const botToken = `${botId}:fixture`;
const botUsername = 'FixtureEventAVBot';
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const briefs = new EventSourcingStore(pool, key);
const bookings = new EventBookingStore(pool, key);
const supplierContacts = new EventSupplierStore(pool, key);
const originalFetch = globalThis.fetch;
const outbound = [];
const calendarCalls = [];
const calendarPath = '/calendar/v3/calendars/primary/events';
let calendarRecord;
let worker;
let failure;
let sequence = 0;

const dayAt = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const eventDay = dayAt(7);
const replyDay = dayAt(3);
const expiryDay = dayAt(5);
const schedule = `${eventDay} 13:00-15:00 ${replyDay} 16:00`;
const privateBudget = '350000';
const privateTitle = 'Synthetic Expo event AV rehearsal';
const deliverables = 'PA sound, lighting and screens with an onsite AV technician';
const briefFields = `| Almaty | ${privateTitle} | ${deliverables}`;
const knownOtherSources = [
  'https://fyodorovaph.kz/reportazh-meropriyatiya', 'https://jora-abramov.com/reportazh', 'https://goodfilm.kz/',
];
const reviewedProviders = [
  { id: 'ml-rental-av', service: 'https://mlrental.asia/', contact: 'https://mlrental.asia/kontakty/' },
  { id: 'rs-pro-rental-av', service: 'https://rspro.kz/arenda-oborudovaniya', contact: 'https://rspro.kz/kontakty' },
  { id: 'real-sound-av', service: 'https://realsound.kz/en/', contact: 'https://realsound.kz/en/legal/requisites/' },
];
const publishedProviders = [
  { name: 'Expo Fixture Audio', url: 'https://expo-audio.example.com/portfolio' },
  { name: 'Expo Fixture Stage', url: 'https://expo-stage.example.com/services' },
];

async function send(who, input, { language = 'en', recipients = [] } = {}) {
  const id = Number(who.senderId);
  const chat = { id, type: 'private' };
  const from = { id, language_code: language };
  const updateId = ++sequence;
  const update = typeof input === 'string'
    ? { message: { from, chat, date: Math.floor(Date.now() / 1000), text: input } }
    : { callback_query: { from, message: { chat }, id: `fixture-${updateId}`, data: input.data } };
  const event = parseTelegramUpdate({ update_id: updateId, ...update }, accountId, botId);
  assert.ok(event);
  const before = outbound.length;
  await inbox.enqueue(event);
  for (let attempt = 0; attempt < 150; attempt++) {
    if (failure) throw failure;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.ok(job.reply_accepted_at);
      const messages = outbound.slice(before);
      assert.deepEqual(messages.map(({ chat_id }) => String(chat_id)).sort(), [who.senderId, ...recipients].sort(),
        'Unexpected message recipient or duplicate delivery.');
      return messages.find(({ chat_id }) => String(chat_id) === who.senderId);
    }
    await delay(100);
  }
  assert.fail(`Worker did not complete fixture update ${event.eventId}`);
}

function commandId(reply, command) {
  const id = new RegExp(`/${command} ([a-f0-9-]{36})`, 'u').exec(reply.text)?.[1];
  assert.ok(id, `Expected ${command} in the organizer reply.`);
  return id;
}

function button(reply, prefix) {
  const data = reply.reply_markup?.inline_keyboard.flat().find(({ callback_data }) => callback_data.startsWith(prefix))?.callback_data;
  assert.ok(data, `Expected a ${prefix} callback in ${reply.text}`);
  assert.ok(Buffer.byteLength(data) <= 64);
  return { data };
}

async function connectSupplier(briefId, lead, supplier, officialUrl) {
  const card = await send(owner, `/event-contact ${briefId} ${lead.id} 2`);
  assert.ok(card.text.includes(lead.name));
  const contactId = commandId(card, 'event-supplier');
  const token = /\?start=supplier_([A-Za-z0-9_-]{32})/u.exec(card.text)?.[1];
  assert.ok(token);
  const invitation = `https://t.me/${botUsername}?start=supplier_${token}`;
  if (officialUrl) {
    assert.ok(card.text.includes(officialUrl));
    assert.equal(commandId(card, 'event-intro'), contactId);
    const intro = await send(owner, `/event-intro ${contactId}`);
    assert.equal(intro.text.split('\n').length, 2);
    assert.deepEqual(intro.text.match(/https?:\/\/\S+/gu), [invitation]);
    assert.equal(intro.link_preview_options?.is_disabled, true);
    for (const value of [contactId, privateTitle, privateBudget, officialUrl, '/event-bind']) assert.ok(!intro.text.includes(value));
  } else {
    assert.ok(card.text.includes(invitation));
    assert.doesNotMatch(card.text, /Reviewed provider contact page|\/event-intro/u);
    assert.match((await send(owner, `/event-intro ${contactId}`)).text, /consent changed/u);
  }
  const request = `/event-send-request ${contactId}`;
  assert.equal((await send(owner, request)).reply_markup, undefined, 'No usable approval before consent.');

  const consent = await send(supplier, `/start supplier_${token}`);
  const joined = await send(supplier, button(consent, 'sj:'));
  const code = joined.text.split('\n').find((line) => /^[A-F0-9]{8}$/u.test(line));
  assert.ok(code);
  assert.equal((await send(owner, request)).reply_markup, undefined, 'No usable approval before the organizer binds the supplier.');
  assert.match((await send(owner, `/event-bind ${contactId} ${code}`)).text, /Supplier account connected/u);
  const preview = await send(owner, request);
  assert.ok(preview.text.includes(deliverables));
  const approval = button(preview, 'ss:');
  await send(outsider, approval);
  const before = outbound.length;
  await send(owner, approval, { recipients: [supplier.senderId] });
  const delivered = outbound.slice(before).find(({ chat_id }) => String(chat_id) === supplier.senderId);
  assert.ok(delivered.text.includes(deliverables) && delivered.text.includes(`/supplier-reply ${token}`));
  for (const value of [contactId, privateTitle, privateBudget, '350,000', lead.sourceUrl, code, invitation, ...(officialUrl ? [officialUrl] : [])]) {
    assert.ok(!delivered.text.includes(value), 'Supplier request exposed organizer-only information.');
  }
  await send(owner, approval);
  return { contactId, token, supplier };
}

async function discoverySnapshot() {
  const { rows: [row] } = await pool.query(`
    SELECT (SELECT count(*) FROM event_sourcing_briefs) AS briefs,
           (SELECT count(*) FROM event_supplier_contacts) AS contacts,
           (SELECT count(*) FROM event_bookings) AS bookings
  `);
  return { ...row, calendarCalls: calendarCalls.length };
}

async function publishAndDiscover() {
  const before = await discoverySnapshot();
  const astana = publishedProviders[0];
  const initial = await send(suppliers[0], `/provider-publish av | Astana | ${astana.name} | ${astana.url}`);
  assert.match(initial.text, /Provider listing published for 30 days/u);
  for (const [language, query] of [
    ['ru', 'Найди звук и свет в Астане'],
    ['en', 'Find me an event AV supplier in Astana'],
    ['kk', 'Астанада іс-шараға дыбыс пен жарық жабдығын тап'],
  ]) {
    const results = await send(owner, query, { language });
    assert.ok(results.text.includes(`• ${astana.name}\n${astana.url}`), `Missing the Astana AV listing for ${language}.`);
  }
  for (const [index, { name, url }] of publishedProviders.entries()) {
    const publication = await send(suppliers[index], `/provider-publish av | Almaty | ${name} | ${url}`);
    assert.match(publication.text, /Provider listing published for 30 days/u);
    assert.ok(publication.text.includes(name) && publication.text.includes(url));
  }
  const results = await send(owner, '/event-search av | Almaty');
  assert.equal(results.link_preview_options?.is_disabled, true);
  const listed = results.text.split('Listings published by providers\n')[1];
  assert.ok(listed);
  for (const { name, url } of publishedProviders) assert.ok(listed.includes(`• ${name}\n${url}`));
  assert.doesNotMatch(listed, /official contact page/iu);
  assert.match(listed, /Contact requires separate consent/u);
  const wrongCity = await send(owner, '/event-search av | Astana');
  const wrongRole = await send(owner, '/event-search photographer | Almaty');
  for (const { name, url } of publishedProviders) {
    for (const reply of [wrongCity, wrongRole]) assert.ok(!reply.text.includes(name) && !reply.text.includes(url));
  }
  assert.deepEqual(await discoverySnapshot(), before, 'Publication and search cannot write briefs, contacts or calendar events.');
}

async function finishDirectoryOrder(booking, supplier) {
  const bookingId = booking.id;
  const venue = 'Private fixture venue';
  const proposed = await send(owner, `/event-run-plan ${bookingId} | ${eventDay} 08:00 | ${dayAt(8)} 18:00 | ${venue}`);
  await send(owner, button(proposed, 'be:s:'));
  const planId = (await bookings.get(owner, bookingId)).execution.proposal.id;
  const plan = await send(supplier, `/supplier-run ${bookingId} ${planId}`);
  await send(supplier, button(plan, 'be:a:'));
  assert.match((await send(owner, `/event-run ${bookingId}`)).text, /Run sheet agreed/u);
  const agreed = (await bookings.get(owner, bookingId)).execution.active;
  assert.equal(agreed.id, planId);
  assert.equal(agreed.state, 'agreed');
  assert.match((await send(owner, `/event-ready ${bookingId}`)).text, /Organizer preparation recorded/u);
  const complete = `/event-complete ${bookingId}`;
  await send(owner, complete);
  assert.equal((await bookings.get(owner, bookingId)).receipt, undefined);

  const reference = 'https://delivery.fixture.invalid/gallery/AB%2FC?download=1&item=003#file';
  const deliver = `/supplier-delivered ${bookingId} ${reference}`;
  const report = await send(supplier, deliver);
  assert.match(report.text, /Supplier delivery recorded/u);
  const recorded = await bookings.get(owner, bookingId);
  assert.equal(recorded.ready, true);
  assert.equal(recorded.delivered, true);
  assert.equal(recorded.delivery.reference, reference);
  assert.ok(Number.isFinite(Date.parse(recorded.delivery.reportedAt)));
  assert.equal(recorded.receipt, undefined);
  const ownerView = `/event-delivery ${bookingId}`;
  const supplierView = `/supplier-delivery ${bookingId}`;
  const privateViews = [await send(owner, ownerView), await send(supplier, supplierView)];
  for (const reply of privateViews) {
    assert.ok(reply.text.includes(reference));
    assert.equal(reply.link_preview_options?.is_disabled, true);
  }
  const wrongOwner = await send(outsider, ownerView);
  const wrongSupplier = await send(suppliers[0], supplierView);
  for (const reply of [wrongOwner, wrongSupplier]) assert.ok(!reply.text.includes(reference));

  assert.match((await send(owner, complete)).text, /Event marked complete/u);
  const completed = await bookings.get(owner, bookingId);
  assert.equal(completed.complete, true);
  assert.deepEqual(completed.delivery, recorded.delivery);
  assert.equal(completed.receipt.deliveryDue, agreed.deliveryDue);
  assert.ok(Date.parse(completed.receipt.acknowledgedAt) >= Date.parse(recorded.delivery.reportedAt));
  assert.equal(completed.calendar.id, booking.calendar.id);
  await send(supplier, deliver);
  await send(owner, complete);
  const replayed = await bookings.get(owner, bookingId);
  assert.deepEqual(replayed.delivery, completed.delivery);
  assert.deepEqual(replayed.receipt, completed.receipt);
  assert.deepEqual(outbound.filter(({ text }) => text.includes(reference)), privateViews);
  assert.equal(calendarCalls.filter(({ method }) => method === 'POST').length, 1);
}

async function reviewQuote(briefId, contact, price) {
  const terms = `QUOTE KZT | ${price} | 20000 | 120 | matches | included | included | ${expiryDay} 18:00 | ${deliverables} | 48h cancellation`;
  assert.match((await send(contact.supplier, `/supplier-reply ${contact.token} ${terms}`)).text, /reply was recorded/u);
  const previous = await briefs.get(owner, briefId);
  const preview = await send(owner, `/event-quote-reply ${contact.contactId} 1`);
  assert.match(preview.text, new RegExp(Number(price).toLocaleString('en-US'), 'u'));
  assert.equal(preview.text.includes(deliverables), true);
  assert.deepEqual(await briefs.get(owner, briefId), previous, 'The quote preview is read-only.');
  const approval = button(preview, 'eq:');
  await send(outsider, approval);
  assert.deepEqual(await briefs.get(owner, briefId), previous, 'A foreign approval cannot save terms.');
  const saved = await send(owner, approval);
  const quoteId = /\/event-quote-source [a-f0-9-]{36} ([a-f0-9-]{36})/u.exec(saved.text)?.[1];
  assert.ok(quoteId, saved.text);
  const updated = await briefs.get(owner, briefId);
  const quote = updated.quotes.find(({ id }) => id === quoteId);
  assert.equal(quote.amountMinor, price * 100);
  assert.equal(quote.coverageMinutes, 120);
  assert.equal(quote.deliverables, deliverables);
  assert.deepEqual(quote.supplierReply, { contactId: contact.contactId, revision: 1 });
  assert.ok((await send(owner, `/event-quote-source ${briefId} ${quoteId}`)).text.includes(terms));
  await send(owner, approval);
  assert.deepEqual(await briefs.get(owner, briefId), updated, 'Approval replay cannot duplicate the quote.');
  return quoteId;
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, {
    DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'), TELEGRAM_BOT_TOKEN: botToken,
    TELEGRAM_BOT_USERNAME: botUsername, TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_WORKSPACES_JSON: '{}',
    TELEGRAM_ACTIVE_USER_IDS: (supplierDirectory ? participants : [owner, outsider]).map(({ senderId }) => senderId).join(','),
    GOOGLE_OAUTH_CLIENT_ID: 'synthetic-av-client', GOOGLE_OAUTH_CLIENT_SECRET: 'synthetic-av-secret',
    GOOGLE_OAUTH_REDIRECT_URI: 'https://fixture.invalid/oauth/google/callback',
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? 'GET';
    try {
      if (url.href === 'https://oauth2.googleapis.com/token' && method === 'POST') {
        const form = new URLSearchParams(init.body);
        assert.equal(form.get('code'), 'av-fixture-code');
        assert.equal(form.get('client_id'), 'synthetic-av-client');
        return Response.json({ access_token: 'synthetic-av-access', refresh_token: 'synthetic-av-refresh',
          expires_in: 3600, token_type: 'Bearer', scope: GOOGLE_SCOPES.join(' ') });
      }
      if (url.origin === 'https://www.googleapis.com') {
        assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-av-access');
        calendarCalls.push({ method, path: url.pathname });
        if (url.pathname === calendarPath && method === 'GET') {
          assert.equal(url.searchParams.get('singleEvents'), 'true');
          return Response.json({ accessRole: 'owner', timeZone: 'Asia/Almaty', items: [] });
        }
        if (url.pathname === calendarPath && method === 'POST') {
          assert.equal(calendarRecord, undefined, 'Only one Calendar event may be created.');
          assert.equal(url.searchParams.get('sendUpdates'), 'none');
          const event = JSON.parse(init.body);
          assert.equal(event.summary, privateTitle);
          assert.equal(event.visibility, 'private');
          assert.equal(event.attendees, undefined);
          assert.equal(event.extendedProperties.private.brAInOperation, event.id);
          calendarRecord = { ...event, status: 'confirmed', organizer: { self: true }, etag: '"event-av-etag"',
            htmlLink: 'https://calendar.google.com/calendar/event?eid=synthetic-event-av' };
          return Response.json(calendarRecord);
        }
        assert.equal(method, 'GET');
        assert.equal(url.pathname, `${calendarPath}/${calendarRecord?.id}`);
        return Response.json(calendarRecord);
      }
      assert.equal(url.origin, 'https://api.telegram.org');
      assert.equal(url.search + url.hash + url.username + url.password, '');
      assert.equal(method, 'POST');
      if (url.pathname === `/bot${botToken}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
      assert.equal(url.pathname, `/bot${botToken}/sendMessage`);
      const payload = JSON.parse(init.body);
      const chatId = String(payload.chat_id);
      assert.ok(participants.some(({ senderId }) => senderId === chatId));
      outbound.push(payload);
      return Response.json({ ok: true, result: { message_id: 7000 + outbound.length, chat: { id: Number(chatId), type: 'private' } } });
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  worker = import('../dist/src/worker.js').catch((error) => { failure = error; });

  const explicit = await send(owner, '/event-search av | Almaty');
  const natural = await send(owner, 'Найди звук и свет для мероприятия в Алматы', { language: 'ru' });
  assert.ok(explicit.text.startsWith('Event AV equipment and crew · Almaty\n'), explicit.text);
  assert.ok(natural.text.startsWith('Звук, свет и экраны для мероприятия · Almaty\n'), natural.text);
  const otherCity = await send(owner, '/event-search av | Astana');
  assert.deepEqual(await briefs.list(owner), [], 'Search cannot create any event draft.');
  if (supplierDirectory) await publishAndDiscover();

  const creation = await send(owner, `/event-brief ${schedule} ${privateBudget} ${briefFields} | av`);
  const briefId = commandId(creation, 'event-show');
  const shortlist = await send(owner, `/event-find ${briefId}`);
  const saved = await briefs.get(owner, briefId);
  assert.equal(saved.role, 'av');
  assert.equal(saved.leads.length, reviewedProviders.length);
  assert.ok(saved.leads.every(({ role, city, sourceKind }) => role === 'av' && city === 'Almaty' && sourceKind === 'portfolio'));
  for (const { id, service, contact } of reviewedProviders) {
    assert.equal(saved.leads.find((lead) => lead.id === id)?.sourceUrl, service);
    for (const reply of [explicit, natural, shortlist]) {
      assert.ok(reply.text.includes(service) && reply.text.includes(contact), `Missing AV provider evidence in ${reply.text}`);
    }
    assert.ok(!otherCity.text.includes(service) && !otherCity.text.includes(contact));
  }
  for (const reply of [explicit, natural, shortlist]) {
    assert.ok(reply.text.match(/https:\/\/\S+/gu)?.length >= saved.leads.length * 2, 'Expected each portfolio plus its official contact.');
    assert.ok(knownOtherSources.every((source) => !reply.text.includes(source)));
  }
  assert.match(otherCity.text, /no recently reviewed leads for this service in this city/iu);
  await send(owner, `/event-edit ${briefId} ${schedule} ${privateBudget} ${briefFields} | photographer`);
  await send(owner, `/event-find ${briefId}`);
  assert.deepEqual(await briefs.get(owner, briefId), saved, 'A cross-role edit or repeated search cannot alter the AV brief.');

  const [firstProvider, secondProvider] = reviewedProviders;
  if (supplierDirectory) {
    for (const { name, url } of publishedProviders) {
      assert.ok(!shortlist.text.includes(url), 'Search listings require an explicit owner link to enter a brief.');
      const linked = await send(owner, `/event-link ${briefId} | ${name} | ${url}`);
      assert.match(linked.text, /Provider link added/u);
    }
  }
  const chosenBrief = await briefs.get(owner, briefId);
  const [firstLead, secondLead] = supplierDirectory
    ? publishedProviders.map(({ name, url }) => {
      const lead = chosenBrief.leads.find(({ sourceUrl }) => sourceUrl === url);
      assert.ok(lead);
      assert.equal(lead.name, name);
      assert.equal(lead.sourceKind, 'owner');
      return lead;
    })
    : [firstProvider, secondProvider].map((provider) => saved.leads.find(({ id }) => id === provider.id));
  const firstContactUrl = supplierDirectory ? undefined : firstProvider.contact;
  const secondContactUrl = supplierDirectory ? undefined : secondProvider.contact;
  const draft = await send(owner, `/event-request ${briefId} ${firstLead.id}`);
  assert.ok(draft.text.includes(firstLead.name) && draft.text.includes(deliverables));
  if (firstContactUrl) assert.ok(draft.text.includes(firstContactUrl));
  else assert.doesNotMatch(draft.text, /Official contact page/u);
  assert.match(draft.text, /Can you provide event AV equipment and technical support in Almaty\?/u);
  assert.match(draft.text, /equipment.*delivery.*setup.*teardown.*crew/iu);
  assert.doesNotMatch(draft.text, /available to (?:film|photograph) an event/u);
  assert.ok(!draft.text.includes(privateBudget) && !draft.text.includes(privateTitle));
  assert.deepEqual(await briefs.get(owner, briefId), chosenBrief, 'Drafting must not write to the brief.');
  const first = await connectSupplier(briefId, firstLead, suppliers[0], firstContactUrl);
  const second = await connectSupplier(briefId, secondLead, suppliers[1], secondContactUrl);
  const firstQuoteId = await reviewQuote(briefId, first, 180000);
  const secondQuoteId = await reviewQuote(briefId, second, 205000);
  const comparison = await send(owner, `/event-quotes ${briefId}`);
  for (const expected of [firstLead.name, secondLead.name, '180,000', '205,000', firstQuoteId, secondQuoteId]) {
    assert.ok(comparison.text.includes(expected), comparison.text);
  }
  assert.equal(calendarCalls.length, 0);

  const connect = await send(owner, '/google');
  const authorization = new URL(connect.text.split('\n').at(-1));
  const onboarding = configuredGoogleOnboarding(pool, key);
  const grant = await onboarding.complete({ state: authorization.searchParams.get('state'), code: 'av-fixture-code' },
    (who) => who.provider === 'telegram' && who.accountId === accountId && who.senderId === owner.senderId);
  assert.equal(grant.kind, 'fresh');
  await send(owner, { data: `gc:${grant.confirmationCode}` });

  const beforeCounters = outbound.length;
  const tooHigh = await send(owner, `/event-counter ${first.contactId} ${firstQuoteId} 360000`);
  assert.match(tooHigh.text, /exceeds the approved budget/u);
  assert.equal(tooHigh.reply_markup, undefined);
  const counterPreview = await send(owner, `/event-counter ${first.contactId} ${firstQuoteId} 175000`);
  assert.equal(outbound.length, beforeCounters + 2, 'Counter preparation cannot message suppliers.');
  const counterApproval = button(counterPreview, 'ss:');
  await send(owner, counterApproval, { recipients: [first.supplier.senderId] });
  await send(owner, counterApproval);
  assert.equal(calendarCalls.length, 0);

  const offer = await send(owner, `/event-book ${second.contactId} ${secondQuoteId}`);
  assert.ok(offer.text.includes(secondLead.name) && !offer.text.includes(firstLead.name));
  const bookingApproval = button(offer, 'bo:');
  const bookingId = bookingApproval.data.slice(3);
  const beforeBookingDispatch = outbound.length;
  await send(outsider, bookingApproval);
  await send(owner, bookingApproval, { recipients: [second.supplier.senderId] });
  const supplierOffer = outbound.slice(beforeBookingDispatch).find(({ chat_id }) => String(chat_id) === second.supplier.senderId);
  assert.ok(supplierOffer.text.includes(deliverables));
  assert.equal(calendarCalls.length, 0);
  const bookingReview = await send(second.supplier, button(supplierOffer, 'bv:'));
  assert.equal(calendarCalls.length, 0, 'Calendar is only checked after supplier acceptance.');
  const supplierApproval = button(bookingReview, 'ba:');
  const beforeBookingReceipt = outbound.length;
  await send(second.supplier, supplierApproval, { recipients: [owner.senderId] });
  const ownerReceipt = outbound.slice(beforeBookingReceipt).find(({ chat_id }) => String(chat_id) === owner.senderId);
  assert.match(ownerReceipt.text, /The private Calendar event is verified/u);
  assert.ok(ownerReceipt.text.includes(`/event-booking ${bookingId}`));
  await send(second.supplier, supplierApproval);
  const status = await send(owner, `/event-booking ${bookingId}`);
  assert.match(status.text, /Google Calendar verified/u);
  const booking = await bookings.get(owner, bookingId);
  assert.equal(booking.state, 'confirmed');
  assert.equal(booking.calendarState, 'verified');
  assert.equal(booking.quoteId, secondQuoteId);
  assert.equal(booking.calendar.id, calendarRecord.id);
  assert.equal(Date.parse(calendarRecord.start.dateTime), Date.parse(`${eventDay}T13:00:00+05:00`));
  assert.equal(Date.parse(calendarRecord.end.dateTime), Date.parse(`${eventDay}T15:00:00+05:00`));
  assert.equal(calendarCalls.filter(({ method }) => method === 'POST').length, 1);
  assert.ok(calendarCalls.some(({ method, path }) => method === 'GET' && path === `${calendarPath}/${calendarRecord.id}`));

  if (supplierDirectory) {
    const before = await discoverySnapshot();
    const beforeBrief = await briefs.get(owner, briefId);
    const beforeContact = await supplierContacts.get(owner, second.contactId);
    assert.equal(beforeContact.state, 'bound');
    assert.equal(beforeContact.leadId, secondLead.id);
    assert.match((await send(second.supplier, '/provider-unlist')).text, /Provider listing removed/u);
    const results = await send(owner, '/event-search av | Almaty');
    assert.ok(results.text.includes(firstLead.name) && results.text.includes(firstLead.sourceUrl));
    assert.ok(!results.text.includes(secondLead.name) && !results.text.includes(secondLead.sourceUrl));
    assert.deepEqual(await briefs.get(owner, briefId), beforeBrief, 'An owner-linked source stays with the private brief.');
    assert.deepEqual(await supplierContacts.get(owner, second.contactId), beforeContact);
    assert.deepEqual(await bookings.get(owner, bookingId), booking);
    assert.deepEqual(await discoverySnapshot(), before, 'Removing a listing does not change the existing booking.');
    await finishDirectoryOrder(booking, second.supplier);
  }

  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, telegram: 'simulated', calendar: 'simulated',
    explicitAndNaturalAvSearch: true, officialContacts: saved.leads.length, otherCityAndRolesExcluded: true,
    crossRoleBriefEditDenied: true, roleAwarePrivateDraft: true, separateOptInIntroduction: true,
    supplierRequests: 2, consentBindingAndApprovalRequired: true, structuredQuotesCompared: 2,
    oneApprovedCounteroffer: true, overBudgetCounterBlocked: true, onePrivateCalendarBookingVerified: true,
    ownerBookingReceiptExactlyOnce: true, externalProviderRequests: 0,
    ...(supplierDirectory ? { supplierDirectoryPublished: true, directorySearchReadOnly: true,
      naturalAstanaDirectorySearch: true, publishedLinksUsedForBooking: true, unlistScopedToDiscovery: true,
      publishedDirectoryOrderCompleted: true } : {}) }));
} finally {
  try {
    if (worker) {
      process.emit('SIGTERM');
      await worker;
    }
  } finally {
    globalThis.fetch = originalFetch;
    await pool.end();
  }
}
