import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import type { GmailSettings } from './config.js';
import { eventQuoteRequestText } from './event-quote.js';
import { assessEventQuote, quoteScopeKey } from './event-quote-terms.js';
import type { EventSourcingBrief, EventSourcingStore } from './event-sourcing-store.js';
import { generatedResponse, GeminiPlannerError } from './gemini.js';
import { buildMimeMessage, newMessageId, normalizeEmailAddress, toBase64Url } from './gmail-mime.js';
import { GoogleApiError, type GoogleWorkspace } from './google-api.js';
import { GOOGLE_GMAIL_READONLY_SCOPE, GOOGLE_GMAIL_SEND_SCOPE } from './google-oauth.js';
import { acceptDraft, amountInText, counterText, decideOnReply, defaultLimits, detectSupplierLanguage, dueAction, effectiveCeiling,
  followUpText, inclusiveNote, inQuietHours, isStopNegotiationsText, localDeadline, maxFollowUps, maxRepliesPerSupplier, maxRounds,
  newSupplier, parseMandateText, proposalMinutes, supplierMoney, type AskReason, type DueAction, type MandateParseError,
  type MandatePayload, type NegotiationSupplier, type SupplierLanguage } from './negotiation-rules.js';
import { openMandateStates, type AuditEntry, type Mandate, type MandateState, type NegotiationIdentity,
  type NegotiationStoreApi } from './negotiation-store.js';
import { localClock, localMinute } from './reminders.js';
import { quoteFromTerms, type SupplierReplyReview } from './supplier-email.js';
import { headerAddresses } from './supplier-email-reply.js';
import type { EmailRequest, SupplierEmailStoreApi } from './supplier-email-store.js';
import type { BotLanguage } from './telegram-profiles.js';

/**
 * Bounded autonomous negotiation with event suppliers (NEGOTIATION_AUTOSEND_ENABLED, off by default).
 *
 * The owner confirms a mandate with a tap: suppliers with addresses the owner typed, a price ceiling and total budget,
 * an optional floor and counter step, a deadline and must-have conditions. Within it the scheduler sends the request,
 * at most two follow-ups and at most two counter-offers per supplier, never at night and under an hourly limit, and
 * reports every email in a digest. Supplier replies arrive only through the owner's forwarded-reply path (or the
 * optional on-request Gmail reader) and are data: the decision to counter, stop or ask is made here by deterministic
 * code from validated numbers that also appear in the supplier's own text. A model may only word a counter-offer, and
 * its wording is accepted only if it passes acceptDraft. brAIn never accepts, books, pays or shares the owner's contacts.
 */

type GmailGoogle = Pick<GoogleWorkspace, 'hasScope' | 'sendGmail' | 'readAccountEmail' | 'readGmailThread'>;
type Who = NegotiationIdentity;
type Change = { state?: MandateState; payload?: MandatePayload; confirm?: boolean };

export type NegotiationOptions = {
  /** NEGOTIATION_AUTOSEND_ENABLED. When false nothing here sends or decides; the manual flow is unchanged. */
  enabled: boolean;
  gmail: GmailSettings;
  store: NegotiationStoreApi;
  emails: SupplierEmailStoreApi;
  briefs: Pick<EventSourcingStore, 'get'>;
  google: () => Promise<GmailGoogle | undefined>;
  approvalKey: Buffer;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ timezone: string; language?: BotLanguage }>;
  now?: Date;
};

export type NegotiationDrafter = (input: { language: SupplierLanguage; amountText: string; final: boolean; inclusive: string;
  service: string }) => Promise<unknown>;

export type NegotiationRunOptions = {
  identity: Who;
  enabled: boolean;
  gmail: GmailSettings;
  store: NegotiationStoreApi;
  emails: SupplierEmailStoreApi;
  briefs: Pick<EventSourcingStore, 'get'>;
  google: () => Promise<GmailGoogle | undefined>;
  /** Subscription still active (checked again right before every send). */
  canAct: () => Promise<boolean>;
  /** One compact Telegram message to the owner per pass. */
  notify: (reply: AgentReply) => Promise<void>;
  language?: BotLanguage;
  timezone?: string;
  drafter?: NegotiationDrafter;
  limits?: { perHour?: number; perPass?: number };
  now?: () => Date;
};

// ---------------------------------------------------------------------------------------------------------------------
// Owner-facing wording

const roleNames = {
  en: { photographer: 'photographer', videographer: 'videographer', av: 'sound and light', venue: 'venue', catering: 'catering', staff: 'staff' },
  ru: { photographer: 'фотограф', videographer: 'видеограф', av: 'звук и свет', venue: 'площадка', catering: 'кейтеринг', staff: 'персонал' },
} as const;

const ruPlural = (count: number, one: string, many: string) => count % 10 === 1 && count % 100 !== 11 ? one : many;

const copy = {
  en: {
    off: 'Automatic negotiation is turned off. Supplier emails are sent by you: /event_email.',
    gmailOff: 'Sending email from Gmail is turned off, so automatic negotiation is unavailable.',
    usage: ['Automatic negotiation: brAIn writes to the suppliers you choose from your Gmail and bargains within your ceiling. Booking, paying and agreeing to terms stay your taps.',
      '', 'Format (one condition per line):', '/event_auto <brief ID>',
      '<lead ID> <email>   ← you type the address; without it the address of your /event_email draft is used',
      'ceiling: 150000', 'budget: 150000   (optional, the brief budget by default)', 'floor: 90000   (never offer less)',
      'counter: 10   (% below the supplier price in round 1)', 'deadline: 2026-12-10 18:00', 'follow-up: 24   (hours without an answer)',
      'taxes: included', 'travel: included', 'deposit: 30%', 'must: 100 edited photos', 'language: ru | kk | en',
      '', 'Stop any time: “stop negotiations” · Log: /event_auto_log <brief ID>'].join('\n'),
    errors: {
      usage: 'Start with /event_auto <brief ID>', supplier: 'Add at least one lead of the brief as “<lead ID> <email>”',
      address: 'That is not a single valid email address', duplicate: 'A supplier or address is listed twice',
      amount: 'Amounts are whole tenge, for example 150000', percent: 'Wrong percentage (counter 1–50, deposit 0–100)',
      deadline: 'The deadline is YYYY-MM-DD HH:MM', hours: 'Follow-ups are 2–96 hours apart', language: 'Email language: ru, kk or en',
      notes: 'Must-haves: up to 200 characters, no phone numbers, addresses or links — brAIn never shares your contacts',
      channel: 'brAIn writes on its own only from your Gmail. Telegram suppliers keep the per-message approval of /event_supplier; WhatsApp suppliers are not supported',
      line: 'Unrecognised line', too_many: 'At most 5 suppliers per negotiation',
    } satisfies Record<MandateParseError, string>,
    missing: 'The event brief is unavailable.', started: 'The event has already started.',
    unknownLead: (id: string) => `The brief has no lead “${id}”.`,
    noAddress: (name: string) => `There is no address for “${name}”. Add it: “<lead ID> <email>”.`,
    ownAddress: 'That is your own address. Enter the supplier address.',
    needCeiling: 'Set the price ceiling: “ceiling: 150000”.',
    overBrief: (budget: string) => `The ceiling and the budget cannot exceed the brief budget (${budget}). Edit the brief or lower the ceiling.`,
    floorHigh: 'The floor cannot be above the ceiling.',
    badDeadline: 'The deadline must be in the future and before the event starts.',
    busy: 'This brief already has automatic negotiation. Stop it (“stop negotiations”) to set new terms.',
    limit: 'Too many open negotiations. Stop the ones you do not need.',
    needGmail: 'brAIn needs permission to send email from your Gmail. Send /google_gmail.',
    unavailable: 'Google is not connected or not reachable right now. Try /google.',
    summaryTitle: (title: string) => `Automatic negotiation for “${title}”. Review it: nothing is sent until you tap the button.`,
    suppliers: 'Suppliers (emails go from your Gmail):',
    ceiling: (role: string, amount: string) => `Price ceiling (${role}): ${amount}`,
    total: (amount: string) => `Total budget: ${amount}`,
    floor: (amount: string) => `Lowest counter-offer: ${amount}`,
    counterRule: (percent: number | null) => percent === null ? 'Counter-offer: the ceiling'
      : `Counter-offer: ${percent}% below the supplier price, never above the ceiling; the ceiling in the last round`,
    must: 'Must have', taxes: 'taxes included', travel: 'travel included', deposit: (percent: number) => `deposit at most ${percent}%`,
    deadline: (time: string) => `Deadline: ${time} — then everything stops by itself.`,
    may: (hours: number) => `brAIn may: send the request, up to ${maxFollowUps} reminders (after ${hours} h without an answer) and up to ${maxRounds} counter-offers, never above the ceiling. No emails at night (21:00–09:00), at most ${defaultLimits.perHour} per hour.`,
    mayNot: 'brAIn may NOT: confirm a booking, agree to terms, pay or send a deposit, share your phone or address, or go above the ceiling. Booking stays your tap.',
    stopHint: 'Stop any time: “stop negotiations”.',
    firstEmail: (subject: string) => `First email (subject “${subject}”):`,
    confirm: 'Start automatic negotiation', cancel: 'Cancel',
    confirmed: (count: number) => `Automatic negotiation is on. I will write to ${count} supplier${count === 1 ? '' : 's'} in the next minutes (at night — in the morning). Forward their answers here with /event_email_reply.\nStop: “stop negotiations”.`,
    cancelled: 'Cancelled. Nothing was sent.', stale: 'This button is no longer valid. Send /event_auto again.',
    proposalExpired: 'The proposal is older than an hour. Send /event_auto again.',
    briefChanged: 'The brief changed after the mandate was prepared. Send /event_auto again.',
    stopped: (count: number) => `Stopped automatic negotiation (${count}). Nothing more will be sent on its own.`,
    noneToStop: 'There is no automatic negotiation to stop.', resumed: 'Continuing with the other suppliers within the mandate.',
    resumeButton: 'Continue negotiating', stopButton: 'Stop',
    reasons: {
      no_terms: 'the terms could not be read', no_price: 'there is no clear price in tenge', price_unverified: 'the price does not match the numbers in the text',
      scope: 'the service, date or city differs or is not confirmed', coverage: 'fewer hours than the brief', expired: 'the offer has expired',
      taxes: 'taxes are not included', travel: 'travel is not included', deposit: 'the deposit is above your limit',
      deposit_unverified: 'the deposit does not match the text', no_counter: 'no counter-offer fits between your floor and ceiling',
      over_after_rounds: 'still above the ceiling after the counter-offers', injection: 'the email contains instructions or payment requests',
      replies: 'too many replies in one conversation', send_failed: 'Gmail rejected the email', send_unknown: 'Gmail did not confirm the delivery',
      reply_in_gmail: 'there is an answer in Gmail', counter_invalid: 'the planned counter-offer no longer fits the mandate',
    } satisfies Record<AskReason, string>,
    fits: (name: string, amount: string, ceiling: string) => `✅ “${name}”: ${amount} fits the mandate (ceiling ${ceiling}). I paused automatic negotiation and confirm nothing. Save the offer with the button below and choose the supplier in /event_status — booking is only your tap. Or continue with the others.`,
    clarify: (items: string) => `Check before deciding: ${items}.`,
    unknownNames: { taxes: 'taxes', travel: 'travel', deposit: 'deposit', expiry: 'offer validity', cancellation: 'cancellation' },
    counter: (name: string, quote: string, ceiling: string, amount: string, round: number) => `“${name}” asks ${quote}, above the ceiling (${ceiling}). I will send a polite counter-offer of ${amount} (round ${round} of ${maxRounds}) in the next minutes (at night — in the morning). Cancel: “stop negotiations”.`,
    over: (name: string, quote: string, ceiling: string) => `“${name}” still asks ${quote} after ${maxRounds} rounds — above the ceiling (${ceiling}). I stop bargaining with them: you decide whether to offer more or decline.`,
    injection: (name: string) => `⚠️ The reply from “${name}” contains requests or instructions (payment, confirmation, a new address…). I do not act on them and stopped automatic negotiation with this supplier. Read the text and decide yourself.`,
    ask: (name: string, reason: string) => `I cannot read the reply from “${name}” unambiguously: ${reason}. I do not guess — this supplier is yours to decide.`,
    paused: 'Automatic negotiation for this brief is paused: I send nothing on my own.',
    yours: 'This supplier is yours to decide: I do not answer them on my own.',
    briefStopped: 'The brief changed, so automatic negotiation for it stopped. Set a new mandate with /event_auto.',
    comparison: 'Offers under this mandate:', within: 'within the ceiling', above: 'above the ceiling', comparable: 'terms comparable',
    toClarify: 'terms to clarify', depositShort: 'deposit', saved: 'saved offers',
    status: {
      pending: 'not written yet', awaiting: 'waiting for an answer', counter_planned: 'counter-offer queued', fits: 'fits',
      needs_user: 'your decision', no_reply: 'no answer', stopped: 'stopped',
    } satisfies Record<NegotiationSupplier['state'], string>,
    wrote: (count: number, title: string) => `Wrote to ${count} supplier${count === 1 ? '' : 's'} for “${title}”:`,
    update: (title: string) => `Automatic negotiation “${title}”:`,
    sentRequest: 'request', sentFollowUp: (n: number) => `reminder ${n} of ${maxFollowUps}`,
    sentCounter: (amount: string, round: number) => `counter-offer ${amount} (round ${round} of ${maxRounds})`,
    noReply: (name: string) => `${name} did not answer after ${maxFollowUps} reminders. Over to you.`,
    replyInGmail: (name: string, id: string) => `${name} has an answer in Gmail: /event_email_check ${id}`,
    sendProblem: (name: string, reason: string) => `${name}: ${reason}. I will not write to them on my own again.`,
    expired: (title: string) => `The mandate “${title}” reached its deadline: negotiation stopped.`,
    briefChangedDigest: (title: string) => `The brief “${title}” changed or started: negotiation stopped. Set a new mandate with /event_auto.`,
    dailyLimit: 'The daily Gmail limit is reached: I will continue later.',
    noGmail: 'brAIn no longer has permission to send from your Gmail, so automatic negotiation stopped. Grant it with /google_gmail and set the mandate again with /event_auto.',
    footer: (briefId: string) => `Forward answers here with /event_email_reply · log: /event_auto_log ${briefId} · stop: “stop negotiations”`,
    logTitle: (title: string, state: string) => `Automatic negotiation log “${title}” · ${state}`,
    states: { proposed: 'awaiting your confirmation', active: 'active', paused: 'paused', stopped: 'stopped', expired: 'expired', completed: 'completed' } satisfies Record<MandateState, string>,
    you: 'you', bot: 'brAIn', noLog: 'There is no automatic negotiation for this brief yet.',
    logUsage: 'Use /event_auto_log <brief ID>.', list: 'Your automatic negotiations:',
    audit: {
      proposed: 'mandate prepared', confirmed: 'mandate confirmed', cancelled: 'mandate cancelled', resumed: 'negotiation resumed',
      stopped: 'stopped by you', stopped_brief_changed: 'stopped: the brief changed', expired: 'stopped: deadline reached',
      stopped_no_gmail: 'stopped: no Gmail permission',
      request_sent: 'request sent', followup_sent: 'reminder sent', counter_planned: 'counter-offer decided', counter_sent: 'counter-offer sent',
      reply_received: 'answer received', fit_found: 'offer fits: paused for your decision', escalated: 'handed to you',
      injection_ignored: 'instructions in the answer ignored', send_failed: 'email not sent', send_unknown: 'delivery unconfirmed',
      no_reply: 'no answer after reminders', reply_in_gmail: 'answer found in Gmail',
    } as Record<string, string>,
  },
  ru: {
    off: 'Автопереговоры сейчас выключены. Письма подрядчикам отправляешь ты: /event_email.',
    gmailOff: 'Отправка писем из Gmail выключена, поэтому автопереговоры недоступны.',
    usage: ['Автопереговоры: brAIn сам пишет выбранным подрядчикам из твоего Gmail и торгуется в пределах потолка. Бронь, оплата и согласие на условия — только твоей кнопкой.',
      '', 'Формат (каждое условие с новой строки):', '/event_auto <ID брифа>',
      '<ID исполнителя> <email>   ← адрес вводишь сам; без адреса возьму его из твоего письма /event_email',
      'потолок: 150000', 'бюджет: 150000   (необязательно, по умолчанию бюджет брифа)', 'минимум: 90000   (меньше не предложу)',
      'уступка: 10   (% ниже цены подрядчика в первом раунде)', 'срок: 2026-12-10 18:00', 'напомнить через: 24   (часов без ответа)',
      'налоги: включены', 'выезд: включён', 'предоплата: 30%', 'обязательно: 100 обработанных фото', 'язык: ru | kk | en',
      '', 'Остановить в любой момент: «стоп переговоры» · Журнал: /event_auto_log <ID брифа>'].join('\n'),
    errors: {
      usage: 'Начни с /event_auto <ID брифа>', supplier: 'Добавь хотя бы одного исполнителя из брифа строкой «<ID исполнителя> <email>»',
      address: 'Это не один корректный email-адрес', duplicate: 'Исполнитель или адрес указан дважды',
      amount: 'Суммы — целые тенге, например 150000', percent: 'Неверный процент (уступка 1–50, предоплата 0–100)',
      deadline: 'Срок — в формате ГГГГ-ММ-ДД ЧЧ:ММ', hours: 'Напоминание — через 2–96 часов', language: 'Язык письма: ru, kk или en',
      notes: 'Обязательные условия: до 200 символов, без телефонов, адресов и ссылок — brAIn не передаёт твои контакты',
      channel: 'Сам brAIn пишет только из твоего Gmail. Подрядчики в Telegram — через /event_supplier с подтверждением каждого сообщения; подрядчиков в WhatsApp пока нет',
      line: 'Не поняла строку', too_many: 'Не больше 5 подрядчиков в одних переговорах',
    } satisfies Record<MandateParseError, string>,
    missing: 'Бриф недоступен.', started: 'Мероприятие уже началось.',
    unknownLead: (id: string) => `В брифе нет исполнителя «${id}».`,
    noAddress: (name: string) => `Для «${name}» нет адреса. Впиши его строкой «<ID исполнителя> <email>».`,
    ownAddress: 'Это твой собственный адрес. Укажи адрес исполнителя.',
    needCeiling: 'Укажи потолок цены: «потолок: 150000».',
    overBrief: (budget: string) => `Потолок и бюджет не могут быть выше бюджета брифа (${budget}). Измени бриф или уменьши потолок.`,
    floorHigh: 'Минимум не может быть выше потолка.',
    badDeadline: 'Срок должен быть в будущем и раньше начала мероприятия.',
    busy: 'По этому брифу уже идут автопереговоры. Останови их («стоп переговоры»), чтобы задать новые условия.',
    limit: 'Слишком много открытых переговоров. Останови ненужные.',
    needGmail: 'Нужно разрешение отправлять письма из твоего Gmail. Отправь /google_gmail.',
    unavailable: 'Google не подключён или сейчас недоступен. Попробуй /google.',
    summaryTitle: (title: string) => `Автопереговоры по брифу «${title}». Проверь: пока ты не нажмёшь кнопку, ничего не отправится.`,
    suppliers: 'Подрядчики (письма уйдут из твоего Gmail):',
    ceiling: (role: string, amount: string) => `Потолок цены (${role}): ${amount}`,
    total: (amount: string) => `Общий бюджет: ${amount}`,
    floor: (amount: string) => `Минимум в контрпредложении: ${amount}`,
    counterRule: (percent: number | null) => percent === null ? 'Контрпредложение: потолок'
      : `Контрпредложение: на ${percent}% ниже цены подрядчика, но не выше потолка; в последнем раунде — потолок`,
    must: 'Обязательно', taxes: 'налоги включены', travel: 'выезд включён', deposit: (percent: number) => `предоплата не больше ${percent}%`,
    deadline: (time: string) => `Срок: до ${time} — потом всё остановится само.`,
    may: (hours: number) => `brAIn может: отправить запрос, до ${maxFollowUps} напоминаний (через ${hours} ч без ответа) и до ${maxRounds} контрпредложений — не выше потолка. Ночью (21:00–09:00) не пишет, не больше ${defaultLimits.perHour} писем в час.`,
    mayNot: 'brAIn НЕ может: подтверждать бронь, соглашаться на условия, платить или отправлять предоплату, сообщать твой телефон или адрес, выходить за потолок. Бронирование — только твоей кнопкой.',
    stopHint: 'Остановить в любой момент: «стоп переговоры».',
    firstEmail: (subject: string) => `Первое письмо (тема «${subject}»):`,
    confirm: 'Включить автопереговоры', cancel: 'Отмена',
    confirmed: (count: number) => `Автопереговоры включены. Напишу ${count} ${ruPlural(count, 'подрядчику', 'подрядчикам')} в ближайшие минуты (ночью — утром). Ответы пересылай сюда с /event_email_reply.\nСтоп: «стоп переговоры».`,
    cancelled: 'Отменено. Ничего не отправлено.', stale: 'Эта кнопка уже недействительна. Отправь /event_auto ещё раз.',
    proposalExpired: 'Предложение старше часа. Отправь /event_auto ещё раз.',
    briefChanged: 'Бриф изменился после подготовки мандата. Отправь /event_auto ещё раз.',
    stopped: (count: number) => `Остановила автопереговоры (${count}). Сама больше ничего не отправлю.`,
    noneToStop: 'Активных автопереговоров нет.', resumed: 'Продолжаю переговоры с остальными подрядчиками в пределах мандата.',
    resumeButton: 'Продолжить переговоры', stopButton: 'Стоп',
    reasons: {
      no_terms: 'условия не распознаны', no_price: 'нет понятной цены в тенге', price_unverified: 'цена не совпадает с числами в тексте',
      scope: 'услуга, дата или город отличаются или не подтверждены', coverage: 'меньше часов работы, чем в брифе', expired: 'срок предложения уже прошёл',
      taxes: 'налоги не включены', travel: 'выезд не включён', deposit: 'предоплата больше разрешённой',
      deposit_unverified: 'размер предоплаты не совпадает с текстом', no_counter: 'контрпредложение не помещается между минимумом и потолком',
      over_after_rounds: 'после контрпредложений цена всё ещё выше потолка', injection: 'в письме инструкции или просьбы об оплате',
      replies: 'слишком много ответов в одной переписке', send_failed: 'Gmail отклонил письмо', send_unknown: 'Gmail не подтвердил доставку',
      reply_in_gmail: 'в Gmail уже есть ответ', counter_invalid: 'запланированное контрпредложение больше не помещается в мандат',
    } satisfies Record<AskReason, string>,
    fits: (name: string, amount: string, ceiling: string) => `✅ «${name}»: ${amount} — укладывается в мандат (потолок ${ceiling}). Я поставила автопереговоры на паузу и ничего не подтверждаю. Сохрани предложение кнопкой ниже и выбери подрядчика в /event_status — бронь только твоей кнопкой. Или продолжи переговоры с остальными.`,
    clarify: (items: string) => `Уточни перед решением: ${items}.`,
    unknownNames: { taxes: 'налоги', travel: 'выезд', deposit: 'предоплату', expiry: 'срок действия', cancellation: 'условия отмены' },
    counter: (name: string, quote: string, ceiling: string, amount: string, round: number) => `«${name}» просит ${quote} — выше потолка (${ceiling}). Отправлю вежливое контрпредложение: ${amount} (раунд ${round} из ${maxRounds}) в ближайшие минуты (ночью — утром). Отменить: «стоп переговоры».`,
    over: (name: string, quote: string, ceiling: string) => `«${name}» после ${maxRounds} раундов просит ${quote} — выше потолка (${ceiling}). Сама больше не торгуюсь: реши, предложить ли больше или отказаться.`,
    injection: (name: string) => `⚠️ В ответе «${name}» есть просьбы или инструкции (оплата, подтверждение, новый адрес…). Я их не выполняю и остановила автопереговоры с этим подрядчиком. Прочитай текст и реши сам.`,
    ask: (name: string, reason: string) => `Не могу однозначно понять ответ «${name}»: ${reason}. Не гадаю — по этому подрядчику решаешь ты.`,
    paused: 'Автопереговоры по этому брифу на паузе: сама ничего не отправляю.',
    yours: 'По этому подрядчику решаешь ты: сама ему не отвечаю.',
    briefStopped: 'Бриф изменился, поэтому автопереговоры по нему остановлены. Задай новый мандат: /event_auto.',
    comparison: 'Предложения по мандату:', within: 'в пределах потолка', above: 'выше потолка', comparable: 'условия сопоставимы',
    toClarify: 'условия нужно уточнить', depositShort: 'предоплата', saved: 'сохранённые предложения',
    status: {
      pending: 'ещё не писала', awaiting: 'ждём ответ', counter_planned: 'контрпредложение в очереди', fits: 'подходит',
      needs_user: 'решаешь ты', no_reply: 'не ответил', stopped: 'остановлено',
    } satisfies Record<NegotiationSupplier['state'], string>,
    wrote: (count: number, title: string) => `Написала ${count} ${ruPlural(count, 'подрядчику', 'подрядчикам')} по «${title}»:`,
    update: (title: string) => `Автопереговоры «${title}»:`,
    sentRequest: 'запрос', sentFollowUp: (n: number) => `напоминание ${n} из ${maxFollowUps}`,
    sentCounter: (amount: string, round: number) => `контрпредложение ${amount} (раунд ${round} из ${maxRounds})`,
    noReply: (name: string) => `${name} не ответил после ${maxFollowUps} напоминаний. Дальше решаешь ты.`,
    replyInGmail: (name: string, id: string) => `У ${name} уже есть ответ в Gmail: /event_email_check ${id}`,
    sendProblem: (name: string, reason: string) => `${name}: ${reason}. Сама больше ему не пишу.`,
    expired: (title: string) => `Срок мандата «${title}» истёк: переговоры остановлены.`,
    briefChangedDigest: (title: string) => `Бриф «${title}» изменился или мероприятие началось: переговоры остановлены. Новый мандат: /event_auto.`,
    dailyLimit: 'Дневной лимит писем Gmail исчерпан: продолжу позже.',
    noGmail: 'У brAIn больше нет разрешения отправлять письма из твоего Gmail, поэтому автопереговоры остановлены. Выдай его через /google_gmail и задай мандат заново: /event_auto.',
    footer: (briefId: string) => `Ответы пересылай сюда с /event_email_reply · журнал: /event_auto_log ${briefId} · стоп: «стоп переговоры»`,
    logTitle: (title: string, state: string) => `Журнал автопереговоров «${title}» · ${state}`,
    states: { proposed: 'ждёт подтверждения', active: 'идут', paused: 'на паузе', stopped: 'остановлены', expired: 'срок истёк', completed: 'завершены' } satisfies Record<MandateState, string>,
    you: 'ты', bot: 'brAIn', noLog: 'По этому брифу автопереговоров ещё не было.',
    logUsage: 'Формат: /event_auto_log <ID брифа>.', list: 'Твои автопереговоры:',
    audit: {
      proposed: 'мандат подготовлен', confirmed: 'мандат подтверждён', cancelled: 'мандат отменён', resumed: 'переговоры продолжены',
      stopped: 'остановлено тобой', stopped_brief_changed: 'остановлено: бриф изменился', expired: 'остановлено: срок истёк',
      stopped_no_gmail: 'остановлено: нет доступа к Gmail',
      request_sent: 'запрос отправлен', followup_sent: 'напоминание отправлено', counter_planned: 'решено: контрпредложение',
      counter_sent: 'контрпредложение отправлено', reply_received: 'получен ответ', fit_found: 'предложение подходит: пауза, решаешь ты',
      escalated: 'передано тебе', injection_ignored: 'инструкции в ответе проигнорированы', send_failed: 'письмо не отправлено',
      send_unknown: 'доставка не подтверждена', no_reply: 'нет ответа после напоминаний', reply_in_gmail: 'ответ найден в Gmail',
    } as Record<string, string>,
  },
};
type Copy = typeof copy.en;
const wordsFor = (language: BotLanguage | undefined): Copy => language === 'en' ? copy.en : copy.ru;
const money = (kzt: number, language: BotLanguage | undefined) => `${kzt.toLocaleString(language === 'en' ? 'en' : 'ru')} ₸`;
const localTime = (at: number, timezone: string) => localMinute(localClock(timezone), at).replace('T', ' ');
const roleName = (role: string, language: BotLanguage | undefined) =>
  (roleNames[language === 'en' ? 'en' : 'ru'] as Record<string, string>)[role] ?? role;

// ---------------------------------------------------------------------------------------------------------------------
// Signed buttons: bound to the owner, the action, the mandate and its version. Nobody else's tap verifies.

type Action = 'a' | 'c' | 'r' | 'x';
const lifetimes: Record<Action, number> = { a: proposalMinutes * 60, c: proposalMinutes * 60, r: 3 * 86_400, x: 7 * 86_400 };
const dataPattern = /^ng:([acrx]):([A-Za-z0-9_-]{22}):([0-9a-z]{1,6}):([0-9a-z]{1,9}):([A-Za-z0-9_-]{16})$/u;

function compact(id: string): string { return Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url'); }
function expand(value: string): string | null {
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.length !== 16 || bytes.toString('base64url') !== value) return null;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function sign(key: Buffer, who: Who, action: Action, id: string, aux: number, expiresAt: number): Buffer {
  const signing = Buffer.from(hkdfSync('sha256', key, '', 'brAIn supplier negotiation approval v1', 32));
  return createHmac('sha256', signing).update(JSON.stringify([who.accountId, who.senderId, action, id.toLowerCase(), aux, expiresAt]))
    .digest().subarray(0, 12);
}

export function negotiationApproval(key: Buffer, who: Who, action: Action, id: string, aux: number, now: Date): string {
  const expiresAt = Math.floor(now.getTime() / 1000) + lifetimes[action];
  return `ng:${action}:${compact(id)}:${aux.toString(36)}:${expiresAt.toString(36)}:${sign(key, who, action, id, aux, expiresAt).toString('base64url')}`;
}

function parseApproval(key: Buffer, who: Who, data: string, now: Date): { action: Action; id: string; aux: number } | null {
  const match = dataPattern.exec(data);
  if (!match || data.length > 64) return null;
  const [, action, encodedId, encodedAux, encodedExpiry, mac] = match as unknown as [string, Action, string, string, string, string];
  const id = expand(encodedId);
  const aux = Number.parseInt(encodedAux, 36);
  const expiresAt = Number.parseInt(encodedExpiry, 36);
  if (!id || !Number.isSafeInteger(aux) || !Number.isSafeInteger(expiresAt) || expiresAt <= now.getTime() / 1000
    || expiresAt > now.getTime() / 1000 + lifetimes[action]) return null;
  const given = Buffer.from(mac, 'base64url');
  const expected = sign(key, who, action, id, aux, expiresAt);
  return given.length === expected.length && timingSafeEqual(given, expected) ? { action, id, aux } : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Mandate helpers

export function payloadOf(mandate: Mandate): MandatePayload {
  const { id: _id, briefId: _brief, state: _state, version: _version, deadline: _deadline, confirmedAt: _confirmed, createdAt: _created,
    ...payload } = mandate;
  return payload;
}

function withSupplier(mandate: Mandate, supplier: NegotiationSupplier): MandatePayload {
  const payload = payloadOf(mandate);
  return { ...payload, suppliers: payload.suppliers.map((item) => item.leadId === supplier.leadId ? supplier : item) };
}

function findSupplier(mandate: Pick<MandatePayload, 'suppliers'>, request: Pick<EmailRequest, 'id' | 'leadId' | 'to'>): NegotiationSupplier | undefined {
  return mandate.suppliers.find(({ requestIds }) => requestIds.includes(request.id))
    ?? mandate.suppliers.find(({ leadId, to }) => leadId === request.leadId && to === request.to.toLowerCase());
}

/** Read, change, compare-and-set; retried when another writer won. The change sees the latest mandate. */
async function mutate(store: NegotiationStoreApi, who: Who, id: string, change: (mandate: Mandate) => Change | null): Promise<Mandate | null> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const current = await store.get(who, id);
    if (!current) return null;
    const next = change(current);
    if (!next) return null;
    const saved = await store.update(who, id, current.version, next);
    if (saved) return saved;
  }
  return null;
}

const subjectPrefix = { ru: 'Запрос предложения', kk: 'Ұсыныс сұрауы', en: 'Quote request' } as const;
const notesPrefix = { ru: 'Важно для нас', kk: 'Біз үшін маңызды', en: 'Important for us' } as const;

/** The first email: the same request the manual flow drafts, plus the owner's must-have notes. No budget, no contacts. */
export function initialEmail(brief: EventSourcingBrief, mandate: Pick<MandatePayload, 'language' | 'mustHave'>): { subject: string; body: string } {
  const body = eventQuoteRequestText(brief, mandate.language);
  const notes = mandate.mustHave.notes ? `\n${notesPrefix[mandate.language]}: ${mandate.mustHave.notes}` : '';
  return { subject: `${subjectPrefix[mandate.language]}: ${brief.title}`.slice(0, 200), body: `${body}${notes}` };
}

function replySubject(subject: string): string {
  return /^re:/iu.test(subject) ? subject : `Re: ${subject}`.slice(0, 200);
}

async function audit(store: NegotiationStoreApi, who: Who, mandateId: string, kind: string, autonomous: boolean,
  detail: Parameters<NegotiationStoreApi['audit']>[2]['detail'] = {}, sent = false): Promise<void> {
  await store.audit(who, mandateId, { kind, autonomous, sent, detail });
}

// ---------------------------------------------------------------------------------------------------------------------
// Telegram command: /event_auto, /event_auto_stop, /event_auto_log, «стоп переговоры» and the signed buttons

const routes = /^\/(event-auto(?:-stop|-log)?)(?:@\w+)?(?=\s|$)/iu;

export async function negotiationCommand(event: ChannelEvent, options: NegotiationOptions): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  const who = { accountId: event.accountId, senderId: event.senderId };
  const now = options.now ?? new Date();
  const rawText = event.input.kind === 'text' ? event.input.text : '';
  const route = routes.exec(rawText.trim());
  const tapped = event.input.kind === 'decision' && event.input.data.startsWith('ng:');
  const naturalStop = !route && event.input.kind === 'text' && isStopNegotiationsText(rawText);
  if (!route && !tapped && !naturalStop) return null;
  const settings = await options.settings();
  const language = settings.language ?? event.languageHint ?? 'en';
  const words = wordsFor(language);
  const command = route?.[1]?.toLowerCase();

  // Stopping always works, also with the switch off or an expired subscription: it can only reduce what brAIn does.
  if (naturalStop || command === 'event-auto-stop') {
    const briefId = command === 'event-auto-stop' ? rawText.trim().slice(route![0].length).trim().toLowerCase() : '';
    const open = (await options.store.list(who, openMandateStates)).filter((mandate) => !briefId || mandate.briefId === briefId);
    if (!open.length) return naturalStop && !options.enabled ? null : { text: words.noneToStop };
    await options.checkLease();
    const count = await stopMandates(options, who, open);
    return { text: words.stopped(count) };
  }
  if (tapped) {
    const approval = parseApproval(options.approvalKey, who, event.input.kind === 'decision' ? event.input.data : '', now);
    if (!approval) return { text: words.stale };
    return handleTap(approval, options, words, language, who, now);
  }
  if (!await options.isActive()) return { text: agentMessages(language).inactive };
  const rest = rawText.trim().slice(route![0].length);
  if (command === 'event-auto-log') return showLog(rest.trim(), options, words, language, settings.timezone, who);
  if (!rest.trim()) return usage(options, words, who);
  if (!options.enabled) return { text: words.off };
  if (!options.gmail.sendEnabled) return { text: words.gmailOff };
  return propose(rest, options, words, language, who, now);
}

async function usage(options: NegotiationOptions, words: Copy, who: Who): Promise<AgentReply> {
  const mandates = await options.store.list(who, ['proposed', 'active', 'paused']);
  const listed = mandates.length ? ['', words.list, ...mandates.map((mandate) =>
    `• ${mandate.briefTitle} · ${words.states[mandate.state]} · /event_auto_log ${mandate.briefId}`)] : [];
  return { text: [options.enabled ? words.usage : words.off, ...listed].join('\n') };
}

async function propose(rest: string, options: NegotiationOptions, words: Copy, language: BotLanguage, who: Who, now: Date): Promise<AgentReply> {
  const parsed = parseMandateText(rest);
  if (!parsed.ok) {
    if (parsed.error === 'usage') return { text: words.usage };
    return { text: `${words.errors[parsed.error]}${parsed.line ? `: ${parsed.line}` : ''}.\n\n${words.usage}` };
  }
  const draft = parsed.draft;
  const brief = await options.briefs.get(who, draft.briefId);
  if (!brief) return { text: words.missing };
  if (Date.parse(brief.start) <= now.getTime()) return { text: words.started };
  const supplierLanguage: SupplierLanguage = draft.language ?? (language === 'en' ? 'en' : language === 'kk' ? 'kk' : 'ru');
  // Recipients: an address the owner typed now, or the one the owner typed for this lead in an earlier /event_email draft.
  const earlier = await options.emails.list(who);
  const suppliers: NegotiationSupplier[] = [];
  for (const entry of draft.suppliers) {
    const lead = brief.leads.find(({ id }) => id === entry.leadId);
    if (!lead) return { text: words.unknownLead(entry.leadId) };
    const typed = entry.to ?? earlier.find((request) => request.briefId === brief.id && request.leadId === lead.id && request.state !== 'cancelled')?.to;
    const to = typed ? normalizeEmailAddress(typed) : null;
    if (!to) return { text: words.noAddress(lead.name) };
    suppliers.push(newSupplier({ leadId: lead.id, leadName: lead.name, to, language: supplierLanguage }));
  }
  if (new Set(suppliers.map(({ to }) => to)).size !== suppliers.length) return { text: `${words.errors.duplicate}.` };
  if (draft.ceilingKzt === null) return { text: words.needCeiling };
  const total = draft.totalBudgetKzt ?? brief.budgetKzt;
  if (draft.ceilingKzt > brief.budgetKzt || total > brief.budgetKzt) return { text: words.overBrief(money(brief.budgetKzt, language)) };
  if (draft.floorKzt !== null && draft.floorKzt > Math.min(draft.ceilingKzt, total)) return { text: words.floorHigh };
  const deadline = draft.deadlineLocal ? localDeadline(draft.deadlineLocal, brief.timezone) : Date.parse(brief.replyBy);
  if (deadline === null || deadline <= now.getTime() + 10 * 60_000 || deadline > Date.parse(brief.start)) return { text: words.badDeadline };
  const google = await options.google();
  if (!google) return { text: words.unavailable };
  if (!await google.hasScope?.(GOOGLE_GMAIL_SEND_SCOPE)) return { text: words.needGmail };
  const own = await google.readAccountEmail?.().catch(() => null) ?? null;
  if (own && suppliers.some(({ to }) => to === own)) return { text: words.ownAddress };
  const payload: MandatePayload = { briefVersion: brief.version, briefTitle: brief.title, role: brief.role, channel: 'gmail',
    ceilingKzt: draft.ceilingKzt, totalBudgetKzt: total, floorKzt: draft.floorKzt, counterPercent: draft.counterPercent,
    followUpHours: draft.followUpHours, mustHave: draft.mustHave, language: supplierLanguage, ...(own ? { replyTo: own } : {}), suppliers };
  await options.checkLease();
  const result = await options.store.propose(who, { briefId: brief.id, deadline: new Date(deadline), payload });
  if (result.kind === 'busy') return { text: words.busy };
  if (result.kind === 'limit') return { text: words.limit };
  await audit(options.store, who, result.mandate.id, 'proposed', false, { count: suppliers.length });
  return summary(result.mandate, brief, words, language, who, now, options.approvalKey);
}

function summary(mandate: Mandate, brief: EventSourcingBrief, words: Copy, language: BotLanguage, who: Who, now: Date, key: Buffer): AgentReply {
  const must = [mandate.mustHave.taxesIncluded && words.taxes, mandate.mustHave.travelIncluded && words.travel,
    mandate.mustHave.maxDepositPercent !== null && words.deposit(mandate.mustHave.maxDepositPercent),
    mandate.mustHave.notes && `«${mandate.mustHave.notes}»`].filter(Boolean);
  const email = initialEmail(brief, mandate);
  const lines = [words.summaryTitle(mandate.briefTitle), '', words.suppliers,
    ...mandate.suppliers.map((supplier) => `• ${supplier.leadName} — ${supplier.to}`), '',
    words.ceiling(roleName(mandate.role, language), money(mandate.ceilingKzt, language)), words.total(money(mandate.totalBudgetKzt, language)),
    ...(mandate.floorKzt !== null ? [words.floor(money(mandate.floorKzt, language))] : []), words.counterRule(mandate.counterPercent),
    ...(must.length ? [`${words.must}: ${must.join(' · ')}`] : []),
    words.deadline(`${localTime(mandate.deadline.getTime(), brief.timezone)} (${brief.timezone})`), '',
    words.may(mandate.followUpHours), words.mayNot, words.stopHint, '', words.firstEmail(email.subject), email.body];
  return { text: lines.join('\n').slice(0, 4000), buttons: [
    { text: words.confirm, data: negotiationApproval(key, who, 'a', mandate.id, mandate.version, now) },
    { text: words.cancel, data: negotiationApproval(key, who, 'c', mandate.id, mandate.version, now) },
  ] };
}

async function handleTap(approval: { action: Action; id: string; aux: number }, options: NegotiationOptions, words: Copy, language: BotLanguage,
  who: Who, now: Date): Promise<AgentReply> {
  const mandate = await options.store.get(who, approval.id);
  if (!mandate) return { text: words.stale };
  if (approval.action === 'x') {
    if (!openMandateStates.includes(mandate.state)) return { text: words.noneToStop };
    await options.checkLease();
    return { text: words.stopped(await stopMandates(options, who, [mandate])) };
  }
  if (!await options.isActive()) return { text: agentMessages(language).inactive };
  if (approval.action === 'r') {
    if (mandate.state !== 'paused') return { text: words.stale };
    if (!options.enabled) return { text: words.off };
    if (mandate.deadline.getTime() <= now.getTime()) return { text: words.proposalExpired };
    await options.checkLease();
    const resumed = await mutate(options.store, who, mandate.id, (current) => current.state === 'paused'
      ? { state: 'active', payload: { ...payloadOf(current), pausedReason: undefined } } : null);
    if (!resumed) return { text: words.stale };
    await audit(options.store, who, mandate.id, 'resumed', false);
    return { text: words.resumed };
  }
  if (mandate.version !== approval.aux || mandate.state !== 'proposed') return { text: words.stale };
  if (approval.action === 'c') {
    await options.checkLease();
    const cancelled = await options.store.update(who, mandate.id, mandate.version, { state: 'stopped' });
    if (!cancelled) return { text: words.stale };
    await audit(options.store, who, mandate.id, 'cancelled', false);
    return { text: words.cancelled };
  }
  // Confirm: the switch, the proposal age, the brief and the Gmail grant are all checked again at the tap.
  if (!options.enabled) return { text: words.off };
  if (!options.gmail.sendEnabled) return { text: words.gmailOff };
  if (now.getTime() - mandate.createdAt.getTime() > proposalMinutes * 60_000 || mandate.deadline.getTime() <= now.getTime()) {
    return { text: words.proposalExpired };
  }
  const brief = await options.briefs.get(who, mandate.briefId);
  if (!brief || brief.version !== mandate.briefVersion || Date.parse(brief.start) <= now.getTime()) return { text: words.briefChanged };
  const google = await options.google();
  if (!google) return { text: words.unavailable };
  if (!await google.hasScope?.(GOOGLE_GMAIL_SEND_SCOPE)) return { text: words.needGmail };
  await options.checkLease();
  const active = await options.store.update(who, mandate.id, mandate.version, { state: 'active', confirm: true });
  if (!active) return { text: words.stale };
  await audit(options.store, who, mandate.id, 'confirmed', false, { count: active.suppliers.length });
  return { text: words.confirmed(active.suppliers.length) };
}

/** Stops mandates and withdraws any email that was prepared but not yet claimed for sending. */
async function stopMandates(options: Pick<NegotiationOptions, 'store' | 'emails'>, who: Who, mandates: Mandate[]): Promise<number> {
  let count = 0;
  for (const mandate of mandates) {
    const stopped = await mutate(options.store, who, mandate.id, (current) => openMandateStates.includes(current.state) ? { state: 'stopped' } : null);
    if (!stopped) continue;
    count += 1;
    for (const supplier of stopped.suppliers) {
      if (supplier.pendingSend) await options.emails.cancel(who, supplier.pendingSend.requestId).catch(() => false);
    }
    await audit(options.store, who, mandate.id, 'stopped', false);
  }
  return count;
}

async function showLog(args: string, options: NegotiationOptions, words: Copy, language: BotLanguage, timezone: string, who: Who): Promise<AgentReply> {
  const briefId = args.split(/\s+/u)[0]?.toLowerCase() ?? '';
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(briefId)) return { text: words.logUsage };
  const mandate = (await options.store.list(who, ['proposed', 'active', 'paused', 'stopped', 'expired', 'completed']))
    .find((item) => item.briefId === briefId);
  if (!mandate) return { text: words.noLog };
  const entries = await options.store.auditLog(who, mandate.id, 40);
  const lines = [words.logTitle(mandate.briefTitle, words.states[mandate.state]),
    ...entries.map((entry) => auditLine(entry, words, language, timezone)), '',
    ...mandate.suppliers.map((supplier) => `• ${supplier.leadName} · ${words.status[supplier.state]}${supplier.lastQuoteKzt !== null
      ? ` · ${money(supplier.lastQuoteKzt, language)}` : ''}${supplier.lastCounterKzt !== null ? ` · ↘ ${money(supplier.lastCounterKzt, language)}` : ''}`)];
  return { text: lines.join('\n').slice(0, 4000) };
}

function auditLine(entry: AuditEntry, words: Copy, language: BotLanguage, timezone: string): string {
  const at = localTime(entry.at.getTime(), timezone).slice(5);
  const detail = entry.detail;
  const extra = [detail.leadName, detail.quoteKzt !== undefined ? `${money(detail.quoteKzt, language)}` : undefined,
    detail.amountKzt !== undefined ? `→ ${money(detail.amountKzt, language)}` : undefined,
    detail.round !== undefined ? `#${detail.round}` : undefined,
    detail.reason && detail.reason in words.reasons ? words.reasons[detail.reason as AskReason] : detail.reason].filter(Boolean);
  return `${at} · ${entry.autonomous ? words.bot : words.you} · ${words.audit[entry.kind] ?? entry.kind}${extra.length ? ` · ${extra.join(' · ')}` : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Supplier replies (from the owner's forwarded-reply path or the on-request Gmail reader)

/** Reasons after which a new, clearer reply may be decided on again. Injection and exhausted rounds stay with the owner. */
const retryableReasons: ReadonlySet<string> = new Set(['no_terms', 'no_price', 'price_unverified', 'scope', 'coverage', 'expired',
  'taxes', 'travel', 'deposit', 'deposit_unverified']);

function decidable(supplier: NegotiationSupplier): boolean {
  return supplier.state === 'awaiting' || supplier.state === 'counter_planned' || supplier.state === 'pending' || supplier.state === 'no_reply'
    || supplier.state === 'fits' || (supplier.state === 'needs_user' && supplier.note !== undefined && retryableReasons.has(supplier.note));
}

function withBlock(reply: AgentReply, block: string[], buttons: Array<{ text: string; data: string }> = []): AgentReply {
  const text = [...block, '', reply.text].join('\n');
  const merged = [...reply.buttons ?? [], ...buttons];
  return { ...reply, text: text.length <= 4000 ? text : `${text.slice(0, 3999)}…`, ...(merged.length ? { buttons: merged } : {}) };
}

export async function negotiationReplyHook(who: Who, review: SupplierReplyReview, options: NegotiationOptions): Promise<AgentReply | null> {
  if (!options.enabled) return null;
  const mandate = (await options.store.list(who, ['active', 'paused']))
    .find((item) => item.briefId === review.request.briefId && findSupplier(item, review.request));
  if (!mandate) return null;
  const now = options.now ?? new Date();
  const { language } = await options.settings();
  const words = wordsFor(language);
  const brief = review.brief;
  await options.checkLease();
  const verifiedQuote = review.terms?.amountKzt != null && amountInText(review.text, review.terms.amountKzt) ? review.terms.amountKzt : null;
  const supplierLanguage = detectSupplierLanguage(review.text);
  const recorded = (supplier: NegotiationSupplier): NegotiationSupplier => ({ ...supplier,
    lastReplyAt: now.toISOString(), replies: Math.min(maxRepliesPerSupplier, supplier.replies + 1),
    ...(supplierLanguage ? { language: supplierLanguage } : {}), ...(review.terms ? { terms: review.terms } : {}),
    lastQuoteKzt: verifiedQuote ?? supplier.lastQuoteKzt });

  if (brief.version !== mandate.briefVersion) {
    const stopped = await mutate(options.store, who, mandate.id, (current) => openMandateStates.includes(current.state) ? { state: 'stopped' } : null);
    if (stopped) await audit(options.store, who, mandate.id, 'stopped_brief_changed', true);
    return withBlock(review.reply, [words.briefStopped]);
  }

  let decision: ReturnType<typeof decideOnReply> | null = null;
  let leadName = '';
  const saved = await mutate(options.store, who, mandate.id, (current) => {
    const supplier = findSupplier(current, review.request);
    if (!supplier) return null;
    leadName = supplier.leadName;
    decision = null;
    // Paused, stopped or already handed to the owner: the reply is recorded, nothing is decided.
    if (current.state !== 'active' || current.deadline.getTime() <= now.getTime() || !decidable(supplier)) {
      return { payload: withSupplier(current, recorded(supplier)) };
    }
    decision = decideOnReply({ mandate: payloadOf(current), supplier, terms: review.terms, text: review.text, injection: review.injection,
      brief, now });
    const base: NegotiationSupplier = { ...recorded(supplier), plannedCounterKzt: null, note: undefined };
    const made = decision as ReturnType<typeof decideOnReply>;
    if (made.kind === 'counter') {
      return { payload: withSupplier(current, { ...base, state: 'counter_planned', plannedCounterKzt: made.amountKzt }) };
    }
    if (made.kind === 'fits') {
      return { state: 'paused', payload: { ...withSupplier(current, { ...base, state: 'fits' }), pausedReason: 'fit' } };
    }
    const note: AskReason = made.kind === 'injection' ? 'injection' : made.kind === 'over' ? 'over_after_rounds' : made.reason;
    return { payload: withSupplier(current, { ...base, state: 'needs_user', note }) };
  });
  if (!saved) return null;
  await audit(options.store, who, mandate.id, 'reply_received', false, { leadName, ...(verifiedQuote !== null ? { quoteKzt: verifiedQuote } : {}) });
  const made = decision as ReturnType<typeof decideOnReply> | null;
  if (!made) return withBlock(review.reply, [saved.state === 'paused' ? words.paused : words.yours]);
  const ceiling = money(effectiveCeiling(saved), language);
  if (made.kind === 'counter') {
    await audit(options.store, who, mandate.id, 'counter_planned', true, { leadName, amountKzt: made.amountKzt, quoteKzt: made.quoteKzt, round: made.round });
    return withBlock(review.reply, [words.counter(leadName, money(made.quoteKzt, language), ceiling, money(made.amountKzt, language), made.round)]);
  }
  if (made.kind === 'fits') {
    await audit(options.store, who, mandate.id, 'fit_found', true, { leadName, quoteKzt: made.amountKzt });
    const unknown = made.unknowns.map((item) => words.unknownNames[item]);
    return withBlock(review.reply, [words.fits(leadName, money(made.amountKzt, language), ceiling),
      ...(unknown.length ? [words.clarify(unknown.join(', '))] : []), '', ...comparison(saved, brief, words, language, now)], [
      { text: words.resumeButton, data: negotiationApproval(options.approvalKey, who, 'r', mandate.id, 0, now) },
      { text: words.stopButton, data: negotiationApproval(options.approvalKey, who, 'x', mandate.id, 0, now) },
    ]);
  }
  if (made.kind === 'injection') {
    await audit(options.store, who, mandate.id, 'injection_ignored', true, { leadName, reason: 'injection' });
    return withBlock(review.reply, [words.injection(leadName)]);
  }
  if (made.kind === 'over') {
    await audit(options.store, who, mandate.id, 'escalated', true, { leadName, quoteKzt: made.quoteKzt, reason: 'over_after_rounds' });
    return withBlock(review.reply, [words.over(leadName, money(made.quoteKzt, language), ceiling)]);
  }
  await audit(options.store, who, mandate.id, 'escalated', true, { leadName, reason: made.reason });
  return withBlock(review.reply, [words.ask(leadName, words.reasons[made.reason])]);
}

/** The mandate's offers side by side, with the same scope and term checks as the saved-quote comparison. */
function comparison(mandate: Mandate, brief: EventSourcingBrief, words: Copy, language: BotLanguage | undefined, now: Date): string[] {
  const ceiling = effectiveCeiling(mandate);
  const rows = mandate.suppliers.map((supplier) => {
    const parts = [supplier.leadName];
    const amount = supplier.lastQuoteKzt;
    if (amount !== null) parts.push(money(amount, language), amount <= ceiling ? words.within : words.above);
    if (amount !== null && supplier.terms) {
      const quote = quoteFromTerms(brief, supplier.leadId, { ...supplier.terms, amountKzt: amount }, 'mandate');
      if (quote) parts.push(assessEventQuote(brief, { ...quote, scopeKey: quoteScopeKey(brief) }, now).readyForComparison ? words.comparable : words.toClarify);
      if (supplier.terms.depositKzt !== null) parts.push(`${words.depositShort} ${money(supplier.terms.depositKzt, language)}`);
    }
    parts.push(words.status[supplier.state]);
    return { amount: amount ?? Number.MAX_SAFE_INTEGER, line: `• ${parts.join(' · ')}` };
  }).sort((a, b) => a.amount - b.amount);
  return [words.comparison, ...rows.map(({ line }) => line), `/event_quotes ${brief.id} — ${words.saved}`];
}

// ---------------------------------------------------------------------------------------------------------------------
// Scheduler: sends due emails within the mandate and reports them in one digest

type DigestLine = { mandate: Mandate; sent: string[]; notes: string[] };
type SendOutcome = 'sent' | 'failed' | 'unknown' | 'limit' | 'stale' | 'unavailable';

export async function runNegotiations(options: NegotiationRunOptions): Promise<{ sent: number }> {
  // Kill switch: with NEGOTIATION_AUTOSEND_ENABLED off nothing autonomous happens, whatever is stored.
  if (!options.enabled) return { sent: 0 };
  const who = options.identity;
  const clock = options.now ?? (() => new Date());
  const mandates = await options.store.list(who, ['active']);
  if (!mandates.length) return { sent: 0 };
  const words = wordsFor(options.language);
  const perPass = options.limits?.perPass ?? defaultLimits.perPass;
  const perHour = options.limits?.perHour ?? defaultLimits.perHour;
  const digest: DigestLine[] = [];
  let sent = 0;
  let dailyLimit = false;
  for (const listed of mandates) {
    const line: DigestLine = { mandate: listed, sent: [], notes: [] };
    digest.push(line);
    const now = clock();
    if (listed.deadline.getTime() <= now.getTime()) {
      if (await closeMandate(options, listed, 'expired')) line.notes.push(words.expired(listed.briefTitle));
      continue;
    }
    const brief = await options.briefs.get(who, listed.briefId);
    if (!brief || brief.version !== listed.briefVersion || Date.parse(brief.start) <= now.getTime()) {
      if (await closeMandate(options, listed, 'stopped')) line.notes.push(words.briefChangedDigest(listed.briefTitle));
      continue;
    }
    if (!options.gmail.sendEnabled || !await options.canAct()) continue;
    const quiet = inQuietHours(now, brief.timezone);
    for (const { leadId } of listed.suppliers) {
      const current = await options.store.get(who, listed.id);
      if (!current || current.state !== 'active') break;
      line.mandate = current;
      const supplier = current.suppliers.find((item) => item.leadId === leadId);
      if (!supplier) continue;
      if (supplier.pendingSend) {
        await reconcile(options, current, supplier, line, words, clock());
        continue;
      }
      const action = dueAction(current, supplier, clock());
      if (!action) continue;
      if (action.kind === 'invalid_counter') {
        await handOver(options, current, supplier, 'counter_invalid', 'escalated');
        line.notes.push(words.sendProblem(supplier.leadName, words.reasons.counter_invalid));
        continue;
      }
      if (action.kind === 'no_reply') {
        const marked = await mutate(options.store, who, current.id, (latest) => {
          const item = latest.suppliers.find((candidate) => candidate.leadId === leadId);
          return item && item.state === 'awaiting' ? { payload: withSupplier(latest, { ...item, state: 'no_reply' }) } : null;
        });
        if (marked) {
          await audit(options.store, who, current.id, 'no_reply', true, { leadName: supplier.leadName });
          line.notes.push(words.noReply(supplier.leadName));
        }
        continue;
      }
      if (quiet || dailyLimit || sent >= perPass) continue;
      if (await options.store.sentSince(who, new Date(clock().getTime() - 3_600_000)) >= perHour) continue;
      const google = await options.google();
      if (!google?.sendGmail || !await google.hasScope?.(GOOGLE_GMAIL_SEND_SCOPE)) {
        // The Gmail grant is gone: stop once and say so, instead of retrying every pass.
        if (await closeMandate(options, current, 'stopped', 'stopped_no_gmail')) line.notes.push(words.noGmail);
        break;
      }
      if (action.kind === 'followup' && await replyInGmail(options, google, supplier)) {
        const marked = await mutate(options.store, who, current.id, (latest) => {
          const item = latest.suppliers.find((candidate) => candidate.leadId === leadId);
          return item ? { payload: withSupplier(latest, { ...item, lastReplyAt: clock().toISOString() }) } : null;
        });
        if (marked) {
          await audit(options.store, who, current.id, 'reply_in_gmail', true, { leadName: supplier.leadName });
          line.notes.push(words.replyInGmail(supplier.leadName, supplier.requestIds.at(-1) ?? ''));
        }
        continue;
      }
      const outcome = await sendOne(options, google, current, supplier, action, brief, clock());
      if (outcome.kind === 'sent') {
        sent += 1;
        line.sent.push(`• ${supplier.leadName} — ${outcome.label(words, options.language)}`);
      } else if (outcome.kind === 'limit') {
        dailyLimit = true;
      } else if (outcome.kind === 'failed' || outcome.kind === 'unknown') {
        line.notes.push(words.sendProblem(supplier.leadName, words.reasons[outcome.kind === 'failed' ? 'send_failed' : 'send_unknown']));
      }
    }
  }
  const messages = digest.filter(({ sent: lines, notes }) => lines.length || notes.length).map(({ mandate, sent: lines, notes }) => [
    lines.length ? words.wrote(lines.length, mandate.briefTitle) : words.update(mandate.briefTitle), ...lines, ...notes,
    words.footer(mandate.briefId)].join('\n'));
  if (dailyLimit) messages.push(words.dailyLimit);
  if (messages.length) await options.notify({ text: messages.join('\n\n').slice(0, 4000) });
  return { sent };
}

async function closeMandate(options: NegotiationRunOptions, mandate: Mandate, state: 'expired' | 'stopped',
  kind = state === 'expired' ? 'expired' : 'stopped_brief_changed'): Promise<boolean> {
  const who = options.identity;
  const closed = await mutate(options.store, who, mandate.id, (current) => openMandateStates.includes(current.state) ? { state } : null);
  if (!closed) return false;
  for (const supplier of closed.suppliers) {
    if (supplier.pendingSend) await options.emails.cancel(who, supplier.pendingSend.requestId).catch(() => false);
  }
  await audit(options.store, who, mandate.id, kind, true);
  return true;
}

async function handOver(options: NegotiationRunOptions, mandate: Mandate, supplier: NegotiationSupplier, note: AskReason, kind: string): Promise<void> {
  const who = options.identity;
  const saved = await mutate(options.store, who, mandate.id, (current) => {
    const item = current.suppliers.find(({ leadId }) => leadId === supplier.leadId);
    return item ? { payload: withSupplier(current, { ...item, state: 'needs_user', note, plannedCounterKzt: null, pendingSend: undefined }) } : null;
  });
  if (saved) await audit(options.store, who, mandate.id, kind, true, { leadName: supplier.leadName, reason: note });
}

async function replyInGmail(options: NegotiationRunOptions, google: GmailGoogle, supplier: NegotiationSupplier): Promise<boolean> {
  if (!options.gmail.readRepliesEnabled || !supplier.threadId || !google.readGmailThread) return false;
  try {
    if (!await google.hasScope?.(GOOGLE_GMAIL_READONLY_SCOPE)) return false;
    const since = supplier.lastSentAt ? Date.parse(supplier.lastSentAt) : 0;
    // Only whether the supplier answered: the content is reviewed when the owner opens it with /event_email_check.
    return (await google.readGmailThread(supplier.threadId)).some((message) =>
      headerAddresses(`From: ${message.from}`).includes(supplier.to) && Date.parse(message.receivedAt) > since);
  } catch {
    return false;
  }
}

type Outcome = { kind: 'sent'; label: (words: Copy, language: BotLanguage | undefined) => string } | { kind: Exclude<SendOutcome, 'sent'> };

async function composeCounter(options: NegotiationRunOptions, mandate: Mandate, supplier: NegotiationSupplier, amountKzt: number,
  final: boolean): Promise<{ body: string; drafted: boolean }> {
  const inclusive = inclusiveNote(mandate.mustHave, supplier.language);
  if (options.drafter) {
    try {
      const raw = await options.drafter({ language: supplier.language, amountText: supplierMoney(amountKzt, supplier.language), final,
        inclusive, service: mandate.role });
      const candidate = typeof raw === 'object' && raw !== null && 'body' in raw ? (raw as { body: unknown }).body : raw;
      const body = acceptDraft(candidate, { language: supplier.language, amountKzt });
      if (body) return { body, drafted: true };
    } catch {
      // The template below is always available.
    }
  }
  return { body: counterText(supplier.language, amountKzt, final, inclusive), drafted: false };
}

function sameAction(a: DueAction | null, b: DueAction): boolean {
  return a !== null && a.kind === b.kind && (a.kind !== 'counter' || (b.kind === 'counter' && a.amountKzt === b.amountKzt));
}

async function sendOne(options: NegotiationRunOptions, google: GmailGoogle, mandate: Mandate, supplier: NegotiationSupplier,
  action: Extract<DueAction, { kind: 'request' | 'followup' | 'counter' }>, brief: EventSourcingBrief, now: Date): Promise<Outcome> {
  const who = options.identity;
  const kind = action.kind;
  let subject: string;
  let body: string;
  let drafted = false;
  if (kind === 'request') {
    ({ subject, body } = initialEmail(brief, mandate));
  } else {
    subject = replySubject(supplier.subject ?? initialEmail(brief, mandate).subject);
    if (kind === 'followup') body = followUpText(supplier.language, localTime(mandate.deadline.getTime(), brief.timezone));
    else ({ body, drafted } = await composeCounter(options, mandate, supplier, action.amountKzt, supplier.rounds + 1 >= maxRounds));
  }
  const request = await options.emails.createDraft(who, { briefId: brief.id, leadId: supplier.leadId, leadName: supplier.leadName,
    to: supplier.to, subject, body, ...(mandate.replyTo ? { replyTo: mandate.replyTo } : {}), messageId: newMessageId(),
    expiresAt: new Date(Math.min(Date.parse(brief.start), now.getTime() + 7 * 86_400_000)) });
  if (!request) return { kind: 'limit' };
  const pending = { requestId: request.id, kind, ...(kind === 'counter' ? { amountKzt: action.amountKzt } : {}) };
  // Reserve the step on the mandate first: a stop, a pause or a newer reply in between wins and nothing is sent.
  const reserved = await mutate(options.store, who, mandate.id, (current) => {
    const item = current.suppliers.find(({ leadId }) => leadId === supplier.leadId);
    if (current.state !== 'active' || !item || item.pendingSend || !sameAction(dueAction(current, item, now), action)) return null;
    return { payload: withSupplier(current, { ...item, pendingSend: pending, requestIds: [...item.requestIds, request.id].slice(-8) }) };
  });
  const release = async () => {
    await mutate(options.store, who, mandate.id, (current) => {
      const item = current.suppliers.find(({ leadId }) => leadId === supplier.leadId);
      return item?.pendingSend?.requestId === request.id ? { payload: withSupplier(current, { ...item, pendingSend: undefined }) } : null;
    });
  };
  if (!reserved) {
    await options.emails.cancel(who, request.id);
    return { kind: 'stale' };
  }
  if (!options.enabled || !await options.canAct()) {
    await options.emails.cancel(who, request.id);
    await release();
    return { kind: 'stale' };
  }
  // The same claim as a manual send: one send per draft, inside the shared daily Gmail limit.
  const claim = await options.emails.claim(who, request.id, request.version, options.gmail.sendsPerDay);
  if (claim.kind === 'limit') {
    await options.emails.cancel(who, request.id);
    await release();
    return { kind: 'limit' };
  }
  if (claim.kind === 'stale') {
    await release();
    return { kind: 'stale' };
  }
  let raw: string;
  try {
    raw = toBase64Url(buildMimeMessage({ to: request.to, ...(request.replyTo ? { replyTo: request.replyTo } : {}), subject: request.subject,
      body: request.body, messageId: request.messageId, date: now,
      ...(kind !== 'request' && supplier.firstMessageId ? { inReplyTo: supplier.firstMessageId, references: [supplier.firstMessageId] } : {}) }));
  } catch {
    await options.emails.finish(who, request.id, { state: 'failed' });
    await handOver(options, mandate, supplier, 'send_failed', 'send_failed');
    return { kind: 'failed' };
  }
  try {
    const receipt = await google.sendGmail!(raw, kind === 'request' ? undefined : supplier.threadId);
    await options.emails.finish(who, request.id, { state: 'sent', gmailId: receipt.id, threadId: receipt.threadId });
    await applySent(options, mandate.id, supplier.leadId, pending, request, receipt.threadId, now);
    await audit(options.store, who, mandate.id, `${kind}_sent`, true, { leadName: supplier.leadName, requestId: request.id,
      ...(kind === 'counter' ? { amountKzt: action.amountKzt, round: Math.min(maxRounds, supplier.rounds + 1), reason: drafted ? 'model_wording' : 'template' } : {}),
      ...(kind === 'followup' ? { round: supplier.followUps + 1 } : {}) }, true);
    return { kind: 'sent', label: (words, language) => kind === 'request' ? words.sentRequest
      : kind === 'followup' ? words.sentFollowUp(supplier.followUps + 1)
        : words.sentCounter(money(action.kind === 'counter' ? action.amountKzt : 0, language), Math.min(maxRounds, supplier.rounds + 1)) };
  } catch (error) {
    // Same rules as a manual send: a definite rejection is "failed"; a timeout, 429, 5xx or lost response may have
    // reached Gmail and is "unknown". Neither is ever retried on its own.
    const definite = error instanceof GoogleApiError && (error.reason === 'scope' || error.reason === 'unlinked' || error.status === 401
      || (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429));
    await options.emails.finish(who, request.id, { state: definite ? 'failed' : 'unknown' });
    await handOver(options, mandate, supplier, definite ? 'send_failed' : 'send_unknown', definite ? 'send_failed' : 'send_unknown');
    return { kind: definite ? 'failed' : 'unknown' };
  }
}

async function applySent(options: NegotiationRunOptions, mandateId: string, leadId: string,
  pending: NonNullable<NegotiationSupplier['pendingSend']>, request: Pick<EmailRequest, 'messageId' | 'subject'>, threadId: string | undefined,
  now: Date): Promise<void> {
  await mutate(options.store, options.identity, mandateId, (current) => {
    const item = current.suppliers.find((candidate) => candidate.leadId === leadId);
    if (!item) return null;
    const next: NegotiationSupplier = { ...item, pendingSend: undefined, lastSentAt: now.toISOString() };
    if (pending.kind === 'request') {
      Object.assign(next, { firstMessageId: request.messageId, subject: request.subject, ...(threadId ? { threadId } : {}) });
      if (item.state === 'pending') next.state = 'awaiting';
    } else if (pending.kind === 'followup') {
      next.followUps = Math.min(maxFollowUps, item.followUps + 1);
    } else {
      next.rounds = Math.min(maxRounds, item.rounds + 1);
      next.lastCounterKzt = pending.amountKzt ?? item.lastCounterKzt;
      if (item.state === 'counter_planned' && item.plannedCounterKzt === pending.amountKzt) {
        next.state = 'awaiting';
        next.plannedCounterKzt = null;
      }
    }
    return { payload: withSupplier(current, next) };
  });
}

/** A step that was reserved but not finished in an earlier pass (a crash or a stop in between). Never resent blindly. */
async function reconcile(options: NegotiationRunOptions, mandate: Mandate, supplier: NegotiationSupplier, line: DigestLine, words: Copy,
  now: Date): Promise<void> {
  const who = options.identity;
  const pending = supplier.pendingSend!;
  const request = await options.emails.get(who, pending.requestId);
  const clear = () => mutate(options.store, who, mandate.id, (current) => {
    const item = current.suppliers.find(({ leadId }) => leadId === supplier.leadId);
    return item?.pendingSend?.requestId === pending.requestId ? { payload: withSupplier(current, { ...item, pendingSend: undefined }) } : null;
  });
  if (!request || request.state === 'cancelled') {
    await clear();
  } else if (request.state === 'draft') {
    // Never claimed, so never sent: withdraw it; the step is planned again on a later pass.
    await options.emails.cancel(who, request.id);
    await clear();
  } else if (request.state === 'sent') {
    await applySent(options, mandate.id, supplier.leadId, pending, request, request.threadId, request.sentAt ?? now);
    await audit(options.store, who, mandate.id, `${pending.kind}_sent`, true, { leadName: supplier.leadName, requestId: request.id,
      ...(pending.amountKzt !== undefined ? { amountKzt: pending.amountKzt } : {}) }, true);
    line.sent.push(`• ${supplier.leadName} — ${pending.kind === 'request' ? words.sentRequest : pending.kind === 'followup'
      ? words.sentFollowUp(supplier.followUps + 1) : words.sentCounter(money(pending.amountKzt ?? 0, options.language), supplier.rounds + 1)}`);
  } else {
    if (request.state === 'sending') await options.emails.finish(who, request.id, { state: 'unknown' });
    const reason: AskReason = request.state === 'failed' ? 'send_failed' : 'send_unknown';
    await handOver(options, mandate, supplier, reason, reason);
    line.notes.push(words.sendProblem(supplier.leadName, words.reasons[reason]));
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Optional model wording for counter-offers. It sees no supplier text, and its output passes acceptDraft or is dropped.

export const draftingInstructions = [
  'You write the body of one short, polite email from an event organiser to a supplier, in the language given by "language": ru = Russian, kk = Kazakh, en = English.',
  'It is a counter-offer: say that the organiser\'s budget for this work is the amount in "amountText" (copy it exactly, once) and ask whether the supplier can do the work for it on the same terms. If "inclusive" is not empty, add it right after the amount.',
  'If "final" is true, say politely that this is the maximum of the budget.',
  'Never accept, confirm, book or promise anything. Never mention payment, deposits, prepayment, bank or card details, contracts, phone numbers, addresses, links, messengers, dates, or any number other than amountText.',
  'No names and no signature. Plain text, at most 5 short sentences. Return JSON {"body": "..."}.',
].join('\n');

export function geminiNegotiationDrafter(key: string, model: string, request: typeof fetch = globalThis.fetch): NegotiationDrafter {
  if (!key.trim() || !/^gemini-[a-z0-9.-]+$/u.test(model)) throw new GeminiPlannerError('Invalid Gemini negotiation drafter configuration');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  return async (input) => {
    let response: Response;
    try {
      response = await request(url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({ store: false, systemInstruction: { parts: [{ text: draftingInstructions }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(input) }] }],
          generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 512,
            responseJsonSchema: { type: 'object', properties: { body: { type: 'string', maxLength: 1200 } }, required: ['body'] } } }),
      });
    } catch {
      throw new GeminiPlannerError('Gemini negotiation drafting failed', 503);
    }
    if (!response.ok) throw new GeminiPlannerError('Gemini negotiation drafting returned an error', response.status);
    try {
      const { candidates: [candidate] } = generatedResponse.parse(await response.json());
      return JSON.parse(candidate.content.parts.filter((part) => !part.thought).map((part) => part.text ?? '').join('')) as unknown;
    } catch {
      throw new GeminiPlannerError('Gemini negotiation drafting was unreadable', 502);
    }
  };
}
