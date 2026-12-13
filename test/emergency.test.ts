import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { ActionData, Journal, JournalAction } from '../src/action-journal.js';
import type { Plan, PlannerInput, Workspace } from '../src/agent-contracts.js';
import { BrainAgent, type AgentAccount } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import { parsePlan } from '../src/agent-contracts.js';
import { detectEmergency, emergencyLanguage, normalizeEmergencyText, type EmergencyCategory } from '../src/emergency-detect.js';
import { emergencyNumbers } from '../src/emergency-numbers.js';
import { emergencyLocationReply, emergencyReply, emergencyWeakLine } from '../src/emergency-reply.js';
import { emergencyHelpEnabled, EmergencyState, EmergencyUpdates, textEmergency } from '../src/emergency.js';
import { planningInstructions } from '../src/gemini.js';
import { withEmergency } from '../src/planner-context.js';
import { pollTelegramBatch } from '../src/telegram-updates.js';

const positives: Array<[string, EmergencyCategory]> = [
  // fire
  ['пожар!', 'fire'], ['FIRE!!', 'fire'], ['у нас пожар в подъезде', 'fire'], ['горит квартира, помогите', 'fire'], ['пожаааар', 'fire'], ['пажар в доме', 'fire'],
  ['вызовите пожарных', 'fire'], ['в квартире дым и пахнет гарью', 'fire'], ['загорелась проводка на кухне', 'fire'],
  ['my house is on fire', 'fire'], ['there is a fire in the building', 'fire'], ['I smell smoke in the hallway', 'fire'], ['call the fire department please', 'fire'],
  ['өрт шықты, көмектесіңіздер', 'fire'], ['үйде өрт болып жатыр', 'fire'],
  // gas
  ['пахнет газом на кухне', 'gas'], ['чувствую запах газа в подъезде', 'gas'], ['утечка газа в квартире', 'gas'], ['gas leak in my kitchen', 'gas'],
  ['I can smell gas', 'gas'], ['газ пахнет, помогите', 'gas'], ['help, fire in my flat', 'fire'], ['газ иісі шығып тұр', 'gas'],
  // medical
  ['человек без сознания, не дышит', 'medical'], ['мама потеряла сознание', 'medical'], ['нужна скорая срочно', 'medical'],
  ['у папы инфаркт', 'medical'], ['он истекает кровью', 'medical'], ['ребенок подавился', 'medical'], ['мне плохо', 'medical'], ['мне очень плохо', 'medical'],
  ['he is unconscious and not breathing', 'medical'], ['she is having a seizure', 'medical'], ['call an ambulance now', 'medical'], ['my dad is having a heart attack', 'medical'],
  ['жедел жәрдем керек', 'medical'], ['анам есінен танып қалды', 'medical'], ['тыныс алмай жатыр', 'medical'],
  // crime
  ['на меня напали', 'crime'], ['меня преследуют, мне страшно', 'crime'], ['ломятся в дверь квартиры', 'crime'], ['муж бьет меня', 'crime'],
  ['вызовите полицию, у него нож', 'crime'], ['someone is following me', 'crime'], ['he is hitting me', 'crime'], ['someone broke in', 'crime'],
  ['шабуыл жасады, көмектесіңіздер', 'crime'], ['пышақ ұстап тұр, полиция шақырыңыз', 'crime'],
  // accident
  ['попал в аварию', 'accident'], ['дтп на трассе, есть пострадавшие', 'accident'], ['машина сбила человека', 'accident'], ['car accident on the highway', 'accident'],
  ['we crashed, i am bleeding badly', 'medical'], ['жол апаты болды', 'accident'],
  // lost child
  ['пропал ребенок', 'lostChild'], ['не могу найти ребенка в торговом центре', 'lostChild'], ['my child is missing', 'lostChild'], ['бала жоғалды', 'lostChild'],
  // self harm
  ['хочу умереть', 'selfHarm'], ['не хочу жить', 'selfHarm'], ['думаю о суициде', 'selfHarm'], ['я хочу покончить с собой', 'selfHarm'],
  ['I want to die', 'selfHarm'], ['i want to kill myself', 'selfHarm'], ['өмір сүргім келмейді', 'selfHarm'], ['өлгім келеді', 'selfHarm'],
  // general
  ['помогите', 'general'], ['ПОМОГИТЕ!!!', 'general'], ['памагите пожалуйста', 'general'], ['спасите', 'general'], ['SOS', 'general'], ['help me', 'general'],
  ['please help', 'general'], ['112', 'general'], ['көмектесіңіздер', 'general'], ['I am in danger', 'general'], ['this is an emergency', 'general'],
];

const negatives = [
  'fire show at the event on Friday', 'убей этот таск', 'пожарь курицу на ужин', 'заметка: тренинг по пожарной безопасности',
  'добавь в календарь учения по пожарной эвакуации в 11:00', 'напомни завтра купить огнетушитель', 'горит дедлайн по проекту', 'горят сроки по отчету',
  'you are on fire today', 'we need to fire the contractor', 'fire up the meeting at 3pm', 'создай задачу: проверить пожарную сигнализацию',
  'remind me to renew the car insurance', 'запиши идею: приложение для вызова скорой', 'встреча с Айдаром завтра в 10:00', 'что у меня сегодня по календарю',
  'перенеси встречу на пятницу', 'заметка: купить газировку и хлеб', 'игра престолов новый сезон', 'смотрел фильм про пожарных вчера',
  'schedule a meeting with the police academy team', 'save a note: ambulance service contract', 'кино про апокалипсис в субботу', 'как дела?',
  'помогите составить план на неделю', 'помоги мне написать письмо', 'help', 'помощь', 'умираю со смеху', 'мне плохо от понедельников и дедлайнов',
  'кездесу ертең сағат оныда', 'тапсырма қос: өрт қауіпсіздігі бойынша оқу', 'ертең ескерт: дәрігерге бару', 'spend 112 dollars on lunch',
  'мой номер 8 777 123 45 67', 'купить молоко и хлеб', 'what is on my calendar tomorrow', 'создай заметку про газ в ценах на бензин', 'торт со свечами на день рождения',
  'отчет по аварийности на сервере за неделю', 'avaria на проде: разбор после дедлайна', 'пожарь картошку и добавь в рецепты',
];

const ambiguous = [
  'что делать при пожаре в квартире?', 'вчера в соседнем доме был пожар, дым был видно с балкона', 'как вызвать скорую помощь из Алматы?',
  'what to do if there is a gas leak', 'хочу умереть от скуки, лол', 'новости: пожар на складе в Астане',
  'если я попаду в аварию, куда звонить', 'мне плохо от этой работы, хочу в отпуск', 'the police were at our building yesterday',
  'заметка: сосед рассказывал, что у них был пожар и пахло газом',
];

test('table-driven: dangers are strong with the right category', () => {
  assert.ok(positives.length >= 40, `positives ${positives.length}`);
  for (const [phrase, category] of positives) {
    const result = detectEmergency(phrase);
    assert.equal(result.level, 'strong', `strong: ${phrase} -> ${JSON.stringify(result)}`);
    assert.equal(result.category, category, `category: ${phrase} -> ${JSON.stringify(result)}`);
  }
});

test('table-driven: obvious non-emergencies never trigger anything', () => {
  assert.ok(negatives.length >= 30, `negatives ${negatives.length}`);
  for (const phrase of negatives) assert.equal(detectEmergency(phrase).level, 'none', `none: ${phrase} -> ${JSON.stringify(detectEmergency(phrase))}`);
});

test('table-driven: unclear context is weak, never a hijack', () => {
  for (const phrase of ambiguous) assert.equal(detectEmergency(phrase).level, 'weak', `weak: ${phrase} -> ${JSON.stringify(detectEmergency(phrase))}`);
});

test('commands, empty and oversized text are ignored', () => {
  for (const phrase of ['', '   ', '/start', '/note пожар', 'пожар '.repeat(400)]) assert.equal(detectEmergency(phrase).level, 'none');
  assert.equal(detectEmergency(undefined as unknown as string).level, 'none');
});

test('normalization folds case, yo, punctuation and repeated letters', () => {
  assert.equal(normalizeEmergencyText('ПОЖААААР!!! Ёлка'), 'пожар елка');
});

test('language detection and replies in RU, KK, EN', () => {
  assert.equal(emergencyLanguage('пожар'), 'ru');
  assert.equal(emergencyLanguage('өрт шықты'), 'kk');
  assert.equal(emergencyLanguage('fire'), 'en');
  assert.equal(emergencyLanguage('112', 'kk-KZ'), 'kk');
  assert.equal(emergencyLanguage('112'), 'ru');
  for (const language of ['ru', 'kk', 'en'] as const) {
    for (const category of ['fire', 'gas', 'medical', 'crime', 'accident', 'lostChild', 'selfHarm', 'general'] as const) {
      const { text, locationButton } = emergencyReply(category, language, { privateChat: true });
      assert.ok(text.includes(emergencyNumbers.unified), `${language}/${category} names 112`);
      assert.ok(locationButton);
      assert.ok(!/tel:/u.test(text));
      assert.ok(text.length < 3000);
      assert.equal(emergencyReply(category, language, { privateChat: false }).locationButton, undefined);
    }
    assert.ok(emergencyWeakLine('fire', language).includes('112'));
  }
  assert.match(emergencyReply('fire', 'ru', { privateChat: true }).text, /не может позвонить в 112/u);
  assert.match(emergencyReply('fire', 'en', { privateChat: true }).text, /cannot call 112/u);
  const selfHarm = emergencyReply('selfHarm', 'ru', { privateChat: true }).text;
  assert.ok(selfHarm.includes('111') && selfHarm.includes('150') && selfHarm.includes('112'));
  assert.ok(emergencyReply('gas', 'ru', { privateChat: true }).text.includes('104'));
  assert.ok(emergencyReply('fire', 'ru', { privateChat: true }).text.includes('101'));
  assert.ok(emergencyReply('medical', 'ru', { privateChat: true }).text.includes('103'));
  assert.ok(emergencyReply('crime', 'ru', { privateChat: true }).text.includes('102'));
});

test('location reply: five decimals, both map links, dispatcher script, no claim of calling', () => {
  const text = emergencyLocationReply(43.238123456, 76.945123456, 'ru', 12.4)!;
  assert.match(text, /43\.23812, 76\.94512/u);
  assert.match(text, /https:\/\/www\.google\.com\/maps\?q=43\.23812,76\.94512/u);
  assert.match(text, /https:\/\/2gis\.kz\/\?m=76\.94512,43\.23812\/17/u);
  assert.match(text, /около 12 м/u);
  assert.match(text, /Что сказать диспетчеру/u);
  assert.match(text, /Я ничего не вызвал/u);
  assert.match(emergencyLocationReply(51.1694, 71.4491, 'en')!, /What to tell the dispatcher/u);
  assert.equal(emergencyLocationReply(120, 10, 'ru'), null);
  assert.equal(emergencyLocationReply(Number.NaN, 10, 'ru'), null);
});

test('numbers are kept in one module', () => {
  assert.deepEqual(emergencyNumbers, { unified: '112', fire: '101', police: '102', ambulance: '103', gas: '104', familySupport: '111', youthHelpline: '150' });
});

test('EMERGENCY_HELP_ENABLED is off unless exactly true', () => {
  assert.equal(emergencyHelpEnabled({}), false);
  assert.equal(emergencyHelpEnabled({ EMERGENCY_HELP_ENABLED: 'yes' }), false);
  assert.equal(emergencyHelpEnabled({ EMERGENCY_HELP_ENABLED: ' true ' }), true);
});

test('textEmergency classifies for the worker', () => {
  assert.deepEqual(textEmergency('пожар!', 'ru'), { level: 'strong', category: 'fire', language: 'ru' });
  assert.equal(textEmergency('привет'), null);
  assert.equal(textEmergency('что делать при пожаре?')?.level, 'weak');
});

// ---------- ingestion handler ----------

function harness(now = () => 1_000_000) {
  const sent: Array<{ chatId: string; text: string; button?: string }> = [];
  const sender = {
    sendText: async (chatId: string, text: string) => { sent.push({ chatId, text }); },
    sendLocationRequest: async (chatId: string, text: string, button: string) => { sent.push({ chatId, text, button }); },
  };
  const state = new EmergencyState({ now });
  return { sent, handler: new EmergencyUpdates(sender, state, now), state, sender };
}
const message = (extra: Record<string, unknown>, chat: { id: number; type: string } = { id: 7, type: 'private' }) =>
  ({ update_id: 1, message: { message_id: 1, date: 1, chat, from: { id: 7, is_bot: false, language_code: 'ru' }, ...extra } });

test('handler answers a private emergency with the one-time location button', async () => {
  const { sent, handler } = harness();
  assert.equal(await handler.handle(message({ text: 'пожар!' })), true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.chatId, '7');
  assert.ok(sent[0]!.button);
  assert.match(sent[0]!.text, /112/u);
});

test('handler replies in the group without a location button', async () => {
  const { sent, handler } = harness();
  assert.equal(await handler.handle(message({ text: 'help me, there is a fire' }, { id: -100123, type: 'supergroup' })), true);
  assert.equal(sent[0]!.chatId, '-100123');
  assert.equal(sent[0]!.button, undefined);
  assert.match(sent[0]!.text, /Fire/u);
});

test('handler lets normal and unclear messages continue to the inbox', async () => {
  const { sent, handler } = harness();
  for (const text of ['fire show at the event', 'что делать при пожаре?', 'добавь задачу', 'привет']) {
    assert.equal(await handler.handle(message({ text })), false, text);
  }
  assert.equal(await handler.handle(message({ text: 'пожар' , forward_origin: { type: 'user' } })), false);
  assert.equal(await handler.handle({ update_id: 2, callback_query: { id: '1' } }), false);
  assert.equal(await handler.handle('garbage'), false);
  assert.equal(sent.length, 0);
});

test('handler ignores bots and a failed send continues into the normal flow', async () => {
  const { sent, handler } = harness();
  assert.equal(await handler.handle({ update_id: 3, message: { chat: { id: 7, type: 'private' }, from: { id: 8, is_bot: true }, text: 'пожар' } }), false);
  assert.equal(sent.length, 0);
  const failing = new EmergencyUpdates({ sendText: async () => { throw new Error('down'); }, sendLocationRequest: async () => { throw new Error('down'); } }, new EmergencyState());
  const original = console.error;
  console.error = () => undefined;
  try { assert.equal(await failing.handle(message({ text: 'пожар' })), false); } finally { console.error = original; }
});

test('a location is answered only during an active emergency, then expires; it is never stored', async () => {
  let clock = 1_000_000;
  const { sent, handler } = harness(() => clock);
  const location = { location: { latitude: 43.238123, longitude: 76.945123, horizontal_accuracy: 30 } };
  assert.equal(await handler.handle(message(location)), false);
  assert.equal(sent.length, 0);
  await handler.handle(message({ text: 'ауырып жатыр, есінен танды' }));
  assert.equal(await handler.handle(message(location)), true);
  const reply = sent.at(-1)!.text;
  assert.match(reply, /43\.23812, 76\.94512/u);
  assert.match(reply, /Орналасқан жеріңіз/u);
  assert.equal(await handler.handle(message({ location: { latitude: 1, longitude: 1, live_period: 60 } })), false);
  clock += 16 * 60_000;
  assert.equal(await handler.handle(message(location)), false);
});

test('coordinates never reach the log or the database writes of the handler', async () => {
  const logs: string[] = [];
  const queries: unknown[][] = [];
  const state = new EmergencyState({ key: Buffer.alloc(32, 1), accountId: 'acct', pool: { query: (async (...args: unknown[]) => { queries.push(args); return { rows: [] }; }) as never } });
  const sent: string[] = [];
  const handler = new EmergencyUpdates({ sendText: async (_c, t) => { sent.push(t); }, sendLocationRequest: async (_c, t) => { sent.push(t); } }, state);
  const originalLog = console.log; const originalError = console.error;
  console.log = (...args) => { logs.push(args.join(' ')); }; console.error = (...args) => { logs.push(args.join(' ')); };
  try {
    await handler.handle(message({ text: 'пожар' }));
    await handler.handle(message({ location: { latitude: 43.111119, longitude: 76.222229 } }));
  } finally { console.log = originalLog; console.error = originalError; }
  assert.equal(sent.length, 2);
  assert.deepEqual(logs, []);
  assert.ok(queries.length >= 1);
  assert.ok(!JSON.stringify(queries).includes('43.1111'));
});

test('handler rate-limits one chat but passes the overflow on to the normal flow', async () => {
  const { handler } = harness();
  const results: boolean[] = [];
  for (let index = 0; index < 10; index++) results.push(await handler.handle(message({ text: 'пожар' })));
  assert.equal(results.filter(Boolean).length, 8);
  assert.equal(results[9], false);
});

test('poller ingestion: an emergency update is consumed before the inbox, others are enqueued', async () => {
  const enqueued: string[] = [];
  const { handler } = harness();
  const updates = [message({ text: 'пожар!' }), { ...message({ text: 'напомни завтра про отчет' }), update_id: 2 }];
  const request = (async () => new Response(JSON.stringify({ ok: true, result: updates }), { status: 200 })) as unknown as typeof fetch;
  const next = await pollTelegramBatch({ token: '123:abc', account: 'acct', request, emergency: handler,
    enqueue: async (event) => { enqueued.push(event.input.kind === 'text' ? event.input.text : event.input.kind); } });
  assert.equal(next, 3);
  assert.deepEqual(enqueued, ['напомни завтра про отчет']);
});

// ---------- planner intent ----------

test('planner: the emergency intent exists only when offered', () => {
  const plan = parsePlan({ kind: 'emergency', category: 'fire' });
  assert.equal(plan.kind, 'emergency');
  assert.throws(() => parsePlan({ kind: 'emergency', category: 'volcano' }));
  assert.throws(() => parsePlan({ kind: 'emergency', category: 'fire', extra: 1 }));
  const base = { anyOf: [{ type: 'object' }] };
  assert.equal(withEmergency(base, {}), base);
  const offered = withEmergency(base, { emergency: true }) as { anyOf: unknown[] };
  assert.equal(offered.anyOf.length, 2);
  const input = { content: { kind: 'text', text: 'x' }, timezone: 'Asia/Almaty', now: '2026-12-08T09:00:00.000Z' } as PlannerInput;
  assert.ok(!planningInstructions(input).includes('emergency is available'));
  assert.ok(planningInstructions({ ...input, emergency: true }).includes('emergency is available'));
  const typed: Plan = plan;
  assert.ok(typed);
});

const now = '2026-12-08T09:00:00.000Z';
class MemoryJournal implements Journal {
  async find(): Promise<JournalAction | null> { return null; }
  async get(): Promise<JournalAction | null> { return null; }
  async prepare(_event: ChannelEvent, data: ActionData): Promise<JournalAction> { return { ...data, id: randomUUID(), ownerKey: 'o', version: 0 }; }
  async save(): Promise<JournalAction | null> { return null; }
}
const event = (text: string, senderId = 'user-1', chatId = senderId): ChannelEvent => ({ provider: 'telegram', accountId: 'bot', chatId, senderId,
  eventId: text, receivedAt: now, provenance: 'direct', input: { kind: 'text', text } });

function routed(plan: Plan | Error, withEmergency = true) {
  const inputs: PlannerInput[] = [];
  const calls: Array<{ category: string; language: string }> = [];
  const agent = new BrainAgent({ plan: async (input) => { inputs.push(input); if (plan instanceof Error) throw plan; return plan; } }, new MemoryJournal(), () => Date.parse(now));
  const account: AgentAccount = { workspace: { findByTitle: async () => [] } as unknown as Workspace, timezone: 'Asia/Almaty',
    ...(withEmergency ? { emergency: async (category, language) => { calls.push({ category, language });
      const help = emergencyReply(category, language, { privateChat: true });
      return { text: help.text, locationRequest: { button: help.locationButton! } }; } } : {}) };
  return { inputs, calls, send: (text: string) => agent.respond(event(text), account, async () => { throw new Error('no voice'); }) };
}

test('planner intent: a phrasing the matcher misses is routed to emergency help with a location button', async () => {
  const run = routed({ kind: 'emergency', category: 'medical' });
  const reply = await run.send('сосед за стеной упал и не шевелится, там тишина');
  assert.equal(detectEmergency('сосед за стеной упал и не шевелится, там тишина').level, 'none', 'the matcher alone misses this');
  assert.equal(run.inputs[0]?.emergency, true);
  assert.deepEqual(run.calls, [{ category: 'medical', language: 'ru' }]);
  assert.match(reply.text, /103/u);
  assert.ok(reply.locationRequest);
});

test('planner intent: without the account hook the intent is never offered and is not acted on', async () => {
  const run = routed({ kind: 'emergency', category: 'fire' }, false);
  const reply = await run.send('сосед за стеной упал и не шевелится');
  assert.notEqual(run.inputs[0]?.emergency, true);
  assert.equal(run.calls.length, 0);
  assert.ok(!reply.locationRequest);
});

// ---------- PostgreSQL ----------

const databaseUrl = process.env.BRAIN_TEST_DATABASE_URL;

test('PostgreSQL: the emergency marker is shared between processes, expires, and holds no coordinates', { skip: !databaseUrl }, async () => {
  const schema = `test_emergency_${randomUUID().replaceAll('-', '')}`;
  const owner = new pg.Pool({ connectionString: databaseUrl });
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  try {
    await owner.query(`CREATE SCHEMA ${schema}`);
    const migration = await readFile('migrations/056_emergency_sessions.sql', 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    const key = Buffer.alloc(32, 7);
    const worker = new EmergencyState({ pool, key, accountId: 'bot' });
    const poller = new EmergencyState({ pool, key, accountId: 'bot' });
    assert.equal(await poller.active('42'), null);
    await worker.mark('42', 'kk');
    assert.deepEqual(await poller.active('42'), { language: 'kk' });
    assert.equal(await poller.active('43'), null);
    const { rows } = await pool.query<Record<string, unknown>>('SELECT * FROM emergency_sessions');
    assert.equal(rows.length, 1);
    assert.deepEqual(Object.keys(rows[0]!).sort(), ['expires_at', 'language', 'subject_key']);
    assert.match(String(rows[0]!.subject_key), /^[0-9a-f]{64}$/u);
    await pool.query("UPDATE emergency_sessions SET expires_at = statement_timestamp() - interval '1 second'");
    assert.equal(await new EmergencyState({ pool, key, accountId: 'bot' }).active('42'), null);
    await poller.purge();
    assert.equal((await pool.query('SELECT 1 FROM emergency_sessions')).rowCount, 0);
  } finally {
    await pool.end();
    try { await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await owner.end(); }
  }
});
