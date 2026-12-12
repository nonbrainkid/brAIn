import { isIP } from 'node:net';
import { z } from 'zod';
import type { EventLead } from './event-sourcing-store.js';
import { localClock, localMinute } from './reminders.js';

const almatyClock = localClock('Asia/Almaty');
const freshnessWindow = 45 * 86_400_000;
const almatyNames = new Set(['almaty', 'alma-ata', 'alma ata', 'алматы', 'алма-ата', 'алма ата']);
const astanaNames = new Set(['astana', 'астана', 'nur-sultan', 'nur sultan', 'нур-султан', 'нур султан', 'нұр-сұлтан', 'нұр сұлтан']);
const shymkentNames = new Set(['shymkent', 'chimkent', 'шымкент', 'чимкент']);
const field = (limit: number) => z.string().trim().min(1).max(limit).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value));
export const eventProviderRoleSchema = z.enum(['photographer', 'videographer', 'av', 'venue', 'catering', 'staff']);
export type EventProviderRole = z.infer<typeof eventProviderRoleSchema>;

const portfolioObservation = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/u),
  name: field(75),
  sourceUrl: field(240),
  sourceKind: z.literal('portfolio'),
  observedOn: z.iso.date(),
  evidence: field(180),
  city: field(60),
  role: eventProviderRoleSchema.optional(),
});

const portfolios: readonly EventLead[] = [
  {
    id: 'darya-fyodorova', name: 'Darya Fyodorova', city: 'Almaty', sourceKind: 'portfolio', observedOn: '2026-11-22',
    sourceUrl: 'https://fyodorovaph.kz/reportazh-meropriyatiya',
    evidence: 'Her portfolio advertises event photography in Almaty, including corporate and business events.',
  },
  {
    id: 'jora-abramov', name: 'Jora Abramov', city: 'Almaty', sourceKind: 'portfolio', observedOn: '2026-11-22',
    sourceUrl: 'https://jora-abramov.com/reportazh',
    evidence: 'His Almaty event photography portfolio includes conferences and exhibitions.',
  },
  {
    id: 'tvc-studios-video', name: 'TVC Studios', city: 'Almaty', sourceKind: 'portfolio', role: 'videographer', observedOn: '2026-11-25',
    sourceUrl: 'https://www.tvc.kz/videosemka-konferentsij-v-almaty.html',
    evidence: 'The studio advertises video coverage for conferences, forums and seminars in Almaty.',
  },
  {
    id: 'mnc-media-video', name: 'MNC Media', city: 'Almaty', sourceKind: 'portfolio', role: 'videographer', observedOn: '2026-11-25',
    sourceUrl: 'https://mnc.kz/konferentsiya',
    evidence: 'The team advertises video coverage for conferences, forums and corporate events in Almaty.',
  },
  {
    id: 'goodfilm-video', name: 'Goodfilm', city: 'Almaty', sourceKind: 'portfolio', role: 'videographer', observedOn: '2026-11-25',
    sourceUrl: 'https://goodfilm.kz/',
    evidence: 'The Almaty studio advertises video recording for forums, conferences and corporate events.',
  },
  {
    id: 'ml-rental-av', name: 'ML Rental', city: 'Almaty', sourceKind: 'portfolio', role: 'av', observedOn: '2026-12-01',
    sourceUrl: 'https://mlrental.asia/',
    evidence: 'ML Rental advertises sound, lighting and LED screens for Almaty events with delivery, setup, teardown and onsite technical support.',
  },
  {
    id: 'rs-pro-rental-av', name: 'RS-Pro Rental', city: 'Almaty', sourceKind: 'portfolio', role: 'av', observedOn: '2026-12-01',
    sourceUrl: 'https://rspro.kz/arenda-oborudovaniya',
    evidence: 'RS-Pro Rental offers sound, lighting and LED screens for Almaty events and lists equipment delivery, setup and teardown.',
  },
  {
    id: 'real-sound-av', name: 'Real Sound', city: 'Almaty', sourceKind: 'portfolio', role: 'av', observedOn: '2026-12-01',
    sourceUrl: 'https://realsound.kz/en/',
    evidence: 'Real Sound advertises event sound, lighting and LED screens, with installation, live technical support and dismantling.',
  },
];

const contactPages = new Map([
  ['darya-fyodorova', { url: 'https://fyodorovaph.kz/contacts', observedOn: '2026-11-30' }],
  ['jora-abramov', { url: 'https://jora-abramov.com/contacts', observedOn: '2026-11-30' }],
  ['tvc-studios-video', { url: 'https://www.tvc.kz/videosemka-contact-information.html', observedOn: '2026-12-01' }],
  ['mnc-media-video', { url: 'https://mnc.kz/contacts', observedOn: '2026-12-01' }],
  ['goodfilm-video', { url: 'https://goodfilm.kz/#contacts', observedOn: '2026-12-01' }],
  ['ml-rental-av', { url: 'https://mlrental.asia/kontakty/', observedOn: '2026-12-01' }],
  ['rs-pro-rental-av', { url: 'https://rspro.kz/kontakty', observedOn: '2026-12-01' }],
  ['real-sound-av', { url: 'https://realsound.kz/en/legal/requisites/', observedOn: '2026-12-01' }],
]);

export function eventCityKey(city: string): string {
  const normalized = city.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
  const spelling = normalized.replace(/\s*[-‐‑‒–—−]\s*/gu, '-').replace(/,\s*(?:kazakhstan|казахстан|қазақстан|kz|рк)$/u, '')
    .replace(/^(?:[гқ]\.\s*|(?:город|city of) )/u, '').replace(/\s+(?:city|қаласы|қ\.)$/u, '');
  if (almatyNames.has(spelling)) return 'almaty';
  if (astanaNames.has(spelling)) return 'astana';
  if (shymkentNames.has(spelling)) return 'shymkent';
  return normalized;
}

function publicSourceKey(source: string): string | null {
  if (!/^https:\/\/[^\s\\]+$/iu.test(source)) return null;
  const url = URL.parse(source);
  const host = url?.hostname.replace(/\.$/u, '');
  if (!url || !host?.includes('.') || isIP(host) || url.username || url.password || url.port) return null;
  url.hostname = host;
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/u, '');
  for (const key of new Set(url.searchParams.keys())) {
    if (/^(?:utm_|fbclid$|gclid$)/iu.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  return url.href;
}

export function reviewedEventProviderContact(lead: EventLead, now: Date): { url: string; observedOn: string } | null {
  if (lead.sourceKind !== 'portfolio' || !Number.isFinite(now.getTime())) return null;
  const contact = contactPages.get(lead.id);
  const portfolio = portfolios.find((entry) => entry.id === lead.id);
  if (!contact || !portfolio || (lead.role ?? 'photographer') !== (portfolio.role ?? 'photographer')) return null;
  const source = publicSourceKey(lead.sourceUrl);
  const contactUrl = publicSourceKey(contact.url);
  if (!source || source !== publicSourceKey(portfolio.sourceUrl) || !contactUrl
    || new URL(source).origin !== new URL(contactUrl).origin) return null;
  const today = localMinute(almatyClock, now.getTime()).slice(0, 10);
  const age = Date.parse(today) - Date.parse(contact.observedOn);
  return age >= 0 && age < freshnessWindow ? { ...contact } : null;
}

export function searchEventProviders(input: { city: string; role: EventProviderRole }, now: Date,
  entries: readonly EventLead[] = portfolios): EventLead[] {
  const city = eventCityKey(input.city);
  if (!eventProviderRoleSchema.safeParse(input.role).success || !city || !Number.isFinite(now.getTime())) return [];
  const today = localMinute(almatyClock, now.getTime()).slice(0, 10);
  const ids = new Set<string>();
  const sources = new Set<string>();
  const results: EventLead[] = [];
  for (const entry of entries) {
    const parsed = portfolioObservation.safeParse(entry);
    if (!parsed.success || eventCityKey(parsed.data.city) !== city) continue;
    const lead = parsed.data;
    if ((lead.role ?? 'photographer') !== input.role) continue;
    const age = Date.parse(today) - Date.parse(lead.observedOn);
    if (age < 0 || age >= freshnessWindow) continue;
    const source = publicSourceKey(lead.sourceUrl);
    if (!source || ids.has(lead.id) || sources.has(source)) continue;
    ids.add(lead.id);
    sources.add(source);
    results.push(lead);
  }
  return results;
}
