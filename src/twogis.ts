import { z } from 'zod';
import { eventCityKey, type EventProviderRole } from './event-provider-directory.js';

/**
 * Supplier search through the official 2GIS Places API (GET https://catalog.api.2gis.com/3.0/items, key= auth).
 * Everything 2GIS returns is untrusted text: it is validated, stripped of control characters, links, markup and
 * mentions, and only ever rendered as plain data. It is never placed in a model prompt.
 * Terms (https://law.2gis.ru/api-rules/): data may only be cached temporarily and every display needs a
 * "Powered by 2GIS API" attribution, so results are cached in memory only (never in the database) with a short TTL.
 */

export const twoGisEndpoint = 'https://catalog.api.2gis.com/3.0/items';
export const twoGisResultCap = 5;
const defaultCacheSeconds = 86_400;
const defaultTimeoutMs = 5_000;
const maxCacheEntries = 100;

export type TwoGisSettings = { enabled: false }
  | { enabled: true; apiKey: string; cacheTtlMs: number; timeoutMs: number; contacts: boolean };

/** Off unless TWOGIS_SEARCH_ENABLED is exactly "true"; then TWOGIS_API_KEY is required. The key is never logged. */
export function twoGisSettings(env: NodeJS.ProcessEnv = process.env): TwoGisSettings {
  if (env.TWOGIS_SEARCH_ENABLED?.trim() !== 'true') return { enabled: false };
  const key = z.string().regex(/^[\x21-\x7e]{8,128}$/u).safeParse(env.TWOGIS_API_KEY?.trim());
  if (!key.success) throw new Error('TWOGIS_API_KEY must be set when TWOGIS_SEARCH_ENABLED=true');
  const ttl = z.coerce.number().int().min(0).max(86_400).safeParse(env.TWOGIS_CACHE_TTL_SECONDS?.trim() || defaultCacheSeconds);
  if (!ttl.success) throw new Error('TWOGIS_CACHE_TTL_SECONDS must be an integer from 0 to 86400');
  return { enabled: true, apiKey: key.data, cacheTtlMs: ttl.data * 1000, timeoutMs: defaultTimeoutMs,
    contacts: env.TWOGIS_CONTACTS_ENABLED?.trim() === 'true' };
}

export type TwoGisLanguage = 'ru' | 'kk';
type City = { name: string; lon: number; lat: number };
const cities = new Map<string, City>([
  ['almaty', { name: 'Алматы', lon: 76.9286, lat: 43.2567 }],
  ['astana', { name: 'Астана', lon: 71.4491, lat: 51.1694 }],
  ['shymkent', { name: 'Шымкент', lon: 69.5901, lat: 42.3417 }],
]);

/** Search queries per role and language. At most two are sent per search to keep paid requests low. */
export const twoGisRoleQueries: Record<EventProviderRole, Record<TwoGisLanguage, readonly string[]>> = {
  photographer: { ru: ['фотограф на мероприятие', 'фотосъёмка мероприятий'], kk: ['іс-шара фотографы', 'фотосъёмка мероприятий'] },
  videographer: { ru: ['видеосъёмка мероприятий', 'видеооператор'], kk: ['іс-шара бейнеоператоры', 'видеосъёмка мероприятий'] },
  av: { ru: ['аренда звука и света', 'аренда светового и звукового оборудования'], kk: ['дыбыс және жарық жалға беру', 'аренда звука и света'] },
  venue: { ru: ['банкетный зал', 'аренда зала для мероприятий'], kk: ['мерекелік зал', 'аренда зала для мероприятий'] },
  catering: { ru: ['кейтеринг', 'выездное обслуживание банкетов'], kk: ['кейтеринг', 'выездное обслуживание банкетов'] },
  staff: { ru: ['event агентство ведущие хостес', 'официанты на мероприятие'], kk: ['іс-шара жүргізушілері', 'официанты на мероприятие'] },
};

export type TwoGisPlace = {
  id: string; name: string; address: string | null; phones: string[]; rubrics: string[];
  rating: number | null; reviewCount: number | null; url: string;
};

const textField = z.string().optional().nullable();
const responseSchema = z.object({
  meta: z.object({ code: z.number() }),
  result: z.object({ items: z.array(z.unknown()).max(50) }).optional(),
});
const itemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  name: textField,
  address_name: textField,
  rubrics: z.array(z.object({ name: textField })).optional().nullable(),
  reviews: z.object({ rating: z.number().optional().nullable(), org_rating: z.number().optional().nullable(),
    general_rating: z.number().optional().nullable(), review_count: z.number().optional().nullable(),
    org_review_count: z.number().optional().nullable(), general_review_count: z.number().optional().nullable() })
    .optional().nullable(),
  contact_groups: z.array(z.object({ contacts: z.array(z.object({ type: textField, value: textField })).optional().nullable() }))
    .optional().nullable(),
});

export function escapeHtml(text: string): string {
  return text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
}

/**
 * Makes a 2GIS string safe to show as plain data: no control or invisible characters, no markup, no links
 * (Telegram would make them clickable), no mentions, bounded length. Returns null when nothing usable is left.
 */
export function cleanTwoGisText(value: unknown, limit: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/(?:https?:\/\/|www\.|t\.me\/|ftp:\/\/)\S*/giu, ' ')
    .replace(/[<>&"`\\@#[\]{}|*_~]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return text ? Array.from(text).slice(0, limit).join('').trim() || null : null;
}

export function normalizePhone(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 10 || digits.length > 15) return null;
  return digits.length === 11 && digits.startsWith('8') ? `7${digits.slice(1)}` : digits;
}

export function normalizeName(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/ё/gu, 'е')
    .replace(/["'«»“”()]|(?<![\p{L}\p{N}])(?:тоо|ип|ао|ооо|llp|ltd)(?![\p{L}\p{N}])/giu, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function parsePlace(raw: unknown): TwoGisPlace | null {
  const item = itemSchema.safeParse(raw);
  if (!item.success) return null;
  const idDigits = /^(\d{5,25})(?:_\d+)?$/u.exec(String(item.data.id))?.[1];
  const name = cleanTwoGisText(item.data.name, 75);
  if (!idDigits || !name) return null;
  const reviews = item.data.reviews;
  const rating = reviews?.rating ?? reviews?.general_rating ?? reviews?.org_rating ?? null;
  const count = reviews?.review_count ?? reviews?.general_review_count ?? reviews?.org_review_count ?? null;
  const phones: string[] = [];
  for (const group of item.data.contact_groups ?? []) {
    for (const contact of group.contacts ?? []) {
      const phone = contact.type === 'phone' ? normalizePhone(contact.value) : null;
      if (phone && !phones.includes(phone)) phones.push(phone);
    }
  }
  return {
    id: idDigits, name, address: cleanTwoGisText(item.data.address_name, 120), phones: phones.slice(0, 2),
    rubrics: (item.data.rubrics ?? []).map((rubric) => cleanTwoGisText(rubric.name, 40)).filter((rubric): rubric is string => rubric !== null).slice(0, 3),
    rating: typeof rating === 'number' && rating >= 0 && rating <= 5 ? Math.round(rating * 10) / 10 : null,
    reviewCount: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null,
    url: `https://2gis.kz/firm/${idDigits}`,
  };
}

export type TwoGisSearch = (input: { city: string; role: EventProviderRole }, language?: string) => Promise<TwoGisPlace[]>;
type Clock = () => number;

/**
 * Returns a searcher, or null when the feature is disabled so callers keep their old behavior. The searcher rejects on
 * API errors and timeouts; callers are expected to fall back to verified suppliers.
 */
export function createTwoGisSearch(settings: TwoGisSettings, fetcher: typeof fetch = fetch, clock: Clock = Date.now): TwoGisSearch | null {
  if (!settings.enabled) return null;
  const cache = new Map<string, { at: number; places: TwoGisPlace[] }>();
  const { apiKey, cacheTtlMs, timeoutMs, contacts } = settings;

  async function query(text: string, city: City, language: TwoGisLanguage): Promise<TwoGisPlace[]> {
    const url = new URL(twoGisEndpoint);
    url.searchParams.set('q', `${text} ${city.name}`);
    url.searchParams.set('point', `${city.lon},${city.lat}`);
    url.searchParams.set('radius', '30000');
    url.searchParams.set('page_size', '10');
    url.searchParams.set('locale', language === 'kk' ? 'kk_KZ' : 'ru_KZ');
    url.searchParams.set('fields', ['items.rubrics', 'items.reviews', ...(contacts ? ['items.contact_groups'] : [])].join(','));
    url.searchParams.set('key', apiKey);
    const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`2GIS responded with HTTP ${response.status}`);
    const body = responseSchema.parse(await response.json());
    if (body.meta.code !== 200) throw new Error(`2GIS responded with code ${body.meta.code}`);
    return (body.result?.items ?? []).flatMap((raw) => parsePlace(raw) ?? []);
  }

  return async (input, language) => {
    const city = cities.get(eventCityKey(input.city));
    const queries = twoGisRoleQueries[input.role];
    if (!city || !queries) return [];
    const lang: TwoGisLanguage = language === 'kk' ? 'kk' : 'ru';
    const key = `${input.role}|${eventCityKey(input.city)}|${lang}`;
    const now = clock();
    const hit = cache.get(key);
    if (hit && cacheTtlMs > 0 && now - hit.at < cacheTtlMs) return hit.places;
    const outcomes = await Promise.allSettled(queries[lang].slice(0, 2).map((text) => query(text, city, lang)));
    const fulfilled = outcomes.filter((outcome): outcome is PromiseFulfilledResult<TwoGisPlace[]> => outcome.status === 'fulfilled');
    if (!fulfilled.length) throw new Error('2GIS search failed');
    const seen = new Set<string>();
    const places = fulfilled.flatMap((outcome) => outcome.value).filter((place) => !seen.has(place.id) && seen.add(place.id));
    if (fulfilled.length === outcomes.length && cacheTtlMs > 0) {
      cache.delete(key);
      cache.set(key, { at: now, places });
      if (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value!);
    }
    return places;
  };
}

/**
 * Drops 2GIS places that duplicate a verified supplier or provider listing (same phone or same normalized name) or each
 * other, keeps the 2GIS order (relevance), and caps the list. Verified suppliers are never reordered or removed here.
 */
export function mergeTwoGisPlaces(places: readonly TwoGisPlace[], known: readonly { name: string; phones?: readonly string[] }[],
  cap = twoGisResultCap): TwoGisPlace[] {
  const names = new Set(known.map((entry) => normalizeName(entry.name)).filter(Boolean));
  const phones = new Set(known.flatMap((entry) => entry.phones ?? []).map(normalizePhone).filter((phone): phone is string => phone !== null));
  const result: TwoGisPlace[] = [];
  for (const place of places) {
    const name = normalizeName(place.name);
    if ((name && names.has(name)) || place.phones.some((phone) => phones.has(phone))) continue;
    if (name) names.add(name);
    for (const phone of place.phones) phones.add(phone);
    result.push(place);
    if (result.length >= cap) break;
  }
  return result;
}

const copy = {
  en: { title: 'From 2GIS', note: 'Public business data from 2GIS, not verified by brAIn. Check availability and price yourself. brAIn does not contact them; to save one in a brief, add its link with /event_link.', powered: 'Powered by 2GIS API · https://2gis.ru' },
  ru: { title: 'Из 2GIS', note: 'Публичные данные 2GIS, brAIn их не проверял. Наличие и цену уточни сам. brAIn им не пишет; чтобы сохранить в бриф, добавь ссылку через /event_link.', powered: 'Работает на API 2ГИС · https://2gis.ru' },
  kk: { title: '2GIS-тен', note: '2GIS ашық деректері, brAIn тексермеген. Бос уақыты мен бағасын өзің нақтыла. brAIn оларға жазбайды; брифке сақтау үшін сілтемені /event_link арқылы қос.', powered: '2GIS API негізінде · https://2gis.ru' },
};

/** Renders places as plain text (the reply is sent without parse_mode); every field was cleaned when parsed. */
export function showTwoGisPlaces(places: readonly TwoGisPlace[], language: 'en' | 'ru' | 'kk'): string {
  if (!places.length) return '';
  const text = copy[language];
  const blocks = places.map((place) => {
    const rating = place.rating === null ? '' : ` · ★${place.rating}${place.reviewCount ? ` (${place.reviewCount})` : ''}`;
    const phone = place.phones[0] ? ` · +${place.phones[0]}` : '';
    return [`• ${place.name}${rating}`, ...(place.address || phone ? [`${place.address ?? ''}${place.address ? phone : phone.slice(3)}`] : []), place.url].join('\n');
  });
  return [`${text.title}`, ...blocks, text.note, text.powered].join('\n');
}
