import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { EventProviderListings } from '../dist/src/event-provider-listings.js';
import { GOOGLE_SCOPES, GoogleOnboarding } from '../dist/src/google-oauth.js';
import { Inbox } from '../dist/src/inbox.js';
import { PilotEnrollmentStore } from '../dist/src/pilot-enrollment.js';
import { SecondBrain } from '../dist/src/second-brain.js';
import { SubscriptionAccess } from '../dist/src/subscriptions.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';
import { privacySubject } from '../dist/src/telegram-privacy.js';

const database = new URL(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.equal(database.protocol, 'postgresql:');
assert.equal(database.host, '127.0.0.1:55226');
assert.equal(database.username, 'qa_enroll');
assert.equal(database.pathname, '/brain_enroll');
assert.equal(database.search + database.hash, '');

const accountId = 'pilot-enrollment-fixture-' + randomUUID();
const founder = '7691';
const invitee = '7692';
const outsider = '7693';
const second = '7694';
const key = randomBytes(32);
const token = '99326:fixture';
const googleOptions = { clientId: 'fixture-client', clientSecret: 'fixture-only',
  redirectUri: 'http://127.0.0.1:3000/oauth/google/callback' };
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const subscriptions = new SubscriptionAccess(pool, key, (identity) => identity.senderId === founder);
const enrollment = new PilotEnrollmentStore(pool, key, subscriptions);
const notes = new SecondBrain(pool, key);
const providerListings = new EventProviderListings(pool, key);
const identity = (senderId) => ({ provider: 'telegram', accountId, senderId });
const subject = (senderId, botAccount = accountId) => privacySubject(key, 'telegram', botAccount, senderId);
const replies = [];
let sequence = 0;
let worker;
let failed;
let rejectReply = false;
const oldestDay = (Math.floor(Date.now() / 86_400_000) - 8) * 86_400 + 43_200;
const runAccessCli = promisify(execFile);
async function accessCli(...args) {
  const { stdout } = await runAccessCli(process.execPath, ['dist/src/manage-access.js', 'telegram', ...args]);
  return stdout;
}

function telegramEvent(sender, input, { date = Math.floor(Date.now() / 1000), updateId = ++sequence,
  botAccount = accountId, botId = '99326' } = {}) {
  const id = Number(sender);
  const from = { id };
  const chat = { id, type: 'private' };
  const update = typeof input === 'string' || input.forwarded
    ? { message: { chat, from, date,
      ...(typeof input === 'string' ? { text: input } : { text: input.forwarded, forward_origin: {} }) } }
    : { callback_query: { from, message: { chat }, id: `fixture-${updateId}`, data: input.data } };
  const event = parseTelegramUpdate({ update_id: updateId, ...update }, botAccount, botId);
  assert.ok(event);
  return event;
}

async function send(sender, input, { date, updateId, accepted = true } = {}) {
  const event = telegramEvent(sender, input, { date, updateId });
  const before = replies.length;
  await inbox.enqueue(event);
  for (let attempt = 0; attempt < 120; attempt++) {
    if (failed) throw failed;
    const { rows: [job] } = await pool.query(`SELECT sealed_event IS NULL AS complete, attempts, reply_accepted_at
      FROM ingress_inbox WHERE account_id = $1 AND event_id = $2`, [accountId, event.eventId]);
    if (job?.complete) {
      assert.equal(job.attempts, 1);
      assert.equal(Boolean(job.reply_accepted_at), accepted);
      assert.equal(replies.length, before + Number(accepted));
      if (accepted) {
        assert.equal(String(replies[before].chat_id), sender);
        return replies[before];
      }
      return;
    }
    await delay(100);
  }
  assert.fail('Worker did not finish fixture event ' + event.eventId);
}

const button = (reply, prefix) => {
  const result = reply.reply_markup?.inline_keyboard.flat().find(({ callback_data }) => callback_data.startsWith(prefix));
  assert.ok(result);
  return { data: result.callback_data };
};
const report = async (cohort) => (await enrollment.report(accountId)).find((row) => row.cohort === cohort);
const counts = (row) => [row.invited, row.joined, row.activated, row.repeatUsers];

async function bindFixtureGoogle(senderId) {
  const google = new GoogleOnboarding(pool, key, googleOptions, async (input, init) => {
    assert.equal(String(input), 'https://oauth2.googleapis.com/token');
    assert.equal(new URLSearchParams(init.body).get('grant_type'), 'authorization_code');
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh',
      token_type: 'Bearer', expires_in: 3600, scope: GOOGLE_SCOPES.join(' ') });
  });
  const owner = identity(senderId);
  const start = await google.begin(owner);
  assert.equal(start.kind, 'authorize');
  const state = new URL(start.url).searchParams.get('state');
  const completed = await google.complete({ state, code: 'fixture-code' }, (candidate) =>
    subscriptions.isActive({ ...candidate, provider: 'telegram' }));
  await google.confirm(owner, completed.confirmationCode);
}

async function rehearsalState() {
  const { rows: [state] } = await pool.query(`
    SELECT
      (SELECT count(*) FROM google_connections) AS bindings,
      (SELECT count(*) FROM google_oauth_links) AS links,
      (SELECT count(*) FROM google_creates) AS google_writes,
      (SELECT count(*) FROM notion_actions) AS actions,
      (SELECT count(*) FROM second_brain_notes) AS notes,
      (SELECT count(*) FROM one_off_reminders) AS reminders,
      (SELECT count(*) FROM pilot_activity_days) AS activity_days,
      (SELECT count(*) FROM pilot_invitations) AS invitations,
      (SELECT count(*) FROM event_sourcing_briefs) AS briefs,
      (SELECT count(*) FROM event_supplier_contacts) AS contacts,
      (SELECT count(*) FROM event_bookings) AS bookings
  `);
  return state;
}

const astanaVideoSearch = '/event-search videographer | Astana';
const sampleListing = { role: 'videographer', city: 'Astana', name: 'Expo Sample Studio',
  sourceUrl: 'https://example.com/expo-sample-portfolio' };
const erasureListing = { ...sampleListing, name: 'Expo Erasure Studio', sourceUrl: 'https://example.com/erasure-portfolio' };
const foreignListing = { ...sampleListing, name: 'Foreign Pilot Studio', sourceUrl: 'https://example.com/foreign-portfolio' };
const foreignAccount = `${accountId}-foreign`;
const publish = ({ role, city, name, sourceUrl }) => `/provider-publish ${role} | ${city} | ${name} | ${sourceUrl}`;

async function listingRow(sender, botAccount = accountId) {
  const { rows: [row] } = await pool.query(`
    SELECT sealed_payload FROM event_provider_listings WHERE owner_subject_key = $1
  `, [subject(sender, botAccount)]);
  return row;
}

function excludesListing(reply, { name, sourceUrl }) {
  assert.ok(!reply.text.includes(name) && !reply.text.includes(sourceUrl));
}

async function verifyProviderDiscovery() {
  const unchanged = await rehearsalState();
  const publication = publish(sampleListing);
  assert.match((await send(outsider, publication)).text, /Publishing a provider listing requires active brAIn access\./u);
  assert.match((await send(outsider, '/provider-listing')).text, /No provider listing is published\./u);
  assert.equal(await listingRow(outsider), undefined);
  assert.match((await send(second, { forwarded: publication })).text, /Send the provider listing command directly in your private chat/u);
  assert.equal(await listingRow(second), undefined);

  const foreignEvent = telegramEvent(invitee, publish(foreignListing), { botAccount: foreignAccount, botId: '99327', updateId: 1 });
  assert.equal(await providerListings.write(foreignEvent, foreignListing, async () => {}), 'published');
  assert.ok((await listingRow(invitee, foreignAccount)).sealed_payload);

  // Telegram message times have second precision. A delayed earlier update must lose to the higher update ID.
  const date = Math.floor(Date.now() / 1000);
  const updateId = ++sequence;
  const delayedUpdateId = ++sequence;
  const published = await send(second, publication, { date, updateId });
  assert.match(published.text, /Provider listing published for 30 days\./u);
  const own = await send(second, '/provider-listing');
  assert.match(own.text, /Provider listing active\./u);
  assert.ok(own.text.includes(sampleListing.name) && own.text.includes(sampleListing.sourceUrl));
  assert.ok((await listingRow(second)).sealed_payload);

  const search = await send(founder, astanaVideoSearch);
  assert.ok(search.text.includes(sampleListing.name) && search.text.includes(sampleListing.sourceUrl));
  assert.match(search.text, /Listings published by providers/u);
  assert.match(search.text, /Contact requires separate consent/u);
  assert.doesNotMatch(search.text, /Official contact page|Public portfolio reviewed/u);
  assert.doesNotMatch(search.text, /\b(?:7691|7692|7693|7694|99326|99327)\b/u);
  assert.ok(!search.text.includes(subject(second)));
  assert.equal(search.parse_mode, undefined);
  assert.equal(search.entities, undefined);
  assert.equal(search.reply_markup, undefined);
  assert.equal(search.link_preview_options?.is_disabled, true);
  excludesListing(search, foreignListing);
  const cityAlias = await send(founder, '/event-search videographer | Астана');
  assert.ok(cityAlias.text.includes(sampleListing.name) && cityAlias.text.includes(sampleListing.sourceUrl));
  for (const phrase of ['Найди видеографа в Астане', 'Find me an event videographer in Astana', 'Астанада видеограф тауып бер']) {
    const natural = await send(founder, phrase);
    assert.ok(natural.text.includes(sampleListing.name) && natural.text.includes(sampleListing.sourceUrl), phrase);
    excludesListing(natural, foreignListing);
  }
  excludesListing(await send(founder, 'Find me an event videographer in Shymkent'), sampleListing);
  excludesListing(await send(founder, 'Find me an event photographer in Astana'), sampleListing);
  excludesListing(await send(founder, '/event-search photographer | Astana'), sampleListing);
  excludesListing(await send(founder, '/event-search videographer | Almaty'), sampleListing);
  excludesListing(await send(outsider, astanaVideoSearch), sampleListing);

  await subscriptions.set(identity(second), false);
  excludesListing(await send(founder, astanaVideoSearch), sampleListing);
  assert.ok((await send(second, '/provider-listing')).text.includes(sampleListing.name));
  assert.match((await send(second, '/provider-unlist', { date })).text, /Provider listing removed\./u);
  assert.equal((await listingRow(second)).sealed_payload, null);
  await subscriptions.set(identity(second), true);
  assert.match((await send(second, publication, { date, updateId: delayedUpdateId })).text,
    /This listing change is no longer current\./u);

  const original = telegramEvent(second, publication, { date, updateId });
  await inbox.enqueue(original);
  const { rows: [replay] } = await pool.query(`
    SELECT sealed_event, attempts FROM ingress_inbox WHERE account_id = $1 AND event_id = $2
  `, [accountId, original.eventId]);
  assert.deepEqual(replay, { sealed_event: null, attempts: 1 });
  assert.equal((await listingRow(second)).sealed_payload, null);
  excludesListing(await send(founder, astanaVideoSearch), sampleListing);

  assert.match((await send(second, publication)).text, /Provider listing published for 30 days\./u);
  const expired = await pool.query(`
    UPDATE event_provider_listings SET expires_at = statement_timestamp() - interval '1 second'
    WHERE owner_subject_key = $1 AND sealed_payload IS NOT NULL
  `, [subject(second)]);
  assert.equal(expired.rowCount, 1);
  excludesListing(await send(founder, astanaVideoSearch), sampleListing);
  assert.match((await send(second, '/provider-listing')).text, /No provider listing is published\./u);
  assert.deepEqual(await rehearsalState(), unchanged);

  assert.match((await send(invitee, publish(erasureListing))).text, /Provider listing published for 30 days\./u);
  assert.ok((await listingRow(invitee)).sealed_payload);
  const beforeErasure = await send(founder, astanaVideoSearch);
  assert.ok(beforeErasure.text.includes(erasureListing.name) && beforeErasure.text.includes(erasureListing.sourceUrl));
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_ACCOUNT_ID: accountId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: founder,
    TELEGRAM_BOT_USERNAME: 'fixture_pilot_bot',
    TELEGRAM_WORKSPACES_JSON: '{}', GEMINI_API_KEY: 'fixture-only', GEMINI_MODEL: 'gemini-fixture',
    GOOGLE_OAUTH_CLIENT_ID: googleOptions.clientId, GOOGLE_OAUTH_CLIENT_SECRET: googleOptions.clientSecret,
    GOOGLE_OAUTH_REDIRECT_URI: googleOptions.redirectUri });

  const retired = await enrollment.issue(identity(invitee), 'founder');
  const [link] = (await accessCli(invitee, 'invite', 'founder')).trim().split(/\r?\n/u);
  const invite = new URL(link);
  assert.equal(invite.origin + invite.pathname, 'https://t.me/fixture_pilot_bot');
  const payload = invite.searchParams.get('start');
  assert.match(payload, /^pilot_[\w-]{32}$/u);
  const another = await enrollment.issue(identity(second), 'professor');
  assert.ok(retired && another);
  assert.notEqual(payload, `pilot_${retired.token}`);
  assert.deepEqual(counts(await report('founder')), [1, 0, 0, 0]);

  globalThis.fetch = async (input, init) => {
    const { origin, pathname } = new URL(input);
    try {
      assert.equal(origin, 'https://api.telegram.org', 'Fixture prohibits model and live provider calls.');
      if (pathname === `/bot${token}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
      assert.equal(pathname, `/bot${token}/sendMessage`);
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      if (rejectReply) return Response.json({ ok: false, error_code: 403 }, { status: 403 });
      replies.push(body);
      return Response.json({ ok: true, result: { message_id: replies.length } });
    } catch (error) {
      failed = error;
      throw error;
    }
  };
  worker = import('../dist/src/worker.js').catch((error) => { failed = error; });

  const start = `/start ${payload}`;
  for (const denied of [await send(invitee, `/start pilot_${retired.token}`), await send(outsider, start),
    await send(invitee, { forwarded: start })]) assert.equal(denied.reply_markup, undefined);
  const preview = await send(invitee, start);
  const consent = button(preview, 'pi:');
  assert.equal(await subscriptions.isActive(identity(invitee)), false);
  assert.equal((await send(outsider, consent)).reply_markup, undefined);
  assert.equal(await subscriptions.isActive(identity(outsider)), false);
  const welcome = await send(invitee, consent);
  assert.match(welcome.text, /\/google/u);
  assert.match(welcome.text, /\/expo\b/u);
  assert.equal(await subscriptions.isActive(identity(invitee)), true);
  await send(invitee, consent);
  assert.deepEqual(counts(await report('founder')), [1, 1, 0, 0]);
  await send(invitee, '/notes');
  assert.deepEqual(counts(await report('founder')), [1, 1, 0, 0]);

  // Advance the fixture's enrollment age without waiting for a real second week.
  await pool.query(`UPDATE pilot_invitations SET issued_at = statement_timestamp() - interval '12 days',
    expires_at = statement_timestamp() - interval '9 days', redeemed_at = statement_timestamp() - interval '10 days'
    WHERE account_id = $1 AND target_subject_key = $2`, [accountId, subject(invitee)]);
  await send(invitee, '/note verbatim Expo fixture earlier week', { date: oldestDay });
  await send(invitee, '/note verbatim Second write on same day', { date: oldestDay + 1 });
  assert.deepEqual(counts(await report('founder')), [1, 1, 1, 0]);
  await send(invitee, '/note verbatim Expo fixture current week');
  assert.deepEqual(counts(await report('founder')), [1, 1, 1, 1]);
  const operatorReport = JSON.parse(await accessCli('report'));
  assert.deepEqual(operatorReport, await enrollment.report(accountId));
  assert.deepEqual(Object.keys(operatorReport[0]).sort(), ['activated', 'cohort', 'firstInviteDay', 'invited', 'joined', 'repeatUsers']);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM pilot_activity_days WHERE account_id=$1', [accountId])).rows[0].count, 2);

  await send(second, button(await send(second, `/start pilot_${another.token}`), 'pi:'));
  await delay(1_200); // Telegram text dates have second precision.
  rejectReply = true;
  await send(second, '/note verbatim Saved even though the reply was rejected', { accepted: false });
  rejectReply = false;
  assert.equal((await notes.recall(subject(second))).length, 1);
  assert.deepEqual(counts(await report('professor')), [1, 1, 0, 0]);

  await bindFixtureGoogle(invitee);
  const draft = {
    title: 'Synthetic voice fixture',
    mode: 'clean',
    format: 'audio',
    source: 'Айдана жұма күні просила send three slides, если успеем.',
    transcript: 'Эм, Айдана жұма күні просила send three slides, если успеем.',
    body: 'Айдана жұма күні просила send three slides, если успеем.',
    tags: ['Айдана', 'slides'],
  };
  const voice = await notes.create(subject(invitee), randomUUID(), draft);
  const archived = await notes.create(subject(invitee), randomUUID(), draft);
  await notes.update(subject(invitee), archived.id, { status: 'cancelled' });
  const beforeRehearsal = await rehearsalState();

  const unbound = (await send(founder, '/expo')).text;
  const bound = (await send(invitee, '/expo@fixture_pilot_bot')).text;
  assert.match(unbound, /\/note-style clean/u);
  assert.match(unbound, /\/google\b/u);
  assert.match(unbound, /(?:computer|localhost)/iu);
  assert.match(bound, /\/note-style clean/u);
  assert.match(bound, /Google connection is saved/u);
  assert.notEqual(bound, unbound);

  const checked = await send(invitee, `/expo ${voice.id}`);
  assert.ok(checked.text.includes(`/note-show ${voice.id}`));
  assert.ok(checked.text.includes(`/note-original ${voice.id}`));
  assert.ok(checked.text.includes(`/note-work ${voice.id}`));
  assert.match(checked.text, /Voice note · clean · Tags 2\nTranscript saved/u);
  assert.ok(!checked.text.includes(draft.transcript) && !checked.text.includes(draft.body));
  assert.equal(checked.reply_markup, undefined);
  assert.ok((await send(invitee, `/note-original ${voice.id}`)).text.includes(draft.transcript));

  const missing = (await send(invitee, `/expo ${randomUUID()}`)).text;
  assert.equal((await send(founder, `/expo ${voice.id}`)).text, missing);
  assert.equal((await send(invitee, `/expo ${archived.id}`)).text, missing);
  assert.doesNotMatch(missing, /\/note-(?:original|show|work)\b/u);
  const forwarded = (await send(invitee, { forwarded: `/expo ${voice.id}` })).text;
  assert.doesNotMatch(forwarded, /\/note-(?:original|show|work|style)\b/u);
  assert.ok(!forwarded.includes(voice.id));
  assert.deepEqual(await rehearsalState(), beforeRehearsal);
  assert.deepEqual(await notes.get(subject(invitee), voice.id), voice);

  await verifyProviderDiscovery();
  await subscriptions.set(identity(invitee), false);
  const revoked = (await send(invitee, `/expo ${voice.id}`)).text;
  assert.doesNotMatch(revoked, /\/note-(?:original|show|work)\b/u);
  assert.ok(!revoked.includes(voice.id));
  await send(invitee, consent);
  assert.equal(await subscriptions.isActive(identity(invitee)), false);
  const erasure = button(await send(invitee, '/delete-my-data'), 'erase:');
  await send(invitee, erasure);
  assert.equal(await listingRow(invitee), undefined);
  assert.ok((await listingRow(invitee, foreignAccount)).sealed_payload);
  const afterErasure = await send(founder, astanaVideoSearch);
  excludesListing(afterErasure, erasureListing);
  excludesListing(afterErasure, foreignListing);
  assert.deepEqual(counts(await report('founder')), [0, 0, 0, 0]);
  assert.deepEqual(counts(await report('professor')), [1, 1, 0, 0]);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM pilot_activity_days WHERE account_id=$1', [accountId])).rows[0].count, 0);
  console.log(JSON.stringify({ normalTelegramWorker: true, telegram: 'simulated', postgres: 'real disposable',
    operatorIssueAndReport: true,
    targetedConsent: true, rotatedAndForeignDenied: true, acceptedActionCounted: true, weekRepeatCounted: true,
    unacceptedReplyIgnored: true, revokedReplayDenied: true, erasureAndIsolation: true,
    expo: { googleBindingOwnerScoped: true, syntheticVoiceSource: true, forwardedAndRevokedDenied: true,
      archivedAndForeignIndistinguishableFromMissing: true, readOnly: true },
    providerDirectory: { activePrivatePublication: true, cityRoleAndBotScoped: true, naturalCityRoleSearch: true,
      plainTextWithNoLinkPreview: true, expiredHidden: true,
      revokedAndForwardedDenied: true, inactiveOwnerCanUnlist: true, delayedAndDuplicateUpdatesIgnored: true,
      erasedWithoutAffectingOtherBot: true, noOutreachOrBriefWrites: true } }));
} finally {
  if (worker) {
    process.emit('SIGTERM');
    await worker;
  }
  await pool.end();
}
