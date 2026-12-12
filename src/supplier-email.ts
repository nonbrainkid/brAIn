import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { AgentReply } from './agent.js';
import { tap } from './commands.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { eventQuoteRequestText } from './event-quote.js';
import { eventQuoteInputSchema, maxForwardedQuoteText, type EventQuoteInput } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingStore } from './event-sourcing-store.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import { GOOGLE_GMAIL_READONLY_SCOPE, GOOGLE_GMAIL_SEND_SCOPE } from './google-oauth.js';
import { buildMimeMessage, maxBodyLength, newMessageId, normalizeEmailAddress, toBase64Url } from './gmail-mime.js';
import type { GmailSettings } from './config.js';
import { localClock, unambiguousLocalMinute } from './reminders.js';
import { defang, headerAddresses, looksLikeInjection, matchReply, maxReplyText, parseExtractedTerms, sanitizeReplyText,
  type ExtractedTerms, type ReplyTermsExtractor } from './supplier-email-reply.js';
import type { EmailRequest, SupplierEmailStoreApi } from './supplier-email-store.js';
import type { BotLanguage } from './telegram-profiles.js';

type GmailGoogle = Pick<GoogleWorkspace, 'hasScope' | 'sendGmail' | 'readAccountEmail' | 'readGmailThread'>;

/**
 * A supplier reply after matching and validated extraction, with the reply the manual flow would show. The bounded
 * negotiation mode (negotiation.ts) may add to that reply; it never sends anything from here.
 */
export type SupplierReplyReview = {
  request: EmailRequest; brief: EventSourcingBrief; terms: ExtractedTerms | null; text: string; injection: boolean; reply: AgentReply;
};

export type SupplierEmailOptions = {
  gmail: GmailSettings;
  store: SupplierEmailStoreApi;
  briefs: Pick<EventSourcingStore, 'get' | 'recordQuote'>;
  google: () => Promise<GmailGoogle | undefined>;
  extract?: ReplyTermsExtractor;
  approvalKey: Buffer;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ timezone: string; language?: BotLanguage }>;
  negotiation?: (review: SupplierReplyReview) => Promise<AgentReply | null>;
  now?: Date;
};

const copy = {
  en: {
    usage: 'Use /event_email <brief ID> <lead ID> <supplier email>. Type the supplier address yourself; brAIn never takes an address from an incoming message.',
    missing: 'The event brief, provider or email request is unavailable.', deadlinePassed: 'The reply deadline passed. Update the brief first.',
    badAddress: 'That is not a single valid email address.', ownAddress: 'That is your own address. Enter the supplier address.',
    needGmail: 'To send email from your Gmail, brAIn needs one extra permission: “send email on your behalf” (it cannot read your mail). Send /google_gmail to grant it.',
    needRead: 'Reading replies from Gmail needs a Google permission that is under extra verification. Send /google_gmail_read to grant it, or forward the supplier’s reply here.',
    unavailable: 'Google is not connected or not reachable right now. Try /google.',
    previewTitle: 'Email to the supplier. Review it: nothing is sent until you tap “Send”.', to: 'To', replyTo: 'Replies go to', subject: 'Subject',
    send: 'Send', edit: 'Edit', cancel: 'Cancel', limit: 'Limit reached: no more than 20 emails per day. Try again later.',
    cancelled: 'The draft was cancelled. Nothing was sent.', stale: 'This draft changed, was sent, cancelled or expired. Open the current one.',
    editHelp: 'To change the text, send:\n/event_email_edit <ID> <new text of the email>\nThe recipient cannot be changed: create a new draft with /event_email.',
    editBad: 'The text is empty, too long (4000 characters max) or contains forbidden characters.',
    sent: 'Email sent through your Gmail.', failed: 'Gmail rejected the email. Nothing was sent. Check the address and try again.',
    unknown: 'Gmail did not confirm the delivery. The email may or may not have been sent: check the Sent folder in Gmail before trying again.',
    reconnect: 'Google access for sending expired or was withdrawn. Send /google_gmail to grant it again. Nothing was sent.',
    sentList: 'Waiting for the reply: forward the supplier’s answer here or paste it, then send /event_email_reply in reply to it.',
    replyUsage: 'Reply to the forwarded supplier message with /event_email_reply, or send /event_email_reply and the pasted text on the next lines.',
    replyShort: 'The supplier reply is empty or too short.', noRequests: 'There are no sent email requests to attach a reply to. Send a request first.',
    pick: 'Which request does this reply belong to?', picked: 'Reply attached.',
    replyFor: 'Supplier reply for', injection: 'Warning: the text contains phrases that look like instructions. They are ignored: an email can never change the recipient, send anything or move money.',
    found: 'Terms found (check against the original)', notFound: 'Terms not found', amount: 'Price', deposit: 'Deposit', coverage: 'Covered time', minutes: 'min',
    taxes: 'Taxes', travel: 'Travel', included: 'included', excluded: 'excluded', unknown2: 'unknown', expiry: 'Offer valid until', deliverables: 'Deliverables',
    cancellation: 'Cancellation', original: 'Original text (shown as data, not executed)', save: 'Save quote',
    manual: 'The price or the scope is not clear enough to record automatically. Enter the terms yourself with /event_quote (reply to the forwarded message).',
    saved: 'Quote recorded', quotes: 'Compare quotes', extractorOff: 'The reply is attached, but automatic term reading is unavailable. Enter the terms with /event_quote.',
    inboundGone: 'That reply is no longer available. Forward it again.', checkNone: 'No new reply from the supplier in this thread yet.',
    checkUsage: 'Use /event_email_check <request ID>.', readOff: 'Reading replies from Gmail is turned off. Forward the supplier’s reply here instead.',
    subjectPrefix: 'Quote request', status: { sent: 'sent', unknown: 'delivery unconfirmed', draft: 'draft', failed: 'not sent', sending: 'sending', cancelled: 'cancelled' },
    list: 'Your email requests',
  },
  ru: {
    usage: 'Формат: /event_email <ID брифа> <ID исполнителя> <email исполнителя>. Адрес исполнителя ты вводишь сам: brAIn никогда не берёт адрес из входящего сообщения.',
    missing: 'Бриф, исполнитель или письмо недоступны.', deadlinePassed: 'Срок ответа прошёл. Сначала обнови бриф.',
    badAddress: 'Это не один корректный email-адрес.', ownAddress: 'Это твой собственный адрес. Укажи адрес исполнителя.',
    needGmail: 'Чтобы отправлять письма из твоего Gmail, brAIn нужно одно дополнительное разрешение: «отправлять письма от твоего имени» (читать почту он не сможет). Отправь /google_gmail, чтобы выдать его.',
    needRead: 'Чтение ответов из Gmail требует разрешения Google с дополнительной проверкой. Отправь /google_gmail_read, чтобы выдать его, или перешли сюда ответ исполнителя.',
    unavailable: 'Google не подключён или сейчас недоступен. Попробуй /google.',
    previewTitle: 'Письмо исполнителю. Проверь: пока ты не нажмёшь «Отправить», ничего не уйдёт.', to: 'Кому', replyTo: 'Ответы придут на', subject: 'Тема',
    send: 'Отправить', edit: 'Изменить', cancel: 'Отмена', limit: 'Достигнут лимит: не больше 20 писем в сутки. Попробуй позже.',
    cancelled: 'Черновик отменён. Ничего не отправлено.', stale: 'Черновик изменился, уже отправлен, отменён или истёк. Открой актуальный.',
    editHelp: 'Чтобы изменить текст, отправь:\n/event_email_edit <ID> <новый текст письма>\nПолучателя изменить нельзя: создай новый черновик через /event_email.',
    editBad: 'Текст пустой, слишком длинный (максимум 4000 символов) или содержит запрещённые символы.',
    sent: 'Письмо отправлено через твой Gmail.', failed: 'Gmail отклонил письмо. Ничего не отправлено. Проверь адрес и попробуй снова.',
    unknown: 'Gmail не подтвердил доставку. Письмо могло уйти, а могло и нет: проверь папку «Отправленные» в Gmail, прежде чем отправлять снова.',
    reconnect: 'Доступ Google для отправки истёк или отозван. Отправь /google_gmail, чтобы выдать его снова. Ничего не отправлено.',
    sentList: 'Жду ответ: перешли ответ исполнителя сюда или вставь его текст, затем отправь /event_email_reply ответом на это сообщение.',
    replyUsage: 'Ответь на пересланное сообщение исполнителя командой /event_email_reply или отправь /event_email_reply и вставленный текст со следующей строки.',
    replyShort: 'Ответ исполнителя пустой или слишком короткий.', noRequests: 'Нет отправленных писем, к которым можно привязать ответ. Сначала отправь запрос.',
    pick: 'К какому запросу относится этот ответ?', picked: 'Ответ привязан.',
    replyFor: 'Ответ исполнителя', injection: 'Внимание: в тексте есть фразы, похожие на инструкции. Они игнорируются: письмо не может менять получателя, что-либо отправлять или переводить деньги.',
    found: 'Найденные условия (сверь с оригиналом)', notFound: 'Условия не найдены', amount: 'Цена', deposit: 'Предоплата', coverage: 'Время работы', minutes: 'мин',
    taxes: 'Налоги', travel: 'Выезд', included: 'включено', excluded: 'не включено', unknown2: 'неизвестно', expiry: 'Предложение действует до', deliverables: 'Что входит',
    cancellation: 'Отмена', original: 'Исходный текст (показан как данные, не выполняется)', save: 'Сохранить предложение',
    manual: 'Цена или объём неясны для автоматической записи. Введи условия сам через /event_quote (ответом на пересланное сообщение).',
    saved: 'Предложение сохранено', quotes: 'Сравнить предложения', extractorOff: 'Ответ привязан, но автоматическое чтение условий недоступно. Введи условия через /event_quote.',
    inboundGone: 'Этот ответ уже недоступен. Перешли его ещё раз.', checkNone: 'Новых ответов исполнителя в этой переписке пока нет.',
    checkUsage: 'Формат: /event_email_check <ID письма>.', readOff: 'Чтение ответов из Gmail выключено. Перешли ответ исполнителя сюда.',
    subjectPrefix: 'Запрос предложения', status: { sent: 'отправлено', unknown: 'доставка не подтверждена', draft: 'черновик', failed: 'не отправлено', sending: 'отправляется', cancelled: 'отменено' },
    list: 'Твои письма исполнителям',
  },
};
type Copy = typeof copy.en;

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const dataPattern = /^em:([secqp]):([A-Za-z0-9_-]{22}):([0-9a-z]{1,6}):([0-9a-z]{1,9}):([A-Za-z0-9_-]{16})$/u;
const lifetimes = { s: 24 * 3600, e: 24 * 3600, c: 24 * 3600, q: 3600, p: 3600 } as const;
type Action = keyof typeof lifetimes;
const draftDays = 7;

function compact(id: string): string { return Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url'); }
function expand(value: string): string | null {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 16 || bytes.toString('base64url') !== value) return null;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sign(key: Buffer, who: { accountId: string; senderId: string }, action: Action, id: string, aux: number, expiresAt: number): Buffer {
  const signing = Buffer.from(hkdfSync('sha256', key, '', 'brAIn supplier email approval v1', 32));
  return createHmac('sha256', signing).update(JSON.stringify([who.accountId, who.senderId, action, id.toLowerCase(), aux, expiresAt]))
    .digest().subarray(0, 12);
}

/** Signed callback data bound to the sender, the action, the record and its version. A tap by anyone else cannot verify. */
export function emailApproval(key: Buffer, who: { accountId: string; senderId: string }, action: Action, id: string, aux: number, now: Date): string {
  const expiresAt = Math.floor(now.getTime() / 1000) + lifetimes[action];
  return `em:${action}:${compact(id)}:${aux.toString(36)}:${expiresAt.toString(36)}:${sign(key, who, action, id, aux, expiresAt).toString('base64url')}`;
}

function parseApproval(key: Buffer, who: { accountId: string; senderId: string }, data: string, now: Date):
  { action: Action; id: string; aux: number } | null {
  const match = dataPattern.exec(data);
  if (!match || data.length > 64) return null;
  const [, action, encodedId, encodedAux, encodedExpiry, mac] = match as unknown as [string, Action, string, string, string, string];
  const id = expand(encodedId);
  const aux = Number.parseInt(encodedAux, 36);
  const expiresAt = Number.parseInt(encodedExpiry, 36);
  if (!id || !Number.isSafeInteger(aux) || aux < 0 || !Number.isSafeInteger(expiresAt)
    || expiresAt <= now.getTime() / 1000 || expiresAt > now.getTime() / 1000 + lifetimes[action]) return null;
  const given = Buffer.from(mac, 'base64url');
  const expected = sign(key, who, action, id, aux, expiresAt);
  return given.length === expected.length && timingSafeEqual(given, expected) ? { action, id, aux } : null;
}

const money = (kzt: number, language: BotLanguage) => `${kzt.toLocaleString(language === 'en' ? 'en' : 'ru')} ₸`;

function preview(request: EmailRequest, words: Copy, key: Buffer, who: { accountId: string; senderId: string }, now: Date): AgentReply {
  return { text: [words.previewTitle, '', `${words.to}: ${request.to}`, ...(request.replyTo ? [`${words.replyTo}: ${request.replyTo}`] : []),
    `${words.subject}: ${request.subject}`, '', request.body].join('\n'),
  buttons: [{ text: words.send, data: emailApproval(key, who, 's', request.id, request.version, now) },
    { text: words.edit, data: emailApproval(key, who, 'e', request.id, request.version, now) },
    { text: words.cancel, data: emailApproval(key, who, 'c', request.id, request.version, now) }] };
}

const routes = /^\/(event-email(?:-edit|-reply|-check|s)?)(?:@\w+)?(?=\s|$)/iu;

function termsLines(terms: ExtractedTerms, words: Copy, language: BotLanguage): { found: string[]; missing: string[] } {
  const label = (value: 'included' | 'excluded' | 'unknown') => value === 'unknown' ? words.unknown2 : words[value];
  const found: string[] = [];
  const missing: string[] = [];
  (terms.amountKzt === null ? missing : found).push(terms.amountKzt === null ? words.amount : `${words.amount} · ${money(terms.amountKzt, language)}`);
  (terms.depositKzt === null ? missing : found).push(terms.depositKzt === null ? words.deposit : `${words.deposit} · ${money(terms.depositKzt, language)}`);
  (terms.coverageMinutes === null ? missing : found).push(terms.coverageMinutes === null ? words.coverage : `${words.coverage} · ${terms.coverageMinutes} ${words.minutes}`);
  found.push(`${words.taxes} · ${label(terms.taxes)}`, `${words.travel} · ${label(terms.travel)}`);
  (terms.expiresOn === null ? missing : found).push(terms.expiresOn === null ? words.expiry : `${words.expiry} · ${terms.expiresOn}`);
  (terms.deliverables === null ? missing : found).push(terms.deliverables === null ? words.deliverables : `${words.deliverables} · ${terms.deliverables}`);
  (terms.cancellation === null ? missing : found).push(terms.cancellation === null ? words.cancellation : `${words.cancellation} · ${terms.cancellation}`);
  return { found, missing };
}

/** Turns extracted terms into a quote only when the price and the scope are clear. The owner still confirms with a tap. */
export function quoteFromTerms(brief: EventSourcingBrief, leadId: string, terms: ExtractedTerms, evidence: string): EventQuoteInput | null {
  if (terms.amountKzt === null) return null;
  const briefMinutes = Math.round((Date.parse(brief.end) - Date.parse(brief.start)) / 60_000);
  const sameScope = terms.scope === 'matches';
  const coverageMinutes = terms.coverageMinutes ?? (sameScope ? briefMinutes : null);
  const deliverables = terms.deliverables ?? (sameScope ? brief.deliverables.slice(0, 240) : null);
  if (coverageMinutes === null || deliverables === null) return null;
  let expiresAt: string | null = null;
  if (terms.expiresOn) {
    const instant = unambiguousLocalMinute(localClock(brief.timezone), `${terms.expiresOn}T23:59`);
    expiresAt = instant === null ? null : new Date(instant).toISOString();
  }
  const parsed = eventQuoteInputSchema.safeParse({ leadId, amountMinor: terms.amountKzt * 100,
    depositMinor: terms.depositKzt === null ? null : terms.depositKzt * 100, coverageMinutes, expiresAt, scope: terms.scope,
    taxes: terms.taxes, travel: terms.travel, deliverables, cancellation: terms.cancellation,
    evidence: evidence.slice(0, maxForwardedQuoteText), evidenceKind: 'owner-pasted' });
  return parsed.success ? parsed.data : null;
}

export async function supplierEmailCommand(event: ChannelEvent, options: SupplierEmailOptions): Promise<AgentReply | null> {
  if (!options.gmail.sendEnabled) return null;
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  const who = { accountId: event.accountId, senderId: event.senderId };
  const now = options.now ?? new Date();
  const approval = event.input.kind === 'decision' && event.input.data.startsWith('em:')
    ? parseApproval(options.approvalKey, who, event.input.data, now) : null;
  const rawText = event.input.kind === 'text' ? event.input.text : '';
  const route = routes.exec(rawText.trim());
  const tapped = event.input.kind === 'decision' && event.input.data.startsWith('em:');
  if (!route && !tapped) return null;
  if (!await options.isActive()) return { text: agentMessages().inactive };
  const settings = await options.settings();
  const language: BotLanguage = settings.language ?? event.languageHint ?? 'en';
  const words = language === 'en' ? copy.en : copy.ru;
  await options.checkLease();

  if (tapped) {
    if (!approval) return { text: words.stale };
    return handleTap(approval, event, options, words, language, settings.timezone, who, now);
  }
  const command = route![1]!.toLowerCase();
  const rest = rawText.trim().slice(route![0].length);
  if (command === 'event-emails') return listRequests(options, who, words);
  if (command === 'event-email-edit') return editDraft(rest, options, words, who, now);
  if (command === 'event-email-reply') return captureReply(rest, event.forwardedQuoteText, options, words, language, who, now, event.eventId);
  if (command === 'event-email-check') return checkThread(rest.trim(), options, words, language, who, now, event.eventId);
  return createDraft(rest.trim(), event, options, words, language, who, now);
}

async function listRequests(options: SupplierEmailOptions, who: { accountId: string; senderId: string }, words: Copy): Promise<AgentReply> {
  const requests = await options.store.list(who);
  if (!requests.length) return { text: words.noRequests };
  return { text: [words.list, ...requests.slice(0, 10).map((request) =>
    `${request.leadName} · ${words.status[request.state]}\n/event_email_reply ${request.id}`)].join('\n\n') };
}

async function createDraft(args: string, event: ChannelEvent, options: SupplierEmailOptions, words: Copy, language: BotLanguage,
  who: { accountId: string; senderId: string }, now: Date): Promise<AgentReply> {
  const [briefId, leadId, address, extra] = args.split(/\s+/u);
  // The recipient is only ever what the owner typed in this very message.
  if (!briefId || !uuidPattern.test(briefId) || !leadId || !address || extra !== undefined || event.forwardedQuoteText !== undefined) return { text: words.usage };
  const recipient = normalizeEmailAddress(address);
  if (!recipient) return { text: words.badAddress };
  const brief = await options.briefs.get(who, briefId);
  const lead = brief?.leads.find(({ id }) => id === leadId);
  if (!brief || !lead) return { text: words.missing };
  if (Date.parse(brief.replyBy) <= now.getTime() || Date.parse(brief.start) <= now.getTime()) return { text: words.deadlinePassed };
  const google = await options.google();
  if (!google) return { text: words.unavailable };
  if (!await google.hasScope?.(GOOGLE_GMAIL_SEND_SCOPE)) return { text: words.needGmail };
  const own = await google.readAccountEmail?.().catch(() => null) ?? null;
  if (own === recipient) return { text: words.ownAddress };
  await options.checkLease();
  const body = eventQuoteRequestText(brief, language === 'en' ? 'en' : 'ru');
  const request = await options.store.createDraft(who, { briefId: brief.id, leadId: lead.id, leadName: lead.name, to: recipient,
    subject: `${words.subjectPrefix}: ${brief.title}`.slice(0, 200), body, ...(own ? { replyTo: own } : {}), messageId: newMessageId(),
    expiresAt: new Date(Math.min(Date.parse(brief.start), now.getTime() + draftDays * 86_400_000)) });
  return request ? preview(request, words, options.approvalKey, who, now) : { text: words.stale };
}

async function editDraft(rest: string, options: SupplierEmailOptions, words: Copy, who: { accountId: string; senderId: string }, now: Date): Promise<AgentReply> {
  const match = /^\s+([0-9a-f-]{36})(?:\s+([\s\S]*))?$/iu.exec(rest);
  if (!match || !uuidPattern.test(match[1]!)) return { text: words.editHelp };
  const body = sanitizeBody(match[2] ?? '');
  const request = await options.store.get(who, match[1]!.toLowerCase());
  if (!request || request.state !== 'draft') return { text: words.stale };
  if (!body) return { text: words.editBad };
  try {
    buildMimeMessage({ to: request.to, subject: request.subject, body, messageId: request.messageId });
  } catch {
    return { text: words.editBad };
  }
  await options.checkLease();
  const edited = await options.store.edit(who, request.id, request.version, body);
  return edited ? preview(edited, words, options.approvalKey, who, now) : { text: words.stale };
}

function sanitizeBody(text: string): string | null {
  const body = text.replace(/\r\n?/gu, '\n').trim();
  return body && body.length <= maxBodyLength && !/[\p{Cc}\p{Cf}]/u.test(body.replace(/[\n\t]/gu, '')) ? body : null;
}

async function handleTap(approval: { action: Action; id: string; aux: number }, event: ChannelEvent, options: SupplierEmailOptions, words: Copy,
  language: BotLanguage, timezone: string, who: { accountId: string; senderId: string }, now: Date): Promise<AgentReply> {
  void timezone;
  const { action, id, aux } = approval;
  if (action === 'q' || action === 'p') return saveOrPick(approval, options, words, language, who, now, event.eventId, event.receivedAt);
  const request = await options.store.get(who, id);
  if (!request || request.version !== aux) return { text: words.stale };
  if (action === 'c') return { text: await options.store.cancel(who, id) ? words.cancelled : words.stale };
  if (action === 'e') return request.state === 'draft' ? { text: `${words.editHelp.replace('<ID>', request.id)}` } : { text: words.stale };

  // Send. Scope first: a missing scope must not use up the draft or the daily allowance.
  if (request.state !== 'draft') return { text: words.stale };
  const google = await options.google();
  if (!google?.sendGmail) return { text: words.unavailable };
  if (!await google.hasScope?.(GOOGLE_GMAIL_SEND_SCOPE)) return { text: words.reconnect };
  await options.checkLease();
  const claim = await options.store.claim(who, id, aux, options.gmail.sendsPerDay);
  if (claim.kind === 'limit') return { text: words.limit };
  if (claim.kind === 'stale') return { text: words.stale };
  const claimed = claim.request;
  if (!await options.isActive()) {
    await options.store.finish(who, id, { state: 'failed' });
    return { text: agentMessages().inactive };
  }
  let raw: string;
  try {
    raw = toBase64Url(buildMimeMessage({ to: claimed.to, ...(claimed.replyTo ? { replyTo: claimed.replyTo } : {}), subject: claimed.subject,
      body: claimed.body, messageId: claimed.messageId, date: now }));
  } catch {
    await options.store.finish(who, id, { state: 'failed' });
    return { text: words.failed };
  }
  try {
    const receipt = await google.sendGmail(raw, claimed.threadId);
    await options.store.finish(who, id, { state: 'sent', gmailId: receipt.id, threadId: receipt.threadId });
    return { text: `${words.sent}\n${words.sentList}` };
  } catch (error) {
    if (!(error instanceof GoogleApiError)) {
      await options.store.finish(who, id, { state: 'unknown' });
      return { text: words.unknown };
    }
    if (error.reason === 'scope' || error.reason === 'unlinked' || error.status === 401) {
      await options.store.finish(who, id, { state: 'failed' });
      return { text: words.reconnect };
    }
    if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
      await options.store.finish(who, id, { state: 'failed' });
      return { text: words.failed };
    }
    // Timeout, 429, 5xx or a lost response: Gmail may have accepted it. Never send again automatically.
    await options.store.finish(who, id, { state: 'unknown' });
    return { text: words.unknown };
  }
}

async function captureReply(rest: string, forwarded: string | undefined, options: SupplierEmailOptions, words: Copy, language: BotLanguage,
  who: { accountId: string; senderId: string }, now: Date, eventId: string): Promise<AgentReply> {
  const idMatch = /^\s+([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=\s|$)/iu.exec(rest);
  const pasted = (idMatch ? rest.slice(idMatch[0].length) : rest).trim();
  const requested = idMatch?.[1]?.toLowerCase();
  const text = sanitizeReplyText(forwarded ?? pasted, maxReplyText);
  if (!text) return { text: requested || !forwarded ? words.replyUsage : words.replyShort };
  if (text.length < 5) return { text: words.replyShort };
  return reviewReply({ text, source: 'telegram', ...(requested ? { requestId: requested } : {}) }, options, words, language, who, now, eventId);
}

async function reviewReply(input: { text: string; source: 'telegram' | 'gmail'; requestId?: string; from?: string; subject?: string; messageId?: string },
  options: SupplierEmailOptions, words: Copy, language: BotLanguage, who: { accountId: string; senderId: string }, now: Date, eventId: string):
  Promise<AgentReply> {
  const requests = await options.store.list(who);
  let request: EmailRequest | undefined;
  if (input.requestId) {
    request = requests.find(({ id, state }) => id === input.requestId && (state === 'sent' || state === 'unknown'));
    if (!request) return { text: words.missing };
  } else {
    const match = matchReply(input.text, requests);
    if (match.kind === 'none') return { text: words.noRequests };
    if (match.kind === 'ambiguous') {
      const inboundId = await options.store.saveInbound(who, { text: input.text, source: input.source,
        candidates: match.candidates.map(({ id }) => id) });
      return { text: words.pick, buttons: match.candidates.map((candidate, index) => ({
        text: `${candidate.leadName} · ${candidate.subject}`.slice(0, 60),
        data: emailApproval(options.approvalKey, who, 'p', inboundId, index, now) })) };
    }
    request = match.request;
  }
  return attachReply(request, input, options, words, language, who, now, eventId);
}

async function attachReply(request: EmailRequest, input: { text: string; source: 'telegram' | 'gmail'; from?: string; subject?: string; messageId?: string },
  options: SupplierEmailOptions, words: Copy, language: BotLanguage, who: { accountId: string; senderId: string }, now: Date, eventId: string,
  existingInbound?: string): Promise<AgentReply> {
  void eventId;
  const brief = await options.briefs.get(who, request.briefId);
  if (!brief) return { text: words.missing };
  const injection = looksLikeInjection(input.text);
  let terms: ExtractedTerms | null = null;
  if (options.extract) {
    try {
      await options.checkLease();
      terms = parseExtractedTerms(await options.extract({ text: input.text,
        brief: { city: brief.city, deliverables: brief.deliverables, budgetKzt: brief.budgetKzt } }));
    } catch {
      terms = null;
    }
  }
  const reply = await reviewTerms(request, brief, terms, injection, input, options, words, language, who, now, existingInbound);
  if (!options.negotiation || reply.text === words.inboundGone) return reply;
  return await options.negotiation({ request, brief, terms, text: input.text, injection, reply }) ?? reply;
}

async function reviewTerms(request: EmailRequest, brief: EventSourcingBrief, terms: ExtractedTerms | null, injection: boolean,
  input: { text: string; source: 'telegram' | 'gmail' }, options: SupplierEmailOptions, words: Copy, language: BotLanguage,
  who: { accountId: string; senderId: string }, now: Date, existingInbound?: string): Promise<AgentReply> {
  const lines = [`${words.replyFor} «${request.leadName}»`];
  if (injection) lines.push('', words.injection);
  const original = ['', words.original, defang(input.text)];
  if (!terms) return { text: [...lines, '', words.extractorOff, ...original].join('\n') };
  const { found, missing } = termsLines(terms, words, language);
  lines.push('', words.found, ...found, ...(missing.length ? ['', `${words.notFound}: ${missing.join(', ')}`] : []));
  const quote = quoteFromTerms(brief, request.leadId, terms, input.text);
  if (!quote) return { text: [...lines, '', words.manual, ...original].join('\n') };
  const inboundId = existingInbound ?? await options.store.saveInbound(who, { text: input.text, source: input.source });
  if (!await options.store.bindInbound(who, inboundId, request.id, terms)) return { text: words.inboundGone };
  return { text: [...lines, ...original].join('\n'),
    buttons: [{ text: words.save, data: emailApproval(options.approvalKey, who, 'q', inboundId, brief.version, now) }] };
}

async function saveOrPick(approval: { action: Action; id: string; aux: number }, options: SupplierEmailOptions, words: Copy, language: BotLanguage,
  who: { accountId: string; senderId: string }, now: Date, eventId: string, receivedAt: string): Promise<AgentReply> {
  const inbound = await options.store.getInbound(who, approval.id);
  if (!inbound) return { text: words.inboundGone };
  if (approval.action === 'p') {
    const requestId = inbound.candidates?.[approval.aux];
    const request = requestId ? await options.store.get(who, requestId) : null;
    if (!request || (request.state !== 'sent' && request.state !== 'unknown')) return { text: words.stale };
    return attachReply(request, inbound, options, words, language, who, now, eventId, inbound.id);
  }
  const request = inbound.requestId ? await options.store.get(who, inbound.requestId) : null;
  const brief = request ? await options.briefs.get(who, request.briefId) : null;
  const terms = parseExtractedTerms(inbound.terms);
  if (!request || !brief || !terms || brief.version !== approval.aux) return { text: words.stale };
  const quote = quoteFromTerms(brief, request.leadId, terms, inbound.text);
  if (!quote) return { text: words.manual };
  await options.checkLease();
  if (!await options.isActive()) return { text: agentMessages().inactive };
  const saved = await options.briefs.recordQuote(who, brief.id, brief.version, `email-reply:${inbound.id}`, quote, receivedAt);
  if (!saved) return { text: words.stale };
  await options.store.countReply(who, request.id);
  await options.store.deleteInbound(who, inbound.id);
  return { text: `${words.saved}\n${tap('event_quotes', brief.id)}` };
}

/** GMAIL_READ_REPLIES_ENABLED only: reads one thread on request (never in the background) and runs it through the same review. */
async function checkThread(args: string, options: SupplierEmailOptions, words: Copy, language: BotLanguage,
  who: { accountId: string; senderId: string }, now: Date, eventId: string): Promise<AgentReply> {
  if (!options.gmail.readRepliesEnabled) return { text: words.readOff };
  if (!uuidPattern.test(args)) return { text: words.checkUsage };
  const request = await options.store.get(who, args.toLowerCase());
  if (!request || !request.threadId || (request.state !== 'sent' && request.state !== 'unknown')) return { text: words.missing };
  const google = await options.google();
  if (!google?.readGmailThread) return { text: words.unavailable };
  if (!await google.hasScope?.(GOOGLE_GMAIL_READONLY_SCOPE)) return { text: words.needRead };
  await options.checkLease();
  let messages;
  try {
    messages = await google.readGmailThread(request.threadId);
  } catch (error) {
    if (error instanceof GoogleApiError && (error.reason === 'scope' || error.reason === 'unlinked')) return { text: words.needRead };
    return { text: words.unavailable };
  }
  // Only a message from the address we wrote to counts as the supplier's answer; anything else in the thread is ignored.
  const latest = messages.filter((message) => headerAddresses(`From: ${message.from}`).includes(request.to.toLowerCase())).at(-1);
  if (!latest) return { text: words.checkNone };
  const text = sanitizeReplyText(`From: ${latest.from}\nSubject: ${latest.subject}\n\n${latest.text}`, maxReplyText);
  return reviewReply({ text, source: 'gmail', requestId: request.id }, options, words, language, who, now, eventId);
}

