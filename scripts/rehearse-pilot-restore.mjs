import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { EventBookingStore } from '../dist/src/event-booking-store.js';
import { quoteScopeKey } from '../dist/src/event-quote-terms.js';
import { EventSourcingStore } from '../dist/src/event-sourcing-store.js';
import { EventSupplierStore } from '../dist/src/event-supplier-store.js';

const flags = process.argv.slice(2);
assert.ok(!flags.length || (flags.length === 1 && flags[0] === '--booking-alerts'),
  'Usage: node scripts/rehearse-pilot-restore.mjs [--booking-alerts]');
const includeBookingAlerts = flags.length === 1;
const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = new URL('../.runtime/', import.meta.url);
await mkdir(scratch, { recursive: true });
const folder = await mkdtemp(fileURLToPath(new URL('pilot-restore-', scratch)));
const runId = randomBytes(6).toString('hex');
const accountId = 'restore-fixture-' + runId;
const label = 'brain.restore.fixtures=' + runId;
const key = randomBytes(32).toString('base64');
const password = randomBytes(24).toString('hex');
const user = 608001;
const token = '99128:fixture';
const liveProcesses = [];
const originalFetch = globalThis.fetch;
const previousEnvironment = { ...process.env };
const nodes = [];
const issuePushHeading = 'Your supplier reported an issue with the booking.';
const privateRetryReport = 'Fixture private briefing needs another verification.';
let issueAlerts;
let onDestination = false;
const issuePushes = [];

function execute(program, args, options = {}) {
  const result = spawnSync(program, args, { cwd: root, windowsHide: true, encoding: 'utf8',
    timeout: 45_000, ...options });
  if (result.error) throw result.error;
  return result;
}
function docker(...args) {
  const result = execute('docker', args);
  assert.equal(result.status, 0, `Disposable Docker command failed (${args[0]}): ${result.stderr}`);
  return result.stdout.trim();
}
async function localPort() {
  const server = createServer();
  try {
    return await new Promise((resolve, reject) => {
      server.once('error', reject).listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}
async function until(label, action) {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const result = await action();
    if (result) return result;
    if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + label);
    await delay(100);
  }
}
async function cluster(role) {
  const name = 'brain-pg-restore-qa-' + runId + '-' + role;
  const volume = name + '-data';
  const port = await localPort();
  const node = { name, volume, port };
  docker('volume', 'create', '--label', label, volume);
  nodes.push(node);
  docker('run', '--detach', '--rm', '--name', name, '--label', label, '--publish', '127.0.0.1:' + port + ':5432',
    '--mount', 'type=volume,src=' + volume + ',dst=/var/lib/postgresql/data',
    '--env', 'POSTGRES_USER=restore_qa', '--env', 'POSTGRES_DB=brain', '--env', 'POSTGRES_PASSWORD=' + password, 'postgres:17-alpine');
  await until('PostgreSQL', () => execute('docker', ['exec', name, 'pg_isready',
    '-h', '127.0.0.1', '-U', 'restore_qa', '-d', 'brain']).status === 0);
  return node;
}
const databaseUrl = (cluster, database = 'brain') =>
  `postgresql://restore_qa:${password}@127.0.0.1:${cluster.port}/${database}`;
function applicationEnv(database) {
  const base = Object.fromEntries(Object.entries(previousEnvironment).filter(([name]) =>
    /^(?:path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir|home)$/iu.test(name)));
  return { ...base, DATABASE_URL: database, TELEGRAM_ACCOUNT_ID: accountId, INBOX_ENCRYPTION_KEY: key,
    TELEGRAM_BOT_TOKEN: token, TELEGRAM_ACTIVE_USER_IDS: String(user),
    TELEGRAM_WORKSPACES_JSON: '{}', GEMINI_API_KEY: 'fixture-direct-note-only' };
}
function cli(database, args, expected = 0) {
  const result = execute(process.execPath, ['dist/src/privacy-restore-cli.js', ...args], { env: applicationEnv(database) });
  assert.equal(result.status, expected, `Unexpected ${args[0]} result: ${result.stdout} ${result.stderr}`);
  return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}
function migrate(database) {
  const result = execute(process.execPath, ['dist/src/migrate.js'], { env: applicationEnv(database) });
  assert.equal(result.status, 0, result.stderr);
}
async function query(database, sql, parameters) {
  const pool = new pg.Pool({ connectionString: database });
  try { return (await pool.query(sql, parameters)).rows; }
  finally { await pool.end(); }
}
function dump(source, filename) {
  const remote = '/tmp/' + filename;
  docker('exec', source.name, 'pg_dump', '-U', 'restore_qa', '-d', 'brain', '--format=custom', '--file=' + remote);
  docker('cp', source.name + ':' + remote, folder + '/' + filename);
}
function restore(target, database, filename) {
  const remote = '/tmp/' + filename;
  docker('cp', folder + '/' + filename, target.name + ':' + remote);
  docker('exec', target.name, 'pg_restore', '-U', 'restore_qa', '-d', database,
    '--single-transaction', '--exit-on-error', '--no-owner', remote);
}

function assertGated(database, role) {
  const guarded = `globalThis.fetch = () => { throw new Error('Outside fixture'); }; await import('./dist/src/${role}.js');`;
  const result = execute(process.execPath, ['--input-type=module', '-e', guarded], { env: applicationEnv(database) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Privacy restore hold is active/u);
}

const issueAlertsConsent = async (database, id) => (await query(database,
  'SELECT enabled, consent_id FROM event_booking_issue_alert_preferences WHERE booking_id = $1', [id]))[0];
const issueAlertsOutbox = (database, id) => query(database, `SELECT issue_id, consent_id, state, attempts, message_id, next_attempt_at
  FROM event_booking_issue_alerts WHERE booking_id = $1 ORDER BY issue_id`, [id]);
const issueAlertHeartbeat = async (database) => (await query(database, `SELECT observed_at, loop_errors
  FROM pilot_heartbeats WHERE account_id = $1 AND component = 'reminders'`, [accountId]))[0];

async function stageBookingIssueAlerts(database, source) {
  const pool = new pg.Pool({ connectionString: database });
  const secret = Buffer.from(key, 'base64');
  const owner = { accountId, senderId: String(user) };
  const supplier = { accountId, senderId: String(user + 1) };
  const briefs = new EventSourcingStore(pool, secret);
  const contacts = new EventSupplierStore(pool, secret);
  const bookings = new EventBookingStore(pool, secret);
  const now = Date.now();
  const hour = 3_600_000;
  const at = (hours) => new Date(now + hours * hour).toISOString();
  try {
    const lead = { id: 'fixture-transfer-supplier', name: 'Fixture private supplier', sourceUrl: 'https://example.test',
      sourceKind: 'owner', observedOn: at(0).slice(0, 10) };
    const brief = await briefs.create(owner, 'transfer-brief', {
      title: 'Fixture handoff booking', city: 'Almaty', timezone: 'Asia/Almaty', role: 'photographer',
      start: at(50), end: at(51), replyBy: at(48), budgetKzt: 95_000, deliverables: '20 edited photographs',
    }, at(0));
    assert.ok(brief);
    const scoped = await briefs.addLeads(owner, brief.id, brief.version, [lead]);
    assert.ok(scoped);
    const record = await briefs.recordQuote(owner, scoped.id, scoped.version, 'transfer-quote', {
      leadId: lead.id, amountMinor: 8_200_000, depositMinor: 500_000, coverageMinutes: 60, expiresAt: at(12),
      taxes: 'included', travel: 'included', scope: 'matches', deliverables: scoped.deliverables,
      cancellation: 'Fixture refundable until 48 hours before event', evidence: 'Synthetic quote for transfer',
      evidenceKind: 'owner-pasted',
    }, at(0));
    assert.ok(record);
    const contact = await contacts.create(owner, 'transfer-contact', {
      briefId: record.brief.id, briefVersion: record.brief.version, leadId: lead.id, leadName: lead.name,
      scopeKey: quoteScopeKey(record.brief), capMinor: 9_000_000, limit: 2, expiresAt: new Date(at(24)),
    }, at(0));
    assert.ok(contact);
    const joined = await contacts.join(supplier, contact.token, at(0));
    assert.ok(joined?.code);
    assert.equal((await contacts.bind(owner, contact.id, joined.code))?.recipientId, supplier.senderId);
    const booking = await bookings.prepare(owner, {
      briefId: record.brief.id, briefVersion: record.brief.version, contactId: contact.id,
      recipientId: supplier.senderId, supplierName: lead.name, quoteId: record.quote.id,
      eventTitle: record.brief.title, city: record.brief.city, timezone: record.brief.timezone,
      start: record.brief.start, end: record.brief.end, termsText: 'Fixture one hour and 20 edited photographs.',
      calendarBinding: 'fixture-transfer-only', amountMinor: record.quote.amountMinor, scopeKey: record.quote.scopeKey,
      expiresAt: new Date(at(12)),
    });
    assert.equal(booking?.state, 'preview');
    assert.equal((await bookings.offer(owner, booking.id))?.state, 'offered');
    assert.equal((await bookings.decide(supplier, booking.id, 'accept'))?.state, 'confirmed');
    async function report(name, message) {
      const result = await bookings.reportIssue(supplier, booking.id, 'supplier', message, 'transfer-issue-' + name);
      assert.equal(result?.kind, 'saved');
      return result.issue.id;
    }
    assert.deepEqual(await bookings.issueAlertSettings(owner, booking.id, true), { enabled: true });
    const oldConsent = await issueAlertsConsent(database, booking.id);
    const revoked = await report('revoked', 'Fixture issue under the earlier consent.');
    dump(source, 'older.dump');
    assert.equal((await bookings.issueAlertSettings(owner, booking.id, false))?.enabled, false);
    assert.equal((await bookings.issueAlertSettings(owner, booking.id, true))?.enabled, true);
    const currentConsent = await issueAlertsConsent(database, booking.id);
    assert.notEqual(currentConsent.consent_id, oldConsent.consent_id);
    const closed = await report('closed', 'Fixture issue closed before dispatch.');
    assert.equal(await bookings.resolveIssue(owner, booking.id, closed), 'resolved');
    const sent = await report('sent', 'Fixture issue accepted before handoff.');
    const ambiguous = await report('ambiguous', 'Fixture issue with unknown transport result.');
    const retry = await report('retry', privateRetryReport);
    return { bookingId: booking.id, oldConsent, currentConsent, revoked, closed, sent, ambiguous, retry };
  } finally {
    await pool.end();
  }
}

const updates = [];
const replies = [];
const pollOffsets = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, 'https://api.telegram.org', 'All traffic must stay within the Telegram fixture');
  const body = JSON.parse(init.body);
  switch (url.pathname) {
    case `/bot${token}/getUpdates`: {
      pollOffsets.push(body.offset ?? 0);
      const pending = updates.filter((update) => update.update_id >= (body.offset ?? 0));
      if (!pending.length) await delay(80, undefined, { signal: init.signal });
      return Response.json({ ok: true, result: pending });
    }
    case `/bot${token}/sendMessage`: {
      assert.equal(Number(body.chat_id), user);
      let issueId;
      if (body.text.startsWith(issuePushHeading)) {
        assert.ok(issueAlerts);
        const match = /^Your supplier reported an issue with the booking\.\n\/event-issue-view ([0-9a-f-]{36}) ([0-9a-f-]{36})$/u.exec(body.text);
        assert.equal(match?.[1], issueAlerts.bookingId);
        issueId = match?.[2];
        issuePushes.push({ issueId, onDestination });
        if (!onDestination && issueId === issueAlerts.retry) {
          return Response.json({ ok: false, error_code: 429, description: 'Fixture rate limit',
            parameters: { retry_after: 3600 } }, { status: 429 });
        }
      }
      replies.push(body);
      if (!onDestination && issueId && issueId === issueAlerts?.ambiguous) {
        throw new Error('Fixture lost the response after Telegram accepted the message');
      }
      return Response.json({ ok: true, result: { message_id: replies.length, chat: { id: user, type: 'private' } } });
    }
    case `/bot${token}/answerCallbackQuery`:
      return Response.json({ ok: true, result: true });
    default:
      throw new Error('Unexpected Telegram fixture method');
  }
};

const baseDate = Math.floor(Date.now() / 1000) - 60;
function startRole(role) {
  liveProcesses.push(import(`../dist/src/${role}.js?drill=${randomBytes(6).toString('hex')}`));
}
function start(database, roles) {
  Object.assign(process.env, applicationEnv(database));
  for (const role of roles) startRole(role);
}
async function stop() {
  if (!liveProcesses.length) return;
  process.emit('SIGTERM');
  await Promise.all(liveProcesses.splice(0));
}
const isDelivery = (text) => /^(?:Reminder|Напоминание) ·/u.test(text);
const isBackground = (text) => isDelivery(text) || text.startsWith(issuePushHeading) || text.startsWith('Booking confirmed by the supplier.');
async function chat(input) {
  const marker = replies.length;
  const index = updates.length;
  const message = { from: { id: user }, chat: { id: user, type: 'private' }, date: baseDate + index };
  const update = typeof input === 'string' ? { message: { ...message, text: input } }
    : { callback_query: { id: 'fixture-' + index, from: message.from, message, data: input.data } };
  updates.push({ update_id: 1000 + index, ...update });
  return until('a Telegram worker reply', () => replies.slice(marker).find(({ text }) => !isBackground(text)));
}
function extractId(reply, command) {
  const id = new RegExp(`/${command} ([0-9a-f-]{36})`, 'u').exec(reply.text)?.[1];
  assert.ok(id, `Expected a ${command} link`);
  return id;
}
const scheduledDay = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
const schedule = async (message) => extractId(await chat(`/remind ${scheduledDay} 19:00 ${message}`), 'remind-cancel');
const makeDue = (db, id) => query(db, `UPDATE one_off_reminders SET scheduled_at = clock_timestamp() - interval '1 second',
  next_attempt_at = clock_timestamp() - interval '1 second' WHERE id = $1`, [id]);
const reminderState = async (db, id) => (await query(db, 'SELECT state, attempts FROM one_off_reminders WHERE id = $1', [id]))[0];
const deliveries = (message) => replies.filter(({ text }) => isDelivery(text) && text.includes(message)).length;

let success = false;
try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|NOTION_|GEMINI_|TELEGRAM_|DATABASE_URL$|HTTP_HOST$|PORT$)/u.test(name)) delete process.env[name];
  }
  const source = await cluster('source');
  const target = await cluster('target');
  assert.notEqual(source.volume, target.volume);
  const sourceDb = databaseUrl(source);
  const targetDb = databaseUrl(target);
  const historyDb = databaseUrl(target, 'history');
  migrate(sourceDb);
  const sourceSystem = cli(sourceDb, ['identify']).stdout;
  const targetSystem = cli(targetDb, ['identify']).stdout;
  assert.match(sourceSystem, /^-?[1-9][0-9]*$/u);
  assert.match(targetSystem, /^-?[1-9][0-9]*$/u);
  assert.notEqual(sourceSystem, targetSystem);

  start(sourceDb, ['worker', 'telegram-poll']);
  await chat('/note-style verbatim');
  const kept = extractId(await chat('/note Keep the amber deadline fixture.'), 'note-show');
  const removed = extractId(await chat('/note Forget the silver fixture.'), 'note-show');
  const neighbor = extractId(await chat('/note Keep the unused violet fixture.'), 'note-show');
  await chat(`/note-link ${kept} ${removed}`);
  await chat(`/note-link ${removed} ${kept}`);
  await chat(`/note-link ${kept} ${neighbor}`);
  assert.equal((await query(sourceDb, 'SELECT count(*)::int AS count FROM second_brain_note_links'))[0].count, 3);
  const sent = await schedule('fixture already sent');
  const cancelled = await schedule('fixture cancelled');
  const pending = await schedule('fixture pending after transfer');
  const oldListing = 'Withdrawn AV fixture';
  const currentListing = 'Current AV fixture';
  const searchDirectory = 'Найди звук и свет в Астане';
  assert.match((await chat(`/provider-publish av | Astana | ${oldListing} | https://example.com/withdrawn-av`)).text, /published|опубликован/iu);
  assert.ok((await chat(searchDirectory)).text.includes(oldListing));
  if (includeBookingAlerts) issueAlerts = await stageBookingIssueAlerts(sourceDb, source);
  else dump(source, 'older.dump');

  await chat('/provider-unlist');
  assert.ok(!(await chat(searchDirectory)).text.includes(oldListing));
  await chat(`/provider-publish av | Astana | ${currentListing} | https://example.com/current-av`);
  assert.ok((await chat(searchDirectory)).text.includes(currentListing));

  const removal = await chat('/note-forget ' + removed);
  const data = removal.reply_markup?.inline_keyboard.flat().find(({ callback_data }) => callback_data.startsWith('nf:'))?.callback_data;
  assert.ok(data);
  await chat({ data });
  assert.doesNotMatch((await chat('/note-show ' + removed)).text, /Forget the silver fixture/u);
  await chat('/remind-cancel ' + cancelled);
  await makeDue(sourceDb, sent);
  startRole('telegram-reminders');
  await until('the first reminder send', async () => (await reminderState(sourceDb, sent))?.state === 'sent');
  assert.equal(deliveries('fixture already sent'), 1);
  let sourceAlertRows;
  if (issueAlerts) {
    sourceAlertRows = await until('source booking issue alert outcomes', async () => {
      const rows = await issueAlertsOutbox(sourceDb, issueAlerts.bookingId);
      return rows.find(({ issue_id }) => issue_id === issueAlerts.retry)?.state === 'retryable' && rows;
    });
    assert.equal(sourceAlertRows.length, 5);
    const byId = Object.fromEntries(sourceAlertRows.map((row) => [row.issue_id, row]));
    for (const [issueId, state, attempts] of [[issueAlerts.sent, 'sent', 1], [issueAlerts.ambiguous, 'uncertain', 1],
      [issueAlerts.revoked, 'suppressed', 0], [issueAlerts.closed, 'suppressed', 0], [issueAlerts.retry, 'retryable', 1]]) {
      assert.equal(byId[issueId]?.state, state);
      assert.equal(byId[issueId].attempts, attempts);
    }
    assert.ok(Number(byId[issueAlerts.sent].message_id) > 0);
    assert.equal(byId[issueAlerts.ambiguous].message_id, null);
    assert.ok(byId[issueAlerts.retry].next_attempt_at > new Date());
    assert.equal(byId[issueAlerts.revoked].consent_id, issueAlerts.oldConsent.consent_id);
    assert.equal(byId[issueAlerts.retry].consent_id, issueAlerts.currentConsent.consent_id);
  }
  const handoff = folder + '/handoff.capsule';
  cli(sourceDb, ['checkpoint', handoff, targetSystem], 1);
  await stop();
  const privacy = folder + '/privacy.capsule';
  cli(sourceDb, ['export', privacy]);
  cli(sourceDb, ['checkpoint', handoff, targetSystem]);
  assertGated(sourceDb, 'worker');
  cli(sourceDb, ['apply', handoff], 1);
  dump(source, 'final.dump');

  docker('exec', target.name, 'createdb', '-U', 'restore_qa', 'history');
  restore(target, 'history', 'older.dump');
  migrate(historyDb);
  cli(historyDb, ['hold']);
  assert.equal((await query(historyDb, 'SELECT count(*)::int AS count FROM event_provider_listings WHERE sealed_payload IS NOT NULL'))[0].count, 1);
  assert.equal((await query(historyDb, 'SELECT count(*)::int AS count FROM second_brain_note_links'))[0].count, 3);
  cli(historyDb, ['apply', handoff], 1);
  cli(historyDb, ['apply', privacy], 1);
  cli(historyDb, ['reconcile', privacy]);
  assert.equal((await query(historyDb, 'SELECT count(*)::int AS count FROM event_provider_listings'))[0].count, 0);
  assertGated(historyDb, 'worker');
  assert.equal((await query(historyDb, 'SELECT count(*)::int AS count FROM second_brain_notes WHERE id = $1', [removed]))[0].count, 0);
  assert.deepEqual(await query(historyDb, `SELECT from_note_id::text AS source, to_note_id::text AS target
    FROM second_brain_note_links`), [{ source: kept, target: neighbor }]);
  assert.equal((await reminderState(historyDb, sent)).state, 'pending');
  if (issueAlerts) {
    assertGated(sourceDb, 'telegram-reminders');
    assertGated(historyDb, 'telegram-reminders');
    assert.deepEqual(await issueAlertsConsent(historyDb, issueAlerts.bookingId), issueAlerts.oldConsent);
    assert.deepEqual(await issueAlertsOutbox(historyDb, issueAlerts.bookingId), [{
      issue_id: issueAlerts.revoked, consent_id: issueAlerts.oldConsent.consent_id, state: 'pending', attempts: 0,
      message_id: null, next_attempt_at: null,
    }]);
  }

  restore(target, 'brain', 'final.dump');
  migrate(targetDb);
  assertGated(targetDb, 'worker');
  const cursor = (await query(sourceDb, 'SELECT cursor FROM channel_poll_cursors'))[0].cursor;
  assert.equal((await query(targetDb, 'SELECT cursor FROM channel_poll_cursors'))[0].cursor, cursor);
  if (issueAlerts) {
    assertGated(targetDb, 'telegram-reminders');
    assert.deepEqual(await issueAlertsOutbox(targetDb, issueAlerts.bookingId), sourceAlertRows);
    assert.deepEqual(await issueAlertsConsent(targetDb, issueAlerts.bookingId), issueAlerts.currentConsent);
  }
  cli(targetDb, ['apply', handoff]);
  if (issueAlerts) {
    onDestination = true;
    assert.deepEqual(await query(targetDb, `UPDATE event_booking_issue_alerts a
      SET next_attempt_at = statement_timestamp() - interval '1 second'
      FROM event_booking_issue_alert_preferences p WHERE p.booking_id = a.booking_id AND p.enabled
        AND p.consent_id = a.consent_id AND a.booking_id = $1 AND a.issue_id = $2 AND a.state = 'retryable'
        AND a.attempts = 1 AND a.next_attempt_at > statement_timestamp() RETURNING a.issue_id`,
    [issueAlerts.bookingId, issueAlerts.retry]), [{ issue_id: issueAlerts.retry }]);
  }
  const offsetMark = pollOffsets.length;
  await makeDue(targetDb, pending);
  start(targetDb, ['worker', 'telegram-poll', 'telegram-reminders']);
  const restoredDirectory = (await chat(searchDirectory)).text;
  assert.ok(restoredDirectory.includes(currentListing) && restoredDirectory.includes('https://example.com/current-av'));
  assert.ok(!restoredDirectory.includes(oldListing) && !restoredDirectory.includes('https://example.com/withdrawn-av'));
  assert.match((await chat('/note-show ' + kept)).text, /Keep the amber deadline fixture/u);
  assert.doesNotMatch((await chat('/note-show ' + removed)).text, /Forget the silver fixture/u);
  const restoredLinks = await chat('/note-links ' + kept);
  assert.match(restoredLinks.text, /Keep the unused violet fixture/u);
  assert.doesNotMatch(restoredLinks.text, /Forget the silver fixture/u);
  assert.ok(pollOffsets.slice(offsetMark).every((value) => value >= Number(cursor)));
  await until('the transferred reminder send', async () => (await reminderState(targetDb, pending))?.state === 'sent');
  assert.deepEqual(await reminderState(targetDb, sent), { state: 'sent', attempts: 1 });
  assert.deepEqual(await reminderState(targetDb, cancelled), { state: 'cancelled', attempts: 0 });
  let transferredAlerts;
  if (issueAlerts) {
    await until('the transferred issue notification', async () => (await issueAlertsOutbox(targetDb, issueAlerts.bookingId))
      .find(({ issue_id }) => issue_id === issueAlerts.retry)?.state === 'sent');
    assert.ok((await chat(`/event-issue-view ${issueAlerts.bookingId} ${issueAlerts.retry}`)).text.includes(privateRetryReport));
    transferredAlerts = await issueAlertsOutbox(targetDb, issueAlerts.bookingId);
    const retry = transferredAlerts.find(({ issue_id }) => issue_id === issueAlerts.retry);
    assert.equal(retry.attempts, 2);
    assert.equal(retry.next_attempt_at, null);
    assert.ok(Number(retry.message_id) > 0);
    assert.deepEqual(transferredAlerts.filter(({ issue_id }) => issue_id !== issueAlerts.retry),
      sourceAlertRows.filter(({ issue_id }) => issue_id !== issueAlerts.retry));
  }
  await stop();
  const previousSchedulerTick = issueAlerts && (await issueAlertHeartbeat(targetDb))?.observed_at;
  if (issueAlerts) assert.ok(previousSchedulerTick);
  start(targetDb, ['worker', 'telegram-poll', 'telegram-reminders']);
  assert.match((await chat('/reminders')).text, /fixture pending after transfer/u);
  if (issueAlerts) await until('the restarted booking alert scheduler', async () => {
    const heartbeat = await issueAlertHeartbeat(targetDb);
    if (!(heartbeat?.observed_at > previousSchedulerTick)) return false;
    assert.equal(heartbeat.loop_errors, 0);
    return true;
  });
  await stop();
  assert.deepEqual(['fixture already sent', 'fixture cancelled', 'fixture pending after transfer'].map(deliveries), [1, 0, 1]);
  assertGated(sourceDb, 'worker');
  const result = { verified: true, independentPostgresVolumes: 2, oldSnapshotStayedHeld: true,
    accountAndCursorPreserved: true, sourceStayedHeld: true, citedNoteRestored: true, forgottenNoteAbsent: true,
    historicalDirectoryCleared: true, currentDirectoryRestoredThroughChat: true, withdrawnListingStayedAbsent: true,
    forgottenLinksAbsent: true, relatedLinkRestored: true,
    previousReminderSends: 1, cancelledReminderSends: 0, transferredPendingSends: 1, telegram: 'simulated' };
  if (issueAlerts) {
    assertGated(sourceDb, 'telegram-reminders');
    assertGated(historyDb, 'telegram-reminders');
    assert.deepEqual(await issueAlertsOutbox(sourceDb, issueAlerts.bookingId), sourceAlertRows);
    assert.deepEqual(await issueAlertsOutbox(targetDb, issueAlerts.bookingId), transferredAlerts);
    assert.deepEqual(issuePushes, [
      { issueId: issueAlerts.sent, onDestination: false },
      { issueId: issueAlerts.ambiguous, onDestination: false },
      { issueId: issueAlerts.retry, onDestination: false },
      { issueId: issueAlerts.retry, onDestination: true },
    ]);
    assert.deepEqual([issueAlerts.sent, issueAlerts.revoked, issueAlerts.closed, issueAlerts.ambiguous, issueAlerts.retry]
      .map((issueId) => replies.filter(({ text }) => text.startsWith(issuePushHeading) && text.endsWith(issueId)).length), [1, 0, 0, 1, 1]);
    result.bookingIssueAlertHandoff = {
      currentConsentAndOutboxPreserved: true, historicalConsentStayedHeld: true, privateIssueRestored: true,
      priorAcceptedNotReplayed: true, priorAmbiguousNotReplayed: true, revokedSends: 0, closedSends: 0,
      transferredRetrySends: 1, duplicateAfterSchedulerRestart: 0,
    };
  }
  await writeFile(folder + '/result.json', JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ ...result, evidence: relative(root, folder + '/result.json') }));
  success = true;
} finally {
  await stop();
  globalThis.fetch = originalFetch;
  if (!success) console.error('Fixture directory: ' + relative(root, folder));
  for (const { name, volume } of nodes.reverse()) {
    const containerMatches = execute('docker', ['ps', '-aq', '--filter', 'name=^/' + name + '$', '--filter', 'label=' + label]);
    if (containerMatches.status === 0 && containerMatches.stdout.trim()) docker('stop', name);
    const volumeMatches = docker('volume', 'ls', '--quiet', '--filter', 'name=^' + volume + '$', '--filter', 'label=' + label);
    if (volumeMatches === volume) docker('volume', 'rm', volume);
  }
}
