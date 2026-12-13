import { tap } from './commands.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AgentReply } from './agent.js';
import { agentMessages } from './agent-messages.js';
import type { ChannelEvent } from './channels.js';
import { eventCityKey, eventProviderRoleSchema, reviewedEventProviderContact, searchEventProviders, type EventProviderRole } from './event-provider-directory.js';
import type { ProviderListing } from './event-provider-listings.js';
import { canonicalEventLeadUrl, eventLeadUrlKey, type EventBriefInput, type EventLead, type EventSourcingBrief, type EventSourcingStore } from './event-sourcing-store.js';
import { localClock, localMinute, unambiguousLocalMinute } from './reminders.js';
import type { BotLanguage } from './telegram-profiles.js';
import { mergeTwoGisPlaces, showTwoGisPlaces, type TwoGisSearch } from './twogis.js';

type SearchInput = Pick<EventBriefInput, 'city' | 'role'>;
type Options = {
  store: Pick<EventSourcingStore, 'create' | 'get' | 'list' | 'update' | 'addLeads' | 'removeLead' | 'delete'>;
  checkLease: () => Promise<void>;
  isActive: () => Promise<boolean>;
  settings: () => Promise<{ timezone: string; language?: BotLanguage }>;
  now?: Date;
  search?: (input: SearchInput, now: Date) => EventLead[] | Promise<EventLead[]>;
  listings?: (input: SearchInput) => Promise<ProviderListing[]>;
  /** Optional 2GIS search; null/undefined or any failure leaves the verified list unchanged. */
  twoGis?: TwoGisSearch | null;
};

const dayMs = 86_400_000;
const date = z.iso.date();
const uuid = z.uuid();
const time = '(?:[01]\\d|2[0-3]):[0-5]\\d';
const briefForm = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})\\s+(${time})-(${time})\\s+(\\d{4}-\\d{2}-\\d{2})\\s+(${time})\\s+([1-9]\\d{0,8})$`, 'u');
const syntax = '/event_brief YYYY-MM-DD HH:MM-HH:MM YYYY-MM-DD HH:MM budget_KZT | city | title | deliverables [| photographer / videographer / av / venue / catering / staff]';
const edits = '/event_edit <ID> YYYY-MM-DD HH:MM-HH:MM YYYY-MM-DD HH:MM budget_KZT | city | title | deliverables';
const searchSyntax = '/event_search videographer | Almaty\nphotographer · videographer · av · venue · catering · staff';

const labels = {
  en: {
    help: 'Enter the coverage date and interval, reply deadline, budget in whole tenge, city, title, and deliverables. The reply deadline must be in the future and before the event.',
    list: 'Your event briefs', empty: 'You have no event briefs yet.',
    roles: { photographer: 'Event photographer', videographer: 'Event videographer', av: 'Event AV equipment and crew', venue: 'Event venue', catering: 'Event catering', staff: 'Event staff (waiters, hosts, MCs)' },
    coverage: 'Coverage', avCoverage: 'Service window', by: 'Reply needed by', budget: 'Budget ceiling', scope: 'Deliverables',
    saved: 'Event brief saved', updated: 'Event brief updated', missing: 'This event brief is unavailable.',
    stale: 'The brief changed or reached its limit. Open the current brief to review it.', full: 'The brief could not be saved. Review dates and existing briefs with /events.',
    leads: 'Sourced leads', progress: 'Event status', owner: 'Link you supplied', public: 'Public portfolio reviewed', publicAv: 'Provider service page reviewed', officialContact: 'Official contact page', availability: 'Availability and price for your event require a provider reply.',
    listings: 'Listings published by providers', useListing: 'To use a public link in a brief, add it with /event_link. Contact requires separate consent.',
    noLeads: 'No recently reviewed leads for this service in this city. You can add a provider link to a saved brief.',
    searchFailed: 'The provider source is unavailable. Try again or use a link you already have.',
    invalidLink: 'Use /event_link <ID> | provider name | https://source.example/path',
    invalidUnlink: 'Use /event_unlink <ID> <lead ID> with an ID shown in the shortlist.',
    linked: 'Provider link added.', unlinked: 'Provider link removed.',
    deletePreview: 'Delete this brief and its saved shortlist?', deleteButton: 'Delete event brief', deleted: 'Event brief deleted.',
  },
  ru: {
    help: 'Укажи дату и время работы, срок ответа, бюджет в целых тенге, город, название и что нужно получить. Срок ответа должен быть в будущем и до начала работ.',
    list: 'Твои брифы мероприятий', empty: 'У тебя пока нет брифов.',
    roles: { photographer: 'Фотограф на мероприятие', videographer: 'Видеограф на мероприятие', av: 'Звук, свет и экраны для мероприятия', venue: 'Площадка для мероприятия', catering: 'Кейтеринг на мероприятие', staff: 'Персонал на мероприятие (официанты, хостес, ведущие)' },
    coverage: 'Время съёмки', avCoverage: 'Время работы', by: 'Ответ нужен до', budget: 'Максимальный бюджет', scope: 'Что нужно получить',
    saved: 'Бриф сохранён', updated: 'Бриф обновлён', missing: 'Этот бриф недоступен.',
    stale: 'Бриф изменился или список заполнен. Открой актуальный бриф.', full: 'Бриф не сохранён. Проверь даты и существующие брифы через /events.',
    leads: 'Кандидаты с источниками', progress: 'Ход работы', owner: 'Твоя ссылка', public: 'Публичное портфолио проверено', publicAv: 'Страница услуг проверена', officialContact: 'Официальная страница контактов', availability: 'Доступность и цену для твоего мероприятия нужно уточнить у исполнителя.',
    listings: 'Объявления от исполнителей', useListing: 'Публичную ссылку можно добавить в бриф через /event_link. Для связи нужно отдельное согласие.',
    noLeads: 'Для этой услуги в этом городе нет недавно проверенных кандидатов. Можно добавить свою ссылку в бриф.',
    searchFailed: 'Источник недоступен. Попробуй ещё раз или добавь свою ссылку.',
    invalidLink: 'Формат /event_link <ID> | имя исполнителя | https://source.example/path',
    invalidUnlink: 'Формат /event_unlink <ID> <ID исполнителя>. Возьми его из списка.',
    linked: 'Ссылка добавлена.', unlinked: 'Ссылка удалена.',
    deletePreview: 'Удалить бриф и сохранённый список исполнителей?', deleteButton: 'Удалить бриф', deleted: 'Бриф удалён.',
  },
  kk: {
    help: 'Жұмыс күнін және уақытын, жауап мерзімін, бүтін теңгемен бюджетті, қаланы, атауын және керек нәтижені жаз. Жауап мерзімі болашақта және жұмыс басталғанға дейін болуы керек.',
    list: 'Іс-шара брифтерің', empty: 'Әзірге брифтер жоқ.',
    roles: { photographer: 'Іс-шара фотографы', videographer: 'Іс-шара видеографы', av: 'Іс-шараға дыбыс, жарық және экран жабдықтары', venue: 'Іс-шара алаңы', catering: 'Іс-шараға кейтеринг', staff: 'Іс-шара персоналы (даяшылар, хостес, жүргізушілер)' },
    coverage: 'Түсірілім уақыты', avCoverage: 'Жұмыс уақыты', by: 'Жауап қажет уақыт', budget: 'Ең жоғары бюджет', scope: 'Керек нәтиже',
    saved: 'Бриф сақталды', updated: 'Бриф жаңартылды', missing: 'Бұл бриф қолжетімсіз.',
    stale: 'Бриф өзгерген немесе тізім толған. Қазіргі брифті аш.', full: 'Бриф сақталмады. Күндерді және бар брифтерді /events арқылы тексер.',
    leads: 'Дереккөзі бар кандидаттар', progress: 'Іс-шара барысы', owner: 'Өзің берген сілтеме', public: 'Ашық портфолио қаралды', publicAv: 'Қызметтер беті тексерілді', officialContact: 'Ресми байланыс беті', availability: 'Осы іс-шараға бос уақыты мен бағасын орындаушыдан нақтылау керек.',
    listings: 'Орындаушылар жариялаған ұсыныстар', useListing: 'Ашық сілтемені /event_link арқылы брифке қосуға болады. Байланысу үшін бөлек келісім керек.',
    noLeads: 'Бұл қалада осы қызмет бойынша жақында тексерілген кандидаттар табылмады. Брифке өз сілтемеңді қоса аласың.',
    searchFailed: 'Дереккөз қолжетімсіз. Қайталап көр немесе өз сілтемеңді қос.',
    invalidLink: 'Пішімі /event_link <ID> | орындаушы аты | https://source.example/path',
    invalidUnlink: 'Пішімі /event_unlink <ID> <орындаушы ID>. Оны тізімнен ал.',
    linked: 'Сілтеме қосылды.', unlinked: 'Сілтеме өшірілді.',
    deletePreview: 'Бриф пен сақталған орындаушылар тізімін өшіру керек пе?', deleteButton: 'Брифті өшіру', deleted: 'Бриф өшірілді.',
  },
};
type Copy = typeof labels.en;
type Command = { kind: 'brief' | 'edit' | 'show' | 'find' | 'leads' | 'link' | 'unlink' | 'delete' | 'list'; args: string; version?: number }
  | { kind: 'discover'; args: SearchInput | null };

const discoveryCities = new Map([
  ['almaty', 'Almaty'], ['алматы', 'Almaty'], ['алма-ате', 'Almaty'], ['алматыда', 'Almaty'], ['алматыдан', 'Almaty'],
  ['astana', 'Astana'], ['астана', 'Astana'], ['астане', 'Astana'], ['астанада', 'Astana'], ['астанадан', 'Astana'],
  ['shymkent', 'Shymkent'], ['шымкент', 'Shymkent'], ['шымкенте', 'Shymkent'], ['шымкентте', 'Shymkent'], ['шымкенттен', 'Shymkent'],
]);
const discoveryRoles: readonly [EventProviderRole, readonly RegExp[]][] = [
  ['av', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?(?:av (?:providers?|suppliers?|equipment)|sound and lighting)$/iu,
    /^(?:найди(?: мне)?|поищи) (?:звук и свет|звуковое и световое оборудование|техническое оснащение|av(?:-подрядчика)?)(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^іс-шараға дыбыс пен жарық жабдығын (?:тап|тауып бер)$/iu,
  ]],
  ['videographer', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?videographers?$/iu,
    /^(?:найди(?: мне)?|поищи) (?:видеографа|видеооператора|видеосъ[её]мку|(?:event )?videographer)(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^(?:event )?(?:видеограф|videographer) (?:тап|тауып бер)$/iu,
  ]],
  ['venue', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?(?:venues?|banquet halls?)$/iu,
    /^(?:найди(?: мне)?|поищи) (?:площадку|зал|банкетный зал)(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^(?:іс-шараға )?(?:алаң|зал) (?:тап|тауып бер)$/iu,
  ]],
  ['catering', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?catering(?: services?)?$/iu,
    /^(?:найди(?: мне)?|поищи) кейтеринг(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^(?:іс-шараға )?кейтеринг (?:тап|тауып бер)$/iu,
  ]],
  ['staff', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?(?:staff|waiters|hosts)$/iu,
    /^(?:найди(?: мне)?|поищи) (?:официантов|хостес|ведущего|персонал)(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^(?:іс-шараға )?(?:персонал|даяшылар) (?:тап|тауып бер)$/iu,
  ]],
  ['photographer', [
    /^(?:find(?: me)?|look for) (?:an? )?(?:event )?photographers?$/iu,
    /^(?:найди(?: мне)?|поищи) (?:фотографа|(?:event )?photographer)(?: (?:на мероприятие|для мероприятия))?$/iu,
    /^(?:іс-шараға )?(?:фотограф|photographer) (?:тап|тауып бер)$/iu,
  ]],
];

function naturalDiscovery(text: string): SearchInput | null {
  const request = text.replace(/[.!?]$/u, '').replace(/\s+/gu, ' ');
  const location = / (?:in|в) ([\p{L}-]+)$/iu.exec(request);
  const place = location ?? /^([\p{L}]+) /u.exec(request);
  const city = place?.[1] && discoveryCities.get(place[1].toLowerCase());
  if (!city) return null;
  const subject = location ? request.slice(0, location.index) : request.slice(place[0].length);
  const role = discoveryRoles.find(([, patterns]) => patterns.some((pattern) => pattern.test(subject)))?.[0];
  return role ? { city, role } : null;
}

function parseCommand(event: ChannelEvent): Command | null {
  if (event.provider !== 'telegram' || event.provenance !== 'direct' || event.chatId !== event.senderId
    || !/^[1-9]\d{0,19}$/u.test(event.senderId)) return null;
  if (event.input.kind === 'decision') {
    const match = /^eb:([a-f0-9-]{36}):([1-9]\d{0,9})$/iu.exec(event.input.data);
    return match ? { kind: 'delete', args: match[1]!, version: Number(match[2]) } : null;
  }
  if (event.input.kind !== 'text') return null;
  const text = event.input.text.trim();
  if (/^\/events(?:@\w+)?$/iu.test(text)) return { kind: 'list', args: '' };
  const command = /^\/event-(brief|edit|show|find|leads|link|unlink|delete)(?:@\w+)?(?=\s|$)/iu.exec(text);
  if (command) return { kind: command[1]!.toLowerCase() as Exclude<Command['kind'], 'discover'>, args: text.slice(command[0].length).trim() };
  const search = /^\/event-search(?:@\w+)?(?=\s|$)/iu.exec(text);
  if (search) {
    const [rawRole, rawCity, extra] = text.slice(search[0].length).split('|');
    const role = eventProviderRoleSchema.safeParse(rawRole?.trim().toLowerCase());
    const city = cleanText(rawCity, 60);
    return { kind: 'discover', args: role.success && city && extra === undefined ? { city, role: role.data } : null };
  }
  const natural = naturalDiscovery(text);
  return natural ? { kind: 'discover', args: natural } : null;
}

function cleanText(value: string | undefined, maximum: number): string | null {
  const text = value?.trim().normalize('NFC');
  return text && text.length <= maximum && !/[\p{Cc}\p{Cf}]/u.test(text) ? text : null;
}

function parseBrief(value: string, defaultZone: string, now: Date, existingRole?: EventProviderRole): EventBriefInput | null {
  const [structured, rawCity, rawTitle, rawScope, rawRole, extra] = value.split('|').map((part) => part.trim());
  const match = briefForm.exec(structured ?? '');
  const city = cleanText(rawCity, 60);
  const title = cleanText(rawTitle, 100);
  const deliverables = cleanText(rawScope, 360);
  const role = eventProviderRoleSchema.safeParse(rawRole?.toLowerCase() ?? existingRole ?? 'photographer');
  if (!match || !city || !title || !deliverables || !role.success || (existingRole && role.data !== existingRole) || extra !== undefined) return null;
  const [, day, from, to, replyDay, replyTime, cost] = match;
  if (!date.safeParse(day).success || !date.safeParse(replyDay).success || from === to) return null;
  const timezone = eventCityKey(city) === 'almaty' ? 'Asia/Almaty' : defaultZone;
  const clock = localClock(timezone);
  const today = localMinute(clock, now.getTime()).slice(0, 10);
  if (Date.parse(day!) - Date.parse(today) > 90 * dayMs) return null;
  const endDay = to! < from! ? new Date(Date.parse(day!) + dayMs).toISOString().slice(0, 10) : day;
  const start = unambiguousLocalMinute(clock, `${day}T${from}`);
  const end = unambiguousLocalMinute(clock, `${endDay}T${to}`);
  const replyBy = unambiguousLocalMinute(clock, `${replyDay}T${replyTime}`);
  const budgetKzt = Number(cost);
  if (start === null || end === null || replyBy === null || replyBy <= now.getTime() || replyBy >= start
    || end <= start || end - start > 12 * 3_600_000 || budgetKzt > 100_000_000) return null;
  return { city, title, timezone, role: role.data, start: new Date(start).toISOString(),
    end: new Date(end).toISOString(), replyBy: new Date(replyBy).toISOString(), budgetKzt, deliverables };
}

function prettyTime(value: string, timezone: string): string {
  return localMinute(localClock(timezone), Date.parse(value)).replace('T', ' ');
}

function showBrief(brief: EventSourcingBrief, copy: Copy, language: BotLanguage): string {
  const coverage = brief.role === 'av' ? copy.avCoverage : copy.coverage;
  return [brief.title, `${copy.roles[brief.role]} · ${brief.city}`, `${coverage} · ${prettyTime(brief.start, brief.timezone)} – ${prettyTime(brief.end, brief.timezone)} ${brief.timezone}`,
    `${copy.by} · ${prettyTime(brief.replyBy, brief.timezone)} ${brief.timezone}`, `${copy.budget} · ${brief.budgetKzt.toLocaleString(language)} ₸`,
    `${copy.scope} · ${brief.deliverables}`, `${tap('event_find', brief.id)}`, `${tap('event_show', brief.id)}`].join('\n');
}

function showLeads(leads: readonly EventLead[], copy: Copy, now: Date, showIds = true, expandedLimit = 3900): string {
  if (!leads.length) return copy.noLeads;
  const entries = leads.map((lead) => ({ lead, contact: reviewedEventProviderContact(lead, now) }));
  const render = (expanded: boolean) => {
    const blocks = entries.map(({ lead, contact }) => {
      const reviewed = lead.role === 'av' ? copy.publicAv : copy.public;
      const evidence = lead.sourceKind === 'portfolio'
        ? `${reviewed} ${lead.observedOn}${expanded && lead.evidence ? ` · ${lead.evidence}` : ''}` : copy.owner;
      return [`• ${lead.name}${showIds ? ` (${lead.id})` : ''}`, evidence, lead.sourceUrl,
        ...(contact ? [`${copy.officialContact} · ${contact.url}`] : [])].join('\n');
    });
    return `${copy.leads}\n${blocks.join('\n\n')}\n\n${copy.availability}`;
  };
  const expanded = render(true);
  return expanded.length <= expandedLimit ? expanded : render(false);
}

function ownerLink(value: string, now: Date): EventLead | null {
  const [, rawName, rawUrl, extra] = value.split('|').map((part) => part.trim());
  const name = cleanText(rawName, 75);
  const sourceUrl = rawUrl ? canonicalEventLeadUrl(rawUrl) : null;
  if (!name || !sourceUrl || extra !== undefined) return null;
  const key = createHash('sha256').update(eventLeadUrlKey(sourceUrl)).digest('hex').slice(0, 16);
  return { id: `owner-${key}`, name, sourceKind: 'owner', sourceUrl, observedOn: now.toISOString().slice(0, 10) };
}

export async function eventSourcingCommand(event: ChannelEvent, options: Options): Promise<AgentReply | null> {
  const command = parseCommand(event);
  if (!command) return null;
  if (!await options.isActive()) return { text: agentMessages().inactive };
  const identity = { accountId: event.accountId, senderId: event.senderId };
  const { timezone, language = event.languageHint ?? 'en' } = await options.settings();
  const copy = labels[language];
  const now = options.now ?? new Date();
  const search = options.search ?? searchEventProviders;
  const { store } = options;
  const permitted = async () => { await options.checkLease(); return options.isActive(); };
  await options.checkLease();

  if (command.kind === 'discover') {
    if (!command.args) return { text: searchSyntax };
    let leads: EventLead[];
    let listings: ProviderListing[] | null;
    let places: Awaited<ReturnType<TwoGisSearch>> = [];
    try {
      [leads, listings, places] = await Promise.all([search(command.args, now), options.listings?.(command.args).catch(() => null) ?? [],
        options.twoGis?.(command.args, language).catch(() => []) ?? []]);
    } catch { return { text: copy.searchFailed }; }
    if (!await permitted()) return { text: agentMessages(language).inactive };
    if (!listings && !leads.length && !places.length) return { text: copy.searchFailed };
    const heading = copy.roles[command.args.role];
    const entries = leads.slice(0, 3);
    const reviewed = new Set(entries.map((lead) => eventLeadUrlKey(lead.sourceUrl)));
    const published = (listings ?? []).filter((item) => !reviewed.has(eventLeadUrlKey(item.sourceUrl))).slice(0, 3);
    const twoGis = showTwoGisPlaces(mergeTwoGisPlaces(places, [...entries, ...published]), language);
    const results = entries.length || !published.length ? [showLeads(entries, copy, now, false, Math.max(1200, (published.length ? 2500 : 3900) - twoGis.length))] : [];
    if (published.length) {
      results.push([copy.listings, ...published.map(({ name, sourceUrl }) => `• ${name}\n${sourceUrl}`),
        copy.useListing, ...(!entries.length ? [copy.availability] : [])].join('\n'));
    }
    if (twoGis) results.push(twoGis);
    if (!listings) results.push(copy.searchFailed);
    return { text: `${heading} · ${command.args.city}\n${results.join('\n\n')}\n\n${syntax}` };
  }
  if (command.kind === 'list') {
    const briefs = await store.list(identity);
    if (!await permitted()) return { text: agentMessages(language).inactive };
    if (!briefs.length) return { text: `${copy.empty}\n${syntax}` };
    return { text: `${copy.list}\n${briefs.map((item) => `• ${item.title} · ${item.city}\n${tap('event_show', item.id)}`).join('\n')}`,
      buttons: briefs.map((item) => ({
        text: `${localMinute(localClock(item.timezone), Date.parse(item.start)).slice(0, 10)} · ${Array.from(item.title).slice(0, 48).join('')}`,
        data: `es:${item.id}`,
      })) };
  }
  if (command.kind === 'brief') {
    const input = parseBrief(command.args, timezone, now);
    if (!input) return { text: `${copy.help}\n${syntax}` };
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const brief = await store.create(identity, event.eventId, input, event.receivedAt);
    return brief ? { text: `${copy.saved}\n${showBrief(brief, copy, language)}`,
      buttons: [{ text: copy.progress, data: `es:${brief.id}` }] } : { text: copy.full };
  }

  const parsed = /^([^\s|]+)\s*([\s\S]*)$/u.exec(command.args);
  const id = parsed?.[1];
  const tail = parsed?.[2] ?? '';
  if (!id || !uuid.safeParse(id).success) return { text: command.kind === 'edit' ? `${copy.help}\n${edits}` : copy.missing };
  if (tail && ['show', 'find', 'leads', 'delete'].includes(command.kind)) return { text: copy.missing };
  const brief = await store.get(identity, id);
  if (!brief) return { text: copy.missing };
  const unavailable = { text: `${copy.stale}\n${tap('event_show', id)}` };
  if (command.kind === 'leads') return { text: showLeads(brief.leads, copy, now) };
  if (command.kind === 'show') {
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const summary = `${showBrief(brief, copy, language)}\n${tap('event_status', id)}\n${tap('event_leads', id)}\n/event_request ${id} <lead ID>\n/event_contact ${id} <lead ID> <1–3>\n${tap('event_quotes', id)}\n${tap('event_link', id)}\n${tap('event_delete', id)}`;
    const leads = showLeads(brief.leads, copy, now);
    return { text: summary.length + leads.length < 3998 ? `${summary}\n\n${leads}` : summary,
      buttons: [{ text: copy.progress, data: `es:${id.toLowerCase()}` }] };
  }
  if (command.kind === 'edit') {
    const input = parseBrief(tail, timezone, now, brief.role);
    if (!input) return { text: `${copy.help}\n${edits}` };
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const updated = await store.update(identity, id, brief.version, input);
    return updated ? { text: `${copy.updated}\n${showBrief(updated, copy, language)}` } : unavailable;
  }
  if (command.kind === 'find') {
    let matches: EventLead[];
    try { matches = await search({ city: brief.city, role: brief.role }, now); }
    catch { return { text: copy.searchFailed }; }
    if (!matches.length) return { text: copy.noLeads };
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const saved = await store.addLeads(identity, id, brief.version, matches);
    return saved ? { text: showLeads(saved.leads, copy, now) } : unavailable;
  }
  if (command.kind === 'link') {
    const lead = tail.startsWith('|') ? ownerLink(tail, now) : null;
    if (!lead) return { text: copy.invalidLink };
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const saved = await store.addLeads(identity, id, brief.version, [lead]);
    return saved?.leads.some((item) => eventLeadUrlKey(item.sourceUrl) === eventLeadUrlKey(lead.sourceUrl))
      ? { text: `${copy.linked}\n${tap('event_show', id)}` } : unavailable;
  }
  if (command.kind === 'unlink') {
    if (!/^[A-Za-z0-9_-]{1,80}$/u.test(tail)) return { text: copy.invalidUnlink };
    if (!await permitted()) return { text: agentMessages(language).inactive };
    const updated = await store.removeLead(identity, id, brief.version, tail);
    return updated ? { text: `${copy.unlinked}\n${tap('event_show', id)}` } : unavailable;
  }
  if (command.version === undefined) {
    return { text: `${copy.deletePreview}\n${brief.title}\n${copy.leads} · ${brief.leads.length}`,
      buttons: [{ text: copy.deleteButton, data: `eb:${id}:${brief.version}` }] };
  }
  if (command.version !== brief.version) return unavailable;
  if (!await permitted()) return { text: agentMessages(language).inactive };
  return await store.delete(identity, id, command.version) ? { text: copy.deleted } : unavailable;
}
