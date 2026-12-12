import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { EventSourcingStore } from '../dist/src/event-sourcing-store.js';
import { Inbox } from '../dist/src/inbox.js';
import { parseTelegramUpdate } from '../dist/src/telegram.js';

const database = URL.parse(process.env.BRAIN_TEST_DATABASE_URL ?? '');
assert.ok(database?.protocol === 'postgresql:' && database.host === '127.0.0.1:55244'
  && database.username === 'qa_provider_contact' && database.pathname === '/brain_provider_contact'
  && database.password && !database.search && !database.hash, 'Use the dedicated provider contact fixture database.');

const key = randomBytes(32);
const accountId = `provider-contact-fixture-${randomUUID()}`;
const owner = { accountId, senderId: '7841' };
const supplier = { accountId, senderId: '7842' };
const outsider = { accountId, senderId: '7843' };
const botId = '88244';
const botToken = `${botId}:fixture`;
const botUsername = 'FixtureProviderContactBot';
const pool = new pg.Pool({ connectionString: database.href });
const inbox = new Inbox(pool, key);
const briefs = new EventSourcingStore(pool, key);
const originalFetch = globalThis.fetch;
const outbound = [];
let worker;
let failure;
let sequence = 0;

const dayAt = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const schedule = `${dayAt(5)} 13:00-15:00 ${dayAt(3)} 16:00 87321`;
const privateTitle = 'Private fixture event title';
const deliverables = '30 edited event photos';
const portfolioUrl = 'https://fyodorovaph.kz/reportazh-meropriyatiya';
const contactUrl = 'https://fyodorovaph.kz/contacts';
const authenticLead = 'darya-fyodorova';
const reviewedLabel = 'Reviewed provider contact page';

async function send(identity, input, otherRecipients = []) {
  const id = Number(identity.senderId);
  const chat = { id, type: 'private' };
  const from = { id, language_code: 'en' };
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
      assert.deepEqual(messages.map(({ chat_id }) => String(chat_id)).sort(), [identity.senderId, ...otherRecipients].sort(),
        'Unexpected message recipient or duplicate delivery.');
      return messages.find(({ chat_id }) => String(chat_id) === identity.senderId);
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
  assert.ok(data, `Expected a ${prefix} callback.`);
  assert.ok(Buffer.byteLength(data) <= 64);
  return { data };
}

function reviewed(reply) {
  assert.ok(reply.text.includes(`${reviewedLabel} · ${contactUrl}`));
  assert.equal(reply.link_preview_options?.is_disabled, true);
}

function noReviewedContact(reply) {
  for (const value of [contactUrl, reviewedLabel, '/event-intro']) assert.ok(!reply.text.includes(value));
}

try {
  for (const name of Object.keys(process.env)) {
    if (/^(?:GOOGLE_|GEMINI_|GITHUB_|NOTION_|TELEGRAM_)/u.test(name)) delete process.env[name];
  }
  Object.assign(process.env, { DATABASE_URL: database.href, INBOX_ENCRYPTION_KEY: key.toString('base64'),
    TELEGRAM_BOT_TOKEN: botToken, TELEGRAM_BOT_USERNAME: botUsername, TELEGRAM_ACCOUNT_ID: accountId,
    TELEGRAM_WORKSPACES_JSON: '{}', TELEGRAM_ACTIVE_USER_IDS: `${owner.senderId},${outsider.senderId}` });

  globalThis.fetch = async (raw, init) => {
    try {
      const url = new URL(raw);
      assert.equal(url.origin, 'https://api.telegram.org');
      assert.equal(url.search + url.hash + url.username + url.password, '');
      assert.equal(init.method, 'POST');
      if (url.pathname === `/bot${botToken}/answerCallbackQuery`) return Response.json({ ok: true, result: true });
      assert.equal(url.pathname, `/bot${botToken}/sendMessage`);
      const payload = JSON.parse(init.body);
      const chatId = String(payload.chat_id);
      assert.ok([owner, supplier, outsider].some(({ senderId }) => senderId === chatId));
      outbound.push(payload);
      return Response.json({ ok: true, result: { message_id: outbound.length, chat: { id: Number(chatId), type: 'private' } } });
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  worker = import('../dist/src/worker.js').catch((error) => { failure = error; });

  const search = await send(owner, 'Find me an event photographer in Almaty.');
  assert.ok(search.text.includes(portfolioUrl) && search.text.includes('https://jora-abramov.com/reportazh'));
  assert.ok(search.text.includes(contactUrl) && search.text.includes('https://jora-abramov.com/contacts'));
  assert.deepEqual(await briefs.list(owner), [], 'Direct search must not create an event brief.');

  const briefing = `/event-brief ${schedule} | Almaty | ${privateTitle} | ${deliverables}`;
  const savedId = commandId(await send(owner, briefing), 'event-show');
  const shortlisted = await send(owner, `/event-find ${savedId}`);
  assert.ok(shortlisted.text.includes(portfolioUrl));
  const saved = await briefs.get(owner, savedId);
  const legacy = saved?.leads.find(({ id }) => id === authenticLead);
  assert.ok(legacy);
  assert.equal(legacy.observedOn, '2026-11-22');
  assert.equal(Object.hasOwn(legacy, 'contactUrl'), false, 'The trusted contact must resolve for existing portfolio records.');

  const draft = await send(owner, `/event-request ${savedId} ${authenticLead}`);
  reviewed(draft);
  assert.ok(draft.text.includes(deliverables));
  assert.deepEqual(await briefs.get(owner, savedId), saved, 'Opening a draft must not change the brief.');

  const card = await send(owner, `/event-contact ${savedId} ${authenticLead} 2`);
  reviewed(card);
  const contactId = commandId(card, 'event-supplier');
  const token = /\?start=supplier_([A-Za-z0-9_-]{32})/u.exec(card.text)?.[1];
  assert.ok(token);
  const invitation = `https://t.me/${botUsername}?start=supplier_${token}`;
  assert.ok(card.text.includes(invitation));
  const introCommand = `/event-intro ${contactId}`;
  assert.ok(card.text.includes(introCommand));
  const introReply = await send(owner, introCommand);
  const introduction = introReply.text;
  assert.ok(introduction.endsWith(`\n${invitation}`));
  assert.deepEqual(introduction.match(/https?:\/\/\S+/gu), [invitation]);
  assert.equal(introduction.split('\n').length, 2);
  assert.equal(introReply.link_preview_options?.is_disabled, true);
  for (const value of [contactId, privateTitle, deliverables, '87321', '/event-bind', '<code>', contactUrl]) {
    assert.ok(!introduction.includes(value), 'The copyable introduction must only contain the opt-in invitation.');
  }
  assert.ok(!(await send(outsider, introCommand)).text.includes(token));
  const ask = `/event-send-request ${contactId}`;
  assert.equal((await send(owner, ask)).reply_markup, undefined);

  const consent = await send(supplier, `/start supplier_${token}`);
  const joined = await send(supplier, button(consent, 'sj:'));
  const code = joined.text.split('\n').find((line) => /^[A-F0-9]{8}$/u.test(line));
  assert.ok(code);
  for (const response of [consent, joined]) noReviewedContact(response);
  assert.equal((await send(owner, ask)).reply_markup, undefined);
  assert.match((await send(owner, `/event-bind ${contactId} ${code}`)).text, /Supplier account connected/u);
  assert.ok(!(await send(owner, introCommand)).text.includes(token));
  const preview = await send(owner, ask);
  const approval = button(preview, 'ss:');
  await send(outsider, approval);
  const beforeDispatch = outbound.length;
  await send(owner, approval, [supplier.senderId]);
  const delivered = outbound.slice(beforeDispatch).find(({ chat_id }) => String(chat_id) === supplier.senderId);
  assert.ok(delivered.text.includes(deliverables));
  assert.ok(delivered.text.includes(`/supplier-reply ${token}`));
  for (const [label, value] of Object.entries({ title: privateTitle, budget: '87321', budgetWithComma: '87,321',
    budgetWithSpace: '87 321', budgetWithNarrowSpace: '87\u202f321', bindingCode: code, organizerContactId: contactId,
    portfolioUrl, contactUrl, invitation, introCommand: '/event-intro' })) {
    assert.ok(!delivered.text.includes(value), `The supplier request must exclude ${label}.`);
  }
  await send(owner, approval);
  assert.equal(outbound.filter(({ chat_id, text }) => String(chat_id) === supplier.senderId && text.includes(deliverables)).length, 1);

  const untrustedId = commandId(await send(owner, briefing), 'event-show');
  await send(owner, `/event-link ${untrustedId} | Owner-provided link | ${portfolioUrl}`);
  const untrusted = await briefs.get(owner, untrustedId);
  const ownerAdded = untrusted?.leads.find(({ sourceKind }) => sourceKind === 'owner');
  assert.ok(ownerAdded);
  const stalePortfolio = { ...legacy, sourceUrl: 'https://fyodorovaph.kz/retired-portfolio' };
  assert.ok(await briefs.addLeads(owner, untrustedId, untrusted.version, [stalePortfolio]));
  for (const id of [ownerAdded.id, authenticLead]) {
    noReviewedContact(await send(owner, `/event-request ${untrustedId} ${id}`));
    const untrustedCard = await send(owner, `/event-contact ${untrustedId} ${id} 2`);
    noReviewedContact(untrustedCard);
    const untrustedContactId = commandId(untrustedCard, 'event-supplier');
    assert.doesNotMatch((await send(owner, `/event-intro ${untrustedContactId}`)).text, /https?:\/\//u);
  }

  console.log(JSON.stringify({ realWorker: true, disposablePostgres: true, telegram: 'simulated',
    freshPhotographyShortlist: true, legacyPortfolioResolved: true, organizerContactInBothRoutes: true,
    copyableOptInOnly: true, introRestrictedToOrganizerAndOpenInvitation: true, ownerAddedAndStaleSourceDenied: true, consentBindingAndApprovalRequired: true,
    outsiderApprovalDenied: true, supplierRequestExcludesPrivateData: true, supplierRequests: 1,
    approvalReplayDidNotSend: true, externalProviderRequests: 0 }));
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
