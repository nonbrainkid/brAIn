import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import pg from 'pg';
import type { AgentReply } from '../src/agent.js';
import { ChannelAccounts, inboxIdentityKey, isChannelAccountSender, parseLinkCode, type NotificationRoute } from '../src/channel-accounts.js';
import { channelLinkCommand } from '../src/channel-link-command.js';
import { ChannelNotifier } from '../src/channel-notify.js';
import type { ChannelEvent } from '../src/channels.js';
import { channelAccountSettings, whatsappCloudAccountId } from '../src/config.js';
import { ConversationMemory } from '../src/conversation-memory.js';
import { Inbox, type InboxJob } from '../src/inbox.js';
import { ReminderSkipError } from '../src/reminder-errors.js';
import { privacySubject, TelegramPrivacy } from '../src/telegram-privacy.js';
import { UserMemoryStore } from '../src/user-memory.js';
import {
  WhatsAppButtonBinder, WhatsAppCloudError, type CloudMessage, type WhatsAppAddress, type WhatsAppCloudSender,
} from '../src/whatsapp-cloud.js';
import { canonicalEvent, deliverWhatsAppReply, processWhatsAppCloudJob, type CloudJobReply } from '../src/whatsapp-cloud-job.js';

const key = Buffer.alloc(32, 57);
const telegramAccount = 'test-bot';
const cloudAccount = whatsappCloudAccountId('106540352242922');
const owner = '4210001';
const intruder = '4210002';
// Synthetic WhatsApp senders only; no real chat is read or written.
const ownerPhone: WhatsAppAddress = { phone: '77011234512', userId: 'KZ.13491208655302741912' };
const attackerPhone: WhatsAppAddress = { phone: '77019876599', userId: 'KZ.99990000111122223399' };
const strangerPhone: WhatsAppAddress = { phone: '77770001177' };
const reuserPhone: WhatsAppAddress = { userId: 'KZ.55554444333322221100' };
const codePattern = /([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/u;

const textOf = (message: CloudMessage | undefined): string => !message ? ''
  : message.kind === 'text' ? message.text : message.body;

test('link codes: keyword or dashed groups, Crockford normalization, nothing else', () => {
  assert.equal(parseLinkCode('7KQ2-M9XD-4HZT'), '7KQ2M9XD4HZT');
  assert.equal(parseLinkCode('  код 7kq2 m9xd 4hzt '), '7KQ2M9XD4HZT');
  assert.equal(parseLinkCode('link: 7KQ2M9XD4HZT'), '7KQ2M9XD4HZT');
  assert.equal(parseLinkCode('/link 7KQ2-M9XD-4HZT'), '7KQ2M9XD4HZT');
  assert.equal(parseLinkCode('OIL0-ABCD-EFGH'), '0110ABCDEFGH');
  assert.equal(parseLinkCode('7KQ2M9XD4HZT'), null, 'a bare 12-character word is ordinary text');
  assert.equal(parseLinkCode('Встреча завтра в 15:00'), null);
  assert.equal(parseLinkCode('7KQ2-M9XD-4HZT and more'), null);
});

test('synthetic WhatsApp-only sender ids never overlap Telegram user ids', () => {
  assert.equal(isChannelAccountSender('8000000000000000000'), true);
  assert.equal(isChannelAccountSender('9223372036854775807'), true);
  assert.equal(isChannelAccountSender('9223372036854775808'), false);
  assert.equal(isChannelAccountSender('7999999999999999999'), false);
  assert.equal(isChannelAccountSender(String(Number.MAX_SAFE_INTEGER)), false);
  assert.equal(isChannelAccountSender('4210001'), false);
});

test('the canonical event runs as the Telegram-shaped account and drops WhatsApp-only fields', () => {
  const raw: ChannelEvent = { provider: 'whatsapp', accountId: cloudAccount, eventId: 'wamid.X', receivedAt: '2026-12-08T10:00:00Z',
    chatId: 'KZ.1', senderId: 'KZ.1', provenance: 'direct', whatsapp: { userId: 'KZ.1' }, sharedLocation: { latitude: 1, longitude: 2 },
    unsupportedMessage: true, input: { kind: 'text', text: 'hi' } };
  assert.deepEqual(canonicalEvent(raw, { canonicalSenderId: owner }, telegramAccount), {
    provider: 'telegram', accountId: telegramAccount, eventId: 'wa:wamid.X', receivedAt: raw.receivedAt, chatId: owner, senderId: owner,
    provenance: 'direct', channel: 'whatsapp', input: { kind: 'text', text: 'hi' } });
});

test('link commands: off without the flag, and a Yes from WhatsApp or a WhatsApp-only account never confirms', async () => {
  const accounts = {
    issueCode: async () => assert.fail('no code while disabled'), unlinkOwner: async () => assert.fail('no unlink while disabled'),
    setNotifyChannel: async () => assert.fail('no change while disabled'), confirmLink: async () => assert.fail('never confirmed here'),
  };
  const event = (text: string | null, extra: Partial<ChannelEvent> = {}): ChannelEvent => ({ provider: 'telegram', accountId: telegramAccount,
    eventId: '1', receivedAt: '2026-12-08T10:00:00Z', chatId: owner, senderId: owner, provenance: 'direct',
    input: text === null ? { kind: 'decision', callbackId: 'cb', data: `wl:y:${'A'.repeat(22)}` } : { kind: 'text', text }, ...extra });
  const options = { accounts, enabled: false, checkLease: async () => undefined, language: async () => undefined };
  assert.equal((await channelLinkCommand(event('/link-whatsapp'), options))?.text, 'WhatsApp пока не подключён к brAIn.');
  assert.equal((await channelLinkCommand(event('привяжи мой whatsapp'), options))?.text, 'WhatsApp пока не подключён к brAIn.');
  assert.equal(await channelLinkCommand(event('Добавь встречу завтра в 15:00'), options), null);
  assert.equal((await channelLinkCommand(event(null, { channel: 'whatsapp' }), { ...options, enabled: true }))?.text,
    'Привязку подтверждают только в Telegram, где был выдан код.');
  const synthetic = '8123456789012345678';
  assert.equal((await channelLinkCommand(event(null, { chatId: synthetic, senderId: synthetic }), { ...options, enabled: true }))?.text,
    'Привязку подтверждают только в Telegram, где был выдан код.');
  assert.equal(await channelLinkCommand(event(null, { provenance: 'forwarded' }), { ...options, enabled: true }), null);
});

test('reminders follow the chosen channel within the 24-hour window and never reach Telegram with a synthetic id', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const now = new Date('2026-12-08T12:00:00Z');
  const telegramSent: string[] = [];
  const whatsappSent: Array<{ to: WhatsAppAddress; message: CloudMessage }> = [];
  const routes = new Map<string, NotificationRoute>();
  const telegram = { sendText: async (chatId: string) => { telegramSent.push(chatId); } };
  const notifier = new ChannelNotifier(telegram, {
    accounts: { notificationRoute: async (senderId) => routes.get(senderId) ?? { channel: 'telegram' }, setMenu: async () => undefined },
    sender: { send: async (to, message) => { whatsappSent.push({ to, message }); return 'wamid.out'; } },
    binder: new WhatsAppButtonBinder(key), language: async () => undefined, now: () => now,
  });
  const recent = new Date('2026-12-08T09:00:00Z');
  const stale = new Date('2026-12-07T09:00:00Z');
  routes.set('100', { channel: 'whatsapp', identityKey: 'a', address: ownerPhone, lastInboundAt: recent, telegramFallback: true });
  routes.set('101', { channel: 'whatsapp', identityKey: 'b', address: ownerPhone, lastInboundAt: stale, telegramFallback: true });
  routes.set('8000000000000000001', { channel: 'whatsapp', identityKey: 'c', address: strangerPhone, lastInboundAt: recent, telegramFallback: false });
  routes.set('8000000000000000002', { channel: 'whatsapp', identityKey: 'd', address: strangerPhone, lastInboundAt: stale, telegramFallback: false });
  routes.set('8000000000000000003', { channel: 'none' });

  await notifier.sendText('99', 'Напоминание', []);
  await notifier.sendText('100', 'Напоминание', [{ text: 'Готово', data: 'done:1' }]);
  await notifier.sendText('101', 'Напоминание');
  await notifier.sendText('8000000000000000001', 'Напоминание');
  await assert.rejects(notifier.sendText('8000000000000000002', 'Напоминание'),
    (error: unknown) => error instanceof ReminderSkipError && error.code === 'whatsapp-window-closed');
  await assert.rejects(notifier.sendText('8000000000000000003', 'Напоминание'),
    (error: unknown) => error instanceof ReminderSkipError && error.code === 'whatsapp-unavailable');
  assert.deepEqual(telegramSent, ['99', '101']);
  assert.deepEqual(whatsappSent.map(({ to, message }) => [to, message.kind]), [[ownerPhone, 'buttons'], [strangerPhone, 'text']]);

  const telegramOnly = new ChannelNotifier(telegram);
  await assert.rejects(telegramOnly.sendText('8000000000000000001', 'Напоминание'),
    (error: unknown) => error instanceof ReminderSkipError && error.code === 'whatsapp-unavailable');
  await telegramOnly.sendText('102', 'Напоминание');
  assert.deepEqual(telegramSent, ['99', '101', '102']);
});

const nativeUrl = process.env.BRAIN_TEST_DATABASE_URL;

async function withDatabase(name: string, run: (pool: pg.Pool) => Promise<void>): Promise<void> {
  const schema = `test_${name}_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: nativeUrl });
  const pool = new pg.Pool({ connectionString: nativeUrl, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((entry) => /^\d+_[a-z_]+\.sql$/.test(entry)).sort()) {
      await pool.query(await readFile(new URL(file, migrations), 'utf8'));
    }
    await run(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
}

/** Real inbox, accounts and privacy stores on the disposable database; fake Graph API and Telegram transports. */
class Harness {
  readonly inbox: Inbox;
  readonly accounts: ChannelAccounts;
  readonly privacy: TelegramPrivacy;
  readonly binder = new WhatsAppButtonBinder(key);
  readonly memory: ConversationMemory;
  readonly facts: UserMemoryStore;
  clock = new Date();
  readonly sent: Array<{ to: WhatsAppAddress; message: CloudMessage }> = [];
  readonly telegramSent: Array<{ chatId: string; text: string; buttons: readonly { text: string; data: string }[] }> = [];
  readonly routed: ChannelEvent[] = [];
  reply: (job: InboxJob) => Promise<CloudJobReply | 'retry' | null> = async () => ({ text: 'Готово.' });
  sendFailure: Error | null = null;
  #sequence = 0;
  readonly sender: WhatsAppCloudSender = {
    send: async (to, message) => {
      if (this.sendFailure) {
        const failure = this.sendFailure;
        this.sendFailure = null;
        throw failure;
      }
      this.sent.push({ to, message });
      return `wamid.out${this.sent.length}`;
    },
  };

  constructor(readonly pool: pg.Pool) {
    this.inbox = new Inbox(pool, key);
    this.accounts = new ChannelAccounts(pool, key, telegramAccount, () => this.clock);
    this.privacy = new TelegramPrivacy(pool, key);
    this.memory = new ConversationMemory(pool, key);
    this.facts = new UserMemoryStore(pool, key);
  }

  #linkOptions() {
    return {
      accounts: this.accounts, enabled: true, checkLease: async () => undefined, language: async () => undefined,
      notifyWhatsApp: async (identityKey: string, address: WhatsAppAddress, text: string) => {
        await deliverWhatsAppReply({ accounts: this.accounts, sender: this.sender, binder: this.binder }, { identityKey, address }, [{ text }], 'ru');
      },
    };
  }

  /** One WhatsApp message through the inbox and the worker's job, as the webhook would enqueue it. Returns what was sent back. */
  async whatsapp(address: WhatsAppAddress, input: string | ChannelEvent['input'], extra: Partial<ChannelEvent> = {}): Promise<CloudMessage[]> {
    const sender = address.userId ?? address.phone!;
    const event: ChannelEvent = { provider: 'whatsapp', accountId: cloudAccount, eventId: `wamid.in${++this.#sequence}`,
      receivedAt: new Date().toISOString(), chatId: sender, senderId: sender, provenance: 'direct', whatsapp: address,
      input: typeof input === 'string' ? { kind: 'text', text: input } : input, ...extra };
    await this.inbox.enqueue(event);
    const job = await this.inbox.claim({ provider: 'whatsapp', accountId: cloudAccount });
    assert.equal(job?.event.eventId, event.eventId);
    const before = this.sent.length;
    await processWhatsAppCloudJob(job!, {
      accountId: cloudAccount, telegramAccount, key, inbox: this.inbox, accounts: this.accounts, privacy: this.privacy,
      sender: this.sender, binder: this.binder, now: () => this.clock,
      telegram: { sendText: async (chatId, text, buttons = []) => { this.telegramSent.push({ chatId, text, buttons }); } },
      replyFor: async (claimed) => {
        this.routed.push(claimed.event);
        // The worker runs the link commands before the agent, for both channels.
        const linked = await channelLinkCommand(claimed.event, this.#linkOptions());
        return linked ?? this.reply(claimed);
      },
    });
    return this.sent.slice(before).map(({ message }) => message);
  }

  /** A direct Telegram message or button press handled by the link commands, as in the worker. */
  async telegram(senderId: string, input: string | ChannelEvent['input']): Promise<AgentReply | null> {
    return channelLinkCommand({ provider: 'telegram', accountId: telegramAccount, eventId: `tg${++this.#sequence}`,
      receivedAt: new Date().toISOString(), chatId: senderId, senderId, provenance: 'direct',
      input: typeof input === 'string' ? { kind: 'text', text: input } : input }, this.#linkOptions());
  }

  async issueCode(senderId = owner): Promise<string> {
    const reply = await this.telegram(senderId, '/link-whatsapp');
    const code = codePattern.exec(reply?.text ?? '')?.[1];
    assert.ok(code, 'a code is shown in Telegram');
    return code;
  }

  /** The owner's Telegram confirmation buttons from the latest prompt. */
  lastPrompt(): { chatId: string; text: string; yes: string; no: string } {
    const prompt = this.telegramSent.at(-1);
    assert.ok(prompt);
    const [yes, no] = prompt.buttons;
    assert.match(yes?.data ?? '', /^wl:y:[A-Za-z0-9_-]{22}$/u);
    assert.equal(no?.data, yes!.data.replace('wl:y:', 'wl:n:'));
    return { chatId: prompt.chatId, text: prompt.text, yes: yes!.data, no: no!.data };
  }

  press(senderId: string, data: string): Promise<AgentReply | null> {
    return this.telegram(senderId, { kind: 'decision', callbackId: `cb${++this.#sequence}`, data });
  }

  async link(address: WhatsAppAddress, senderId = owner): Promise<void> {
    const code = await this.issueCode(senderId);
    await this.whatsapp(address, code);
    const reply = await this.press(senderId, this.lastPrompt().yes);
    assert.match(reply?.text ?? '', /^Готово: WhatsApp/u);
  }

  ownSender(address: WhatsAppAddress): Promise<string> {
    return this.pool.query<{ own_sender_id: string }>('SELECT own_sender_id FROM channel_identities WHERE identity_key = $1',
      [this.accounts.identityKey(address.userId ?? address.phone!)]).then(({ rows }) => rows[0]!.own_sender_id);
  }
}

function quiet(t: TestContext): void {
  t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
}

test('linking: the owner confirms in Telegram, then WhatsApp is the same account and sees its existing data', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_link', async (pool) => {
    const h = new Harness(pool);
    const ownerSubject = privacySubject(key, 'telegram', telegramAccount, owner);
    const telegramEvent: ChannelEvent = { provider: 'telegram', accountId: telegramAccount, eventId: 'seed', receivedAt: new Date().toISOString(),
      chatId: owner, senderId: owner, provenance: 'direct', input: { kind: 'text', text: 'Код от домофона 4512' } };
    await h.memory.save(telegramEvent, 'Код от домофона 4512', 'Запомнил.');
    await h.facts.add(ownerSubject, { content: 'я не работаю по воскресеньям', kind: 'routine', source: 'explicit' });
    h.reply = async ({ event }) => {
      const turns = await h.memory.recent(event);
      const facts = await h.facts.list(h.accounts.subject(event.senderId));
      return { text: `Помню: ${[...turns.map(({ text }) => text), ...facts.map(({ content }) => content)].join(' | ') || 'ничего'}` };
    };

    // Before linking, the number is its own WhatsApp-only account.
    assert.deepEqual((await h.whatsapp(ownerPhone, 'Что ты помнишь?')).map(textOf), ['Помню: ничего']);
    const before = h.routed.at(-1)!;
    assert.equal(isChannelAccountSender(before.senderId), true);
    assert.deepEqual([before.provider, before.accountId, before.chatId, before.channel, before.eventId],
      ['telegram', telegramAccount, before.senderId, 'whatsapp', 'wa:wamid.in1']);
    assert.deepEqual(h.sent[0]?.to, ownerPhone, 'the reply goes back to the WhatsApp chat');

    const code = await h.issueCode();
    const stored = (await pool.query('SELECT * FROM channel_link_codes')).rows;
    assert.equal(stored.length, 1);
    assert.doesNotMatch(JSON.stringify(stored), new RegExp(code.replaceAll('-', ''), 'u'), 'only keyed hashes of the code are stored');
    assert.deepEqual((await h.whatsapp(ownerPhone, `код ${code.toLowerCase()}`)).map(textOf),
      ['Код принят. Подтвердите привязку в Telegram: туда пришёл вопрос с этим номером.']);
    const prompt = h.lastPrompt();
    assert.equal(prompt.chatId, owner, 'the confirmation is asked in the channel that issued the code');
    assert.match(prompt.text, /^Привязать WhatsApp \+7 7•• ••• •• 12 к вашему аккаунту brAIn\?/u);
    assert.doesNotMatch(prompt.text, /1234|KZ\./u);
    assert.equal(await h.accounts.linkedTo(owner), null, 'nothing is linked before the owner answers');
    await h.whatsapp(ownerPhone, 'Что ты помнишь?');
    assert.equal(h.routed.at(-1)?.senderId, before.senderId);

    const confirmed = await h.press(owner, prompt.yes);
    assert.equal(confirmed?.text, 'Готово: WhatsApp +7 7•• ••• •• 12 привязан. Там доступны ваши заметки, задачи, память и подключения. Отвязать: /unlink_whatsapp');
    assert.equal(textOf(h.sent.at(-1)?.message), 'WhatsApp привязан к вашему аккаунту brAIn. Здесь теперь доступны ваши заметки, задачи и память.');
    assert.equal((await h.press(owner, prompt.yes))?.text, 'Это подтверждение уже недействительно. Для нового кода отправьте /link_whatsapp.');

    const [answer] = await h.whatsapp(ownerPhone, 'Что ты помнишь?');
    const after = h.routed.at(-1)!;
    assert.deepEqual([after.provider, after.accountId, after.chatId, after.senderId, after.channel], ['telegram', telegramAccount, owner, owner, 'whatsapp']);
    assert.equal(textOf(answer), 'Помню: Код от домофона 4512 | Запомнил. | я не работаю по воскресеньям');
    assert.equal(textOf((await h.whatsapp(ownerPhone, '/whoami'))[0]), 'Этот WhatsApp привязан к вашему Telegram-аккаунту brAIn.');
    assert.equal((await h.telegram(owner, '/link-whatsapp'))?.text, 'К аккаунту уже привязан WhatsApp +7 7•• ••• •• 12. Отвязать: /unlink_whatsapp');
    assert.equal(textOf((await h.whatsapp(ownerPhone, '/link'))[0]), 'Этот WhatsApp уже привязан к аккаунту brAIn. Отвязать: /unlink.');

    // Preferred channel for reminders and briefs: Telegram by default, WhatsApp on request.
    assert.deepEqual(await h.accounts.notificationRoute(owner), { channel: 'telegram' });
    assert.match((await h.telegram(owner, '/notify-via whatsapp'))?.text ?? '', /^Напоминания и сводки буду присылать в WhatsApp/u);
    const route = await h.accounts.notificationRoute(owner);
    assert.equal(route.channel === 'whatsapp' && route.telegramFallback, true);
    assert.equal(route.channel === 'whatsapp' && route.lastInboundAt instanceof Date, true);
    assert.equal((await h.whatsapp(ownerPhone, 'присылай напоминания в telegram')).length, 1);
    assert.deepEqual(await h.accounts.notificationRoute(owner), { channel: 'telegram' });
    assert.equal(await h.accounts.notificationRoute(before.senderId).then(({ channel }) => channel), 'whatsapp',
      'the own account keeps its route for its own reminders');
  });
});

test('linking: expired, reused and guessed codes fail, with per-code and per-sender attempt limits', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_codes', async (pool) => {
    const h = new Harness(pool);
    const invalid = 'Код не подошёл. Проверьте его или получите новый в Telegram: /link_whatsapp.';
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const wrongSecret = (code: string, n: number) => {
      const raw = code.replaceAll('-', '');
      const secret = [...raw.slice(4)].map((char, index) => alphabet[(alphabet.indexOf(char) + n + index) % 32]).join('');
      return `${raw.slice(0, 4)}-${secret.slice(0, 4)}-${secret.slice(4)}`;
    };

    // Per code: three wrong secrets for a known locator destroy the code.
    const guessed = await h.issueCode();
    for (let n = 1; n <= 3; n += 1) assert.equal(textOf((await h.whatsapp(attackerPhone, wrongSecret(guessed, n)))[0]), invalid);
    assert.equal((await pool.query('SELECT 1 FROM channel_link_codes')).rowCount, 0);
    assert.equal(textOf((await h.whatsapp(ownerPhone, guessed))[0]), invalid, 'the destroyed code no longer works');
    assert.equal(h.telegramSent.length, 0);

    // Per sender: five failures an hour, then even a valid code is refused.
    const fresh = await h.issueCode();
    for (let n = 1; n <= 2; n += 1) assert.equal(textOf((await h.whatsapp(attackerPhone, `ZZZ${n}-ZZZZ-ZZZZ`))[0]), invalid);
    assert.equal(textOf((await h.whatsapp(attackerPhone, fresh))[0]), 'Слишком много неверных кодов. Попробуйте через час.');
    assert.equal(h.telegramSent.length, 0, 'a limited sender never reaches the owner');
    h.clock = new Date(Date.now() + 61 * 60_000);
    await h.accounts.purge();
    assert.equal((await pool.query('SELECT 1 FROM channel_link_attempts')).rowCount, 0, 'counters expire after an hour');
    h.clock = new Date();

    // Expiry: 10 minutes.
    const expiring = await h.issueCode();
    h.clock = new Date(Date.now() + 11 * 60_000);
    assert.equal(textOf((await h.whatsapp(ownerPhone, expiring))[0]), 'Срок кода истёк. Получите новый в Telegram: /link_whatsapp.');
    h.clock = new Date();

    // Single use: a pending code cannot be taken over, and a confirmed code is gone.
    const once = await h.issueCode();
    await h.whatsapp(ownerPhone, once);
    assert.equal(textOf((await h.whatsapp(strangerPhone, once))[0]), 'Этот код уже использован. Получите новый в Telegram: /link_whatsapp.');
    assert.equal(h.telegramSent.length, 1);
    await h.press(owner, h.lastPrompt().yes);
    assert.equal(textOf((await h.whatsapp(reuserPhone, once))[0]), invalid);
    assert.equal(textOf((await h.whatsapp(ownerPhone, once))[0]), 'Этот WhatsApp уже привязан к аккаунту brAIn. Отвязать: /unlink.');

    // A newer code replaces the older one.
    const first = await h.issueCode(intruder);
    const second = await h.issueCode(intruder);
    assert.notEqual(first, second);
    assert.equal(textOf((await h.whatsapp(reuserPhone, first))[0]), invalid);
    assert.equal(textOf((await h.whatsapp(reuserPhone, second))[0]), 'Код принят. Подтвердите привязку в Telegram: туда пришёл вопрос с этим номером.');
    assert.equal(h.lastPrompt().chatId, intruder);
  });
});

test('linking: a WhatsApp number holding a stolen code is never linked without the owner pressing Да', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_attack', async (pool) => {
    const h = new Harness(pool);
    const code = await h.issueCode();
    await h.whatsapp(attackerPhone, code);
    const prompt = h.lastPrompt();
    assert.equal(prompt.chatId, owner);
    assert.match(prompt.text, /\+7 7•• ••• •• 99/u, 'the owner sees which number asks');
    const token = prompt.yes.slice('wl:y:'.length);

    // The attacker cannot answer from WhatsApp: unsigned ids are stale, signed ones are refused outside Telegram.
    assert.equal(textOf((await h.whatsapp(attackerPhone, { kind: 'decision', callbackId: 'x', data: `wl:y:${token}` }))[0]),
      'Эта кнопка устарела. Повторите запрос сообщением.');
    const attackerIdentity = h.accounts.identityKey(attackerPhone.userId!);
    assert.equal(textOf((await h.whatsapp(attackerPhone, { kind: 'decision', callbackId: 'x', data: h.binder.bind(attackerIdentity, `wl:y:${token}`) }))[0]),
      'Привязку подтверждают только в Telegram, где был выдан код.');
    // Another Telegram user cannot confirm someone else's code.
    assert.equal((await h.press(intruder, `wl:y:${token}`))?.text, 'Это подтверждение уже недействительно. Для нового кода отправьте /link_whatsapp.');
    assert.equal(await h.accounts.linkedTo(owner), null);

    assert.equal((await h.press(owner, prompt.no))?.text, 'Привязка +7 7•• ••• •• 99 отменена. Код больше не действует.');
    assert.equal((await h.press(owner, prompt.yes))?.text, 'Это подтверждение уже недействительно. Для нового кода отправьте /link_whatsapp.');
    assert.equal(await h.accounts.linkedTo(owner), null);
    assert.equal((await pool.query('SELECT 1 FROM channel_identities WHERE linked_subject_key IS NOT NULL')).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM channel_link_codes')).rowCount, 0);
    await h.whatsapp(attackerPhone, 'Покажи мои заметки');
    const routed = h.routed.at(-1)!;
    assert.notEqual(routed.senderId, owner);
    assert.equal(isChannelAccountSender(routed.senderId), true);
  });
});

test('unlink works from both channels and returns the number to its own account', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_unlink', async (pool) => {
    const h = new Harness(pool);
    await h.whatsapp(ownerPhone, 'Привет');
    const own = h.routed.at(-1)!.senderId;
    await h.link(ownerPhone);
    await h.whatsapp(ownerPhone, 'Привет');
    assert.equal(h.routed.at(-1)?.senderId, owner);

    assert.equal((await h.telegram(owner, '/unlink-whatsapp'))?.text,
      'WhatsApp +7 7•• ••• •• 12 отвязан. Данные остались в аккаунте, а этот номер снова отдельный аккаунт.');
    await h.whatsapp(ownerPhone, 'Привет');
    assert.equal(h.routed.at(-1)?.senderId, own, 'the number is back on its own account');
    assert.equal((await h.telegram(owner, 'отвяжи whatsapp'))?.text, 'WhatsApp не привязан. Привязать: /link_whatsapp в Telegram.');

    await h.link(ownerPhone);
    assert.equal(textOf((await h.whatsapp(ownerPhone, '/unlink'))[0]), 'Этот WhatsApp отвязан от Telegram-аккаунта. Здесь снова отдельный аккаунт brAIn.');
    assert.equal(textOf((await h.whatsapp(ownerPhone, '/unlink'))[0]),
      'Этот WhatsApp не привязан к Telegram. Чтобы привязать, отправьте /link_whatsapp в Telegram-боте brAIn.');
    assert.equal(textOf((await h.whatsapp(ownerPhone, '/whoami'))[0]), `Это отдельный WhatsApp-аккаунт brAIn. Код аккаунта: ${own}`);
    assert.equal(await h.accounts.linkedTo(owner), null);
    assert.equal((await h.telegram(owner, '/notify-via whatsapp'))?.text, 'WhatsApp не привязан. Привязать: /link_whatsapp в Telegram.');
    assert.equal(await h.ownSender(ownerPhone), own);
  });
});

test('erasing the Telegram account also erases the linked WhatsApp identity, its own-account data and queued messages', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_erase', async (pool) => {
    const h = new Harness(pool);
    h.reply = async ({ event }) => {
      if (event.input.kind === 'text' && event.input.text.startsWith('Запомни: ')) {
        await h.facts.add(h.accounts.subject(event.senderId), { content: event.input.text.slice(9), kind: 'fact', source: 'explicit' });
        return { text: 'Запомнил.' };
      }
      return { text: 'Готово.' };
    };
    await h.whatsapp(ownerPhone, 'Запомни: до привязки');
    const own = await h.ownSender(ownerPhone);
    await h.whatsapp(strangerPhone, 'Запомни: чужая заметка');
    const strangerOwn = await h.ownSender(strangerPhone);
    await h.link(ownerPhone);
    await h.whatsapp(ownerPhone, 'Запомни: после привязки');
    const subjects = { owner: h.accounts.subject(owner), own: h.accounts.subject(own), stranger: h.accounts.subject(strangerOwn) };
    assert.deepEqual((await h.facts.list(subjects.owner)).map(({ content }) => content), ['после привязки']);
    assert.deepEqual((await h.facts.list(subjects.own)).map(({ content }) => content), ['до привязки']);

    // Queued, not yet processed WhatsApp messages of both numbers.
    const queued = (address: WhatsAppAddress, eventId: string): ChannelEvent => ({ provider: 'whatsapp', accountId: cloudAccount, eventId,
      receivedAt: new Date().toISOString(), chatId: address.userId ?? address.phone!, senderId: address.userId ?? address.phone!,
      provenance: 'direct', whatsapp: address, input: { kind: 'text', text: 'В очереди' } });
    await h.inbox.enqueue(queued(ownerPhone, 'wamid.queued-owner'));
    await h.inbox.enqueue(queued(strangerPhone, 'wamid.queued-stranger'));

    const request: ChannelEvent = { provider: 'telegram', accountId: telegramAccount, eventId: 'tg-erase', receivedAt: new Date().toISOString(),
      chatId: owner, senderId: owner, provenance: 'direct', input: { kind: 'text', text: '/delete-my-data' } };
    const { data } = await h.privacy.begin(request);
    const approval: ChannelEvent = { ...request, eventId: 'tg-erase-yes', input: { kind: 'decision', callbackId: 'cb', data } };
    await h.inbox.enqueue(approval);
    const job = await h.inbox.claim({ provider: 'telegram', accountId: telegramAccount });
    assert.equal(job?.event.eventId, 'tg-erase-yes');
    assert.equal(await h.privacy.erase(approval, data, job!.id), true);

    const identities = await pool.query('SELECT own_sender_id FROM channel_identities');
    assert.deepEqual(identities.rows, [{ own_sender_id: strangerOwn }]);
    assert.deepEqual((await pool.query('SELECT subject_key FROM user_memories')).rows, [{ subject_key: subjects.stranger }]);
    assert.deepEqual((await pool.query("SELECT event_id FROM ingress_inbox WHERE provider = 'whatsapp' AND sealed_event IS NOT NULL")).rows,
      [{ event_id: 'wamid.queued-stranger' }]);
    assert.deepEqual((await pool.query('SELECT subject_key FROM telegram_erased_subjects ORDER BY subject_key')).rows.map(({ subject_key }) => subject_key),
      [subjects.owner, subjects.own].sort());
    assert.equal((await pool.query('SELECT 1 FROM conversation_memory WHERE subject_key = $1 OR subject_key = $2', [subjects.owner, subjects.own])).rowCount, 0);

    // The same number starts over as a new, empty WhatsApp-only account.
    await h.inbox.complete(job!.id, job!.leaseId);
    const leftover = await h.inbox.claim({ provider: 'whatsapp', accountId: cloudAccount });
    assert.equal(leftover?.event.eventId, 'wamid.queued-stranger');
    await h.inbox.complete(leftover!.id, leftover!.leaseId);
    await h.whatsapp(ownerPhone, 'Привет');
    const fresh = h.routed.at(-1)!.senderId;
    assert.notEqual(fresh, own);
    assert.notEqual(fresh, owner);
    assert.deepEqual(await h.facts.list(h.accounts.subject(fresh)), []);
  });
});

test('a WhatsApp-only account is isolated from other accounts and can erase itself from WhatsApp', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_isolation', async (pool) => {
    const h = new Harness(pool);
    h.reply = async ({ event }) => {
      const subject = h.accounts.subject(event.senderId);
      if (event.input.kind === 'text' && event.input.text.startsWith('Запомни: ')) {
        await h.facts.add(subject, { content: event.input.text.slice(9), kind: 'fact', source: 'explicit' });
        return { text: 'Запомнил.' };
      }
      return { text: `Помню: ${(await h.facts.list(subject)).map(({ content }) => content).join(' | ') || 'ничего'}` };
    };
    await h.facts.add(h.accounts.subject(owner), { content: 'данные Telegram-пользователя', kind: 'fact', source: 'explicit' });
    await h.whatsapp(ownerPhone, 'Запомни: первый номер');
    await h.whatsapp(strangerPhone, 'Запомни: второй номер');
    const first = await h.ownSender(ownerPhone);
    const second = await h.ownSender(strangerPhone);
    assert.notEqual(first, second);
    assert.equal(textOf((await h.whatsapp(ownerPhone, 'Что помнишь?'))[0]), 'Помню: первый номер');
    assert.equal(textOf((await h.whatsapp(strangerPhone, 'Что помнишь?'))[0]), 'Помню: второй номер');
    assert.equal(textOf((await h.whatsapp(reuserPhone, 'Что помнишь?'))[0]), 'Помню: ничего');

    const [confirm] = await h.whatsapp(strangerPhone, '/delete-my-data');
    assert.equal(confirm?.kind, 'buttons');
    const button = confirm?.kind === 'buttons' ? confirm.buttons[0]! : assert.fail('confirmation button');
    assert.equal(button.title, 'Удалить данные');
    // Another chat replaying the button id gets nothing.
    assert.equal(textOf((await h.whatsapp(ownerPhone, { kind: 'decision', callbackId: 'x', data: button.id }))[0]),
      'Эта кнопка устарела. Повторите запрос сообщением.');
    assert.equal(textOf((await h.whatsapp(strangerPhone, { kind: 'decision', callbackId: 'x', data: button.id }))[0]),
      'Данные brAIn этого WhatsApp-аккаунта удалены. Копии в Google и Notion остаются там; доступ brAIn можно отозвать в настройках этих сервисов.');
    assert.deepEqual((await pool.query('SELECT own_sender_id FROM channel_identities ORDER BY own_sender_id')).rows.map(({ own_sender_id }) => own_sender_id),
      [first, await h.ownSender(reuserPhone)].sort());
    assert.deepEqual((await h.facts.list(h.accounts.subject(second))), []);
    assert.equal((await h.facts.list(h.accounts.subject(first))).length, 1);
    assert.equal((await h.facts.list(h.accounts.subject(owner))).length, 1);
    assert.deepEqual((await pool.query('SELECT subject_key FROM telegram_erased_subjects')).rows, [{ subject_key: h.accounts.subject(second) }]);

    // A linked number cannot erase the Telegram account from WhatsApp.
    await h.link(ownerPhone);
    assert.match(textOf((await h.whatsapp(ownerPhone, '/delete-my-data'))[0]), /^Этот WhatsApp привязан к Telegram-аккаунту/u);
    assert.equal((await h.facts.list(h.accounts.subject(owner))).length, 1);
  });
});

test('job: numbered menus, stale buttons, unsupported media, locations, the closed window and send failures', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_job', async (pool) => {
    const h = new Harness(pool);
    const options = Array.from({ length: 12 }, (_, index) => ({ text: `Пункт ${index + 1}`, data: `opt:${index}` }));
    h.reply = async ({ event }) => event.input.kind === 'decision' ? { text: `Выбрано ${event.input.data}` } : { text: 'Настройки', buttons: options };
    const [menu] = await h.whatsapp(ownerPhone, 'Настройки');
    assert.match(textOf(menu), /12\. Пункт 12\n\nОтветьте номером от 1 до 12\.$/u);
    assert.equal(textOf((await h.whatsapp(ownerPhone, '3'))[0]), 'Выбрано opt:2');
    assert.deepEqual(h.routed.at(-1)?.input, { kind: 'decision', callbackId: 'wamid.in2', data: 'opt:2' });

    const routedBefore = h.routed.length;
    assert.equal(textOf((await h.whatsapp(ownerPhone, { kind: 'decision', callbackId: 'x', data: `opt:1~${'A'.repeat(22)}` }))[0]),
      'Эта кнопка устарела. Повторите запрос сообщением.');
    assert.equal(textOf((await h.whatsapp(ownerPhone, { kind: 'text', text: '/unsupported' }, { unsupportedMessage: true }))[0]),
      'В WhatsApp я пока читаю текст, голосовые, кнопки и геолокацию. Фото, видео, файлы и стикеры не открываю.');
    assert.match(textOf((await h.whatsapp(ownerPhone, { kind: 'text', text: '/location' }, { sharedLocation: { latitude: 43.2, longitude: 76.9 } }))[0]),
      /^Геолокацию не сохраняю/u);
    assert.equal(h.routed.length, routedBefore, 'none of these reach the agent');

    // Outside the 24-hour window nothing is sent (templates are not used) and the job completes.
    h.clock = new Date(Date.now() + 25 * 60 * 60_000);
    assert.deepEqual(await h.whatsapp(ownerPhone, 'Привет'), []);
    h.clock = new Date();

    // A definite rate-limit rejection before anything went out is retried later; an unknown outcome is never resent.
    h.sendFailure = new WhatsAppCloudError('rate limited', 429, 130429, 2);
    assert.deepEqual(await h.whatsapp(ownerPhone, 'Привет снова'), []);
    const { rows: [pending] } = await pool.query("SELECT id, event_id, sealed_event IS NOT NULL AS queued, lease_id FROM ingress_inbox ORDER BY id DESC LIMIT 1");
    assert.deepEqual([pending.queued, pending.lease_id], [true, null]);
    await pool.query('UPDATE ingress_inbox SET available_at = statement_timestamp() WHERE id = $1', [pending.id]);
    const retry = await h.inbox.claim({ provider: 'whatsapp', accountId: cloudAccount });
    assert.equal(retry?.event.eventId, pending.event_id);
    h.sendFailure = new WhatsAppCloudError('request failed', undefined, undefined, undefined, true);
    await processWhatsAppCloudJob(retry!, {
      accountId: cloudAccount, telegramAccount, key, inbox: h.inbox, accounts: h.accounts, privacy: h.privacy, sender: h.sender,
      binder: h.binder, telegram: { sendText: async () => undefined }, replyFor: async () => ({ text: 'Готово.' }),
    });
    const { rows: [done] } = await pool.query('SELECT sealed_event IS NULL AS completed FROM ingress_inbox WHERE id = $1', [pending.id]);
    assert.equal(done.completed, true);
    assert.equal(await h.inbox.claim({ provider: 'whatsapp', accountId: cloudAccount }), null);
  });
});

// ---------- recycled numbers, guest retention and settings ----------

test('WhatsApp identity lifetimes default to 90 idle days for a link and 30 days for a guest, and reject nonsense', () => {
  assert.deepEqual(channelAccountSettings({}), { linkIdleDays: 90, guestRetentionDays: 30 });
  assert.deepEqual(channelAccountSettings({ WHATSAPP_LINK_IDLE_DAYS: ' 45 ', WHATSAPP_GUEST_RETENTION_DAYS: '7' }), { linkIdleDays: 45, guestRetentionDays: 7 });
  for (const bad of ['0', '-1', '1.5', 'abc', '99999']) {
    assert.throws(() => channelAccountSettings({ WHATSAPP_LINK_IDLE_DAYS: bad }), /WHATSAPP_LINK_IDLE_DAYS/u, bad);
    assert.throws(() => channelAccountSettings({ WHATSAPP_GUEST_RETENTION_DAYS: bad }), /WHATSAPP_GUEST_RETENTION_DAYS/u, bad);
  }
  assert.doesNotMatch(String((() => { try { channelAccountSettings({ WHATSAPP_LINK_IDLE_DAYS: 'secret-value' }); } catch (error) { return error; } })()), /secret-value/u);
});

test('a linked number that sent nothing for 90 days is a guest again and the owner is told in Telegram, once', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_idle', async (pool) => {
    const h = new Harness(pool);
    h.reply = async ({ event }) => ({ text: `Аккаунт ${event.senderId}` });
    await h.link(ownerPhone);
    await h.whatsapp(ownerPhone, 'Привет');
    assert.equal(h.routed.at(-1)?.senderId, owner);

    // 89 days of silence: still linked, no notice.
    const silent = async (days: number) => pool.query(`UPDATE channel_identities SET last_inbound_at = statement_timestamp() - $1 * interval '1 day',
      linked_at = statement_timestamp() - $1 * interval '1 day'`, [days]);
    await silent(89);
    const notices = h.telegramSent.length;
    await h.whatsapp(ownerPhone, 'Привет снова');
    assert.equal(h.routed.at(-1)?.senderId, owner);
    assert.equal(h.telegramSent.length, notices);

    // 91 days: the next message is a guest message, the owner is told once, and the number never touches the owner's data.
    await silent(91);
    await h.whatsapp(ownerPhone, 'Покажи мои заметки');
    const guest = h.routed.at(-1)!;
    assert.notEqual(guest.senderId, owner);
    assert.equal(isChannelAccountSender(guest.senderId), true);
    assert.deepEqual(h.telegramSent.at(-1), { chatId: owner, buttons: [],
      text: 'WhatsApp +7 7•• ••• •• 12 отвязан из-за неактивности, привяжите заново: /link_whatsapp' });
    assert.equal(h.telegramSent.length, notices + 1);
    assert.equal(await h.accounts.linkedTo(owner), null);
    await h.whatsapp(ownerPhone, 'И ещё раз');
    assert.equal(h.telegramSent.length, notices + 1, 'one notice per lapsed link');
    assert.notEqual(h.routed.at(-1)?.senderId, owner);
    assert.deepEqual(await h.accounts.notificationRoute(owner), { channel: 'telegram' });
    assert.equal((await pool.query('SELECT linked_user_hash FROM channel_identities')).rows[0].linked_user_hash, null);

    // Linking again works and starts a new idle period.
    await h.link(ownerPhone);
    await h.whatsapp(ownerPhone, 'Я вернулся');
    assert.equal(h.routed.at(-1)?.senderId, owner);
  });
});

test('/link-whatsapp works for a silent number whose link has lapsed without any message to say so', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_idle_issue', async (pool) => {
    const h = new Harness(pool);
    await h.link(ownerPhone);
    assert.match((await h.telegram(owner, '/link-whatsapp'))?.text ?? '', /^К аккаунту уже привязан WhatsApp/u);
    await pool.query("UPDATE channel_identities SET last_inbound_at = statement_timestamp() - interval '100 days', linked_at = statement_timestamp() - interval '100 days'");
    assert.match((await h.telegram(owner, '/link-whatsapp'))?.text ?? '', /^Код для привязки WhatsApp/u);
    assert.equal(await h.accounts.linkedTo(owner), null);
  });
});

test('another WhatsApp user id on a linked identity is a stranger: unlinked, owner told, nothing of the owner is reachable', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_user_changed', async (pool) => {
    const h = new Harness(pool);
    await h.link(ownerPhone);
    const stored = (await pool.query('SELECT linked_user_hash FROM channel_identities')).rows[0].linked_user_hash as string;
    assert.match(stored, /^[0-9a-f]{64}$/u);
    assert.doesNotMatch(stored, /13491208655302741912/u, 'only a keyed hash of the user id is stored');
    const ref = ownerPhone.userId!;
    const resolve = (address: WhatsAppAddress) => h.accounts.resolve({ senderRef: ref, address, receivedAt: new Date().toISOString(),
      queueIdentity: inboxIdentityKey(key, 'whatsapp', cloudAccount, ref) });

    // The same user id, or a message without one, keeps the link.
    assert.equal((await resolve(ownerPhone)).linked, true);
    assert.equal((await resolve({ phone: ownerPhone.phone })).linked, true);
    // The number was recycled: the same phone now belongs to another business-scoped user.
    const stranger = await resolve({ phone: ownerPhone.phone, userId: attackerPhone.userId });
    assert.equal(stranger.linked, false);
    assert.notEqual(stranger.canonicalSenderId, owner);
    assert.deepEqual(stranger.linkLapsed, { ownerSenderId: owner, reason: 'user-changed' });
    assert.equal((await resolve({ phone: ownerPhone.phone, userId: attackerPhone.userId })).linkLapsed, undefined, 'told once');
    assert.equal(await h.accounts.linkedTo(owner), null);

    // Through the worker's job the owner gets the Telegram notice.
    await h.link(ownerPhone);
    h.telegramSent.length = 0;
    const job = async () => {
      const event: ChannelEvent = { provider: 'whatsapp', accountId: cloudAccount, eventId: `wamid.swap${randomUUID()}`, receivedAt: new Date().toISOString(),
        chatId: ref, senderId: ref, provenance: 'direct', whatsapp: { phone: ownerPhone.phone!, userId: attackerPhone.userId! }, input: { kind: 'text', text: 'Покажи заметки' } };
      await h.inbox.enqueue(event);
      const claimed = await h.inbox.claim({ provider: 'whatsapp', accountId: cloudAccount });
      await processWhatsAppCloudJob(claimed!, { accountId: cloudAccount, telegramAccount, key, inbox: h.inbox, accounts: h.accounts, privacy: h.privacy,
        sender: h.sender, binder: h.binder, telegram: { sendText: async (chatId, text) => { h.telegramSent.push({ chatId, text, buttons: [] }); } },
        replyFor: async (item) => { h.routed.push(item.event); return { text: 'Готово.' }; } });
    };
    await job();
    assert.notEqual(h.routed.at(-1)?.senderId, owner);
    assert.equal(h.telegramSent.length, 1);
    assert.equal(h.telegramSent[0]!.chatId, owner);
    assert.match(h.telegramSent[0]!.text, /отвязан: с этого номера пишет другой пользователь WhatsApp.*\/link_whatsapp/u);
  });
});

test('guest retention erases only guests that never got access and have been silent for 30 days', { skip: !nativeUrl }, async (t) => {
  quiet(t);
  await withDatabase('channel_guests', async (pool) => {
    const h = new Harness(pool);
    const guests: Record<'old' | 'recent' | 'subscribed' | 'invited' | 'boundary' | 'linked', WhatsAppAddress> = { old: strangerPhone, recent: { phone: '77770002288' }, subscribed: { phone: '77770003399' }, invited: { phone: '77770004400' },
      boundary: { phone: '77770005511' }, linked: ownerPhone };
    for (const address of Object.values(guests)) await h.whatsapp(address, 'Привет');
    await h.link(ownerPhone);
    const own = async (address: WhatsAppAddress) => (await pool.query<{ own_subject_key: string; own_sender_id: string }>(
      'SELECT own_subject_key, own_sender_id FROM channel_identities WHERE identity_key = $1', [h.accounts.identityKey(address.userId ?? address.phone!)])).rows[0]!;
    const age = (address: WhatsAppAddress, days: number) => pool.query(`UPDATE channel_identities SET last_inbound_at = statement_timestamp() - $2 * interval '1 day',
      created_at = statement_timestamp() - $2 * interval '1 day' WHERE identity_key = $1`, [h.accounts.identityKey(address.userId ?? address.phone!), days]);
    await age(guests.old, 31);
    await age(guests.recent, 2);
    await age(guests.subscribed, 400);
    await age(guests.invited, 400);
    await age(guests.boundary, 29);
    await age(guests.linked, 31);
    const subscribed = await own(guests.subscribed);
    await pool.query("INSERT INTO subscription_access (subject_key, provider, account_id, active) VALUES ($1, 'telegram', $2, false)", [subscribed.own_subject_key, telegramAccount]);
    const invited = await own(guests.invited);
    await pool.query("INSERT INTO pilot_invitations (account_id, target_subject_key, token_hash, cohort, expires_at) VALUES ($1, $2, $3, 'test', statement_timestamp() + interval '1 day')",
      [telegramAccount, invited.own_subject_key, Buffer.alloc(32, 1)]);

    // Data of the guest that is about to go: a remembered fact and a daily embedding counter.
    const target = await own(guests.old);
    await h.facts.add(target.own_subject_key, { content: 'гость любит чай', kind: 'routine', source: 'explicit' });
    await pool.query("INSERT INTO second_brain_embedding_budget (subject_key, day, texts) VALUES ($1, current_date, 3)", [target.own_subject_key]);
    await h.whatsapp(guests.old, 'ещё сообщение').then(() => age(guests.old, 31));

    assert.equal(await h.accounts.purgeGuests(), 1);
    assert.equal((await pool.query('SELECT 1 FROM channel_identities WHERE identity_key = $1', [h.accounts.identityKey(guests.old.userId ?? guests.old.phone!)])).rowCount, 0);
    assert.deepEqual(await h.facts.list(target.own_subject_key), [], 'the guest’s data went through the /delete_my_data path');
    assert.equal((await pool.query('SELECT 1 FROM second_brain_embedding_budget WHERE subject_key = $1', [target.own_subject_key])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM telegram_erased_subjects WHERE subject_key = $1', [target.own_subject_key])).rowCount, 1,
      'an offline restore replays the erasure');
    for (const kept of [guests.recent, guests.subscribed, guests.boundary, guests.linked]) {
      assert.equal((await pool.query('SELECT 1 FROM channel_identities WHERE identity_key = $1', [h.accounts.identityKey(kept.userId ?? kept.phone!)])).rowCount, 1, JSON.stringify(kept));
    }
    assert.equal(await h.accounts.purgeGuests(), 0, 'nothing else is eligible');
    assert.equal((await h.accounts.linkedTo(owner))?.address.phone, ownerPhone.phone, 'the linked identity is untouched');
    // purge() is the periodic cleanup the worker already runs: it removes the same rows.
    await age(guests.recent, 31);
    await h.accounts.purge();
    assert.equal((await pool.query('SELECT 1 FROM channel_identities WHERE identity_key = $1', [h.accounts.identityKey(guests.recent.userId ?? guests.recent.phone!)])).rowCount, 0);
    // A guest who writes again simply starts over with a new account.
    await h.whatsapp(guests.old, 'Я снова');
    assert.notEqual((await own(guests.old)).own_sender_id, target.own_sender_id);
  });
});

test('per-user embedding counters are erased with the account and rows older than ~35 days are purged', { skip: !nativeUrl }, async () => {
  await withDatabase('embedding_budget', async (pool) => {
    const { SecondBrain } = await import('../src/second-brain.js');
    const { purgeTelegramSubject } = await import('../src/telegram-privacy.js');
    const mine = privacySubject(key, 'telegram', telegramAccount, owner);
    const other = privacySubject(key, 'telegram', telegramAccount, intruder);
    const insert = (subject: string, ago: number) => pool.query(
      "INSERT INTO second_brain_embedding_budget (subject_key, day, texts) VALUES ($1, (statement_timestamp() AT TIME ZONE 'UTC')::date - $2::int, 5)", [subject, ago]);
    for (const ago of [0, 10, 34, 36, 90]) await insert(mine, ago);
    await insert(other, 0);
    await new SecondBrain(pool, key).purgeEmbeddingBudget();
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM second_brain_embedding_budget WHERE subject_key = $1', [mine])).rows[0].n, 3,
      'today, 10 and 34 days ago stay; 36 and 90 days ago go');
    // The same call /delete-my-data and an offline restore of an erasure receipt make.
    await purgeTelegramSubject(pool, mine, {
      queueIdentity: 'a'.repeat(64), googleOwner: 'b'.repeat(64), notionOwner: 'c'.repeat(64), profileOwner: 'd'.repeat(64),
      usageOwner: 'e'.repeat(64), legacyActionOwner: 'f'.repeat(64), legacyClarificationOwner: '1'.repeat(64), legacyConversationOwner: '2'.repeat(64) });
    assert.equal((await pool.query('SELECT 1 FROM second_brain_embedding_budget WHERE subject_key = $1', [mine])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM second_brain_embedding_budget WHERE subject_key = $1', [other])).rowCount, 1, 'another account is untouched');
  });
});
