import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import type { UserMemoryFact } from './agent-contracts.js';
import type { ChannelEvent } from './channels.js';
import { checkMemoryText, describeMemory, detectLanguage, maxMemories, maxMemoryLength, memoryKind, memoryMatchScore,
  parseMemoryRequest, promptMemoryChars, promptMemoryItems, sameMemory, type MemoryKind, type MemoryLanguage,
  type MemoryRequest } from './user-memory-text.js';

export type MemorySource = 'explicit' | 'confirmed-suggestion';
export type UserMemory = { id: string; content: string; kind: MemoryKind; source: MemorySource; createdAt: string; updatedAt: string };
export type AddMemoryResult = { status: 'saved' | 'duplicate'; memory: UserMemory } | { status: 'full' };
export type EditMemoryResult = { status: 'updated' | 'duplicate'; memory: UserMemory } | { status: 'missing' };

type MemoryRow = { id: string; kind: MemoryKind; source: MemorySource; sealed_content: Buffer; created_at: Date; updated_at: Date };
type Queryable = Pick<PoolClient, 'query'>;

const subjectKey = z.string().regex(/^[0-9a-f]{64}$/u);
const memoryId = z.uuid();
const promptToken = z.string().regex(/^[A-Za-z0-9_-]{22}$/u);
const suggestionPayload = z.strictObject({ content: z.string().min(1).max(maxMemoryLength * 4), kind: z.enum(['preference', 'fact', 'routine']) });
const columns = 'id, kind, source, sealed_content, created_at, updated_at';
const editMinutes = 10;
const forgetAllMinutes = 10;
const suggestionHours = 24;
const maxSuggestions = 20;
const pageSize = 8;

function derive(key: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync('sha256', key, '', purpose, 32));
}

/**
 * Long-term memory owned by one brAIn privacy subject. Every statement filters by subject_key, so a
 * memory ID or token from another person never matches. Content is sealed and bound to its owner and ID.
 */
export class UserMemoryStore {
  readonly #contentKey: Buffer;
  readonly #tokenKey: Buffer;

  constructor(private readonly pool: Pool, key: Buffer) {
    if (key.length !== 32) throw new Error('Invalid user memory key.');
    this.#contentKey = derive(key, 'brAIn user memory storage v1');
    this.#tokenKey = derive(key, 'brAIn user memory prompt v1');
  }

  /** Newest first. */
  async list(subject: string, db: Queryable = this.pool): Promise<UserMemory[]> {
    const owner = subjectKey.parse(subject);
    const { rows } = await db.query<MemoryRow>(`
      SELECT ${columns} FROM user_memories WHERE subject_key = $1
      ORDER BY created_at DESC, id DESC LIMIT ${maxMemories * 2}
    `, [owner]);
    return rows.map((row) => this.#open(owner, row));
  }

  async count(subject: string): Promise<number> {
    const { rows: [row] } = await this.pool.query<{ total: string }>(
      'SELECT count(*) AS total FROM user_memories WHERE subject_key = $1', [subjectKey.parse(subject)]);
    return Number(row?.total ?? 0);
  }

  /** Bounded newest-first facts for model prompts. */
  async promptFacts(subject: string): Promise<UserMemoryFact[]> {
    return boundedFacts(await this.list(subject));
  }

  async add(subject: string, input: { content: string; kind: MemoryKind; source: MemorySource }): Promise<AddMemoryResult> {
    const owner = subjectKey.parse(subject);
    const checked = checkMemoryText(input.content);
    if (!checked.ok) throw new Error('User memory text was not validated.');
    return this.#transaction(owner, (client) => this.#insert(client, owner, checked.text, input.kind, input.source));
  }

  async remove(subject: string, id: string): Promise<UserMemory | null> {
    const owner = subjectKey.parse(subject);
    if (!memoryId.safeParse(id).success) return null;
    const { rows: [row] } = await this.pool.query<MemoryRow>(
      `DELETE FROM user_memories WHERE subject_key = $1 AND id = $2 RETURNING ${columns}`, [owner, id.toLowerCase()]);
    return row ? this.#open(owner, row) : null;
  }

  async clear(subject: string, db: Queryable = this.pool): Promise<number> {
    const owner = subjectKey.parse(subject);
    await db.query('DELETE FROM user_memory_prompts WHERE subject_key = $1', [owner]);
    return (await db.query('DELETE FROM user_memories WHERE subject_key = $1', [owner])).rowCount ?? 0;
  }

  /** Remembers which memory the owner's next message replaces. Only one edit waits at a time. */
  async beginEdit(subject: string, id: string): Promise<UserMemory | null> {
    const owner = subjectKey.parse(subject);
    if (!memoryId.safeParse(id).success) return null;
    return this.#transaction(owner, async (client) => {
      const { rows: [row] } = await client.query<MemoryRow>(
        `SELECT ${columns} FROM user_memories WHERE subject_key = $1 AND id = $2 FOR UPDATE`, [owner, id.toLowerCase()]);
      if (!row) return null;
      await client.query(`DELETE FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'edit'`, [owner]);
      await client.query(`
        INSERT INTO user_memory_prompts (subject_key, token_hash, kind, memory_id, expires_at)
        VALUES ($1, $2, 'edit', $3, statement_timestamp() + make_interval(mins => ${editMinutes}))
      `, [owner, this.#hash(owner, randomBytes(16).toString('base64url')), row.id]);
      return this.#open(owner, row);
    });
  }

  async pendingEdit(subject: string): Promise<UserMemory | null> {
    const owner = subjectKey.parse(subject);
    const { rows: [row] } = await this.pool.query<MemoryRow>(`
      SELECT memory.id, memory.kind, memory.source, memory.sealed_content, memory.created_at, memory.updated_at
      FROM user_memory_prompts AS prompt
      JOIN user_memories AS memory ON memory.subject_key = prompt.subject_key AND memory.id = prompt.memory_id
      WHERE prompt.subject_key = $1 AND prompt.kind = 'edit' AND prompt.expires_at > statement_timestamp()
    `, [owner]);
    return row ? this.#open(owner, row) : null;
  }

  async cancelEdit(subject: string): Promise<boolean> {
    const owner = subjectKey.parse(subject);
    return ((await this.pool.query(`DELETE FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'edit'`, [owner])).rowCount ?? 0) > 0;
  }

  /** Consumes the waiting edit for exactly this memory and replaces its text. */
  async applyEdit(subject: string, id: string, content: string): Promise<EditMemoryResult> {
    const owner = subjectKey.parse(subject);
    const checked = checkMemoryText(content);
    if (!checked.ok || !memoryId.safeParse(id).success) throw new Error('User memory edit was not validated.');
    return this.#transaction(owner, async (client) => {
      const consumed = await client.query(`
        DELETE FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'edit' AND memory_id = $2
          AND expires_at > statement_timestamp() RETURNING memory_id
      `, [owner, id.toLowerCase()]);
      if (consumed.rowCount !== 1) return { status: 'missing' };
      const memories = await this.list(owner, client);
      const target = memories.find((memory) => memory.id === id.toLowerCase());
      if (!target) return { status: 'missing' };
      const duplicate = memories.find((memory) => memory.id !== target.id && sameMemory(memory.content, checked.text));
      if (duplicate) return { status: 'duplicate', memory: duplicate };
      const { rows: [row] } = await client.query<MemoryRow>(`
        UPDATE user_memories SET sealed_content = $3, kind = $4, updated_at = statement_timestamp()
        WHERE subject_key = $1 AND id = $2 RETURNING ${columns}
      `, [owner, target.id, this.#seal(owner, target.id, checked.text), memoryKind(checked.text)]);
      return { status: 'updated', memory: this.#open(owner, row!) };
    });
  }

  /** Stores a fact the assistant noticed so the owner can approve it with a button. Nothing is remembered yet. */
  async offer(subject: string, fact: { content: string; kind: MemoryKind }): Promise<string> {
    const owner = subjectKey.parse(subject);
    const checked = checkMemoryText(fact.content);
    if (!checked.ok) throw new Error('User memory suggestion was not validated.');
    const token = randomBytes(16).toString('base64url');
    const tokenHash = this.#hash(owner, token);
    const payload = JSON.stringify({ content: checked.text, kind: fact.kind });
    await this.#transaction(owner, async (client) => {
      await client.query(`
        DELETE FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'suggestion' AND (expires_at <= statement_timestamp()
          OR token_hash NOT IN (SELECT token_hash FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'suggestion'
            ORDER BY created_at DESC, token_hash LIMIT ${maxSuggestions - 1}))
      `, [owner]);
      await client.query(`
        INSERT INTO user_memory_prompts (subject_key, token_hash, kind, sealed_payload, expires_at)
        VALUES ($1, $2, 'suggestion', $3, statement_timestamp() + make_interval(hours => ${suggestionHours}))
      `, [owner, tokenHash, this.#sealPrompt(owner, tokenHash, payload)]);
    });
    return token;
  }

  /** Consumes an approved suggestion and remembers it. */
  async acceptOffer(subject: string, token: string): Promise<AddMemoryResult | null> {
    const owner = subjectKey.parse(subject);
    if (!promptToken.safeParse(token).success) return null;
    const tokenHash = this.#hash(owner, token);
    return this.#transaction(owner, async (client) => {
      const { rows: [prompt] } = await client.query<{ sealed_payload: Buffer }>(`
        DELETE FROM user_memory_prompts WHERE subject_key = $1 AND token_hash = $2 AND kind = 'suggestion'
          AND expires_at > statement_timestamp() RETURNING sealed_payload
      `, [owner, tokenHash]);
      if (!prompt) return null;
      const fact = suggestionPayload.parse(JSON.parse(this.#openPrompt(owner, tokenHash, prompt.sealed_payload)));
      const checked = checkMemoryText(fact.content);
      if (!checked.ok) return null;
      return this.#insert(client, owner, checked.text, fact.kind, 'confirmed-suggestion');
    });
  }

  async beginForgetAll(subject: string): Promise<{ token: string; count: number } | null> {
    const owner = subjectKey.parse(subject);
    return this.#transaction(owner, async (client) => {
      const { rows: [counted] } = await client.query<{ count: string }>(
        'SELECT count(*) AS count FROM user_memories WHERE subject_key = $1', [owner]);
      const count = Number(counted?.count ?? 0);
      if (!count) return null;
      const token = randomBytes(16).toString('base64url');
      await client.query(`DELETE FROM user_memory_prompts WHERE subject_key = $1 AND kind = 'forget-all'`, [owner]);
      await client.query(`
        INSERT INTO user_memory_prompts (subject_key, token_hash, kind, expires_at)
        VALUES ($1, $2, 'forget-all', statement_timestamp() + make_interval(mins => ${forgetAllMinutes}))
      `, [owner, this.#hash(owner, token)]);
      return { token, count };
    });
  }

  async confirmForgetAll(subject: string, token: string): Promise<number | null> {
    const owner = subjectKey.parse(subject);
    if (!promptToken.safeParse(token).success) return null;
    return this.#transaction(owner, async (client) => {
      const consumed = await client.query(`
        DELETE FROM user_memory_prompts WHERE subject_key = $1 AND token_hash = $2 AND kind = 'forget-all'
          AND expires_at > statement_timestamp() RETURNING token_hash
      `, [owner, this.#hash(owner, token)]);
      if (consumed.rowCount !== 1) return null;
      return this.clear(owner, client);
    });
  }

  async purge(): Promise<void> {
    await this.pool.query('DELETE FROM user_memory_prompts WHERE expires_at <= statement_timestamp()');
  }

  async #insert(client: Queryable, owner: string, content: string, kind: MemoryKind, source: MemorySource): Promise<AddMemoryResult> {
    const existing = await this.list(owner, client);
    const duplicate = existing.find((memory) => sameMemory(memory.content, content));
    if (duplicate) return { status: 'duplicate', memory: duplicate };
    if (existing.length >= maxMemories) return { status: 'full' };
    const id = randomUUID();
    const { rows: [row] } = await client.query<MemoryRow>(`
      INSERT INTO user_memories (subject_key, id, kind, source, sealed_content) VALUES ($1, $2, $3, $4, $5) RETURNING ${columns}
    `, [owner, id, kind, source, this.#seal(owner, id, content)]);
    return { status: 'saved', memory: this.#open(owner, row!) };
  }

  async #transaction<T>(owner: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN');
      // Serialises the owner's count limit, duplicate check and prompt consumption.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`brAIn user memory:${owner}`]);
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  #hash(owner: string, token: string): string {
    return createHmac('sha256', this.#tokenKey).update(JSON.stringify([owner, token])).digest('hex');
  }

  #seal(owner: string, id: string, content: string): Buffer {
    return this.#encrypt(JSON.stringify({ content }), [owner, id]);
  }

  #sealPrompt(owner: string, tokenHash: string, payload: string): Buffer {
    return this.#encrypt(payload, [owner, tokenHash, 'suggestion']);
  }

  #encrypt(plain: string, binding: string[]): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#contentKey, nonce);
    cipher.setAAD(Buffer.from(JSON.stringify(binding)));
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  #decrypt(sealed: Buffer, binding: string[]): string {
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.#contentKey, sealed.subarray(0, 12));
      decipher.setAAD(Buffer.from(JSON.stringify(binding)));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('User memory could not be read.');
    }
  }

  #openPrompt(owner: string, tokenHash: string, sealed: Buffer): string {
    return this.#decrypt(sealed, [owner, tokenHash, 'suggestion']);
  }

  #open(owner: string, row: MemoryRow): UserMemory {
    const { content } = z.strictObject({ content: z.string().min(1) }).parse(JSON.parse(this.#decrypt(row.sealed_content, [owner, row.id])));
    return { id: row.id, content, kind: row.kind, source: row.source,
      createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString() };
  }
}

/** Newest first, at most 50 facts and 2,000 characters in total. */
export function boundedFacts(memories: readonly Pick<UserMemory, 'content' | 'kind' | 'createdAt'>[]): UserMemoryFact[] {
  const facts: UserMemoryFact[] = [];
  let characters = 0;
  for (const memory of memories) {
    if (facts.length >= promptMemoryItems) break;
    const length = Array.from(memory.content).length;
    if (characters + length > promptMemoryChars) break;
    characters += length;
    facts.push({ text: memory.content, kind: memory.kind, savedAt: memory.createdAt });
  }
  return facts;
}

const copy = {
  en: {
    saved: (fact: string) => `Got it, I’ll remember: ${fact}.`,
    duplicate: (fact: string) => `I already remember that: ${fact}.`,
    undoButton: 'Undo',
    undone: (fact: string) => `Okay, I’ve forgotten it: ${fact}.`,
    secret: 'I don’t keep secrets like passwords, card or account numbers, API keys, tokens or one-time codes. A password manager is a safer place for them.',
    tooLong: `That’s too long for me to remember. Please keep it under ${maxMemoryLength} characters.`,
    invalid: 'I can’t save that text. Please write it again in plain words.',
    full: `I already remember ${maxMemories} things about you, which is my limit. Remove something with /memory and I’ll save this.`,
    emptyCapture: 'What should I remember? For example: “Remember that I don’t work on Sundays.”',
    header: 'Here’s what I remember about you:',
    empty: 'I don’t remember anything about you yet. You can tell me, for example: “Remember that I don’t work on Sundays.”',
    page: (from: number, to: number, total: number) => `Showing ${from}–${to} of ${total}.`,
    listHint: 'To remove something, tap Delete or say “forget that …”.',
    deleteButton: (position: number) => `Delete ${position}`,
    editButton: (position: number) => `Edit ${position}`,
    moreButton: 'Show more',
    forgetAllButton: 'Forget everything',
    deleted: (fact: string) => `Done, I’ve forgotten: ${fact}.`,
    notFound: 'I couldn’t find that among the things I remember about you. See the list with /memory.',
    which: 'Several things match. Which one should I forget?',
    forgetButton: (position: number) => `Forget ${position}`,
    forgetAllConfirm: (count: number) => `Forget everything I remember about you (${count})? This can’t be undone.`,
    forgetAllConfirmButton: 'Yes, forget everything',
    nothing: 'I don’t remember anything about you yet.',
    forgotAll: (count: number) => `Done. I’ve forgotten everything I remembered about you (${count}).`,
    editPrompt: (fact: string) => `Send the new text to replace: ${fact}. To keep it as it is, say “cancel”.`,
    cancelButton: 'Cancel',
    edited: (fact: string) => `Updated. Now I remember: ${fact}.`,
    editCancelled: 'Okay, I left it as it was.',
    editGone: 'That item is no longer in my memory. See the list with /memory.',
    editRetry: 'Send another version, or say “cancel”.',
    offer: (fact: string) => `Should I remember this for later: ${fact}?`,
    offerButton: 'Remember',
    acknowledge: 'Got it. What would you like me to do?',
    expired: 'This button is no longer available.',
  },
  ru: {
    saved: (fact: string) => `Запомнил: ${fact}.`,
    duplicate: (fact: string) => `Это я уже помню: ${fact}.`,
    undoButton: 'Отменить',
    undone: (fact: string) => `Хорошо, забыл: ${fact}.`,
    secret: 'Такое я не запоминаю: пароли, номера карт и счетов, ключи, токены и одноразовые коды лучше хранить в менеджере паролей.',
    tooLong: `Это слишком длинно для памяти — уложитесь, пожалуйста, в ${maxMemoryLength} символов.`,
    invalid: 'Не получилось сохранить этот текст. Напишите его, пожалуйста, обычными словами.',
    full: `Я уже помню о вас ${maxMemories} фактов — это мой предел. Уберите что-нибудь через /memory, и я запомню новое.`,
    emptyCapture: 'Что запомнить? Например: «Запомни, что я не работаю по воскресеньям».',
    header: 'Вот что я о вас помню:',
    empty: 'Пока я ничего о вас не запомнил. Скажите, например: «Запомни, что я не работаю по воскресеньям».',
    page: (from: number, to: number, total: number) => `Показаны ${from}–${to} из ${total}.`,
    listHint: 'Чтобы что-то убрать, нажмите «Удалить» или напишите «забудь, что …».',
    deleteButton: (position: number) => `Удалить ${position}`,
    editButton: (position: number) => `Изменить ${position}`,
    moreButton: 'Показать ещё',
    forgetAllButton: 'Забыть всё',
    deleted: (fact: string) => `Готово, забыл: ${fact}.`,
    notFound: 'Не нашёл такого среди того, что помню о вас. Список — /memory.',
    which: 'Под это подходит несколько пунктов. Какой забыть?',
    forgetButton: (position: number) => `Забыть ${position}`,
    forgetAllConfirm: (count: number) => `Забыть всё, что я о вас помню (${count})? Это нельзя отменить.`,
    forgetAllConfirmButton: 'Да, забыть всё',
    nothing: 'Я пока ничего о вас не помню.',
    forgotAll: (count: number) => `Готово: забыл всё, что помнил о вас (${count}).`,
    editPrompt: (fact: string) => `Пришлите новый текст вместо: ${fact}. Чтобы оставить как есть, напишите «отмена».`,
    cancelButton: 'Отмена',
    edited: (fact: string) => `Исправил. Теперь помню: ${fact}.`,
    editCancelled: 'Хорошо, оставил как было.',
    editGone: 'Этого пункта уже нет в памяти. Список — /memory.',
    editRetry: 'Пришлите другой вариант или напишите «отмена».',
    offer: (fact: string) => `Запомнить на будущее: ${fact}?`,
    offerButton: 'Запомнить',
    acknowledge: 'Понял. Чем помочь?',
    expired: 'Эта кнопка больше не действует.',
  },
  kk: {
    saved: (fact: string) => `Есте сақтадым: ${fact}.`,
    duplicate: (fact: string) => `Бұл есімде бар: ${fact}.`,
    undoButton: 'Қайтару',
    undone: (fact: string) => `Жарайды, ұмыттым: ${fact}.`,
    secret: 'Құпия сөздерді, карта не шот нөмірлерін, кілттерді, токендерді және бір реттік кодтарды есте сақтамаймын. Оларды құпия сөз менеджерінде сақтаған дұрыс.',
    tooLong: `Бұл есте сақтауға тым ұзақ. ${maxMemoryLength} таңбадан аспайтындай етіп жазыңыз.`,
    invalid: 'Бұл мәтінді сақтай алмадым. Қарапайым сөздермен қайта жазыңыз.',
    full: `Сіз туралы ${maxMemories} дерек есімде — бұл менің шегім. /memory арқылы бірдеңе өшірсеңіз, жаңасын сақтаймын.`,
    emptyCapture: 'Нені есте сақтайын? Мысалы: «Есіңде сақта, мен жексенбіде жұмыс істемеймін».',
    header: 'Сіз туралы есімде барлары:',
    empty: 'Сіз туралы әлі ештеңе сақтаған жоқпын. Мысалы, былай айтыңыз: «Есіңде сақта, мен жексенбіде жұмыс істемеймін».',
    page: (from: number, to: number, total: number) => `${total} ішінен ${from}–${to} көрсетілді.`,
    listHint: 'Бірдеңені өшіру үшін «Өшіру» түймесін басыңыз немесе «... екенін ұмыт» деп жазыңыз.',
    deleteButton: (position: number) => `${position}-ні өшіру`,
    editButton: (position: number) => `${position}-ні өзгерту`,
    moreButton: 'Тағы көрсету',
    forgetAllButton: 'Бәрін ұмыту',
    deleted: (fact: string) => `Дайын, ұмыттым: ${fact}.`,
    notFound: 'Сіз туралы есімдегілердің ішінен мұны таппадым. Тізім — /memory.',
    which: 'Бірнеше тармақ сәйкес келеді. Қайсысын ұмытайын?',
    forgetButton: (position: number) => `${position}-ні ұмыту`,
    forgetAllConfirm: (count: number) => `Сіз туралы есімдегінің бәрін (${count}) ұмытайын ба? Мұны қайтару мүмкін емес.`,
    forgetAllConfirmButton: 'Иә, бәрін ұмыт',
    nothing: 'Сіз туралы әлі ештеңе есімде жоқ.',
    forgotAll: (count: number) => `Дайын: сіз туралы есімдегінің бәрін ұмыттым (${count}).`,
    editPrompt: (fact: string) => `Мынаның орнына жаңа мәтін жіберіңіз: ${fact}. Өзгертпеу үшін «бас тарт» деп жазыңыз.`,
    cancelButton: 'Бас тарту',
    edited: (fact: string) => `Түзеттім. Енді есімде: ${fact}.`,
    editCancelled: 'Жарайды, бұрынғыдай қалдырдым.',
    editGone: 'Бұл тармақ енді есімде жоқ. Тізім — /memory.',
    editRetry: 'Басқа нұсқасын жіберіңіз немесе «бас тарт» деп жазыңыз.',
    offer: (fact: string) => `Мұны есте сақтайын ба: ${fact}?`,
    offerButton: 'Есте сақта',
    acknowledge: 'Түсіндім. Немен көмектесейін?',
    expired: 'Бұл түйме енді жұмыс істемейді.',
  },
} satisfies Record<MemoryLanguage, Record<string, string | ((...values: never[]) => string)>>;

export type MemoryCopy = typeof copy.en;
export function memoryCopy(language: MemoryLanguage): MemoryCopy {
  return copy[language];
}

// Buttons: um:<action>:<language>[:<argument>] stays far below Telegram's 64-byte callback limit.
const callbackPattern = /^um:([udexaspc]):(en|ru|kk)(?::([A-Za-z0-9_-]{1,36}))?$/u;
const textActions = { u: 'undo', d: 'delete', e: 'edit', x: 'forget-all', a: 'forget-all-confirm', s: 'save', p: 'page', c: 'cancel' } as const;
type Action = keyof typeof textActions;
const textCommand = /^\/memory-(undo|delete|edit|forget-all|forget-all-confirm|save|page|cancel)(?:@[\w_]+)?(?:\s+(?!(?:en|ru|kk)$)([A-Za-z0-9_-]{1,36}))?(?:\s+(en|ru|kk))?$/iu;

function button(text: string, action: Action, language: MemoryLanguage, argument?: string) {
  return { text, data: `um:${action}:${language}${argument === undefined ? '' : `:${argument}`}` };
}

/** WhatsApp has no inline buttons: each memory button becomes a typed command the owner can send back. */
export function memoryButtonCommand(data: string): string | null {
  const match = callbackPattern.exec(data);
  if (!match) return null;
  const [, action, language, argument] = match;
  return `/memory-${textActions[action as Action]}${argument ? ` ${argument}` : ''} ${language}`;
}

function decodeTextCommand(text: string): string | null {
  const match = textCommand.exec(text.trim());
  if (!match) return null;
  const action = (Object.entries(textActions).find(([, name]) => name === match[1]!.toLowerCase())?.[0] ?? 'p') as Action;
  return `um:${action}:${(match[3] ?? 'en').toLowerCase()}${match[2] ? `:${match[2]}` : ''}`;
}

type Store = Pick<UserMemoryStore, 'list' | 'add' | 'remove' | 'beginEdit' | 'pendingEdit' | 'cancelEdit' | 'applyEdit'
  | 'offer' | 'acceptOffer' | 'beginForgetAll' | 'confirmForgetAll'>;

export type UserMemoryCommandOptions = {
  subject: string;
  store: Store;
  /** Checks the job lease and the owner's access before storage is read or changed. */
  checkAccess: () => Promise<void>;
  /** The owner's configured reply language, if any. */
  language?: () => Promise<MemoryLanguage | undefined>;
};

const cancelWords = /^(?:отмена|отменить|отмени|не надо|cancel|stop|never ?mind|бас тарт|бас тарту|керек емес)$/iu;
const editPrefix = /^(?:поправь|исправь|замени|fix|change|edit|correct|түзет|өзгерт)(?:те)?\s*[:,—–-]\s*/iu;

function failure(reason: 'empty' | 'too-long' | 'secret' | 'invalid', words: MemoryCopy): string {
  return reason === 'secret' ? words.secret : reason === 'too-long' ? words.tooLong : reason === 'empty' ? words.emptyCapture : words.invalid;
}

function listReply(memories: UserMemory[], requestedOffset: number, language: MemoryLanguage): AgentReply {
  const words = copy[language];
  if (!memories.length) return { text: words.empty };
  const offset = requestedOffset < memories.length ? Math.max(0, requestedOffset) : 0;
  const page = memories.slice(offset, offset + pageSize);
  const lines = page.map((memory, index) => `${offset + index + 1}. ${describeMemory(memory.content, { capitalize: true })}`);
  const range = memories.length > pageSize ? [words.page(offset + 1, offset + page.length, memories.length)] : [];
  const buttons = page.flatMap((memory, index) => [
    button(words.deleteButton(offset + index + 1), 'd', language, memory.id),
    button(words.editButton(offset + index + 1), 'e', language, memory.id),
  ]);
  if (offset + pageSize < memories.length) buttons.push(button(words.moreButton, 'p', language, String(offset + pageSize)));
  buttons.push(button(words.forgetAllButton, 'x', language));
  return { text: [words.header, ...lines, '', ...range, words.listHint].join('\n'), buttons };
}

function savedReply(result: AddMemoryResult, language: MemoryLanguage): AgentReply {
  const words = copy[language];
  if (result.status === 'full') return { text: words.full };
  const fact = describeMemory(result.memory.content);
  if (result.status === 'duplicate') return { text: words.duplicate(fact) };
  return { text: words.saved(fact), buttons: [button(words.undoButton, 'u', language, result.memory.id)] };
}

async function forgetReply(query: string, options: UserMemoryCommandOptions, language: MemoryLanguage): Promise<AgentReply> {
  const words = copy[language];
  const memories = await options.store.list(options.subject);
  const exact = memories.filter((memory) => sameMemory(memory.content, query));
  const scored = memories.map((memory) => ({ memory, score: memoryMatchScore(query, memory.content) }))
    .filter(({ score }) => score >= 0.5).sort((left, right) => right.score - left.score);
  const best = scored[0];
  const unique = best && best.score >= 0.6 && (scored[1]?.score ?? 0) < best.score;
  const target = exact.length === 1 ? exact[0] : unique ? best.memory : undefined;
  if (target) {
    await options.checkAccess();
    const removed = await options.store.remove(options.subject, target.id);
    return { text: removed ? words.deleted(describeMemory(removed.content)) : words.notFound };
  }
  const candidates = (exact.length > 1 ? exact : scored.map(({ memory }) => memory)).slice(0, 5);
  if (!candidates.length) return { text: words.notFound };
  return {
    text: [words.which, ...candidates.map((memory, index) => `${index + 1}. ${describeMemory(memory.content, { capitalize: true })}`)].join('\n'),
    buttons: candidates.map((memory, index) => button(words.forgetButton(index + 1), 'd', language, memory.id)),
  };
}

async function requestReply(request: MemoryRequest, options: UserMemoryCommandOptions, language: MemoryLanguage): Promise<AgentReply> {
  const words = copy[language];
  const { subject, store } = options;
  await options.checkAccess();
  if (request.kind !== 'list') await store.cancelEdit(subject);
  if (request.kind === 'list') return listReply(await store.list(subject), request.offset ?? 0, language);
  if (request.kind === 'capture-empty') return { text: words.emptyCapture };
  if (request.kind === 'forget') return forgetReply(request.query, options, language);
  if (request.kind === 'forget-all') {
    const pending = await store.beginForgetAll(subject);
    return pending ? { text: words.forgetAllConfirm(pending.count), buttons: [button(words.forgetAllConfirmButton, 'a', language, pending.token)] }
      : { text: words.nothing };
  }
  const checked = checkMemoryText(request.content);
  if (!checked.ok) return { text: failure(checked.reason, words) };
  return savedReply(await store.add(subject, { content: checked.text, kind: memoryKind(checked.text), source: 'explicit' }), language);
}

async function decisionReply(data: string, options: UserMemoryCommandOptions): Promise<AgentReply> {
  const match = callbackPattern.exec(data);
  const language = (match?.[2] ?? 'en') as MemoryLanguage;
  const words = copy[language];
  if (!match) return { text: words.expired };
  const [, action, , argument = ''] = match;
  const { subject, store } = options;
  await options.checkAccess();
  switch (action as Action) {
    case 'u':
    case 'd': {
      const removed = await store.remove(subject, argument);
      if (!removed) return { text: words.expired };
      return { text: (action === 'u' ? words.undone : words.deleted)(describeMemory(removed.content)) };
    }
    case 'e': {
      const memory = await store.beginEdit(subject, argument);
      return memory ? { text: words.editPrompt(describeMemory(memory.content)), buttons: [button(words.cancelButton, 'c', language)] }
        : { text: words.expired };
    }
    case 'c':
      await store.cancelEdit(subject);
      return { text: words.editCancelled };
    case 'x':
      return requestReply({ kind: 'forget-all', language }, options, language);
    case 'a': {
      const count = await store.confirmForgetAll(subject, argument);
      return { text: count === null ? words.expired : words.forgotAll(count) };
    }
    case 's': {
      const result = await store.acceptOffer(subject, argument);
      return result ? savedReply(result, language) : { text: words.expired };
    }
    case 'p':
      return listReply(await store.list(subject), /^\d{1,3}$/u.test(argument) ? Number(argument) : 0, language);
  }
}

function eligible(event: ChannelEvent): boolean {
  return event.provenance === 'direct' && event.chatId === event.senderId;
}

/**
 * Handles explicit memory requests, memory buttons and a pending edit before ordinary routing.
 * Returns null for everything else. Only direct private messages from the owner are considered.
 */
export async function userMemoryCommand(event: ChannelEvent, options: UserMemoryCommandOptions): Promise<AgentReply | null> {
  if (!eligible(event)) return null;
  if (event.input.kind === 'decision') {
    return event.input.data.startsWith('um:') ? decisionReply(event.input.data, options) : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text;
  const typedButton = decodeTextCommand(text);
  if (typedButton) return decisionReply(typedButton, options);
  const configured = await options.language?.();
  const request = parseMemoryRequest(text);
  if (request) {
    const language = configured ?? request.language ?? event.languageHint ?? 'en';
    return requestReply(request, options, language);
  }
  if (text.trim().startsWith('/')) return null;
  const pending = await options.store.pendingEdit(options.subject);
  if (!pending) return null;
  await options.checkAccess();
  const language = configured ?? detectLanguage(text);
  const words = copy[language];
  const value = text.normalize('NFKC').trim().replace(editPrefix, '');
  if (cancelWords.test(value.replace(/[.!]+$/u, ''))) {
    await options.store.cancelEdit(options.subject);
    return { text: words.editCancelled };
  }
  const checked = checkMemoryText(value);
  if (!checked.ok) return { text: `${failure(checked.reason, words)}\n${words.editRetry}` };
  const result = await options.store.applyEdit(options.subject, pending.id, checked.text);
  if (result.status === 'missing') return { text: words.editGone };
  return { text: (result.status === 'updated' ? words.edited : words.duplicate)(describeMemory(result.memory.content)) };
}

/** What the planning agent may do with the owner's memory: read it and offer to add to it. */
export interface UserMemoryPlanning {
  facts(): Promise<UserMemoryFact[]>;
  offer(fact: { text: string; kind: MemoryKind }, language: MemoryLanguage): Promise<AgentReply>;
  /** Handles a memory request recognised in a voice transcript, or returns null. */
  spoken(transcript: string, language?: MemoryLanguage): Promise<AgentReply | null>;
}

export function userMemoryPlanning(options: UserMemoryCommandOptions & { store: Store & Pick<UserMemoryStore, 'promptFacts'> }): UserMemoryPlanning {
  return {
    facts: async () => {
      await options.checkAccess();
      return options.store.promptFacts(options.subject);
    },
    offer: async (fact, language) => {
      const words = copy[language];
      const checked = checkMemoryText(fact.text);
      if (!checked.ok) return { text: words.acknowledge };
      await options.checkAccess();
      const memories = await options.store.list(options.subject);
      const known = memories.find((memory) => sameMemory(memory.content, checked.text));
      if (known) return { text: words.duplicate(describeMemory(known.content)) };
      if (memories.length >= maxMemories) return { text: words.acknowledge };
      const token = await options.store.offer(options.subject, { content: checked.text, kind: fact.kind });
      return { text: words.offer(describeMemory(checked.text)), buttons: [button(words.offerButton, 's', language, token)] };
    },
    spoken: async (transcript, language) => {
      const request = parseMemoryRequest(transcript);
      if (!request || transcript.trim().startsWith('/')) return null;
      const configured = await options.language?.();
      return requestReply(request, options, configured ?? language ?? request.language ?? detectLanguage(transcript));
    },
  };
}
