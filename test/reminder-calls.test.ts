import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { callCommand, type CallCommandStore } from '../src/call-command.js';
import { escalateUnacknowledged } from '../src/call-escalation.js';
import { callAllowedAt, inQuietHours, parseCallRequest, stripCallOptIn } from '../src/call-rules.js';
import { CallStore, maxCallsPerDay, normalizePhone, type CallSettings } from '../src/call-store.js';
import type { ChannelEvent } from '../src/channels.js';
import { voiceCallSettings } from '../src/config.js';
import { OneOffReminders, type EscalationCandidate } from '../src/one-off-reminders.js';
import { parseTelegramUpdate } from '../src/telegram.js';
import { privacySubject } from '../src/telegram-privacy.js';
import { DisabledVoiceCalls, reminderTwiml, TwilioVoiceCalls, type VoiceCallProvider } from '../src/voice-calls.js';

const key = Buffer.alloc(32, 61);
const sid = `AC${'a'.repeat(32)}`;
const secretToken = 'tw-secret-token-0123456789';
const owner = '4242';
const phone = '+77001234567';

function event(overrides: Partial<ChannelEvent> & { text?: string } = {}): ChannelEvent {
  const { text = 'hello', ...rest } = overrides;
  return { provider: 'telegram', accountId: 'bot', eventId: randomUUID(), receivedAt: '2026-12-08T10:00:00.000Z',
    chatId: owner, senderId: owner, provenance: 'direct', input: { kind: 'text', text }, ...rest };
}

// ---------- language rules ----------

test('call settings phrases are recognised in Russian, English and Kazakh', () => {
  assert.deepEqual(parseCallRequest('Звони мне, если я не прочитаю напоминание'), { kind: 'enable', language: 'ru' });
  assert.deepEqual(parseCallRequest('позвони мне если не прочитаю напоминание через 30 минут'),
    { kind: 'enable', language: 'ru', delayMinutes: 30 });
  assert.deepEqual(parseCallRequest('Call me if I miss a reminder'), { kind: 'enable', language: 'en' });
  assert.deepEqual(parseCallRequest("call me if I don't read the reminder"), { kind: 'enable', language: 'en' });
  assert.deepEqual(parseCallRequest('Еске салғышты оқымасам, маған қоңырау шал'), { kind: 'enable', language: 'kk' });
  assert.deepEqual(parseCallRequest('удали мой номер'), { kind: 'remove-number', language: 'ru' });
  assert.deepEqual(parseCallRequest('delete my number'), { kind: 'remove-number', language: 'en' });
  assert.deepEqual(parseCallRequest('не звони мне'), { kind: 'disable', language: 'ru' });
  assert.deepEqual(parseCallRequest('/calls'), { kind: 'status' });
  assert.deepEqual(parseCallRequest('/calls 45'), { kind: 'delay', minutes: 45 });
  assert.deepEqual(parseCallRequest('/calls on 20'), { kind: 'enable', delayMinutes: 20 });
  assert.deepEqual(parseCallRequest('/calls 3'), { kind: 'status' }, 'out-of-range delay is not applied');
  assert.deepEqual(parseCallRequest('Звони мне, если не прочитаю напоминание через 500 минут'), { kind: 'status' });
  assert.equal(parseCallRequest('напомни завтра в 18:00 позвонить маме'), null);
  assert.equal(parseCallRequest('/calls-contact'), null);
});

test('a reminder text can opt in to a call and the opt-in phrase is removed from the text', () => {
  assert.deepEqual(stripCallOptIn('про курсовую и позвони, если не прочитаю'), { text: 'про курсовую', callRequested: true });
  assert.deepEqual(stripCallOptIn('submit the report, and call me if I don’t read it'), { text: 'submit the report', callRequested: true });
  assert.deepEqual(stripCallOptIn('есепті тапсыру, оқымасам қоңырау шал'), { text: 'есепті тапсыру', callRequested: true });
  assert.deepEqual(stripCallOptIn('позвонить маме'), { text: 'позвонить маме', callRequested: false });
});

test('quiet hours block night calls unless the reminder itself is at night and the call was asked for', () => {
  const tz = 'Asia/Almaty'; // UTC+5
  const at = (hourLocal: number) => new Date(Date.UTC(2026, 11, 8, hourLocal - 5, 30));
  assert.equal(inQuietHours(at(23), tz), true);
  assert.equal(inQuietHours(at(3), tz), true);
  assert.equal(inQuietHours(at(8), tz), false);
  assert.equal(inQuietHours(at(22), tz), false);
  assert.equal(callAllowedAt(at(14), tz, { scheduledAt: at(13), callRequested: false }), true);
  assert.equal(callAllowedAt(at(23), tz, { scheduledAt: at(22), callRequested: true }), false, 'reminder itself is not at night');
  assert.equal(callAllowedAt(at(23), tz, { scheduledAt: at(23), callRequested: false }), false, 'default rule never wakes the user');
  assert.equal(callAllowedAt(at(23), tz, { scheduledAt: at(23), callRequested: true }), true);
});

// ---------- TwiML and Twilio ----------

test('reminder text cannot inject TwiML verbs', () => {
  const twiml = reminderTwiml('</Say><Dial>+19005550100</Dial><Say>', 'ru');
  assert.doesNotMatch(twiml, /<Dial|<\/Dial/u);
  assert.deepEqual(twiml.match(/<[^>]+>/gu), ['<Response>', '<Say language="ru-RU" voice="Google.ru-RU-Wavenet-A">', '</Say>', '</Response>']);
  const quoted = reminderTwiml('Tom & "Jerry" <b>x</b> \'y\'', 'en');
  assert.match(quoted, /Tom &amp; &quot;Jerry&quot; x &apos;y&apos;/u);
  assert.equal(quoted.match(/<[^>]+>/gu)?.length, 4);
  assert.doesNotMatch(reminderTwiml('a\u0000b\u202Ec', 'ru'), /[\u0000\u202E]/u);
  const escaped = reminderTwiml('1 < 2 && 3 > 2', 'en');
  assert.equal(escaped.match(/<[^>]+>/gu)?.length, 4);
});

test('the text read aloud is cut to 200 characters; Kazakh falls back to the Russian voice', () => {
  const long = reminderTwiml('я'.repeat(500), 'ru');
  assert.ok(long.length < 600);
  assert.match(long, /я{199}…/u);
  assert.doesNotMatch(long, /я{201}/u);
  assert.match(reminderTwiml('Есепті тапсыру', 'kk'), /language="ru-RU"/u);
  assert.match(reminderTwiml('Report', 'en'), /language="en-US"/u);
});

function twilioFixture(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const requests: { url: string; init: RequestInit }[] = [];
  const request = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init! });
    return respond(String(url), init!);
  }) as typeof fetch;
  return { requests, provider: new TwilioVoiceCalls({ accountSid: sid, authToken: secretToken, fromNumber: '+15005550006' }, request) };
}

test('Twilio calls use the Calls.json endpoint with Basic auth and inline TwiML', async () => {
  const { requests, provider } = twilioFixture(() => new Response('{"sid":"CA1"}', { status: 201 }));
  assert.deepEqual(await provider.placeCall({ to: phone, twiml: '<Response><Say>x</Say></Response>' }), { ok: true });
  const [{ url, init }] = requests as [{ url: string; init: RequestInit }];
  assert.equal(url, `https://api.twilio.com/2010-04-01/Accounts/${sid}/Calls.json`);
  assert.equal(init.method, 'POST');
  assert.equal((init.headers as Record<string, string>).authorization, `Basic ${Buffer.from(`${sid}:${secretToken}`).toString('base64')}`);
  const body = new URLSearchParams(String(init.body));
  assert.equal(body.get('To'), phone);
  assert.equal(body.get('From'), '+15005550006');
  assert.equal(body.get('Twiml'), '<Response><Say>x</Say></Response>');
});

test('Twilio failures return a short reason that contains no number or credential', async () => {
  const rejected = await twilioFixture(() => new Response(`{"message":"bad ${phone} ${secretToken}"}`, { status: 400 }))
    .provider.placeCall({ to: phone, twiml: '<Response/>' });
  assert.deepEqual(rejected, { ok: false, reason: 'http-400' });
  const broken = await twilioFixture(() => { throw new Error(`down ${phone} ${secretToken}`); }).provider.placeCall({ to: phone, twiml: '<Response/>' });
  assert.deepEqual(broken, { ok: false, reason: 'transport' });
  const { requests, provider } = twilioFixture(() => new Response('', { status: 201 }));
  assert.equal((await provider.placeCall({ to: 'not-a-number', twiml: '<Response/>' })).ok, false);
  assert.equal(requests.length, 0, 'an invalid number never reaches Twilio');
  assert.deepEqual(await new DisabledVoiceCalls().placeCall(), { ok: false, reason: 'disabled' });
});

test('voice call settings are off by default and validated when on', () => {
  assert.deepEqual(voiceCallSettings({}), { enabled: false });
  assert.deepEqual(voiceCallSettings({ VOICE_CALLS_ENABLED: 'false', TWILIO_ACCOUNT_SID: 'x' }), { enabled: false });
  assert.throws(() => voiceCallSettings({ VOICE_CALLS_ENABLED: 'true' }), /must be valid/u);
  assert.throws(() => voiceCallSettings({ VOICE_CALLS_ENABLED: 'true', TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: secretToken,
    TWILIO_FROM_NUMBER: '5550006' }), (error: Error) => !error.message.includes(secretToken));
  assert.equal(voiceCallSettings({ VOICE_CALLS_ENABLED: 'true', TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: secretToken,
    TWILIO_FROM_NUMBER: '+15005550006' }).enabled, true);
});

// ---------- contact verification ----------

class FakeCallStore implements CallCommandStore {
  settings: CallSettings = { callByDefault: false, delayMinutes: 15 };
  async get() { return { ...this.settings }; }
  async setPhone(_subject: string, value: string) { this.settings = { ...this.settings, phone: value }; }
  async removePhone() {
    const had = this.settings.phone !== undefined;
    delete this.settings.phone;
    this.settings.callByDefault = false;
    return had;
  }
  async setRule(_subject: string, rule: { callByDefault?: boolean; delayMinutes?: number }) {
    this.settings = { ...this.settings, ...(rule.callByDefault === undefined ? {} : { callByDefault: rule.callByDefault }),
      ...(rule.delayMinutes === undefined ? {} : { delayMinutes: rule.delayMinutes }) };
  }
}

const commandOptions = (store: CallCommandStore, available = true) =>
  ({ subject: 'a'.repeat(64), store, available, checkAccess: async () => {}, language: async () => 'ru' as const });
const contactEvent = (userId: string | undefined, phoneNumber = '79001234567') =>
  event({ text: '/calls-contact', sharedContact: { phoneNumber, ...(userId === undefined ? {} : { userId }) } });

test('only the sender’s own shared contact becomes the verified number', async () => {
  const store = new FakeCallStore();
  const accepted = await callCommand(contactEvent(owner), commandOptions(store));
  assert.match(accepted!.text, /подтверждён/u);
  assert.equal(store.settings.phone, '+79001234567');
  assert.doesNotMatch(accepted!.text, /9001234567/u, 'the full number is never echoed');

  const foreign = new FakeCallStore();
  assert.match((await callCommand(contactEvent('999'), commandOptions(foreign)))!.text, /не ваш контакт/u);
  assert.equal(foreign.settings.phone, undefined);
  const manual = new FakeCallStore();
  await callCommand(contactEvent(undefined), commandOptions(manual));
  assert.equal(manual.settings.phone, undefined, 'a contact without user_id is rejected');
  await callCommand(contactEvent(owner, 'abc'), commandOptions(manual));
  assert.equal(manual.settings.phone, undefined);
  await callCommand({ ...contactEvent(owner), provenance: 'forwarded' }, commandOptions(manual));
  await callCommand({ ...contactEvent(owner), chatId: '777' }, commandOptions(manual));
  assert.equal(manual.settings.phone, undefined, 'forwarded or non-private contacts are ignored');
});

test('Telegram contact messages carry the contact user id; forwarded cards are dropped', () => {
  const message = { chat: { id: 4242, type: 'private' }, from: { id: 4242 }, date: 1_800_000_000,
    contact: { phone_number: '79001234567', first_name: 'A', user_id: 4242 } };
  const parsed = parseTelegramUpdate({ update_id: 5, message }, 'bot', '1');
  assert.deepEqual(parsed?.sharedContact, { phoneNumber: '79001234567', userId: '4242' });
  assert.equal(parseTelegramUpdate({ update_id: 6, message: { ...message, forward_origin: { type: 'user' } } }, 'bot', '1'), null);
  const others = parseTelegramUpdate({ update_id: 7, message: { ...message, contact: { phone_number: '79001234567', first_name: 'B', user_id: 5 } } }, 'bot', '1');
  assert.equal(others?.sharedContact?.userId, '5');
  assert.equal(normalizePhone('+7 (900) 123-45-67'), '+79001234567');
  assert.equal(normalizePhone('12'), null);
});

test('with calls switched off the settings explain it, nothing is stored, and the number can still be removed', async () => {
  const store = new FakeCallStore();
  const off = commandOptions(store, false);
  for (const text of ['Звони мне, если я не прочитаю напоминание', '/calls']) {
    assert.match((await callCommand(event({ text }), off))!.text, /пока недоступны/u);
  }
  assert.match((await callCommand(contactEvent(owner), off))!.text, /пока недоступны/u);
  assert.deepEqual(store.settings, { callByDefault: false, delayMinutes: 15 });
  store.settings.phone = phone;
  assert.match((await callCommand(event({ text: 'удали мой номер' }), off))!.text, /Номер удалён/u);
  assert.equal(store.settings.phone, undefined);
  assert.match((await callCommand(event({ text: 'удали мой номер' }), off))!.text, /нет/u);
});

test('enabling the rule asks for the number with a contact button until one is verified', async () => {
  const store = new FakeCallStore();
  const reply = await callCommand(event({ text: 'Звони мне, если я не прочитаю напоминание' }), commandOptions(store));
  assert.equal(store.settings.callByDefault, true);
  assert.ok(reply?.contactRequest);
  await callCommand(contactEvent(owner), commandOptions(store));
  const again = await callCommand(event({ text: 'call me if I miss a reminder' }), { ...commandOptions(store), language: async () => undefined });
  assert.equal(again?.contactRequest, undefined);
  assert.match(again!.text, /I’ll call you/u);
  assert.equal((await callCommand(event({ text: 'hello' }), commandOptions(store))), null);
  assert.equal(await callCommand({ ...event({ text: '/calls' }), chatId: '1' }, commandOptions(store)), null);
});

// ---------- escalation (no database) ----------

const now = new Date('2026-12-08T08:00:00.000Z'); // 13:00 in Asia/Almaty
function candidate(minutesAgo: number, extra: Partial<EscalationCandidate> = {}): EscalationCandidate {
  return { id: randomUUID(), message: 'Сдать курсовую', language: 'ru', scheduledAt: new Date(now.getTime() - minutesAgo * 60_000),
    callRequested: false, ...extra };
}

class MemoryEscalationStore {
  readonly claimed = new Set<string>();
  readonly finished: string[] = [];
  constructor(public settings: CallSettings, private readonly acknowledged = new Set<string>()) {}
  async get() { return this.settings; }
  async claim(_s: string, id: string, intent: { call: boolean }) {
    if (this.acknowledged.has(id) || this.claimed.has(id)) return 'skip' as const;
    this.claimed.add(id);
    return intent.call ? 'call' as const : 'nudge' as const;
  }
  async finish(_s: string, _id: string, outcome: string) { this.finished.push(outcome); }
  async markFollowup() {}
}

function run(candidates: EscalationCandidate[], store: MemoryEscalationStore, provider: VoiceCallProvider, at = now) {
  const messages: { text: string; data: string }[] = [];
  const calls: string[] = [];
  const wrapped: VoiceCallProvider = { enabled: provider.enabled, placeCall: async (call) => { calls.push(call.to); return provider.placeCall(call); } };
  const result = escalateUnacknowledged({
    subject: 'a'.repeat(64), now: at, timezone: 'Asia/Almaty', candidates, store, provider: wrapped,
    acknowledgementData: (id) => `ra:${id}:sig`, canAct: async () => true,
    send: async (text, buttons) => { messages.push({ text, data: buttons[0]!.data }); },
  });
  return { result, messages, calls };
}
const okProvider: VoiceCallProvider = { enabled: true, placeCall: async () => ({ ok: true }) };
const rule = (extra: Partial<CallSettings> = {}): CallSettings => ({ callByDefault: true, delayMinutes: 15, phone, ...extra });

test('a call is placed only after the deadline, once, and the chat says so', async () => {
  const store = new MemoryEscalationStore(rule());
  const first = run([candidate(10)], store, okProvider);
  assert.equal(await first.result, 0);
  assert.deepEqual(first.calls, []);

  const due = candidate(16);
  const second = run([due], store, okProvider);
  assert.equal(await second.result, 1);
  assert.deepEqual(second.calls, [phone]);
  assert.match(second.messages[0]!.text, /^Позвонил вам насчёт: Сдать курсовую/u);
  assert.equal(second.messages[0]!.data, `ra:${due.id}:sig`);
  assert.deepEqual(store.finished, ['called']);

  const again = run([due], store, okProvider);
  assert.equal(await again.result, 0, 'a second scheduler pass does not call again');
  assert.deepEqual(again.calls, []);
  assert.deepEqual(again.messages, []);

  const stale = run([candidate(15 + 61)], new MemoryEscalationStore(rule()), okProvider);
  assert.equal(await stale.result, 0, 'reminders long past their deadline are left alone');
});

test('calls switched off, no number, or no wish for a call produce a chat message only', async () => {
  const off = run([candidate(20)], new MemoryEscalationStore(rule()), new DisabledVoiceCalls());
  assert.equal(await off.result, 1);
  assert.deepEqual(off.calls, []);
  assert.match(off.messages[0]!.text, /^Вы не отметили напоминание: Сдать курсовую/u);

  const noNumber = run([candidate(20)], new MemoryEscalationStore(rule({ phone: undefined })), okProvider);
  await noNumber.result;
  assert.deepEqual(noNumber.calls, []);
  assert.equal(noNumber.messages.length, 1);

  const unwanted = run([candidate(20)], new MemoryEscalationStore(rule({ callByDefault: false })), okProvider);
  assert.equal(await unwanted.result, 0);
  const optedIn = run([candidate(20, { callRequested: true })], new MemoryEscalationStore(rule({ callByDefault: false })), okProvider);
  assert.equal(await optedIn.result, 1);
  assert.equal(optedIn.calls.length, 1, 'a per-reminder opt-in works without the default rule');
});

test('a Twilio error falls back to a chat message with the acknowledgement button', async () => {
  const failing: VoiceCallProvider = { enabled: true, placeCall: async () => ({ ok: false, reason: 'http-500' }) };
  const store = new MemoryEscalationStore(rule());
  const item = candidate(20);
  const attempt = run([item], store, failing);
  await attempt.result;
  assert.deepEqual(store.finished, ['failed']);
  assert.match(attempt.messages[0]!.text, /Вы не отметили/u);
  assert.equal(attempt.messages[0]!.data, `ra:${item.id}:sig`);
  const thrown = run([candidate(20)], new MemoryEscalationStore(rule()), { enabled: true, placeCall: async () => { throw new Error('boom'); } });
  await thrown.result;
  assert.equal(thrown.messages.length, 1);
});

test('quiet hours turn the call into a chat message unless the reminder was asked about at night', async () => {
  const night = new Date('2026-12-08T18:30:00.000Z'); // 23:30 Almaty
  const scheduledAt = new Date(night.getTime() - 20 * 60_000);
  const defaultRule = run([{ ...candidate(20), scheduledAt }], new MemoryEscalationStore(rule()), okProvider, night);
  await defaultRule.result;
  assert.deepEqual(defaultRule.calls, []);
  assert.equal(defaultRule.messages.length, 1);
  const asked = run([{ ...candidate(20, { callRequested: true }), scheduledAt }],
    new MemoryEscalationStore(rule({ callByDefault: false })), okProvider, night);
  await asked.result;
  assert.equal(asked.calls.length, 1);
});

test('an acknowledged reminder is never called', async () => {
  const item = candidate(20);
  const result = run([item], new MemoryEscalationStore(rule(), new Set([item.id])), okProvider);
  assert.equal(await result.result, 0);
  assert.deepEqual(result.calls, []);
  assert.deepEqual(result.messages, []);
});

// ---------- PostgreSQL ----------

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;
if (nativeUrl) {
  async function withSchema(body: (pool: pg.Pool) => Promise<void>): Promise<void> {
    const schema = `test_reminder_calls_${randomUUID().replaceAll('-', '')}`;
    const db = new pg.Pool({ connectionString: nativeUrl });
    const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
    try {
      await db.query(`CREATE SCHEMA ${schema}`);
      await pool.query('CREATE TABLE telegram_erased_subjects (subject_key text PRIMARY KEY, erased_at timestamptz NOT NULL)');
      for (const file of ['019_one_off_reminders', '020_one_off_reminder_delivery', '046_one_off_reminder_acknowledgements', '049_reminder_calls']) {
        await pool.query(await readFile(new URL(`../../migrations/${file}.sql`, import.meta.url), 'utf8'));
      }
      await body(pool);
    } finally {
      await pool.end();
      await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await db.end();
    }
  }

  /** A delivered reminder that was scheduled `minutesAgo` minutes ago. */
  async function delivered(pool: pg.Pool, reminders: OneOffReminders, subject: string, minutesAgo: number, callRequested = false) {
    const scheduledAt = new Date(now.getTime() - minutesAgo * 60_000);
    const reminder = await reminders.schedule(subject, event(), scheduledAt, { message: 'Сдать курсовую', timezone: 'Asia/Almaty', language: 'ru' },
      new Date(scheduledAt.getTime() - 60_000), undefined, { callRequested });
    assert.ok(typeof reminder !== 'string');
    await pool.query("UPDATE one_off_reminders SET state = 'sent', attempts = 1 WHERE subject_key = $1 AND id = $2", [subject, reminder.id]);
    return reminder.id;
  }

  async function pass(reminders: OneOffReminders, store: CallStore, subject: string, provider: VoiceCallProvider, at = now) {
    const sent: string[] = [];
    await escalateUnacknowledged({
      subject, now: at, timezone: 'Asia/Almaty', candidates: await reminders.escalationCandidates(subject, at), store, provider,
      acknowledgementData: (id) => reminders.acknowledgementData(subject, id), canAct: async () => true,
      send: async (text) => { sent.push(text); },
    });
    return sent;
  }

  test('native: the phone number is sealed at rest, removable, and scoped to its owner', async () => {
    await withSchema(async (pool) => {
      const store = new CallStore(pool, key);
      const a = privacySubject(key, 'telegram', 'bot', '1');
      const b = privacySubject(key, 'telegram', 'bot', '2');
      await store.setPhone(a, phone);
      await store.setRule(a, { callByDefault: true, delayMinutes: 30 });
      assert.deepEqual(await store.get(a), { phone, callByDefault: true, delayMinutes: 30 });
      assert.deepEqual(await store.get(b), { callByDefault: false, delayMinutes: 15 });
      const { rows: [raw] } = await pool.query('SELECT sealed_phone FROM reminder_call_settings WHERE subject_key = $1', [a]);
      assert.equal(Buffer.from(raw.sealed_phone).includes(Buffer.from('7700123')), false);
      await assert.rejects(store.setRule(a, { delayMinutes: 4 }));
      assert.equal(await store.removePhone(b), false);
      assert.equal(await store.removePhone(a), true);
      assert.deepEqual(await store.get(a), { callByDefault: false, delayMinutes: 30 });
      const { rows: [gone] } = await pool.query('SELECT sealed_phone, verified_at FROM reminder_call_settings WHERE subject_key = $1', [a]);
      assert.deepEqual(gone, { sealed_phone: null, verified_at: null });
      await assert.rejects(store.setPhone(a, 'not a phone'));
    });
  });

  test('native: running the scheduler twice places one call per reminder', async () => {
    await withSchema(async (pool) => {
      const reminders = new OneOffReminders(pool, key);
      const store = new CallStore(pool, key);
      const subject = privacySubject(key, 'telegram', 'bot', '1');
      await store.setPhone(subject, phone);
      await store.setRule(subject, { callByDefault: true });
      await delivered(pool, reminders, subject, 20);
      await delivered(pool, reminders, subject, 5);
      let calls = 0;
      const provider: VoiceCallProvider = { enabled: true, placeCall: async () => { calls += 1; return { ok: true }; } };
      assert.equal((await pass(reminders, store, subject, provider)).length, 1);
      assert.equal((await pass(reminders, store, subject, provider)).length, 0);
      assert.equal(calls, 1);
      // Several schedulers racing on one reminder: the primary key lets only one through.
      const racing = await delivered(pool, reminders, subject, 18);
      const claims = await Promise.all([1, 2, 3].map(() => store.claim(subject, racing, { call: true }, now)));
      assert.equal(claims.filter((claim) => claim === 'call').length, 1);
      const { rows } = await pool.query('SELECT state FROM reminder_call_attempts WHERE subject_key = $1', [subject]);
      assert.ok(rows.some(({ state }) => state === 'called'));
    });
  });

  test('native: acknowledging before the deadline or before the claim cancels the call', async () => {
    await withSchema(async (pool) => {
      const reminders = new OneOffReminders(pool, key);
      const store = new CallStore(pool, key);
      const subject = privacySubject(key, 'telegram', 'bot', '1');
      await store.setPhone(subject, phone);
      await store.setRule(subject, { callByDefault: true });
      const early = await delivered(pool, reminders, subject, 10);
      const late = await delivered(pool, reminders, subject, 20);
      assert.equal(await reminders.acknowledge(subject, reminders.acknowledgementData(subject, early), async () => {}), true);
      assert.equal(await reminders.acknowledge(subject, reminders.acknowledgementData(subject, late), async () => {}), true);
      let calls = 0;
      const provider: VoiceCallProvider = { enabled: true, placeCall: async () => { calls += 1; return { ok: true }; } };
      assert.equal((await pass(reminders, store, subject, provider)).length, 0);
      assert.equal((await pass(reminders, store, subject, provider, new Date(now.getTime() + 10 * 60_000))).length, 0);
      assert.equal(calls, 0);
      // Acknowledged after the candidate list was read but before the claim.
      const raced = await delivered(pool, reminders, subject, 20);
      await reminders.acknowledge(subject, reminders.acknowledgementData(subject, raced), async () => {});
      assert.equal(await store.claim(subject, raced, { call: true }, now), 'skip');
    });
  });

  test('native: at most three calls a day; the rest become chat messages', async () => {
    await withSchema(async (pool) => {
      const reminders = new OneOffReminders(pool, key);
      const store = new CallStore(pool, key);
      const subject = privacySubject(key, 'telegram', 'bot', '1');
      await store.setPhone(subject, phone);
      await store.setRule(subject, { callByDefault: true });
      for (let index = 0; index < 5; index += 1) await delivered(pool, reminders, subject, 20 + index);
      let calls = 0;
      const provider: VoiceCallProvider = { enabled: true, placeCall: async () => { calls += 1; return { ok: true }; } };
      const sent = await pass(reminders, store, subject, provider);
      assert.equal(sent.length, 5);
      assert.equal(calls, maxCallsPerDay);
      assert.equal(sent.filter((text) => text.startsWith('Вы не отметили')).length, 2);
      const { rows } = await pool.query("SELECT reason FROM reminder_call_attempts WHERE state = 'nudged'");
      assert.deepEqual(rows.map(({ reason }) => reason), ['daily-cap', 'daily-cap']);
      // A day later the allowance is back.
      const tomorrow = new Date(now.getTime() + 25 * 3_600_000);
      const next = await delivered(pool, reminders, subject, 0);
      assert.equal(await store.claim(subject, next, { call: true }, tomorrow), 'call');
    });
  });

  test('native: flag off sends only the chat fallback, and a reminder opted in without the default rule is picked up', async () => {
    await withSchema(async (pool) => {
      const reminders = new OneOffReminders(pool, key);
      const store = new CallStore(pool, key);
      const subject = privacySubject(key, 'telegram', 'bot', '1');
      await delivered(pool, reminders, subject, 20);
      assert.deepEqual(await pass(reminders, store, subject, new DisabledVoiceCalls()), [], 'no rule, no opt-in: nothing happens');
      await delivered(pool, reminders, subject, 20, true);
      const sent = await pass(reminders, store, subject, new DisabledVoiceCalls());
      assert.equal(sent.length, 1);
      assert.match(sent[0]!, /^Вы не отметили напоминание/u);
      assert.deepEqual(await pass(reminders, store, subject, new DisabledVoiceCalls()), []);
    });
  });
}

test('«и позвони, если не прочитаю» in a new reminder is stored as an opt-in and explained', async () => {
  const writes: { message: string; callRequested?: boolean }[] = [];
  const base = {
    subject: 'qa-subject', checkAccess: async () => {}, restoreDestination: async () => {},
    settings: async () => ({ timezone: 'Asia/Almaty', language: 'ru' as const }),
    now: new Date('2026-12-08T08:00:00.000Z'),
    store: {
      schedule: async (_s: string, _e: ChannelEvent, scheduledAt: Date, payload: { message: string; timezone: string; language: 'en' | 'ru' | 'kk' },
        _n: Date, _r?: unknown, options?: { callRequested?: boolean }) => {
        writes.push({ message: payload.message, ...(options?.callRequested === undefined ? {} : { callRequested: options.callRequested }) });
        return { ...payload, id: randomUUID(), scheduledAt, state: 'pending' as const };
      },
      pending: async () => [], recent: async () => [], cancel: async () => false,
    },
  };
  const { oneOffReminderCommand } = await import('../src/one-off-reminders.js');
  const text = 'Напомни сегодня в 18:00 про курсовую и позвони, если не прочитаю';
  const ready = await oneOffReminderCommand(event({ text }), { ...base, callStatus: async () => ({ status: 'ready', delayMinutes: 15 }) });
  assert.deepEqual(writes.at(-1), { message: 'про курсовую', callRequested: true });
  assert.match(ready!.text, /я позвоню/u);
  const off = await oneOffReminderCommand(event({ text }), { ...base, callStatus: async () => ({ status: 'unavailable', delayMinutes: 15 }) });
  assert.match(off!.text, /Звонки пока недоступны/u);
  await oneOffReminderCommand(event({ text: 'Напомни сегодня в 18:00 про курсовую' }), base);
  assert.deepEqual(writes.at(-1), { message: 'про курсовую', callRequested: false });
});
