import assert from 'node:assert/strict';
import test from 'node:test';
import { eventCityKey, reviewedEventProviderContact, searchEventProviders } from '../src/event-provider-directory.js';
import type { EventLead } from '../src/event-sourcing-store.js';

const now = new Date('2026-11-22T16:00:00+05:00');
const almaty = { city: 'Almaty', role: 'photographer' } as const;
const portfolio: EventLead = {
  id: 'fixture', name: 'Test Photographer', city: 'Almaty', sourceKind: 'portfolio', observedOn: '2026-11-22',
  sourceUrl: 'https://photos.example.test/reports', evidence: 'Portfolio shows conference photography in Almaty.',
};

test('Almaty AV discovery has reviewed same-site contacts without reusing photography leads', () => {
  const reviewedAt = new Date('2026-12-01T12:00:00+05:00');
  const request = { city: 'Алматы', role: 'av' } as const;
  const leads = searchEventProviders(request, reviewedAt);
  assert.deepEqual(leads.map((entry) => [entry.id, reviewedEventProviderContact(entry, reviewedAt)?.url]), [
    ['ml-rental-av', 'https://mlrental.asia/kontakty/'],
    ['rs-pro-rental-av', 'https://rspro.kz/kontakty'],
    ['real-sound-av', 'https://realsound.kz/en/legal/requisites/'],
  ]);
  assert.ok(leads.every((entry) => entry.role === 'av' && entry.observedOn === '2026-12-01'));
  assert.deepEqual(searchEventProviders({ ...request, city: 'Astana' }, reviewedAt), []);
  assert.deepEqual(searchEventProviders(request, now), []);
  assert.equal(reviewedEventProviderContact({ ...leads[0]!, role: 'videographer' }, reviewedAt), null);
});

test('Almaty aliases return the two dated, provider-owned portfolio observations', () => {
  const expected = [
    ['darya-fyodorova', 'Darya Fyodorova', 'https://fyodorovaph.kz/reportazh-meropriyatiya'],
    ['jora-abramov', 'Jora Abramov', 'https://jora-abramov.com/reportazh'],
  ];
  for (const city of [' Almaty ', 'Алматы', 'Алма–Ата', 'Қ. Алматы', 'г. Алматы, Казахстан', 'Алматы қаласы, Қазақстан',
    'ALMA ATA', 'City of Almaty, Kazakhstan']) {
    assert.equal(eventCityKey(city), 'almaty');
    const leads = searchEventProviders({ ...almaty, city }, now);
    assert.deepEqual(leads.map(({ id, name, sourceUrl }) => [id, name, sourceUrl]), expected);
    assert.ok(leads.every(({ observedOn, sourceKind, evidence }) => observedOn === '2026-11-22'
      && sourceKind === 'portfolio' && evidence?.includes('Almaty')));
  }
});

test('nearby places and unrelated cities cannot match Almaty', () => {
  for (const city of ['Astana', 'Талғар', 'Алматинская область', 'Almaty Region', 'Almaty / Astana', ' ']) {
    assert.notEqual(eventCityKey(city), 'almaty');
    assert.deepEqual(searchEventProviders({ ...almaty, city }, now), []);
  }
  assert.deepEqual(searchEventProviders(almaty, now, [{ ...portfolio, city: 'Astana' }]), []);
  assert.deepEqual(searchEventProviders(almaty, now, [{ ...portfolio, city: undefined }]), []);
});

test('pilot city keys match translated listings within the same city', () => {
  for (const city of ['Astana', 'г. Астана, Казахстан', 'Нұр–Сұлтан', 'Астана қаласы']) {
    assert.equal(eventCityKey(city), 'astana');
  }
  for (const city of ['Shymkent', 'Шымкент қаласы', 'Чимкент']) assert.equal(eventCityKey(city), 'shymkent');
  for (const city of ['Астанинская область', 'Астана / Алматы']) assert.notEqual(eventCityKey(city), 'astana');
});

test('reviewed contacts match saved portfolios by identity, canonical source and role within the contact freshness window', () => {
  const [darya, jora] = searchEventProviders(almaty, now);
  const reviewedAt = new Date('2026-11-29T19:00:00.000Z');
  const saved = { ...darya!, sourceUrl: `${darya!.sourceUrl}/?utm_source=shortlist#portfolio` };
  assert.deepEqual(reviewedEventProviderContact(saved, reviewedAt), {
    url: 'https://fyodorovaph.kz/contacts', observedOn: '2026-11-30',
  });
  assert.equal(reviewedEventProviderContact(jora!, reviewedAt)?.url, 'https://jora-abramov.com/contacts');
  for (const lead of [
    { ...saved, sourceUrl: jora!.sourceUrl }, { ...saved, sourceUrl: 'https://fyodorovaph.kz/unreviewed' },
    { ...saved, sourceKind: 'owner' as const }, { ...saved, role: 'videographer' as const },
  ]) assert.equal(reviewedEventProviderContact(lead, reviewedAt), null);
  assert.equal(reviewedEventProviderContact(saved, new Date('2026-11-29T18:59:59.999Z')), null);
  assert.ok(reviewedEventProviderContact(saved, new Date('2027-01-13T18:59:59.999Z')));
  assert.equal(reviewedEventProviderContact(saved, new Date('2027-01-13T19:00:00.000Z')), null);
  const videoReviewedAt = new Date('2026-11-30T19:00:00.000Z');
  const [tvc, mnc, goodfilm] = searchEventProviders({ city: 'Almaty', role: 'videographer' }, videoReviewedAt);
  assert.equal(reviewedEventProviderContact(tvc!, reviewedAt), null);
  assert.equal(reviewedEventProviderContact(tvc!, videoReviewedAt)?.url, 'https://www.tvc.kz/videosemka-contact-information.html');
  assert.equal(reviewedEventProviderContact(mnc!, videoReviewedAt)?.url, 'https://mnc.kz/contacts');
  assert.equal(reviewedEventProviderContact(goodfilm!, videoReviewedAt)?.url, 'https://goodfilm.kz/#contacts');
});

test('Almaty videography returns only dated video portfolios and expires at the same freshness boundary', () => {
  const video = { city: 'Қ. Алматы', role: 'videographer' } as const;
  const firstAvailable = new Date('2026-11-24T19:00:00.000Z');
  const leads = searchEventProviders(video, firstAvailable);
  assert.deepEqual(leads.map(({ name, sourceUrl }) => [name, sourceUrl]), [
    ['TVC Studios', 'https://www.tvc.kz/videosemka-konferentsij-v-almaty.html'],
    ['MNC Media', 'https://mnc.kz/konferentsiya'],
    ['Goodfilm', 'https://goodfilm.kz/'],
  ]);
  assert.ok(leads.every(({ role, observedOn, evidence }) => role === 'videographer' && observedOn === '2026-11-25'
    && evidence?.includes('Almaty')));
  assert.deepEqual(searchEventProviders(video, new Date(firstAvailable.getTime() - 1)), []);
  assert.deepEqual(searchEventProviders(video, new Date('2027-01-08T18:59:59.999Z')), leads);
  assert.deepEqual(searchEventProviders(video, new Date('2027-01-08T19:00:00.000Z')), []);
  assert.deepEqual(searchEventProviders({ ...video, city: 'Astana' }, firstAvailable), []);
  assert.deepEqual(searchEventProviders(video, firstAvailable, [portfolio, ...leads]), leads);
  assert.deepEqual(searchEventProviders(almaty, firstAvailable, [portfolio, ...leads]), [portfolio]);
});

test('freshness uses the observation day in Almaty and expires at the 45-day boundary', () => {
  const search = (date: string) => searchEventProviders(almaty, new Date(date), [portfolio]);
  assert.deepEqual(search('2026-11-21T18:59:59.999Z'), []);
  assert.deepEqual(search('2026-11-21T19:00:00.000Z'), [portfolio]);
  assert.deepEqual(search('2027-01-05T18:59:59.999Z'), [portfolio]);
  assert.deepEqual(search('2027-01-05T19:00:00.000Z'), []);
  assert.deepEqual(search('invalid'), []);
  for (const observedOn of ['2026-11-23', '2026-10-01', '2026-02-30', '2026-11-22T00:00:00Z']) {
    assert.deepEqual(searchEventProviders(almaty, now, [{ ...portfolio, observedOn }]), []);
  }
});

test('directory filters out nonportfolio, nonpublic and unsubstantiated observations', () => {
  const badSources = ['http://photos.example.test/report', 'file:///tmp/report', 'https://owner:secret@photos.example.test/report',
    'https://localhost/report', 'https://127.0.0.1/report', 'https://photos.example.test:8443/report'];
  assert.deepEqual(searchEventProviders(almaty, now, [
    ...badSources.map((sourceUrl) => ({ ...portfolio, sourceUrl })), { ...portfolio, sourceKind: 'owner' },
    { ...portfolio, evidence: undefined }, { ...portfolio, evidence: ' ' },
  ]), []);
});

test('deduplicates IDs and source aliases after filtering, while preserving dates and source links', () => {
  const second = { ...portfolio, id: 'another-provider', sourceUrl: 'https://another.example.test/portfolio?b=2&a=1' };
  const leads = searchEventProviders(almaty, now, [
    { ...portfolio, observedOn: '2026-10-01' }, portfolio,
    { ...portfolio, sourceUrl: 'https://different.example.test/report' },
    { ...portfolio, id: 'same-source', sourceUrl: 'https://PHOTOS.example.test./reports/?utm_source=search#gallery' },
    second, { ...second, id: 'same-second', sourceUrl: 'https://another.example.test/portfolio?a=1&b=2&fbclid=tracking' },
  ]);
  assert.deepEqual(leads, [portfolio, second]);
  leads[0]!.name = 'Edited by caller';
  assert.equal(portfolio.name, 'Test Photographer');
});
