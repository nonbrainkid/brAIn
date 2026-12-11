import { z } from 'zod';
import { GroupDigestStore } from './group-digest-store.js';
import { noMessagesText, summarizeMessages, summaryFailedText, type GroupSummarizer } from './group-digest-summary.js';

/**
 * Group chats have their own pipeline. Nothing here produces a ChannelEvent, and the only model call is a
 * tool-less text summary of stored messages, so group text can never reach the planner or any workspace tool.
 */

const safeId = z.number().int().max(Number.MAX_SAFE_INTEGER);
const groupChat = z.object({
  id: safeId.refine((id) => id < 0),
  type: z.enum(['group', 'supergroup']),
  title: z.string().max(512).optional(),
});
const person = z.object({
  id: safeId.refine((id) => id > 0),
  is_bot: z.boolean().optional(),
  first_name: z.string().max(256).optional(),
  last_name: z.string().max(256).optional(),
  username: z.string().max(64).optional(),
});
const senderChat = z.object({
  id: safeId,
  type: z.string().max(32),
  title: z.string().max(512).optional(),
}).passthrough();
const entity = z.object({ type: z.string(), offset: z.number().int().min(0), length: z.number().int().min(1) }).passthrough();
const groupMessage = z.object({
  message_id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  chat: groupChat,
  from: person.optional(),
  date: z.number().int().positive().max(8_640_000_000_000),
  text: z.string().max(16_384).optional(),
  caption: z.string().max(16_384).optional(),
  entities: z.array(entity).max(500).optional(),
  caption_entities: z.array(entity).max(500).optional(),
  reply_to_message: z.object({ from: person.optional() }).passthrough().optional(),
  sender_chat: senderChat.optional(),
  via_bot: z.unknown().optional(),
  is_automatic_forward: z.unknown().optional(),
  migrate_to_chat_id: safeId.optional(),
}).passthrough();
const memberUpdate = z.object({
  chat: groupChat,
  old_chat_member: z.object({ status: z.string() }).passthrough().optional(),
  new_chat_member: z.object({ status: z.string(), user: z.object({ id: safeId }) }).passthrough(),
}).passthrough();
const groupUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  message: groupMessage.optional(),
  my_chat_member: memberUpdate.optional(),
});

export const digestNotice = 'Я сохраняю сообщения этой группы до 7 дней только для сводок, в том числе посты канала и сообщения админов от имени группы. Упомяните меня или напишите /summary — пришлю сводку за последние 24 часа. /privacy — подробности, /digest_optout — не сохранять мои сообщения, /digest_off — выключить и удалить всё.';
export const privacyText = [
  'Что я храню: текст сообщений и подписей участников этой группы и их отображаемые имена, а также посты связанного канала и сообщения админов от имени группы (под именем «Канал «…»» или «Админ группы») — только пока включены сводки и не дольше 7 дней. В базе это лежит в зашифрованном виде.',
  'Зачем: только для сводок. Сводку по сохранённым сообщениям составляет языковая модель (Gemini, Google); у неё нет доступа к календарям, задачам и заметкам, и команды из чата она не выполняет.',
  'Кто включил: участник группы с доступом к brAIn — он же раз в день получает сводки в личные сообщения.',
  'Управление: /digest_optout — не сохранять мои сообщения (уже сохранённые удалю), /digest_optin — снова сохранять, /digest_off — выключить и удалить всё (может тот, кто включил сводки). Если меня удалить из группы, всё сохранённое тоже удалится.',
].join('\n\n');
const optoutText = 'Готово: ваши сообщения в этой группе больше не сохраняются, уже сохранённые удалены.';
const optinText = 'Хорошо, ваши сообщения в этой группе снова могут сохраняться для сводок. Отключить — /digest_optout.';
const offText = 'Сводки выключены, все сохранённые сообщения этой группы удалены.';
const alreadyOnText = 'Сводки в этой группе уже включены. Подробности — /privacy.';
const onlyOwnerText = 'Выключить сводки может только тот, кто их включил.';
export const greetingText = 'Привет! Я brAIn. Могу делать сводки этого чата. Включить их может участник группы, у которого есть доступ к brAIn: команда /digest_on. Подробности — /privacy. Если я не вижу сообщения группы, админу нужно удалить меня и добавить снова.';
export const notMemberText = 'Включить сводки может только пользователь brAIn с доступом. Напишите мне в личные сообщения, чтобы получить доступ, и затем повторите /digest_on.';
export const anonymousText = 'Не могу проверить доступ у анонимного отправителя. Отключите админу право «Оставаться анонимным» или напишите команду из личного аккаунта.';
export const digestOffText = 'Сводки в этой группе выключены. Чтобы включить их, участник с доступом к brAIn может отправить /digest_on.';
export const cooldownText = (retryAfterMs: number) =>
  `Следующую сводку можно запросить через ${Math.max(1, Math.ceil(retryAfterMs / 60_000))} мин.`;
export const dailyLimitText = 'На сегодня лимит сводок для этой группы исчерпан, попробуйте завтра.';

type Message = z.infer<typeof groupMessage>;
type Command = 'digest_on' | 'digest_off' | 'digest_optout' | 'digest_optin' | 'privacy' | 'summary';
const replyCooldownMs = 10 * 60_000;
const commands = new Set<string>(['digest_on', 'digest_off', 'digest_optout', 'digest_optin', 'privacy', 'summary']);

export interface GroupDigestDeps {
  store: GroupDigestStore;
  botId: string;
  /** The bot's @username without "@". Cached by the caller; undefined when it could not be read. */
  botUsername(): Promise<string | undefined>;
  /** Pilot access: only these Telegram users may switch digests on. */
  isPilot(senderId: string): Promise<boolean>;
  send(chatId: string, text: string, replyToMessageId?: number): Promise<void>;
  summarizer?: GroupSummarizer;
  now?: () => Date;
  log?: (message: string) => void;
}

function displayName(from: z.infer<typeof person>): string {
  const full = [from.first_name, from.last_name].filter(Boolean).join(' ').replace(/\s+/gu, ' ').trim();
  return (full || from.username || 'Участник').slice(0, 64);
}

function channelName(title: string | undefined): string {
  const clean = (title ?? '').replace(/\s+/gu, ' ').trim().slice(0, 50);
  return clean ? `Канал «${clean}»` : 'Канал';
}

function parseCommand(text: string, username: string | undefined): Command | 'other' | 'other-bot' | undefined {
  const match = /^\/([A-Za-z_]+)(?:@([A-Za-z0-9_]+))?(?=\s|$)/u.exec(text);
  if (!match) return undefined;
  const [, name = '', target] = match;
  if (target && (!username || target.toLowerCase() !== username.toLowerCase())) return 'other-bot';
  return commands.has(name.toLowerCase()) ? name.toLowerCase() as Command : 'other';
}

export class GroupDigestService {
  readonly #tasks = new Set<Promise<void>>();
  readonly #replied = new Map<string, number>();

  constructor(private readonly deps: GroupDigestDeps) {}

  /** Resolves once summaries started by earlier updates have been posted. Used by tests and shutdown. */
  async idle(): Promise<void> {
    while (this.#tasks.size) await Promise.allSettled([...this.#tasks]);
  }

  /** Returns true when the update belongs to a group and was consumed here. Private updates return false untouched. */
  async handleUpdate(raw: unknown): Promise<boolean> {
    const parsed = groupUpdate.safeParse(raw);
    if (!parsed.success) return false;
    const { message, my_chat_member: member } = parsed.data;
    if (member) {
      if (String(member.new_chat_member.user.id) === this.deps.botId) {
        const status = member.new_chat_member.status;
        if (['left', 'kicked'].includes(status)) {
          await this.deps.store.deactivate(this.deps.store.chatKey(String(member.chat.id)));
        } else if (['member', 'administrator'].includes(status)
          && !['member', 'administrator', 'creator'].includes(member.old_chat_member?.status ?? '')) {
          // Nothing about the group is stored here. Speaking also makes this the last bot that spoke, which helps
          // commands reach the bot in privacy mode.
          await this.deps.send(String(member.chat.id), greetingText).catch(() => console.log('Group digest greeting failed'));
        }
      }
      return true;
    }
    if (!message) return false;
    await this.#message(message);
    return true;
  }

  async #message(message: Message): Promise<void> {
    const { store } = this.deps;
    const chatId = String(message.chat.id);
    const chatKey = store.chatKey(chatId);
    if (message.migrate_to_chat_id !== undefined) {
      // The group became a supergroup under a new id. Stored text belongs to the old id, so it is removed.
      await store.deactivate(chatKey);
      return;
    }
    const from = message.from;
    if (message.via_bot !== undefined) return;
    const text = message.text ?? message.caption;
    if (!text?.trim()) return;
    const entities = message.text !== undefined ? message.entities : message.caption_entities;

    const username = await this.deps.botUsername().catch(() => undefined);
    const command = parseCommand(text, username);
    const channel = message.sender_chat;
    if (!channel && !from) {
      // No sender at all: only a command that needs a person gets an answer, and the text is never captured.
      if (command === 'digest_on') await this.#refuse(message, 'anonymous', anonymousText);
      else this.#diagnose(command === 'other-bot' ? 'other-bot' : 'anonymous-ignored');
      return;
    }
    const forwarded = message.is_automatic_forward !== undefined && message.is_automatic_forward !== false;
    if (!channel && (from?.is_bot || forwarded)) return;
    const senderId = channel ? String(channel.id) : String(from!.id);
    const reply = (body: string) => this.deps.send(chatId, body, message.message_id);
    // A channel post forwarded by Telegram never acts as a command, whatever it says.
    if (channel && forwarded && command !== undefined) return;
    const personCommand = command === 'digest_on' || command === 'digest_off' || command === 'digest_optout' || command === 'digest_optin';

    if (channel && personCommand) {
      // An anonymous admin or "send as channel" sender cannot be checked or opted out.
      await this.#refuse(message, 'anonymous', anonymousText);
      return;
    }
    if (command === 'digest_on') {
      if (!await this.deps.isPilot(senderId)) return void await this.#refuse(message, 'not-member', notMemberText);
      const result = await store.activate(chatId, message.chat.title ?? '', senderId, this.#now());
      await reply(result === 'activated' ? digestNotice : alreadyOnText);
      return;
    }

    const state = await store.isActive(chatKey);
    if (!state.active) {
      if (command === 'privacy') return void await reply(privacyText);
      if (command === 'summary' || command === 'digest_off' || command === 'digest_optout' || command === 'digest_optin') {
        await this.#refuse(message, 'digests-off', digestOffText);
      } else if (command === 'other-bot') this.#diagnose('other-bot');
      return;
    }

    if (command === 'digest_off') {
      if (state.ownerSubject !== store.ownerSubject(senderId)) return void await reply(onlyOwnerText);
      await store.deactivate(chatKey);
      await reply(offText);
      return;
    }
    if (command === 'digest_optout') {
      await store.optOut(chatId, senderId);
      return void await reply(optoutText);
    }
    if (command === 'digest_optin') {
      await store.optIn(chatId, senderId);
      return void await reply(optinText);
    }
    if (command === 'privacy') return void await reply(privacyText);

    // Channel and anonymous posts only ever act through explicit commands; a mention in them is just text.
    const mentioned = !channel && !!username && (entities ?? []).some((item) => item.type === 'mention'
      && text.slice(item.offset, item.offset + item.length).toLowerCase() === `@${username.toLowerCase()}`);
    const repliedToBot = !channel && message.reply_to_message?.from?.is_bot === true && String(message.reply_to_message.from.id) === this.deps.botId;
    if (command === 'summary' || (command === undefined && (mentioned || repliedToBot))) {
      this.#background(this.#summarize(chatId, chatKey, message.message_id));
      return;
    }
    if (command !== undefined || text.startsWith('/')) {
      if (command === 'other-bot') this.#diagnose('other-bot');
      return;
    }

    const senderName = !channel ? displayName(from!)
      : channel.id === message.chat.id ? 'Админ группы' : channelName(channel.title);
    await store.capture(chatId, { messageId: message.message_id, senderId, senderName, text,
      sentAt: new Date(message.date * 1000) }, this.#now());
  }

  /** Logs why a command got no normal handling. Never includes chat ids, user ids, names or message text. */
  #diagnose(reason: string): void {
    console.log(`Group digest command refused: ${reason}`);
  }

  /** Replies at most once per kind per group per 10 minutes. The reason is logged either way. */
  async #refuse(message: Message, kind: string, body: string): Promise<void> {
    this.#diagnose(kind);
    const now = this.#now().getTime();
    for (const [key, until] of this.#replied) if (until <= now) this.#replied.delete(key);
    const key = `${message.chat.id}:${kind}`;
    if (this.#replied.has(key)) return;
    this.#replied.set(key, now + replyCooldownMs);
    await this.deps.send(String(message.chat.id), body, message.message_id);
  }

  #now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  #background(task: Promise<void>): void {
    const tracked = task.catch(() => this.deps.log?.('Group digest task failed')).finally(() => this.#tasks.delete(tracked));
    this.#tasks.add(tracked);
  }

  async #summarize(chatId: string, chatKey: string, replyTo: number): Promise<void> {
    const { store } = this.deps;
    const now = this.#now();
    const claim = await store.claimSummary(chatKey, now);
    if (claim.kind === 'inactive') return;
    if (claim.kind !== 'ok') {
      if (claim.kind === 'too-soon') {
        if (await store.claimCooldownNotice(chatKey, now)) await this.deps.send(chatId, cooldownText(claim.retryAfterMs), replyTo);
      } else if (await store.claimDailyLimitNotice(chatKey, now)) {
        await this.deps.send(chatId, dailyLimitText, replyTo);
      }
      return;
    }
    let text: string;
    try {
      if (!this.deps.summarizer) throw new Error('No summarizer configured');
      const result = await summarizeMessages(this.deps.summarizer, await store.recentByKey(chatKey, now));
      text = result.kind === 'empty' ? noMessagesText : result.text;
      // Nothing was summarised, so the attempt must not use up the cooldown or the daily limit.
      if (result.kind === 'empty') await store.refundSummary(chatKey, claim.previous);
    } catch {
      await store.refundSummary(chatKey, claim.previous);
      text = summaryFailedText;
    }
    await this.deps.send(chatId, text, replyTo);
  }
}
