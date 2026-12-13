import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { reviewedEventProviderContact } from './event-provider-directory.js';
import { eventQuoteRequestText, supplierQuoteFields } from './event-quote.js';
import { assessEventQuote, parseKztMinor, quoteScopeKey, supplierQuoteIsCurrent } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingIdentity, EventSourcingStore } from './event-sourcing-store.js';
import type { EventSupplierStore, SupplierAttempt, SupplierContact, SupplierGuestView } from './event-supplier-store.js';
import { localClock, localMinute, rateLimitDelay } from './reminders.js';
import { TelegramBotApiError } from './telegram.js';
import type { BotLanguage } from './telegram-profiles.js';

type Options = {
  store: Pick<EventSupplierStore, 'create' | 'get' | 'view' | 'join' | 'bind' | 'revoke' | 'stop' | 'recordReply' | 'prepare' | 'claim' | 'finish'>;
  briefs: Pick<EventSourcingStore, 'get'>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ language?: BotLanguage; timezone: string }>;
  send: (chatId: string, text: string) => Promise<{ messageId: number }>;
  botUsername?: string;
  now?: Date;
};

const uuid = z.uuid();
const tokenPattern = /^[A-Za-z0-9_-]{32}$/u;
const replyPattern = /^[\s\S]{1,1000}$/u;
const day = 86_400_000;
const ownerCopy = {
  en: {
    missing: 'This supplier contact is unavailable.', invalid: 'Use /event_contact <brief ID> <lead ID> <message limit 1–3>.',
    invite: 'Share this private invitation with', bind: 'Get the supplier’s code through a channel you already trust.', expires: 'Expires',
    officialContact: 'Reviewed provider contact page', introduction: 'Message to copy and send yourself',
    introductionText: 'Hello! I’m organizing an event. If you’d like to discuss a quote in Telegram, you can opt in here.',
    limit: 'Message limit', cap: 'Private maximum', contact: 'Supplier', invitePending: 'Waiting for supplier consent',
    joined: 'Supplier opted in. Verify the binding code before contacting them.', bound: 'Supplier account connected', revoked: 'Supplier contact revoked',
    stale: 'The brief, quote, approval, or supplier consent changed. Review the current contact.', preview: 'Review exact supplier message',
    destination: 'Destination · Telegram account', send: 'Send to supplier', sent: 'Telegram accepted the message',
    unknown: 'Delivery could not be verified. Check with the supplier before sending again.', rejected: 'Telegram rejected the message.',
    retry: 'Telegram rate-limited the send. Use the same approval to retry after', ready: 'Awaiting organizer approval',
    over: 'The counteroffer exceeds the approved budget.', quote: 'Choose the latest complete, unexpired quote with matching scope and duration.',
    latest: 'Latest supplier reply', request: 'Quote request', counter: 'Counteroffer', booking: 'Booking offer',
    review: 'Review this reply and enter its terms.',
    reviewStructured: 'Open the quote to review the supplied terms.',
    structuredReply: 'You can fill in this quote template. Use exact amounts in KZT with a decimal point, keep the field order and use ? for an unknown term.',
    replyLimit: 'This contact reached its reply limit. Create a new contact to continue.',
    counterText: 'Would you accept this total in KZT, including taxes and travel, for the coverage below? Please confirm the exact terms.',
  },
  ru: {
    missing: 'Этот контакт исполнителя недоступен.', invalid: 'Формат /event_contact <ID брифа> <ID исполнителя> <лимит 1–3>.',
    invite: 'Отправь ссылку лично исполнителю', bind: 'Попроси код исполнителя через канал, которому доверяешь.', expires: 'Действует до',
    officialContact: 'Проверенная страница контактов исполнителя', introduction: 'Текст для самостоятельной отправки',
    introductionText: 'Здравствуйте! Я организую мероприятие. Если вам удобно обсудить предложение в Telegram, можно согласиться по этой ссылке.',
    limit: 'Лимит сообщений', cap: 'Приватный предел цены', contact: 'Исполнитель', invitePending: 'Жду согласия исполнителя',
    joined: 'Исполнитель согласился. Проверь код перед отправкой сообщений.', bound: 'Аккаунт исполнителя подключён', revoked: 'Разрешение на контакт отозвано',
    stale: 'Бриф, предложение, подтверждение или согласие изменились. Открой актуальный контакт.', preview: 'Проверь точный текст сообщения',
    destination: 'Получатель · аккаунт Telegram', send: 'Отправить исполнителю', sent: 'Telegram принял сообщение',
    unknown: 'Доставку не удалось проверить. Уточни у исполнителя, прежде чем отправлять снова.', rejected: 'Telegram отклонил сообщение.',
    retry: 'Telegram ограничил отправку. Повтори то же подтверждение после', ready: 'Ждёт подтверждения организатора',
    over: 'Встречное предложение выше разрешённого бюджета.', quote: 'Выбери последнее полное и действующее предложение с теми же объёмом и временем работы.',
    latest: 'Последний ответ исполнителя', request: 'Запрос цены', counter: 'Встречное предложение', booking: 'Предложение бронирования',
    review: 'Проверь этот ответ и внеси его условия.',
    reviewStructured: 'Открой предложение, чтобы проверить указанные условия.',
    structuredReply: 'Можно заполнить шаблон предложения. Укажи точные суммы в тенге с точкой для дробной части, сохрани порядок полей и ставь ? для неизвестного условия.',
    replyLimit: 'Достигнут лимит ответов. Создай новый контакт, чтобы продолжить.',
    counterText: 'Подойдёт ли эта итоговая цена в тенге с налогами и выездом за указанный объём? Подтвердите точные условия.',
  },
  kk: {
    missing: 'Орындаушымен байланыс қолжетімсіз.', invalid: 'Пішімі /event_contact <бриф ID> <орындаушы ID> <1–3 хабарлама>.',
    invite: 'Жеке шақыруды орындаушымен бөліс', bind: 'Орындаушы кодын сенімді байланыс арнасы арқылы ал.', expires: 'Жарамдылық мерзімі',
    officialContact: 'Орындаушының тексерілген байланыс парағы', introduction: 'Өзің жіберуге арналған дайын мәтін',
    introductionText: 'Сәлеметсіз бе! Іс-шара ұйымдастырып жатырмын. Ұсынысты Telegram арқылы талқылауға келіссеңіз, осы сілтемені ашыңыз.',
    limit: 'Хабарлама шегі', cap: 'Жеке баға шегі', contact: 'Орындаушы', invitePending: 'Орындаушының келісімі күтілуде',
    joined: 'Орындаушы келісті. Байланысар алдында кодын тексер.', bound: 'Орындаушы аккаунты байланыстырылды', revoked: 'Байланысу рұқсаты қайтарылды',
    stale: 'Бриф, ұсыныс, растау не келісім өзгерді. Байланыстың күйін тексер.', preview: 'Хабарламаның нақты мәтінін тексер',
    destination: 'Алушы · Telegram аккаунты', send: 'Орындаушыға жіберу', sent: 'Telegram хабарламаны қабылдады',
    unknown: 'Жеткізу расталмады. Қайта жіберер алдында орындаушыдан сұра.', rejected: 'Telegram хабарламаны қабылдамады.',
    retry: 'Telegram жіберуді шектеді. Осы растауды мына уақыттан кейін қайтала', ready: 'Ұйымдастырушының растауы күтілуде',
    over: 'Қарсы ұсыныс бекітілген бюджеттен жоғары.', quote: 'Мерзімі өтпеген, көлемі мен уақыты бірдей соңғы толық ұсынысты таңда.',
    latest: 'Орындаушының соңғы жауабы', request: 'Бағаны сұрау', counter: 'Қарсы ұсыныс', booking: 'Брондау ұсынысы',
    review: 'Осы жауапты тексеріп, шарттарын енгіз.',
    reviewStructured: 'Көрсетілген шарттарды тексеру үшін ұсынысты аш.',
    structuredReply: 'Ұсыныс үлгісін толтыра аласың. Теңгедегі дәл соманы жаз, бөлшекті нүктемен бөл, жолдардың ретін сақта және белгісіз шартқа ? қой.',
    replyLimit: 'Жауаптар шегіне жетті. Жалғастыру үшін жаңа байланыс құр.',
    counterText: 'Көрсетілген көлемге салық пен жол ақысы кіретін осы жалпы баға қолайлы ма? Нақты шарттарды растаңыз.',
  },
};
type Copy = typeof ownerCopy.en;
type Command = { kind: 'contact' | 'intro' | 'status' | 'bind' | 'revoke' | 'request' | 'counter' | 'approve' | 'guest-view' | 'join' | 'reply' | 'stop'; args: string; attemptId?: string };

function approvalData(contactId: string, attemptId: string): string {
  return `ss:${contactId}:${Buffer.from(attemptId.replaceAll('-', ''), 'hex').toString('base64url')}`;
}

function parseCommand(event: ChannelEvent): Command | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const join = /^sj:([A-Za-z0-9_-]{32})$/u.exec(event.input.data);
    if (join) return { kind: 'join', args: join[1]! };
    const approval = /^ss:([^:]+):([A-Za-z0-9_-]{22})$/u.exec(event.input.data);
    if (!approval) return null;
    const bytes = Buffer.from(approval[2]!, 'base64url');
    if (bytes.length !== 16 || bytes.toString('base64url') !== approval[2]) return null;
    const hex = bytes.toString('hex');
    const attemptId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    return { kind: 'approve', args: approval[1]!, attemptId };
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  const deep = /^\/start(?:@\w+)?\s+supplier_([A-Za-z0-9_-]{32})$/iu.exec(text);
  if (deep) return { kind: 'guest-view', args: deep[1]! };
  const routes = {
    'event-contact': 'contact', 'event-intro': 'intro', 'event-supplier': 'status', 'event-bind': 'bind', 'event-stop': 'revoke',
    'event-send-request': 'request', 'event-counter': 'counter', 'supplier-view': 'guest-view', 'supplier-reply': 'reply', 'supplier-stop': 'stop',
  } as const;
  const slash = /^\/(event-(?:contact|intro|supplier|bind|stop|send-request|counter)|supplier-(?:view|reply|stop))(?:@\w+)?(?=\s|$)/iu.exec(text);
  if (!slash) return null;
  const route = slash[1]!.toLowerCase() as keyof typeof routes;
  return { kind: routes[route], args: text.slice(slash[0].length).trim() };
}

function guestReply(contact: SupplierGuestView, token: string): AgentReply {
  const stop = `/supplier_stop ${token}`;
  if (contact.state === 'invited') return { text: [
    `Consent to receive up to ${contact.limit} messages about one event service request.`,
    `Согласие на получение сообщений по одному запросу на работу на мероприятии. Лимит · ${contact.limit}.`,
    `Expires · ${contact.expiresAt.toISOString()}`, `Stop at any time / Отозвать согласие · ${stop}`,
  ].join('\n'), buttons: [{ text: 'Opt in / Согласиться', data: `sj:${token}` }] };
  if (contact.state === 'joined' && contact.code) return { text: [
    'Share this code privately with the organizer / Передай код организатору лично', contact.code, stop,
  ].join('\n') };
  return { text: `Supplier account connected / Аккаунт исполнителя подключён\n/supplier_reply ${token} <reply>\n${stop}` };
}

async function handleGuest(command: Command, identity: EventSourcingIdentity, event: ChannelEvent, options: Options): Promise<AgentReply> {
  const [, token, tail] = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(command.args) ?? [];
  const missing = { text: 'This supplier link is unavailable. / Ссылка исполнителя недоступна.' };
  if (!token || !tokenPattern.test(token)) return missing;
  if (command.kind === 'reply') {
    if (!tail || !replyPattern.test(tail) || /[\p{Cc}\p{Bidi_Control}]/u.test(tail.replace(/[\r\n\t]/gu, ''))) return missing;
    await options.checkLease();
    return await options.store.recordReply(identity, token, event.eventId, tail, event.receivedAt)
      ? { text: 'Your reply was recorded for the organizer. / Ответ записан для организатора.' } : missing;
  }
  if (tail) return missing;
  await options.checkLease();
  if (command.kind === 'stop') return await options.store.stop(identity, token)
    ? { text: 'Supplier consent withdrawn. / Согласие исполнителя отозвано.' } : missing;
  const contact = command.kind === 'join' ? await options.store.join(identity, token, event.receivedAt) : await options.store.view(identity, token);
  return contact && contact.state !== 'revoked' ? guestReply(contact, token) : missing;
}

function money(value: number, language: BotLanguage): string {
  return `${(value / 100).toLocaleString(language, { maximumFractionDigits: 2 })} ₸`;
}

function attemptStatus(attempt: SupplierAttempt, words: Copy): string {
  switch (attempt.state) {
    case 'sent': return `${words.sent} · ${attempt.messageId}`;
    case 'sending':
    case 'unknown': return words.unknown;
    case 'rejected': return words.rejected;
    case 'retryable': return `${words.retry} ${attempt.retryAt}`;
    case 'preview': return words.ready;
  }
}

function replyLimitNotice(contact: SupplierContact, words: Copy): string {
  return `${words.replyLimit}\n/event_contact ${contact.briefId} ${contact.leadId} ${contact.limit}`;
}

function displayContact(contact: SupplierContact, words: Copy, language: BotLanguage): AgentReply {
  const states = { invited: words.invitePending, joined: words.joined, bound: words.bound, revoked: words.revoked };
  const lines = [`${words.contact} · ${contact.leadName}`, states[contact.state], `${words.expires} · ${contact.expiresAt.toISOString()}`,
    `${words.limit} · ${contact.limit}`, `${words.cap} · ${money(contact.capMinor, language)}`];
  if (contact.state === 'bound' && contact.recipientId) {
    lines.push(`${words.destination} ${contact.recipientId}`);
    if (!contact.replyOverflow) lines.push(`${tap('event_send_request', contact.id)}`, `/event_counter ${contact.id} <quote ID> <KZT>`);
  }
  if (contact.state !== 'revoked') lines.push(`${tap('event_stop', contact.id)}`);
  for (const attempt of contact.attempts.slice(-5)) lines.push(`${words[attempt.kind]} · ${attemptStatus(attempt, words)}`);
  const latest = contact.replies.at(-1);
  if (latest) lines.push('', `${words.latest} · ${latest.observedAt}`, latest.text);
  if (contact.state === 'bound' && contact.replyOverflow) lines.push('', replyLimitNotice(contact, words));
  else if (latest && contact.state === 'bound') {
    const reviewCommand = `/event_quote_reply ${contact.id} ${contact.replies.length}`;
    if (/^QUOTE KZT\s*\|/u.test(latest.text)) lines.push('', words.reviewStructured, reviewCommand);
    lines.push('', words.review, `${reviewCommand} ${supplierQuoteFields}`);
  }
  return { text: lines.join('\n') };
}

function currentBrief(contact: SupplierContact, brief: EventSourcingBrief, now: Date): boolean {
  return contact.expiresAt > now && Date.parse(brief.start) > now.getTime() && contact.scopeKey === quoteScopeKey(brief)
    && brief.leads.some(({ id }) => id === contact.leadId);
}

function supplierInvitationUrl(username: string | undefined, token: string): string | null {
  return username && /^[A-Za-z][A-Za-z0-9_]{4,31}$/u.test(username) && tokenPattern.test(token)
    ? `https://t.me/${username}?start=supplier_${token}` : null;
}

function validCounter(contact: SupplierContact, brief: EventSourcingBrief, quoteId: string, now: Date): boolean {
  const latest = brief.quotes?.filter(({ leadId }) => leadId === contact.leadId).at(-1);
  return !contact.replyOverflow && latest?.id === quoteId && supplierQuoteIsCurrent(latest, contact.id, contact.replies.length)
    && assessEventQuote(brief, latest, now).readyForComparison;
}

function validSend(contact: SupplierContact, attempt: SupplierAttempt, brief: EventSourcingBrief, now: Date): boolean {
  if (contact.state !== 'bound' || !contact.recipientId || contact.replyOverflow
    || !currentBrief(contact, brief, now) || brief.version !== attempt.briefVersion) return false;
  if (attempt.kind === 'request') return Date.parse(brief.replyBy) > now.getTime();
  return Boolean((attempt.replyRevision ?? 0) === contact.replies.length && attempt.quoteId && validCounter(contact, brief, attempt.quoteId, now)
    && attempt.amountMinor && attempt.amountMinor <= Math.min(contact.capMinor, brief.budgetKzt * 100));
}

export async function deliverSupplierMessage(send: () => Promise<{ messageId: number }>, expiresAt: Date,
  now: () => Date): Promise<Parameters<EventSupplierStore['finish']>[3]> {
  try {
    const receipt = await send();
    return { state: 'sent', messageId: receipt.messageId };
  } catch (error) {
    const delay = error instanceof TelegramBotApiError ? rateLimitDelay(error) : null;
    if (delay !== null) {
      const retryAt = new Date(now().getTime() + delay);
      return retryAt < expiresAt ? { state: 'retryable', retryAt: retryAt.toISOString() } : { state: 'rejected' };
    }
    return { state: error instanceof TelegramBotApiError && [400, 401, 403, 404].includes(error.status ?? 0) ? 'rejected' : 'unknown' };
  }
}

async function sendApproved(contact: SupplierContact, attempt: SupplierAttempt, identity: EventSourcingIdentity, options: Options,
  words: Copy, now: Date): Promise<AgentReply> {
  if (attempt.state === 'sent' || attempt.state === 'unknown' || attempt.state === 'sending' || attempt.state === 'rejected') {
    return { text: attemptStatus(attempt, words) };
  }
  if (attempt.state === 'retryable' && Date.parse(attempt.retryAt ?? '') > now.getTime()) return { text: attemptStatus(attempt, words) };
  const stale = { text: `${words.stale}\n${tap('event_supplier', contact.id)}` };
  if (contact.replyOverflow) return { text: replyLimitNotice(contact, words) };
  const brief = await options.briefs.get(identity, contact.briefId);
  if (!brief || !validSend(contact, attempt, brief, now)) return stale;
  await options.checkLease();
  if (!await options.isActive()) return { text: agentMessages().inactive };
  const claim = await options.store.claim(identity, contact.id, attempt.id, brief.version);
  if (!claim) return stale;
  if (!claim.claimed) return { text: attemptStatus(claim.attempt, words) };
  if (!claim.contact.recipientId) return { text: words.unknown };
  const active = await options.isActive();
  const [currentContact, currentEvent] = await Promise.all([options.store.get(identity, contact.id), options.briefs.get(identity, contact.briefId)]);
  await options.checkLease();
  if (!active || !currentContact || currentContact.recipientId !== claim.contact.recipientId || !currentEvent
    || !validSend(currentContact, claim.attempt, currentEvent, options.now ?? new Date())) {
    await options.store.finish(identity, contact.id, attempt.id, { state: 'rejected' });
    return stale;
  }

  const recipientId = claim.contact.recipientId;
  const result = await deliverSupplierMessage(() => options.send(recipientId, claim.attempt.text), claim.contact.expiresAt, () => options.now ?? new Date());
  await options.store.finish(identity, contact.id, attempt.id, result);
  return { text: attemptStatus({ ...attempt, ...result }, words) };
}

export async function eventSupplierCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseCommand(event);
  if (!command) return null;
  const identity = { accountId: event.accountId, senderId: event.senderId };
  if (command.kind === 'guest-view' || command.kind === 'join' || command.kind === 'reply' || command.kind === 'stop') {
    return handleGuest(command, identity, event, options);
  }
  if (command.kind !== 'revoke' && !await options.isActive()) return { text: agentMessages().inactive };
  const { language = 'en' } = await options.settings();
  const words = ownerCopy[language];
  const now = options.now ?? new Date();
  const [id, first, second, extra] = command.args.split(/\s+/u);
  if (!id || !uuid.safeParse(id).success || extra !== undefined) return { text: command.kind === 'contact' ? words.invalid : words.missing };
  await options.checkLease();
  const { store } = options;
  if (command.kind === 'contact') {
    if (!first || !/^[1-3]$/u.test(second ?? '')) return { text: words.invalid };
    const brief = await options.briefs.get(identity, id);
    const lead = brief?.leads.find((entry) => entry.id === first);
    if (!brief || !lead || Date.parse(brief.replyBy) <= now.getTime()) return { text: words.missing };
    const expiresAt = new Date(Math.min(Date.parse(brief.start), now.getTime() + 7 * day));
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages(language).inactive };
    const contact = await store.create(identity, event.eventId, { briefId: brief.id, briefVersion: brief.version, leadId: lead.id,
      leadName: lead.name, scopeKey: quoteScopeKey(brief), capMinor: brief.budgetKzt * 100, limit: Number(second), expiresAt }, event.receivedAt);
    if (!contact) return { text: words.stale };
    if (contact.state !== 'invited') return displayContact(contact, words, language);
    const invitationUrl = supplierInvitationUrl(options.botUsername, contact.token);
    const link = invitationUrl ?? `/supplier_view ${contact.token}`;
    const reviewedContact = reviewedEventProviderContact(lead, now);
    const contactLine = reviewedContact ? [`${words.officialContact} · ${reviewedContact.url}`] : [];
    const introduction = reviewedContact && invitationUrl ? ['', words.introduction, `${tap('event_intro', contact.id)}`] : [];
    return { text: [`${words.invite} ${lead.name}`, link, ...contactLine, `${words.limit} · ${contact.limit}`, `${words.expires} · ${contact.expiresAt.toISOString()}`,
      words.bind, `${tap('event_bind', contact.id)}`, `${tap('event_supplier', contact.id)}`, ...introduction].join('\n') };
  }
  if (command.kind !== 'counter' && command.kind !== 'bind' && first !== undefined) return { text: words.missing };
  const contact = await store.get(identity, id);
  if (!contact) return { text: words.missing };
  if (command.kind === 'status') return displayContact(contact, words, language);
  if (command.kind === 'approve') {
    const attempt = contact.attempts.find((entry) => entry.id === command.attemptId && entry.kind !== 'booking');
    return attempt ? sendApproved(contact, attempt, identity, options, words, now) : { text: words.missing };
  }
  if (command.kind === 'revoke') return { text: await store.revoke(identity, id) ? words.revoked : words.missing };

  const brief = await options.briefs.get(identity, contact.briefId);
  if (!brief || !currentBrief(contact, brief, now)) return { text: words.stale };
  if (command.kind === 'intro') {
    const lead = brief.leads.find((entry) => entry.id === contact.leadId);
    const link = supplierInvitationUrl(options.botUsername, contact.token);
    if (contact.state !== 'invited' || !(Date.parse(brief.replyBy) > now.getTime()) || !link
      || !lead || !reviewedEventProviderContact(lead, now)) return { text: words.stale };
    await options.checkLease();
    return await options.isActive() ? { text: `${words.introductionText}\n${link}` } : { text: agentMessages(language).inactive };
  }
  if (command.kind === 'bind') {
    if (!first || second !== undefined || !/^[A-F0-9]{8}$/iu.test(first)) return { text: words.bind };
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages(language).inactive };
    const bound = await store.bind(identity, id, first.toUpperCase());
    return bound ? displayContact(bound, words, language) : { text: words.bind };
  }
  if (contact.state !== 'bound' || !contact.recipientId) return { text: words.stale };
  if (contact.replyOverflow) return { text: replyLimitNotice(contact, words) };
  let draft;
  if (command.kind === 'request') {
    if (Date.parse(brief.replyBy) <= now.getTime()) return { text: words.stale };
    draft = { kind: 'request' as const, text: eventQuoteRequestText(brief, language) };
  } else {
    const amountMinor = parseKztMinor(second ?? '');
    if (!amountMinor || !first || !validCounter(contact, brief, first, now)) return {
      text: contact.replies.length ? `${words.quote}\n${tap('event_supplier', contact.id)}` : words.quote,
    };
    if (amountMinor > Math.min(contact.capMinor, brief.budgetKzt * 100)) return { text: words.over };
    const clock = localClock(brief.timezone);
    const range = `${localMinute(clock, Date.parse(brief.start)).replace('T', ' ')} – ${localMinute(clock, Date.parse(brief.end)).replace('T', ' ')} ${brief.timezone}`;
    draft = { kind: 'counter' as const, amountMinor, quoteId: first, replyRevision: contact.replies.length,
      text: `${words.counterText}\n${money(amountMinor, language)}\n${brief.city} · ${range}\n${brief.deliverables}` };
  }
  const reply = `/supplier_reply ${contact.token}`;
  const text = `${draft.text}\n\n${words.structuredReply}\n${reply} QUOTE KZT ${supplierQuoteFields}\n\n${reply} <reply>\n/supplier_stop ${contact.token}`;
  await options.checkLease();
  if (!await options.isActive()) return { text: agentMessages(language).inactive };
  const prepared = await store.prepare(identity, id, { ...draft, text, briefVersion: brief.version, scopeKey: contact.scopeKey });
  if (!prepared) return { text: words.stale };
  if (prepared.attempt.state !== 'preview' && prepared.attempt.state !== 'retryable') return { text: attemptStatus(prepared.attempt, words) };
  return { text: `${words.preview}\n${contact.leadName}\n${words.destination} ${prepared.contact.recipientId}\n\n${prepared.attempt.text}`,
    buttons: [{ text: words.send, data: approvalData(contact.id, prepared.attempt.id) }] };
}
