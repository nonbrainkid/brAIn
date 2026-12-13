import { tap } from './commands.js';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { reviewedEventProviderContact } from './event-provider-directory.js';
import { parseQuoteApproval, quoteApproval, verifyQuoteApproval } from './event-quote-approval.js';
import { assessEventQuote, eventQuoteInputSchema, maxSupplierReplyRevision, parseKztMinor, quoteScopeKey, supplierQuoteIsCurrent,
  type EventQuote, type EventQuoteInput } from './event-quote-terms.js';
import type { EventLead, EventSourcingBrief, EventSourcingStore } from './event-sourcing-store.js';
import type { EventSupplierStore, SupplierContact } from './event-supplier-store.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import type { BotLanguage } from './telegram-profiles.js';

type Options = {
  store: Pick<EventSourcingStore, 'get' | 'recordQuote' | 'removeQuote'>;
  suppliers?: Pick<EventSupplierStore, 'get'>;
  approvalKey?: Buffer;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ timezone: string; language?: BotLanguage }>;
  now?: Date;
};

const copy = {
  en: {
    missing: 'The event brief, provider or offer is unavailable.', closed: 'The event has already started. You can still review the recorded quotes.',
    deadlinePassed: 'The reply deadline passed. Update the event brief to draft a new request.',
    usage: 'Enter exact KZT amounts without separators. Use ? where a term is unknown. Include the original reply, or send this command as a reply to a forwarded message.',
    draft: 'Draft to review and send to', officialContact: 'Reviewed provider contact page', inquiry: {
      photographer: (city: string) => `Are you available to photograph an event in ${city}?`,
      videographer: (city: string) => `Are you available to film an event in ${city}?`,
      av: (city: string) => `Can you provide event AV equipment and technical support in ${city}?`,
      venue: (city: string) => `Is your venue in ${city} available for our event on these dates?`,
      catering: (city: string) => `Can you cater an event in ${city} on these dates?`,
      staff: (city: string) => `Can you provide event staff (waiters, hosts, MCs) in ${city} on these dates?`,
    },
    avCoverage: 'Service window', avItems: 'Please list the equipment, delivery, setup, teardown, and onsite crew included in your offer.',
    coverage: 'Coverage', deliverables: 'Deliverables', prices: 'Please confirm your total price in KZT, whether taxes and travel are included, deposit, cancellation terms, and how long the offer is valid.',
    deadline: 'Please reply by', amount: 'Quoted amount', deposit: 'Deposit', expiry: 'Offer valid until', cancellation: 'Cancellation',
    tax: 'Taxes', travel: 'Travel', included: 'included', excluded: 'excluded', unknown: 'unknown', minutes: 'min',
    saved: 'Quote recorded', removed: 'Quote and its original reply removed.', changed: 'The brief changed, access was removed, or the quote limit was reached. Review the latest brief and quotes.',
    noQuotes: 'No recorded quotes for these providers.', comparison: 'Recorded provider quotes', evidence: 'Original reply',
    selectedForward: 'Forward selected by organizer', pasted: 'Text supplied by organizer', over: 'Over budget',
    authenticatedReply: 'Message from the connected supplier', replyUnavailable: 'The original supplier message is unavailable.',
    replyChanged: 'This supplier reply is no longer current. Open the contact and review the latest reply.',
    replyUsage: 'Enter the terms from the supplier reply you reviewed. Use ? for an unknown term.',
    structuredReview: 'Review these terms from the supplier before saving.', saveReviewed: 'Save reviewed quote',
    referenceRemoved: 'Quote removed. The supplier message remains in the contact history.',
    scope: 'Scope differs or needs confirmation', duration: 'Different coverage length', expired: 'Expired',
    incomplete: 'Terms to confirm', complete: 'Scope and terms comparable',
    historical: 'Older saved offer', superseded: 'New supplier reply needs review', unavailableSource: 'Connected supplier source unavailable',
  },
  ru: {
    missing: 'Бриф, исполнитель или предложение недоступны.', closed: 'Мероприятие уже началось. Записанные предложения можно просмотреть.',
    deadlinePassed: 'Срок ответа прошёл. Укажи новый срок в брифе, чтобы подготовить запрос.',
    usage: 'Укажи точные суммы в тенге без разделителей. Для неизвестных условий используй ?. Вставь исходный ответ или отправь команду ответом на пересланное сообщение.',
    draft: 'Черновик для проверки и отправки исполнителю', officialContact: 'Проверенная страница контактов исполнителя', inquiry: {
      photographer: (city: string) => `Сможете провести фотосъёмку мероприятия в городе ${city}?`,
      videographer: (city: string) => `Сможете провести видеосъёмку мероприятия в городе ${city}?`,
      av: (city: string) => `Сможете предоставить оборудование и техническую поддержку для мероприятия в городе ${city}?`,
      venue: (city: string) => `Свободна ли ваша площадка в городе ${city} на даты нашего мероприятия?`,
      catering: (city: string) => `Сможете организовать кейтеринг для мероприятия в городе ${city}?`,
      staff: (city: string) => `Сможете предоставить персонал (официантов, хостес, ведущих) для мероприятия в городе ${city}?`,
    },
    avCoverage: 'Время работы', avItems: 'Перечислите оборудование и уточните, входят ли доставка, монтаж, демонтаж и работа техников на площадке.',
    coverage: 'Время съёмки', deliverables: 'Что нужно получить', prices: 'Подтвердите полную цену в тенге, входят ли налоги и выезд, размер предоплаты, условия отмены и срок действия предложения.',
    deadline: 'Пожалуйста, ответьте до', amount: 'Цена', deposit: 'Предоплата', expiry: 'Предложение действует до', cancellation: 'Отмена',
    tax: 'Налоги', travel: 'Выезд', included: 'включено', excluded: 'не включено', unknown: 'неизвестно', minutes: 'мин',
    saved: 'Предложение сохранено', removed: 'Предложение и исходный ответ удалены.', changed: 'Бриф изменился, доступ отозван или достигнут лимит. Открой актуальный бриф и предложения.',
    noQuotes: 'По этим исполнителям пока нет записанных предложений.', comparison: 'Предложения исполнителей', evidence: 'Исходный ответ',
    selectedForward: 'Пересланное сообщение выбрал организатор', pasted: 'Текст предоставил организатор', over: 'Выше бюджета',
    authenticatedReply: 'Сообщение от подключённого исполнителя', replyUnavailable: 'Исходное сообщение исполнителя недоступно.',
    replyChanged: 'Этот ответ исполнителя уже не актуален. Открой контакт и проверь последний ответ.',
    replyUsage: 'Введи условия из ответа исполнителя, который ты проверил. Для неизвестного условия используй ?.',
    structuredReview: 'Проверь условия из ответа исполнителя перед сохранением.', saveReviewed: 'Сохранить предложение',
    referenceRemoved: 'Предложение удалено. Сообщение исполнителя осталось в истории контакта.',
    scope: 'Объём отличается или требует подтверждения', duration: 'Другая длительность съёмки', expired: 'Срок истёк',
    incomplete: 'Условия нужно уточнить', complete: 'Объём и условия сопоставимы',
    historical: 'Предыдущая версия предложения', superseded: 'Новый ответ исполнителя требует проверки', unavailableSource: 'Ответ подключённого исполнителя недоступен',
  },
  kk: {
    missing: 'Бриф, орындаушы немесе ұсыныс қолжетімсіз.', closed: 'Іс-шара басталып кетті. Бұрын жазылған ұсыныстарды көре аласың.',
    deadlinePassed: 'Жауап мерзімі өтті. Жаңа сұрау дайындау үшін брифті жаңарт.',
    usage: 'Дәл сомаларды бөлгішсіз теңгемен енгіз. Белгісіз шартқа ? жаз. Бастапқы жауапты қой немесе жіберілген хабарламаға жауап ретінде пәрмен жібер.',
    draft: 'Тексеріп, орындаушыға жіберуге арналған нұсқа', officialContact: 'Орындаушының тексерілген байланыс парағы', inquiry: {
      photographer: (city: string) => `${city} қаласында іс-шараны фотоға түсіруге уақытыңыз бар ма?`,
      videographer: (city: string) => `${city} қаласында іс-шараны видеоға түсіруге уақытыңыз бар ма?`,
      av: (city: string) => `${city} қаласында іс-шараға жабдық пен техникалық қолдау көрсете аласыз ба?`,
      venue: (city: string) => `${city} қаласындағы алаңыңыз біздің іс-шара күндері бос па?`,
      catering: (city: string) => `${city} қаласында іс-шараға кейтеринг ұйымдастыра аласыз ба?`,
      staff: (city: string) => `${city} қаласында іс-шараға персонал (даяшылар, хостес, жүргізуші) бере аласыз ба?`,
    },
    avCoverage: 'Жұмыс уақыты', avItems: 'Ұсынысқа қандай жабдық, жеткізу, орнату, бөлшектеу және іс-шара кезіндегі техник мамандар кіретінін көрсетіңіз.',
    coverage: 'Түсірілім уақыты', deliverables: 'Керек нәтиже', prices: 'Теңгемен толық бағаны, салық пен жол ақысы кіретінін, алдын ала төлемді, бас тарту шарттарын және ұсыныс мерзімін нақтылаңыз.',
    deadline: 'Мына уақытқа дейін жауап беріңіз', amount: 'Ұсынылған баға', deposit: 'Алдын ала төлем', expiry: 'Ұсыныстың жарамдылық мерзімі', cancellation: 'Бас тарту',
    tax: 'Салықтар', travel: 'Жол ақысы', included: 'кіреді', excluded: 'кірмейді', unknown: 'белгісіз', minutes: 'мин',
    saved: 'Ұсыныс жазылды', removed: 'Ұсыныс пен бастапқы жауап өшірілді.', changed: 'Бриф өзгерді, рұқсат қайтарылды немесе шекке жетті. Соңғы бриф пен ұсыныстарды аш.',
    noQuotes: 'Бұл орындаушылардың ұсыныстары әлі жазылмаған.', comparison: 'Орындаушылардың ұсыныстары', evidence: 'Бастапқы жауап',
    selectedForward: 'Ұйымдастырушы таңдаған жіберілген хабарлама', pasted: 'Мәтінді ұйымдастырушы берген', over: 'Бюджеттен жоғары',
    authenticatedReply: 'Байланыстырылған орындаушының хабарламасы', replyUnavailable: 'Орындаушының бастапқы хабарламасы қолжетімсіз.',
    replyChanged: 'Орындаушының бұл жауабы ескірген. Контактіні ашып, соңғы жауапты тексер.',
    replyUsage: 'Тексерген жауабыңдағы шарттарды енгіз. Белгісіз шарт үшін ? жаз.',
    structuredReview: 'Сақтамас бұрын орындаушының жауап шарттарын тексер.', saveReviewed: 'Ұсынысты сақтау',
    referenceRemoved: 'Ұсыныс өшірілді. Орындаушының хабарламасы байланыс тарихында қалды.',
    scope: 'Көлемі өзгеше немесе нақтылау қажет', duration: 'Түсірілім ұзақтығы өзгеше', expired: 'Мерзімі аяқталған',
    incomplete: 'Шарттарды нақтылау керек', complete: 'Көлемі мен шарттарын салыстыруға болады',
    historical: 'Ұсыныстың алдыңғы нұсқасы', superseded: 'Орындаушының жаңа жауабын тексеру керек', unavailableSource: 'Байланыстырылған орындаушының жауабы қолжетімсіз',
  },
};
type Copy = typeof copy.en;
export const supplierQuoteFields = '| price | deposit | minutes | matches/differs/? | taxes included/excluded/? | travel included/excluded/? | YYYY-MM-DD HH:MM or ? | deliverables | cancellation or ?';
const syntax = `/event_quote <brief ID> <lead ID> ${supplierQuoteFields} | original reply`;
const leadsPattern = /^[A-Za-z0-9_-]{1,80}$/u;

function localTime(value: string, timezone: string): string {
  return localMinute(localClock(timezone), Date.parse(value)).replace('T', ' ');
}

export function eventQuoteRequestText(brief: EventSourcingBrief, language: BotLanguage): string {
  const words = copy[language];
  const { timezone, role } = brief;
  const isAv = role === 'av';
  return [words.inquiry[role](brief.city),
    `${isAv ? words.avCoverage : words.coverage} · ${localTime(brief.start, timezone)} – ${localTime(brief.end, timezone)} ${timezone}`,
    `${words.deliverables} · ${brief.deliverables}`, ...(isAv ? [words.avItems] : []), words.prices,
    `${words.deadline} ${localTime(brief.replyBy, timezone)} ${timezone}.`].join('\n');
}

function requestDraft(brief: EventSourcingBrief, lead: EventLead, language: BotLanguage, now: Date): AgentReply {
  const words = copy[language];
  const contact = reviewedEventProviderContact(lead, now);
  const contactLine = contact ? `\n${words.officialContact} · ${contact.url}` : '';
  return { text: `${words.draft} ${lead.name}${contactLine}\n\n${eventQuoteRequestText(brief, language)}` };
}

function quoteInput(leadId: string, raw: string[], selected: string | undefined, timezone: string,
  supplierReply?: EventQuoteInput['supplierReply']): EventQuoteInput | null {
  const [price, deposit, minutes, scope, taxes, travel, expiry, deliverables, cancellation, ...rawEvidence] = raw;
  const pasted = rawEvidence.join('|').trim();
  if (!price || !deposit || !minutes || !scope || !taxes || !travel || !expiry || !deliverables || !cancellation
    || !/^\d{1,3}$/u.test(minutes) || (supplierReply ? rawEvidence.length > 0 || selected !== undefined
      : Boolean(pasted) === Boolean(selected))) return null;
  let expiresAt: string | null = null;
  if (expiry !== '?') {
    const match = /^(\d{4}-\d{2}-\d{2}) ([01]\d|2[0-3]):([0-5]\d)$/u.exec(expiry);
    if (!match || !z.iso.date().safeParse(match[1]).success) return null;
    const instant = unambiguousLocalMinute(localClock(timezone), `${match[1]}T${match[2]}:${match[3]}`);
    if (instant === null) return null;
    expiresAt = new Date(instant).toISOString();
  }
  const depositMinor = deposit === '?' ? null : parseKztMinor(deposit);
  if (deposit !== '?' && depositMinor === null) return null;
  const parsed = eventQuoteInputSchema.safeParse({ leadId, amountMinor: parseKztMinor(price), depositMinor,
    coverageMinutes: Number(minutes), expiresAt, scope: scope === '?' ? 'unknown' : scope,
    taxes: taxes === '?' ? 'unknown' : taxes, travel: travel === '?' ? 'unknown' : travel, deliverables,
    cancellation: cancellation === '?' ? null : cancellation,
    ...(supplierReply ? { supplierReply, evidenceKind: 'supplier-reply' }
      : { evidence: selected ?? pasted, evidenceKind: selected ? 'selected-forward' : 'owner-pasted' }) });
  return parsed.success ? parsed.data : null;
}

function money(amountMinor: number, language: BotLanguage): string {
  return `${(amountMinor / 100).toLocaleString(language, { maximumFractionDigits: 2 })} ₸`;
}

function quoteStatus(brief: EventSourcingBrief, quote: EventQuoteInput & Pick<EventQuote, 'scopeKey'>,
  now: Date, words: Copy, evidenceNotice?: string): string {
  const result = assessEventQuote(brief, quote, now);
  const notices = [result.overBudget && words.over, !result.matchesScope && words.scope, !result.coverageMatches && words.duration,
    result.expired && words.expired, evidenceNotice, result.readyForComparison ? !evidenceNotice && words.complete : words.incomplete];
  return notices.filter(Boolean).join(' · ');
}

function quoteEvidenceNotice(brief: EventSourcingBrief, quote: EventQuote, latestId: string | undefined,
  contact: SupplierContact | null | undefined, now: Date, words: Copy): string | undefined {
  if (quote.id !== latestId) return words.historical;
  if (!quote.supplierReply) return undefined;
  if (!contact || contact.state !== 'bound' || !contact.recipientId || contact.briefId !== brief.id || contact.leadId !== quote.leadId
    || contact.expiresAt <= now || contact.scopeKey !== quoteScopeKey(brief)) return words.unavailableSource;
  if (contact.replyOverflow || !supplierQuoteIsCurrent(quote, contact.id, contact.replies.length)) return words.superseded;
  return undefined;
}

function terms(brief: EventSourcingBrief, quote: EventQuoteInput, words: Copy, language: BotLanguage): string[] {
  return [`${words.amount} · ${money(quote.amountMinor, language)} · ${quote.coverageMinutes} ${words.minutes}`,
    `${words.tax} ${words[quote.taxes]} · ${words.travel} ${words[quote.travel]}`,
    `${words.deposit} · ${quote.depositMinor == null ? words.unknown : money(quote.depositMinor, language)}`,
    `${words.expiry} · ${quote.expiresAt ? `${localTime(quote.expiresAt, brief.timezone)} ${brief.timezone}` : words.unknown}`];
}

function comparison(brief: EventSourcingBrief, quotes: EventQuote[], now: Date, words: Copy, language: BotLanguage,
  evidenceNotices: ReadonlyMap<string, string | undefined>): AgentReply {
  if (!quotes.length) return { text: words.noQuotes };
  const short = (value: string) => value.length < 65 ? value : `${value.slice(0, 64)}…`;
  const render = (offerDetails: boolean) => quotes.slice(0, 8).map((quote) => [
    brief.leads.find(({ id }) => id === quote.leadId)?.name ?? quote.leadId,
    ...terms(brief, quote, words, language), quoteStatus(brief, quote, now, words, evidenceNotices.get(quote.id)),
    ...(offerDetails ? [`${words.deliverables} · ${short(quote.deliverables)}`, `${words.cancellation} · ${short(quote.cancellation ?? words.unknown)}`] : []),
    `/event_quote_source ${brief.id} ${quote.id}`,
  ].join('\n')).join('\n\n');
  const details = render(true);
  return { text: `${words.comparison}\n${details.length < 3900 ? details : render(false)}` };
}

export async function eventQuoteCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  const approvalData = event.input.kind === 'decision' ? event.input.data : '';
  const approval = approvalData ? parseQuoteApproval(approvalData) : null;
  const body = event.input.kind === 'text' ? event.input.text.trim() : '';
  const cmd = /^\/(event-request|event-quotes|event-quote(?:-source|-remove|-reply)?)(?:@\w+)?(?=\s|$)/iu.exec(body);
  if (!cmd && !approval) return null;
  if (!await options.isActive()) return { text: agentMessages().inactive };
  const { language = event.languageHint ?? 'en' } = await options.settings();
  const words = copy[language];
  const now = options.now ?? new Date();
  const [head, ...raw] = body.slice(cmd?.[0].length ?? 0).trim().split('|');
  const [id, reference, extra] = approval ? [approval.contactId, String(approval.revision)] : head?.trim().split(/\s+/u) ?? [];
  const action = approval ? 'event-quote-reply' : cmd![1]!.toLowerCase();
  const reviewingReply = action === 'event-quote-reply';
  const capturing = action === 'event-quote' || reviewingReply;
  const invalid = { text: reviewingReply
    ? `${words.replyUsage}\n/event_quote_reply <contact ID> <reply number> ${supplierQuoteFields}`
    : `${words.usage}\n${syntax}` };
  if (!id || !z.uuid().safeParse(id).success || extra !== undefined || (!capturing && raw.length)) {
    return capturing ? invalid : { text: words.missing };
  }
  const identity = { accountId: event.accountId, senderId: event.senderId };
  await options.checkLease();
  const contact = reviewingReply ? await options.suppliers?.get(identity, id) : undefined;
  const revision = Number(reference);
  if (reviewingReply && (!reference || !/^[1-9]\d?$/u.test(reference) || revision > maxSupplierReplyRevision)) return invalid;
  const stale = { text: `${words.replyChanged}\n${tap('event_supplier', id)}` };
  if (reviewingReply && (!contact || contact.state !== 'bound' || !contact.recipientId || contact.expiresAt <= now
    || contact.replyOverflow || contact.replies.length !== revision)) return stale;
  const brief = await options.store.get(identity, contact?.briefId ?? id);
  if (!brief) return { text: words.missing };
  if (contact && contact.scopeKey !== quoteScopeKey(brief)) return stale;
  const quotes = brief.quotes ?? [];
  const lead = brief.leads.find((item) => item.id === (contact?.leadId ?? reference));
  const notice = { text: `${words.changed}\n${tap('event_quotes', id)}` };

  if (action === 'event-quotes') {
    if (reference && !leadsPattern.test(reference)) return { text: words.missing };
    const latest = new Map(quotes.map((quote) => [quote.leadId, quote]));
    const displayed = (reference ? quotes.filter(({ leadId }) => leadId === reference).reverse()
      : brief.leads.flatMap(({ id: leadId }) => latest.get(leadId) ?? [])).slice(0, 8);
    const contactIds = new Set(displayed.flatMap((quote) => latest.get(quote.leadId)?.id === quote.id && quote.supplierReply
      ? [quote.supplierReply.contactId] : []));
    const contacts = new Map(await Promise.all([...contactIds].map(async (contactId) =>
      [contactId, await options.suppliers?.get(identity, contactId)] as const)));
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages(language).inactive };
    const evidenceNotices = new Map(displayed.map((quote) => [quote.id, quoteEvidenceNotice(brief, quote, latest.get(quote.leadId)?.id,
      quote.supplierReply ? contacts.get(quote.supplierReply.contactId) : undefined, now, words)]));
    return comparison(brief, displayed, now, words, language, evidenceNotices);
  }
  if (action === 'event-quote-source' || action === 'event-quote-remove') {
    const quote = quotes.find(({ id: quoteId }) => quoteId === reference);
    if (!quote) return { text: words.missing };
    if (action === 'event-quote-remove') {
      await options.checkLease();
      if (!await options.isActive()) return { text: agentMessages(language).inactive };
      const removed = await options.store.removeQuote(identity, id, brief.version, quote.id);
      return removed ? { text: quote.supplierReply ? words.referenceRemoved : words.removed } : notice;
    }
    let original = quote.evidence;
    let source: SupplierContact | null | undefined;
    let evidenceLabel = quote.evidenceKind === 'selected-forward' ? words.selectedForward : words.pasted;
    if (quote.supplierReply) {
      source = await options.suppliers?.get(identity, quote.supplierReply.contactId);
      original = source?.briefId === brief.id && source.leadId === quote.leadId
        ? source.replies[quote.supplierReply.revision - 1]?.text : undefined;
      evidenceLabel = words.authenticatedReply;
    }
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages(language).inactive };
    const evidenceNotice = quoteEvidenceNotice(brief, quote, quotes.findLast(({ leadId }) => leadId === quote.leadId)?.id, source, now, words);
    return { text: [brief.leads.find(({ id }) => id === quote.leadId)?.name ?? quote.leadId, ...terms(brief, quote, words, language),
      `${words.deliverables} · ${quote.deliverables}`, `${words.cancellation} · ${quote.cancellation ?? words.unknown}`,
      quoteStatus(brief, quote, now, words, evidenceNotice), '', `${words.evidence} · ${evidenceLabel}`,
      original ?? words.replyUnavailable].join('\n') };
  }
  if (!lead) return { text: words.missing };
  if (action === 'event-request') return Date.parse(brief.replyBy) > now.getTime()
    ? requestDraft(brief, lead, language, now) : { text: words.deadlinePassed };
  if (Date.parse(brief.start) <= now.getTime()) return { text: words.closed };
  if (contact && !raw.length && !event.forwardedQuoteText) {
    const original = contact.replies[revision - 1]?.text ?? '';
    const [marker, ...fields] = original.split('|').map((field) => field.trim());
    const input = marker === 'QUOTE KZT' && fields.length === 9 && !/[\p{Cc}\p{Cf}]/u.test(original)
      ? quoteInput(lead.id, fields, undefined, brief.timezone, { contactId: contact.id, revision }) : null;
    const key = options.approvalKey;
    if (!input || !key) return approval ? stale : invalid;
    const request = { ...identity, contactId: contact.id, revision, briefId: brief.id,
      briefVersion: approval?.briefVersion ?? brief.version, source: JSON.stringify([original, input]) };
    await options.checkLease();
    if (!await options.isActive()) return { text: agentMessages(language).inactive };
    if (!approval) {
      return { text: [words.structuredReview, lead.name, ...terms(brief, input, words, language),
        `${brief.role === 'av' ? words.avCoverage : words.coverage} · ${localTime(brief.start, brief.timezone)} – ${localTime(brief.end, brief.timezone)} ${brief.timezone}`,
        quoteStatus(brief, { ...input, scopeKey: contact.scopeKey }, now, words), `${words.deliverables} · ${input.deliverables}`,
        `${words.cancellation} · ${input.cancellation ?? words.unknown}`, '', words.evidence, original].join('\n'),
      buttons: [{ text: words.saveReviewed, data: quoteApproval(key, request, now) }] };
    }
    if (!verifyQuoteApproval(key, approvalData, request, now)) return stale;
    const saved = await options.store.recordQuote(identity, brief.id, approval.briefVersion,
      `supplier-structured:${contact.id}:${revision}`, input, event.receivedAt);
    return saved ? quoteSavedReply(saved, now, words) : stale;
  }
  const input = quoteInput(lead.id, raw.map((field, index) => index < 9 ? field.trim() : field),
    event.forwardedQuoteText, brief.timezone, contact ? { contactId: contact.id, revision } : undefined);
  if (!input) return invalid;
  await options.checkLease();
  if (!await options.isActive()) return { text: agentMessages(language).inactive };
  const saved = await options.store.recordQuote(identity, brief.id, brief.version, event.eventId, input, event.receivedAt);
  if (!saved) return reviewingReply ? stale : notice;
  return quoteSavedReply(saved, now, words);
}

function quoteSavedReply({ brief, quote }: { brief: EventSourcingBrief; quote: EventQuote }, now: Date, words: Copy): AgentReply {
  return { text: `${words.saved}\n${quoteStatus(brief, quote, now, words)}\n${tap('event_quotes', brief.id)}\n/event_quote_source ${brief.id} ${quote.id}` };
}
