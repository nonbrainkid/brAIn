import type { PoolClient } from 'pg';
import type { AgentReply } from './agent.js';
import type { ChannelEvent } from './channels.js';
import { providerListingInputSchema, type EventProviderListings, type ProviderListingInput } from './event-provider-listings.js';
import { SubscriptionInactiveError } from './subscriptions.js';
import type { BotLanguage } from './telegram-profiles.js';

interface ProviderListingOptions {
  store: Pick<EventProviderListings, 'write' | 'get'>;
  checkLease(): Promise<void>;
  isActive(): Promise<boolean>;
  language(): Promise<BotLanguage | undefined>;
  verifyJob(db: Pick<PoolClient, 'query'>): Promise<void>;
  verifyActiveJob(db: Pick<PoolClient, 'query'>): Promise<void>;
}

const listingCommand = /^\/(provider-listing|provider-publish|provider-unlist)(?:@\w+)?(?=\s|$)/iu;
const senderId = /^[1-9]\d{0,19}$/u;

const copy = {
  en: {
    direct: 'Send the provider listing command directly in your private chat with the bot.',
    select: 'Use /provider_listing to view your listing or /provider_unlist to remove it.',
    usage: '/provider_publish <role> | <city> | <display name> | <public HTTPS link>',
    roleChoices: 'Use photographer, videographer, or av as the role.',
    badInput: 'Use four fields and a public HTTPS link.',
    audience: 'Active participants of this bot can see your role, city, display name and public link for 30 days.',
    consent: 'Contact and availability for an event require separate consent.',
    active: 'Provider listing active.',
    hidden: 'Provider listing saved. It is hidden while your access is inactive.',
    empty: 'No provider listing is published.',
    inactive: 'Publishing a provider listing requires active brAIn access.',
    published: 'Provider listing published for 30 days.',
    unpublished: 'Provider listing removed.',
    stale: 'This listing change is no longer current. Check /provider_listing.',
    expires: 'Visible until',
    roles: { photographer: 'Photographer', videographer: 'Videographer', av: 'AV services', venue: 'Venue', catering: 'Catering', staff: 'Event staff' },
  },
  ru: {
    direct: 'Отправь команду напрямую в личном чате с ботом.',
    select: 'Открой профиль через /provider_listing или сними публикацию через /provider_unlist.',
    usage: '/provider_publish <роль> | <город> | <имя для показа> | <публичная HTTPS-ссылка>',
    roleChoices: 'Укажи роль photographer, videographer или av.',
    badInput: 'Укажи четыре поля и публичную HTTPS-ссылку.',
    audience: 'Активные участники этого бота смогут видеть твою роль, город, имя и публичную ссылку в течение 30 дней.',
    consent: 'На контакт по конкретному событию и подтверждение доступности нужно отдельное согласие.',
    active: 'Профиль исполнителя опубликован.',
    hidden: 'Профиль сохранён. Пока доступ отключён, его не видно в поиске.',
    empty: 'Опубликованного профиля исполнителя нет.',
    inactive: 'Для публикации профиля исполнителя нужен активный доступ к brAIn.',
    published: 'Профиль исполнителя опубликован на 30 дней.',
    unpublished: 'Публикация профиля снята.',
    stale: 'Это изменение профиля уже неактуально. Проверь /provider_listing.',
    expires: 'Виден до',
    roles: { photographer: 'Фотограф', videographer: 'Видеограф', av: 'Звук и оборудование', venue: 'Площадка', catering: 'Кейтеринг', staff: 'Персонал' },
  },
  kk: {
    direct: 'Пәрменді ботпен жеке чатқа тікелей жібер.',
    select: 'Профильді /provider_listing пәрменімен аш немесе /provider_unlist пәрменімен жариялаудан алып таста.',
    usage: '/provider_publish <рөл> | <қала> | <көрсетілетін ат> | <ашық HTTPS сілтемесі>',
    roleChoices: 'Рөл ретінде photographer, videographer немесе av деп жаз.',
    badInput: 'Төрт өріс пен ашық HTTPS сілтемесін енгіз.',
    audience: 'Осы боттың белсенді қатысушылары рөліңді, қалаңды, көрсетілетін атыңды және ашық сілтемеңді 30 күн көре алады.',
    consent: 'Әр іс-шара бойынша байланысу және қолжетімділікті растау үшін бөлек келісім қажет.',
    active: 'Орындаушы профилі жарияланған.',
    hidden: 'Профиль сақталған. Қолжетімділік өшірілген кезде профиль іздеуде көрінбейді.',
    empty: 'Жарияланған орындаушы профилі жоқ.',
    inactive: 'Орындаушы профилін жариялау үшін brAIn жүйесіне белсенді қолжетімділік қажет.',
    published: 'Орындаушы профилі 30 күнге жарияланды.',
    unpublished: 'Профиль жариялаудан алынды.',
    stale: 'Профильдің бұл өзгерісі ескірді. /provider_listing арқылы тексер.',
    expires: 'Жарияланым мерзімі',
    roles: { photographer: 'Фотограф', videographer: 'Видеограф', av: 'Дыбыс және бейне жабдығы', venue: 'Алаң', catering: 'Кейтеринг', staff: 'Персонал' },
  },
};

type Copy = typeof copy.en;

function details(listing: ProviderListingInput, words: Copy): string {
  return `${listing.name} · ${words.roles[listing.role]} · ${listing.city}\n${listing.sourceUrl}`;
}

function guidance(words: Copy): string {
  return [words.audience, words.consent, words.usage, words.roleChoices, words.select].join('\n');
}

export async function eventProviderListingCommand(
  event: ChannelEvent,
  options: ProviderListingOptions,
): Promise<AgentReply | null> {
  if (event.provider !== 'telegram' || event.input.kind !== 'text' || event.chatId !== event.senderId
    || !senderId.test(event.senderId)) return null;

  const source = event.input.text.trim();
  const match = listingCommand.exec(source);
  if (!match) return null;
  if (event.provenance !== 'direct') return { text: copy[event.languageHint ?? 'en'].direct };

  const command = match[1]!.toLowerCase();
  const argument = source.slice(match[0].length).trim();
  await options.checkLease();
  const words = copy[await options.language() ?? event.languageHint ?? 'en'];

  if (command !== 'provider-publish' && argument) return { text: words.select };
  if (command === 'provider-listing') {
    await options.checkLease();
    const listing = await options.store.get({ accountId: event.accountId, senderId: event.senderId });
    await options.checkLease();
    if (!listing) return { text: `${words.empty}\n\n${guidance(words)}` };
    const active = await options.isActive();
    await options.checkLease();
    const expires = new Date(listing.expiresAt).toISOString().slice(0, 16).replace('T', ' ');
    return { text: [active ? words.active : words.hidden, details(listing, words), `${words.expires} ${expires} UTC.`, guidance(words)].join('\n') };
  }

  if (command === 'provider-unlist') {
    await options.checkLease();
    const result = await options.store.write(event, null, options.verifyJob);
    await options.checkLease();
    return { text: result === 'unpublished' ? words.unpublished : words.stale };
  }

  const fields = argument.split('|').map((field) => field.trim());
  const [role, city, name, sourceUrl] = fields;
  const input = providerListingInputSchema.safeParse({ role: role?.toLowerCase(), city, name, sourceUrl });
  if (fields.length !== 4 || !input.success) return { text: `${words.badInput}\n\n${guidance(words)}` };
  if (!await options.isActive()) return { text: words.inactive };

  await options.checkLease();
  try {
    const result = await options.store.write(event, input.data, options.verifyActiveJob);
    await options.checkLease();
    return { text: result === 'published'
      ? [words.published, details(input.data, words), words.audience, words.consent, words.select].join('\n')
      : words.stale };
  } catch (error) {
    if (error instanceof SubscriptionInactiveError) return { text: words.inactive };
    throw error;
  }
}
