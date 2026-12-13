import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import type { AgentReply } from '../src/agent.js';
import type { ChannelEvent } from '../src/channels.js';
import { boundedFacts, memoryButtonCommand, userMemoryCommand, userMemoryPlanning, UserMemoryStore,
  type AddMemoryResult, type EditMemoryResult, type MemorySource, type UserMemory, type UserMemoryCommandOptions } from '../src/user-memory.js';
import { maxMemories, sameMemory, type MemoryKind } from '../src/user-memory-text.js';

const alice = 'a'.repeat(64);
const bob = 'b'.repeat(64);
const key = Buffer.alloc(32, 47);

/** Mirrors the PostgreSQL store's owner scoping so command flows run without a database. */
class FakeStore {
  readonly memories = new Map<string, UserMemory[]>();
  readonly edits = new Map<string, string>();
  readonly offers = new Map<string, { content: string; kind: MemoryKind }>();
  readonly forgetAll = new Map<string, string>();
  #tick = 0;

  async list(subject: string) { return [...(this.memories.get(subject) ?? [])]; }
  async promptFacts(subject: string) { return boundedFacts(await this.list(subject)); }
  async add(subject: string, input: { content: string; kind: MemoryKind; source: MemorySource }): Promise<AddMemoryResult> {
    const existing = await this.list(subject);
    const duplicate = existing.find((memory) => sameMemory(memory.content, input.content));
    if (duplicate) return { status: 'duplicate', memory: duplicate };
    if (existing.length >= maxMemories) return { status: 'full' };
    const at = new Date(Date.UTC(2026, 11, 7, 0, 0, this.#tick++)).toISOString();
    const memory = { id: randomUUID(), ...input, createdAt: at, updatedAt: at };
    this.memories.set(subject, [memory, ...existing]);
    return { status: 'saved', memory };
  }
  async remove(subject: string, id: string) {
    const existing = await this.list(subject);
    const found = existing.find((memory) => memory.id === id);
    if (!found) return null;
    this.memories.set(subject, existing.filter((memory) => memory.id !== id));
    if (this.edits.get(subject) === id) this.edits.delete(subject);
    return found;
  }
  async beginEdit(subject: string, id: string) {
    const found = (await this.list(subject)).find((memory) => memory.id === id) ?? null;
    if (found) this.edits.set(subject, id);
    return found;
  }
  async pendingEdit(subject: string) {
    const id = this.edits.get(subject);
    return (await this.list(subject)).find((memory) => memory.id === id) ?? null;
  }
  async cancelEdit(subject: string) { return this.edits.delete(subject); }
  async applyEdit(subject: string, id: string, content: string): Promise<EditMemoryResult> {
    if (this.edits.get(subject) !== id) return { status: 'missing' };
    this.edits.delete(subject);
    const existing = await this.list(subject);
    const duplicate = existing.find((memory) => memory.id !== id && sameMemory(memory.content, content));
    if (duplicate) return { status: 'duplicate', memory: duplicate };
    const target = existing.find((memory) => memory.id === id);
    if (!target) return { status: 'missing' };
    const memory = { ...target, content };
    this.memories.set(subject, existing.map((item) => item.id === id ? memory : item));
    return { status: 'updated', memory };
  }
  async offer(subject: string, fact: { content: string; kind: MemoryKind }) {
    const token = randomBytes(16).toString('base64url');
    this.offers.set(`${subject}:${token}`, fact);
    return token;
  }
  async acceptOffer(subject: string, token: string) {
    const fact = this.offers.get(`${subject}:${token}`);
    if (!fact) return null;
    this.offers.delete(`${subject}:${token}`);
    return this.add(subject, { ...fact, source: 'confirmed-suggestion' });
  }
  async beginForgetAll(subject: string) {
    const count = (await this.list(subject)).length;
    if (!count) return null;
    const token = randomBytes(16).toString('base64url');
    this.forgetAll.set(subject, token);
    return { token, count };
  }
  async confirmForgetAll(subject: string, token: string) {
    if (this.forgetAll.get(subject) !== token) return null;
    this.forgetAll.delete(subject);
    const count = (await this.list(subject)).length;
    this.memories.delete(subject);
    this.edits.delete(subject);
    return count;
  }
}

type Store = UserMemoryCommandOptions['store'];

function message(text: string, senderId = 'alice', overrides: Partial<ChannelEvent> = {}): ChannelEvent {
  return { provider: 'telegram', accountId: 'fixture-bot', eventId: randomUUID(), receivedAt: '2026-12-07T09:00:00.000Z',
    chatId: senderId, senderId, provenance: 'direct', input: { kind: 'text', text }, ...overrides };
}

function tap(data: string, senderId = 'alice'): ChannelEvent {
  return { ...message('', senderId), input: { kind: 'decision', callbackId: 'callback', data } };
}

function setup(store: Store = new FakeStore(), subject = alice, active = true) {
  let checks = 0;
  const options: UserMemoryCommandOptions = { subject, store, checkAccess: async () => {
    checks++;
    if (!active) throw new Error('inactive');
  } };
  return { store, options, checks: () => checks, send: (event: ChannelEvent) => userMemoryCommand(event, options) };
}

function buttonData(reply: AgentReply | null, label: string | RegExp): string {
  const found = reply?.buttons?.find((button) => typeof label === 'string' ? button.text === label : label.test(button.text));
  assert.ok(found, `missing button ${String(label)} in ${JSON.stringify(reply)}`);
  return found.data;
}

test('captures a fact in Russian, English and Kazakh and can undo it', async () => {
  const { store, send } = setup();
  const ru = await send(message('Запомни, что я не работаю по воскресеньям'));
  assert.equal(ru?.text, 'Запомнил: вы не работаете по воскресеньям.');
  assert.match(buttonData(ru, 'Отменить'), /^um:u:ru:[0-9a-f-]{36}$/u);
  const en = await send(message('remember I prefer meetings after 11'));
  assert.equal(en?.text, 'Got it, I’ll remember: you prefer meetings after 11.');
  const kk = await send(message('есіңде сақта, мен жексенбіде жұмыс істемеймін'));
  assert.equal(kk?.text, 'Есте сақтадым: сіз жексенбіде жұмыс істемейсіз.');
  assert.deepEqual((await store.list(alice)).map(({ content, source, kind }) => [content, source, kind]), [
    ['мен жексенбіде жұмыс істемеймін', 'explicit', 'routine'],
    ['I prefer meetings after 11', 'explicit', 'preference'],
    ['я не работаю по воскресеньям', 'explicit', 'routine'],
  ]);
  assert.equal((await send(message('запомни, что я не работаю по воскресеньям.')))?.text,
    'Это я уже помню: вы не работаете по воскресеньям.');
  assert.equal((await send(tap(buttonData(ru, 'Отменить'))))?.text, 'Хорошо, забыл: вы не работаете по воскресеньям.');
  assert.equal((await store.list(alice)).length, 2);
  assert.equal((await send(tap(buttonData(ru, 'Отменить'))))?.text, 'Эта кнопка больше не действует.');
  assert.equal((await send(message('запомни это')))?.text, 'Что запомнить? Например: «Запомни, что я не работаю по воскресеньям».');
});

test('refuses secrets and texts over the limits without storing them', async () => {
  const { store, send } = setup();
  for (const text of ['запомни мой пароль от почты: qwerty123', 'remember my card number 4111 1111 1111 1111',
    'есіңде сақта, растау коды 482913']) {
    const reply = await send(message(text));
    assert.match(reply?.text ?? '', /пароли|passwords|құпия сөздерді/iu, text);
    assert.equal(reply?.buttons, undefined);
  }
  assert.equal((await send(message(`запомни, что ${'я люблю кофе '.repeat(30)}`)))?.text,
    'Это слишком длинно для памяти — уложитесь, пожалуйста, в 300 символов.');
  assert.equal((await store.list(alice)).length, 0);
  for (let index = 0; index < maxMemories; index++) {
    await store.add(alice, { content: `факт номер ${index}`, kind: 'fact', source: 'explicit' });
  }
  assert.equal((await send(message('remember that I like tea')))?.text,
    'I already remember 100 things about you, which is my limit. Remove something with /memory and I’ll save this.');
  assert.equal((await store.list(alice)).length, maxMemories);
});

test('lists memories with per-item buttons, pages, deletes one and forgets by phrase', async () => {
  const { store, send } = setup();
  assert.match((await send(message('Что ты обо мне помнишь?')))?.text ?? '', /^Пока я ничего о вас не запомнил/u);
  const facts = ['я не работаю по воскресеньям', 'моя сестра живёт в Астане', 'я предпочитаю встречи после 11'];
  for (const content of facts) await store.add(alice, { content, kind: 'fact', source: 'explicit' });
  const list = await send(message('что ты обо мне помнишь'));
  assert.equal(list?.text, ['Вот что я о вас помню:', '1. Вы предпочитаете встречи после 11', '2. Ваша сестра живёт в Астане',
    '3. Вы не работаете по воскресеньям', '', 'Чтобы что-то убрать, нажмите «Удалить» или напишите «забудь, что …».'].join('\n'));
  assert.deepEqual(list?.buttons?.map(({ text }) => text), ['Удалить 1', 'Изменить 1', 'Удалить 2', 'Изменить 2', 'Удалить 3', 'Изменить 3', 'Забыть всё']);
  assert.ok(list?.buttons?.every(({ data }) => Buffer.byteLength(data) <= 64));
  const english = await send(message('/memory'));
  assert.match(english?.text ?? '', /^Here’s what I remember about you:\n1\. Вы предпочитаете/u);
  assert.match((await send(message('Мен туралы не білесің?')))?.text ?? '', /^Сіз туралы есімде барлары:/u);

  assert.equal((await send(tap(buttonData(list, 'Удалить 2'))))?.text, 'Готово, забыл: ваша сестра живёт в Астане.');
  assert.equal((await send(message('забудь, что я не работаю по воскресеньям')))?.text, 'Готово, забыл: вы не работаете по воскресеньям.');
  assert.equal((await send(message('забудь, что у меня есть собака')))?.text, 'Не нашёл такого среди того, что помню о вас. Список — /memory.');
  assert.deepEqual((await store.list(alice)).map(({ content }) => content), ['я предпочитаю встречи после 11']);

  await store.add(alice, { content: 'по пятницам я работаю из дома', kind: 'routine', source: 'explicit' });
  await store.add(alice, { content: 'по пятницам у меня теннис', kind: 'routine', source: 'explicit' });
  const ambiguous = await send(message('забудь: по пятницам'));
  assert.match(ambiguous?.text ?? '', /^Под это подходит несколько пунктов\. Какой забыть\?\n1\. /u);
  assert.equal(ambiguous?.buttons?.length, 2);
  assert.match((await send(tap(ambiguous!.buttons![0]!.data)))?.text ?? '', /^Готово, забыл:/u);
  assert.equal((await store.list(alice)).length, 2);

  for (let index = 0; index < 10; index++) await store.add(alice, { content: `факт ${index}`, kind: 'fact', source: 'explicit' });
  const first = await send(message('/memory'));
  assert.match(first?.text ?? '', /Showing 1–8 of 12\./u);
  const second = await send(tap(buttonData(first, 'Show more')));
  assert.match(second?.text ?? '', /^Here’s what I remember about you:\n9\. /u);
  assert.match(second?.text ?? '', /Showing 9–12 of 12\./u);
});

test('forgetting everything needs the owner’s confirmation button', async () => {
  const { store, send } = setup();
  assert.equal((await send(message('забудь всё обо мне')))?.text, 'Я пока ничего о вас не помню.');
  await store.add(alice, { content: 'я не работаю по воскресеньям', kind: 'routine', source: 'explicit' });
  await store.add(alice, { content: 'I like green tea', kind: 'preference', source: 'explicit' });
  await store.add(bob, { content: 'I like coffee', kind: 'preference', source: 'explicit' });
  const prompt = await send(message('Забудь всё обо мне'));
  assert.equal(prompt?.text, 'Забыть всё, что я о вас помню (2)? Это нельзя отменить.');
  assert.equal((await store.list(alice)).length, 2);
  const confirm = buttonData(prompt, 'Да, забыть всё');
  // Another person cannot use the owner's confirmation.
  assert.equal((await setup(store, bob).send(tap(confirm, 'bob')))?.text, 'Эта кнопка больше не действует.');
  assert.equal((await send(tap(confirm)))?.text, 'Готово: забыл всё, что помнил о вас (2).');
  assert.equal((await send(tap(confirm)))?.text, 'Эта кнопка больше не действует.');
  assert.equal((await store.list(alice)).length, 0);
  assert.equal((await store.list(bob)).length, 1);
  const english = await send(message('forget everything about me'));
  assert.equal(english?.text, 'I don’t remember anything about you yet.');
});

test('editing replaces the text with the owner’s next message', async () => {
  const { store, send } = setup();
  const { memory } = await store.add(alice, { content: 'я не работаю по воскресеньям', kind: 'routine', source: 'explicit' }) as { memory: UserMemory };
  const list = await send(message('/memory'));
  const prompt = await send(tap(buttonData(list, 'Edit 1')));
  assert.equal(prompt?.text, 'Send the new text to replace: вы не работаете по воскресеньям. To keep it as it is, say “cancel”.');
  assert.equal(prompt?.buttons?.[0]?.data, 'um:c:en');
  assert.equal(await send(message('/tasks')), null);
  assert.equal((await send(message('я не работаю по субботам')))?.text, 'Исправил. Теперь помню: вы не работаете по субботам.');
  assert.deepEqual((await store.list(alice)).map(({ id, content }) => [id, content]), [[memory.id, 'я не работаю по субботам']]);
  assert.equal(await send(message('Добавь задачу купить хлеб')), null);

  await send(tap(`um:e:ru:${memory.id}`));
  assert.equal((await send(message('поправь: я не работаю по субботам и воскресеньям')))?.text,
    'Исправил. Теперь помню: вы не работаете по субботам и воскресеньям.');
  await send(tap(`um:e:ru:${memory.id}`));
  assert.match((await send(message('мой пароль qwerty')))?.text ?? '', /^Такое я не запоминаю.*\nПришлите другой вариант/su);
  assert.equal((await send(message('отмена')))?.text, 'Хорошо, оставил как было.');
  assert.equal(await send(message('я снова отдыхаю')), null);
  assert.equal((await store.list(alice))[0]?.content, 'я не работаю по субботам и воскресеньям');
});

test('ignores forwarded, group and other people’s input, and checks access before changes', async () => {
  const { store, send, checks } = setup();
  for (const event of [message('запомни, что я веган', 'alice', { provenance: 'forwarded' }),
    message('запомни, что я веган', 'alice', { chatId: '-100123' }), tap('c:other-feature'),
    { ...message(''), input: { kind: 'voice' as const, fileId: 'voice', durationSeconds: 3 } }]) {
    assert.equal(await send(event), null);
  }
  assert.equal((await store.list(alice)).length, 0);
  assert.equal(checks(), 0);
  await assert.rejects(setup(store, alice, false).send(message('запомни, что я веган')), /inactive/u);
  assert.equal((await store.list(alice)).length, 0);
});

test('WhatsApp memory buttons become typed commands that work the same way', async () => {
  const { store, send } = setup(new FakeStore());
  const saved = await send(message('запомни, что я веган', 'alice', { provider: 'whatsapp' }));
  const undo = buttonData(saved, 'Отменить');
  const typed = memoryButtonCommand(undo);
  assert.match(typed ?? '', /^\/memory-undo [0-9a-f-]{36} ru$/u);
  assert.equal(memoryButtonCommand('u:not-memory:0'), null);
  assert.equal((await send(message(typed!, 'alice', { provider: 'whatsapp' })))?.text, 'Хорошо, забыл: вы веган.');
  await store.add(alice, { content: 'I like tea', kind: 'preference', source: 'explicit' });
  const prompt = await send(message('forget everything about me', 'alice', { provider: 'whatsapp' }));
  const command = memoryButtonCommand(buttonData(prompt, 'Yes, forget everything'));
  assert.match(command ?? '', /^\/memory-forget-all-confirm [A-Za-z0-9_-]{22} en$/u);
  assert.equal((await send(message(command!, 'alice', { provider: 'whatsapp' })))?.text,
    'Done. I’ve forgotten everything I remembered about you (1).');
  assert.equal((await send(message('/memory-forget-all ru', 'alice', { provider: 'whatsapp' })))?.text, 'Я пока ничего о вас не помню.');
});

test('the planner sees bounded facts and suggestions wait for the owner’s button', async () => {
  const store = new FakeStore();
  for (let index = 0; index < 60; index++) await store.add(alice, { content: `fact ${index} ${'x'.repeat(20)}`, kind: 'fact', source: 'explicit' });
  const planning = userMemoryPlanning(setup(store).options as UserMemoryCommandOptions & { store: FakeStore });
  const facts = await planning.facts();
  assert.ok(facts.length <= 50);
  assert.ok(facts.reduce((total, fact) => total + fact.text.length, 0) <= 2000);
  assert.equal(facts[0]?.text.startsWith('fact 59 '), true);

  const other = new FakeStore();
  const plan = userMemoryPlanning(setup(other).options as UserMemoryCommandOptions & { store: FakeStore });
  const offer = await plan.offer({ text: 'я не работаю по воскресеньям', kind: 'routine' }, 'ru');
  assert.equal(offer.text, 'Запомнить на будущее: вы не работаете по воскресеньям?');
  assert.equal((await other.list(alice)).length, 0);
  const save = buttonData(offer, 'Запомнить');
  assert.equal((await setup(other, bob).send(tap(save, 'bob')))?.text, 'Эта кнопка больше не действует.');
  assert.equal((await setup(other).send(tap(save)))?.text, 'Запомнил: вы не работаете по воскресеньям.');
  assert.equal((await other.list(alice))[0]?.source, 'confirmed-suggestion');
  assert.equal((await plan.offer({ text: 'мой пароль qwerty123', kind: 'fact' }, 'ru')).text, 'Понял. Чем помочь?');
  assert.equal((await plan.offer({ text: 'я не работаю по воскресеньям', kind: 'routine' }, 'ru')).text,
    'Это я уже помню: вы не работаете по воскресеньям.');
  assert.equal((await plan.spoken('запомни, что я веган', 'ru'))?.text, 'Запомнил: вы веган.');
  assert.equal(await plan.spoken('добавь встречу завтра в 10'), null);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

async function withSchema(run: (pool: pg.Pool) => Promise<void>) {
  const schema = 'test_user_memory_' + randomUUID().replaceAll('-', '');
  const schemaOwner = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: '-c search_path=' + schema });
  try {
    await schemaOwner.query(`CREATE SCHEMA ${schema}`);
    const migration = await readFile('migrations/047_user_memories.sql', 'utf8');
    await pool.query(migration);
    await pool.query(migration);
    await run(pool);
  } finally {
    await pool.end();
    try { await schemaOwner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await schemaOwner.end(); }
  }
}

test('PostgreSQL store keeps each person’s memory sealed and separate, even with forged buttons', { skip: !nativeUrl }, async () => {
  await withSchema(async (pool) => {
    const store = new UserMemoryStore(pool, key);
    const owner = setup(store, alice);
    const intruder = setup(store, bob);
    const saved = await owner.send(message('запомни, что я не работаю по воскресеньям'));
    assert.equal(saved?.text, 'Запомнил: вы не работаете по воскресеньям.');
    await intruder.send(message('remember that I like coffee', 'bob'));
    const raw = await pool.query<{ sealed_content: Buffer }>('SELECT sealed_content FROM user_memories');
    assert.equal(raw.rowCount, 2);
    assert.ok(raw.rows.every(({ sealed_content }) => !sealed_content.toString('utf8').includes('воскрес')
      && !sealed_content.toString('utf8').includes('coffee')));

    const list = await owner.send(message('/memory'));
    const [deleteData, editData] = [buttonData(list, 'Delete 1'), buttonData(list, 'Edit 1')];
    // Bob replays Alice's callback data: nothing of Alice's is read, edited or deleted.
    for (const data of [deleteData, editData, deleteData.replace(':en:', ':ru:'), buttonData(saved, 'Отменить')]) {
      assert.equal((await intruder.send(tap(data, 'bob')))?.text, data.includes(':ru:') ? 'Эта кнопка больше не действует.' : 'This button is no longer available.');
    }
    assert.equal(await store.pendingEdit(bob), null);
    assert.equal(await intruder.send(message('я веган', 'bob')), null);
    assert.equal((await intruder.send(message('забудь, что я не работаю по воскресеньям', 'bob')))?.text,
      'Не нашёл такого среди того, что помню о вас. Список — /memory.');
    const forgetAll = await owner.send(message('Забудь всё обо мне'));
    assert.equal((await intruder.send(tap(buttonData(forgetAll, 'Да, забыть всё'), 'bob')))?.text, 'Эта кнопка больше не действует.');
    assert.deepEqual((await store.list(alice)).map(({ content }) => content), ['я не работаю по воскресеньям']);
    assert.deepEqual((await store.list(bob)).map(({ content }) => content), ['I like coffee']);
    // A sealed row moved to another owner cannot be opened.
    await pool.query('UPDATE user_memories SET subject_key = $1 WHERE subject_key = $2', ['c'.repeat(64), alice]);
    await assert.rejects(store.list('c'.repeat(64)), /could not be read/u);
    await pool.query('UPDATE user_memories SET subject_key = $1 WHERE subject_key = $2', [alice, 'c'.repeat(64)]);

    // Edit, then forget everything with the real confirmation.
    await owner.send(tap(editData));
    assert.equal((await owner.send(message('я не работаю по субботам')))?.text, 'Исправил. Теперь помню: вы не работаете по субботам.');
    const confirm = await owner.send(message('Забудь всё обо мне'));
    assert.equal((await owner.send(tap(buttonData(confirm, 'Да, забыть всё'))))?.text, 'Готово: забыл всё, что помнил о вас (1).');
    assert.equal((await store.list(alice)).length, 0);
    assert.equal((await store.list(bob)).length, 1);
  });
});

test('PostgreSQL store enforces limits, single-use suggestions and prompt expiry', { skip: !nativeUrl }, async () => {
  await withSchema(async (pool) => {
    const store = new UserMemoryStore(pool, key);
    const results = await Promise.all(Array.from({ length: maxMemories + 5 }, (_value, index) =>
      store.add(alice, { content: `факт номер ${index}`, kind: 'fact', source: 'explicit' })));
    assert.equal(results.filter(({ status }) => status === 'saved').length, maxMemories);
    assert.equal(results.filter(({ status }) => status === 'full').length, 5);
    assert.equal((await store.add(alice, { content: 'Факт номер 1.', kind: 'fact', source: 'explicit' })).status, 'duplicate');
    assert.equal((await store.promptFacts(alice)).length, 50);
    await store.clear(alice);

    const token = await store.offer(alice, { content: 'я не работаю по воскресеньям', kind: 'routine' });
    assert.equal(await store.acceptOffer(bob, token), null);
    const accepted = await Promise.all([store.acceptOffer(alice, token), store.acceptOffer(alice, token)]);
    assert.equal(accepted.filter((result) => result?.status === 'saved').length, 1);
    assert.equal((await store.list(alice))[0]?.source, 'confirmed-suggestion');
    const raw = await pool.query<{ sealed_payload: Buffer | null; token_hash: string }>('SELECT sealed_payload, token_hash FROM user_memory_prompts');
    assert.equal(raw.rowCount, 0);

    const [memory] = await store.list(alice);
    await store.beginEdit(alice, memory!.id);
    await store.offer(alice, { content: 'я люблю чай', kind: 'preference' });
    await pool.query("UPDATE user_memory_prompts SET expires_at = statement_timestamp() - interval '1 second'");
    assert.equal(await store.pendingEdit(alice), null);
    await store.purge();
    assert.equal((await pool.query('SELECT 1 FROM user_memory_prompts')).rowCount, 0);
    assert.equal((await store.list(alice)).length, 1);
    assert.equal(await store.remove(alice, 'not-a-uuid'), null);
  });
});
